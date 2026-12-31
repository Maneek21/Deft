// Tasks from a CSV file: what a file would make (checkTaskImport), making it
// (runTaskImport) and taking it back (undoTaskImport). Every step reads the
// file again on the server: nothing the browser says about its rows is
// trusted, and the file itself is never kept.
//
// - Who: anyone who may add tasks to the project (canAddTasksToProjectSql), or
//   make one. It is read from the database again inside the import.
// - Once: the import carries the digest of what was checked and a key. The
//   same key answers with the import it made; a different outcome than the one
//   checked makes nothing.
// - Quietly: no rule, agent or duplicate check runs for these tasks, and each
//   assignee gets one notice for all of them.
// - The text of the file is stored as text: escaped, and never a mention.
import { createHash } from 'node:crypto';
import { and, desc, eq, gt, inArray, isNull, notExists, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { agentEmployees, auditLog, labels, notifications, orgMembers, projects, taskActivity, taskAssignees, taskLabels, tasks, users } from '@deft/db/schema';
import { taskImports, type ImportedTask, type TaskImportRow } from '@deft/db/task-imports';
import { plainTextToHtml } from '@deft/shared/rich-text';
import { emitOrgTaskEvent } from '../socket.js';
import { resolveAttentionBySources, syncNotificationsToAttention } from './attention.js';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { db } from './db.js';
import { ProjectDeletedError } from './deleted-project.js';
import { labelNamedSql } from './guest-names.js';
import { NativeCreateError, nativeCreateRequestHash, nativeCreateWithExecutor } from './native-create.js';
import { emitVisibleNotifications } from './notification-delivery.js';
import { createNotificationsIfAllowed } from './notification-policy.js';
import { activeOrgMembershipWhere, OrgMembershipError, type OrgRole } from './org-membership.js';
import { isGuestRole, noticeSenderName, peopleViewer, personVisibleSql, visibleEmailSql } from './people-visibility.js';
import { GUEST_PROJECT_CREATE_REFUSAL, insertProject, projectNamingSchema, PROJECT_PREFIX_TAKEN } from './project-create.js';
import { visibleProjectSql } from './project-visibility.js';
import { taskAddRefusal } from './resolve-project-target.js';
import {
  dateOrderOf, matchPriority, matchStatus, namesIn, readDate, readTaskFile, SHARED_FIELDS, TASK_FILE_FIELDS, TASK_FILE_MAX_ROWS,
  withoutMentionTokens, withoutTrelloColour, type DateOrder, type TaskFile, type TaskFileField,
} from './task-csv.js';
import { reserveTaskNumberRange } from './task-numbering.js';
import { newTaskPlaces } from './task-place.js';
import { taskPrioritySchema, taskStatusSchema, type TaskPriority, type TaskStatus } from './task-priority.js';
import { visibleTaskSql } from './task-visibility.js';

export const UNDO_HOURS = 24;
const PREVIEW_ROWS = 20;
/** More than this is a column of other text matched with Labels by mistake. */
const MAX_NEW_LABELS = 500;
const MAX_TASK_LABELS = 20;
const MAX_OTHER_ASSIGNEES = 20;
const MAX_KEPT_TASKS = 50;

export type KeptTask = { key: string; title: string };

type Actor = { orgId: string; userId: string };
type Reader = Pick<CoreDatabaseTransaction, 'select' | 'execute'>;

const choices = <T extends z.ZodType>(to: T) => z.array(z.strictObject({ value: z.string(), to })).max(TASK_FILE_MAX_ROWS * 10).optional();

export const taskImportOptionsSchema = z.strictObject({
  project_id: z.string().min(1).max(200).optional(),
  new_project: projectNamingSchema.strict().optional(),
  /** The field of each column of the file, in order; null ignores it. Left out, the guess is used. */
  columns: z.array(z.enum(TASK_FILE_FIELDS).nullable()).max(500).optional(),
  statuses: choices(taskStatusSchema),
  priorities: choices(taskPrioritySchema),
  people: choices(z.string().min(1).max(200).nullable()),
  date_order: z.enum(['dmy', 'mdy']).optional(),
  skip_existing: z.boolean().default(true),
}).refine((value) => Boolean(value.project_id) !== Boolean(value.new_project), 'Choose one project');
export type TaskImportOptions = z.infer<typeof taskImportOptionsSchema>;

type PlannedTask = {
  line: number;
  title: string;
  description: string | null;
  status: TaskStatus;
  priority: TaskPriority;
  assignee_id: string | null;
  other_assignee_ids: string[];
  start_date: string | null;
  due_date: string | null;
  estimation: string | null;
  labels: string[];
  /** Its parent's place in the list of tasks. */
  parent: number | null;
};
type Problem = { line: number; title: string; messages: string[]; left_out: boolean };

const collapse = (value: string) => value.replace(/\s+/g, ' ').trim();
const sameName = (value: string) => collapse(value).normalize('NFC').toLowerCase();
const samePerson = (value: string) => sameName(value).normalize('NFKD').replace(/[\u0300-\u036f]/g, '');

/** The importer's role, for someone still in the workspace. */
async function importerRole(reader: Reader, actor: Actor): Promise<OrgRole> {
  const [member] = await reader.select({ role: orgMembers.role }).from(orgMembers)
    .where(activeOrgMembershipWhere(actor.orgId, actor.userId)).limit(1);
  if (!member) throw new OrgMembershipError();
  return member.role as OrgRole;
}

/**
 * The project the tasks go to, for someone who may add tasks to it or make it.
 * A project not made yet has no id, and its prefix has to be free unless
 * `anyPrefix`: an import sent again finds the project it made itself.
 */
async function importTarget(reader: Reader, actor: Actor, options: TaskImportOptions, anyPrefix = false) {
  await importerRole(reader, actor);
  if (options.new_project) {
    if ((await peopleViewer(actor.orgId, actor.userId, reader)).guest) {
      throw new NativeCreateError(GUEST_PROJECT_CREATE_REFUSAL.error, GUEST_PROJECT_CREATE_REFUSAL.code, 403);
    }
    const { name, prefix } = options.new_project;
    const [taken] = anyPrefix ? [] : await reader.select({ id: projects.id }).from(projects)
      .where(and(eq(projects.org_id, actor.orgId), eq(projects.prefix, prefix))).limit(1);
    if (taken) throw new NativeCreateError(PROJECT_PREFIX_TAKEN.error, PROJECT_PREFIX_TAKEN.code, 409);
    return { id: null, name, prefix };
  }
  const [project] = await reader.select({ id: projects.id, name: projects.name, prefix: projects.prefix, deleted: projects.is_deleted }).from(projects)
    .where(and(eq(projects.id, options.project_id!), eq(projects.org_id, actor.orgId), visibleProjectSql(actor.userId))).limit(1);
  if (!project) throw new NativeCreateError('Project not found', 'NOT_FOUND', 404);
  if (project.deleted) throw new ProjectDeletedError();
  const refusal = await taskAddRefusal(actor.orgId, actor.userId, project.id, reader);
  if (refusal) throw new NativeCreateError(refusal.error, refusal.code, 403);
  return { id: project.id, name: project.name, prefix: project.prefix };
}

/** The people a task can be given to here: active members the importer can see. Agents are not among them. */
async function assignablePeople(reader: Reader, actor: Actor) {
  const viewer = await peopleViewer(actor.orgId, actor.userId, reader);
  return reader.select({ id: users.id, name: users.name, email: sql<string | null>`${visibleEmailSql(viewer, users.id, users.email)}` }).from(users)
    .innerJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, actor.orgId), eq(orgMembers.is_active, true)))
    .where(and(
      eq(users.kind, 'human'), eq(users.is_agent, false), personVisibleSql(viewer, users.id),
      notExists(db.select({ id: agentEmployees.id }).from(agentEmployees).where(and(eq(agentEmployees.user_id, users.id), eq(agentEmployees.org_id, actor.orgId)))),
    ))
    .orderBy(users.name, users.id);
}

/** Each different value once, in the order of the file, with how often it is there. */
function counted(values: string[]): Array<{ value: string; count: number }> {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].map(([value, count]) => ({ value, count }));
}

/** What the file would make now, for this person and these choices. Writes nothing. */
async function planTaskImport(reader: Reader, actor: Actor, file: TaskFile, options: TaskImportOptions) {
  const project = await importTarget(reader, actor, options);
  const columns = options.columns ?? file.guess;
  const single = columns.filter((field): field is TaskFileField => field !== null && !SHARED_FIELDS.has(field));
  if (columns.length !== file.headers.length || new Set(single).size !== single.length) {
    throw new NativeCreateError('Match each field with one column of the file', 'VALIDATION_ERROR', 400);
  }
  const at = (field: TaskFileField) => columns.flatMap((own, index) => (own === field ? [index] : []));
  const cell = (row: TaskFile['rows'][number], field: TaskFileField) => { const index = columns.indexOf(field); return index < 0 ? '' : row.cells[index]!.trim(); };
  const namesOf = (row: TaskFile['rows'][number], field: TaskFileField) => at(field).flatMap((index) => namesIn(row.cells[index]!, file.ownExport));

  // Who each name of the file is.
  const people = await assignablePeople(reader, actor);
  // A name two people share means nobody until someone chooses.
  const idByName = new Map<string, string | null>();
  for (const person of people) {
    const name = samePerson(person.name);
    idByName.set(name, idByName.has(name) ? null : person.id);
  }
  const idByEmail = new Map(people.flatMap((person) => (person.email ? [[sameName(person.email), person.id] as const] : [])));
  const personOf = (value: string) => idByEmail.get(sameName(value)) ?? idByName.get(samePerson(value)) ?? null;
  const chosenPeople = new Map(options.people?.map((choice) => [choice.value, choice.to]));
  const known = new Map(people.map((person) => [person.id, person.name]));
  for (const id of chosenPeople.values()) {
    if (id !== null && !known.has(id)) throw new NativeCreateError('Choose people from this workspace', 'INVALID_ASSIGNEE', 400);
  }
  // "Lovelace, Ada" is one name when it is someone's.
  const assigneeNames = (row: TaskFile['rows'][number]) => {
    const whole = collapse(cell(row, 'assignee'));
    return whole && personOf(whole) ? [whole] : namesOf(row, 'assignee');
  };
  const peopleValues = counted(file.rows.flatMap((row) => [...new Set([...assigneeNames(row), ...namesOf(row, 'other_assignees')])]))
    .map(({ value, count }) => ({ value, count, to: chosenPeople.has(value) ? chosenPeople.get(value)! : personOf(value) }));
  const personFor = new Map(peopleValues.map(({ value, to }) => [value, to]));
  /** Why a name of the file is nobody, unless someone chose that. */
  const unmatched = (name: string) => (personFor.get(name) || chosenPeople.has(name) ? null
    : `${idByName.has(samePerson(name)) ? `More than one person here is called “${name}”` : `“${name}” isn’t someone you can assign here`}. The task comes in without them.`);

  const chosenStatuses = new Map(options.statuses?.map((choice) => [choice.value, choice.to]));
  const statuses = at('status').length === 0 ? [] : counted(file.rows.map((row) => collapse(cell(row, 'status'))))
    .map(({ value, count }) => ({ value, count, to: chosenStatuses.get(value) ?? (value === '' ? 'backlog' as const : matchStatus(value)) }));
  const statusFor = new Map(statuses.map(({ value, to }) => [value, to]));
  const chosenPriorities = new Map(options.priorities?.map((choice) => [choice.value, choice.to]));
  const priorities = at('priority').length === 0 ? [] : counted(file.rows.map((row) => collapse(cell(row, 'priority'))).filter(Boolean))
    .map(({ value, count }) => ({ value, count, to: chosenPriorities.get(value) ?? matchPriority(value) ?? 'p2' as const, known: matchPriority(value) !== null }));
  const priorityFor = new Map(priorities.map(({ value, to }) => [value, to]));

  const guessed = dateOrderOf(file.rows.flatMap((row) => [cell(row, 'start_date'), cell(row, 'due_date')]));
  const order: DateOrder | null = guessed.order ?? options.date_order ?? null;

  const missing = [
    ...(at('title').length === 0 ? ['title' as const] : []),
    ...(statuses.some(({ to }) => to === null) ? ['statuses' as const] : []),
    ...(order === null ? ['dates' as const] : []),
  ];

  // Only the titles this person can read: the answer never says that a hidden task exists.
  const existingTitles = new Set(!project.id || at('title').length === 0 ? [] : (await reader.select({ title: tasks.title }).from(tasks)
    .where(and(eq(tasks.org_id, actor.orgId), eq(tasks.project_id, project.id), eq(tasks.is_deleted, false), visibleTaskSql(actor.userId))))
    .map((task) => sameName(task.title)));

  const problems = new Map<number, Problem>();
  const problem = (row: number, title: string, message: string, leftOut = false) => {
    const entry = problems.get(row) ?? { line: file.rows[row]!.line, title, messages: [], left_out: false };
    entry.messages.push(message);
    entry.left_out ||= leftOut;
    problems.set(row, entry);
  };
  const trello = file.headers.includes('Card Name');
  const existing: Array<{ line: number; title: string }> = [];
  const planned: PlannedTask[] = [];
  /** Where each row of the file went in the list of tasks. */
  const placeOf = new Map<number, number>();
  if (at('title').length > 0) file.rows.forEach((row, index) => {
    const title = withoutMentionTokens(collapse(cell(row, 'title')));
    if (!title) return problem(index, '', 'No title. This row is left out.', true);
    if (row.cut) problem(index, title, 'This row has more cells than the header. The extra ones are left out.');
    if (existingTitles.has(sameName(title))) {
      existing.push({ line: row.line, title });
      if (options.skip_existing) return;
    }
    const dateIn = (field: 'start_date' | 'due_date', label: string) => {
      const text = cell(row, field);
      if (!text || !order) return null;
      const value = readDate(text, order);
      if (!value) problem(index, title, `${label} “${text.slice(0, 60)}” is not a date. It is left empty.`);
      return value;
    };
    const names = [...new Set([...assigneeNames(row), ...namesOf(row, 'other_assignees')])];
    for (const name of names) { const why = unmatched(name); if (why) problem(index, title, why); }
    const assignee = assigneeNames(row).flatMap((name) => personFor.get(name) ?? [])[0] ?? null;
    /** The first of a list, and a problem that names the rest. */
    const upTo = <T,>(list: T[], most: number, what: string, nameOf: (one: T) => string) => {
      if (list.length > most) problem(index, title, `A task takes up to ${most} ${what}. Left out: ${list.slice(most).map(nameOf).join(', ')}.`);
      return list.slice(0, most);
    };
    const rowLabels = [...new Map(namesOf(row, 'labels').map((label) => withoutMentionTokens(trello ? withoutTrelloColour(label) : label)).map((label) => [sameName(label), label])).values()];
    const others = [...new Set(names.flatMap((name) => personFor.get(name) ?? []))].filter((id) => id !== assignee);
    placeOf.set(index, planned.length);
    planned.push({
      line: row.line, title,
      description: plainTextToHtml(withoutMentionTokens(cell(row, 'description'))) || null,
      status: at('status').length === 0 ? 'backlog' : statusFor.get(collapse(cell(row, 'status'))) ?? 'backlog',
      priority: priorityFor.get(collapse(cell(row, 'priority'))) ?? 'p2',
      assignee_id: assignee,
      other_assignee_ids: upTo(others, MAX_OTHER_ASSIGNEES, 'other assignees', (id) => known.get(id)!),
      start_date: dateIn('start_date', 'Start date'),
      due_date: dateIn('due_date', 'Due date'),
      estimation: collapse(cell(row, 'estimate')) || null,
      labels: upTo(rowLabels, MAX_TASK_LABELS, 'labels', (label) => label),
      parent: null,
    });
  });

  // Parents: by key, then by another id of the row (Jira), then by title (Asana).
  if (at('parent_key').length > 0 && at('title').length > 0) {
    const rowsBy = (index: number) => {
      const found = new Map<string, number | null>();
      file.rows.forEach((row, rowIndex) => {
        const value = sameName(row.cells[index]!);
        if (value) found.set(value, found.has(value) ? null : rowIndex);
      });
      return found;
    };
    const indexes = [...at('key'), ...file.otherKeys.filter((index) => columns[index] !== 'key'), ...at('title')].map(rowsBy);
    const parentRow = (row: number): number | null | undefined => {
      const text = sameName(cell(file.rows[row]!, 'parent_key'));
      if (!text) return undefined;
      for (const index of indexes) if (index.get(text) !== undefined) return index.get(text)!;
      return null;
    };
    for (const [row, place] of placeOf) {
      const name = cell(file.rows[row]!, 'parent_key').slice(0, 60);
      const parent = parentRow(row);
      if (parent === undefined) continue;
      const task = planned[place]!;
      const alone = (why: string) => problem(row, task.title, `Parent “${name}” ${why}. The task is added without a parent.`);
      if (parent === null) { alone('is not one row of this file'); continue; }
      // Up to the highest ancestor that is imported: subtasks go one level deep.
      const seen = new Set([row]);
      const direct = parent;
      let top: number | null = null;
      for (let above: number | null | undefined = parent; above !== undefined && above !== null; above = parentRow(above)) {
        if (seen.has(above)) { top = null; break; }
        seen.add(above);
        if (placeOf.has(above)) top = above;
      }
      if (top === null) { alone(placeOf.has(direct) ? 'leads back to itself' : 'is not imported'); continue; }
      task.parent = placeOf.get(top)!;
      if (top !== direct) problem(row, task.title, `Subtasks go one level deep. The task is added under “${planned[task.parent]!.title.slice(0, 60)}”.`);
    }
  }

  const orgLabels = await reader.select({ id: labels.id, name: labels.name }).from(labels).where(and(eq(labels.org_id, actor.orgId), labelNamedSql(await peopleViewer(actor.orgId, actor.userId, reader)))).orderBy(labels.created_at, labels.id);
  const labelIds = new Map<string, string>();
  for (const label of orgLabels) if (!labelIds.has(sameName(label.name))) labelIds.set(sameName(label.name), label.id);
  // Everyone who can add tasks can also make labels (POST /api/tasks/labels), so none is ever dropped.
  const newLabels = [...new Map(planned.flatMap((task) => task.labels).filter((name) => !labelIds.has(sameName(name))).map((name) => [sameName(name), name])).values()];
  if (newLabels.length > MAX_NEW_LABELS) {
    throw new NativeCreateError(`This would create ${newLabels.length.toLocaleString('en-US')} labels. Match Labels with another column, or ignore it.`, 'TOO_MANY_LABELS', 400);
  }

  return {
    project, columns, people, known, statuses, priorities, peopleValues, order, askedDates: guessed.order === null ? guessed.example : null, missing,
    planned, existing, newLabels, labelIds,
    problems: [...problems].sort(([a], [b]) => a - b).map(([, entry]) => entry),
    // Not whether a label is new: someone may have made it since, and the tasks come out the same.
    digest: nativeCreateRequestHash([project.id, project.name, project.prefix, planned, existing.length]),
  };
}
type Plan = Awaited<ReturnType<typeof planTaskImport>>;

/** A task of the plan as the check shows it. */
const preview = (plan: Plan, task: PlannedTask) => ({
  line: task.line, title: task.title, has_description: task.description !== null, status: task.status, priority: task.priority,
  assignee: task.assignee_id ? plan.known.get(task.assignee_id)! : null,
  other_assignees: task.other_assignee_ids.map((id) => plan.known.get(id)!),
  start_date: task.start_date, due_date: task.due_date, estimate: task.estimation, labels: task.labels,
  parent: task.parent === null ? null : plan.planned[task.parent]!.title,
});

/** What the file holds and what importing it would make. Writes nothing. */
export async function checkTaskImport(actor: Actor, bytes: Uint8Array, options: TaskImportOptions) {
  // Refused before the file is read, and again with the rest of the plan.
  await importTarget(db, actor, options);
  const file = readTaskFile(bytes);
  const plan = await planTaskImport(db, actor, file, options);
  return {
    own_export: file.ownExport,
    columns: file.headers.map((name, at) => ({
      name, field: plan.columns[at]!, example: file.rows.find((row) => row.cells[at]!.trim())?.cells[at]!.trim().slice(0, 80) ?? '',
    })),
    statuses: plan.statuses,
    priorities: plan.priorities,
    people: plan.peopleValues,
    members: plan.people.map(({ id, name }) => ({ id, name })),
    dates: { order: plan.order, ask: plan.askedDates },
    missing: plan.missing,
    counts: {
      rows: file.rows.length,
      tasks: plan.planned.length,
      subtasks: plan.planned.filter((task) => task.parent !== null).length,
      assigned: plan.planned.filter((task) => task.assignee_id !== null).length,
      existing: plan.existing.length,
      left_out: plan.problems.filter((problem) => problem.left_out).length,
      new_labels: plan.newLabels.length,
    },
    preview: plan.planned.slice(0, PREVIEW_ROWS).map((task) => preview(plan, task)),
    existing: plan.existing,
    problems: plan.problems,
    digest: plan.digest,
  };
}
export type TaskImportCheck = Awaited<ReturnType<typeof checkTaskImport>>;

const undoUntil = (row: Pick<TaskImportRow, 'imported_at'>) => new Date(row.imported_at.getTime() + UNDO_HOURS * 60 * 60 * 1000);

const importView = (row: TaskImportRow, project: { id: string; name: string; prefix: string }, keptTasks: KeptTask[] = []) => ({
  id: row.id,
  project,
  file_name: row.file_name,
  task_count: row.task_count,
  imported_at: row.imported_at.toISOString(),
  undo_until: undoUntil(row).toISOString(),
  undone: row.undone_at ? { removed: row.removed_count!, kept: row.kept_count!, kept_tasks: keptTasks } : null,
});

/**
 * The kept tasks of an undone import that this person may see now, capped at MAX_KEPT_TASKS. The membership is asked
 * here again: they may have been removed while the undo waited.
 */
async function visibleKeptTasks(reader: Reader, actor: Actor, row: TaskImportRow): Promise<KeptTask[]> {
  const keptIds = row.made.filter((task) => task.kept).map((task) => task.id);
  if (keptIds.length === 0) return [];
  const rows = await reader.select({ prefix: projects.prefix, number: tasks.number, title: tasks.title })
    .from(tasks)
    .innerJoin(projects, and(eq(projects.id, tasks.project_id), eq(projects.org_id, tasks.org_id)))
    .innerJoin(orgMembers, activeOrgMembershipWhere(actor.orgId, actor.userId))
    .where(and(
      eq(tasks.org_id, actor.orgId),
      inArray(tasks.id, keptIds),
      eq(tasks.is_deleted, false),
      visibleTaskSql(actor.userId),
    ))
    .orderBy(tasks.number, tasks.id)
    .limit(MAX_KEPT_TASKS);
  return rows.map((task) => ({ key: `${task.prefix}-${task.number}`, title: task.title }));
}

const LABEL_COLOURS = ['#DC2626', '#F59E0B', '#10B981', '#3B82F6', '#8B5CF6', '#EC4899', '#14B8A6', '#6366F1'];
/** The colour the label picker gives a new label of this name. */
function labelColour(name: string): string {
  let hash = 0;
  for (let at = 0; at < name.length; at += 1) hash = (hash * 31 + name.charCodeAt(at)) | 0;
  return LABEL_COLOURS[Math.abs(hash) % LABEL_COLOURS.length]!;
}

/** Makes every task of the plan, its labels, people and history, and the record that can undo it. */
async function writeTaskImport(tx: CoreDatabaseTransaction, actor: Actor, plan: Plan, fileName: string): Promise<TaskImportRow> {
  const project = plan.project.id ? plan.project : await insertProject(tx, { org_id: actor.orgId, name: plan.project.name, prefix: plan.project.prefix });
  if (!project) throw new NativeCreateError(PROJECT_PREFIX_TAKEN.error, PROJECT_PREFIX_TAKEN.code, 409);
  const projectId = project.id!;
  const now = new Date();
  const labelIds = new Map(plan.labelIds);
  if (plan.newLabels.length > 0) {
    const made = await tx.insert(labels).values(plan.newLabels.map((name) => ({ org_id: actor.orgId, name, color: labelColour(name) }))).returning({ id: labels.id, name: labels.name });
    for (const label of made) labelIds.set(sameName(label.name), label.id);
  }
  const { firstNumber } = await reserveTaskNumberRange({ projectId, orgId: actor.orgId, count: plan.planned.length, executor: tx });
  const ids = plan.planned.map(() => crypto.randomUUID());
  const made: ImportedTask[] = plan.planned.map((task, at) => ({
    id: ids[at]!, label_ids: [...new Set(task.labels.map((name) => labelIds.get(sameName(name))!))], assignee_ids: task.other_assignee_ids,
  }));
  const places = await newTaskPlaces(tx, actor.orgId, projectId, plan.planned.length);
  await tx.insert(tasks).values(plan.planned.map((task, at) => ({
    id: ids[at]!, org_id: actor.orgId, project_id: projectId, number: firstNumber + at, title: task.title, description: task.description,
    status: task.status, priority: task.priority, assignee_id: task.assignee_id, created_by: actor.userId,
    start_date: task.start_date ? new Date(`${task.start_date}T00:00:00.000Z`) : null, due_date: task.due_date ? new Date(`${task.due_date}T00:00:00.000Z`) : null,
    estimation: task.estimation, parent_task_id: task.parent === null ? null : ids[task.parent]!,
    // After the tasks of the project, in the order of the file.
    sort_order: places[at]!, created_at: now, updated_at: now,
  })));
  await tx.insert(taskActivity).values(ids.map((id) => ({ org_id: actor.orgId, task_id: id, user_id: actor.userId, action: 'created', created_at: now, updated_at: now })));
  const labelRows = made.flatMap((task) => task.label_ids.map((label_id) => ({ task_id: task.id, label_id })));
  for (let from = 0; from < labelRows.length; from += 5_000) await tx.insert(taskLabels).values(labelRows.slice(from, from + 5_000));
  const peopleRows = made.flatMap((task) => task.assignee_ids.map((user_id) => ({ task_id: task.id, user_id })));
  for (let from = 0; from < peopleRows.length; from += 5_000) await tx.insert(taskAssignees).values(peopleRows.slice(from, from + 5_000));

  const [row] = await tx.insert(taskImports).values({
    org_id: actor.orgId, project_id: projectId, created_by: actor.userId, file_name: fileName, task_count: made.length, made, imported_at: now,
  }).returning();
  await tx.insert(auditLog).values({
    org_id: actor.orgId, actor_type: 'user', actor_id: actor.userId, action: 'tasks_imported', entity_type: 'task_import', entity_id: row!.id,
    after_state: { project_id: projectId, project_created: !plan.project.id, task_count: made.length, new_label_count: plan.newLabels.length },
  });
  return row!;
}

/**
 * One notice for each person the import gave tasks to, however many. Sent once
 * the import is there: it holds up nobody who works in the project, and there
 * is never a notice for an import that did not happen.
 */
async function sendNotices(actor: Actor, plan: Plan, row: TaskImportRow, project: { name: string; prefix: string }) {
  const given = new Map<string, number[]>();
  plan.planned.forEach((task, at) => {
    for (const id of [task.assignee_id, ...task.other_assignee_ids]) {
      if (id && id !== actor.userId) given.set(id, [...(given.get(id) ?? []), at]);
    }
  });
  if (given.size === 0) return;
  const [importer] = await db.select({ name: users.name }).from(users).where(eq(users.id, actor.userId)).limit(1);
  const [first] = await db.select({ number: tasks.number }).from(tasks).where(and(eq(tasks.id, row.made[0]!.id), eq(tasks.org_id, actor.orgId))).limit(1);
  const roles = await db.select({ id: orgMembers.user_id, role: orgMembers.role }).from(orgMembers)
    .where(and(eq(orgMembers.org_id, actor.orgId), eq(orgMembers.is_active, true), inArray(orgMembers.user_id, [...given.keys()])));
  const guests = new Set(roles.filter(({ role }) => isGuestRole(role)).map(({ id }) => id));
  const notices = [];
  for (const [userId, places] of given) {
    // Only a guest may not know who the importer is.
    const sender = guests.has(userId) ? await noticeSenderName(actor.orgId, { id: actor.userId, name: importer?.name }, userId) : importer?.name.trim() || 'Someone';
    const key = `${project.prefix}-${first!.number + places[0]!}`;
    const one = places.length === 1;
    notices.push({
      org_id: actor.orgId, user_id: userId, type: 'task_assigned' as const,
      title: `${sender} assigned you ${one ? key : `${places.length} tasks`}`,
      body: one ? plan.planned[places[0]!]!.title : `Imported into ${project.name}`,
      link: one ? `/tasks?task=${key}` : '/tasks?view=my',
      metadata: { import_id: row.id, ...(one ? { task_id: row.made[places[0]!]!.id } : { task_ids: places.map((at) => row.made[at]!.id), grouped: true, kind: 'task_import' }) },
    });
  }
  const sent = await createNotificationsIfAllowed(notices, { channel: 'tasks' });
  // Now rather than when the queue comes to it, so an undo finds every Inbox item it has to resolve.
  await syncNotificationsToAttention(sent);
  await emitVisibleNotifications(sent);
}

/**
 * Imports what was checked, all of it or nothing. `digest` is the check's: when
 * the file, the project or the people would now give something else, nothing is
 * made. `key` names this one import: sent again, it answers with what was made.
 */
export async function runTaskImport(actor: Actor, bytes: Uint8Array, fileName: string, options: TaskImportOptions, digest: string, key: string) {
  // Refused before the file is read, and again with the rest of the plan.
  await importTarget(db, actor, options, true);
  const file = readTaskFile(bytes);
  let imported: Plan | null = null;
  const { row, project, replayed } = await db.transaction(async (tx) => {
    const reading = tx as CoreDatabaseTransaction;
    await importerRole(reading, actor);
    const { value: done, replayed: again } = await nativeCreateWithExecutor<TaskImportRow>(reading, {
      orgId: actor.orgId, userId: actor.userId, operation: 'task-import', key,
      payload: { file: createHash('sha256').update(bytes).digest('hex'), options, digest },
      replay: async (_tx, id) => (await reading.select().from(taskImports)
        .where(and(eq(taskImports.id, id), eq(taskImports.org_id, actor.orgId), eq(taskImports.created_by, actor.userId))).limit(1))[0],
      create: async () => {
        // The imports of a workspace take turns, so the second sees the titles and labels of the first.
        await reading.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`task-import:${actor.orgId}`}, 0))`);
        if (options.project_id) {
          await reading.select({ id: projects.id }).from(projects).where(and(eq(projects.id, options.project_id), eq(projects.org_id, actor.orgId))).for('update');
        }
        const plan = await planTaskImport(reading, actor, file, options);
        if (plan.missing.length > 0) throw new NativeCreateError('Match the title, every status and the dates first', 'IMPORT_NOT_READY', 400);
        if (plan.digest !== digest) throw new NativeCreateError('Something changed since you checked this file. Look at it again before you import.', 'IMPORT_CHANGED', 409);
        if (plan.planned.length === 0) throw new NativeCreateError('There is nothing to import from this file', 'NOTHING_TO_IMPORT', 400);
        const made = await writeTaskImport(reading, actor, plan, fileName);
        imported = plan;
        return made;
      },
    });
    const [target] = await reading.select({ id: projects.id, name: projects.name, prefix: projects.prefix }).from(projects)
      .where(and(eq(projects.id, done.project_id), eq(projects.org_id, actor.orgId))).limit(1);
    return { row: done, project: target!, replayed: again };
  }).catch((error: unknown) => {
    // Someone else took the prefix in the same moment.
    const cause = (error as { cause?: { code?: string; constraint?: string } })?.cause ?? error as { code?: string; constraint?: string };
    if (cause?.code === '23505' && cause.constraint === 'project_prefix_unique') throw new NativeCreateError(PROJECT_PREFIX_TAKEN.error, PROJECT_PREFIX_TAKEN.code, 409);
    throw error;
  });

  const plan = imported as Plan | null;
  if (plan) {
    emitOrgTaskEvent(actor.orgId, 'task:created', { task_ids: row.made.map((task) => task.id), project_id: row.project_id });
    try {
      await sendNotices(actor, plan, row, project);
    } catch {
      console.error('Failed to deliver the notices of a task import');
    }
  }
  const keptTasks = row.undone_at ? await visibleKeptTasks(db, actor, row) : [];
  return { import: importView(row, project, keptTasks), replayed };
}

/** The imports of the last day that this person can still undo: their own, and everyone's for an owner or admin. */
export async function undoableTaskImports(actor: Actor) {
  const role = await importerRole(db, actor);
  const rows = await db.select({ row: taskImports, project: { id: projects.id, name: projects.name, prefix: projects.prefix }, importer: users.name })
    .from(taskImports)
    .innerJoin(projects, and(eq(projects.id, taskImports.project_id), eq(projects.org_id, taskImports.org_id)))
    .innerJoin(users, eq(users.id, taskImports.created_by))
    .where(and(
      eq(taskImports.org_id, actor.orgId), isNull(taskImports.undone_at), gt(taskImports.imported_at, new Date(Date.now() - UNDO_HOURS * 60 * 60 * 1000)),
      role === 'owner' || role === 'admin' ? undefined : eq(taskImports.created_by, actor.userId),
      eq(projects.is_deleted, false), visibleProjectSql(actor.userId),
    ))
    .orderBy(desc(taskImports.imported_at)).limit(20);
  return rows.map(({ row: taskImport, project, importer }) => ({ ...importView(taskImport, project), importer: taskImport.created_by === actor.userId ? null : importer }));
}

/**
 * Which tasks of an import an undo deletes: those still as it made them, that
 * nobody has used. A task deleted since is neither removed nor kept. Used is:
 * anything changed on the task itself, its history, labels or people; anything
 * added to it (a comment, a reaction, a file, a watcher, a tag, a clip, a
 * subtask from elsewhere); and anything that points at it or it points at (a
 * task, a document, a page, an app's record, a mention). Notices, nudges and
 * marks of possible duplicates are made by Deft itself and keep nothing.
 * The used tasks are worked out once, for all of them: the tasks are held
 * meanwhile. Tables without an org_id are read through `mine`, which has it:
 * in the end only its tasks count. Links, subtasks, files, reactions, tags,
 * clips and native references are asked for with the ids themselves: joined to
 * `mine`, which the planner takes for one task, whole tables or `mine` could
 * be read again per row.
 */
async function sortForUndo(tx: CoreDatabaseTransaction, row: TaskImportRow): Promise<{ removed: string[]; kept: string[] }> {
  const org = sql`${row.org_id}::text`;
  const ids = sql`${sql.param(row.made.map((task) => task.id))}::text[]`;
  const result = await tx.execute(sql`
    WITH made AS MATERIALIZED (
      SELECT entry->>'id' AS id, entry->'label_ids' AS label_ids, entry->'assignee_ids' AS assignee_ids
      FROM jsonb_array_elements(${JSON.stringify(row.made)}::jsonb) entry
    ), mine AS MATERIALIZED (
      SELECT t.id, t.parent_task_id, t.updated_at = i.imported_at AS same, made.label_ids, made.assignee_ids
      FROM made
      JOIN task_imports i ON i.id = ${row.id} AND i.org_id = ${org}
      JOIN tasks t ON t.id = made.id AND t.org_id = ${org} AND t.is_deleted = false
    ), labels_then AS (
      SELECT mine.id, label_id FROM mine, jsonb_array_elements_text(mine.label_ids) label_id
    ), labels_now AS (
      SELECT mine.id, l.label_id FROM task_labels l JOIN mine ON mine.id = l.task_id
    ), people_then AS (
      SELECT mine.id, user_id FROM mine, jsonb_array_elements_text(mine.assignee_ids) user_id
    ), people_now AS (
      SELECT mine.id, p.user_id FROM task_assignees p JOIN mine ON mine.id = p.task_id
    ), used AS (
      SELECT id FROM mine WHERE NOT same
      UNION SELECT mine.id FROM mine LEFT JOIN task_activity a ON a.task_id = mine.id AND a.org_id = ${org} GROUP BY mine.id HAVING count(a.id) <> 1
      UNION SELECT id FROM (SELECT * FROM labels_then EXCEPT SELECT * FROM labels_now) gone
      UNION SELECT id FROM (SELECT * FROM labels_now EXCEPT SELECT * FROM labels_then) added
      UNION SELECT id FROM (SELECT * FROM people_then EXCEPT SELECT * FROM people_now) gone
      UNION SELECT id FROM (SELECT * FROM people_now EXCEPT SELECT * FROM people_then) added
      UNION SELECT w.task_id FROM task_watchers w JOIN mine ON mine.id = w.task_id
      UNION SELECT source_task_id FROM task_relationships WHERE source_task_id = ANY(${ids})
      UNION SELECT target_task_id FROM task_relationships WHERE target_task_id = ANY(${ids})
      UNION SELECT c.task_id FROM task_comments c JOIN mine ON mine.id = c.task_id WHERE c.org_id = ${org}
      UNION SELECT task_id FROM task_reactions WHERE org_id = ${org} AND task_id = ANY(${ids})
      UNION SELECT f.task_id FROM task_attachments f JOIN mine ON mine.id = f.task_id WHERE f.org_id = ${org}
      UNION SELECT task_id FROM files WHERE org_id = ${org} AND task_id = ANY(${ids})
      UNION SELECT s.task_id FROM task_sign_offs s JOIN mine ON mine.id = s.task_id WHERE s.org_id = ${org}
      UNION SELECT d.task_id FROM task_document_links d JOIN mine ON mine.id = d.task_id WHERE d.org_id = ${org}
      UNION SELECT s.task_id FROM workflow_web_sends s JOIN mine ON mine.id = s.task_id WHERE s.org_id = ${org}
      UNION SELECT w.source_id FROM wiki_citations w
        WHERE w.source_type = 'task' AND w.source_id = ANY(${ids}) AND (
          w.org_id = ${org}
          OR (w.org_id IS NULL AND EXISTS (
            SELECT 1 FROM wiki_pages p WHERE p.id = w.page_id AND p.org_id = ${org}
          ))
        )
      UNION SELECT x.source_id FROM cross_references x JOIN mine ON mine.id = x.source_id WHERE x.org_id = ${org} AND x.source_type = 'task'
      UNION SELECT x.target_id FROM cross_references x JOIN mine ON mine.id = x.target_id WHERE x.org_id = ${org} AND x.target_type = 'task'
      UNION SELECT h.task_id FROM task_time_entries h JOIN mine ON mine.id = h.task_id WHERE h.org_id = ${org} AND h.is_deleted = false
      UNION SELECT entity_id FROM entity_tags WHERE org_id = ${org} AND entity_type = 'task' AND entity_id = ANY(${ids})
      UNION SELECT context_id FROM clips WHERE org_id = ${org} AND context_type = 'task' AND is_deleted = false AND context_id = ANY(${ids})
      UNION SELECT e.target_resource_id FROM resource_relation_edges e JOIN mine ON mine.id = e.target_resource_id
        WHERE e.org_id = ${org} AND e.target_provider_kind = 'core' AND e.target_resource_type = 'task' AND e.is_deleted = false
      UNION SELECT s.source_resource_id FROM resource_relation_sets s JOIN mine ON mine.id = s.source_resource_id
        JOIN resource_relation_edges e ON e.relation_set_id = s.id AND e.org_id = ${org} AND e.is_deleted = false
        WHERE s.org_id = ${org} AND s.source_provider_kind = 'core' AND s.source_resource_type = 'task'
      UNION SELECT ref->>'resource_id' FROM native_reference_states n CROSS JOIN LATERAL jsonb_array_elements(n.current_refs) ref
        WHERE n.org_id = ${org} AND n.is_deleted = false AND n.current_refs <> '[]'::jsonb AND ref->>'resource_type' = 'task' AND (ref->>'resource_id') = ANY(${ids})
      UNION SELECT mine.id FROM project_updates u JOIN mine ON strpos(u.note, mine.id) > 0 WHERE u.org_id = ${org} AND u.deleted_at IS NULL AND strpos(u.note, 'deft') > 0
      UNION SELECT parent_task_id FROM tasks WHERE org_id = ${org} AND is_deleted = false AND parent_task_id = ANY(${ids}) AND id <> ALL(${ids})
    )
    SELECT mine.id, mine.parent_task_id, used.id IS NULL AS untouched FROM mine LEFT JOIN used ON used.id = mine.id`);
  const found = (result as unknown as { rows: Array<{ id: string; parent_task_id: string | null; untouched: boolean }> }).rows;
  // A task that stays keeps its parent.
  const needed = new Set(found.filter((task) => !task.untouched).map((task) => task.parent_task_id));
  const removed = found.filter((task) => task.untouched && !needed.has(task.id)).map((task) => task.id);
  const removedSet = new Set(removed);
  const kept = found.filter((task) => !removedSet.has(task.id)).map((task) => task.id);
  return { removed, kept };
}

/** Deletes what an import made, except the tasks that somebody changed since. Asked again, it answers with what it did. */
export async function undoTaskImport(actor: Actor, importId: string) {
  const { row, project, removed, keptTasks } = await db.transaction(async (tx) => {
    const reading = tx as CoreDatabaseTransaction;
    const role = await importerRole(reading, actor);
    const [found] = await reading.select().from(taskImports)
      .where(and(eq(taskImports.id, importId), eq(taskImports.org_id, actor.orgId),
        role === 'owner' || role === 'admin' ? undefined : eq(taskImports.created_by, actor.userId)))
      .limit(1).for('update');
    const [target] = !found ? [] : await reading.select({ id: projects.id, name: projects.name, prefix: projects.prefix, deleted: projects.is_deleted }).from(projects)
      .where(and(eq(projects.id, found.project_id), eq(projects.org_id, actor.orgId), visibleProjectSql(actor.userId))).limit(1);
    if (!found || !target) throw new NativeCreateError('Import not found', 'NOT_FOUND', 404);
    const shown = { id: target.id, name: target.name, prefix: target.prefix };
    if (found.undone_at) return { row: found, project: shown, removed: [], keptTasks: await visibleKeptTasks(reading, actor, found) };
    if (undoUntil(found) <= new Date()) throw new NativeCreateError(`An import can be undone for ${UNDO_HOURS} hours. This one is older.`, 'UNDO_EXPIRED', 409);
    if (target.deleted) throw new ProjectDeletedError();
    // Held while they are looked at, so a change that is on its way is either seen here or comes too late.
    await reading.select({ id: tasks.id }).from(tasks)
      .where(and(eq(tasks.org_id, actor.orgId), inArray(tasks.id, found.made.map((task) => task.id)))).orderBy(tasks.id).for('update');
    const { removed: ids, kept } = await sortForUndo(reading, found);
    const now = new Date();
    if (ids.length > 0) {
      await reading.update(tasks).set({ is_deleted: true, updated_at: now }).where(and(eq(tasks.org_id, actor.orgId), inArray(tasks.id, ids)));
      await reading.insert(taskActivity).values(ids.map((id) => ({ org_id: actor.orgId, task_id: id, user_id: actor.userId, action: 'deleted' })));
    }
    const keptSet = new Set(kept);
    const made: ImportedTask[] = keptSet.size > 0
      ? found.made.map((task) => (keptSet.has(task.id) ? { ...task, kept: true } : task))
      : found.made;
    const [undone] = await reading.update(taskImports).set({ made, undone_at: now, undone_by: actor.userId, removed_count: ids.length, kept_count: kept.length })
      .where(and(eq(taskImports.id, found.id), eq(taskImports.org_id, actor.orgId))).returning();
    await reading.insert(auditLog).values({
      org_id: actor.orgId, actor_type: 'user', actor_id: actor.userId, action: 'task_import_undone', entity_type: 'task_import', entity_id: found.id,
      before_state: { project_id: found.project_id, task_count: found.task_count }, after_state: { removed_count: ids.length, kept_count: kept.length },
    });
    return { row: undone!, project: shown, removed: ids, keptTasks: await visibleKeptTasks(reading, actor, undone!) };
  });

  if (removed.length > 0) emitOrgTaskEvent(actor.orgId, 'task:deleted', { task_ids: removed, project_id: row.project_id });
  if (removed.length > 0) {
    // What told of the removed tasks is done with. A notice of several tasks stays while one of them does.
    try {
      const over = and(eq(notifications.org_id, actor.orgId), or(
        inArray(sql`${notifications.metadata}->>'task_id'`, removed),
        and(sql`${notifications.metadata}->>'import_id' = ${row.id}`, sql`${notifications.metadata} ? 'task_ids'`, notExists(db.select({ id: tasks.id }).from(tasks)
          .where(and(eq(tasks.org_id, actor.orgId), eq(tasks.is_deleted, false), sql`${notifications.metadata}->'task_ids' ? ${tasks.id}`,
            inArray(tasks.id, row.made.map((task) => task.id)))))),
      ));
      const read = await db.update(notifications).set({ is_read: true }).where(over).returning({ id: notifications.id });
      await resolveAttentionBySources({ orgId: actor.orgId, sourceType: 'task', sourceIds: [...read.map(({ id }) => id), ...removed], resolution: 'task_import_undone', actorUserId: actor.userId });
    } catch {
      console.error('Failed to clear the notices of an undone task import');
    }
  }
  return importView(row, project, keptTasks);
}

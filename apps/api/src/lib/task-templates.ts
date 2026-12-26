// A workspace's own task templates: what is stored, who may see and change it.
//
// Everyone in the workspace except guests sees a workspace template. Its
// author, admins and owners change it. A built-in template (org_id NULL) is
// seen by everyone and changed by nobody.
//
// `tasks` holds, per task: title, description (HTML that carries text only),
// status, priority, label names, estimate, days from the start and subtasks
// one level deep. Older rows have no estimate and no subtasks.
import { and, asc, eq, inArray, isNull, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { z } from 'zod';
import { descriptionToPlainText, plainTextToHtml } from '@deft/shared/rich-text';
import { nativeMentionChipsToTokens } from '@deft/shared';
import { labels, orgMembers, projects, taskLabels, tasks, taskTemplates, users } from '@deft/db/schema';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { db } from './db.js';
import { nativeCreateRequestHash } from './native-create.js';
import type { OrgRole } from './org-membership.js';
import { fullWorkspaceViewSql } from './people-visibility-sql.js';
import { visibleProjectSql } from './project-visibility.js';
import { dueDay } from './task-dates.js';
import { taskPrioritySchema, taskStatusSchema } from './task-priority.js';
import { visibleTaskSql } from './task-visibility.js';

export const MAX_TEMPLATE_TASKS = 200;
/** All the text of one template, as stored. */
const MAX_TEMPLATE_BYTES = 1_000_000;
const MAX_OFFSET_DAYS = 3650;
const DAY_MS = 86_400_000;

export type TemplateSubtask = {
  title: string;
  description?: string;
  status?: string;
  priority?: string;
  labels?: string[];
  estimation?: string;
  due_offset_days?: number;
};
export type TemplateTask = TemplateSubtask & { subtasks?: TemplateSubtask[] };
export type TaskTemplateRow = typeof taskTemplates.$inferSelect;

export class TaskTemplateError extends Error {
  constructor(message: string, public code: string, public status: 400 | 403 | 404 | 409) { super(message); }
}

export const TEMPLATE_NOT_FOUND = () => new TaskTemplateError('Template not found', 'NOT_FOUND', 404);

// ── Input ─────────────────────────────────────────────────────────────────

// PostgreSQL stores no NUL character.
const text = (max: number) => z.string().max(max).refine((value) => !value.includes('\u0000'));
export const templateNameSchema = text(200).trim().min(1);
export const templateDescriptionSchema = text(2000).trim().nullable();
/** A real calendar date, YYYY-MM-DD, that stays one when a template's days are added. */
export const calendarDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((day) => {
    const time = Date.parse(day);
    return day >= '1900-01-01' && day <= '2200-12-31' && Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day;
  });

const subtaskInput = z.object({
  title: text(10_000).trim().min(1),
  description: text(200_000).nullable().optional(),
  status: taskStatusSchema.optional(),
  priority: taskPrioritySchema.optional(),
  labels: z.array(text(500).trim().min(1)).max(50).optional(),
  estimation: text(500).nullable().optional(),
  due_offset_days: z.number().int().min(-MAX_OFFSET_DAYS).max(MAX_OFFSET_DAYS).nullable().optional(),
}).strict();
export const templateTasksSchema = z.array(subtaskInput.extend({
  subtasks: z.array(subtaskInput).max(MAX_TEMPLATE_TASKS).optional(),
})).min(1).max(MAX_TEMPLATE_TASKS)
  .refine((list) => countTemplateTasks(list) <= MAX_TEMPLATE_TASKS, `A template holds up to ${MAX_TEMPLATE_TASKS} tasks, subtasks included`);

export function countTemplateTasks(list: ReadonlyArray<{ subtasks?: readonly unknown[] }>): number {
  return list.reduce((sum, task) => sum + 1 + (task.subtasks?.length ?? 0), 0);
}

const LEFT_OUT: Record<string, string> = { person: 'person', task: 'task', wiki_page: 'page', document: 'document' };

/**
 * A description as a template keeps it: text only. A mention becomes the
 * person's name without its @, so nobody is told by a task made from the
 * template; a mention of a task, page or document becomes that word, since
 * its title may be hidden from the people who see the template.
 */
export function templateDescription(value: string | null | undefined, names: ReadonlyMap<string, string> = new Map()): string | undefined {
  if (!value) return undefined;
  const plain = descriptionToPlainText(nativeMentionChipsToTokens(value))
    .replace(/@?\[\[deft:(person|task|wiki_page|document):([^\]\s]+)\]\]/g, (_, kind: string, id: string) =>
      (kind === 'person' && names.get(id)) || LEFT_OUT[kind]!)
    .replace(/<@[^|>\s]+\|([^>]+)>/g, '$1');
  return plainTextToHtml(plain) || undefined;
}

const MAX_OFFSET_TEXT = MAX_OFFSET_DAYS.toLocaleString('en-US');
const dayText = (day: string) => new Date(day).toLocaleDateString('en-US', { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' });

/** Refuses due dates the editor would refuse. `chosen` is the start day the person picked, if any. */
function assertOffsets(start: string, dueDays: string[], chosen: string | undefined) {
  const away = (day: string) => Math.abs(Date.parse(day) - Date.parse(start));
  const far = dueDays.reduce((one, other) => (away(other) > away(one) ? other : one));
  if (away(far) <= MAX_OFFSET_DAYS * DAY_MS) return;
  throw new TaskTemplateError(chosen
    ? `A due date can be up to ${MAX_OFFSET_TEXT} days from the start, and one of these tasks is due ${dayText(far)}. Choose a start day closer to it.`
    : `A due date can be up to ${MAX_OFFSET_TEXT} days from the start, but these tasks have dates from ${dayText(start)} to ${dayText(far)}. Leave out the tasks that are far off, or change their dates.`,
  'DATES_TOO_FAR', 400);
}

const mentionedPeople = (value: string | null) =>
  value ? [...nativeMentionChipsToTokens(value).matchAll(/\[\[deft:person:([^\]\s]+)\]\]/g)].map((match) => match[1]!) : [];

function uniqueLabels(names: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  return (names ?? []).filter((name) => {
    const key = name.trim().toLowerCase();
    return key && !seen.has(key) && seen.add(key);
  });
}

function storedTask(task: z.infer<typeof subtaskInput>): TemplateSubtask {
  const description = templateDescription(task.description);
  const names = uniqueLabels(task.labels);
  return {
    title: task.title,
    ...(description ? { description } : {}),
    ...(task.status ? { status: task.status } : {}),
    ...(task.priority ? { priority: task.priority } : {}),
    ...(names.length ? { labels: names } : {}),
    ...(task.estimation ? { estimation: task.estimation } : {}),
    ...(typeof task.due_offset_days === 'number' ? { due_offset_days: task.due_offset_days } : {}),
  };
}

/** Checked input as it is stored. */
export function storedTemplateTasks(input: z.infer<typeof templateTasksSchema>): TemplateTask[] {
  return assertSize(input.map((task) => ({
    ...storedTask(task),
    ...(task.subtasks?.length ? { subtasks: task.subtasks.map(storedTask) } : {}),
  })));
}

function assertSize(list: TemplateTask[]): TemplateTask[] {
  if (Buffer.byteLength(JSON.stringify(list)) > MAX_TEMPLATE_BYTES) {
    throw new TaskTemplateError('This template is too large. Leave out some tasks or shorten their descriptions.', 'TEMPLATE_TOO_LARGE', 400);
  }
  return list;
}

/** Stored tasks for applying: what an older row lacks or misspells gets the default. */
export function readTemplateTasks(stored: unknown): TemplateTask[] {
  if (!Array.isArray(stored)) return [];
  const read = (value: unknown): TemplateSubtask | null => {
    const task = value as Record<string, unknown> | null;
    if (!task || typeof task.title !== 'string' || !task.title) return null;
    return {
      title: task.title,
      description: typeof task.description === 'string' && task.description ? task.description : undefined,
      status: taskStatusSchema.safeParse(task.status).data ?? 'backlog',
      priority: taskPrioritySchema.safeParse(task.priority).data ?? 'p2',
      labels: uniqueLabels(Array.isArray(task.labels) ? task.labels.filter((name): name is string => typeof name === 'string') : []),
      estimation: typeof task.estimation === 'string' && task.estimation ? task.estimation : undefined,
      due_offset_days: typeof task.due_offset_days === 'number' && Number.isFinite(task.due_offset_days) ? Math.trunc(task.due_offset_days) : undefined,
    };
  };
  return stored.flatMap((value) => {
    const task = read(value);
    if (!task) return [];
    const nested = (value as { subtasks?: unknown }).subtasks;
    return [{ ...task, subtasks: Array.isArray(nested) ? nested.map(read).filter((item): item is TemplateSubtask => item !== null) : [] }];
  });
}

/** The day `offset` days after `start`, stored as every due date is: midnight UTC. */
export const dueFromStart = (start: string, offset: number) => new Date(Date.parse(start) + offset * DAY_MS);

// ── Who ───────────────────────────────────────────────────────────────────

export type TemplateEditor = { id: string; orgId: string; role: OrgRole };

/** The caller as someone who may make templates: an active member, admin or owner who is a person. */
export async function requireTemplateEditor(orgId: string, userId: string, executor: Pick<typeof db, 'select'> = db): Promise<TemplateEditor> {
  const [row] = await executor.select({ role: orgMembers.role, kind: users.kind }).from(orgMembers)
    .innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, userId), eq(orgMembers.is_active, true)))
    .limit(1);
  if (!row || row.role === 'guest' || row.kind !== 'human') {
    throw new TaskTemplateError('Only members, admins and owners of the workspace can make templates.', 'FORBIDDEN', 403);
  }
  return { id: userId, orgId, role: row.role as OrgRole };
}

export function canManageTemplate(editor: TemplateEditor | null, template: Pick<TaskTemplateRow, 'org_id' | 'created_by'>): boolean {
  return editor !== null && template.org_id === editor.orgId
    && (editor.role === 'owner' || editor.role === 'admin' || template.created_by === editor.id);
}

/** Live templates `userId` may see: the built-in ones, and the workspace's own unless they are a guest. */
export function visibleTemplateSql(userId: string, orgId: string): SQL {
  return and(eq(taskTemplates.is_deleted, false), or(
    isNull(taskTemplates.org_id),
    and(eq(taskTemplates.org_id, orgId), fullWorkspaceViewSql(userId, sql`${orgId}`)),
  ))!;
}

/** True when `templateId` names a workspace template and `userId` is a guest of `orgId`. Never NULL. */
export function templateHiddenFromGuestSql(userId: string, templateId: SQLWrapper, orgId: SQLWrapper): SQL {
  return sql`COALESCE((SELECT hidden_template.org_id IS NOT NULL AND NOT ${fullWorkspaceViewSql(userId, orgId)}
    FROM task_templates hidden_template WHERE hidden_template.id = ${templateId}), false)`;
}

/** The template for a change by `editor`, locked. */
export async function lockTemplateToManage(tx: CoreDatabaseTransaction, editor: TemplateEditor, id: string): Promise<TaskTemplateRow> {
  const [template] = await tx.select().from(taskTemplates)
    .where(and(eq(taskTemplates.id, id), visibleTemplateSql(editor.id, editor.orgId)))
    .limit(1).for('update');
  if (!template) throw TEMPLATE_NOT_FOUND();
  if (template.org_id === null) {
    throw new TaskTemplateError("Built-in templates can't be changed. Duplicate it and change the copy.", 'BUILT_IN_TEMPLATE', 403);
  }
  if (!canManageTemplate(editor, template)) {
    throw new TaskTemplateError('Only its author, an admin or an owner can change this template.', 'FORBIDDEN', 403);
  }
  return template;
}

// ── From a project ────────────────────────────────────────────────────────

const projectTaskWhere = (orgId: string, userId: string, projectId: string) => and(
  eq(tasks.org_id, orgId), eq(tasks.project_id, projectId), eq(tasks.is_deleted, false), eq(tasks.is_template, false),
  visibleTaskSql(userId),
);

async function requireSourceProject(editor: TemplateEditor, projectId: string, executor: Pick<typeof db, 'select'>) {
  const [project] = await executor.select({ id: projects.id, name: projects.name, prefix: projects.prefix }).from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.org_id, editor.orgId), eq(projects.is_deleted, false), visibleProjectSql(editor.id)))
    .limit(1);
  if (!project) throw new TaskTemplateError('Project not found', 'NOT_FOUND', 404);
  return project;
}

/** The tasks of a project `editor` may choose from, in the project's order. */
export async function listSourceTasks(editor: TemplateEditor, projectId: string) {
  const project = await requireSourceProject(editor, projectId, db);
  const rows = await db.select({
    id: tasks.id, number: tasks.number, title: tasks.title, status: tasks.status, parent_task_id: tasks.parent_task_id,
  }).from(tasks).where(projectTaskWhere(editor.orgId, editor.id, projectId)).orderBy(asc(tasks.sort_order), asc(tasks.number));
  const ids = new Set(rows.map((row) => row.id));
  return { project, tasks: rows.map((row) => ({ ...row, parent_task_id: row.parent_task_id && ids.has(row.parent_task_id) ? row.parent_task_id : null })) };
}

export type TemplateDraft = {
  tasks: TemplateTask[];
  /** The day the stored days count from. Null when no chosen task has a due date. */
  start_date: string | null;
  /** How many chosen tasks only some people can see now. */
  restricted_count: number;
  /** Changes when what would be stored changes. */
  fingerprint: string;
};

/** What a template of these tasks stores. Every id must be a task of the project `editor` may see. */
export async function draftFromProject(
  editor: TemplateEditor,
  input: { project_id: string; task_ids: string[]; start_date?: string },
  executor: Pick<typeof db, 'select'> = db,
): Promise<TemplateDraft> {
  await requireSourceProject(editor, input.project_id, executor);
  const ids = [...new Set(input.task_ids)];
  const rows = await executor.select({
    id: tasks.id, parent_task_id: tasks.parent_task_id, title: tasks.title, description: tasks.description,
    status: tasks.status, priority: tasks.priority, estimation: tasks.estimation,
    due_date: tasks.due_date, start_date: tasks.start_date,
    restricted: sql<boolean>`coalesce(${tasks.metadata}->>'visibility', 'org') = 'restricted'`,
  }).from(tasks)
    .where(and(projectTaskWhere(editor.orgId, editor.id, input.project_id), inArray(tasks.id, ids)))
    .orderBy(asc(tasks.sort_order), asc(tasks.number));
  if (rows.length !== ids.length) {
    throw new TaskTemplateError('Some of these tasks are no longer there. Choose the tasks again.', 'TASKS_CHANGED', 409);
  }

  const labelRows = await executor.select({ task_id: taskLabels.task_id, name: labels.name }).from(taskLabels)
    .innerJoin(labels, and(eq(labels.id, taskLabels.label_id), eq(labels.org_id, editor.orgId)))
    .where(inArray(taskLabels.task_id, ids)).orderBy(sql`lower(${labels.name})`, labels.id);
  const labelsOf = new Map<string, string[]>();
  for (const { task_id, name } of labelRows) labelsOf.set(task_id, [...(labelsOf.get(task_id) ?? []), name]);

  const personIds = [...new Set(rows.flatMap((row) => mentionedPeople(row.description)))];
  const people = personIds.length ? await executor.select({ id: users.id, name: users.name }).from(users)
    .innerJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, editor.orgId)))
    .where(inArray(users.id, personIds)) : [];
  const names = new Map(people.map((person) => [person.id, person.name.trim()]));

  const days = rows.flatMap((row) => [row.start_date, row.due_date]).filter((day): day is Date => day !== null).map(dueDay).sort();
  const dueDays = rows.flatMap((row) => (row.due_date ? [dueDay(row.due_date)] : [])).sort();
  // Only due dates are counted from the start.
  const start = dueDays.length ? input.start_date ?? days[0]! : null;
  if (start) assertOffsets(start, dueDays, input.start_date);
  const store = (row: typeof rows[number]): TemplateSubtask => {
    const description = templateDescription(row.description, names);
    const own = uniqueLabels(labelsOf.get(row.id));
    return {
      title: row.title,
      ...(description ? { description } : {}),
      status: row.status,
      priority: row.priority,
      ...(own.length ? { labels: own } : {}),
      ...(row.estimation ? { estimation: row.estimation } : {}),
      ...(row.due_date && start ? { due_offset_days: Math.round((Date.parse(dueDay(row.due_date)) - Date.parse(start)) / DAY_MS) } : {}),
    };
  };
  // A subtask goes under its parent when both are chosen, else it stands on its own.
  const byId = new Map(rows.map((row) => [row.id, row]));
  const topLevel = (row: typeof rows[number]) => !row.parent_task_id || !byId.has(row.parent_task_id);
  const under = (row: typeof rows[number]) => !topLevel(row) && topLevel(byId.get(row.parent_task_id!)!);
  const stored = assertSize(rows.filter((row) => !under(row)).map((row) => {
    const subtasks = rows.filter((child) => under(child) && child.parent_task_id === row.id).map(store);
    return { ...store(row), ...(subtasks.length ? { subtasks } : {}) };
  }));
  return {
    tasks: stored,
    start_date: start,
    restricted_count: rows.filter((row) => row.restricted).length,
    fingerprint: nativeCreateRequestHash(stored),
  };
}

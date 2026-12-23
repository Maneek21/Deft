// The task table as a CSV file: every task that matches the filters, with its
// subtasks straight after it.
//
// The rows are read in pages inside one read-only snapshot, so the file is one
// moment in time, and written to a temporary file. The database connection is
// free again before the download starts, however slow that is.
import { randomUUID } from 'node:crypto';
import { open, unlink, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, asc, desc, eq, inArray, ne, or, sql } from 'drizzle-orm';
import { labels, projects, taskActivity, taskAssignees, taskLabels, tasks, users } from '@deft/db/schema';
import { htmlToText } from '@deft/shared/rich-text';
import { escapeCsvField, neutralizeCsvCell } from '@deft/sheet-schema';
import { logAuditEvent } from './audit.js';
import { db } from './db.js';
import { visibleProjectSql } from './project-visibility.js';
import { ENGINEERING_STATUSES } from './task-status-machine.js';
import { shownTaskConditions, tableDays, tableFilterConditions, tableOrderBy, tableOrderKeys, type TaskTableQuery } from './task-table-sql.js';

export const TASK_EXPORT_MAX_ROWS = 10_000;
/** The import reads these names back: do not rename or reorder them. */
export const TASK_CSV_HEADERS = ['Key', 'Title', 'Description', 'Status', 'Priority', 'Assignee', 'Other assignees', 'Start date', 'Due date',
  'Estimate', 'Labels', 'Project', 'Parent key', 'Created', 'Updated', 'Completed'] as const;
const PAGE_ROWS = 250;
const CHUNK_BYTES = 64 * 1024;
/** A download nobody reads from for this long is closed, so that it does not hold up the person's next export. */
const STALLED_MS = 60_000;

export class TaskExportError extends Error {
  constructor(readonly status: 404 | 409 | 422, readonly code: string, message: string) {
    super(message);
    this.name = 'TaskExportError';
  }
}

type Viewer = { id: string; org_id: string };
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type TaskCsvFile = { name: string; size: number; body: ReadableStream<Uint8Array> };

/** People with an export being written or downloaded (one API process serves a workspace). */
const exporting = new Set<string>();

export async function exportTasksCsv(query: TaskTableQuery, user: Viewer, requestedTz: string | undefined, signal?: AbortSignal): Promise<TaskCsvFile> {
  if (exporting.has(user.id)) {
    throw new TaskExportError(409, 'EXPORT_RUNNING', 'You already have an export running. Wait for it to finish, then try again.');
  }
  exporting.add(user.id);
  let file: FileHandle | null = null;
  try {
    const days = await tableDays(requestedTz, user);
    file = await openTemporaryFile();
    const out = file;
    const { rows, projectName } = await db.transaction(async (tx) => {
      const projectName = query.projectId ? await projectNameFor(tx, query.projectId, user) : null;
      const ids = await exportOrder(tx, query, user, days);
      if (ids.length === 0) throw new TaskExportError(422, 'NOTHING_TO_EXPORT', 'No tasks match. Change the filters and try again.');
      // appendFile, not write: write may store only a part.
      await out.appendFile(`\uFEFF${csvLine(TASK_CSV_HEADERS)}`);
      for (let start = 0; start < ids.length; start += PAGE_ROWS) {
        signal?.throwIfAborted();
        await out.appendFile(await csvPage(tx, ids.slice(start, start + PAGE_ROWS), user, days.tz));
      }
      return { rows: ids.length, projectName };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });

    // With an executor a failed entry throws: no file leaves without its entry.
    const inProject = query.projectId !== null && !query.mine;
    await logAuditEvent({
      orgId: user.org_id,
      actorType: 'user',
      actorId: user.id,
      action: 'tasks.exported',
      entityType: inProject ? 'project' : 'user',
      entityId: inProject ? query.projectId! : user.id,
      metadata: { rows, list: query.mine ? 'my_tasks' : 'project' },
    }, db);

    const { size } = await out.stat();
    return {
      name: `${query.mine ? 'my-tasks' : fileNamePart(projectName ?? '')}-tasks-${days.today}`,
      size,
      body: readAndClose(out, size, () => exporting.delete(user.id)),
    };
  } catch (error) {
    exporting.delete(user.id);
    await file?.close().catch(() => undefined);
    throw error;
  }
}

/** A file only this handle can reach: its name is gone at once, and its bytes when the handle closes. */
async function openTemporaryFile(): Promise<FileHandle> {
  const path = join(tmpdir(), `deft-tasks-${randomUUID()}.csv`);
  const file = await open(path, 'wx+', 0o600);
  try {
    await unlink(path);
  } catch (error) {
    await file.close().catch(() => undefined);
    throw error;
  }
  return file;
}

function readAndClose(file: FileHandle, size: number, onClosed: () => void): ReadableStream<Uint8Array> {
  let position = 0;
  let closed = false;
  let stalled: NodeJS.Timeout | undefined;
  const close = async () => {
    if (closed) return;
    closed = true;
    clearTimeout(stalled);
    onClosed();
    await file.close().catch(() => undefined);
  };
  const watch = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    clearTimeout(stalled);
    stalled = setTimeout(() => {
      controller.error(new Error('The download stopped'));
      void close();
    }, STALLED_MS);
    stalled.unref();
  };
  return new ReadableStream<Uint8Array>({
    start: watch,
    async pull(controller) {
      watch(controller);
      try {
        const { bytesRead, buffer } = await file.read(new Uint8Array(CHUNK_BYTES), 0, CHUNK_BYTES, position);
        if (closed) return;
        // Never end early as if the file were whole.
        if (bytesRead === 0) throw new Error('The export file is shorter than it was written');
        position += bytesRead;
        controller.enqueue(buffer.subarray(0, bytesRead));
        if (position >= size) {
          await close();
          controller.close();
        }
      } catch (error) {
        if (closed) return;
        await close();
        controller.error(error);
      }
    },
    cancel: close,
  }, { highWaterMark: 0 });
}

async function projectNameFor(tx: Tx, projectId: string, user: Viewer): Promise<string> {
  const [project] = await tx.select({ name: projects.name }).from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.org_id, user.org_id), visibleProjectSql(user.id))).limit(1);
  if (!project) throw new TaskExportError(404, 'NOT_FOUND', 'Project not found');
  return project.name;
}

/** The ids of the rows in file order: the matches in the table's order, each followed by its subtasks, once each. */
async function exportOrder(tx: Tx, query: TaskTableQuery, user: Viewer, days: Awaited<ReturnType<typeof tableDays>>): Promise<string[]> {
  type Node = { id: string; parent: string | null };
  const order = tableOrderBy(tableOrderKeys(query), days);
  const read = (where: ReturnType<typeof and>, limit: number): Promise<Node[]> => tx
    .select({ id: tasks.id, parent: tasks.parent_task_id })
    .from(tasks)
    .innerJoin(projects, eq(tasks.project_id, projects.id))
    .leftJoin(users, eq(tasks.assignee_id, users.id))
    .where(where)
    .orderBy(...order)
    .limit(limit);
  const included = new Map<string, Node>();
  const add = (nodes: Node[]) => {
    const fresh = nodes.filter((node) => !included.has(node.id));
    for (const node of fresh) included.set(node.id, node);
    if (included.size > TASK_EXPORT_MAX_ROWS) {
      throw new TaskExportError(422, 'EXPORT_TOO_LARGE',
        `This is more than ${TASK_EXPORT_MAX_ROWS.toLocaleString('en-US')} tasks, subtasks included. Add a filter, then export again.`);
    }
    return fresh;
  };

  const children = new Map<string, string[]>();
  let parents = add(await read(and(...tableFilterConditions(query, user, days)), TASK_EXPORT_MAX_ROWS + 1)).map((node) => node.id);
  while (parents.length > 0) {
    const found = await read(and(
      ...shownTaskConditions(user),
      inArray(tasks.parent_task_id, parents),
      // A subtask can be in another project, which can be deleted.
      query.projectId ? or(eq(tasks.project_id, query.projectId), eq(projects.is_deleted, false)) : eq(projects.is_deleted, false),
    ), TASK_EXPORT_MAX_ROWS + 1);
    for (const { id, parent } of found) {
      const siblings = children.get(parent!);
      if (siblings) siblings.push(id);
      else children.set(parent!, [id]);
    }
    parents = add(found).map((node) => node.id);
  }

  const ordered = new Set<string>();
  const place = (first: string) => {
    const stack = [first];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (ordered.has(id)) continue;
      ordered.add(id);
      stack.push(...[...(children.get(id) ?? [])].reverse());
    }
  };
  for (const { id, parent } of included.values()) if (!parent || !included.has(parent)) place(id);
  // Tasks that are each other's parents have no first one, and are not lost.
  for (const id of included.keys()) place(id);
  return [...ordered];
}

async function csvPage(tx: Tx, ids: string[], user: Viewer, tz: string): Promise<string> {
  const rows = await tx.select({
    id: tasks.id,
    number: tasks.number,
    title: tasks.title,
    description: tasks.description,
    status: tasks.status,
    priority: tasks.priority,
    assignee_id: tasks.assignee_id,
    assignee_name: users.name,
    start_date: tasks.start_date,
    due_date: tasks.due_date,
    estimation: tasks.estimation,
    project_name: projects.name,
    project_prefix: projects.prefix,
    parent_task_id: tasks.parent_task_id,
    created_at: tasks.created_at,
    updated_at: tasks.updated_at,
  })
    .from(tasks)
    .innerJoin(projects, eq(tasks.project_id, projects.id))
    .leftJoin(users, eq(tasks.assignee_id, users.id))
    .where(and(eq(tasks.org_id, user.org_id), inArray(tasks.id, ids)));

  const labelRows = await tx.select({ task_id: taskLabels.task_id, name: labels.name })
    .from(taskLabels)
    .innerJoin(labels, eq(taskLabels.label_id, labels.id))
    .where(and(eq(labels.org_id, user.org_id), inArray(taskLabels.task_id, ids)))
    .orderBy(sql`lower(${labels.name})`, labels.id);

  const otherRows = await tx.select({ task_id: taskAssignees.task_id, name: users.name })
    .from(taskAssignees)
    .innerJoin(tasks, eq(tasks.id, taskAssignees.task_id))
    .innerJoin(users, eq(users.id, taskAssignees.user_id))
    .where(and(eq(tasks.org_id, user.org_id), inArray(taskAssignees.task_id, ids), or(sql`${tasks.assignee_id} is null`, ne(taskAssignees.user_id, tasks.assignee_id))))
    .orderBy(sql`lower(${users.name})`, users.id);

  const doneIds = rows.filter((row) => row.status === 'done').map((row) => row.id);
  const completedRows = doneIds.length === 0 ? [] : await tx.selectDistinctOn([taskActivity.task_id], { task_id: taskActivity.task_id, at: taskActivity.created_at })
    .from(taskActivity)
    .where(and(
      eq(taskActivity.org_id, user.org_id),
      inArray(taskActivity.task_id, doneIds),
      eq(taskActivity.action, 'status_changed'),
      eq(taskActivity.new_value, 'done'),
    ))
    .orderBy(asc(taskActivity.task_id), desc(taskActivity.created_at));

  // A parent this person may not see is not named.
  const parentIds = [...new Set(rows.map((row) => row.parent_task_id).filter((id): id is string => id !== null))];
  const parentRows = parentIds.length === 0 ? [] : await tx.select({ id: tasks.id, number: tasks.number, prefix: projects.prefix })
    .from(tasks)
    .innerJoin(projects, eq(tasks.project_id, projects.id))
    .where(and(...shownTaskConditions(user), inArray(tasks.id, parentIds)));

  const labelsOf = namesByTask(labelRows);
  const othersOf = namesByTask(otherRows);
  const completedAt = new Map(completedRows.map((row) => [row.task_id, row.at]));
  const parentKeys = new Map(parentRows.map((row) => [row.id, `${row.prefix}-${row.number}`]));
  const byId = new Map(rows.map((row) => [row.id, row]));
  const day = dayInZone(tz);
  return ids.map((id) => {
    // Read in the same snapshot as the order, so it is there.
    const row = byId.get(id)!;
    return csvLine([
      `${row.project_prefix}-${row.number}`,
      row.title,
      descriptionText(row.description),
      ENGINEERING_STATUSES.find((status) => status.id === row.status)?.label ?? row.status,
      row.priority.toUpperCase(),
      row.assignee_name,
      othersOf.get(id)?.join('; '),
      calendarDate(row.start_date),
      calendarDate(row.due_date),
      row.estimation,
      labelsOf.get(id)?.join('; '),
      row.project_name,
      row.parent_task_id ? parentKeys.get(row.parent_task_id) : null,
      day(row.created_at),
      day(row.updated_at),
      day(completedAt.get(id) ?? null),
    ]);
  }).join('');
}

function csvLine(values: ReadonlyArray<string | null | undefined>): string {
  return `${values.map((value) => escapeCsvField(neutralizeCsvCell(value ?? ''))).join(',')}\r\n`;
}

function namesByTask(rows: ReadonlyArray<{ task_id: string; name: string }>): Map<string, string[]> {
  const names = new Map<string, string[]>();
  for (const row of rows) names.set(row.task_id, [...(names.get(row.task_id) ?? []), row.name]);
  return names;
}

function descriptionText(html: string | null): string {
  if (!html) return '';
  return htmlToText(html, { blockSeparator: '\n', keepTypeArguments: true }).replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** A start or due date is a calendar date, stored at midnight UTC: the same date in every timezone (lib/task-dates.ts). */
function calendarDate(value: Date | null): string {
  return value ? value.toISOString().slice(0, 10) : '';
}

/** The date of an instant where the person is. One formatter for the page: making one is slow. */
function dayInZone(tz: string): (value: Date | null) => string {
  const format = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  return (value) => {
    if (!value) return '';
    const parts = Object.fromEntries(format.formatToParts(value).map((part) => [part.type, part.value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  };
}

function fileNamePart(name: string): string {
  return name.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'project';
}

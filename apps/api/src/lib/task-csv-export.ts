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
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { labels, projects, taskActivity, taskLabels, tasks, users } from '@deft/db/schema';
import { taskDescriptionText } from '@deft/shared/rich-text';
import { escapeCsvField, neutralizeCsvCell } from '@deft/sheet-schema';
import { logAuditEvent } from './audit.js';
import { db } from './db.js';
import { contentDispositionAttachment } from './impex-image.js';
import { nameOrderSql } from './name-order.js';
import { getActiveOrgMembership, type OrgRole } from './org-membership.js';
import { isPausedStart } from './paused-start.js';
import { visibleProjectSql } from './project-visibility.js';
import { additionalAssigneesByTask } from './task-additional-assignees.js';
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
/** Each one being made holds a database connection, and a small server has four. */
const MADE_AT_ONCE = 2;
const WAIT_FOR_TURN_MS = 3_000;
/** What someone is told to wait when there was no room (`Retry-After`). */
export const TASK_EXPORT_RETRY_SECONDS = 5;

export class TaskExportError extends Error {
  constructor(readonly status: 403 | 404 | 409 | 422 | 503, readonly code: string, message: string) {
    super(message);
    this.name = 'TaskExportError';
  }
}

type Viewer = { id: string; org_id: string };
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type TaskCsvFile = { name: string; size: number; body: ReadableStream<Uint8Array> };

/** People with an export being written or downloaded (one API process serves a workspace). */
export const exporting = new Set<string>();

let beingMade = 0;
/** Those waiting for room, the first one first. */
const queue: Array<() => void> = [];

/** Waits a moment for room to make an export. The answer gives the room back. */
export async function takeTurn(signal?: AbortSignal): Promise<() => void> {
  signal?.throwIfAborted();
  if (beingMade < MADE_AT_ONCE) beingMade += 1;
  else {
    await new Promise<void>((resolve, reject) => {
      const stop = (reason: unknown) => {
        leave();
        reject(reason);
      };
      const onAbort = () => stop(signal!.reason);
      const timer = setTimeout(() => stop(new TaskExportError(503, 'EXPORT_BUSY', 'Other exports are running. Wait a moment, then try again.')), WAIT_FOR_TURN_MS);
      const go = () => {
        leave();
        resolve();
      };
      const leave = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const place = queue.indexOf(go);
        if (place >= 0) queue.splice(place, 1);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      queue.push(go);
    });
  }
  return () => {
    // The next one takes over this place, so nobody gets in between.
    const next = queue.shift();
    if (next) next();
    else beingMade -= 1;
  };
}

/** Makes one export for a person: `write` fills the file and answers its name. Tasks, hours and the records of apps share it. */
export async function makeCsvFile(userId: string, signal: AbortSignal | undefined, write: (out: FileHandle) => Promise<string>): Promise<TaskCsvFile> {
  if (exporting.has(userId)) {
    throw new TaskExportError(409, 'EXPORT_RUNNING', 'You already have an export running. Wait for it to finish, then try again.');
  }
  exporting.add(userId);
  let file: TemporaryFile | null = null;
  let giveBack: (() => void) | undefined;
  try {
    giveBack = await takeTurn(signal);
    file = await openTemporaryFile();
    const name = await write(file.handle);
    const { size } = await file.handle.stat();
    return { name, size, body: readAndClose(file, size, () => exporting.delete(userId)) };
  } catch (error) {
    exporting.delete(userId);
    await file?.close();
    throw error;
  } finally {
    giveBack?.();
  }
}

export type ExportAccessSnapshot = {
  role: OrgRole;
  rooms: string[];
  projects: string[];
};

const ROLE_RANK: Record<OrgRole, number> = { guest: 1, member: 2, admin: 3, owner: 4 };

/** One small statement reading the caller's active role, room memberships, and live led/room-linked/target projects. */
export async function exportAccess(
  executor: Pick<typeof db, 'execute'>,
  user: Viewer,
  projectId?: string | null,
): Promise<ExportAccessSnapshot | null> {
  const result = await executor.execute(sql`
    SELECT
      m.role::text AS role,
      COALESCE(ARRAY(
        SELECT sm.space_id
        FROM space_members sm
        JOIN spaces s ON s.id = sm.space_id
        WHERE sm.user_id = ${user.id} AND s.org_id = ${user.org_id}
      ), ARRAY[]::text[]) AS rooms,
      COALESCE(ARRAY(
        SELECT p.id
        FROM projects p
        WHERE p.org_id = ${user.org_id} AND p.is_deleted = false
          AND (
            p.lead_id = ${user.id}
            OR ${projectId ? sql`p.id = ${projectId}` : sql`false`}
            OR EXISTS (
              SELECT 1 FROM project_spaces ps
              JOIN space_members sm ON sm.space_id = ps.space_id
              WHERE ps.project_id = p.id AND sm.user_id = ${user.id}
            )
          )
      ), ARRAY[]::text[]) AS projects
    FROM org_members m
    WHERE m.org_id = ${user.org_id} AND m.user_id = ${user.id} AND m.is_active = true
    LIMIT 1
  `);
  const row = (result as unknown as { rows: Array<{ role: OrgRole; rooms: string[]; projects: string[] }> }).rows[0];
  return row ? { role: row.role, rooms: row.rooms ?? [], projects: row.projects ?? [] } : null;
}

/** Asked once a file is made, before its entry is written: somebody still waits for it, and is still of the workspace with at least the same role, rooms, and projects. Answers what they are there now. */
export async function stillAskedFor(
  user: Viewer,
  signal: AbortSignal | undefined,
  atStart?: ExportAccessSnapshot | null,
  projectId?: string | null,
): Promise<OrgRole> {
  signal?.throwIfAborted();
  if (atStart === undefined) {
    const membership = await getActiveOrgMembership(user.org_id, user.id);
    if (!membership) throw new TaskExportError(403, 'ORG_MEMBERSHIP_INACTIVE', 'You are no longer an active member of this workspace');
    return membership.role;
  }
  const now = await exportAccess(db, user, projectId);
  if (!now) throw new TaskExportError(403, 'ORG_MEMBERSHIP_INACTIVE', 'You are no longer an active member of this workspace');
  if (atStart) {
    const nowRooms = new Set(now.rooms);
    const nowProjects = new Set(now.projects);
    const narrowed = ROLE_RANK[now.role] < ROLE_RANK[atStart.role]
      || atStart.rooms.some((id) => !nowRooms.has(id))
      || atStart.projects.some((id) => !nowProjects.has(id));
    if (narrowed) {
      throw new TaskExportError(409, 'CONFLICT', 'Your access changed while this export was being prepared. Try again.');
    }
  }
  return now.role;
}

export function csvFileResponse(file: TaskCsvFile): Response {
  return new Response(file.body, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Length': String(file.size),
      'Content-Disposition': contentDispositionAttachment(file.name, '.csv'),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export async function exportTasksCsv(query: TaskTableQuery, user: Viewer, requestedTz: string | undefined, signal?: AbortSignal): Promise<TaskCsvFile> {
  return makeCsvFile(user.id, signal, async (out) => {
    const days = await tableDays(requestedTz, user);
    const { rows, projectName, atStart } = await db.transaction(async (tx) => {
      const atStart = await exportAccess(tx, user, query.projectId);
      const projectName = query.projectId ? await projectNameFor(tx, query.projectId, user) : null;
      const ids = await exportOrder(tx, query, user, days);
      if (ids.length === 0) throw new TaskExportError(422, 'NOTHING_TO_EXPORT', 'No tasks match. Change the filters and try again.');
      // appendFile, not write: write may store only a part.
      await out.appendFile(`\uFEFF${csvLine(TASK_CSV_HEADERS)}`);
      for (let start = 0; start < ids.length; start += PAGE_ROWS) {
        signal?.throwIfAborted();
        await out.appendFile(await csvPage(tx, ids.slice(start, start + PAGE_ROWS), user, days.tz));
      }
      return { rows: ids.length, projectName, atStart };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });

    // What is not sent has no entry.
    await stillAskedFor(user, signal, atStart, query.projectId);
    // With an executor a failed entry throws: no file leaves without its entry. A paused install is only read, so it writes none.
    const inProject = query.projectId !== null && !query.mine;
    if (!isPausedStart()) await logAuditEvent({
      orgId: user.org_id,
      actorType: 'user',
      actorId: user.id,
      action: 'tasks.exported',
      entityType: inProject ? 'project' : 'user',
      entityId: inProject ? query.projectId! : query.personId ?? user.id,
      metadata: { rows, list: !query.mine ? 'project' : query.personId ? 'person_tasks' : 'my_tasks' },
    }, db);

    return `${!query.mine ? fileNamePart(projectName ?? '') : query.personId ? 'person' : 'my-tasks'}-tasks-${days.today}`;
  });
}

export type TemporaryFile = { handle: FileHandle; close: () => Promise<void> };

/** A file only this handle can reach: its name is gone at once, and its bytes when the handle closes. */
export async function openTemporaryFile(): Promise<TemporaryFile> {
  const path = join(tmpdir(), `deft-tasks-${randomUUID()}.csv`);
  const handle = await open(path, 'wx+', 0o600);
  const closeHandle = () => handle.close().catch(() => undefined);
  // Windows does not delete an open file: there it goes once it is closed.
  if (process.platform === 'win32') {
    return { handle, close: async () => { await closeHandle(); await unlink(path).catch(() => undefined); } };
  }
  try {
    await unlink(path);
  } catch (error) {
    await closeHandle();
    throw error;
  }
  return { handle, close: closeHandle };
}

export function readAndClose(file: TemporaryFile, size: number, onClosed: () => void): ReadableStream<Uint8Array> {
  let position = 0;
  let closed = false;
  let stalled: NodeJS.Timeout | undefined;
  const close = async () => {
    if (closed) return;
    closed = true;
    clearTimeout(stalled);
    onClosed();
    await file.close();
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
        const { bytesRead, buffer } = await file.handle.read(new Uint8Array(CHUNK_BYTES), 0, CHUNK_BYTES, position);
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
    .where(and(eq(projects.id, projectId), eq(projects.org_id, user.org_id), eq(projects.is_deleted, false), visibleProjectSql(user.id))).limit(1);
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
      // One array, not a parameter for each of up to 10,000 parents.
      sql`${tasks.parent_task_id} = ANY(${sql.param(parents)}::text[])`,
      // A subtask can be in another project, which can be deleted.
      eq(projects.is_deleted, false),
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
    .orderBy(sql`lower(${nameOrderSql(labels.name)})`, labels.id);

  // The people the task lists show this person, by name.
  const others = await additionalAssigneesByTask(ids, { orgId: user.org_id, userId: user.id }, tx);
  const othersOf = (id: string) => (others.get(id) ?? []).map((one) => one.user_name ?? '').sort((a, b) => a.localeCompare(b)).join('; ');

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

  // A parent this person may not see, or in a deleted project, is not named.
  const parentIds = [...new Set(rows.map((row) => row.parent_task_id).filter((id): id is string => id !== null))];
  const parentRows = parentIds.length === 0 ? [] : await tx.select({ id: tasks.id, number: tasks.number, prefix: projects.prefix })
    .from(tasks)
    .innerJoin(projects, eq(tasks.project_id, projects.id))
    .where(and(...shownTaskConditions(user), eq(projects.is_deleted, false), inArray(tasks.id, parentIds)));

  const labelsOf = namesByTask(labelRows);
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
      taskDescriptionText(row.description),
      ENGINEERING_STATUSES.find((status) => status.id === row.status)?.label ?? row.status,
      row.priority.toUpperCase(),
      row.assignee_name,
      othersOf(id),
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

/** A number is written as it is: a minus before digits is nothing a spreadsheet would run. */
export function csvLine(values: ReadonlyArray<string | number | null | undefined>): string {
  return `${values.map((value) => (typeof value === 'number' ? String(value) : escapeCsvField(neutralizeCsvCell(value ?? '')))).join(',')}\r\n`;
}

function namesByTask(rows: ReadonlyArray<{ task_id: string; name: string }>): Map<string, string[]> {
  const names = new Map<string, string[]>();
  for (const row of rows) names.set(row.task_id, [...(names.get(row.task_id) ?? []), row.name]);
  return names;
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

/** `fallback` names what has no letters or digits in its name. */
export function fileNamePart(name: string, fallback = 'project'): string {
  // The invisible signs in and after an emoji go first: one of them counts as a mark and would stay in the name.
  const part = name.replace(/[\u{FE0F}\u{200D}]/gu, '').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  // A mark alone is not a name.
  return /[\p{L}\p{N}]/u.test(part) ? part : fallback;
}

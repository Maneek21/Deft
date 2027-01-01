// Hours people write down on tasks.
//
// Who may see an entry is one rule, `visibleTimeSql`: everyone their own,
// owners and admins everybody's, the lead of a project the hours on the tasks
// that are in it now. Guests, agents and people who left see none and write
// none. Every read below uses it, and it is read from the database each time,
// so whoever stops being lead or admin stops seeing at once.
//
// Only the person themself writes, changes and deletes their entries. Nothing
// is added to the task's activity and the task's own row does not change: both
// are read by people who may not know that there are hours.
import { and, desc, eq, gte, lte, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { z } from 'zod';
import { orgMembers, orgs, projects, tasks, users } from '@deft/db/schema';
import { taskTimeEntries } from '@deft/db/task-time';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { db } from './db.js';
import { ProjectDeletedError } from './deleted-project.js';
import { boundedTextIdSchema, postgresTextSchema } from './input-text.js';
import { NativeCreateError, nativeCreateWithExecutor } from './native-create.js';
import { calendarDayInZone, resolveViewerTimezone } from './task-dates.js';
import { visibleTaskCondition, visibleTaskSql } from './task-visibility.js';

export type TimeViewer = { id: string; org_id: string };
type Reader = Pick<CoreDatabaseTransaction, 'select' | 'execute'>;

export const DAY_MINUTES = 24 * 60;
export const TIME_PAGE_SIZE = 50;
/** The totals name this many projects, people or tasks; the others are one sum. */
const TOTAL_ROWS = 50;
/** The entries of one's own that a task shows; the Hours page has them all. */
const TASK_ENTRIES = 100;

/** A calendar date that exists. Older than 2000 is a slip of the keyboard. */
const daySchema = z.string().regex(/^[2-9]\d{3}-\d{2}-\d{2}$/).refine((value) => {
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
});

export const timeEntrySchema = z.strictObject({
  day: daySchema,
  minutes: z.number().int().min(1).max(DAY_MINUTES),
  note: postgresTextSchema.max(500).nullable(),
});
export type TimeEntryInput = z.infer<typeof timeEntrySchema>;

export const timeQuerySchema = z.object({
  scope: z.enum(['mine', 'project', 'everyone']),
  from: daySchema,
  to: daySchema,
  project_id: boundedTextIdSchema.optional(),
  user_id: boundedTextIdSchema.optional(),
  page: z.string().regex(/^[1-9]\d{0,5}$/).default('1').transform(Number),
}).refine((query) => query.from <= query.to && (query.scope !== 'project' || query.project_id !== undefined));
export type TimeQuery = z.infer<typeof timeQuerySchema>;

export class TimeError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409, readonly code: string, message: string) {
    super(message);
    this.name = 'TimeError';
  }
}
const notFound = (what = 'Not found') => new TimeError(404, 'NOT_FOUND', what);

/**
 * The viewer's role when hours are for them: an active owner, admin or member
 * who is a person. NULL for a guest, an agent, someone who left, and anybody
 * of another workspace. It names no column of the statement around it, so
 * PostgreSQL works it out once.
 */
function timeRoleSql(viewer: TimeViewer): SQL {
  return sql`(SELECT hours_member.role::text FROM org_members hours_member
    JOIN users hours_user ON hours_user.id = hours_member.user_id
    WHERE hours_member.org_id = ${viewer.org_id} AND hours_member.user_id = ${viewer.id} AND hours_member.is_active = true
      AND hours_member.role IN ('owner', 'admin', 'member')
      AND hours_user.kind = 'human' AND hours_user.is_agent = false
      AND NOT EXISTS (SELECT 1 FROM agent_employees hours_employee
        WHERE hours_employee.user_id = hours_member.user_id AND hours_employee.org_id = hours_member.org_id))`;
}

/**
 * THE rule of who sees hours: `person` is whose they are and `lead` leads the
 * project their task is in now. Never NULL. Change it here and nowhere else.
 */
function seesHoursOfSql(viewer: TimeViewer, person: SQLWrapper, lead: SQLWrapper): SQL<boolean> {
  return sql<boolean>`COALESCE(CASE ${timeRoleSql(viewer)}
    WHEN 'owner' THEN true
    WHEN 'admin' THEN true
    WHEN 'member' THEN COALESCE(${person} = ${viewer.id}, false) OR COALESCE(${lead} = ${viewer.id}, false)
  END, false)`;
}

/** Access to an entry of this workspace, whether or not the entry was deleted. Needs `tasks` and `projects` joined. */
function timeAccessSql(viewer: TimeViewer): SQL {
  return and(
    eq(taskTimeEntries.org_id, viewer.org_id),
    eq(tasks.org_id, viewer.org_id),
    eq(projects.org_id, viewer.org_id),
    seesHoursOfSql(viewer, taskTimeEntries.user_id, projects.lead_id),
  )!;
}

/** The entries of the workspace this person may see. Needs `tasks` and `projects` joined. */
function visibleTimeSql(viewer: TimeViewer): SQL {
  return and(timeAccessSql(viewer), eq(taskTimeEntries.is_deleted, false))!;
}
/** Whether they see the hours of everyone, or of everyone in the project of the statement around it. */
const seesEveryoneSql = (viewer: TimeViewer) => seesHoursOfSql(viewer, sql`NULL::text`, sql`NULL::text`);
const seesProjectSql = (viewer: TimeViewer) => seesHoursOfSql(viewer, sql`NULL::text`, projects.lead_id);

/** Answers for hours only a person they are for; anybody else hears that there is nothing here. */
async function requireTimeRole(reader: Reader, viewer: TimeViewer): Promise<void> {
  const [found] = await reader.select({ role: sql<string | null>`${timeRoleSql(viewer)}` }).from(orgs).where(eq(orgs.id, viewer.org_id)).limit(1);
  if (!found?.role) throw notFound();
}

/** A task somebody may open has its key and title; any other only says why it has none. Needs `projects` joined. */
const taskStateSql = (viewer: TimeViewer) => sql<TimeTask['state']>`CASE WHEN ${tasks.is_deleted} THEN 'deleted' WHEN ${visibleTaskCondition(viewer.id, viewer.org_id)} THEN 'open' ELSE 'hidden' END`;
export type TimeTask = { state: 'open' | 'deleted' | 'hidden'; key: string | null; title: string | null };

const ENTRY = { id: taskTimeEntries.id, day: taskTimeEntries.day, minutes: taskTimeEntries.minutes, note: taskTimeEntries.note };
type OwnEntry = { id: string; day: string; minutes: number; note: string | null };
const ownEntry = ({ id, day, minutes, note }: OwnEntry): OwnEntry => ({ id, day, minutes, note });
const ownEntries = (viewer: TimeViewer) => and(
  eq(taskTimeEntries.org_id, viewer.org_id), eq(taskTimeEntries.user_id, viewer.id), eq(taskTimeEntries.is_deleted, false),
)!;

/** A task as hours are written on it: open to the person, and theirs to add to while its project is there. */
async function openTask(reader: Reader, viewer: TimeViewer, taskId: string, hold = false) {
  const read = reader.select({ id: tasks.id, projectDeleted: projects.is_deleted, seesAll: seesProjectSql(viewer), role: sql<string | null>`${timeRoleSql(viewer)}` }).from(tasks)
    .innerJoin(projects, and(eq(projects.id, tasks.project_id), eq(projects.org_id, tasks.org_id)))
    .where(and(eq(tasks.id, taskId), eq(tasks.org_id, viewer.org_id), eq(tasks.is_deleted, false), eq(tasks.is_template, false), visibleTaskSql(viewer.id)))
    .limit(1);
  // Held against the undo of an import, which deletes tasks nobody worked on.
  const [task] = hold ? await read.for('key share', { of: tasks }) : await read;
  if (!task) throw notFound('Task not found');
  return task;
}

/** One write of a person at a time, until the transaction ends: two at once would each find room in a day for itself. */
const holdTurn = (tx: CoreDatabaseTransaction, viewer: TimeViewer) =>
  tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`task-time:${viewer.org_id}:${viewer.id}`}, 0))`);

/** Refuses a day that has not come yet where the person is, and more than 24 hours in one. Needs `holdTurn` first. */
async function requireRoom(tx: CoreDatabaseTransaction, viewer: TimeViewer, input: TimeEntryInput, today: string, entry?: OwnEntry) {
  if (input.day > today && input.day !== entry?.day) throw new TimeError(400, 'DAY_IN_FUTURE', 'The day can’t be in the future.');
  const [taken] = await tx.select({ minutes: sql<number>`COALESCE(sum(${taskTimeEntries.minutes}), 0)::int` }).from(taskTimeEntries)
    .where(and(ownEntries(viewer), eq(taskTimeEntries.day, input.day), entry ? sql`${taskTimeEntries.id} <> ${entry.id}` : undefined));
  if (taken!.minutes + input.minutes > DAY_MINUTES) {
    const left = DAY_MINUTES - taken!.minutes;
    throw new TimeError(409, 'DAY_FULL', left > 0
      ? `A day has 24 hours. You can still add ${hoursText(left)} to this one.`
      : 'A day has 24 hours, and this one is full.');
  }
}
const hoursText = (minutes: number) => [Math.floor(minutes / 60) && `${Math.floor(minutes / 60)}h`, minutes % 60 && `${minutes % 60}m`].filter(Boolean).join(' ');

const viewerToday = async (viewer: TimeViewer, requestedTz?: string) =>
  calendarDayInZone(await resolveViewerTimezone({ requestedTz, userId: viewer.id, orgId: viewer.org_id }));

export async function logTime(viewer: TimeViewer, taskId: string, sent: TimeEntryInput, key: string, requestedTz?: string) {
  const today = await viewerToday(viewer, requestedTz);
  const input = { ...sent, note: sent.note || null };
  return db.transaction(async (transaction) => {
    const tx = transaction as CoreDatabaseTransaction;
    await requireTimeRole(tx, viewer);
    const task = await openTask(tx, viewer, taskId, true);
    if (task.projectDeleted) throw new ProjectDeletedError();
    const { value, replayed } = await nativeCreateWithExecutor<OwnEntry>(tx, {
      orgId: viewer.org_id, userId: viewer.id, operation: 'task-time', key, payload: { task_id: taskId, ...input },
      replay: async (_tx, id) => (await tx.select(ENTRY).from(taskTimeEntries).where(and(eq(taskTimeEntries.id, id), ownEntries(viewer))).limit(1))[0],
      create: async () => {
        await holdTurn(tx, viewer);
        await requireRoom(tx, viewer, input, today);
        const [made] = await tx.insert(taskTimeEntries).values({ org_id: viewer.org_id, task_id: taskId, user_id: viewer.id, ...input }).returning(ENTRY);
        return made!;
      },
    });
    return { entry: ownEntry(value), replayed };
  });
}

/** Changes one's own entry, also after its task was deleted or closed to the person. */
export async function changeTime(viewer: TimeViewer, entryId: string, sent: TimeEntryInput, requestedTz?: string): Promise<OwnEntry> {
  const today = await viewerToday(viewer, requestedTz);
  const input = { ...sent, note: sent.note || null };
  return db.transaction(async (transaction) => {
    const tx = transaction as CoreDatabaseTransaction;
    await requireTimeRole(tx, viewer);
    // Before the entry is read: a change just ahead of this one may have moved it.
    await holdTurn(tx, viewer);
    const mine = and(eq(taskTimeEntries.id, entryId), ownEntries(viewer));
    const [entry] = await tx.select(ENTRY).from(taskTimeEntries).where(mine).limit(1);
    if (!entry) throw notFound('Entry not found');
    await requireRoom(tx, viewer, input, today, entry);
    const [changed] = await tx.update(taskTimeEntries).set({ ...input, updated_at: new Date() }).where(mine).returning(ENTRY);
    if (!changed) throw notFound('Entry not found');
    return ownEntry(changed);
  });
}

/** Takes one's own entry out of sight. Asked again, it is already so. */
export async function deleteTime(viewer: TimeViewer, entryId: string): Promise<void> {
  await requireTimeRole(db, viewer);
  const mine = and(eq(taskTimeEntries.id, entryId), eq(taskTimeEntries.org_id, viewer.org_id), eq(taskTimeEntries.user_id, viewer.id));
  const [gone] = await db.update(taskTimeEntries).set({ is_deleted: true, updated_at: sql`CASE WHEN ${taskTimeEntries.is_deleted} THEN ${taskTimeEntries.updated_at} ELSE now() END` })
    .where(mine).returning({ id: taskTimeEntries.id });
  if (!gone) throw notFound('Entry not found');
}

/** What the task window shows: one's own hours, and for those who see all of the project what each person has. */
export async function taskTime(viewer: TimeViewer, taskId: string, reader: Reader = db) {
  const task = await openTask(reader, viewer, taskId).catch(async (error: unknown) => { await requireTimeRole(reader, viewer); throw error; });
  if (!task.role) throw notFound();
  const own = and(ownEntries(viewer), eq(taskTimeEntries.task_id, taskId));
  // The sum and the number are of all of them, worked out before the limit.
  const rows = await reader.select({ ...ENTRY, all_minutes: sql<number>`(sum(${taskTimeEntries.minutes}) OVER ())::int`, all_entries: sql<number>`(count(*) OVER ())::int` }).from(taskTimeEntries).where(own)
    .orderBy(desc(taskTimeEntries.day), desc(taskTimeEntries.created_at), desc(taskTimeEntries.id)).limit(TASK_ENTRIES);
  const answer = { can_log: !task.projectDeleted, my_minutes: rows[0]?.all_minutes ?? 0, entries: rows.map(ownEntry), older: (rows[0]?.all_entries ?? 0) - rows.length };
  if (!task.seesAll) return answer;
  const people = await reader.select({ id: users.id, name: users.name, minutes: sql<number>`sum(${taskTimeEntries.minutes})::int` }).from(taskTimeEntries)
    .innerJoin(tasks, eq(tasks.id, taskTimeEntries.task_id))
    .innerJoin(projects, eq(projects.id, tasks.project_id))
    .innerJoin(users, eq(users.id, taskTimeEntries.user_id))
    .where(and(visibleTimeSql(viewer), eq(taskTimeEntries.task_id, taskId)))
    .groupBy(users.id, users.name)
    .orderBy(sql`sum(${taskTimeEntries.minutes}) DESC`, users.name, users.id);
  return { ...answer, people, total_minutes: people.reduce((all, person) => all + person.minutes, 0) };
}

/** The same for the task's own answer: null for whoever hours are not for, and on a task that has none. */
export async function taskTimeIfOpen(viewer: TimeViewer, taskId: string, reader: Reader) {
  return taskTime(viewer, taskId, reader).catch((error: unknown) => {
    if (error instanceof TimeError && error.status === 404) return null;
    throw error;
  });
}

/** Refuses a list the person may not ask for, in the same words whether or not there are hours. */
async function requireScope(reader: Reader, viewer: TimeViewer, query: Pick<TimeQuery, 'scope' | 'project_id'>): Promise<{ projectName: string | null }> {
  await requireTimeRole(reader, viewer);
  const refused = new TimeError(403, 'FORBIDDEN', 'You can see your own hours, and those of the projects you lead.');
  if (query.scope === 'everyone') {
    const [asked] = await reader.select({ all: seesEveryoneSql(viewer) }).from(orgs).where(eq(orgs.id, viewer.org_id)).limit(1);
    if (!asked?.all) throw refused;
  }
  if (query.scope !== 'project') return { projectName: null };
  const [project] = await reader.select({ name: projects.name, all: seesProjectSql(viewer) }).from(projects)
    .where(and(eq(projects.id, query.project_id!), eq(projects.org_id, viewer.org_id))).limit(1);
  if (!project) throw notFound('Project not found');
  if (!project.all) throw refused;
  return { projectName: project.name };
}

/** The entries a list is about. The page and its file both use it, so they cannot differ. */
function chosenTimeSql(viewer: TimeViewer, query: TimeQuery): SQL {
  return and(
    visibleTimeSql(viewer),
    gte(taskTimeEntries.day, query.from),
    lte(taskTimeEntries.day, query.to),
    query.scope === 'mine' ? eq(taskTimeEntries.user_id, viewer.id) : undefined,
    query.project_id ? eq(projects.id, query.project_id) : undefined,
    query.user_id ? eq(taskTimeEntries.user_id, query.user_id) : undefined,
  )!;
}
const FROM_TIME = sql`${taskTimeEntries} JOIN ${tasks} ON ${tasks.id} = ${taskTimeEntries.task_id} JOIN ${projects} ON ${projects.id} = ${tasks.project_id}`;
const NEWEST_FIRST = sql`${taskTimeEntries.day} DESC, ${taskTimeEntries.created_at} DESC, ${taskTimeEntries.id} DESC`;

export type TimeRow = {
  id: string; day: string; minutes: number; note: string | null; mine: boolean;
  person: { id: string; name: string }; project: { id: string; name: string }; task: TimeTask;
};
/** Entries by id, in no order. The note on a task the viewer can't open is about that task: only its writer sees it. */
async function timeRows(reader: Reader, viewer: TimeViewer, ids: string[]): Promise<Map<string, TimeRow>> {
  const state = taskStateSql(viewer);
  if (ids.length === 0) return new Map();
  // Each id is unique. Bound the input before joining so a fresh database
  // cannot repeat the page lookup for every task in the workspace.
  const page = reader.select().from(taskTimeEntries).where(and(
    eq(taskTimeEntries.org_id, viewer.org_id),
    sql`${taskTimeEntries.id} = ANY(${sql.param(ids)}::text[])`,
  )).limit(ids.length).as('task_time_entries');
  const rows = await reader.select({
    ...ENTRY, user_id: users.id, user_name: users.name, project_id: projects.id, project_name: projects.name, prefix: projects.prefix,
    number: tasks.number, title: tasks.title, state, may_open: sql<boolean>`${visibleTaskCondition(viewer.id, viewer.org_id)}`,
  }).from(page)
    .innerJoin(tasks, eq(tasks.id, page.task_id))
    .innerJoin(projects, eq(projects.id, tasks.project_id))
    .innerJoin(users, eq(users.id, page.user_id))
    .where(visibleTimeSql(viewer));
  return new Map(rows.map((row) => {
    const mine = row.user_id === viewer.id;
    return [row.id, {
      id: row.id, day: row.day, minutes: row.minutes, note: mine || row.may_open ? row.note : null, mine,
      person: { id: row.user_id, name: row.user_name }, project: { id: row.project_id, name: row.project_name },
      task: row.state === 'open' ? { state: row.state, key: `${row.prefix}-${row.number}`, title: row.title } : { state: row.state, key: null, title: null },
    }];
  }));
}

type Totals<T> = { rows: T[]; rest: { count: number; minutes: number } | null };
export type TimeReport = {
  total_minutes: number; total_entries: number; page_size: number; entries: TimeRow[];
  by_project: Totals<{ id: string; name: string; minutes: number }>;
  by_person: Totals<{ id: string; name: string; minutes: number }>;
  by_task: Totals<TimeTask & { minutes: number }>;
};

/** The totals, all from one reading of the entries. Tasks that are deleted are one row, and so are those the viewer can't open. */
async function timeTotals(reader: Reader, viewer: TimeViewer, chosen: SQL) {
  const list = (source: SQL, row: SQL) => sql`(SELECT json_build_object(
      'rows', COALESCE(json_agg(${row} ORDER BY place) FILTER (WHERE place <= ${TOTAL_ROWS}), '[]'::json),
      'count', count(*) FILTER (WHERE place > ${TOTAL_ROWS}), 'minutes', COALESCE(sum(minutes) FILTER (WHERE place > ${TOTAL_ROWS}), 0))
    FROM ${source} ranked)`;
  const result = await reader.execute(sql`
    WITH chosen AS MATERIALIZED (
      SELECT ${taskTimeEntries.task_id} AS task_id, ${taskTimeEntries.user_id} AS user_id, sum(${taskTimeEntries.minutes}) AS minutes, count(*) AS entries
      FROM ${FROM_TIME} WHERE ${chosen} GROUP BY 1, 2
    ), for_task AS MATERIALIZED (
      SELECT task_id, sum(minutes) AS minutes FROM chosen GROUP BY task_id
    ), named_task AS MATERIALIZED (
      SELECT ${tasks.project_id} AS project_id, ${projects.name} AS project, for_task.minutes, ${tasks.id} AS id,
        ${projects.prefix} || '-' || ${tasks.number} AS key, ${tasks.title} AS title, ${taskStateSql(viewer)} AS state
      FROM for_task JOIN ${tasks} ON ${tasks.id} = for_task.task_id JOIN ${projects} ON ${projects.id} = ${tasks.project_id}
    )
    SELECT COALESCE((SELECT sum(minutes) FROM chosen), 0)::int AS minutes, COALESCE((SELECT sum(entries) FROM chosen), 0)::int AS entries,
      ${list(sql`(SELECT project_id AS id, min(project) AS name, sum(minutes)::int AS minutes, row_number() OVER (ORDER BY sum(minutes) DESC, min(project), project_id) AS place
        FROM named_task GROUP BY project_id)`, sql`json_build_object('id', id, 'name', name, 'minutes', minutes)`)} AS by_project,
      ${list(sql`(SELECT person.id, person.name, sum(chosen.minutes)::int AS minutes, row_number() OVER (ORDER BY sum(chosen.minutes) DESC, person.name, person.id) AS place
        FROM chosen JOIN ${users} person ON person.id = chosen.user_id GROUP BY person.id, person.name)`, sql`json_build_object('id', id, 'name', name, 'minutes', minutes)`)} AS by_person,
      ${list(sql`(SELECT state, CASE WHEN state = 'open' THEN min(key) END AS key, CASE WHEN state = 'open' THEN min(title) END AS title, sum(minutes)::int AS minutes,
          row_number() OVER (ORDER BY sum(minutes) DESC, state, min(id)) AS place
        FROM named_task GROUP BY state, CASE WHEN state = 'open' THEN id END)`, sql`json_build_object('state', state, 'key', key, 'title', title, 'minutes', minutes)`)} AS by_task`);
  type Listed = { rows: never[]; count: number; minutes: number };
  const [found] = (result as unknown as { rows: Array<{ minutes: number; entries: number; by_project: Listed; by_person: Listed; by_task: Listed }> }).rows;
  const totals = ({ rows, count, minutes }: Listed) => ({ rows, rest: count > 0 ? { count, minutes } : null });
  return {
    total_minutes: found!.minutes, total_entries: found!.entries,
    by_project: totals(found!.by_project), by_person: totals(found!.by_person), by_task: totals(found!.by_task),
  };
}

/** One page of the Hours page: the totals of everything chosen, and the entries of the page. */
export async function timeReport(viewer: TimeViewer, query: TimeQuery): Promise<TimeReport> {
  // One moment in time, so the entries and the totals belong together.
  return db.transaction(async (tx) => {
    await requireScope(tx, viewer, query);
    const chosen = chosenTimeSql(viewer, query);
    const totals = await timeTotals(tx, viewer, chosen);
    const ids = await chosenIds(tx, chosen, TIME_PAGE_SIZE, (query.page - 1) * TIME_PAGE_SIZE);
    const rows = await timeRows(tx, viewer, ids);
    return { ...totals, page_size: TIME_PAGE_SIZE, entries: ids.map((id) => rows.get(id)!) };
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}

async function chosenIds(reader: Reader, chosen: SQL, limit: number, offset = 0): Promise<string[]> {
  const result = await reader.execute(sql`SELECT ${taskTimeEntries.id} AS id FROM ${FROM_TIME} WHERE ${chosen} ORDER BY ${NEWEST_FIRST} LIMIT ${limit} OFFSET ${offset}`);
  return (result as unknown as { rows: Array<{ id: string }> }).rows.map((row) => row.id);
}

/** What the page can be narrowed to: only projects and people whose hours this person may see. */
export async function timeFilters(viewer: TimeViewer) {
  await requireTimeRole(db, viewer);
  const [asked] = await db.select({ all: seesEveryoneSql(viewer) }).from(orgs).where(eq(orgs.id, viewer.org_id)).limit(1);
  const byName = (name: SQLWrapper, id: SQLWrapper) => [sql`lower(${name})`, sql`${id}`] as const;
  const project = { id: projects.id, name: projects.name };
  // An array, so that only the person's own entries are read, and once.
  const myProjects = await db.select(project).from(projects)
    .where(and(eq(projects.org_id, viewer.org_id), sql`${projects.id} = ANY(ARRAY(SELECT DISTINCT ${tasks.project_id} FROM ${taskTimeEntries} JOIN ${tasks} ON ${tasks.id} = ${taskTimeEntries.task_id}
      WHERE ${tasks.org_id} = ${viewer.org_id} AND ${ownEntries(viewer)}))`)).orderBy(...byName(projects.name, projects.id));
  const shown = await db.select(project).from(projects)
    .where(and(eq(projects.org_id, viewer.org_id), seesProjectSql(viewer), sql`(${projects.is_deleted} = false OR EXISTS (SELECT 1 FROM ${taskTimeEntries} JOIN ${tasks} ON ${tasks.id} = ${taskTimeEntries.task_id}
      WHERE ${tasks.org_id} = ${viewer.org_id} AND ${tasks.project_id} = ${projects.id} AND ${taskTimeEntries.org_id} = ${viewer.org_id} AND ${taskTimeEntries.is_deleted} = false))`)).orderBy(...byName(projects.name, projects.id));
  // Also those who left. For each the first entry the viewer sees is enough.
  const people = shown.length === 0 ? [] : await db.select({ id: users.id, name: users.name }).from(orgMembers)
    .innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(eq(orgMembers.org_id, viewer.org_id), sql`EXISTS (SELECT 1 FROM ${FROM_TIME}
      WHERE ${taskTimeEntries.user_id} = ${orgMembers.user_id} AND ${visibleTimeSql(viewer)} AND ${seesProjectSql(viewer)})`))
    .orderBy(...byName(users.name, users.id));
  return { see_everyone: asked!.all, my_projects: myProjects, projects: shown, people };
}

/**
 * Counts how many of `ids` (paired with whether each written row carried a task
 * title or someone else's note) `viewer` may still read under `timeAccessSql`
 * and, where `needs_task` is true, `visibleTaskCondition`.
 */
async function countStillVisibleTime(
  reader: Reader,
  viewer: TimeViewer,
  ids: readonly string[],
  needsTask: readonly boolean[],
): Promise<number> {
  if (ids.length === 0) return 0;
  const result = await reader.execute(sql`
    SELECT count(*)::int AS total
    FROM unnest(${sql.param([...ids])}::text[], ${sql.param([...needsTask])}::boolean[]) AS asked(id, needs_task)
    JOIN ${taskTimeEntries} ON ${taskTimeEntries.id} = asked.id
    JOIN ${tasks} ON ${tasks.id} = ${taskTimeEntries.task_id}
    JOIN ${projects} ON ${projects.id} = ${tasks.project_id}
    WHERE ${timeAccessSql(viewer)}
      AND (NOT asked.needs_task OR ${visibleTaskCondition(viewer.id, viewer.org_id)})
  `);
  return Number((result as unknown as { rows: Array<{ total: number }> }).rows[0]?.total ?? 0);
}

/** For the file (lib/task-time-export.ts): the same entries as the page, in the same order, all of them. */
export const timeExportReads = { requireScope, chosenTimeSql, chosenIds, timeRows, countStillVisibleTime };

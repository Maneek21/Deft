// Sign-offs of tasks (upgrade 0.3.0-preview.172.11): somebody who may edit a
// task asks one person to sign it off, or one file on it, and that person
// answers.
//
// - Who: everybody who can open the task may ask (seeing a task is what
//   changing it needs, PATCH /api/tasks/:id). Only the named person answers;
//   only who asked takes it back. An agent does neither and is never asked.
// - What for: `version` is the id of the file, or else a hash of the title and
//   description. A file never changes: a newer version is another file with the
//   same name on the task. An answer is written under the task's row lock,
//   which every change of its text and every new file waits for, and only when
//   the version asked about is still the one that is there.
// - It moves nothing: no field of the task changes.
// - Every request stays. `changed` is worked out on every read, never stored.
import { and, asc, desc, eq, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { files, notifications, orgMembers, projects, taskActivity, tasks, users } from '@deft/db/schema';
import { taskSignOffs } from '@deft/db/task-sign-offs';
import { emitOrgTaskEvent } from '../socket.js';
import { getVisibleAttachment } from './attachment-access.js';
import { resolveAttentionBySource, syncNotificationToAttention } from './attention.js';
import { db } from './db.js';
import { PROJECT_DELETED } from './deleted-project.js';
import { emitVisibleNotification } from './notification-delivery.js';
import { createNotificationIfAllowed } from './notification-policy.js';
import { noticeSenderName, peopleViewer, personVisibleSql } from './people-visibility.js';
import { visibleTaskSql } from './task-visibility.js';

export type SignOffActor = Readonly<{ id: string; org_id: string }>;
type Reader = Pick<typeof db, 'select'>;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Notice = Awaited<ReturnType<typeof createNotificationIfAllowed>>;

export class SignOffError extends Error {
  constructor(message: string, readonly code: string, readonly status: 400 | 403 | 404 | 409) { super(message); }
}
const notFound = () => new SignOffError('Task not found', 'NOT_FOUND', 404);
const requestNotFound = () => new SignOffError('Sign-off not found', 'NOT_FOUND', 404);
const closed = () => new SignOffError('This request is already closed. Look at the task again.', 'SIGN_OFF_CLOSED', 409);
const changedSince = () => new SignOffError('This changed after you were asked, so your answer was not saved. You need to be asked again.', 'SIGN_OFF_CHANGED', 409);

/** The task and the sign-off a condition reads, by their names in the statement. */
type TaskRef = Record<'id' | 'org_id' | 'title' | 'description', SQLWrapper>;
type SignOffRef = Record<'file_id' | 'version', SQLWrapper>;
const byAlias = <K extends string>(name: string, columns: readonly K[]) =>
  Object.fromEntries(columns.map((column) => [column, sql.raw(`${name}.${column}`)])) as Record<K, SQL>;

/** The title and description of a task as one value. */
const textVersionOf = (task: TaskRef) => sql<string>`encode(sha256(convert_to(jsonb_build_array(${task.title}, coalesce(${task.description}, ''))::text, 'UTF8')), 'hex')`;
export const textVersionSql = textVersionOf(tasks);

const onTaskSql = (fileId: SQLWrapper, task: TaskRef = tasks) => sql`EXISTS (SELECT 1 FROM files held WHERE held.id = ${fileId} AND held.org_id = ${task.org_id}
  AND (held.task_id = ${task.id} OR EXISTS (SELECT 1 FROM task_attachments link WHERE link.org_id = held.org_id AND link.task_id = ${task.id} AND link.file_id = held.id)))`;
/** A later file on the task with the same name. */
const newerFileSql = (fileId: SQLWrapper, task: TaskRef = tasks) => sql`EXISTS (SELECT 1 FROM task_attachments link
  JOIN files newer ON newer.id = link.file_id AND newer.org_id = link.org_id
  JOIN files asked ON asked.id = ${fileId} AND asked.org_id = link.org_id
  WHERE link.org_id = ${task.org_id} AND link.task_id = ${task.id} AND lower(newer.filename) = lower(asked.filename)
    AND (newer.created_at, newer.id) > (asked.created_at, asked.id))`;
/** What is different now from what was asked about. */
const changedSql = (signOff: SignOffRef, task: TaskRef) => sql<'text' | 'file_newer' | 'file_gone' | null>`CASE
    WHEN ${signOff.file_id} IS NULL THEN CASE WHEN ${signOff.version} <> ${textVersionOf(task)} THEN 'text' END
    WHEN NOT ${onTaskSql(signOff.file_id, task)} THEN 'file_gone'
    WHEN ${newerFileSql(signOff.file_id, task)} THEN 'file_newer' END`;

/** On org_members, users and tasks: a person of the workspace who can open the task now. */
const canOpenSql = (orgId: string) => and(eq(orgMembers.org_id, orgId), eq(orgMembers.is_active, true), eq(users.kind, 'human'), visibleTaskSql(users.id))!;

const asker = alias(users, 'sign_off_asker');
const personName = alias(users, 'sign_off_person');

const columns = {
  id: taskSignOffs.id, task_id: taskSignOffs.task_id, status: taskSignOffs.status, version: taskSignOffs.version,
  person_id: taskSignOffs.person_id, person_name: personName.name, asked_by: taskSignOffs.asked_by, asked_by_name: asker.name,
  file_id: taskSignOffs.file_id, file_name: taskSignOffs.file_name, note: taskSignOffs.note, comment: taskSignOffs.comment,
  asked_at: taskSignOffs.created_at, closed_at: taskSignOffs.closed_at,
  changed: changedSql(taskSignOffs, tasks),
  person_can_open: sql<boolean>`(${taskSignOffs.status} = 'waiting' AND EXISTS (SELECT 1 FROM org_members seat JOIN users who ON who.id = seat.user_id
    WHERE seat.org_id = ${taskSignOffs.org_id} AND seat.user_id = ${taskSignOffs.person_id} AND seat.is_active = true AND who.kind = 'human')
    AND ${visibleTaskSql(taskSignOffs.person_id)})`,
};

function signOffs(reader: Reader, orgId: string, where: SQL | undefined) {
  return reader.select(columns).from(taskSignOffs)
    .innerJoin(tasks, and(eq(tasks.id, taskSignOffs.task_id), eq(tasks.org_id, taskSignOffs.org_id)))
    .innerJoin(personName, eq(personName.id, taskSignOffs.person_id))
    .innerJoin(asker, eq(asker.id, taskSignOffs.asked_by))
    .where(and(eq(taskSignOffs.org_id, orgId), where));
}
type Row = Awaited<ReturnType<typeof signOffs>>[number];

/** Nobody can answer it any more: what was asked about changed, or the person cannot open it. */
const isStale = (row: Row) => row.changed !== null || !row.person_can_open;

function viewOf(row: Row, viewerId: string) {
  const waiting = row.status === 'waiting';
  return {
    id: row.id, status: row.status, version: row.version, changed: row.changed,
    person: { id: row.person_id, name: row.person_name }, asked_by: { id: row.asked_by, name: row.asked_by_name },
    file: row.file_name === null ? null : { id: row.changed === 'file_gone' ? null : row.file_id, name: row.file_name },
    note: row.note, comment: row.comment, asked_at: row.asked_at, closed_at: row.closed_at,
    person_unavailable: waiting && !row.person_can_open,
    can_answer: waiting && row.person_id === viewerId && !isStale(row),
    can_take_back: waiting && row.asked_by === viewerId,
  };
}

/** The task, when this person of the workspace can open it. `lock` holds back every change of it until the transaction ends. */
async function openTask(reader: Reader, actor: SignOffActor, taskId: string, lock = false) {
  if (lock) await reader.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.id, taskId), eq(tasks.org_id, actor.org_id))).for('update');
  const [task] = await reader.select({
    id: tasks.id, title: tasks.title, number: tasks.number, project_id: tasks.project_id, prefix: projects.prefix,
    project_deleted: projects.is_deleted, text_version: textVersionSql, name: users.name,
  }).from(tasks)
    .innerJoin(projects, and(eq(projects.id, tasks.project_id), eq(projects.org_id, tasks.org_id)))
    .innerJoin(orgMembers, and(eq(orgMembers.org_id, tasks.org_id), eq(orgMembers.user_id, actor.id)))
    .innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(eq(tasks.id, taskId), eq(tasks.org_id, actor.org_id), eq(tasks.is_deleted, false), canOpenSql(actor.org_id))).limit(1);
  if (!task) throw notFound();
  return { ...task, key: `${task.prefix}-${task.number}` };
}
type OpenTask = Awaited<ReturnType<typeof openTask>>;

async function openTaskToChange(tx: Tx, actor: SignOffActor, taskId: string): Promise<OpenTask> {
  const task = await openTask(tx, actor, taskId, true);
  if (task.project_deleted) throw new SignOffError(PROJECT_DELETED.error, PROJECT_DELETED.code, 409);
  return task;
}

/** Every request on the task, oldest first. */
export async function listSignOffs(actor: SignOffActor, taskId: string) {
  const task = await openTask(db, actor, taskId);
  const rows = await signOffs(db, actor.org_id, eq(taskSignOffs.task_id, taskId)).orderBy(asc(taskSignOffs.created_at), asc(taskSignOffs.id));
  const waiting = rows.find((row) => row.status === 'waiting');
  return {
    requests: rows.map((row) => viewOf(row, actor.id)),
    can_ask: !task.project_deleted && (!waiting || isStale(waiting)),
  };
}

/** Who can be asked: people who can open the task. A guest is offered only the people they can see. */
async function peopleToAsk(reader: Reader, actor: SignOffActor, taskId: string, only?: string) {
  const viewer = await peopleViewer(actor.org_id, actor.id, reader);
  return reader.select({ id: users.id, name: users.name }).from(orgMembers)
    .innerJoin(users, eq(users.id, orgMembers.user_id))
    .innerJoin(tasks, and(eq(tasks.id, taskId), eq(tasks.org_id, orgMembers.org_id)))
    .where(and(canOpenSql(actor.org_id), personVisibleSql(viewer, users.id), only === undefined ? undefined : eq(users.id, only)))
    .orderBy(sql`lower(${users.name})`, users.id);
}
export async function listPeopleToAsk(actor: SignOffActor, taskId: string) {
  await openTask(db, actor, taskId);
  return peopleToAsk(db, actor, taskId);
}

export type SignOffMark = { state: 'waiting' | 'signed_off' | 'changes_wanted' | 'changed'; person_name: string };

/** The latest request that was not taken back or replaced: what the task shows now. */
const isCurrentSql = sql`${taskSignOffs.status} NOT IN ('taken_back', 'replaced')`;

/**
 * Where the sign-off of a task stands, as a column of a list's own statement
 * over `tasks`, so a list asks nothing more. It reads a description only of a
 * task whose text somebody was asked about. The statement has checked that
 * the reader may see the task.
 */
export const signOffMarkSql = sql<SignOffMark | null>`(SELECT jsonb_build_object(
    'state', CASE WHEN ${changedSql(byAlias('mark', ['file_id', 'version']), byAlias('marked_task', ['id', 'org_id', 'title', 'description']))} IS NULL THEN mark.status ELSE 'changed' END,
    'person_name', mark_person.name)
  FROM task_sign_offs mark
  JOIN tasks marked_task ON marked_task.id = mark.task_id AND marked_task.org_id = mark.org_id
  JOIN users mark_person ON mark_person.id = mark.person_id
  WHERE mark.org_id = ${tasks.org_id} AND mark.task_id = ${tasks.id} AND mark.status NOT IN ('taken_back', 'replaced')
  ORDER BY mark.created_at DESC, mark.id DESC LIMIT 1)`;

/** What an agent that can read the task sees of it: the state, never the note or the comment. */
export async function signOffForAgent(orgId: string, taskId: string) {
  const [row] = await signOffs(db, orgId, and(eq(taskSignOffs.task_id, taskId), isCurrentSql)).orderBy(desc(taskSignOffs.created_at), desc(taskSignOffs.id)).limit(1);
  return row ? { state: row.changed ? 'changed' : row.status, person_name: row.person_name, file_name: row.file_name, asked_at: row.asked_at, answered_at: row.closed_at } : null;
}

const FILE_UNAVAILABLE = 'That file is not on this task, or cannot be opened.';
async function fileCanBeOpened(fileId: string, orgId: string, userId: string): Promise<boolean> {
  const file = await getVisibleAttachment(fileId, orgId, userId);
  return file !== null && file.processing_status !== 'blocked';
}

/** Held before the task, in the order a download holds them (attachment-access.ts). */
async function holdFile(tx: Tx, orgId: string, fileId: string | null) {
  if (fileId) await tx.select({ id: files.id }).from(files).where(and(eq(files.id, fileId), eq(files.org_id, orgId))).for('share');
}

const record = (tx: Tx, actor: SignOffActor, taskId: string, action: string, says: string | null) => tx.insert(taskActivity)
  .values({ org_id: actor.org_id, task_id: taskId, user_id: actor.id, action, new_value: says, created_at: sql`clock_timestamp()` });

function tell(tx: Tx, actor: SignOffActor, task: OpenTask, to: string, signOffId: string, title: string, body: Array<string | null>, needsAnswer: boolean, kind: 'asked' | 'answered') {
  return createNotificationIfAllowed({
    org_id: actor.org_id, user_id: to, type: 'task_updated', title: `${title} ${task.key}`,
    body: body.filter(Boolean).map((part) => [...part!].slice(0, 300).join('')).join(' · '),
    link: `/tasks?task=${task.key}`,
    metadata: { task_id: task.id, sign_off_id: signOffId, action_required: needsAnswer, attention_dedupe_key: `sign-off-${kind}:${signOffId}` },
  }, { channel: 'tasks' }, tx);
}

/** After the commit: `over` needs nobody any more, the notice goes out, and open screens read the task again. */
async function published(actor: SignOffActor, task: OpenTask, over: string | undefined, resolution: string, notice: Notice) {
  try {
    if (over) {
      await db.update(notifications).set({ is_read: true }).where(and(eq(notifications.org_id, actor.org_id), sql`${notifications.metadata}->>'sign_off_id' = ${over}`,
        sql`${notifications.user_id} IN (SELECT unnest(ARRAY[s.person_id, s.asked_by]) FROM task_sign_offs s WHERE s.id = ${over} AND s.org_id = ${actor.org_id})`, notice ? sql`${notifications.id} <> ${notice.id}` : undefined));
      await resolveAttentionBySource({ orgId: actor.org_id, sourceType: 'notification', sourceId: over, resolution, actorUserId: actor.id });
    }
    if (notice) {
      await syncNotificationToAttention(notice);
      await emitVisibleNotification(notice);
    }
  } catch {
    console.error('Failed to deliver the notice of a sign-off');
  }
  emitOrgTaskEvent(actor.org_id, 'task:updated', { id: task.id, project_id: task.project_id, changed_fields: ['sign_off'] });
}

export async function askForSignOff(actor: SignOffActor, taskId: string, asked: { person_id: string; file_id?: string | null; note?: string | null }) {
  const fileId = asked.file_id ?? null;
  await openTask(db, actor, taskId);
  if (fileId && !await fileCanBeOpened(fileId, actor.org_id, actor.id)) throw new SignOffError(FILE_UNAVAILABLE, 'FILE_UNAVAILABLE', 400);
  const done = await db.transaction(async (tx) => {
    await holdFile(tx, actor.org_id, fileId);
    const task = await openTaskToChange(tx, actor, taskId);
    const [person] = await peopleToAsk(tx, actor, taskId, asked.person_id);
    if (!person) throw new SignOffError('That person cannot open this task. Choose somebody else.', 'PERSON_UNAVAILABLE', 400);
    let fileName: string | null = null;
    if (fileId) {
      const [file] = await tx.select({ name: files.filename, on_task: sql<boolean>`${onTaskSql(files.id)}`, replaced: sql<boolean>`${newerFileSql(files.id)}` })
        .from(files).innerJoin(tasks, and(eq(tasks.id, taskId), eq(tasks.org_id, files.org_id)))
        .where(and(eq(files.id, fileId), eq(files.org_id, actor.org_id))).limit(1);
      if (!file?.on_task) throw new SignOffError(FILE_UNAVAILABLE, 'FILE_UNAVAILABLE', 400);
      if (file.replaced) throw new SignOffError('There is a newer version of that file on this task. Choose that one.', 'FILE_REPLACED', 409);
      fileName = file.name;
    }
    const [last] = await signOffs(tx, actor.org_id, eq(taskSignOffs.task_id, taskId)).orderBy(desc(taskSignOffs.created_at), desc(taskSignOffs.id)).limit(1);
    if (last?.status === 'waiting') {
      if (!isStale(last)) throw new SignOffError(`${last.person_name} has been asked already. One request can be open at a time.`, 'SIGN_OFF_OPEN', 409);
      await tx.update(taskSignOffs).set({ status: 'replaced', closed_at: sql`clock_timestamp()` }).where(and(eq(taskSignOffs.id, last.id), eq(taskSignOffs.org_id, actor.org_id)));
    }
    const note = asked.note?.trim() || null;
    const [made] = await tx.insert(taskSignOffs).values({
      org_id: actor.org_id, task_id: taskId, asked_by: actor.id, person_id: person.id, file_id: fileId, file_name: fileName,
      version: fileId ?? task.text_version, note, created_at: sql`clock_timestamp()`,
    }).returning({ id: taskSignOffs.id });
    await record(tx, actor, taskId, 'sign_off_asked', fileName ? `${person.name}: ${fileName}` : person.name);
    const notice = person.id === actor.id ? null
      : await tell(tx, actor, task, person.id, made!.id, `${await noticeSenderName(actor.org_id, { id: actor.id, name: task.name }, person.id, tx)} asked you to sign off`, [task.title, fileName, note], true, 'asked');
    return { id: made!.id, task, over: last?.id, notice };
  });
  await published(actor, done.task, done.over, 'sign_off_asked_again', done.notice);
  return { id: done.id };
}

export async function answerSignOff(actor: SignOffActor, taskId: string, signOffId: string,
  given: { answer: 'signed_off' | 'changes_wanted'; version: string; comment?: string | null }) {
  await openTask(db, actor, taskId);
  const mine = and(eq(taskSignOffs.id, signOffId), eq(taskSignOffs.task_id, taskId))!;
  const [before] = await signOffs(db, actor.org_id, mine).limit(1);
  if (!before) throw requestNotFound();
  if (before.person_id !== actor.id) throw new SignOffError(`Only ${before.person_name} can answer this.`, 'NOT_YOUR_SIGN_OFF', 403);
  const fileCanOpen = !before.file_id || await fileCanBeOpened(before.file_id, actor.org_id, actor.id);
  const done = await db.transaction(async (tx) => {
    await holdFile(tx, actor.org_id, before.file_id);
    const task = await openTaskToChange(tx, actor, taskId);
    const [row] = await signOffs(tx, actor.org_id, mine).limit(1);
    if (!row) throw requestNotFound();
    if (row.status !== 'waiting') throw closed();
    if (row.version !== given.version || isStale(row) || !fileCanOpen) throw changedSince();
    const comment = given.answer === 'changes_wanted' ? given.comment!.trim() : null;
    await tx.update(taskSignOffs).set({ status: given.answer, comment, closed_at: sql`clock_timestamp()` })
      .where(and(eq(taskSignOffs.id, row.id), eq(taskSignOffs.org_id, actor.org_id), eq(taskSignOffs.status, 'waiting')));
    await record(tx, actor, taskId, given.answer === 'signed_off' ? 'signed_off' : 'sign_off_changes_wanted', row.file_name);
    // Somebody who can no longer open the task is told nothing of it.
    const [reads] = row.asked_by === actor.id ? [] : await tx.select({ id: users.id }).from(orgMembers).innerJoin(users, eq(users.id, orgMembers.user_id))
      .innerJoin(tasks, and(eq(tasks.id, taskId), eq(tasks.org_id, orgMembers.org_id)))
      .where(and(canOpenSql(actor.org_id), eq(users.id, row.asked_by))).limit(1);
    const notice = reads ? await tell(tx, actor, task, row.asked_by, row.id,
      `${await noticeSenderName(actor.org_id, { id: actor.id, name: task.name }, row.asked_by, tx)} ${comment === null ? 'signed off' : 'asked for changes on'}`,
      [task.title, row.file_name, comment], comment !== null, 'answered') : null;
    return { task, notice };
  });
  await published(actor, done.task, signOffId, 'sign_off_answered', done.notice);
}

export async function takeBackSignOff(actor: SignOffActor, taskId: string, signOffId: string) {
  const task = await db.transaction(async (tx) => {
    const open = await openTaskToChange(tx, actor, taskId);
    const [row] = await signOffs(tx, actor.org_id, and(eq(taskSignOffs.id, signOffId), eq(taskSignOffs.task_id, taskId))).limit(1);
    if (!row) throw requestNotFound();
    if (row.asked_by !== actor.id) throw new SignOffError(`Only ${row.asked_by_name} can take this back.`, 'NOT_YOUR_SIGN_OFF', 403);
    if (row.status !== 'waiting') throw closed();
    await tx.update(taskSignOffs).set({ status: 'taken_back', closed_at: sql`clock_timestamp()` })
      .where(and(eq(taskSignOffs.id, row.id), eq(taskSignOffs.org_id, actor.org_id), eq(taskSignOffs.status, 'waiting')));
    await record(tx, actor, taskId, 'sign_off_taken_back', row.person_name);
    return open;
  });
  await published(actor, task, signOffId, 'sign_off_taken_back', null);
}

/** A file came onto the task: where a sign-off is shown, open screens read it again. */
export async function fileAddedToSignedTask(orgId: string, taskId: string): Promise<void> {
  const [task] = await db.select({ project_id: tasks.project_id }).from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.org_id, orgId), sql`EXISTS (SELECT 1 FROM task_sign_offs s WHERE s.org_id = ${orgId} AND s.task_id = ${taskId})`)).limit(1);
  if (task) emitOrgTaskEvent(orgId, 'task:updated', { id: taskId, project_id: task.project_id, changed_fields: ['attachments', 'sign_off'] });
}

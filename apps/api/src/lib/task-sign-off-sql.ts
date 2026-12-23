// What a sign-off of a task counts for, and who may see a notice about one, as
// SQL for the statements of others. The rules are in task-sign-offs.ts. This
// module reads no database itself.
import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { tasks } from '@deft/db/schema';
import { taskAliasColumns, visibleTaskSql } from './task-visibility.js';

/** The task and the sign-off a condition reads, by their names in the statement. */
type TaskRef = Record<'id' | 'org_id' | 'title' | 'description', SQLWrapper>;
type SignOffRef = Record<'file_id' | 'version', SQLWrapper>;
const byAlias = <K extends string>(name: string, columns: readonly K[]) =>
  Object.fromEntries(columns.map((column) => [column, sql.raw(`${name}.${column}`)])) as Record<K, SQL>;
const taskRef = (name: string): TaskRef => byAlias(name, ['id', 'org_id', 'title', 'description']);
const signOffRef = (name: string): SignOffRef => byAlias(name, ['file_id', 'version']);

/** The title and description of a task as one value. */
export const textVersionOf = (task: Pick<TaskRef, 'title' | 'description'>) => sql<string>`encode(sha256(convert_to(jsonb_build_array(${task.title}, coalesce(${task.description}, ''))::text, 'UTF8')), 'hex')`;
export const textVersionSql = textVersionOf(tasks);

/** The files of a task: linked to it, or named by files.task_id alone. */
const filesOfTaskSql = (task: TaskRef) => sql`(SELECT link.file_id FROM task_attachments link WHERE link.org_id = ${task.org_id} AND link.task_id = ${task.id}
    UNION ALL SELECT owned.id FROM files owned WHERE owned.org_id = ${task.org_id} AND owned.task_id = ${task.id})`;
/** The file is on the task and can be opened: one that the safety check refuses counts as gone. */
export const onTaskSql = (fileId: SQLWrapper, task: TaskRef = tasks) => sql`EXISTS (SELECT 1 FROM files held WHERE held.id = ${fileId} AND held.org_id = ${task.org_id}
  AND held.processing_status <> 'blocked' AND held.id IN ${filesOfTaskSql(task)})`;
/** Which of two files with one name is the later: by time as the API tells it (milliseconds), then by id (filesToAsk in the web app). */
const placeSql = (file: string) => sql.raw(`(date_trunc('milliseconds', ${file}.created_at), ${file}.id COLLATE "C")`);
/** A later file on the task with the same name, which can be opened. */
export const newerFileSql = (fileId: SQLWrapper, task: TaskRef = tasks) => sql`EXISTS (SELECT 1 FROM files newer
  JOIN files asked ON asked.id = ${fileId} AND asked.org_id = newer.org_id
  WHERE newer.id IN ${filesOfTaskSql(task)} AND newer.org_id = ${task.org_id} AND newer.processing_status <> 'blocked'
    AND lower(newer.filename) = lower(asked.filename) AND ${placeSql('newer')} > ${placeSql('asked')})`;
/** What is different now from what was asked about. */
export const changedSql = (signOff: SignOffRef, task: TaskRef) => sql<'text' | 'file_newer' | 'file_gone' | null>`CASE
    WHEN ${signOff.file_id} IS NULL THEN CASE WHEN ${signOff.version} <> ${textVersionOf(task)} THEN 'text' END
    WHEN NOT ${onTaskSql(signOff.file_id, task)} THEN 'file_gone'
    WHEN ${newerFileSql(signOff.file_id, task)} THEN 'file_newer' END`;

export type SignOffMark = { state: 'waiting' | 'signed_off' | 'changes_wanted' | 'changed'; person_name: string };

/**
 * Where the sign-off of a task stands, as a column of a list's own statement
 * over `tasks`, so a list asks nothing more. It reads a description only of a
 * task whose text somebody was asked about. The statement has checked that
 * the reader may see the task.
 */
export const signOffMarkSql = sql<SignOffMark | null>`(SELECT jsonb_build_object(
    'state', CASE WHEN ${changedSql(signOffRef('mark'), taskRef('tasks'))} IS NULL THEN mark.status ELSE 'changed' END,
    'person_name', mark_person.name)
  FROM task_sign_offs mark
  JOIN users mark_person ON mark_person.id = mark.person_id
  WHERE mark.org_id = tasks.org_id AND mark.task_id = tasks.id AND mark.status NOT IN ('taken_back', 'replaced')
  ORDER BY mark.created_at DESC, mark.id DESC LIMIT 1)`;

/**
 * Whether `userId` may see a notice about the sign-off `signOffId` now: its
 * task exists, is not deleted and is one they may see, whatever their role. A
 * request nobody can answer any more is told to nobody: one that waits while
 * what it asks about has changed, until that is as it was again, and one that
 * another request replaced. Never null.
 */
export function signOffNoticeVisibleSql(userId: string | SQL, signOffId: SQLWrapper, orgId: SQLWrapper): SQL {
  return sql`COALESCE((SELECT ${visibleTaskSql(userId, taskAliasColumns('noticed_sign_task'))}
      AND CASE noticed_sign_off.status WHEN 'waiting' THEN (${changedSql(signOffRef('noticed_sign_off'), taskRef('noticed_sign_task'))}) IS NULL
        ELSE noticed_sign_off.status <> 'replaced' END
    FROM task_sign_offs noticed_sign_off
    JOIN tasks noticed_sign_task ON noticed_sign_task.id = noticed_sign_off.task_id AND noticed_sign_task.org_id = noticed_sign_off.org_id
    WHERE noticed_sign_off.id = ${signOffId} AND noticed_sign_off.org_id = ${orgId} AND noticed_sign_task.is_deleted = false), false)`;
}

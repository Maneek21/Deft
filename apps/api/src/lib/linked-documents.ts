// A project's Docs tab and a task's linked docs (upgrade 0.3.0-preview.162).
//
// A link is a pointer. It never gives anyone a role on a drive or a
// document: nothing here writes drive_members or document_shares, and what
// a person may open is decided by the access check alone
// (lib/document-access.ts).
//
// What a viewer is shown (the rule of lib/chat-documents.ts, C4):
// - A linked document is listed only to someone who can open it, with their
//   own role. One they can't open gives no row, and nothing counts it: the
//   lists say nothing about whether such a link exists.
// - A linked drive is listed only to someone who holds a role on it. A
//   project may have any number of linked drives, so a drive hidden from a
//   viewer takes no place they could notice.
// - A drive's name, and a folder's, show only to someone who can view the
//   drive; otherwise they are null.
//
// Who may link and unlink: someone who may add tasks to the project
// (lib/project-visibility.ts canAddTasksToProjectSql) or change the task
// (lib/task-visibility.ts, as PATCH /api/tasks/:id does) and who can open the
// document or holds a role on the drive. Each write is ONE statement that
// checks both and writes only when both hold, so the two are true at the
// same moment: no change to the caller's access between two checks can
// slip a link in or out. A document or a drive the caller can't see answers
// exactly as one that doesn't exist, whether or not it is linked. Guests
// have no rule of their own here.
//
// Linking and unlinking write no task activity and send no live event:
// either would tell people who can't open the document that a link exists.
//
// Every list statement is one statement held to the access check; each has
// a planning-memory test (document-access-planning-db.test.ts).
import { randomUUID } from 'node:crypto';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { documents, drives, type DocRole } from '@deft/db/documents';
import { projects, tasks } from '@deft/db/schema';
import type { SharedCursor } from './chat-documents.js';
import { db } from './db.js';
import { visibleDocumentCondition, visibleDriveCondition, visibleDriveIdSql } from './document-access.js';
import { canAddTasksToProjectSql, visibleProjectSql } from './project-visibility.js';
import { visibleTaskSql } from './task-visibility.js';

type Reader = Pick<typeof db, 'select' | 'execute'>;
type Writer = Pick<typeof db, 'execute'>;

/** A list of linked documents comes this many a page, newest link first. */
export const LINKED_PAGE_SIZE = 50;

/** What a document link hangs on. */
export type LinkTarget = { kind: 'project' | 'task'; id: string };

export type LinkedDocument = {
  id: string; title: string; home: { drive_name: string | null; folder_name: string | null }; role: DocRole;
  /** The document's last edit, ISO UTC, or null (as GET /api/documents/:id). */
  last_edited_at: string | null;
  /** The last editor's user id, or null. */
  last_edited_by: string | null;
};

export type LinkedDocumentsPage = {
  linked: LinkedDocument[];
  /** The cursor of the next page of `linked`, or null on the last page. */
  next_cursor: string | null;
};

export type LinkedDrive = { id: string; name: string; role: DocRole };

/** The link table of a target and its column naming the target. Both are fixed names, never caller text. */
function linkTable(kind: LinkTarget['kind']): { table: SQL; column: SQL; key: SQL } {
  return kind === 'project'
    ? { table: sql.raw('project_document_links'), column: sql.raw('linked_into.project_id'), key: sql.raw('project_id') }
    : { table: sql.raw('task_document_links'), column: sql.raw('linked_into.task_id'), key: sql.raw('task_id') };
}

/**
 * For a statement over the `documents` table (not aliased) whose rows the
 * viewer can already view: their role on the row, from full down
 * (lib/chat-documents.ts viewerRoleSql).
 */
function viewerRoleSql(userId: string, orgId: string): SQL {
  return sql`CASE WHEN ${visibleDocumentCondition(userId, orgId, 'full')} THEN 'full'
    WHEN ${visibleDocumentCondition(userId, orgId, 'edit')} THEN 'edit'
    WHEN ${visibleDocumentCondition(userId, orgId, 'comment')} THEN 'comment'
    ELSE 'view' END`;
}

/**
 * The statement for a page of a target's linked documents: those linked to
 * it that the viewer can open, newest link first (the link's id breaks a
 * tie), after `cursor` when given, at most `limit`, each with the viewer's
 * role and its home's names where they can view its drive. Each row carries
 * its link's position (`link_at`, `link_id`) for the next cursor. No row
 * says who linked it or when. Exported for its planning test.
 */
export function targetLinkedDocumentsQuery(userId: string, orgId: string, target: LinkTarget, cursor: SharedCursor | null = null,
  limit = LINKED_PAGE_SIZE + 1): SQL {
  const { table, column } = linkTable(target.kind);
  const after = cursor ? sql`AND (linked_into.created_at, linked_into.id) < (${cursor.at}::timestamp, ${cursor.id})` : sql``;
  return sql`SELECT ${documents.id} AS id, ${documents.title} AS title,
      CASE WHEN linked_drive_seen.visible THEN linked_drive.name END AS drive_name,
      CASE WHEN linked_drive_seen.visible THEN linked_folder.name END AS folder_name,
      ${viewerRoleSql(userId, orgId)} AS role,
      to_char(linked_into.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.US') AS link_at, linked_into.id AS link_id,
      to_char(${documents.last_edited_at}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_edited_at,
      ${documents.last_edited_by} AS last_edited_by
    FROM ${table} linked_into
    JOIN ${documents} ON ${documents.id} = linked_into.document_id AND ${documents.org_id} = linked_into.org_id
    JOIN drives linked_drive ON linked_drive.id = ${documents.drive_id} AND linked_drive.org_id = ${documents.org_id}
    LEFT JOIN doc_folders linked_folder ON linked_folder.id = ${documents.folder_id} AND linked_folder.org_id = ${documents.org_id}
      AND linked_folder.is_deleted = false
    CROSS JOIN LATERAL (SELECT ${visibleDriveIdSql(userId, orgId, sql`${documents.drive_id}`)} AS visible) linked_drive_seen
    WHERE linked_into.org_id = ${orgId} AND ${column} = ${target.id}
      ${after}
      AND ${visibleDocumentCondition(userId, orgId)}
    ORDER BY linked_into.created_at DESC, linked_into.id DESC
    LIMIT ${limit}`;
}

/** A page of the documents linked to `target` that `userId` can open, after `cursor`. The caller has checked the target. */
export async function linkedDocuments(reader: Reader, userId: string, orgId: string, target: LinkTarget,
  cursor: SharedCursor | null = null): Promise<LinkedDocumentsPage> {
  const rows = (await reader.execute(targetLinkedDocumentsQuery(userId, orgId, target, cursor))).rows as Array<{
    id: string; title: string; drive_name: string | null; folder_name: string | null; role: DocRole; link_at: string; link_id: string;
    last_edited_at: string | null; last_edited_by: string | null;
  }>;
  const page = rows.slice(0, LINKED_PAGE_SIZE);
  const last = page[page.length - 1];
  return {
    linked: page.map((row) => ({
      id: row.id, title: row.title, home: { drive_name: row.drive_name, folder_name: row.folder_name }, role: row.role,
      last_edited_at: row.last_edited_at, last_edited_by: row.last_edited_by,
    })),
    next_cursor: rows.length > LINKED_PAGE_SIZE && last ? `${last.link_at}|${last.link_id}` : null,
  };
}

/**
 * The statement for a project's linked drives: those the viewer holds a
 * role on, oldest link first, each with that role. A drive they hold no
 * role on gives no row. Exported for its planning test.
 */
export function projectLinkedDrivesQuery(userId: string, orgId: string, projectId: string): SQL {
  return sql`SELECT ${drives.id} AS id, ${drives.name} AS name,
      CASE WHEN ${visibleDriveCondition(userId, orgId, 'full')} THEN 'full'
        WHEN ${visibleDriveCondition(userId, orgId, 'edit')} THEN 'edit'
        WHEN ${visibleDriveCondition(userId, orgId, 'comment')} THEN 'comment'
        ELSE 'view' END AS role
    FROM project_drive_links linked_into
    JOIN ${drives} ON ${drives.id} = linked_into.drive_id AND ${drives.org_id} = linked_into.org_id
    WHERE linked_into.org_id = ${orgId} AND linked_into.project_id = ${projectId}
      AND ${visibleDriveCondition(userId, orgId)}
    ORDER BY linked_into.created_at, linked_into.id`;
}

/** The drives linked to the project that `userId` holds a role on. The caller has checked the project. */
export async function projectLinkedDrives(reader: Reader, userId: string, orgId: string, projectId: string): Promise<LinkedDrive[]> {
  const rows = (await reader.execute(projectLinkedDrivesQuery(userId, orgId, projectId))).rows as LinkedDrive[];
  return rows.map((row) => ({ id: row.id, name: row.name, role: row.role }));
}

/**
 * True when `userId` may see the live project `projectId` of `orgId`, and so
 * its links to what they can open (lib/project-visibility.ts).
 */
async function canSeeProject(reader: Pick<Reader, 'select'>, userId: string, orgId: string, projectId: string): Promise<boolean> {
  const [row] = await reader.select({ id: projects.id }).from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.org_id, orgId), eq(projects.is_deleted, false), visibleProjectSql(userId)))
    .limit(1);
  return !!row;
}

/**
 * True when `userId` may see, and so change, the live task `taskId` of
 * `orgId`: the rule PATCH /api/tasks/:id applies (lib/task-visibility.ts).
 */
export async function canChangeTask(reader: Pick<Reader, 'select'>, userId: string, orgId: string, taskId: string): Promise<boolean> {
  const [row] = await reader.select({ id: tasks.id }).from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.org_id, orgId), eq(tasks.is_deleted, false), visibleTaskSql(userId)))
    .limit(1);
  return !!row;
}

/** True when `userId` may read the links of `target` (canSeeProject, canChangeTask). */
export function canReadTarget(reader: Pick<Reader, 'select'>, userId: string, orgId: string, target: LinkTarget): Promise<boolean> {
  return target.kind === 'project' ? canSeeProject(reader, userId, orgId, target.id) : canChangeTask(reader, userId, orgId, target.id);
}

/** What a link or an unlink came to. */
export type LinkOutcome =
  /** Written, or already as asked. */
  | 'done'
  /** No such project or task for this caller. */
  | 'no-target'
  /** Linking: no such document or drive for this caller. Unlinking: no such link for this caller. */
  | 'no-resource';

/**
 * True, in SQL, when `userId` may link to the live project `projectId` of `orgId`: whoever may add a task to it. A guest
 * who sees it only through a task that names them reads its links and changes none.
 */
function projectAllowedSql(userId: string, orgId: string, projectId: string): SQL {
  return sql`EXISTS (SELECT 1 FROM ${projects} WHERE ${projects.id} = ${projectId} AND ${projects.org_id} = ${orgId}
    AND ${projects.is_deleted} = false AND ${canAddTasksToProjectSql(userId)})`;
}

/** True, in SQL, when `userId` may link to `target`. */
function targetAllowedSql(userId: string, orgId: string, target: LinkTarget): SQL {
  if (target.kind === 'project') return projectAllowedSql(userId, orgId, target.id);
  return sql`EXISTS (SELECT 1 FROM ${tasks} WHERE ${tasks.id} = ${target.id} AND ${tasks.org_id} = ${orgId}
    AND ${tasks.is_deleted} = false AND ${visibleTaskSql(userId)})`;
}

/** Runs one write statement that answers a single row { target_ok, resource_ok }. */
async function outcomeOf(writer: Writer, statement: SQL): Promise<LinkOutcome> {
  const result = await writer.execute(statement);
  const row = (result.rows as Array<{ target_ok: boolean; resource_ok: boolean }>)[0];
  if (!row?.target_ok) return 'no-target';
  return row.resource_ok ? 'done' : 'no-resource';
}

/**
 * The statement that links the document to `target` for `userId`: it writes
 * only when, in its one snapshot, they may change the target and can open
 * the document. Nothing is read about existing links, so a document they
 * can't open answers alike whether or not it exists or is already linked.
 * Linking a document that is already linked changes nothing.
 */
export function linkDocumentStatement(userId: string, orgId: string, target: LinkTarget, documentId: string): SQL {
  const { table, key } = linkTable(target.kind);
  return sql`WITH allowed AS (
      SELECT ${targetAllowedSql(userId, orgId, target)} AS target_ok,
        EXISTS (SELECT 1 FROM ${documents} WHERE ${documents.id} = ${documentId} AND ${visibleDocumentCondition(userId, orgId)}) AS resource_ok
    ), written AS (
      INSERT INTO ${table} (id, org_id, ${key}, document_id, linked_by)
      SELECT ${randomUUID()}::text, ${orgId}::text, ${target.id}::text, ${documentId}::text, ${userId}::text
      FROM allowed WHERE allowed.target_ok AND allowed.resource_ok
      ON CONFLICT (${key}, document_id) DO NOTHING
    )
    SELECT allowed.target_ok, allowed.resource_ok FROM allowed`;
}

/** Links the document to `target` for `userId` (linkDocumentStatement). */
export function linkDocument(writer: Writer, userId: string, orgId: string, target: LinkTarget, documentId: string): Promise<LinkOutcome> {
  return outcomeOf(writer, linkDocumentStatement(userId, orgId, target, documentId));
}

/**
 * The statement that removes the link between `target` and the document for
 * `userId`: the link goes only when, in its one snapshot, they may change
 * the target and can open the document. No such link, and a link to a
 * document they can't open, answer alike ('no-resource').
 */
export function unlinkDocumentStatement(userId: string, orgId: string, target: LinkTarget, documentId: string): SQL {
  const { table, column } = linkTable(target.kind);
  return sql`WITH allowed AS (
      SELECT ${targetAllowedSql(userId, orgId, target)} AS target_ok
    ), removed AS (
      DELETE FROM ${table} linked_into
      WHERE linked_into.org_id = ${orgId} AND ${column} = ${target.id} AND linked_into.document_id = ${documentId}
        AND (SELECT allowed.target_ok FROM allowed)
        AND EXISTS (SELECT 1 FROM ${documents} WHERE ${documents.id} = linked_into.document_id AND ${visibleDocumentCondition(userId, orgId)})
      RETURNING linked_into.id
    )
    SELECT allowed.target_ok, EXISTS (SELECT 1 FROM removed) AS resource_ok FROM allowed`;
}

/** Removes the link between `target` and the document for `userId` (unlinkDocumentStatement). */
export function unlinkDocument(writer: Writer, userId: string, orgId: string, target: LinkTarget, documentId: string): Promise<LinkOutcome> {
  return outcomeOf(writer, unlinkDocumentStatement(userId, orgId, target, documentId));
}

/**
 * The statement that links the drive to the project for `userId`: it writes
 * only when, in its one snapshot, they may change the project and hold a
 * role on the drive. View is enough: the link gives nobody anything. A
 * drive they hold no role on answers alike whether or not it exists or is
 * already linked. Linking a drive that is already linked changes nothing.
 */
export function linkProjectDriveStatement(userId: string, orgId: string, projectId: string, driveId: string): SQL {
  return sql`WITH allowed AS (
      SELECT ${projectAllowedSql(userId, orgId, projectId)} AS target_ok,
        EXISTS (SELECT 1 FROM ${drives} WHERE ${drives.id} = ${driveId} AND ${visibleDriveCondition(userId, orgId)}) AS resource_ok
    ), written AS (
      INSERT INTO project_drive_links (id, org_id, project_id, drive_id, linked_by)
      SELECT ${randomUUID()}::text, ${orgId}::text, ${projectId}::text, ${driveId}::text, ${userId}::text
      FROM allowed WHERE allowed.target_ok AND allowed.resource_ok
      ON CONFLICT (project_id, drive_id) DO NOTHING
    )
    SELECT allowed.target_ok, allowed.resource_ok FROM allowed`;
}

/** Links the drive to the project for `userId` (linkProjectDriveStatement). */
export function linkProjectDrive(writer: Writer, userId: string, orgId: string, projectId: string, driveId: string): Promise<LinkOutcome> {
  return outcomeOf(writer, linkProjectDriveStatement(userId, orgId, projectId, driveId));
}

/**
 * The statement that removes the link between the project and the drive for
 * `userId`: the link goes only when, in its one snapshot, they may change
 * the project and hold a role on the drive.
 */
export function unlinkProjectDriveStatement(userId: string, orgId: string, projectId: string, driveId: string): SQL {
  return sql`WITH allowed AS (
      SELECT ${projectAllowedSql(userId, orgId, projectId)} AS target_ok
    ), removed AS (
      DELETE FROM project_drive_links linked_into
      WHERE linked_into.org_id = ${orgId} AND linked_into.project_id = ${projectId} AND linked_into.drive_id = ${driveId}
        AND (SELECT allowed.target_ok FROM allowed)
        AND EXISTS (SELECT 1 FROM ${drives} WHERE ${drives.id} = linked_into.drive_id AND ${visibleDriveCondition(userId, orgId)})
      RETURNING linked_into.id
    )
    SELECT allowed.target_ok, EXISTS (SELECT 1 FROM removed) AS resource_ok FROM allowed`;
}

/** Removes the link between the project and the drive for `userId` (unlinkProjectDriveStatement). */
export function unlinkProjectDrive(writer: Writer, userId: string, orgId: string, projectId: string, driveId: string): Promise<LinkOutcome> {
  return outcomeOf(writer, unlinkProjectDriveStatement(userId, orgId, projectId, driveId));
}

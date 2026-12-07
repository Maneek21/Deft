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
// Who may link and unlink: someone who may change the project or the task
// (the caller of this module checks that: lib/project-visibility.ts,
// lib/task-visibility.ts, as PATCH /api/projects/:id and PATCH
// /api/tasks/:id do) and who can open the document or holds a role on the
// drive. A document or a drive the caller can't see answers exactly as one
// that doesn't exist, before anything is looked up about existing links.
// Guests have no rule of their own here.
//
// Linking and unlinking write no task activity and send no live event:
// either would tell people who can't open the document that a link exists.
//
// Every list statement is one statement held to the access check; each has
// a planning-memory test (document-access-planning-db.test.ts).
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { documents, drives, projectDocumentLinks, projectDriveLinks, taskDocumentLinks, type DocRole } from '@deft/db/documents';
import { projects, tasks } from '@deft/db/schema';
import type { SharedCursor } from './chat-documents.js';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { db } from './db.js';
import { visibleDocumentCondition, visibleDriveCondition, visibleDriveIdSql } from './document-access.js';
import { visibleProjectSql } from './project-visibility.js';
import { visibleTaskSql } from './task-visibility.js';

type Reader = Pick<typeof db, 'select' | 'execute'>;
type Writer = Pick<CoreDatabaseTransaction, 'select' | 'insert' | 'execute'>;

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
function linkTable(kind: LinkTarget['kind']): { table: SQL; column: SQL } {
  return kind === 'project'
    ? { table: sql.raw('project_document_links'), column: sql.raw('linked_into.project_id') }
    : { table: sql.raw('task_document_links'), column: sql.raw('linked_into.task_id') };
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
 * True when `userId` may see, and so change, the live project `projectId` of
 * `orgId`: the rule PATCH /api/projects/:id applies (lib/project-visibility.ts).
 */
export async function canChangeProject(reader: Pick<Reader, 'select'>, userId: string, orgId: string, projectId: string): Promise<boolean> {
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

/** True when `userId` may change `target` (canChangeProject, canChangeTask). */
export function canChangeTarget(reader: Pick<Reader, 'select'>, userId: string, orgId: string, target: LinkTarget): Promise<boolean> {
  return target.kind === 'project' ? canChangeProject(reader, userId, orgId, target.id) : canChangeTask(reader, userId, orgId, target.id);
}

/**
 * Links the document to `target` for `userId`, who may change the target
 * (the caller checked, in this transaction). False when they can't open the
 * document, whether or not it exists or is already linked: nothing is read
 * about links before the access check. Linking a document that is already
 * linked changes nothing and is true.
 */
export async function linkDocument(tx: Writer, userId: string, orgId: string, target: LinkTarget, documentId: string): Promise<boolean> {
  const [visible] = await tx.select({ id: documents.id }).from(documents)
    .where(and(eq(documents.id, documentId), visibleDocumentCondition(userId, orgId))).limit(1);
  if (!visible) return false;
  if (target.kind === 'project') {
    await tx.insert(projectDocumentLinks).values({ org_id: orgId, project_id: target.id, document_id: documentId, linked_by: userId })
      .onConflictDoNothing({ target: [projectDocumentLinks.project_id, projectDocumentLinks.document_id] });
  } else {
    await tx.insert(taskDocumentLinks).values({ org_id: orgId, task_id: target.id, document_id: documentId, linked_by: userId })
      .onConflictDoNothing({ target: [taskDocumentLinks.task_id, taskDocumentLinks.document_id] });
  }
  return true;
}

/**
 * Removes the link between `target` and the document, for `userId`, who may
 * change the target. One statement: the link goes only when they can open
 * the document. False when nothing was removed: no such link, or a document
 * they can't open, which answer alike.
 */
export async function unlinkDocument(tx: Pick<Writer, 'execute'>, userId: string, orgId: string, target: LinkTarget, documentId: string): Promise<boolean> {
  const { table, column } = linkTable(target.kind);
  const removed = await tx.execute(sql`DELETE FROM ${table} linked_into
    WHERE linked_into.org_id = ${orgId} AND ${column} = ${target.id} AND linked_into.document_id = ${documentId}
      AND EXISTS (SELECT 1 FROM ${documents} WHERE ${documents.id} = linked_into.document_id AND ${visibleDocumentCondition(userId, orgId)})
    RETURNING linked_into.id`);
  return removed.rows.length > 0;
}

/**
 * Links the drive to the project for `userId`, who may change the project.
 * False when they hold no role on the drive, whether or not it exists or is
 * already linked. Linking a drive that is already linked changes nothing
 * and is true. View is enough: the link gives nobody anything.
 */
export async function linkProjectDrive(tx: Writer, userId: string, orgId: string, projectId: string, driveId: string): Promise<boolean> {
  const [visible] = await tx.select({ id: drives.id }).from(drives)
    .where(and(eq(drives.id, driveId), visibleDriveCondition(userId, orgId))).limit(1);
  if (!visible) return false;
  await tx.insert(projectDriveLinks).values({ org_id: orgId, project_id: projectId, drive_id: driveId, linked_by: userId })
    .onConflictDoNothing({ target: [projectDriveLinks.project_id, projectDriveLinks.drive_id] });
  return true;
}

/**
 * Removes the link between the project and the drive, for `userId`, who may
 * change the project. One statement: the link goes only when they hold a
 * role on the drive. False when nothing was removed.
 */
export async function unlinkProjectDrive(tx: Pick<Writer, 'execute'>, userId: string, orgId: string, projectId: string, driveId: string): Promise<boolean> {
  const removed = await tx.execute(sql`DELETE FROM project_drive_links linked_into
    WHERE linked_into.org_id = ${orgId} AND linked_into.project_id = ${projectId} AND linked_into.drive_id = ${driveId}
      AND EXISTS (SELECT 1 FROM ${drives} WHERE ${drives.id} = linked_into.drive_id AND ${visibleDriveCondition(userId, orgId)})
    RETURNING linked_into.id`);
  return removed.rows.length > 0;
}

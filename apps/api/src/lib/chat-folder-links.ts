// A chat's folder (doc_folder_links, upgrade 0.3.0-preview.170.1): one folder
// of a drive linked to a chat, so the chat's members hold a role on that
// folder and everything under it, and on nothing else in the drive. The rule
// itself is a branch of the one access check (lib/document-access-sql.ts,
// folderGrantOn); this file makes, removes and lists links.
//
// Why not the existing grants: linking a drive to a chat (drive_members,
// principal 'space') reaches the whole drive; a share per document
// (document_shares) can't tell a share the link made from one a person made
// (one row per document and chat, no source), so unlinking would remove a
// person's own share, and documents added later would need shares of their
// own. A link row is read at access time instead: a document moved in gains
// the chat at once, one moved out loses it at once.
//
// Who may do what:
// - linking (a new folder, or an existing one) needs a seat in the chat,
//   locked until commit, and edit on the folder through its drive: the
//   create-folder permission (lib/documents.ts). The role is the share rule's
//   (lib/document-shares.ts): at most edit, never full (400 ROLE_TOO_HIGH),
//   and never above the linker's own role on the drive;
// - unlinking needs the same: a seat in the chat and edit on the drive;
// - a chat has one home, a linked drive or a folder (409
//   SPACE_ALREADY_LINKED), and one folder at most (a unique index).
// Viewing the folder (the Docs tab) needs the folder grant itself, held
// through this chat (chatFolderHeldSql: the folder rule, with an active
// actor, a seat in this chat and a live folder of a live, unfrozen drive),
// read in the same statement as the folder: then its folders are named
// (the link gives them all that is in them), its documents and files are
// those the viewer can open (the access check), and nothing else is.
//
// Lock order (routes/drives.ts's header): the actor (lockActorInTx), then the
// chat's spaces row FOR NO KEY UPDATE in the recipient slot (it waits for a
// drive link to the same chat, which takes the row FOR SHARE, and makes one
// wait, so the one-home check below can't miss a link made at the same
// time; FOR NO KEY UPDATE leaves the row's key-share locks, such as a new
// message's, alone), then the drive FOR UPDATE, then the caller's seat FOR
// SHARE, then the folder and the link. Moves and folder deletes in the drive
// lock the drive FOR UPDATE too, so they see the link or wait for it.
//
// Access changes (rule C3): unlinking runs the access-loss path for the chat
// on the drive (accessLossInTx, finishAccessLoss), as unlinking a drive does;
// linking emits the gain after commit. Deleting the folder, freezing or
// deleting the drive removes the link (lib/documents.ts, lib/drives.ts,
// routes/drives.ts). A person who leaves the chat loses it through the
// chat's own access-loss path (routes/spaces.ts).
import { and, eq, sql } from 'drizzle-orm';
import { docFolderLinks, docFolders, drives, type DocRole } from '@deft/db/documents';
import { driveFiles as driveFilesTable } from '@deft/db/drive-files';
import { spaceMembers, spaces } from '@deft/db/schema';
import { db } from './db.js';
import {
  canHoldDocumentAccessSql, chatFolderHeldSql, DOC_ROLE_RANK, folderIdLinkVisibleSql, roleAtLeast, visibleDocumentIdSql, visibleDriveFileIdSql, visibleDriveIdSql,
} from './document-access.js';
import { accessLossInTx, finishAccessLoss } from './document-access-change.js';
import { emitDocumentAccessChanged } from './document-access-events.js';
import { DocumentRefusal, insertFolderInTx } from './documents.js';
import { driveFilesEnabled } from './drive-files-flag.js';
import { driveFilesWhere } from './drive-files.js';
import { driveAccess, lockActorInTx, type DriveActor } from './drive-locks.js';
import { andSpreadsheetsHiddenSql } from './sheets-enabled.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Reader = Pick<typeof db, 'select' | 'execute'>;

/** The role a chat's folder may give: never full. */
export type FolderLinkRole = 'edit' | 'comment' | 'view';

/** The chat's folder as the Docs tab shows it. `drive_name` is null unless the viewer can view the drive itself. */
export type LinkedFolder = {
  /** The link's own id: unlinking names it, so a stale page can't remove a replacement. */
  link_id: string;
  id: string; name: string; drive_id: string; drive_name: string | null; role: FolderLinkRole;
  /** True when the viewer may unlink it (edit on the drive). */
  can_unlink: boolean;
  /** True when the viewer may make a document in it: edit on the drive, or edit through a chat's folder (lib/documents.ts's create rule). */
  can_create: boolean;
};

const refusal = (status: 400 | 403 | 404 | 409, code: string, message: string) => new DocumentRefusal(status, code, message);
const NOT_IN_CHAT = () => refusal(403, 'SPACE_MEMBERSHIP_REQUIRED', 'You can only change the folder of a chat you are in');
const ALREADY_LINKED = () => refusal(409, 'SPACE_ALREADY_LINKED', 'This chat already has a linked drive or folder');
const ROLE_TOO_HIGH = () => refusal(400, 'ROLE_TOO_HIGH', 'A chat’s folder gives at most edit');
const NOT_LINKED = () => refusal(404, 'NOT_FOUND', 'This chat has no linked folder');
const REPLACED = () => refusal(409, 'LINK_CHANGED', 'This chat’s folder changed; reload to see the current one');

/** The chat's spaces row FOR NO KEY UPDATE, in the recipient slot (header); false when it isn't a chat of this workspace. */
async function lockChatInTx(tx: Tx, actor: DriveActor, spaceId: string): Promise<boolean> {
  const [chat] = await tx.select({ id: spaces.id }).from(spaces)
    .where(and(eq(spaces.id, spaceId), eq(spaces.org_id, actor.org_id))).for('no key update');
  return Boolean(chat);
}

/**
 * A seat check before anything else is read: someone outside the chat, or an
 * actor who can't hold access (a paused agent, an inactive member: the
 * grant's own active-actor rule), gets the same answer whatever the chat,
 * folder or link is. The locked check, requireSeatLockedInTx, still runs
 * under the locks.
 */
async function requireSeatFirstInTx(tx: Tx, actor: DriveActor, spaceId: string): Promise<void> {
  const [seat] = await tx.select({ id: spaceMembers.id }).from(spaceMembers)
    .innerJoin(spaces, eq(spaces.id, spaceMembers.space_id))
    .where(and(eq(spaceMembers.space_id, spaceId), eq(spaceMembers.user_id, actor.id), eq(spaces.org_id, actor.org_id),
      canHoldDocumentAccessSql(sql`${actor.id}`, actor.org_id))).limit(1);
  if (!seat) throw NOT_IN_CHAT();
}

/** The caller's seat in the chat, FOR SHARE until commit, so leaving can't commit between the check and the change. */
async function requireSeatLockedInTx(tx: Tx, actor: DriveActor, spaceId: string): Promise<void> {
  const [seat] = await tx.select({ id: spaceMembers.id }).from(spaceMembers)
    .innerJoin(spaces, eq(spaces.id, spaceMembers.space_id))
    .where(and(eq(spaceMembers.space_id, spaceId), eq(spaceMembers.user_id, actor.id), eq(spaces.org_id, actor.org_id)))
    .for('share', { of: spaceMembers });
  if (!seat) throw NOT_IN_CHAT();
}

/** True when the chat `spaceId` has a folder (the one-home rule; routes/drives.ts link-space asks it under its chat lock). */
export async function chatHasFolderInTx(reader: Pick<typeof db, 'select'>, orgId: string, spaceId: string): Promise<boolean> {
  const [link] = await reader.select({ id: docFolderLinks.id }).from(docFolderLinks)
    .where(and(eq(docFolderLinks.org_id, orgId), eq(docFolderLinks.principal_type, 'space'), eq(docFolderLinks.principal_id, spaceId))).limit(1);
  return Boolean(link);
}

/** True when the chat has a linked drive (drive_members, is_link). */
async function chatHasDriveInTx(reader: Pick<typeof db, 'execute'>, orgId: string, spaceId: string): Promise<boolean> {
  const result = await reader.execute(sql`SELECT 1 FROM drive_members chat_home
    WHERE chat_home.org_id = ${orgId} AND chat_home.principal_type = 'space' AND chat_home.principal_id = ${spaceId} AND chat_home.is_link
    LIMIT 1`);
  return result.rows.length > 0;
}

export type LinkFolderInput = {
  orgId: string; userId: string; spaceId: string; role: DocRole;
  /** A new folder in `driveId` (at its root, or in `parentFolderId`) named `name`, or the existing folder `folderId`. */
  target: { driveId: string; name: string; parentFolderId?: string | null } | { folderId: string };
};

/**
 * Links a folder to the chat, making it first when asked, in one transaction
 * (the header's rules and lock order). Answers the new home as the linker
 * sees it, read under the same locks before the commit, so it is the home
 * this call made. The gain is emitted after the commit.
 */
export async function linkChatFolder(input: LinkFolderInput): Promise<LinkedFolder> {
  const { orgId, userId, spaceId, target } = input;
  if (input.role === 'full') throw ROLE_TOO_HIGH();
  const role: FolderLinkRole = input.role;
  const actor: DriveActor = { id: userId, org_id: orgId };
  const link = await db.transaction(async (tx) => {
    await requireSeatFirstInTx(tx, actor, spaceId);
    // The existing folder's drive is read before the locks, to know which drive to lock, and checked again under them.
    let driveId: string;
    if ('folderId' in target) {
      const [folder] = await tx.select({ drive_id: docFolders.drive_id }).from(docFolders)
        .where(and(eq(docFolders.id, target.folderId), eq(docFolders.org_id, orgId), eq(docFolders.is_deleted, false))).limit(1);
      if (!folder) throw refusal(404, 'NOT_FOUND', 'Folder not found');
      driveId = folder.drive_id;
    } else {
      driveId = target.driveId;
    }
    await lockActorInTx(tx, actor);
    if (!(await lockChatInTx(tx, actor, spaceId))) throw NOT_IN_CHAT();
    const access = await driveAccess(tx, actor, driveId, true);
    const missing = 'folderId' in target ? refusal(404, 'NOT_FOUND', 'Folder not found') : refusal(404, 'NOT_FOUND', 'Drive not found');
    if (!access || access.role === null) throw missing;
    if (!roleAtLeast(access.role, 'edit')) throw refusal(403, 'FORBIDDEN_ROLE', 'You need edit access to this drive to link its folder');
    // The share rule: never above the linker's own role (edit or full here, so every link role passes today).
    if (DOC_ROLE_RANK[role] > DOC_ROLE_RANK[access.role]) throw refusal(403, 'FORBIDDEN_ROLE', 'You can’t give a chat more access than you have');
    await requireSeatLockedInTx(tx, actor, spaceId);
    if (await chatHasFolderInTx(tx, orgId, spaceId) || await chatHasDriveInTx(tx, orgId, spaceId)) throw ALREADY_LINKED();
    let folderId: string;
    if ('folderId' in target) {
      const [folder] = await tx.select({ id: docFolders.id }).from(docFolders).where(and(
        eq(docFolders.id, target.folderId), eq(docFolders.org_id, orgId), eq(docFolders.drive_id, driveId), eq(docFolders.is_deleted, false),
      )).for('update');
      if (!folder) throw refusal(409, 'CONFLICT', 'The folder changed while this ran; try again');
      folderId = folder.id;
    } else {
      folderId = (await insertFolderInTx(tx, { orgId, userId, driveId, parentFolderId: target.parentFolderId ?? null, name: target.name })).id;
    }
    await tx.insert(docFolderLinks).values({
      org_id: orgId, drive_id: driveId, folder_id: folderId, principal_type: 'space', principal_id: spaceId, role, linked_by: userId,
    });
    // The home this call made, as the linker sees it, under the locks taken above (never a later read).
    const home = await linkedFolderFor(tx, userId, orgId, spaceId);
    if (!home || home.id !== folderId) throw refusal(409, 'CONFLICT', 'The folder changed while this ran; try again');
    return home;
  }).catch((error: unknown) => {
    // Two links racing for one chat: the unique index lets one in.
    if (pgCode(error) === '23505') throw ALREADY_LINKED();
    throw error;
  });
  emitDocumentAccessChanged({ orgId, driveId: link.drive_id, spaceId });
  return link;
}

/**
 * Removes the chat's folder link `linkId` (a seat in the chat and edit on the
 * drive), with the access-loss path. The link is compared under the chat's
 * lock: when the chat's folder is now another link (or none), nothing is
 * removed (409 LINK_CHANGED, or 404 when there is none at all).
 */
export async function unlinkChatFolder(input: { orgId: string; userId: string; spaceId: string; linkId: string }): Promise<void> {
  const { orgId, userId, spaceId, linkId } = input;
  const actor: DriveActor = { id: userId, org_id: orgId };
  const outcome = await db.transaction(async (tx) => {
    await requireSeatFirstInTx(tx, actor, spaceId);
    // The drive is read before the locks, to know which drive to lock, and the link compared again under them.
    const [named] = await tx.select({ drive_id: docFolderLinks.drive_id }).from(docFolderLinks)
      .where(and(eq(docFolderLinks.id, linkId), eq(docFolderLinks.org_id, orgId), eq(docFolderLinks.principal_type, 'space'),
        eq(docFolderLinks.principal_id, spaceId))).limit(1);
    if (!named) throw (await chatHasFolderInTx(tx, orgId, spaceId)) ? REPLACED() : NOT_LINKED();
    await lockActorInTx(tx, actor);
    if (!(await lockChatInTx(tx, actor, spaceId))) throw NOT_LINKED();
    const access = await driveAccess(tx, actor, named.drive_id, true);
    if (!access || access.role === null) throw refusal(403, 'FORBIDDEN_ROLE', 'You need edit access to this drive to unlink its folder');
    if (!roleAtLeast(access.role, 'edit')) throw refusal(403, 'FORBIDDEN_ROLE', 'You need edit access to this drive to unlink its folder');
    await requireSeatLockedInTx(tx, actor, spaceId);
    const removed = await tx.delete(docFolderLinks).where(and(
      eq(docFolderLinks.id, linkId), eq(docFolderLinks.org_id, orgId), eq(docFolderLinks.drive_id, named.drive_id),
      eq(docFolderLinks.principal_type, 'space'), eq(docFolderLinks.principal_id, spaceId),
    )).returning({ id: docFolderLinks.id });
    if (removed.length === 0) throw (await chatHasFolderInTx(tx, orgId, spaceId)) ? REPLACED() : NOT_LINKED();
    return { loss: await accessLossInTx(tx, { orgId, driveId: named.drive_id, spaceId }) };
  });
  await finishAccessLoss(outcome.loss.change, outcome.loss.result);
}

/**
 * The chat's folder for `userId`, read through `reader` in one statement:
 * null when there is none, when it gives nothing (a frozen or deleted drive,
 * a deleted folder), or when they don't hold its grant through this chat
 * (chatFolderHeldSql: an active actor with a seat in this chat). The drive's
 * name only where they can view the drive.
 */
export async function linkedFolderFor(reader: Reader, userId: string, orgId: string, spaceId: string): Promise<LinkedFolder | null> {
  const [row] = await linkedFolderQuery(reader, userId, orgId, spaceId);
  if (!row) return null;
  return {
    link_id: row.link_id, id: row.id, name: row.name, drive_id: row.drive_id, drive_name: row.drive_visible ? row.drive_name : null,
    role: row.role as FolderLinkRole, can_unlink: row.drive_edit === true, can_create: row.drive_edit === true || row.folder_edit === true,
  };
}

/** The statement linkedFolderFor runs. Exported for its planning test. */
export function linkedFolderQuery(reader: Reader, userId: string, orgId: string, spaceId: string) {
  const folderId = sql`${docFolderLinks.folder_id}`;
  const driveId = sql`${docFolderLinks.drive_id}`;
  return reader.select({
    link_id: docFolderLinks.id, id: docFolders.id, name: docFolders.name, drive_id: drives.id, drive_name: drives.name, role: docFolderLinks.role,
    drive_visible: sql<boolean>`${visibleDriveIdSql(userId, orgId, driveId)}`,
    drive_edit: sql<boolean>`${visibleDriveIdSql(userId, orgId, driveId, 'edit')}`,
    folder_edit: sql<boolean>`${folderIdLinkVisibleSql(userId, orgId, folderId, 'edit')}`,
  }).from(docFolderLinks)
    .innerJoin(docFolders, and(eq(docFolders.id, docFolderLinks.folder_id), eq(docFolders.org_id, docFolderLinks.org_id)))
    .innerJoin(drives, and(eq(drives.id, docFolderLinks.drive_id), eq(drives.org_id, docFolderLinks.org_id)))
    .where(and(
      eq(docFolderLinks.org_id, orgId), eq(docFolderLinks.principal_type, 'space'), eq(docFolderLinks.principal_id, spaceId),
      eq(docFolders.is_deleted, false), eq(drives.is_deleted, false), sql`${drives.frozen_at} IS NULL`,
      chatFolderHeldSql(userId, orgId, sql`${spaceId}`, folderId),
    )).limit(1);
}

/**
 * The statements chatFolderTree runs under the linked folder `folder` (its
 * id and drive), each walking down from it in SQL: its folders, the documents
 * under it `userId` can open, and the condition over drive_files for its
 * files (driveFilesWhere). Exported for their planning test.
 */
export function chatFolderTreeQueries(userId: string, orgId: string, folder: { id: string; drive_id: string }) {
  const subtree = sql`WITH RECURSIVE tree_folder AS (
      SELECT tree_root.id FROM doc_folders tree_root
        WHERE tree_root.id = ${folder.id} AND tree_root.org_id = ${orgId} AND tree_root.drive_id = ${folder.drive_id} AND tree_root.is_deleted = false
      UNION
      SELECT tree_child.id FROM doc_folders tree_child JOIN tree_folder ON tree_child.parent_folder_id = tree_folder.id
        WHERE tree_child.org_id = ${orgId} AND tree_child.drive_id = ${folder.drive_id} AND tree_child.is_deleted = false
    )`;
  return {
    folders: sql`${subtree}
    SELECT f.id, f.parent_folder_id, f.name, f.position FROM doc_folders f JOIN tree_folder ON tree_folder.id = f.id
    WHERE f.id <> ${folder.id}
    ORDER BY f.position, f.name, f.id`,
    documents: sql`${subtree}, tree_doc AS (
      SELECT tree_top.id FROM documents tree_top JOIN tree_folder ON tree_top.folder_id = tree_folder.id
        WHERE tree_top.org_id = ${orgId} AND tree_top.drive_id = ${folder.drive_id} AND tree_top.is_deleted = false
      UNION
      SELECT tree_page.id FROM documents tree_page JOIN tree_doc ON tree_page.parent_document_id = tree_doc.id
        WHERE tree_page.org_id = ${orgId} AND tree_page.drive_id = ${folder.drive_id} AND tree_page.is_deleted = false
    )
    SELECT d.id, d.kind, d.title, d.icon, d.folder_id, d.parent_document_id, d.position, d.updated_at, d.last_edited_at, d.last_edited_by
    FROM documents d JOIN tree_doc ON tree_doc.id = d.id
    WHERE d.org_id = ${orgId}${andSpreadsheetsHiddenSql(sql.raw('d.kind'))} AND ${visibleDocumentIdSql(userId, orgId, sql.raw('d.id'))}
    ORDER BY d.position, d.title, d.id`,
    files: sql`${driveFilesTable.folder_id} IN (${subtree} SELECT id FROM tree_folder)
      AND ${visibleDriveFileIdSql(userId, orgId, sql`${driveFilesTable.id}`)}`,
  };
}

/**
 * The chat's folder as a tree for `userId`: its folders at every depth (the
 * folder's own children at the top, `parent_folder_id` null), the documents
 * and the drive files under it the viewer can open (none while files in
 * drives are switched off), in the shapes GET
 * /api/drives/:id/tree answers (and `files`). Null when the chat has no
 * folder that gives them anything (linkedFolderFor). Every id stays in SQL:
 * one statement per set, each walking down from the linked folder
 * (chatFolderTreeQueries).
 */
export async function chatFolderTree(reader: Reader, userId: string, orgId: string, spaceId: string) {
  const linked = await linkedFolderFor(reader, userId, orgId, spaceId);
  if (!linked) return null;
  const statements = chatFolderTreeQueries(userId, orgId, linked);
  const folders = (await reader.execute(statements.folders)).rows as Array<{ id: string; parent_folder_id: string | null; name: string; position: number }>;
  const docs = (await reader.execute(statements.documents)).rows as Array<{
      id: string; kind: string; title: string; icon: string | null; folder_id: string | null; parent_document_id: string | null;
      position: number; updated_at: Date | string; last_edited_at: Date | string | null; last_edited_by: string | null;
    }>;
  // Files in drives switched off: none are listed, and none are read (lib/drive-files-flag.ts).
  const treeFiles = driveFilesEnabled() ? await driveFilesWhere(reader, orgId, linked.drive_id, statements.files) : [];
  const visibleIds = new Set(docs.map((doc) => doc.id));
  const iso = (value: Date | string | null) => (value === null ? null : new Date(value).toISOString());
  return {
    folder: linked,
    // The linked folder is the tree's top: what sits directly in it is at the top level.
    folders: folders.map((folder) => ({ ...folder, parent_folder_id: folder.parent_folder_id === linked.id ? null : folder.parent_folder_id })),
    documents: docs.map((doc) => ({
      ...doc,
      updated_at: iso(doc.updated_at), last_edited_at: iso(doc.last_edited_at),
      folder_id: doc.folder_id === linked.id ? null : doc.folder_id,
      // A parent page the viewer can't open is left out, so the page shows at the top level (rule C4).
      parent_document_id: doc.parent_document_id && visibleIds.has(doc.parent_document_id) ? doc.parent_document_id : null,
    })),
    // In GET /api/drives/:id/files's shape; one directly in the linked folder is at the top level.
    files: treeFiles.map((file) => ({ ...file, folder_id: file.folder_id === linked.id ? null : file.folder_id })),
  };
}

/** A PostgreSQL error code, through drizzle's wrapper. */
function pgCode(error: unknown): string | undefined {
  const own = (error as { code?: unknown } | null)?.code;
  if (typeof own === 'string') return own;
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof cause === 'string' ? cause : undefined;
}

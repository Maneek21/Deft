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
// Viewing the folder (the Docs tab) needs a seat in the chat; its folders
// are named to every member, since the link gives them all that is in them,
// and its documents are those the viewer can open (the access check).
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
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { docFolderLinks, docFolders, documents, drives, type DocFolderLinkRow, type DocRole } from '@deft/db/documents';
import { spaceMembers, spaces } from '@deft/db/schema';
import { db } from './db.js';
import { DOC_ROLE_RANK, driveRoleFor, roleAtLeast, visibleDocumentCondition, visibleDriveIdSql } from './document-access.js';
import { accessLossInTx, finishAccessLoss } from './document-access-change.js';
import { emitDocumentAccessChanged } from './document-access-events.js';
import { DocumentRefusal, insertFolderInTx } from './documents.js';
import { driveAccess, lockActorInTx, type DriveActor } from './drive-locks.js';
import { visibleDocumentKindCondition } from './sheets-flag.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Reader = Pick<typeof db, 'select' | 'execute'>;

/** The role a chat's folder may give: never full. */
export type FolderLinkRole = 'edit' | 'comment' | 'view';

/** The chat's folder as the Docs tab shows it. `drive_name` is null unless the viewer can view the drive itself. */
export type LinkedFolder = {
  id: string; name: string; drive_id: string; drive_name: string | null; role: FolderLinkRole;
  /** True when the viewer may unlink it (edit on the drive; they have a seat, or they couldn't read the tab). */
  can_unlink: boolean;
};

const refusal = (status: 400 | 403 | 404 | 409, code: string, message: string) => new DocumentRefusal(status, code, message);
const NOT_IN_CHAT = () => refusal(403, 'SPACE_MEMBERSHIP_REQUIRED', 'You can only link a folder to a chat you are in');
const ALREADY_LINKED = () => refusal(409, 'SPACE_ALREADY_LINKED', 'This chat already has a linked drive or folder');
const ROLE_TOO_HIGH = () => refusal(400, 'ROLE_TOO_HIGH', 'A chat’s folder gives at most edit');
const NOT_LINKED = () => refusal(404, 'NOT_FOUND', 'This chat has no linked folder');

/** The chat's spaces row FOR NO KEY UPDATE, in the recipient slot (header); false when it isn't a chat of this workspace. */
async function lockChatInTx(tx: Tx, actor: DriveActor, spaceId: string): Promise<boolean> {
  const [chat] = await tx.select({ id: spaces.id }).from(spaces)
    .where(and(eq(spaces.id, spaceId), eq(spaces.org_id, actor.org_id))).for('no key update');
  return Boolean(chat);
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
 * (the header's rules and lock order). Answers the link row. The gain is
 * emitted after the commit.
 */
export async function linkChatFolder(input: LinkFolderInput): Promise<DocFolderLinkRow> {
  const { orgId, userId, spaceId, target } = input;
  if (input.role === 'full') throw ROLE_TOO_HIGH();
  const role: FolderLinkRole = input.role;
  const actor: DriveActor = { id: userId, org_id: orgId };
  const link = await db.transaction(async (tx) => {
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
    const [row] = await tx.insert(docFolderLinks).values({
      org_id: orgId, drive_id: driveId, folder_id: folderId, principal_type: 'space', principal_id: spaceId, role, linked_by: userId,
    }).returning();
    return row!;
  }).catch((error: unknown) => {
    // Two links racing for one chat: the unique index lets one in.
    if (pgCode(error) === '23505') throw ALREADY_LINKED();
    throw error;
  });
  emitDocumentAccessChanged({ orgId, driveId: link.drive_id, spaceId });
  return link;
}

/** Removes the chat's folder (a seat in the chat and edit on the drive), with the access-loss path. */
export async function unlinkChatFolder(input: { orgId: string; userId: string; spaceId: string }): Promise<void> {
  const { orgId, userId, spaceId } = input;
  const actor: DriveActor = { id: userId, org_id: orgId };
  const outcome = await db.transaction(async (tx) => {
    const [current] = await tx.select({ drive_id: docFolderLinks.drive_id }).from(docFolderLinks)
      .where(and(eq(docFolderLinks.org_id, orgId), eq(docFolderLinks.principal_type, 'space'), eq(docFolderLinks.principal_id, spaceId))).limit(1);
    if (!current) throw NOT_LINKED();
    await lockActorInTx(tx, actor);
    if (!(await lockChatInTx(tx, actor, spaceId))) throw NOT_LINKED();
    const access = await driveAccess(tx, actor, current.drive_id, true);
    if (!access || access.role === null) throw NOT_LINKED();
    if (!roleAtLeast(access.role, 'edit')) throw refusal(403, 'FORBIDDEN_ROLE', 'You need edit access to this drive to unlink its folder');
    await requireSeatLockedInTx(tx, actor, spaceId);
    const removed = await tx.delete(docFolderLinks).where(and(
      eq(docFolderLinks.org_id, orgId), eq(docFolderLinks.drive_id, current.drive_id),
      eq(docFolderLinks.principal_type, 'space'), eq(docFolderLinks.principal_id, spaceId),
    )).returning({ id: docFolderLinks.id });
    if (removed.length === 0) throw refusal(409, 'CONFLICT', 'The link changed while this ran; try again');
    return { loss: await accessLossInTx(tx, { orgId, driveId: current.drive_id, spaceId }) };
  });
  await finishAccessLoss(outcome.loss.change, outcome.loss.result);
}

/**
 * The chat's folder for `userId` (who has a seat), read through `reader`:
 * null when there is none, or when it gives nothing (a frozen or deleted
 * drive, a deleted folder). The drive's name only where they can view the
 * drive.
 */
export async function linkedFolderFor(reader: Reader, userId: string, orgId: string, spaceId: string): Promise<LinkedFolder | null> {
  const [row] = await reader.select({
    id: docFolders.id, name: docFolders.name, drive_id: drives.id, drive_name: drives.name, role: docFolderLinks.role,
    drive_visible: sql<boolean>`${visibleDriveIdSql(userId, orgId, sql`${drives.id}`)}`,
  }).from(docFolderLinks)
    .innerJoin(docFolders, and(eq(docFolders.id, docFolderLinks.folder_id), eq(docFolders.org_id, docFolderLinks.org_id)))
    .innerJoin(drives, and(eq(drives.id, docFolderLinks.drive_id), eq(drives.org_id, docFolderLinks.org_id)))
    .where(and(
      eq(docFolderLinks.org_id, orgId), eq(docFolderLinks.principal_type, 'space'), eq(docFolderLinks.principal_id, spaceId),
      eq(docFolders.is_deleted, false), eq(drives.is_deleted, false), sql`${drives.frozen_at} IS NULL`,
    )).limit(1);
  if (!row) return null;
  const driveRole = await driveRoleFor(userId, orgId, row.drive_id, reader);
  return {
    id: row.id, name: row.name, drive_id: row.drive_id, drive_name: row.drive_visible ? row.drive_name : null,
    role: row.role as FolderLinkRole, can_unlink: roleAtLeast(driveRole, 'edit'),
  };
}

/**
 * The chat's folder as a tree for `userId` (who has a seat): its folders at
 * every depth (the folder's own children at the top, `parent_folder_id`
 * null) and the documents under it the viewer can open, in the shapes GET
 * /api/drives/:id/tree answers. Null when the chat has no folder that gives
 * anything (linkedFolderFor).
 */
export async function chatFolderTree(reader: Reader, userId: string, orgId: string, spaceId: string) {
  const linked = await linkedFolderFor(reader, userId, orgId, spaceId);
  if (!linked) return null;
  const folderRows = (await reader.execute(sql`WITH RECURSIVE tree_folder AS (
      SELECT tree_root.id FROM doc_folders tree_root
        WHERE tree_root.id = ${linked.id} AND tree_root.org_id = ${orgId} AND tree_root.is_deleted = false
      UNION
      SELECT tree_child.id FROM doc_folders tree_child JOIN tree_folder ON tree_child.parent_folder_id = tree_folder.id
        WHERE tree_child.org_id = ${orgId} AND tree_child.drive_id = ${linked.drive_id} AND tree_child.is_deleted = false
    )
    SELECT id FROM tree_folder`)).rows as Array<{ id: string }>;
  const folderIds = folderRows.map((row) => row.id);
  const below = folderIds.filter((id) => id !== linked.id);
  const folders = below.length === 0 ? [] : await reader.select({
    id: docFolders.id, parent_folder_id: docFolders.parent_folder_id, name: docFolders.name, position: docFolders.position,
  }).from(docFolders).where(and(eq(docFolders.org_id, orgId), inArray(docFolders.id, below)))
    .orderBy(asc(docFolders.position), asc(docFolders.name), asc(docFolders.id));
  const docRows = (await reader.execute(sql`WITH RECURSIVE tree_doc AS (
      SELECT tree_top.id FROM documents tree_top
        WHERE tree_top.org_id = ${orgId} AND tree_top.drive_id = ${linked.drive_id}
          AND tree_top.folder_id = ANY(${sql.param(folderIds)}::text[]) AND tree_top.is_deleted = false
      UNION
      SELECT tree_page.id FROM documents tree_page JOIN tree_doc ON tree_page.parent_document_id = tree_doc.id
        WHERE tree_page.org_id = ${orgId} AND tree_page.is_deleted = false
    )
    SELECT id FROM tree_doc`)).rows as Array<{ id: string }>;
  const docIds = docRows.map((row) => row.id);
  const docs = docIds.length === 0 ? [] : await reader.select({
    id: documents.id, kind: documents.kind, title: documents.title, icon: documents.icon, folder_id: documents.folder_id,
    parent_document_id: documents.parent_document_id, position: documents.position, updated_at: documents.updated_at,
    last_edited_at: documents.last_edited_at, last_edited_by: documents.last_edited_by,
  }).from(documents)
    .where(and(inArray(documents.id, docIds), eq(documents.org_id, orgId), visibleDocumentCondition(userId, orgId), visibleDocumentKindCondition()))
    .orderBy(asc(documents.position), asc(documents.title), asc(documents.id));
  const visibleIds = new Set(docs.map((doc) => doc.id));
  return {
    folder: linked,
    // The linked folder is the tree's top: what sits directly in it is at the top level.
    folders: folders.map((folder) => ({ ...folder, parent_folder_id: folder.parent_folder_id === linked.id ? null : folder.parent_folder_id })),
    documents: docs.map((doc) => ({
      ...doc,
      folder_id: doc.folder_id === linked.id ? null : doc.folder_id,
      // A parent page the viewer can't open is left out, so the page shows at the top level (rule C4).
      parent_document_id: doc.parent_document_id && visibleIds.has(doc.parent_document_id) ? doc.parent_document_id : null,
    })),
  };
}

/** A PostgreSQL error code, through drizzle's wrapper. */
function pgCode(error: unknown): string | undefined {
  const own = (error as { code?: unknown } | null)?.code;
  if (typeof own === 'string') return own;
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof cause === 'string' ? cause : undefined;
}

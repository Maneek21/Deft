// Folders and documents (spec 5.1; plan Task F5): creating documents and
// sub-pages, changing them, moving them between drives, the trash, folders,
// the breadcrumb, and the tree, recent and favourite lists.
//
// Roles (the access check, lib/document-access.ts):
// - creating a document needs edit on its drive: the drive named, the
//   parent's drive for a sub-page, or else the caller's My drive
//   (ensurePersonalDrive). A folder or parent page must be in that drive.
//   In a folder, edit on that folder through a chat's folder
//   (folderLinkRoleFor) is enough too;
// - changing a document's title, icon or template flag, and deleting it,
//   need edit on the document;
// - a move needs edit on the document and on both drives;
// - restoring, and listing the trash, need edit on the drive: the access
//   check doesn't see deleted documents;
// - creating, changing and deleting a folder need edit on its drive.
// A frozen drive gives nobody edit (its own grants give nothing), so nothing
// is created in it, moved into or out of it, or restored there. What the
// caller can't see is a 404; a role too low is 403 FORBIDDEN_ROLE.
//
// Sub-pages: a sub-page lives in its parent's drive and starts with a copy of
// every one of the parent's shares, as it is (F9's sub-page share rule). The
// sub-page tree moves, is deleted and is restored with its document, each in
// one statement. A live document never sits under a deleted page or in a
// deleted folder, because the access check would still reach it: deleting a
// folder moves its contents up, or takes them along to the trash
// (trashFolder), and a document restored while its parent page or its folder
// is deleted goes to the drive root. A delete stamps the
// tree it trashes with one deleted_at, and a restore brings back the pages
// under the document that carry its stamp, so a sub-page deleted on its own
// earlier stays in the trash. The stamp is made in SQL, to the microsecond,
// and is always later than every stamp already in the tree (deleteStampSql),
// so two deletes never share one; restore and the trash compare stamps in
// SQL only.
//
// Content (rule C2): this file writes content only when it creates a
// document (initialContent), and leaves ydoc_state for the first live load.
// Every later content write goes through writeDocument
// (lib/document-writer.ts) or live editing (collab/server.ts). Those lock
// only the document row, never a drive: one may wait for a move or a delete
// here, or make one wait, but never in a cycle.
//
// Lock order (lib/drive-locks.ts, and routes/drives.ts's header): the
// actor's room-access lock, then their users and org_members rows FOR
// SHARE (lockActorInTx), then the drive FOR UPDATE (both drives of a move, in id
// order), then the folders and documents changed. A document's drive is read
// before the locks, to know which drive to lock, and checked again under
// them. My drive is ensured between the actor and the drive
// (ensurePersonalDrive with lockForUpdate: the actor's rows FOR SHARE, then
// the drive FOR UPDATE before its owner row is written, so this transaction
// never raises a share lock while a concurrent ensure waits on that row).
//
// Access loss (rule C3): a move to another drive and a delete call
// applyAccessLossInTx in their transaction and finishAccessLoss after the
// commit. So do a move inside a drive that has a chat's folder, a folder
// moved in such a drive and a folder deleted there, since a chat's folder
// reaches only what is under it (hasFolderLinksInTx); deleting a folder also
// removes its own link. A move also tells listeners the target drive's people gained
// access, and a restore that access came back (emitDocumentAccessChanged).
//
// Events (rule C4): after a commit, `document:updated`, ids only, goes to each
// person who can view the document now (emitDocumentUpdated,
// lib/document-access-events.ts). Someone who lost access through a move or
// a delete hears only through the access-loss path (finishAccessLoss's
// access change), never the document event; after a delete nobody can view
// the documents, so none is sent, as after a drive delete. Lifecycle events
// (lib/document-events.ts) follow every create, move, delete and restore.
// After a commit each step runs on its own, so one that fails never skips the
// next.
//
// What a viewer is shown (rule C4): every document a route returns comes from
// one projection (viewerDocumentColumns), in which `folder_id` is null
// unless the viewer can view the drive (folders carry no access of their
// own) and `parent_document_id` is null unless they can view the parent page.
// The breadcrumb shows each run of ancestors they can't see as one "Shared
// with you". A delete answers with only the ids the caller could view.
import { and, asc, desc, eq, gte, inArray, isNull, ne, notExists, sql, type SQL } from 'drizzle-orm';
import { alias, type AnyPgColumn, type PgInsertValue, type PgTransactionConfig } from 'drizzle-orm/pg-core';
import { imageFileIds, replaceImagesExcept } from './document-images.js';
import {
  docFavorites, docFolderLinks, docFolders, documentAttachments, documentShares, documents, documentSpreadsheets, drives,
  type DocFolderRow, type DocRole, type DocumentKind, type DocumentRow,
} from '@deft/db/documents';
import { driveFiles } from '@deft/db/drive-files';
import { auditLog } from '@deft/db/schema';
import {
  BUILT_IN_TEMPLATES, EMPTY_DOCUMENT, ensureBlockIds, getDocumentSchema, jsonToText, jsonToYDoc, templateJson, withFreshBlockIds,
  normalizeJson, type BuiltInTemplateKey,
} from '@deft/doc-schema';
import {
  createEmptySheetSnapshot, SHEET_LIMITS, SheetValidationError, SPREADSHEET_SHELL_CONTENT,
  type SheetComputedV1, type SheetSnapshotV1,
} from '@deft/sheet-schema';
import { encodedStateBytes, withinSizeCap } from '../collab/limits.js';
import { newSheetContent, SheetJobRefusal, type NewSheet, type SheetSize } from './sheet-jobs.js';
import { finishStoredValuesSoon } from './sheet-values.js';
import { getOrgTimezone } from './task-dates.js';
import { sheetsEnabled, visibleDocumentKindCondition } from './sheets-flag.js';
import { db } from './db.js';
import { documentRoleFor, folderLinkRoleFor, roleAtLeast, visibleDocumentCondition, visibleDocumentIdSql, visibleDriveIdSql, type Executor } from './document-access.js';
import { accessLossInTx, finishAccessLoss, type PendingAccessLoss } from './document-access-change.js';
import { emitDocumentAccessChanged, emitDocumentUpdated } from './document-access-events.js';
import { emitDocumentEvent } from './document-events.js';
import { workingDocumentLinkIds } from './document-outside-rule.js';
import { driveFilesEnabled } from './drive-files-flag.js';
import { driveAccess, lockActorInTx, type DriveAccess, type DriveActor } from './drive-locks.js';
import { ensurePersonalDrive, PrincipalCannotHoldAccessError } from './drives.js';
import { nullCharacterRefusal } from './null-character.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Reader = Pick<typeof db, 'select'>;
type JSONContent = Parameters<typeof jsonToText>[0];

/** How long a deleted document stays in its drive's trash. */
export const TRASH_DAYS = 30;

/** A refusal for the caller: the routes answer `{ error: message, code }` with `status`. */
export class DocumentRefusal extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 413, readonly code: string, message: string) { super(message); }
}

const notFound = (what: 'Document' | 'Drive' | 'Folder' = 'Document') => new DocumentRefusal(404, 'NOT_FOUND', `${what} not found`);
const forbidden = (message: string) => new DocumentRefusal(403, 'FORBIDDEN_ROLE', message);
const invalid = (message: string) => new DocumentRefusal(400, 'VALIDATION_ERROR', message);
/** Refuses a title that can't be stored (lib/null-character.ts). */
function requireStorableTitle(title: string | null | undefined): void {
  const refused = nullCharacterRefusal(title);
  if (refused) throw invalid(refused.error);
}
const wrongKind = (message: string) => new DocumentRefusal(400, 'WRONG_DOCUMENT_KIND', message);
const sheetsDisabled = () => new DocumentRefusal(404, 'FEATURE_DISABLED', 'Spreadsheets are not enabled');
const folderNotInDrive = () => new DocumentRefusal(400, 'FOLDER_NOT_IN_DRIVE', 'That folder isn’t in this drive');
const parentNotInDrive = () => new DocumentRefusal(400, 'PARENT_NOT_IN_DRIVE', 'A sub-page lives in its parent page’s drive');
const moveCycle = () => new DocumentRefusal(409, 'MOVE_CYCLE', 'A page or folder can’t move under itself');
const changedMeanwhile = () => new DocumentRefusal(409, 'CONFLICT', 'The document moved while this ran; try again');

const actorOf = (orgId: string, userId: string): DriveActor => ({ id: userId, org_id: orgId });

const trashCutoff = () => new Date(Date.now() - TRASH_DAYS * 24 * 60 * 60 * 1000);

/**
 * Locks the drive FOR UPDATE (after lockActorInTx) and requires edit on it:
 * `missing` when the caller can't view it (by default 404 "Drive not
 * found"), 403 when they can only view or comment.
 */
async function lockDriveForEditInTx(tx: Tx, actor: DriveActor, driveId: string, missing = notFound('Drive')): Promise<DriveAccess> {
  const access = await driveAccess(tx, actor, driveId, true);
  if (!access || access.role === null) throw missing;
  if (!roleAtLeast(access.role, 'edit')) throw forbidden('You need edit access to this drive');
  return access;
}

/**
 * lockDriveForEditInTx for a new document, which also passes with edit on
 * `folderId` through a chat's folder (folderLinkRoleFor): a chat's members
 * make documents in the chat's folder, and in the folders under it, without a
 * role on the rest of the drive. The drive is locked either way; it can't be
 * frozen, since a frozen drive's chat folders give nothing.
 */
async function lockDriveForCreateInTx(tx: Tx, actor: DriveActor, driveId: string, folderId: string | null, missing: DocumentRefusal): Promise<void> {
  await requireCreateInDrive(tx, actor, driveId, folderId, missing, true);
}

/** The rule of lockDriveForCreateInTx, without the lock unless `lock` asks for it. */
async function requireCreateInDrive(
  tx: Reader & Pick<typeof db, 'execute'>, actor: DriveActor, driveId: string, folderId: string | null, missing: DocumentRefusal, lock = false,
): Promise<void> {
  const access = await driveAccess(tx, actor, driveId, lock);
  if (!access) throw missing;
  if (roleAtLeast(access.role, 'edit')) return;
  const viaFolder = folderId ? await folderLinkRoleFor(actor.id, actor.org_id, folderId, tx) : null;
  if (viaFolder && (await liveFolderInDrive(tx, actor.org_id, driveId, folderId!))) {
    if (roleAtLeast(viaFolder, 'edit')) return;
    throw forbidden('You need edit access to this folder');
  }
  if (access.role === null) throw missing;
  throw forbidden('You need edit access to this drive');
}

/**
 * Whether `userId` may create a document in this very place, by the rule of
 * createDocumentInTx: null, or "not found", which is all it says of the place.
 * With no drive and no parent page there is no place, so nobody may.
 */
export async function createPlaceRefusal(
  reader: Reader & Pick<typeof db, 'execute'>, place: { orgId: string; userId: string; driveId?: string | null; folderId?: string | null; parentDocumentId?: string | null },
): Promise<string | null> {
  const { orgId, userId, parentDocumentId: parentId } = place;
  const missing = parentId ? notFound() : notFound('Drive');
  if (parentId && !(await documentRoleFor(userId, orgId, parentId, reader))) return missing.message;
  const driveId = parentId ? await liveDriveOf(reader, orgId, parentId) : place.driveId;
  if (!driveId) return missing.message;
  try {
    await requireCreateInDrive(reader, actorOf(orgId, userId), driveId, place.folderId ?? null, missing);
    return null;
  } catch (error) {
    if (error instanceof DocumentRefusal) return missing.message;
    throw error;
  }
}

/** Refuses a person who may not create a document in this drive or folder, before heavy work for one. createDocumentInTx checks it again, under its locks. */
export async function requireCreatePlace(place: { orgId: string; userId: string; driveId: string; folderId?: string | null }): Promise<void> {
  await requireCreateInDrive(db, actorOf(place.orgId, place.userId), place.driveId, place.folderId ?? null, notFound('Drive'));
}

/** The drive of a live document of `orgId`, or null: read before the locks, checked again under them. */
async function liveDriveOf(reader: Reader, orgId: string, documentId: string): Promise<string | null> {
  const [row] = await reader.select({ drive_id: documents.drive_id }).from(documents)
    .where(and(eq(documents.id, documentId), eq(documents.org_id, orgId), eq(documents.is_deleted, false))).limit(1);
  return row?.drive_id ?? null;
}

async function liveFolderInDrive(reader: Reader, orgId: string, driveId: string, folderId: string): Promise<boolean> {
  const [row] = await reader.select({ id: docFolders.id }).from(docFolders).where(and(
    eq(docFolders.id, folderId), eq(docFolders.org_id, orgId), eq(docFolders.drive_id, driveId), eq(docFolders.is_deleted, false),
  )).limit(1);
  return Boolean(row);
}

/** The document row, locked FOR UPDATE: live (or, with `deleted`, in the trash) and still in `driveId`. */
async function lockedDocument(tx: Tx, orgId: string, documentId: string, driveId: string, deleted = false): Promise<DocumentRow> {
  const [document] = await tx.select().from(documents)
    .where(and(eq(documents.id, documentId), eq(documents.org_id, orgId), eq(documents.is_deleted, deleted)))
    .for('update');
  if (!document) throw notFound();
  if (document.drive_id !== driveId) throw changedMeanwhile();
  return document;
}

/** The caller's role on the document, at least `min`: 404 when they can't see it, 403 below `min`. */
async function requireDocumentRole(tx: Tx, actor: DriveActor, documentId: string, min: DocRole): Promise<DocRole> {
  const role = await documentRoleFor(actor.id, actor.org_id, documentId, tx);
  if (!role) throw notFound();
  if (!roleAtLeast(role, min)) throw forbidden(`You need ${min} access to this document`);
  return role;
}

/**
 * A live document locked for a change that needs edit on it, in the lock
 * order: the actor, its drive (the role that counts is the document's own),
 * then the document. Also the first locks of an upload into a document
 * (routes/upload.ts).
 */
export async function lockDocumentForEditInTx(tx: Tx, actor: DriveActor, documentId: string): Promise<DocumentRow> {
  const driveId = await liveDriveOf(tx, actor.org_id, documentId);
  if (!driveId) throw notFound();
  await lockActorInTx(tx, actor);
  await driveAccess(tx, actor, driveId, true);
  const document = await lockedDocument(tx, actor.org_id, documentId, driveId);
  await requireDocumentRole(tx, actor, document.id, 'edit');
  return document;
}

/**
 * The document and its sub-pages at every depth (with `liveOnly`, only live
 * ones), sorted by id. Stable while the caller holds the drive's row lock:
 * every create, move, delete and restore locks it FOR UPDATE.
 */
export async function subtreeIds(tx: Tx, orgId: string, rootId: string, liveOnly: boolean): Promise<string[]> {
  const live = liveOnly ? sql`AND subtree_child.is_deleted = false` : sql``;
  const result = await tx.execute(sql`WITH RECURSIVE subtree AS (
      SELECT ${rootId}::text AS id
      UNION
      SELECT subtree_child.id FROM documents subtree_child
        JOIN subtree ON subtree_child.parent_document_id = subtree.id
        WHERE subtree_child.org_id = ${orgId} ${live}
    )
    SELECT id FROM subtree ORDER BY id`);
  return (result.rows as Array<{ id: string }>).map((row) => row.id);
}

/** After the last live sibling: the same folder, or the same parent page, or the drive root. */
async function nextDocumentPosition(
  reader: Reader, orgId: string, driveId: string, folderId: string | null, parentId: string | null, excluding?: string,
): Promise<number> {
  const [row] = await reader.select({ last: sql<number | null>`MAX(${documents.position})` }).from(documents).where(and(
    eq(documents.org_id, orgId), eq(documents.drive_id, driveId), eq(documents.is_deleted, false),
    folderId ? eq(documents.folder_id, folderId) : isNull(documents.folder_id),
    parentId ? eq(documents.parent_document_id, parentId) : isNull(documents.parent_document_id),
    excluding ? ne(documents.id, excluding) : undefined,
  ));
  return Number(row?.last ?? 0) + 1;
}

/** After the last live folder beside it. */
async function nextFolderPosition(reader: Reader, orgId: string, driveId: string, parentFolderId: string | null): Promise<number> {
  const [row] = await reader.select({ last: sql<number | null>`MAX(${docFolders.position})` }).from(docFolders).where(and(
    eq(docFolders.org_id, orgId), eq(docFolders.drive_id, driveId), eq(docFolders.is_deleted, false),
    parentFolderId ? eq(docFolders.parent_folder_id, parentFolderId) : isNull(docFolders.parent_folder_id),
  ));
  return Number(row?.last ?? 0) + 1;
}

/**
 * A delete's one stamp, to the microsecond, in UTC like every timestamp
 * here: the database clock, or, when a page of the tree (`treeIds`, trashed
 * pages included) already carries a stamp that late, one microsecond after
 * the latest. So a sub-page deleted on its own keeps a stamp of its own,
 * however close the two deletes, and restoring its parent leaves it in the
 * trash. Deletes in one drive run one after another under its FOR UPDATE.
 * Made once per statement (a MATERIALIZED CTE): clock_timestamp() changes
 * from row to row.
 */
function deleteStampSql(orgId: string, treeIds: string[]): SQL {
  return sql`greatest(clock_timestamp() AT TIME ZONE 'UTC',
    (SELECT max(stamp_doc.deleted_at) FROM documents stamp_doc
      WHERE stamp_doc.org_id = ${orgId} AND stamp_doc.id = ANY(${sql.param(treeIds)}::text[]) AND stamp_doc.is_deleted = true)
    + interval '1 microsecond')`;
}

/**
 * True when the drive has a chat's folder (doc_folder_links). Then moving a
 * document or a folder inside the drive, or deleting a folder, can change
 * who may open what (the access check's folder grant), so it takes the
 * access-loss path a move between drives takes. Read under the drive's FOR
 * UPDATE: a link is written under the same lock (lib/chat-folder-links.ts).
 */
async function hasFolderLinksInTx(tx: Tx, orgId: string, driveId: string): Promise<boolean> {
  const [link] = await tx.select({ id: docFolderLinks.id }).from(docFolderLinks)
    .where(and(eq(docFolderLinks.org_id, orgId), eq(docFolderLinks.drive_id, driveId))).limit(1);
  return Boolean(link);
}

/**
 * The documents under the folder `folderId` of `driveId`, at any depth (in it,
 * in a folder under it, or a sub-page of one there), the trash included: the
 * ones a move or delete of that folder can change a chat folder's reach on,
 * so the access-loss barrier names them rather than the whole workspace.
 */
async function documentsUnderFolderInTx(tx: Tx, orgId: string, driveId: string, folderId: string): Promise<string[]> {
  const result = await tx.execute(sql`WITH RECURSIVE under_folder AS (
      SELECT ${folderId}::text AS id
      UNION
      SELECT under_child.id FROM doc_folders under_child JOIN under_folder ON under_child.parent_folder_id = under_folder.id
        WHERE under_child.org_id = ${orgId} AND under_child.drive_id = ${driveId}
    ), under_doc AS (
      SELECT under_top.id FROM documents under_top JOIN under_folder ON under_top.folder_id = under_folder.id
        WHERE under_top.org_id = ${orgId} AND under_top.drive_id = ${driveId}
      UNION
      SELECT under_page.id FROM documents under_page JOIN under_doc ON under_page.parent_document_id = under_doc.id
        WHERE under_page.org_id = ${orgId} AND under_page.drive_id = ${driveId}
    )
    SELECT id FROM under_doc`);
  return (result.rows as Array<{ id: string }>).map((row) => row.id);
}

/** finishAccessLoss after a commit, on its own. */
async function finishLoss(loss: PendingAccessLoss): Promise<void> {
  try {
    await finishAccessLoss(loss.change, loss.result);
  } catch {
    console.error('[documents] finishing an access loss failed');
  }
}

// ---------------------------------------------------------------------------
// Creating

export type CreateDocumentInput = {
  /** Optional server-generated UUID (internal use only, e.g. Notion import link rewriting; never accepted from HTTP clients). */
  id?: string;
  orgId: string; userId: string; driveId?: string; folderId?: string | null; parentDocumentId?: string | null;
  kind?: DocumentKind; title?: string; json?: JSONContent; sheet?: SheetSnapshotV1;
  /** In place of `sheet`: a new sheet's content, worked out before (readCsvAsNewSheet, lib/sheets.ts). */
  sheetContent?: NewSheet;
  isTemplate?: boolean; useInKnowledge?: boolean | null;
};

type StoredNewSheet = SheetSize & { snapshot: SheetSnapshotV1 | SQL; computed: SheetComputedV1 | SQL; text: string; sizeBytes: number };

function initialSpreadsheetContent(sheet: SheetSnapshotV1 | undefined, timeZone?: string): StoredNewSheet {
  try {
    return newSheetContent(sheet ?? createEmptySheetSnapshot(), { timeZone, maxDurationMs: SHEET_LIMITS.maxServerEvalMs });
  } catch (error) {
    if (error instanceof SheetValidationError) throw invalid(error.message);
    if (error instanceof SheetJobRefusal) throw new DocumentRefusal(error.status, error.code, error.message);
    throw error;
  }
}

/**
 * A new document's stored content (rule C2: the one content write here):
 * `json`, or an empty document, as the document schema reads it (an attribute
 * it doesn't have is left out), with block ids, its text and its size: the
 * byte length of its encoded Yjs state, as every store measures it (F7).
 * ydoc_state stays null until the first live load (F7). Content outside the
 * document schema is refused, and so is content larger than the live size
 * cap (413 TOO_LARGE), measured by the same helper writeDocument uses.
 */
export function initialContent(json: JSONContent | undefined) {
  const source = json ?? EMPTY_DOCUMENT;
  try {
    if (source.type !== 'doc') throw new Error('not a document');
    getDocumentSchema().nodeFromJSON(source).check();
  } catch {
    throw invalid('The document content isn’t valid');
  }
  const contentJson = ensureBlockIds(normalizeJson(source));
  const ydoc = jsonToYDoc(contentJson);
  const sizeBytes = encodedStateBytes(ydoc);
  ydoc.destroy();
  if (!withinSizeCap(0, sizeBytes)) throw new DocumentRefusal(413, 'TOO_LARGE', 'The document is too large');
  return {
    content_json: contentJson,
    content_text: jsonToText(contentJson),
    size_bytes: sizeBytes,
    ydoc_state: null,
  };
}

/**
 * Creates a document (see the header for the roles): in `driveId`, else in
 * the parent page's drive, else in the caller's My drive. Commits in its own
 * transaction, then raises `created` and sends `document:updated`.
 */
export async function createDocument(input: CreateDocumentInput): Promise<DocumentRow> {
  const { document, finish } = await db.transaction((tx) => createDocumentInTx(tx, input));
  await finish();
  return document;
}

/**
 * createDocument in the caller's transaction. `finish` is the post-commit
 * step (the `created` lifecycle event, then `document:updated` to the
 * viewers); the caller runs it after its commit, never before. It never
 * throws.
 */
export async function createDocumentInTx(tx: Tx, input: CreateDocumentInput): Promise<{ document: DocumentRow; finish: () => Promise<void> }> {
  if (input.folderId && input.parentDocumentId) throw invalid('A document is in a folder or under a page, not both');
  requireStorableTitle(input.title);
  const kind: DocumentKind = input.kind ?? 'document';
  if (kind === 'spreadsheet') {
    if (!sheetsEnabled()) throw sheetsDisabled();
    if (input.parentDocumentId) throw wrongKind('Spreadsheets cannot be nested as sub-pages');
    if (input.isTemplate) throw wrongKind('Spreadsheets cannot be saved as document templates');
    if (input.json !== undefined) throw wrongKind('Spreadsheets do not accept rich-text content');
  } else if (input.sheet !== undefined || input.sheetContent !== undefined) {
    throw wrongKind('Documents do not accept spreadsheet content');
  }
  const { sheetContent } = input;
  const sheetInit: StoredNewSheet | null = kind !== 'spreadsheet' ? null : sheetContent
    ? { ...sheetContent, snapshot: sql`${sheetContent.snapshotJson}::jsonb`, computed: sql`${sheetContent.computedJson}::jsonb` }
    : initialSpreadsheetContent(input.sheet, input.sheet && await getOrgTimezone(input.orgId, tx));
  const content = kind === 'spreadsheet'
    ? { content_json: SPREADSHEET_SHELL_CONTENT, content_text: sheetInit!.text, size_bytes: sheetInit!.sizeBytes, ydoc_state: null }
    : initialContent(input.json);
  const { orgId, userId } = input;
  const actor = actorOf(orgId, userId);
  const folderId = input.folderId ?? null;
  const parentId = input.parentDocumentId ?? null;
  // A parent page the caller can't see is missing, whichever drive it is in.
  if (parentId && !(await documentRoleFor(userId, orgId, parentId, tx))) throw notFound();
  const parentDriveId = parentId ? await liveDriveOf(tx, orgId, parentId) : null;
  if (parentId && !parentDriveId) throw notFound();
  if (parentDriveId && input.driveId && input.driveId !== parentDriveId) throw parentNotInDrive();
  await lockActorInTx(tx, actor);
  const driveId = input.driveId ?? parentDriveId ?? (await myDriveInTx(tx, orgId, userId));
  await lockDriveForCreateInTx(tx, actor, driveId, folderId, parentId ? notFound() : notFound('Drive'));
  if (parentId) {
    const [parentRow] = await tx.select({ drive_id: documents.drive_id, kind: documents.kind }).from(documents)
      .where(and(eq(documents.id, parentId), eq(documents.org_id, orgId), eq(documents.is_deleted, false))).limit(1);
    if (!parentRow) throw notFound();
    if (parentRow.drive_id !== driveId) throw parentNotInDrive();
    if (parentRow.kind === 'spreadsheet') throw wrongKind('Sub-pages cannot be created under a spreadsheet');
  }
  if (folderId && !(await liveFolderInDrive(tx, orgId, driveId, folderId))) throw folderNotInDrive();
  const now = new Date();
  const document = await insertDocumentRowInTx(tx, {
    ...(input.id ? { id: input.id } : {}),
    org_id: orgId,
    drive_id: driveId,
    folder_id: folderId,
    parent_document_id: parentId,
    kind,
    title: input.title ?? '',
    position: await nextDocumentPosition(tx, orgId, driveId, folderId, parentId),
    ...content,
    is_template: kind === 'spreadsheet' ? false : (input.isTemplate ?? false),
    use_in_knowledge: kind === 'spreadsheet' ? false : (input.useInKnowledge ?? null),
    created_by: userId,
    last_edited_by: userId,
    last_edited_at: now,
  });
  if (sheetInit) {
    await tx.insert(documentSpreadsheets).values({
      document_id: document.id,
      org_id: orgId,
      format_version: 1,
      ydoc_state: null,
      snapshot_json: sheetInit.snapshot,
      computed_json: sheetInit.computed,
      row_count: sheetInit.rowCount,
      col_count: sheetInit.colCount,
      populated_cell_count: sheetInit.populatedCellCount,
      size_bytes: sheetInit.sizeBytes,
      computed_revision: 0,
      created_at: now,
      updated_at: now,
    });
  }
  return {
    document,
    finish: async () => {
      if (sheetInit && 'incomplete' in sheetInit.computed && sheetInit.computed.incomplete === 'time') finishStoredValuesSoon(orgId, document.id);
      emitDocumentEvent({ type: 'created', orgId, documentIds: [document.id], toDriveId: document.drive_id, actorId: userId });
      await emitDocumentUpdated(orgId, [document.id]);
    },
  };
}

/**
 * An import's first locks, in the one order (lib/drive-locks.ts), held for
 * all its folders and documents: the person, then the drive, with edit on it.
 * `folderId`, when given, is a live folder of the drive.
 */
export async function lockDriveForImportInTx(tx: Tx, input: { orgId: string; userId: string; driveId: string; folderId: string | null }): Promise<void> {
  const actor = actorOf(input.orgId, input.userId);
  await lockActorInTx(tx, actor);
  await lockDriveForEditInTx(tx, actor, input.driveId);
  if (input.folderId && !(await liveFolderInDrive(tx, input.orgId, input.driveId, input.folderId))) throw folderNotInDrive();
}

/**
 * Inserts documents for a caller holding lockDriveForImportInTx's locks.
 * `content` was built before them (initialContent), so that the drive is held
 * for the writes alone. The folder of each is one lockDriveForImportInTx
 * checked or the same transaction made; its parent page is one inserted here
 * before it or with it, so there is no access to check and no share to copy.
 * The documents of one call go in one statement.
 */
export function documentInserterInTx(tx: Tx, input: { orgId: string; userId: string; driveId: string; existingFolderId: string | null }) {
  const { orgId, userId, driveId, existingFolderId } = input;
  const lastPosition = new Map<string, number>();
  return async (docs: ReadonlyArray<{ id: string; folderId: string | null; parentDocumentId: string | null; title: string; content: ReturnType<typeof initialContent> }>): Promise<void> => {
    const rows: Array<typeof documents.$inferInsert> = [];
    for (const { id, folderId, parentDocumentId, title, content } of docs) {
      const home = parentDocumentId ?? folderId ?? '';
      // A folder or page made in this transaction starts empty.
      const isNew = home !== '' && home !== existingFolderId;
      const position = (lastPosition.get(home) ?? (isNew ? 0 : await nextDocumentPosition(tx, orgId, driveId, folderId, parentDocumentId) - 1)) + 1;
      lastPosition.set(home, position);
      rows.push({
        id, org_id: orgId, drive_id: driveId, folder_id: folderId, parent_document_id: parentDocumentId,
        kind: 'document', title, position, ...content, is_template: false, use_in_knowledge: null,
        created_by: userId, last_edited_by: userId, last_edited_at: new Date(),
      });
    }
    if (rows.length > 0) await tx.insert(documents).values(rows);
  };
}

/**
 * The caller's My drive, in this transaction, locked FOR UPDATE before its
 * owner row is written (the header's lock order). Someone who can never hold
 * access is refused.
 */
async function myDriveInTx(tx: Tx, orgId: string, userId: string): Promise<string> {
  try {
    return (await ensurePersonalDrive(orgId, userId, tx, { lockForUpdate: true })).id;
  } catch (error) {
    if (error instanceof PrincipalCannotHoldAccessError) {
      throw new DocumentRefusal(403, 'ORG_MEMBERSHIP_INACTIVE', 'Not an active member of this workspace');
    }
    throw error;
  }
}

/** The one insert of a new document row (both ways in), with F9's sub-page share rule for a sub-page. */
async function insertDocumentRowInTx(tx: Tx, values: PgInsertValue<typeof documents>): Promise<DocumentRow> {
  const [created] = await tx.insert(documents).values(values).returning();
  if (created!.parent_document_id) await copySharesInTx(tx, created!.org_id, created!.parent_document_id, created!.id);
  return created!;
}

/** A `timestamp` as Postgres prints it (`col::text`), kept exactly: never through a Date, which reads it in the process's time zone. */
export type TimestampText = string;

export type SystemCreateDocumentInput = {
  orgId: string; driveId: string; folderId?: string | null; parentDocumentId?: string | null; title: string; icon?: string | null;
  json: JSONContent; isTemplate?: boolean; useInKnowledge?: boolean | null; position?: number;
  createdBy: string | null; lastEditedBy?: string | null;
  /** Default: now. */
  createdAt?: TimestampText; updatedAt?: TimestampText; lastEditedAt?: TimestampText | null;
  /** A document created in the trash (deleted_at set). */
  deletedAt?: TimestampText | null; deletedBy?: string | null;
};

/**
 * Creates a document as the system, in the caller's transaction: the notes
 * move (F14) and nothing a person or an agent can reach. It prepares the
 * content and writes the row exactly as createDocumentInTx does
 * (initialContent: the schema check, block ids, the text and the encoded
 * size, refused over the size cap with 413 TOO_LARGE; insertDocumentRowInTx,
 * with F9's sub-page share rule), but checks no one's role: the drive may be
 * frozen or have no member who can act, and the times it is given (source
 * times, as Postgres text) are kept. The drive must be a live drive of
 * `orgId`, and the folder or parent page (never both) in that drive; a
 * folder or parent in the trash is accepted, for a document created in the
 * trash. It raises no event and sends nothing: the caller decides.
 */
export async function systemCreateDocumentInTx(tx: Tx, input: SystemCreateDocumentInput): Promise<DocumentRow> {
  const { orgId, driveId } = input;
  const folderId = input.folderId ?? null;
  const parentId = input.parentDocumentId ?? null;
  if (folderId && parentId) throw invalid('A document is in a folder or under a page, not both');
  const content = initialContent(input.json);
  const [drive] = await tx.select({ id: drives.id }).from(drives)
    .where(and(eq(drives.id, driveId), eq(drives.org_id, orgId), eq(drives.is_deleted, false))).limit(1);
  if (!drive) throw notFound('Drive');
  if (folderId) {
    const [folder] = await tx.select({ id: docFolders.id }).from(docFolders)
      .where(and(eq(docFolders.id, folderId), eq(docFolders.org_id, orgId), eq(docFolders.drive_id, driveId))).limit(1);
    if (!folder) throw folderNotInDrive();
  }
  if (parentId) {
    const [parent] = await tx.select({ id: documents.id }).from(documents)
      .where(and(eq(documents.id, parentId), eq(documents.org_id, orgId), eq(documents.drive_id, driveId))).limit(1);
    if (!parent) throw parentNotInDrive();
  }
  const at = (text: TimestampText | null | undefined) => (text ? sql`${text}::timestamp` : null);
  return insertDocumentRowInTx(tx, {
    org_id: orgId,
    drive_id: driveId,
    folder_id: folderId,
    parent_document_id: parentId,
    title: input.title,
    icon: input.icon ?? null,
    position: input.position ?? await nextDocumentPosition(tx, orgId, driveId, folderId, parentId),
    ...content,
    is_template: input.isTemplate ?? false,
    use_in_knowledge: input.useInKnowledge ?? null,
    created_by: input.createdBy,
    last_edited_by: input.lastEditedBy ?? input.createdBy,
    last_edited_at: at(input.lastEditedAt) ?? sql`now()`,
    is_deleted: Boolean(input.deletedAt),
    deleted_at: at(input.deletedAt),
    deleted_by: input.deletedAt ? (input.deletedBy ?? null) : null,
    ...(input.createdAt ? { created_at: sql`${input.createdAt}::timestamp` } : {}),
    ...(input.updatedAt ? { updated_at: sql`${input.updatedAt}::timestamp` } : {}),
  });
}

/**
 * F9's sub-page share rule (lib/document-shares.ts): the new sub-page starts
 * with every share of its parent, as it is. They are locked until the sub-page
 * is there: someone leaving, whose shares end, waits for it (lib/drives.ts).
 */
async function copySharesInTx(tx: Tx, orgId: string, parentId: string, documentId: string): Promise<void> {
  const shares = await tx.select().from(documentShares)
    .where(and(eq(documentShares.org_id, orgId), eq(documentShares.document_id, parentId))).for('share');
  if (shares.length === 0) return;
  await tx.insert(documentShares).values(shares.map((share) => ({
    org_id: orgId, document_id: documentId, principal_type: share.principal_type, principal_id: share.principal_id,
    role: share.role, shared_by: share.shared_by,
  })));
}

// ---------------------------------------------------------------------------
// Changing, moving, deleting and restoring

export type DocumentPatch = { title?: string; icon?: string | null; isTemplate?: boolean };

/**
 * Changes a document's title, icon or template flag (edit on the document).
 * Never its content (rule C2). `view` is the caller's answer
 * (viewerDocumentColumns), read inside the same transaction, so what they
 * get back is what they wrote, whatever happens after the commit.
 */
export async function updateDocument(input: { orgId: string; userId: string; documentId: string; patch: DocumentPatch }): Promise<{
  document: DocumentRow; view: ViewerDocument;
}> {
  const { orgId, userId, patch } = input;
  requireStorableTitle(patch.title);
  const outcome = await db.transaction(async (tx) => {
    let document = await lockDocumentForEditInTx(tx, actorOf(orgId, userId), input.documentId);
    if (document.kind === 'spreadsheet' && patch.isTemplate === true) {
      throw wrongKind('Spreadsheets cannot be saved as document templates');
    }
    const set: Partial<typeof documents.$inferInsert> = {};
    if (patch.title !== undefined) set.title = patch.title;
    if (patch.icon !== undefined) set.icon = patch.icon;
    if (patch.isTemplate !== undefined) set.is_template = patch.isTemplate;
    const changed = Object.keys(set).length > 0;
    if (changed) {
      const now = new Date();
      const [updated] = await tx.update(documents).set({ ...set, last_edited_by: userId, last_edited_at: now, updated_at: now })
        .where(eq(documents.id, document.id)).returning();
      document = updated!;
    }
    return { document, view: await viewerDocumentInTx(tx, userId, orgId, document.id), changed };
  });
  if (outcome.changed) await emitDocumentUpdated(orgId, [outcome.document.id]);
  return { document: outcome.document, view: outcome.view };
}

/**
 * Moves a document and its whole sub-page tree, in one statement, to
 * `driveId`: at its root, into `folderId`, or under `parentDocumentId`, at
 * `position` (by default after its new siblings). Needs edit on the
 * document and on both drives. Moving it under itself or one of its own
 * sub-pages is 409 MOVE_CYCLE. Moved ids are sorted and include sub-pages in
 * the trash, which move with their parent. `workingLinksBefore`: their links
 * outside that worked before the move (lib/document-outside-rule.ts).
 */
export async function moveDocument(input: { orgId: string; userId: string; documentId: string; driveId: string; folderId?: string | null;
  parentDocumentId?: string | null; position?: number }): Promise<{ movedIds: string[]; workingLinksBefore: string[] }> {
  const { orgId, userId, driveId: toDriveId } = input;
  const folderId = input.folderId ?? null;
  const parentId = input.parentDocumentId ?? null;
  if (folderId && parentId) throw invalid('A document is in a folder or under a page, not both');
  const actor = actorOf(orgId, userId);
  const outcome = await db.transaction(async (tx) => {
    const fromDriveId = await liveDriveOf(tx, orgId, input.documentId);
    if (!fromDriveId) throw notFound();
    await lockActorInTx(tx, actor);
    const access = new Map<string, DriveAccess | null>();
    for (const driveId of [...new Set([fromDriveId, toDriveId])].sort()) access.set(driveId, await driveAccess(tx, actor, driveId, true));
    const document = await lockedDocument(tx, orgId, input.documentId, fromDriveId);
    await requireDocumentRole(tx, actor, document.id, 'edit');
    if (!roleAtLeast(access.get(fromDriveId)?.role ?? null, 'edit')) throw forbidden('You need edit access to the drive the document is in');
    const target = access.get(toDriveId);
    if (!target || target.role === null) throw notFound('Drive');
    if (!roleAtLeast(target.role, 'edit')) throw forbidden('You need edit access to this drive');

    const ids = await subtreeIds(tx, orgId, document.id, false);
    if (document.kind === 'spreadsheet' && parentId !== null) throw wrongKind('Spreadsheets cannot be nested as sub-pages');
    if (parentId && ids.includes(parentId)) throw moveCycle();
    if (parentId) {
      const [parentRow] = await tx.select({ drive_id: documents.drive_id, kind: documents.kind }).from(documents)
        .where(and(eq(documents.id, parentId), eq(documents.org_id, orgId), eq(documents.is_deleted, false))).limit(1);
      if (!parentRow || parentRow.drive_id !== toDriveId) throw parentNotInDrive();
      if (parentRow.kind === 'spreadsheet') throw wrongKind('Pages cannot be moved under a spreadsheet');
    }
    if (folderId && !(await liveFolderInDrive(tx, orgId, toDriveId, folderId))) throw folderNotInDrive();
    const position = input.position ?? await nextDocumentPosition(tx, orgId, toDriveId, folderId, parentId, document.id);
    const previousParentId = document.parent_document_id;
    const isRoot = sql`${documents.id} = ${document.id}`;
    const workingLinksBefore = await workingDocumentLinkIds(tx, orgId, ids);
    await tx.update(documents).set({
      drive_id: toDriveId,
      folder_id: sql`CASE WHEN ${isRoot} THEN ${folderId}::text ELSE ${documents.folder_id} END`,
      parent_document_id: sql`CASE WHEN ${isRoot} THEN ${parentId}::text ELSE ${documents.parent_document_id} END`,
      position: sql`CASE WHEN ${isRoot} THEN ${position}::double precision ELSE ${documents.position} END`,
      updated_at: new Date(),
    }).where(and(eq(documents.org_id, orgId), inArray(documents.id, ids)));
    // Inside one drive, a move changes access only through a chat's folder: into one, out of one, or between two.
    const changesAccess = fromDriveId !== toDriveId || await hasFolderLinksInTx(tx, orgId, fromDriveId);
    const loss = changesAccess ? await accessLossInTx(tx, { orgId, driveId: fromDriveId, documentIds: ids }) : null;
    return { ids, fromDriveId, previousParentId, loss, workingLinksBefore };
  });
  if (outcome.loss) await finishLoss(outcome.loss);
  // finishLoss told the old drive; a move to another drive tells the new one too.
  if (outcome.loss && outcome.fromDriveId !== toDriveId) emitDocumentAccessChanged({ orgId, driveId: toDriveId, documentIds: outcome.ids });
  emitDocumentEvent({ type: 'moved', orgId, documentIds: outcome.ids, fromDriveId: outcome.fromDriveId, toDriveId, actorId: userId });
  const parentInOldDrive = outcome.previousParentId && outcome.fromDriveId !== toDriveId ? [outcome.previousParentId] : [];
  await emitDocumentUpdated(
    orgId,
    parentInOldDrive.length > 0 ? [...outcome.ids, ...parentInOldDrive] : outcome.ids,
    parentInOldDrive.length > 0 ? { driveViewersOnlyFor: parentInOldDrive } : undefined,
  );
  return { movedIds: outcome.ids, workingLinksBefore: outcome.workingLinksBefore };
}

/**
 * Moves a document and its live sub-pages to the drive's trash (edit on the
 * document), with one deleted_at for them all. `deletedIds` is every page
 * trashed, sorted; `visibleIds` only those the caller could view before the
 * delete (a page shared on its own can have sub-pages they can't see), for
 * the caller's answer.
 */
export async function softDeleteDocument(input: { orgId: string; userId: string; documentId: string }): Promise<{ deletedIds: string[]; visibleIds: string[] }> {
  const { orgId, userId } = input;
  const outcome = await db.transaction(async (tx) => {
    const document = await lockDocumentForEditInTx(tx, actorOf(orgId, userId), input.documentId);
    const ids = await subtreeIds(tx, orgId, document.id, true);
    const visible = await tx.select({ id: documents.id }).from(documents)
      .where(and(inArray(documents.id, ids), visibleDocumentCondition(userId, orgId)));
    const deleted = await tx.execute(sql`WITH delete_stamp AS MATERIALIZED (
        SELECT ${deleteStampSql(orgId, await subtreeIds(tx, orgId, document.id, false))} AS at
      )
      UPDATE documents SET is_deleted = true, deleted_by = ${userId},
        deleted_at = (SELECT at FROM delete_stamp), updated_at = (SELECT at FROM delete_stamp)
      WHERE documents.org_id = ${orgId} AND documents.id = ANY(${sql.param(ids)}::text[]) AND documents.is_deleted = false
      RETURNING documents.id`);
    const deletedIds = (deleted.rows as Array<{ id: string }>).map((row) => row.id).sort();
    const loss = await accessLossInTx(tx, { orgId, driveId: document.drive_id, documentIds: deletedIds });
    const visibleIds = visible.map((row) => row.id).filter((id) => deletedIds.includes(id)).sort();
    return { driveId: document.drive_id, parentDocumentId: document.parent_document_id, deletedIds, visibleIds, loss };
  });
  // No document:updated for a deleted document itself (rule C4). For a deleted
  // sub-page, its live parent gets document:updated for drive viewers only, so
  // open Subpages lists refresh without telling share-only viewers of the parent.
  await finishLoss(outcome.loss);
  emitDocumentEvent({ type: 'deleted', orgId, documentIds: outcome.deletedIds, fromDriveId: outcome.driveId, actorId: userId });
  if (outcome.parentDocumentId) {
    await emitDocumentUpdated(orgId, [outcome.parentDocumentId], { driveViewersOnlyFor: [outcome.parentDocumentId] });
  }
  return { deletedIds: outcome.deletedIds, visibleIds: outcome.visibleIds };
}

/**
 * Brings a document back from its drive's trash (edit on the drive), with
 * the sub-pages deleted together with it. It goes to the drive root when its
 * parent page or its folder is still deleted. Older than TRASH_DAYS is
 * gone: 404. Restored ids are sorted.
 */
export async function restoreDocument(input: { orgId: string; userId: string; documentId: string }): Promise<{ restoredIds: string[] }> {
  const { orgId, userId } = input;
  const actor = actorOf(orgId, userId);
  const outcome = await db.transaction(async (tx) => {
    const [current] = await tx.select({ drive_id: documents.drive_id }).from(documents)
      .where(and(eq(documents.id, input.documentId), eq(documents.org_id, orgId))).limit(1);
    if (!current) throw notFound();
    await lockActorInTx(tx, actor);
    await lockDriveForEditInTx(tx, actor, current.drive_id, notFound());
    const [document] = await tx.select().from(documents)
      .where(and(eq(documents.id, input.documentId), eq(documents.org_id, orgId))).for('update');
    if (!document) throw notFound();
    if (document.drive_id !== current.drive_id) throw changedMeanwhile();
    if (!document.is_deleted) throw new DocumentRefusal(409, 'NOT_IN_TRASH', 'This document isn’t in the trash');
    if (!document.deleted_at || document.deleted_at < trashCutoff()) throw notFound();
    const result = await tx.execute(sql`WITH RECURSIVE restored AS (
        SELECT ${document.id}::text AS id, restore_root.deleted_at FROM documents restore_root WHERE restore_root.id = ${document.id}
        UNION
        SELECT restore_child.id, restore_child.deleted_at FROM documents restore_child
          JOIN restored ON restore_child.parent_document_id = restored.id
          WHERE restore_child.org_id = ${orgId} AND restore_child.is_deleted = true AND restore_child.deleted_at = restored.deleted_at
      )
      SELECT id FROM restored ORDER BY id`);
    const ids = (result.rows as Array<{ id: string }>).map((row) => row.id);
    const parentLive = document.parent_document_id !== null && (await liveDriveOf(tx, orgId, document.parent_document_id)) === document.drive_id;
    const folderLive = document.folder_id !== null && await liveFolderInDrive(tx, orgId, document.drive_id, document.folder_id);
    const now = new Date();
    await tx.update(documents).set({ is_deleted: false, deleted_at: null, deleted_by: null, updated_at: now })
      .where(and(eq(documents.org_id, orgId), inArray(documents.id, ids)));
    if ((document.parent_document_id !== null && !parentLive) || (document.folder_id !== null && !folderLive)) {
      await tx.update(documents)
        .set({ parent_document_id: parentLive ? document.parent_document_id : null, folder_id: folderLive ? document.folder_id : null })
        .where(eq(documents.id, document.id));
    }
    return { driveId: document.drive_id, ids };
  });
  emitDocumentAccessChanged({ orgId, driveId: outcome.driveId, documentIds: outcome.ids });
  emitDocumentEvent({ type: 'restored', orgId, documentIds: outcome.ids, toDriveId: outcome.driveId, actorId: userId });
  await emitDocumentUpdated(orgId, outcome.ids);
  return { restoredIds: outcome.ids };
}

// ---------------------------------------------------------------------------
// Folders

/** A live folder locked for a change, in the lock order (actor, its drive with edit required, the folder). */
async function lockFolderForEditInTx(tx: Tx, actor: DriveActor, folderId: string): Promise<DocFolderRow> {
  const live = and(eq(docFolders.id, folderId), eq(docFolders.org_id, actor.org_id), eq(docFolders.is_deleted, false));
  const [current] = await tx.select({ drive_id: docFolders.drive_id }).from(docFolders).where(live).limit(1);
  if (!current) throw notFound('Folder');
  await lockActorInTx(tx, actor);
  await lockDriveForEditInTx(tx, actor, current.drive_id, notFound('Folder'));
  // A folder never changes drive.
  const [folder] = await tx.select().from(docFolders).where(live).for('update');
  if (!folder) throw notFound('Folder');
  return folder;
}

/** Creates a folder in `driveId`, at its root or in `parentFolderId` (edit on the drive). */
export async function createFolder(input: { orgId: string; userId: string; driveId: string; parentFolderId?: string | null; name: string }): Promise<DocFolderRow> {
  const actor = actorOf(input.orgId, input.userId);
  return db.transaction(async (tx) => {
    await lockActorInTx(tx, actor);
    await lockDriveForEditInTx(tx, actor, input.driveId);
    return insertFolderInTx(tx, input);
  });
}

/**
 * The folder insert, for a caller holding the drive FOR UPDATE with edit
 * checked (createFolder, and a chat's new folder: lib/chat-folder-links.ts):
 * at the drive's root or in its live folder `parentFolderId`, after its
 * siblings.
 */
export async function insertFolderInTx(tx: Tx, input: { orgId: string; userId: string; driveId: string; parentFolderId?: string | null; name: string }): Promise<DocFolderRow> {
  const { orgId, userId, driveId } = input;
  const parentFolderId = input.parentFolderId ?? null;
  if (parentFolderId && !(await liveFolderInDrive(tx, orgId, driveId, parentFolderId))) throw folderNotInDrive();
  const [folder] = await tx.insert(docFolders).values({
    org_id: orgId, drive_id: driveId, parent_folder_id: parentFolderId, name: input.name,
    position: await nextFolderPosition(tx, orgId, driveId, parentFolderId), created_by: userId,
  }).returning();
  return folder!;
}

/** Renames, moves inside its drive, or reorders a folder (edit on the drive). Moving it under itself is 409 MOVE_CYCLE. */
export async function updateFolder(input: { orgId: string; userId: string; folderId: string; name?: string; parentFolderId?: string | null;
  position?: number }): Promise<DocFolderRow> {
  const { orgId } = input;
  const outcome = await db.transaction(async (tx) => {
    const folder = await lockFolderForEditInTx(tx, actorOf(orgId, input.userId), input.folderId);
    const set: Partial<typeof docFolders.$inferInsert> = {};
    if (input.name !== undefined) set.name = input.name;
    if (input.position !== undefined) set.position = input.position;
    if (input.parentFolderId !== undefined) {
      if (input.parentFolderId !== null) {
        const below = await tx.execute(sql`WITH RECURSIVE below AS (
            SELECT ${folder.id}::text AS id
            UNION
            SELECT below_folder.id FROM doc_folders below_folder JOIN below ON below_folder.parent_folder_id = below.id
              WHERE below_folder.org_id = ${orgId}
          )
          SELECT 1 FROM below WHERE id = ${input.parentFolderId}`);
        if (below.rows.length > 0) throw moveCycle();
        if (!(await liveFolderInDrive(tx, orgId, folder.drive_id, input.parentFolderId))) throw folderNotInDrive();
      }
      set.parent_folder_id = input.parentFolderId;
    }
    if (Object.keys(set).length === 0) return { folder, loss: null };
    const [updated] = await tx.update(docFolders).set({ ...set, updated_at: new Date() }).where(eq(docFolders.id, folder.id)).returning();
    // A folder moved into, out of or between chats' folders takes or gives their access to all under it.
    const moved = set.parent_folder_id !== undefined && set.parent_folder_id !== folder.parent_folder_id;
    const loss = moved && await hasFolderLinksInTx(tx, orgId, folder.drive_id)
      ? await accessLossInTx(tx, { orgId, driveId: folder.drive_id, documentIds: await documentsUnderFolderInTx(tx, orgId, folder.drive_id, folder.id) })
      : null;
    return { folder: updated!, loss };
  });
  // finishLoss emits the change for every document under the folder, gained or lost.
  if (outcome.loss) await finishLoss(outcome.loss);
  return outcome.folder;
}

/**
 * Deletes a folder (edit on the drive): its documents, in the trash too, and
 * its folders move up to its parent folder, or to the drive root, and it is
 * soft-deleted. The live documents that moved get `document:updated`.
 */
export async function deleteFolder(input: { orgId: string; userId: string; folderId: string }): Promise<void> {
  const { orgId } = input;
  const outcome = await db.transaction(async (tx) => {
    const folder = await lockFolderForEditInTx(tx, actorOf(orgId, input.userId), input.folderId);
    // Its contents move up, out of it: a chat's folder at or above it may stop reaching them, and its own link goes.
    const linked = await hasFolderLinksInTx(tx, orgId, folder.drive_id);
    // Read before anything moves: what sits under the folder now is what its removal can change.
    const under = linked ? await documentsUnderFolderInTx(tx, orgId, folder.drive_id, folder.id) : [];
    await tx.delete(docFolderLinks).where(and(eq(docFolderLinks.org_id, orgId), eq(docFolderLinks.folder_id, folder.id)));
    const now = new Date();
    const moved = await tx.update(documents).set({ folder_id: folder.parent_folder_id, updated_at: now })
      .where(and(eq(documents.org_id, orgId), eq(documents.folder_id, folder.id)))
      .returning({ id: documents.id, is_deleted: documents.is_deleted });
    // Files in drives (lib/drive-files.ts) move up the same way, trashed ones too.
    await tx.execute(sql`UPDATE drive_files SET folder_id = ${folder.parent_folder_id}, updated_at = ${now.toISOString()}::timestamp
      WHERE org_id = ${orgId} AND drive_id = ${folder.drive_id} AND folder_id = ${folder.id}`);
    await tx.update(docFolders).set({ parent_folder_id: folder.parent_folder_id, updated_at: now })
      .where(and(eq(docFolders.org_id, orgId), eq(docFolders.parent_folder_id, folder.id)));
    await tx.update(docFolders).set({ is_deleted: true, deleted_at: now, updated_at: now }).where(eq(docFolders.id, folder.id));
    const loss = linked ? await accessLossInTx(tx, { orgId, driveId: folder.drive_id, documentIds: under }) : null;
    return { movedIds: moved.filter((row) => !row.is_deleted).map((row) => row.id), loss };
  });
  if (outcome.loss) await finishLoss(outcome.loss);
  await emitDocumentUpdated(orgId, outcome.movedIds);
}

/**
 * What a person can see in a folder, at every depth: folders, documents (sub-pages too; no spreadsheets while those are
 * off) and files (none while files in drives are off). What is not counted is still deleted and restored with it.
 */
export type FolderContents = { folders: number; documents: number; files: number };

/** Something in a folder: 'folder', 'file', or the kind of a document. */
type InFolder = { kind: string; id: string };

const inFolderAs = (kind: string) => (kind === 'folder' ? 'folders' : kind === 'file' ? 'files' : 'documents');

/** `counts`: how many of each kind there are, the folder itself among the folders. */
function shownContents(counts: ReadonlyMap<string, number>): FolderContents {
  const contents: FolderContents = { folders: -1, documents: 0, files: 0 };
  for (const [kind, count] of counts) {
    if ((kind === 'spreadsheet' && !sheetsEnabled()) || (kind === 'file' && !driveFilesEnabled())) continue;
    contents[inFolderAs(kind)] += count;
  }
  return contents;
}

/** The ids of `rows` by what they are, in a fixed order. */
function idsInFolder(rows: readonly InFolder[]) {
  const ids = (as: keyof FolderContents) => rows.filter((row) => inFolderAs(row.kind) === as).map((row) => row.id).sort();
  return { folderIds: ids('folders'), documentIds: ids('documents'), fileIds: ids('files') };
}

/** `column` is one of `ids`, as one typed array: a bind for each id would pass PostgreSQL's limit in a large folder. */
const isOneOf = (column: AnyPgColumn, ids: readonly string[]): SQL => sql`${column} = ANY(${sql.param([...ids])}::text[])`;

/**
 * The live folders from `folderId` down (itself first), and the live
 * documents and files in them. Stable while the caller holds the drive's row
 * lock.
 */
async function insideFolder(reader: Pick<typeof db, 'execute'>, orgId: string, driveId: string, folderId: string) {
  const { rows } = await reader.execute<InFolder>(sql`WITH RECURSIVE inside_folder AS (
      SELECT ${folderId}::text AS id
      UNION
      SELECT inside_child.id FROM doc_folders inside_child JOIN inside_folder ON inside_child.parent_folder_id = inside_folder.id
        WHERE inside_child.org_id = ${orgId} AND inside_child.drive_id = ${driveId} AND inside_child.is_deleted = false
    ), inside_doc AS (
      SELECT inside_top.id, inside_top.kind FROM documents inside_top JOIN inside_folder ON inside_top.folder_id = inside_folder.id
        WHERE inside_top.org_id = ${orgId} AND inside_top.drive_id = ${driveId} AND inside_top.is_deleted = false
      UNION
      SELECT inside_page.id, inside_page.kind FROM documents inside_page JOIN inside_doc ON inside_page.parent_document_id = inside_doc.id
        WHERE inside_page.org_id = ${orgId} AND inside_page.drive_id = ${driveId} AND inside_page.is_deleted = false
    )
    SELECT 'folder' AS kind, id FROM inside_folder
    UNION ALL SELECT kind::text, id FROM inside_doc
    UNION ALL SELECT 'file', inside_file.id FROM drive_files inside_file JOIN inside_folder ON inside_file.folder_id = inside_folder.id
      WHERE inside_file.org_id = ${orgId} AND inside_file.drive_id = ${driveId} AND inside_file.is_deleted = false`);
  const counts = new Map<string, number>();
  for (const { kind } of rows) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  return { ...idsInFolder(rows), contents: shownContents(counts) };
}

/** One read-only, repeatable-read snapshot, as routes/drives.ts reads. */
const READ_SNAPSHOT: PgTransactionConfig = { isolationLevel: 'repeatable read', accessMode: 'read only' };

/**
 * What a person is told before they delete or move a folder (edit on its
 * drive): what is inside, how many chats have it or a folder in it as
 * theirs, and whether any chat has a folder in the drive, so that a move can
 * change who opens what is inside. All of it is read in one snapshot.
 */
export async function folderContents(input: { orgId: string; userId: string; folderId: string }): Promise<{
  contents: FolderContents; chat_folders: { inside: number; in_drive: boolean };
}> {
  const { orgId } = input;
  return db.transaction(async (tx) => {
    const [folder] = await tx.select({ id: docFolders.id, drive_id: docFolders.drive_id }).from(docFolders)
      .where(and(eq(docFolders.id, input.folderId), eq(docFolders.org_id, orgId), eq(docFolders.is_deleted, false))).limit(1);
    const access = folder ? await driveAccess(tx, actorOf(orgId, input.userId), folder.drive_id) : null;
    if (!folder || !access || access.role === null) throw notFound('Folder');
    if (!roleAtLeast(access.role, 'edit')) throw forbidden('You need edit access to this drive');
    const inside = await insideFolder(tx, orgId, folder.drive_id, folder.id);
    const links = await tx.select({ folder_id: docFolderLinks.folder_id }).from(docFolderLinks)
      .where(and(eq(docFolderLinks.org_id, orgId), eq(docFolderLinks.drive_id, folder.drive_id)));
    return {
      contents: inside.contents,
      chat_folders: { inside: links.filter((link) => inside.folderIds.includes(link.folder_id)).length, in_drive: links.length > 0 },
    };
  }, READ_SNAPSHOT);
}

/**
 * Moves a folder with everything in it to its drive's trash (edit on the
 * drive), with one deleted_at for all of it, later than every stamp already
 * there (deleteStampSql's rule). A chat's folder in it is unlinked, as when a
 * folder is deleted.
 */
export async function trashFolder(input: { orgId: string; userId: string; folderId: string }): Promise<FolderContents> {
  const { orgId, userId } = input;
  const outcome = await db.transaction(async (tx) => {
    const folder = await lockFolderForEditInTx(tx, actorOf(orgId, userId), input.folderId);
    const { folderIds, documentIds, fileIds, contents } = await insideFolder(tx, orgId, folder.drive_id, folder.id);
    const driveId = folder.drive_id;
    const inFolders = sql`ANY(${sql.param(folderIds)}::text[])`;
    const { rows: [stamp] } = await tx.execute<{ at: string }>(sql`SELECT greatest(clock_timestamp() AT TIME ZONE 'UTC', (SELECT max(at) FROM (
        SELECT deleted_at AS at FROM doc_folders WHERE org_id = ${orgId} AND parent_folder_id = ${inFolders} AND is_deleted = true
        UNION ALL SELECT deleted_at FROM drive_files WHERE org_id = ${orgId} AND folder_id = ${inFolders} AND is_deleted = true
        UNION ALL SELECT deleted_at FROM documents WHERE org_id = ${orgId} AND is_deleted = true
          AND (folder_id = ${inFolders} OR parent_document_id = ANY(${sql.param(documentIds)}::text[]))
      ) earlier) + interval '1 microsecond')::text AS at`);
    const at = sql`${stamp!.at}::timestamp`;
    await tx.delete(docFolderLinks).where(and(eq(docFolderLinks.org_id, orgId), isOneOf(docFolderLinks.folder_id, folderIds)));
    await tx.update(docFolders).set({ is_deleted: true, deleted_at: at, updated_at: at })
      .where(and(eq(docFolders.org_id, orgId), isOneOf(docFolders.id, folderIds)));
    await tx.update(documents).set({ is_deleted: true, deleted_at: at, deleted_by: userId, updated_at: at })
      .where(and(eq(documents.org_id, orgId), isOneOf(documents.id, documentIds)));
    // A file's updated_at is its last change, which this is not.
    const files = await tx.update(driveFiles).set({ is_deleted: true, deleted_at: at, deleted_by: userId })
      .where(and(eq(driveFiles.org_id, orgId), isOneOf(driveFiles.id, fileIds))).returning({ id: driveFiles.id, name: driveFiles.name });
    await auditFolderFiles(tx, { orgId, userId, driveId, folderId: folder.id, action: 'drive_file.trash', files });
    return { driveId, documentIds, contents, loss: await accessLossInTx(tx, { orgId, driveId, documentIds }) };
  });
  await finishLoss(outcome.loss);
  if (outcome.documentIds.length > 0) emitDocumentEvent({ type: 'deleted', orgId, documentIds: outcome.documentIds, fromDriveId: outcome.driveId, actorId: userId });
  return outcome.contents;
}

const AUDIT_ROWS_AT_ONCE = 500;

/** Each file that goes to the trash or comes back with its folder, in the audit log, as one on its own is. */
async function auditFolderFiles(tx: Tx, i: { orgId: string; userId: string; driveId: string; folderId: string;
  action: 'drive_file.trash' | 'drive_file.restore'; files: Array<{ id: string; name: string }> }): Promise<void> {
  for (let at = 0; at < i.files.length; at += AUDIT_ROWS_AT_ONCE) {
    await tx.insert(auditLog).values(i.files.slice(at, at + AUDIT_ROWS_AT_ONCE).map((file) => ({
      org_id: i.orgId, actor_type: 'user' as const, actor_id: i.userId, action: i.action, entity_type: 'drive_file', entity_id: file.id,
      metadata: { drive_id: i.driveId, name: file.name, with_folder: i.folderId },
    })));
  }
}

/**
 * `gone`: the folders, documents and files that went to the trash together with each of the folders `folderIds` (its
 * `root`): those under it with its stamp.
 */
function deletedTogetherSql(orgId: string, folderIds: readonly string[]): SQL {
  return sql`WITH RECURSIVE gone_folder AS (
      SELECT gone_root.id AS root, gone_root.id, gone_root.deleted_at FROM doc_folders gone_root
        WHERE gone_root.id = ANY(${sql.param([...folderIds])}::text[]) AND gone_root.org_id = ${orgId}
      UNION
      SELECT gone_folder.root, gone_child.id, gone_child.deleted_at FROM doc_folders gone_child JOIN gone_folder ON gone_child.parent_folder_id = gone_folder.id
        WHERE gone_child.org_id = ${orgId} AND gone_child.is_deleted = true AND gone_child.deleted_at = gone_folder.deleted_at
    ), gone_doc AS (
      SELECT gone_folder.root, gone_top.id, gone_top.kind, gone_top.deleted_at FROM documents gone_top JOIN gone_folder ON gone_top.folder_id = gone_folder.id
        WHERE gone_top.org_id = ${orgId} AND gone_top.is_deleted = true AND gone_top.deleted_at = gone_folder.deleted_at
      UNION
      SELECT gone_doc.root, gone_page.id, gone_page.kind, gone_page.deleted_at FROM documents gone_page JOIN gone_doc ON gone_page.parent_document_id = gone_doc.id
        WHERE gone_page.org_id = ${orgId} AND gone_page.is_deleted = true AND gone_page.deleted_at = gone_doc.deleted_at
    ), gone AS (
      SELECT root, 'folder' AS kind, id FROM gone_folder
      UNION ALL SELECT root, kind::text, id FROM gone_doc
      UNION ALL SELECT gone_folder.root, 'file', gone_file.id FROM drive_files gone_file JOIN gone_folder ON gone_file.folder_id = gone_folder.id
        WHERE gone_file.org_id = ${orgId} AND gone_file.is_deleted = true AND gone_file.deleted_at = gone_folder.deleted_at
    )`;
}

/**
 * Brings a folder back from its drive's trash (edit on the drive), with
 * everything deleted together with it, in its place; to the drive root when
 * its parent folder is deleted. Older than TRASH_DAYS is gone: 404.
 */
export async function restoreFolder(input: { orgId: string; userId: string; folderId: string }): Promise<{ documentIds: string[]; fileIds: string[] }> {
  const { orgId, userId } = input;
  const actor = actorOf(orgId, userId);
  const outcome = await db.transaction(async (tx) => {
    const inTrash = and(eq(docFolders.id, input.folderId), eq(docFolders.org_id, orgId), eq(docFolders.is_deleted, true), gte(docFolders.deleted_at, trashCutoff()));
    // A folder never changes drive.
    const [current] = await tx.select({ drive_id: docFolders.drive_id }).from(docFolders).where(inTrash).limit(1);
    if (!current) throw notFound('Folder');
    await lockActorInTx(tx, actor);
    await lockDriveForEditInTx(tx, actor, current.drive_id, notFound('Folder'));
    const [folder] = await tx.select().from(docFolders).where(inTrash).for('update');
    if (!folder) throw notFound('Folder');
    const { folderIds, documentIds, fileIds } = idsInFolder((await tx.execute<InFolder>(sql`${deletedTogetherSql(orgId, [folder.id])} SELECT kind, id FROM gone`)).rows);
    const live = { is_deleted: false, deleted_at: null };
    const now = new Date();
    await tx.update(docFolders).set({ ...live, updated_at: now }).where(and(eq(docFolders.org_id, orgId), isOneOf(docFolders.id, folderIds)));
    if (folder.parent_folder_id && !(await liveFolderInDrive(tx, orgId, folder.drive_id, folder.parent_folder_id))) {
      await tx.update(docFolders).set({ parent_folder_id: null }).where(and(eq(docFolders.org_id, orgId), eq(docFolders.id, folder.id)));
    }
    await tx.update(documents).set({ ...live, deleted_by: null, updated_at: now }).where(and(eq(documents.org_id, orgId), isOneOf(documents.id, documentIds)));
    const files = await tx.update(driveFiles).set({ ...live, deleted_by: null })
      .where(and(eq(driveFiles.org_id, orgId), isOneOf(driveFiles.id, fileIds))).returning({ id: driveFiles.id, name: driveFiles.name });
    await auditFolderFiles(tx, { orgId, userId, driveId: folder.drive_id, folderId: folder.id, action: 'drive_file.restore', files });
    return { driveId: folder.drive_id, documentIds, fileIds };
  });
  if (outcome.documentIds.length > 0) {
    emitDocumentAccessChanged({ orgId, driveId: outcome.driveId, documentIds: outcome.documentIds });
    emitDocumentEvent({ type: 'restored', orgId, documentIds: outcome.documentIds, toDriveId: outcome.driveId, actorId: userId });
    await emitDocumentUpdated(orgId, outcome.documentIds);
  }
  return { documentIds: outcome.documentIds, fileIds: outcome.fileIds };
}

/**
 * The folders in a drive's trash, newest first, each with what comes back
 * with it, read through `reader` (the route's snapshot). A folder deleted
 * together with the one around it is counted there. The caller has checked
 * they can edit the drive.
 */
export async function driveFolderTrash(reader: Reader & Pick<typeof db, 'execute'>, orgId: string, driveId: string) {
  const parent = alias(docFolders, 'trash_folder_parent');
  const rows = await reader.select({ id: docFolders.id, name: docFolders.name, deleted_at: docFolders.deleted_at }).from(docFolders)
    .where(and(
      eq(docFolders.org_id, orgId), eq(docFolders.drive_id, driveId), eq(docFolders.is_deleted, true), gte(docFolders.deleted_at, trashCutoff()),
      notExists(reader.select({ id: parent.id }).from(parent).where(and(
        eq(parent.id, docFolders.parent_folder_id), eq(parent.org_id, orgId), eq(parent.is_deleted, true), eq(parent.deleted_at, docFolders.deleted_at),
      ))),
    ))
    .orderBy(desc(docFolders.deleted_at), asc(docFolders.id));
  const counts = new Map(rows.map((row) => [row.id, new Map<string, number>()]));
  if (rows.length > 0) {
    const counted = await reader.execute<{ root: string; kind: string; count: number }>(
      sql`${deletedTogetherSql(orgId, [...counts.keys()])} SELECT root, kind, count(*)::int AS count FROM gone GROUP BY root, kind`);
    for (const { root, kind, count } of counted.rows) counts.get(root)!.set(kind, count);
  }
  return rows.map((row) => ({ ...row, contents: shownContents(counts.get(row.id)!) }));
}

// ---------------------------------------------------------------------------
// Reading: the breadcrumb, the tree, the trash, recent and favourites

export type BreadcrumbItem = { type: 'drive' | 'folder' | 'document'; id: string; title: string } | { type: 'shared'; title: string };

/**
 * The statement documentBreadcrumb runs for the page chain: the document and
 * every parent page above it, top first, each with whether the viewer can
 * see it. The whole chain is followed; `visited` stops a cycle. Exported for
 * its planning test.
 */
export function breadcrumbChainQuery(userId: string, orgId: string, documentId: string): SQL {
  return sql`WITH RECURSIVE crumb_chain AS (
      SELECT crumb_doc.id, crumb_doc.parent_document_id, crumb_doc.folder_id, crumb_doc.drive_id, crumb_doc.title,
        ARRAY[crumb_doc.id] AS visited
      FROM documents crumb_doc
      WHERE crumb_doc.id = ${documentId} AND crumb_doc.org_id = ${orgId} AND crumb_doc.is_deleted = false
      UNION ALL
      SELECT crumb_parent.id, crumb_parent.parent_document_id, crumb_parent.folder_id, crumb_parent.drive_id, crumb_parent.title,
        crumb_chain.visited || crumb_parent.id
      FROM documents crumb_parent
      JOIN crumb_chain ON crumb_parent.id = crumb_chain.parent_document_id
      WHERE crumb_parent.org_id = ${orgId} AND NOT crumb_parent.id = ANY(crumb_chain.visited)
    )
    SELECT crumb_chain.id, crumb_chain.folder_id, crumb_chain.drive_id, crumb_chain.title,
      ${visibleDocumentIdSql(userId, orgId, sql.raw('crumb_chain.id'))} AS visible
    FROM crumb_chain
    ORDER BY cardinality(crumb_chain.visited) DESC`;
}

/**
 * Where a document sits, for its viewer (consult rule C4): its drive, every
 * folder above it, every parent page, then itself. Folders carry no access
 * of their own, so they follow the drive; each page is checked on its own.
 * Each run of ancestors the viewer can't see (drive, folders, pages) shows
 * as one "Shared with you", with no id; what they can see after it still
 * shows. Both chains are followed in full, a cycle stopped by `visited`.
 */
export async function documentBreadcrumb(documentId: string, viewer: { orgId: string; userId: string }, executor: Executor = db): Promise<BreadcrumbItem[]> {
  const { orgId, userId } = viewer;
  const pages = (await executor.execute(breadcrumbChainQuery(userId, orgId, documentId))).rows as Array<{
    id: string; folder_id: string | null; drive_id: string; title: string; visible: boolean;
  }>;
  const top = pages[0];
  if (!top) return [];
  const driveRows = await executor.execute(sql`SELECT crumb_drive.name,
      ${visibleDriveIdSql(userId, orgId, sql.raw('crumb_drive.id'))} AS visible
    FROM drives crumb_drive WHERE crumb_drive.id = ${top.drive_id} AND crumb_drive.org_id = ${orgId}`);
  const drive = driveRows.rows[0] as { name: string; visible: boolean } | undefined;
  const driveVisible = drive?.visible === true;
  const folders = top.folder_id ? (await executor.execute(sql`WITH RECURSIVE crumb_folders AS (
      SELECT crumb_folder.id, crumb_folder.parent_folder_id, crumb_folder.name, ARRAY[crumb_folder.id] AS visited
      FROM doc_folders crumb_folder
      WHERE crumb_folder.id = ${top.folder_id} AND crumb_folder.org_id = ${orgId} AND crumb_folder.drive_id = ${top.drive_id}
      UNION ALL
      SELECT crumb_up.id, crumb_up.parent_folder_id, crumb_up.name, crumb_folders.visited || crumb_up.id
      FROM doc_folders crumb_up
      JOIN crumb_folders ON crumb_up.id = crumb_folders.parent_folder_id
      WHERE crumb_up.org_id = ${orgId} AND crumb_up.drive_id = ${top.drive_id} AND NOT crumb_up.id = ANY(crumb_folders.visited)
    )
    SELECT id, name FROM crumb_folders ORDER BY cardinality(visited) DESC`)).rows as Array<{ id: string; name: string }> : [];
  const path: Array<{ visible: boolean; item: BreadcrumbItem }> = [
    { visible: driveVisible, item: { type: 'drive', id: top.drive_id, title: drive?.name ?? '' } },
    ...folders.map((folder) => ({ visible: driveVisible, item: { type: 'folder' as const, id: folder.id, title: folder.name } })),
    ...pages.map((page) => ({ visible: page.visible, item: { type: 'document' as const, id: page.id, title: page.title } })),
  ];
  const crumbs: BreadcrumbItem[] = [];
  for (const step of path) {
    if (step.visible) crumbs.push(step.item);
    else if (crumbs[crumbs.length - 1]?.type !== 'shared') crumbs.push({ type: 'shared', title: 'Shared with you' });
  }
  return crumbs;
}

/**
 * The one projection of a document a route returns to `userId` (rule C4):
 * `folder_id` only when they can view the drive (folders carry no access of
 * their own), `parent_document_id` only when they can view the parent page,
 * else null. GET /api/documents/:id, the create and change answers, recent
 * and favourites all use it.
 */
export function viewerDocumentColumns(userId: string, orgId: string) {
  return {
    id: documents.id,
    kind: documents.kind,
    title: documents.title,
    icon: documents.icon,
    drive_id: documents.drive_id,
    folder_id: sql<string | null>`CASE WHEN ${documents.folder_id} IS NOT NULL
      AND ${visibleDriveIdSql(userId, orgId, sql`${documents.drive_id}`)} THEN ${documents.folder_id} END`,
    parent_document_id: sql<string | null>`CASE WHEN ${documents.parent_document_id} IS NOT NULL
      AND ${visibleDocumentIdSql(userId, orgId, sql`${documents.parent_document_id}`)} THEN ${documents.parent_document_id} END`,
    position: documents.position,
    is_template: documents.is_template,
    created_by: documents.created_by,
    last_edited_by: documents.last_edited_by,
    last_edited_at: documents.last_edited_at,
    created_at: documents.created_at,
    updated_at: documents.updated_at,
  };
}

/** A document `userId` can view, in viewerDocumentColumns' projection, or null. */
export async function documentForViewer(reader: Reader, userId: string, orgId: string, documentId: string) {
  const [document] = await reader.select(viewerDocumentColumns(userId, orgId)).from(documents)
    .where(and(eq(documents.id, documentId), visibleDocumentCondition(userId, orgId))).limit(1);
  return document ?? null;
}

/** A document as a route returns it (viewerDocumentColumns). */
export type ViewerDocument = NonNullable<Awaited<ReturnType<typeof documentForViewer>>>;

/**
 * The answer to a write, read in the write's own transaction: the caller
 * holds edit on the document there, so it is always theirs to see; if not,
 * the write rolls back as a 404.
 */
export async function viewerDocumentInTx(tx: Tx, userId: string, orgId: string, documentId: string): Promise<ViewerDocument> {
  const view = await documentForViewer(tx, userId, orgId, documentId);
  if (!view) throw notFound();
  return view;
}

/**
 * GET /api/drives/:id/tree's documents: those of the drive the caller can
 * see, by position, then title. The caller has checked they can view the
 * drive, so its folders and pages are theirs to see. Each carries its last
 * edit (`last_edited_at`, `last_edited_by`), the same columns
 * viewerDocumentColumns gives this viewer for the same documents (GET
 * /api/documents/:id, recent, favourites): the editor is an id the web names
 * through /api/members for ordinary people, and through org.defty_user_id for
 * Defty. Exported for its planning test (`.toSQL()`).
 */
export function driveTreeDocumentsQuery(userId: string, orgId: string, driveId: string, reader: Reader = db) {
  return reader.select({
    id: documents.id, kind: documents.kind, title: documents.title, icon: documents.icon, folder_id: documents.folder_id,
    parent_document_id: documents.parent_document_id, position: documents.position, updated_at: documents.updated_at,
    last_edited_at: documents.last_edited_at, last_edited_by: documents.last_edited_by,
  }).from(documents)
    .where(and(eq(documents.drive_id, driveId), visibleDocumentCondition(userId, orgId), visibleDocumentKindCondition()))
    .orderBy(asc(documents.position), asc(documents.title), asc(documents.id));
}

/**
 * A drive's folders and the documents the caller can see in it (they can
 * view the drive), read through `reader`: the route's snapshot.
 */
export async function driveTree(reader: Reader, userId: string, orgId: string, driveId: string) {
  const folders = await reader.select({ id: docFolders.id, parent_folder_id: docFolders.parent_folder_id, name: docFolders.name, position: docFolders.position })
    .from(docFolders)
    .where(and(eq(docFolders.org_id, orgId), eq(docFolders.drive_id, driveId), eq(docFolders.is_deleted, false)))
    .orderBy(asc(docFolders.position), asc(docFolders.name), asc(docFolders.id));
  return { folders, documents: await driveTreeDocumentsQuery(userId, orgId, driveId, reader) };
}

/**
 * A drive's trash, read through `reader` (the route's snapshot): its
 * documents deleted in the last TRASH_DAYS, newest first. A page deleted
 * together with its parent comes back with it, so it is folded into the
 * parent's row; a page deleted on its own earlier keeps its own row. So is
 * one deleted together with its folder (driveFolderTrash). The caller has
 * checked they can edit the drive.
 */
export async function driveTrash(reader: Reader, orgId: string, driveId: string) {
  const parent = alias(documents, 'trash_parent');
  return reader.select({
    id: documents.id, kind: documents.kind, title: documents.title, icon: documents.icon, folder_id: documents.folder_id,
    parent_document_id: documents.parent_document_id, deleted_at: documents.deleted_at, deleted_by: documents.deleted_by,
  }).from(documents)
    .where(and(
      eq(documents.org_id, orgId), eq(documents.drive_id, driveId), eq(documents.is_deleted, true), gte(documents.deleted_at, trashCutoff()),
      visibleDocumentKindCondition(),
      notExists(reader.select({ id: parent.id }).from(parent).where(and(
        eq(parent.id, documents.parent_document_id), eq(parent.is_deleted, true), eq(parent.deleted_at, documents.deleted_at),
      ))),
      notExists(reader.select({ id: docFolders.id }).from(docFolders).where(and(
        eq(docFolders.org_id, orgId), eq(docFolders.id, documents.folder_id), eq(docFolders.is_deleted, true), eq(docFolders.deleted_at, documents.deleted_at),
      ))),
    ))
    .orderBy(desc(documents.deleted_at), asc(documents.id));
}

/** GET /api/documents/recent: the 20 most recently edited documents the caller can see. Exported for its planning test. */
export function recentDocumentsQuery(userId: string, orgId: string) {
  return db.select(viewerDocumentColumns(userId, orgId)).from(documents)
    .where(and(visibleDocumentCondition(userId, orgId), visibleDocumentKindCondition()))
    .orderBy(desc(sql`COALESCE(${documents.last_edited_at}, ${documents.updated_at})`), asc(documents.id))
    .limit(20);
}

/**
 * GET /api/documents/shared ("Shared with me" on Drive Home): documents
 * shared with the caller, or with a chat they are in, that they can open
 * but whose drive they can't view, newest edit first, at most 200. Only
 * live grants count: the access check decides each row, so a document whose
 * share is removed (or whose chat they leave) is gone from the list at once,
 * and one in a drive they can view is in that drive instead. Exported for
 * its planning test.
 */
export function sharedDocumentsQuery(userId: string, orgId: string) {
  const sharedToMe = db.select({ id: documentShares.document_id }).from(documentShares).where(and(
    eq(documentShares.org_id, orgId),
    sql`(${documentShares.principal_type} = 'user' AND ${documentShares.principal_id} = ${userId}
      OR ${documentShares.principal_type} = 'space' AND EXISTS (SELECT 1 FROM space_members shared_seat
        WHERE shared_seat.space_id = ${documentShares.principal_id} AND shared_seat.user_id = ${userId}))`,
  ));
  return db.select(viewerDocumentColumns(userId, orgId)).from(documents)
    .where(and(
      inArray(documents.id, sharedToMe),
      visibleDocumentCondition(userId, orgId),
      sql`NOT ${visibleDriveIdSql(userId, orgId, sql`${documents.drive_id}`)}`,
    ))
    .orderBy(desc(sql`COALESCE(${documents.last_edited_at}, ${documents.updated_at})`), asc(documents.id))
    .limit(200);
}

/** GET /api/documents/favorites: the caller's starred documents they can still see, newest star first. Exported for its planning test. */
export function favoriteDocumentsQuery(userId: string, orgId: string) {
  return db.select({ ...viewerDocumentColumns(userId, orgId), favorited_at: docFavorites.created_at }).from(documents)
    .innerJoin(docFavorites, and(
      eq(docFavorites.org_id, orgId), eq(docFavorites.user_id, userId), eq(docFavorites.target_type, 'document'),
      eq(docFavorites.target_id, documents.id),
    ))
    .where(and(visibleDocumentCondition(userId, orgId), visibleDocumentKindCondition()))
    .orderBy(desc(docFavorites.created_at), asc(documents.id))
    .limit(200);
}

// Templates (M1). A template is a document (`is_template`) or one of the
// built-ins in @deft/doc-schema. Applying one only supplies `json` and a
// default title to createDocumentInTx, so the content is stored by the same
// create path as any new document (rule C2).

export type TemplateChoice = { builtin: BuiltInTemplateKey } | { document_id: string };

/**
 * The content and default title a template gives a new document, read in the
 * create's transaction. A template document the caller can't open (or that
 * doesn't exist, or is deleted) is a 404. Every block id is regenerated.
 */
export async function templateContentInTx(tx: Tx, userId: string, orgId: string, choice: TemplateChoice): Promise<{
  title: string; json: JSONContent; linkFileIds: string[];
}> {
  if ('builtin' in choice) {
    const template = BUILT_IN_TEMPLATES.find((candidate) => candidate.key === choice.builtin);
    if (!template) throw invalid('Unknown template');
    return { title: template.title, json: templateJson(template.key), linkFileIds: [] };
  }
  const [source] = await tx.select({ title: documents.title, kind: documents.kind, content_json: documents.content_json }).from(documents)
    .where(and(eq(documents.id, choice.document_id), visibleDocumentCondition(userId, orgId))).limit(1);
  if (!source) throw notFound();
  if (source.kind === 'spreadsheet') throw wrongKind('Spreadsheets cannot be used as rich-text templates');
  // The caller can view the source, so an image it still shows may be linked to the copy. An image the source
  // doesn't show now (removed, or never linked) or from another workspace becomes the "Image not available" placeholder.
  const fresh = withFreshBlockIds(source.content_json as JSONContent);
  const named = imageFileIds(fresh);
  const linked = named.length === 0 ? [] : (await tx.select({ file_id: documentAttachments.file_id }).from(documentAttachments)
    .where(and(eq(documentAttachments.org_id, orgId), eq(documentAttachments.document_id, choice.document_id),
      eq(documentAttachments.in_current, true), inArray(documentAttachments.file_id, named)))).map((row) => row.file_id);
  const json = replaceImagesExcept(fresh, new Set(linked));
  return { title: source.title, json, linkFileIds: linked };
}

/** Links the files a template copy keeps to the new document, in the create's transaction (F10: access follows a linking document). */
export async function linkTemplateFilesInTx(tx: Tx, orgId: string, userId: string, documentId: string, fileIds: string[]): Promise<void> {
  if (fileIds.length === 0) return;
  await tx.insert(documentAttachments).values(fileIds.map((fileId) => ({
    org_id: orgId, document_id: documentId, file_id: fileId, in_current: true, added_by: userId,
  }))).onConflictDoNothing();
}

/** The template documents listTemplates reads. Exported for its planning test (`.toSQL()`). */
export function templateDocumentsQuery(userId: string, orgId: string, reader: Reader = db) {
  return reader.select({
    id: documents.id, title: documents.title, drive_kind: drives.kind, drive_name: drives.name,
  }).from(documents)
    .innerJoin(drives, and(eq(drives.org_id, documents.org_id), eq(drives.id, documents.drive_id)))
    .where(and(
      eq(documents.is_template, true),
      eq(documents.kind, 'document'),
      visibleDocumentCondition(userId, orgId),
      sql`((${drives.kind} = 'open' AND ${visibleDriveIdSql(userId, orgId, sql`${drives.id}`)})
        OR (${drives.kind} = 'personal' AND ${drives.owner_user_id} = ${userId}))`,
    ))
    .orderBy(asc(documents.title), asc(documents.id));
}

/**
 * GET /api/document-templates: the built-in templates, the template
 * documents in open drives the caller can view, and those in the caller's own
 * My drive. Each template document is one the caller can open.
 */
export async function listTemplates(userId: string, orgId: string) {
  const rows = await templateDocumentsQuery(userId, orgId);
  return {
    builtin: BUILT_IN_TEMPLATES.map(({ key, title }) => ({ key, title })),
    workspace: rows.filter((row) => row.drive_kind === 'open').map((row) => ({ id: row.id, title: row.title, drive_name: row.drive_name })),
    personal: rows.filter((row) => row.drive_kind === 'personal').map((row) => ({ id: row.id, title: row.title })),
  };
}

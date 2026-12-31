// Files in drives (spec 5.5): a file uploaded into a drive or one of its
// folders, its versions, renaming, moving, the trash and deleting for good.
// The routes are routes/drive-files.ts; the bytes are streamed to and from
// the uploads volume by lib/drive-file-store.ts.
//
// Access. A drive file has no access of its own (no shares): its drive's
// role decides, read with driveAccess (lib/drive-locks.ts, the one access
// check in lib/document-access.ts), and for reading, a chat folder it sits
// under does too (driveFileRoleFor: the folder rule, as for a document). A
// chat folder gives reading (details, preview, download, and the versions at
// edit) and nothing else: every write below needs the drive role.
// - listing, reading details, previewing and downloading the current
//   version need view;
// - the version list and older versions need edit, and are never a guest's
//   (history is edit-only and never a guest's, as a document's: G2);
// - uploading, a new version, renaming, the trash and restoring need edit;
//   a move needs edit on both drives;
// - deleting for good (only from the trash) needs full.
// A frozen or deleted drive gives nobody anything, so its files are
// nobody's. What the caller can't see is a 404; a role too low is 403. Every
// byte read also goes through lib/attachment-access.ts's drive branch.
//
// Lock order (lib/drive-locks.ts): the actor (lockActorInTx), then the drive
// FOR UPDATE (both drives of a move, in id order), then the drive_files row
// FOR UPDATE, then files rows. A download takes the drive and the
// drive_files row FOR SHARE in the same order (authorizeAttachmentDownload).
//
// Audit: every write records its audit_log row in its own transaction, so
// it never commits without one. Downloads are logged by the route.
import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, gte, inArray, notExists, sql, type SQL } from 'drizzle-orm';
import { docFolders, drives, type DocRole } from '@deft/db/documents';
import { driveFileFavorites, driveFiles, driveFileVersions, type DriveFileRow } from '@deft/db/drive-files';
import { attachmentDerivatives, auditLog, files, orgMembers, users } from '@deft/db/schema';
import type { AttachmentProcessingResult } from './attachment-processor.js';
import { connectionGone } from './database-connection-errors.js';
import { db } from './db.js';
import { driveFileRoleFor, folderIdLinkVisibleSql, roleAtLeast, visibleDriveCondition, visibleDriveFileCondition } from './document-access.js';
import { driveFilesEnabled } from './drive-files-flag.js';
import { driveAccess, lockActorInTx, type DriveAccess, type DriveActor } from './drive-locks.js';
import { localFileStore } from './file-store.js';
import { logNumber } from './log-metadata.js';
import { fullWorkspaceViewSql, sharedSpacePeopleSql } from './people-visibility-sql.js';
import { escapeSearchLike } from './search-like.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Reader = Pick<typeof db, 'select' | 'execute'>;

/** How long a file stays in its drive's trash: the documents' TRASH_DAYS (lib/documents.ts). */
export const DRIVE_FILE_TRASH_DAYS = 30;
/** The most versions one file keeps. */
export const MAX_DRIVE_FILE_VERSIONS = 100;
/** The longest name, in characters (code points). */
export const MAX_DRIVE_FILE_NAME = 255;

/**
 * Previewed as an image on the file page (fetched as a blob of one of these
 * types and shown in <img>): raster images only, by the type detected from
 * the bytes. Never SVG or HTML. PDF is never previewed this way (orchestrator,
 * 7 Dec): neither a blob document on the app's origin nor a CSP-sandboxed one
 * (Chromium blocks the PDF viewer there) is acceptable, and hosted cells
 * serve the app and the API from one origin. A PDF shows in the PDF viewer
 * instead (lib/pdf-viewer-flag.ts), or as a download while that is off.
 */
export const IMAGE_PREVIEW_TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
/** Downloaded with their own Content-Type (always as an attachment); every other file is application/octet-stream. */
const TYPED_DOWNLOAD_TYPES: ReadonlySet<string> = new Set([...IMAGE_PREVIEW_TYPES, 'application/pdf']);

/** A refusal for the caller: routes answer `{ error: message, code }` with `status`. */
export class DriveFileRefusal extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 411 | 413 | 415, readonly code: string, message: string) { super(message); }
}

const notFound = (what: 'File' | 'Drive' | 'Folder' | 'Version' = 'File') => new DriveFileRefusal(404, 'NOT_FOUND', `${what} not found`);
const forbidden = (message: string) => new DriveFileRefusal(403, 'FORBIDDEN_ROLE', message);
const changedMeanwhile = () => new DriveFileRefusal(409, 'CONFLICT', 'The file changed while this ran; try again');

const trashCutoff = () => new Date(Date.now() - DRIVE_FILE_TRASH_DAYS * 24 * 60 * 60 * 1000);

// ---------------------------------------------------------------------------
// Names, keys and types

/**
 * A file name as stored and shown: NFC, without control or bidirectional
 * formatting characters (a name can't pretend to end in another extension),
 * with `/` and `\` replaced, trimmed. Null when nothing is left, it is `.` or
 * `..`, or it is longer than MAX_DRIVE_FILE_NAME characters.
 */
export function cleanDriveFileName(raw: string): string | null {
  // eslint-disable-next-line no-control-regex
  const name = raw.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/[\\/]/g, '_').trim();
  if (!name || name === '.' || name === '..' || [...name].length > MAX_DRIVE_FILE_NAME) return null;
  return name;
}

// Extensions a rename may not give a file it didn't already have: what the
// upload checks block or keep download-only by name (lib/attachment-
// processor.ts), so a renamed file never claims to be one.
const RENAME_REFUSED_EXTENSIONS = new Set(['.bat', '.cmd', '.com', '.dll', '.exe', '.msi', '.ps1', '.scr',
  '.docm', '.pptm', '.xlsm', '.xltm', '.html', '.htm', '.xhtml', '.svg', '.svgz']);

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot).toLowerCase();
}

/** Refuses a rename that gives `next` a blocked extension `current` doesn't already have (400). */
export function checkRenameExtension(current: string, next: string): void {
  const extension = extensionOf(next);
  if (RENAME_REFUSED_EXTENSIONS.has(extension) && extension !== extensionOf(current)) {
    throw new DriveFileRefusal(400, 'NAME_REFUSED', `A file can’t be renamed to ${extension}`);
  }
}

/** A new storage key for `name`: a random prefix and a short ASCII form of the name, as POST /api/upload makes them. */
export function driveFileStorageKey(name: string): string {
  const ascii = name.replace(/[^\w.-]/g, '_').slice(-80).replace(/^\.+/, '_');
  return `${randomUUID()}-${ascii || 'file'}`;
}

/** Blocked kinds stored for download only (never inline, served as application/octet-stream). */
const DOWNLOAD_ONLY_BLOCKS = new Set(['active_content', 'declared_type_mismatch']);

const REFUSED_MESSAGES: Record<string, string> = {
  unsafe_executable: 'Programs and scripts (.exe, .msi, .bat, .ps1 and the like) can’t be stored in Drive.',
  macro_enabled_document: 'Office files with macros (.docm, .xlsm, .pptm) can’t be stored in Drive. Save a copy without macros first.',
  legacy_compound_document: 'Older Office files (.doc, .xls, .ppt) can’t be stored in Drive yet. Save them as .docx, .xlsx or .pptx first.',
};

/**
 * What the upload checks (lib/attachment-processor.ts) mean for a drive:
 * executables, macro documents and old Office files are refused (415);
 * active content (HTML, SVG) and a file whose bytes don't match its declared
 * type are kept for download only: stored as `application/octet-stream`, so
 * nothing ever shows them inline or as their claimed type. Everything else is
 * stored as detected.
 */
export function driveFileProcessing(processing: AttachmentProcessingResult): AttachmentProcessingResult {
  if (processing.status !== 'blocked') return processing;
  if (processing.error && DOWNLOAD_ONLY_BLOCKS.has(processing.error)) {
    return { ...processing, detectedMimeType: 'application/octet-stream', kind: 'binary', status: 'ready', error: 'download_only', derivative: null };
  }
  throw new DriveFileRefusal(415, 'FILE_TYPE_REFUSED', REFUSED_MESSAGES[processing.error ?? ''] ?? 'This kind of file can’t be stored in Drive.');
}

export type DrivePreviewKind = 'image' | 'text' | 'csv' | 'none';

/** How the file page previews a version: a ready raster image by its detected type; text and CSV through their stored text; else none. */
export function drivePreviewKind(file: { detected_mime_type: string | null; processing_status: string; processing_error?: string | null },
  hasText: boolean): DrivePreviewKind {
  if (file.processing_status !== 'ready' || file.processing_error === 'download_only') return 'none';
  const type = file.detected_mime_type ?? '';
  if (IMAGE_PREVIEW_TYPES.has(type)) return 'image';
  if (!hasText) return 'none';
  return type === 'text/csv' || type === 'text/tab-separated-values' ? 'csv' : 'text';
}

/** The Content-Type a version is downloaded with (always as an attachment, with nosniff): its detected type for a ready image or PDF, else application/octet-stream. */
export function downloadContentType(file: { detected_mime_type: string | null; processing_status: string; processing_error: string | null }): string {
  const type = file.detected_mime_type ?? '';
  return file.processing_status === 'ready' && file.processing_error !== 'download_only' && TYPED_DOWNLOAD_TYPES.has(type)
    ? type : 'application/octet-stream';
}

// ---------------------------------------------------------------------------
// Reading

const hasTextSql = sql<boolean>`EXISTS (SELECT 1 FROM ${attachmentDerivatives}
  WHERE ${attachmentDerivatives.org_id} = ${files.org_id} AND ${attachmentDerivatives.file_id} = ${files.id} AND ${attachmentDerivatives.kind} = 'text')`;

/** The columns a drive file is answered with: the drive_files row and its current version's files row. */
function driveFileColumns() {
  return {
    id: driveFiles.id, drive_id: driveFiles.drive_id,
    // A folder that is no longer live counts for nothing: the file shows at the drive root.
    folder_id: sql<string | null>`CASE WHEN EXISTS (SELECT 1 FROM ${docFolders} WHERE ${docFolders.org_id} = ${driveFiles.org_id}
      AND ${docFolders.drive_id} = ${driveFiles.drive_id} AND ${docFolders.id} = ${driveFiles.folder_id} AND ${docFolders.is_deleted} = false)
      THEN ${driveFiles.folder_id} END`,
    name: driveFiles.name, version_count: driveFiles.version_count,
    created_by: driveFiles.created_by, created_at: driveFiles.created_at,
    updated_by: driveFiles.updated_by, updated_at: driveFiles.updated_at,
    current_file_id: driveFiles.current_file_id,
    size_bytes: files.size_bytes, mime_type: files.detected_mime_type, kind: files.attachment_kind,
    processing_status: files.processing_status, processing_error: files.processing_error,
    has_text: hasTextSql,
  };
}

type DriveFileColumns = { [K in keyof ReturnType<typeof driveFileColumns>]: unknown };

/** A drive file as the API answers it. */
export function driveFileShape(row: {
  id: string; drive_id: string; folder_id: string | null; name: string; version_count: number;
  created_by: string | null; created_at: Date; updated_by: string | null; updated_at: Date;
  size_bytes: number; mime_type: string | null; kind: string; processing_status: string; processing_error: string | null; has_text: boolean;
}) {
  return {
    id: row.id, drive_id: row.drive_id, folder_id: row.folder_id, name: row.name,
    size_bytes: row.size_bytes, mime_type: row.mime_type ?? 'application/octet-stream', kind: row.kind,
    version_count: row.version_count,
    preview: drivePreviewKind({ detected_mime_type: row.mime_type, processing_status: row.processing_status, processing_error: row.processing_error },
      row.has_text === true),
    download_only: row.processing_error === 'download_only',
    created_by: row.created_by, created_at: row.created_at.toISOString(),
    updated_by: row.updated_by, updated_at: row.updated_at.toISOString(),
  };
}
export type DriveFileShape = ReturnType<typeof driveFileShape>;

function shapeRow(row: Record<keyof DriveFileColumns, unknown>): DriveFileShape {
  return driveFileShape(row as Parameters<typeof driveFileShape>[0]);
}

/** The live files of `driveId`, by name: the caller has checked they can view it. Exported for its test (`.toSQL()`). */
export function driveFilesQuery(orgId: string, driveId: string, reader: Reader = db) {
  return reader.select(driveFileColumns()).from(driveFiles)
    .innerJoin(files, and(eq(files.org_id, driveFiles.org_id), eq(files.id, driveFiles.current_file_id)))
    .where(and(eq(driveFiles.org_id, orgId), eq(driveFiles.drive_id, driveId), eq(driveFiles.is_deleted, false)))
    .orderBy(asc(driveFiles.name), asc(driveFiles.id));
}

/**
 * The live files of `driveId` that `where` (an SQL condition over
 * `drive_files`) keeps, by name, in the list shape: a chat folder's tree
 * (lib/chat-folder-links.ts) passes its subtree and the access check.
 */
export async function driveFilesWhere(reader: Reader, orgId: string, driveId: string, where: SQL): Promise<DriveFileShape[]> {
  return (await driveFilesWhereQuery(reader, orgId, driveId, where)).map(shapeRow);
}

/** The statement driveFilesWhere runs. Exported for its planning test. */
export function driveFilesWhereQuery(reader: Reader, orgId: string, driveId: string, where: SQL) {
  return reader.select(driveFileColumns()).from(driveFiles)
    .innerJoin(files, and(eq(files.org_id, driveFiles.org_id), eq(files.id, driveFiles.current_file_id)))
    .where(and(eq(driveFiles.org_id, orgId), eq(driveFiles.drive_id, driveId), eq(driveFiles.is_deleted, false), where))
    .orderBy(asc(driveFiles.name), asc(driveFiles.id));
}

/** The live files of a drive the caller can view, through `reader` (the route's snapshot); null when they can't. */
export async function listDriveFiles(reader: Reader, actor: DriveActor, driveId: string): Promise<DriveFileShape[] | null> {
  const access = await driveAccess(reader, actor, driveId);
  if (!access || !roleAtLeast(access.role, 'view')) return null;
  return (await driveFilesQuery(actor.org_id, access.drive.id, reader)).map(shapeRow);
}

/**
 * The drives the caller can view, as a subquery for `drive_id IN (...)`: the
 * same rule as driveAccess (visibleDriveCondition), worked out once for the
 * statement rather than once per file.
 */
function viewableDriveIds(actor: DriveActor, reader: Reader) {
  return reader.select({ id: drives.id }).from(drives).where(visibleDriveCondition(actor.id, actor.org_id));
}

/** Drive Home's recent files: the 20 most recently changed live files in drives the caller can view. Exported for its planning test. */
export function recentDriveFilesQuery(actor: DriveActor, reader: Reader = db) {
  return reader.select(driveFileColumns()).from(driveFiles)
    .innerJoin(files, and(eq(files.org_id, driveFiles.org_id), eq(files.id, driveFiles.current_file_id)))
    .where(and(eq(driveFiles.org_id, actor.org_id), eq(driveFiles.is_deleted, false),
      inArray(driveFiles.drive_id, viewableDriveIds(actor, reader))))
    .orderBy(desc(driveFiles.updated_at), asc(driveFiles.id))
    .limit(20);
}

/**
 * The caller's starred files they can still view (live, in a drive they can
 * view), newest star first, at most 200. A star gives no access: a file whose
 * drive they lost is left out, and back once they regain it. Exported for
 * its planning test.
 */
export function favoriteDriveFilesQuery(actor: DriveActor, reader: Reader = db) {
  return reader.select({ ...driveFileColumns(), favorited_at: driveFileFavorites.created_at }).from(driveFiles)
    .innerJoin(files, and(eq(files.org_id, driveFiles.org_id), eq(files.id, driveFiles.current_file_id)))
    .innerJoin(driveFileFavorites, and(eq(driveFileFavorites.org_id, actor.org_id), eq(driveFileFavorites.user_id, actor.id),
      eq(driveFileFavorites.drive_file_id, driveFiles.id)))
    .where(and(eq(driveFiles.org_id, actor.org_id), eq(driveFiles.is_deleted, false),
      inArray(driveFiles.drive_id, viewableDriveIds(actor, reader))))
    .orderBy(desc(driveFileFavorites.created_at), asc(driveFiles.id))
    .limit(200);
}

export async function listRecentDriveFiles(reader: Reader, actor: DriveActor): Promise<DriveFileShape[]> {
  return (await recentDriveFilesQuery(actor, reader)).map(shapeRow);
}

export async function listFavoriteDriveFiles(reader: Reader, actor: DriveActor): Promise<Array<DriveFileShape & { favorited_at: string }>> {
  return (await favoriteDriveFilesQuery(actor, reader)).map(({ favorited_at, ...row }) => ({ ...shapeRow(row), favorited_at: favorited_at.toISOString() }));
}

/** The files group of GET /api/search lists at most this many. */
export const DRIVE_FILE_SEARCH_LIMIT = 5;

/** A pattern for PostgreSQL's `~*`: the words of `text` as themselves, with spaces, `.`, `_` or `-` between them. */
function wordsPattern(text: string): string | null {
  const words = text.split(/\s+/);
  return words.length < 2 ? null : words.map((word) => word.replace(/[^\p{L}\p{N}\s]/gu, '\\$&')).join('[\\s._-]+');
}

/**
 * The ids of the files whose name holds `q` and that the caller can open
 * (visibleDriveFileCondition: their drive's role, or a chat folder the file
 * sits under), names that begin with it first, then the most recently
 * changed. Case is ignored, and `%`, `_` and `\` match themselves; where `q`
 * has a space the name may have `.`, `_` or `-` instead ("final v2" finds
 * report-final_v2.pdf). Null for a `q` no name can hold. Exported for its
 * planning test.
 */
export function searchDriveFilesQuery(actor: DriveActor, q: string, reader: Reader = db) {
  const text = q.normalize('NFC').trim();
  if (!text || [...text].length > MAX_DRIVE_FILE_NAME) return null;
  const like = escapeSearchLike(text);
  const words = wordsPattern(text);
  const holds = words === null ? sql`${driveFiles.name} ILIKE ${`%${like}%`}` : sql`${driveFiles.name} ~* ${words}`;
  const begins = words === null ? sql`${driveFiles.name} ILIKE ${`${like}%`}` : sql`${driveFiles.name} ~* ${`^${words}`}`;
  return reader.select({ id: driveFiles.id }).from(driveFiles)
    .where(and(eq(driveFiles.org_id, actor.org_id), holds, visibleDriveFileCondition(actor.id, actor.org_id)))
    .orderBy(sql`(${begins}) DESC`, desc(driveFiles.updated_at), asc(driveFiles.id))
    .limit(DRIVE_FILE_SEARCH_LIMIT);
}

/**
 * The files `ids` that the caller can open, as search names them: with the
 * folder they are in, and the drive only for someone who can view it (as
 * driveFileForViewer answers). Another person's personal drive carries its
 * owner's name when the people rule lets the caller see them. It asks the
 * access rule itself, so a file moved or lost since `ids` was read gives no
 * name away. Exported for its planning test.
 */
export function namedDriveFilesQuery(actor: DriveActor, ids: string[], reader: Reader = db) {
  const ownerSeen = sql`(${fullWorkspaceViewSql(actor.id, sql`${actor.org_id}`)}
    OR ${drives.owner_user_id} IN (${sharedSpacePeopleSql({ orgId: actor.org_id, userId: actor.id })}))`;
  return reader.select({
    id: driveFiles.id, name: driveFiles.name, updated_at: driveFiles.updated_at, mime_type: files.detected_mime_type,
    drive_viewed: sql<boolean>`${driveFiles.drive_id} IN (${viewableDriveIds(actor, reader)})`,
    drive_name: drives.name, drive_kind: drives.kind, drive_owner: drives.owner_user_id,
    owner_name: sql<string | null>`CASE WHEN ${drives.kind} = 'personal' AND ${ownerSeen} THEN ${users.name} END`,
    folder_name: docFolders.name,
  }).from(driveFiles)
    .innerJoin(files, and(eq(files.org_id, driveFiles.org_id), eq(files.id, driveFiles.current_file_id)))
    .innerJoin(drives, and(eq(drives.org_id, driveFiles.org_id), eq(drives.id, driveFiles.drive_id)))
    .leftJoin(docFolders, and(eq(docFolders.org_id, driveFiles.org_id), eq(docFolders.drive_id, driveFiles.drive_id),
      eq(docFolders.id, driveFiles.folder_id), eq(docFolders.is_deleted, false)))
    .leftJoin(users, eq(users.id, drives.owner_user_id))
    .where(and(eq(driveFiles.org_id, actor.org_id), inArray(driveFiles.id, ids), visibleDriveFileCondition(actor.id, actor.org_id)));
}

/** A file as search lists it: `drive` is null for someone who reaches it only through a chat's folder. */
export type DriveFileHit = {
  id: string; name: string; mime_type: string; updated_at: string; url: string; folder_name: string | null;
  drive: { name: string; kind: string; is_mine: boolean; owner_name: string | null } | null;
};

/** The files group of GET /api/search. Empty while files in drives are switched off. */
export async function searchDriveFiles(actor: DriveActor, q: string): Promise<DriveFileHit[]> {
  const ids = driveFilesEnabled() ? ((await searchDriveFilesQuery(actor, q)) ?? []).map((row) => row.id) : [];
  if (ids.length === 0) return [];
  const rows = await namedDriveFilesQuery(actor, ids);
  return rows.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id)).map((row) => {
    const isMine = row.drive_kind === 'personal' && row.drive_owner === actor.id;
    return {
      id: row.id, name: row.name, mime_type: row.mime_type ?? 'application/octet-stream', updated_at: row.updated_at.toISOString(),
      url: `/f/${row.id}`, folder_name: row.folder_name,
      drive: row.drive_viewed === true
        ? { name: row.drive_name, kind: row.drive_kind, is_mine: isMine, owner_name: isMine ? null : row.owner_name }
        : null,
    };
  });
}

/**
 * Stars a live file the caller can view; false when they can't see it, so the
 * route answers 404 as for any other file. A second star keeps one row but
 * moves it to now, to the top of Favourites: the list holds the newest 200, so
 * a client that can't find an older star in it can star it again and see it.
 * The access check and the insert run under the write lock order (the actor,
 * the drive, then the file), so a move or trash that commits meanwhile is seen
 * (409 for a move, 404 for a trash) and no star is stored on a file the caller
 * can no longer view.
 */
export async function starDriveFile(actor: DriveActor, fileId: string): Promise<boolean> {
  try {
    await db.transaction(async (tx) => {
      const { file } = await lockDriveFileInTx(tx, actor, fileId, 'view');
      await tx.insert(driveFileFavorites)
        .values({ org_id: actor.org_id, user_id: actor.id, drive_file_id: file.id })
        .onConflictDoUpdate({ target: [driveFileFavorites.user_id, driveFileFavorites.drive_file_id], set: { created_at: sql`now()` } });
    });
    return true;
  } catch (error) {
    if (error instanceof DriveFileRefusal && error.status === 404) return false;
    throw error;
  }
}

/** Removes only the caller's own star on the file, whatever they can see now. */
export async function unstarDriveFile(actor: DriveActor, fileId: string): Promise<void> {
  await db.delete(driveFileFavorites).where(and(eq(driveFileFavorites.org_id, actor.org_id), eq(driveFileFavorites.user_id, actor.id),
    eq(driveFileFavorites.drive_file_id, fileId)));
}

/**
 * A drive's trash: files deleted in the last DRIVE_FILE_TRASH_DAYS, newest
 * first; null unless the caller can edit the drive. One deleted together
 * with its folder is in the folder's row (lib/documents.ts driveFolderTrash).
 */
export async function listDriveFileTrash(reader: Reader, actor: DriveActor, driveId: string) {
  const access = await driveAccess(reader, actor, driveId);
  if (!access || !roleAtLeast(access.role, 'edit')) return null;
  const rows = await reader.select({
    id: driveFiles.id, name: driveFiles.name, size_bytes: files.size_bytes, mime_type: files.detected_mime_type,
    deleted_at: driveFiles.deleted_at, deleted_by: driveFiles.deleted_by,
  }).from(driveFiles)
    .innerJoin(files, and(eq(files.org_id, driveFiles.org_id), eq(files.id, driveFiles.current_file_id)))
    .where(and(eq(driveFiles.org_id, actor.org_id), eq(driveFiles.drive_id, access.drive.id), eq(driveFiles.is_deleted, true),
      gte(driveFiles.deleted_at, trashCutoff()),
      notExists(reader.select({ id: docFolders.id }).from(docFolders).where(and(
        eq(docFolders.org_id, actor.org_id), eq(docFolders.id, driveFiles.folder_id), eq(docFolders.is_deleted, true), eq(docFolders.deleted_at, driveFiles.deleted_at),
      )))))
    .orderBy(desc(driveFiles.deleted_at), asc(driveFiles.id));
  return { rows, canDeleteForever: roleAtLeast(access.role, 'full') };
}

/** A live drive file of the caller's workspace (no access decided), or null. */
async function liveDriveFile(reader: Reader, orgId: string, fileId: string, deleted = false) {
  const [row] = await reader.select().from(driveFiles)
    .where(and(eq(driveFiles.id, fileId), eq(driveFiles.org_id, orgId), eq(driveFiles.is_deleted, deleted))).limit(1);
  return row ?? null;
}

/**
 * A live drive file the caller can view, with their role on it (their drive
 * role, or a chat folder it sits under: driveFileRoleFor), their drive role
 * alone (what writes need), its drive and the folders above it, top first;
 * null when they can't see it. Someone who reaches it only through a chat
 * folder isn't told the drive's name (null) nor the folders above the
 * linked one.
 */
export async function driveFileForViewer(reader: Reader, actor: DriveActor, fileId: string) {
  const file = await liveDriveFile(reader, actor.org_id, fileId);
  if (!file) return null;
  const access = await driveAccess(reader, actor, file.drive_id);
  if (!access) return null;
  const role = await driveFileRoleFor(actor.id, actor.org_id, file.id, reader);
  if (!roleAtLeast(role, 'view')) return null;
  const [row] = await reader.select(driveFileColumns()).from(driveFiles)
    .innerJoin(files, and(eq(files.org_id, driveFiles.org_id), eq(files.id, driveFiles.current_file_id)))
    .where(and(eq(driveFiles.org_id, actor.org_id), eq(driveFiles.id, file.id), eq(driveFiles.is_deleted, false))).limit(1);
  if (!row) return null;
  const shape = shapeRow(row);
  const driveRole = roleAtLeast(access.role, 'view') ? access.role : null;
  let folders = shape.folder_id ? await folderPath(reader, actor.org_id, access.drive.id, shape.folder_id) : [];
  if (!driveRole && folders.length > 0) {
    // From the outermost folder on the path a chat folder of theirs reaches.
    const { rows: linked } = await reader.execute<{ id: string }>(sql`SELECT f.id
      FROM unnest(${sql.param(folders.map((folder) => folder.id))}::text[]) AS f(id)
      WHERE ${folderIdLinkVisibleSql(actor.id, actor.org_id, sql.raw('f.id'), 'view')}`);
    const linkedIds = new Set(linked.map((row) => row.id));
    const top = folders.findIndex((folder) => linkedIds.has(folder.id));
    folders = folders.slice(top >= 0 ? top : folders.length);
  }
  return {
    file: shape,
    role: role!,
    driveRole,
    currentFileId: file.current_file_id,
    // Someone who reaches the file only through a chat's folder gets the drive's id (the folder's address) but not
    // its name or kind, as GET /api/documents/:id answers them.
    drive: { id: access.drive.id, name: driveRole ? access.drive.name : null, kind: driveRole ? access.drive.kind : null },
    folders,
  };
}

/** The live folders from the drive root down to `folderId`. */
async function folderPath(reader: Reader, orgId: string, driveId: string, folderId: string): Promise<Array<{ id: string; name: string }>> {
  const result = await reader.execute(sql`WITH RECURSIVE chain AS (
      SELECT f.id, f.parent_folder_id, f.name, 0 AS depth, ARRAY[f.id] AS visited FROM doc_folders f
        WHERE f.id = ${folderId} AND f.org_id = ${orgId} AND f.drive_id = ${driveId} AND f.is_deleted = false
      UNION ALL
      SELECT p.id, p.parent_folder_id, p.name, chain.depth + 1, chain.visited || p.id FROM doc_folders p
        JOIN chain ON p.id = chain.parent_folder_id
        WHERE p.org_id = ${orgId} AND p.drive_id = ${driveId} AND p.is_deleted = false AND NOT p.id = ANY(chain.visited) AND chain.depth < 64
    )
    SELECT id, name FROM chain ORDER BY depth DESC`);
  return (result.rows as Array<{ id: string; name: string }>).map((row) => ({ id: row.id, name: row.name }));
}

/** A version of a live drive file, through `reader`: its files row and number; null when it isn't one. */
export async function driveFileVersion(reader: Reader, orgId: string, fileId: string, versionId: string) {
  const [row] = await reader.select({ version: driveFileVersions, file: files }).from(driveFileVersions)
    .innerJoin(files, and(eq(files.org_id, driveFileVersions.org_id), eq(files.id, driveFileVersions.file_id)))
    .where(and(eq(driveFileVersions.org_id, orgId), eq(driveFileVersions.drive_file_id, fileId), eq(driveFileVersions.id, versionId)))
    .limit(1);
  return row ?? null;
}

/** True when the caller is a guest of their workspace. */
export async function isGuestActor(reader: Reader, actor: DriveActor): Promise<boolean> {
  const [member] = await reader.select({ role: orgMembers.role }).from(orgMembers)
    .where(and(eq(orgMembers.org_id, actor.org_id), eq(orgMembers.user_id, actor.id))).limit(1);
  return member?.role === 'guest';
}

/** Whether the caller may see a file's versions: edit on its drive, and not a guest. */
export async function canSeeDriveFileHistory(reader: Reader, actor: DriveActor, role: DocRole): Promise<boolean> {
  return roleAtLeast(role, 'edit') && !(await isGuestActor(reader, actor));
}

/** The versions of a drive file, newest first, for an editor who isn't a guest; null when they can't see the file, 'forbidden' otherwise. */
export async function listDriveFileVersions(reader: Reader, actor: DriveActor, fileId: string) {
  const viewer = await driveFileForViewer(reader, actor, fileId);
  if (!viewer) return null;
  if (!(await canSeeDriveFileHistory(reader, actor, viewer.role))) return 'forbidden' as const;
  const rows = await reader.select({
    id: driveFileVersions.id, version_number: driveFileVersions.version_number, created_by: driveFileVersions.created_by,
    created_at: driveFileVersions.created_at, file_id: files.id, size_bytes: files.size_bytes, mime_type: files.detected_mime_type,
  }).from(driveFileVersions)
    .innerJoin(files, and(eq(files.org_id, driveFileVersions.org_id), eq(files.id, driveFileVersions.file_id)))
    .where(and(eq(driveFileVersions.org_id, actor.org_id), eq(driveFileVersions.drive_file_id, fileId)))
    .orderBy(desc(driveFileVersions.version_number));
  return rows.map((row) => ({
    id: row.id, version_number: row.version_number, created_by: row.created_by, created_at: row.created_at.toISOString(),
    size_bytes: row.size_bytes, mime_type: row.mime_type ?? 'application/octet-stream', current: row.file_id === viewer.currentFileId,
  }));
}

// ---------------------------------------------------------------------------
// Writing

/** What an upload stored and found: the bytes (lib/drive-file-store.ts) and their checks (driveFileProcessing). */
export type StoredUpload = {
  storageKey: string; size: number; declaredMimeType: string; processing: AttachmentProcessingResult;
};

async function audit(tx: Tx, actor: DriveActor, action: string, entityId: string, metadata: Record<string, unknown>,
  before: Record<string, unknown> | null = null, after: Record<string, unknown> | null = null): Promise<void> {
  await tx.insert(auditLog).values({
    org_id: actor.org_id, actor_type: 'user', actor_id: actor.id, action, entity_type: 'drive_file', entity_id: entityId,
    before_state: before, after_state: after, metadata,
  });
}

/** Locks the drive FOR UPDATE (after the actor) and requires `min` on it: 404 when the caller can't view it. */
async function lockDriveInTx(tx: Tx, actor: DriveActor, driveId: string, min: DocRole): Promise<DriveAccess> {
  const access = await driveAccess(tx, actor, driveId, true);
  if (!access || access.role === null) throw notFound('Drive');
  if (!roleAtLeast(access.role, min)) throw forbidden(min === 'full' ? 'You need full access to this drive' : 'You need edit access to this drive');
  return access;
}

async function requireLiveFolder(reader: Reader, orgId: string, driveId: string, folderId: string): Promise<void> {
  const [row] = await reader.select({ id: docFolders.id }).from(docFolders).where(and(
    eq(docFolders.id, folderId), eq(docFolders.org_id, orgId), eq(docFolders.drive_id, driveId), eq(docFolders.is_deleted, false),
  )).limit(1);
  if (!row) throw new DriveFileRefusal(400, 'FOLDER_NOT_IN_DRIVE', 'That folder isn’t in this drive');
}

/**
 * Before reading an upload's body: the caller can edit the drive and the
 * folder is live in it (no locks; the write checks again under them).
 */
export async function precheckUpload(actor: DriveActor, driveId: string, folderId: string | null): Promise<void> {
  const access = await driveAccess(db, actor, driveId);
  if (!access || access.role === null) throw notFound('Drive');
  if (!roleAtLeast(access.role, 'edit')) throw forbidden('You need edit access to this drive');
  if (folderId) await requireLiveFolder(db, actor.org_id, access.drive.id, folderId);
}

/** Before reading a new version's body: the file is live and the caller can edit its drive. */
export async function precheckNewVersion(actor: DriveActor, fileId: string): Promise<void> {
  const file = await liveDriveFile(db, actor.org_id, fileId);
  if (!file) throw notFound();
  const access = await driveAccess(db, actor, file.drive_id);
  if (!access || access.role === null) throw notFound();
  if (!roleAtLeast(access.role, 'edit')) throw forbidden('You need edit access to this drive');
  if (file.version_count >= MAX_DRIVE_FILE_VERSIONS) throw tooManyVersions();
}

const tooManyVersions = () => new DriveFileRefusal(409, 'TOO_MANY_VERSIONS', `A file keeps at most ${MAX_DRIVE_FILE_VERSIONS} versions. Upload it as a new file instead.`);

/** Inserts the files row (and its text) of an upload, in the write's transaction, after its locks. */
async function insertStoredFile(tx: Tx, actor: DriveActor, name: string, upload: StoredUpload) {
  const p = upload.processing;
  const [row] = await tx.insert(files).values({
    org_id: actor.org_id, uploaded_by: actor.id, filename: name, mime_type: upload.declaredMimeType || 'application/octet-stream',
    size_bytes: upload.size, storage_key: upload.storageKey, detected_mime_type: p.detectedMimeType, attachment_kind: p.kind,
    content_sha256: p.contentSha256, processing_status: p.status, processing_error: p.error, processed_at: new Date(),
    staged_expires_at: null, task_id: null, message_id: null,
  }).returning();
  if (!row) throw new Error('File insert returned no row');
  if (p.derivative) {
    await tx.insert(attachmentDerivatives).values({
      org_id: actor.org_id, file_id: row.id, kind: p.derivative.kind, mime_type: p.derivative.mimeType,
      content: p.derivative.content, size_bytes: p.derivative.sizeBytes, metadata: p.derivative.metadata,
    });
  }
  return row;
}

async function shapeInTx(tx: Tx, orgId: string, fileId: string): Promise<DriveFileShape> {
  const [row] = await driveFilesQueryById(tx, orgId, fileId);
  if (!row) throw notFound();
  return shapeRow(row);
}

function driveFilesQueryById(reader: Reader, orgId: string, fileId: string) {
  return reader.select(driveFileColumns()).from(driveFiles)
    .innerJoin(files, and(eq(files.org_id, driveFiles.org_id), eq(files.id, driveFiles.current_file_id)))
    .where(and(eq(driveFiles.org_id, orgId), eq(driveFiles.id, fileId))).limit(1);
}

/** A new file in `driveId` (edit on it), at the root or in `folderId`. The bytes are already stored. */
export async function createDriveFile(actor: DriveActor, input: { driveId: string; folderId: string | null; name: string; upload: StoredUpload }): Promise<DriveFileShape> {
  return db.transaction(async (tx) => {
    await lockActorInTx(tx, actor);
    const access = await lockDriveInTx(tx, actor, input.driveId, 'edit');
    if (input.folderId) await requireLiveFolder(tx, actor.org_id, access.drive.id, input.folderId);
    const stored = await insertStoredFile(tx, actor, input.name, input.upload);
    const id = randomUUID();
    await tx.insert(driveFiles).values({
      id, org_id: actor.org_id, drive_id: access.drive.id, folder_id: input.folderId, name: input.name,
      current_file_id: stored.id, version_count: 1, created_by: actor.id, updated_by: actor.id,
    });
    await tx.insert(driveFileVersions).values({
      org_id: actor.org_id, drive_file_id: id, file_id: stored.id, version_number: 1, created_by: actor.id,
    });
    await audit(tx, actor, 'drive_file.upload', id, {
      drive_id: access.drive.id, folder_id: input.folderId, name: input.name, size_bytes: input.upload.size, version: 1,
    });
    return shapeInTx(tx, actor.org_id, id);
  });
}

/**
 * The drive_files row locked for a change, in the lock order: the actor,
 * its drive (with `min`), then the row. `deleted` picks a file in the trash.
 */
async function lockDriveFileInTx(tx: Tx, actor: DriveActor, fileId: string, min: DocRole, deleted = false): Promise<{ file: DriveFileRow; access: DriveAccess }> {
  const before = await liveDriveFile(tx, actor.org_id, fileId, deleted);
  if (!before) throw notFound();
  await lockActorInTx(tx, actor);
  const access = await driveAccess(tx, actor, before.drive_id, true);
  if (!access || access.role === null) throw notFound();
  if (!roleAtLeast(access.role, min)) throw forbidden(min === 'full' ? 'You need full access to this drive' : 'You need edit access to this drive');
  const [file] = await tx.select().from(driveFiles)
    .where(and(eq(driveFiles.id, fileId), eq(driveFiles.org_id, actor.org_id), eq(driveFiles.is_deleted, deleted))).for('update');
  if (!file) throw notFound();
  if (file.drive_id !== access.drive.id) throw changedMeanwhile();
  return { file, access };
}

/** Replaces a file with a new version (edit on its drive); every older version is kept. */
export async function addDriveFileVersion(actor: DriveActor, fileId: string, upload: StoredUpload): Promise<DriveFileShape> {
  return db.transaction(async (tx) => {
    const { file } = await lockDriveFileInTx(tx, actor, fileId, 'edit');
    if (file.version_count >= MAX_DRIVE_FILE_VERSIONS) throw tooManyVersions();
    const stored = await insertStoredFile(tx, actor, file.name, upload);
    const versionNumber = file.version_count + 1;
    await tx.insert(driveFileVersions).values({
      org_id: actor.org_id, drive_file_id: file.id, file_id: stored.id, version_number: versionNumber, created_by: actor.id,
    });
    await tx.update(driveFiles).set({ current_file_id: stored.id, version_count: versionNumber, updated_by: actor.id, updated_at: new Date() })
      .where(eq(driveFiles.id, file.id));
    await audit(tx, actor, 'drive_file.version', file.id, { drive_id: file.drive_id, version: versionNumber, size_bytes: upload.size });
    return shapeInTx(tx, actor.org_id, file.id);
  });
}

/**
 * Renames and/or moves a file (edit on its drive; a move also needs edit on
 * the target drive, both drives locked in id order). `folderId` null is the
 * drive root; a move to another drive without a folder lands at its root.
 */
export async function updateDriveFile(actor: DriveActor, fileId: string, patch: { name?: string; driveId?: string; folderId?: string | null }): Promise<DriveFileShape> {
  return db.transaction(async (tx) => {
    const before = await liveDriveFile(tx, actor.org_id, fileId);
    if (!before) throw notFound();
    const toDriveId = patch.driveId ?? before.drive_id;
    await lockActorInTx(tx, actor);
    const access = new Map<string, DriveAccess | null>();
    for (const id of [...new Set([before.drive_id, toDriveId])].sort()) access.set(id, await driveAccess(tx, actor, id, true));
    const source = access.get(before.drive_id);
    if (!source || source.role === null) throw notFound();
    if (!roleAtLeast(source.role, 'edit')) throw forbidden('You need edit access to the drive the file is in');
    const target = access.get(toDriveId);
    if (!target || target.role === null) throw notFound('Drive');
    if (!roleAtLeast(target.role, 'edit')) throw forbidden('You need edit access to this drive');
    const [file] = await tx.select().from(driveFiles)
      .where(and(eq(driveFiles.id, fileId), eq(driveFiles.org_id, actor.org_id), eq(driveFiles.is_deleted, false))).for('update');
    if (!file) throw notFound();
    if (file.drive_id !== before.drive_id) throw changedMeanwhile();
    const moving = patch.driveId !== undefined || patch.folderId !== undefined;
    const folderId = patch.folderId !== undefined ? patch.folderId : toDriveId === file.drive_id ? file.folder_id : null;
    if (moving && folderId) await requireLiveFolder(tx, actor.org_id, toDriveId, folderId);
    const set: Partial<typeof driveFiles.$inferInsert> = { updated_at: new Date(), updated_by: actor.id };
    if (patch.name !== undefined && patch.name !== file.name) {
      checkRenameExtension(file.name, patch.name);
      set.name = patch.name;
    }
    if (moving) { set.drive_id = toDriveId; set.folder_id = folderId; }
    await tx.update(driveFiles).set(set).where(eq(driveFiles.id, file.id));
    if (set.name !== undefined) {
      await audit(tx, actor, 'drive_file.rename', file.id, { drive_id: file.drive_id }, { name: file.name }, { name: set.name });
    }
    if (moving && (toDriveId !== file.drive_id || folderId !== file.folder_id)) {
      await audit(tx, actor, 'drive_file.move', file.id, { name: set.name ?? file.name },
        { drive_id: file.drive_id, folder_id: file.folder_id }, { drive_id: toDriveId, folder_id: folderId });
    }
    return shapeInTx(tx, actor.org_id, file.id);
  });
}

/** Moves a file to its drive's trash (edit on the drive). */
export async function trashDriveFile(actor: DriveActor, fileId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const { file } = await lockDriveFileInTx(tx, actor, fileId, 'edit');
    await tx.update(driveFiles).set({ is_deleted: true, deleted_at: sql`now()`, deleted_by: actor.id, updated_at: new Date() })
      .where(eq(driveFiles.id, file.id));
    await audit(tx, actor, 'drive_file.trash', file.id, { drive_id: file.drive_id, name: file.name });
  });
}

/** Brings a file back from the trash (edit on the drive), within DRIVE_FILE_TRASH_DAYS; to the drive root when its folder is gone. */
export async function restoreDriveFile(actor: DriveActor, fileId: string): Promise<DriveFileShape> {
  return db.transaction(async (tx) => {
    const { file } = await lockDriveFileInTx(tx, actor, fileId, 'edit', true);
    if (!file.deleted_at || file.deleted_at < trashCutoff()) throw notFound();
    let folderId = file.folder_id;
    if (folderId) {
      const [folder] = await tx.select({ id: docFolders.id }).from(docFolders).where(and(
        eq(docFolders.id, folderId), eq(docFolders.org_id, actor.org_id), eq(docFolders.drive_id, file.drive_id), eq(docFolders.is_deleted, false),
      )).limit(1);
      if (!folder) folderId = null;
    }
    await tx.update(driveFiles).set({ is_deleted: false, deleted_at: null, deleted_by: null, folder_id: folderId, updated_at: new Date() })
      .where(eq(driveFiles.id, file.id));
    await audit(tx, actor, 'drive_file.restore', file.id, { drive_id: file.drive_id, name: file.name });
    return shapeInTx(tx, actor.org_id, file.id);
  });
}

/** Removes a drive file's rows (versions, the file, their files rows and text), in `tx` after its locks; answers the storage keys to delete after commit. */
async function deleteDriveFileRowsInTx(tx: Tx, orgId: string, fileId: string): Promise<string[]> {
  const versions = await tx.select({ file_id: driveFileVersions.file_id, storage_key: files.storage_key }).from(driveFileVersions)
    .innerJoin(files, and(eq(files.org_id, driveFileVersions.org_id), eq(files.id, driveFileVersions.file_id)))
    .where(and(eq(driveFileVersions.org_id, orgId), eq(driveFileVersions.drive_file_id, fileId)));
  const fileIds = versions.map((row) => row.file_id);
  await tx.delete(driveFileVersions).where(and(eq(driveFileVersions.org_id, orgId), eq(driveFileVersions.drive_file_id, fileId)));
  await tx.delete(driveFiles).where(and(eq(driveFiles.org_id, orgId), eq(driveFiles.id, fileId)));
  if (fileIds.length > 0) {
    await tx.delete(attachmentDerivatives).where(and(eq(attachmentDerivatives.org_id, orgId), inArray(attachmentDerivatives.file_id, fileIds)));
    await tx.delete(files).where(and(eq(files.org_id, orgId), inArray(files.id, fileIds)));
  }
  return versions.map((row) => row.storage_key);
}

/**
 * Deletes the stored bytes of `key` unless a `files` row names them: a write
 * can commit and still be answered as failed, and then its row needs them.
 * Throws, with the bytes kept, when that can't be read. `failure` is why the
 * write failed: after a lost connection its row can still appear a moment
 * later, so the bytes are kept.
 */
export async function discardUnrecordedFile(orgId: string, key: string, failure?: unknown): Promise<void> {
  if (connectionGone(failure)) return;
  const [recorded] = await db.select({ id: files.id }).from(files).where(and(eq(files.org_id, orgId), eq(files.storage_key, key))).limit(1);
  if (!recorded) await localFileStore.delete(key);
}

/** Deletes stored bytes after the rows are gone; a failure leaves an orphan an operator can clean, never a row without bytes. */
async function deleteStoredBytes(orgId: string, keys: string[]): Promise<number> {
  let failed = 0;
  for (const key of keys) {
    try { await discardUnrecordedFile(orgId, key); } catch { failed += 1; }
  }
  if (failed > 0) console.warn(`[drive-files] ${logNumber(failed)} stored file(s) need cleanup retry`);
  return failed;
}

/** Deletes a file in the trash for good, every version with it (full on the drive). */
export async function deleteDriveFileForever(actor: DriveActor, fileId: string): Promise<void> {
  const keys = await db.transaction(async (tx) => {
    const { file } = await lockDriveFileInTx(tx, actor, fileId, 'full', true);
    const removed = await deleteDriveFileRowsInTx(tx, actor.org_id, file.id);
    await audit(tx, actor, 'drive_file.delete', file.id, { drive_id: file.drive_id, name: file.name, versions: removed.length });
    return removed;
  });
  await deleteStoredBytes(actor.org_id, keys);
}

/** Due for the retention sweep: in a trash longer than DRIVE_FILE_TRASH_DAYS, or in a drive deleted that long ago. */
function purgeDueSql(cutoff: Date) {
  return sql`((${driveFiles.is_deleted} = true AND ${driveFiles.deleted_at} < ${cutoff})
    OR EXISTS (SELECT 1 FROM ${drives} WHERE ${drives.org_id} = ${driveFiles.org_id} AND ${drives.id} = ${driveFiles.drive_id}
      AND ${drives.is_deleted} = true AND ${drives.deleted_at} < ${cutoff}))`;
}

/**
 * The retention sweep: files that have been in a trash longer than
 * DRIVE_FILE_TRASH_DAYS, and every file of a drive deleted that long ago
 * (nobody can reach them: a deleted drive is nobody's), are deleted for
 * good with their versions and bytes, at most `limit` a run, each in its own
 * transaction (the drive FOR UPDATE, then the file, as every write). Logged
 * as the system. Answers how many were deleted.
 */
export async function purgeExpiredDriveFileTrash(limit = 200): Promise<number> {
  const due = await db.select({ id: driveFiles.id, org_id: driveFiles.org_id, drive_id: driveFiles.drive_id }).from(driveFiles)
    .where(purgeDueSql(trashCutoff()))
    .orderBy(asc(driveFiles.id)).limit(limit);
  let purged = 0;
  for (const item of due) {
    try {
      const keys = await db.transaction(async (tx) => {
        await tx.select({ id: drives.id }).from(drives).where(and(eq(drives.org_id, item.org_id), eq(drives.id, item.drive_id))).for('update');
        const [file] = await tx.select().from(driveFiles).where(and(eq(driveFiles.org_id, item.org_id), eq(driveFiles.id, item.id),
          purgeDueSql(trashCutoff()))).for('update');
        if (!file || file.drive_id !== item.drive_id) return null;
        const removed = await deleteDriveFileRowsInTx(tx, item.org_id, file.id);
        await tx.insert(auditLog).values({
          org_id: item.org_id, actor_type: 'system', actor_id: 'drive-file-retention', action: 'drive_file.purge', entity_type: 'drive_file',
          entity_id: file.id, metadata: { drive_id: file.drive_id, name: file.name, versions: removed.length },
        });
        return removed;
      });
      if (keys) { purged += 1; await deleteStoredBytes(item.org_id, keys); }
    } catch {
      console.warn('[drive-files] a trash purge failed; it is retried on the next sweep');
    }
  }
  return purged;
}

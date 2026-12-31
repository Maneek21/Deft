// Files in drives (spec 5.5): /api/drive-files. The rules are in
// lib/drive-files.ts (access, locks, audit); this file reads requests,
// streams bytes and answers.
//
// Uploading is a raw body, never multipart, so it is streamed to disk
// without holding the file (lib/drive-file-store.ts):
//   POST /api/drive-files?drive_id=…[&folder_id=…]      a new file
//   POST /api/drive-files/:id/versions                  a new version
// with the file name, percent-encoded, in X-Deft-File-Name, its type in
// Content-Type and its size in Content-Length (required; at most
// MAX_ATTACHMENT_BYTES). Access is checked before the body is read, and
// again under the write's locks.
//
// Downloading (GET /:id/content) always answers an attachment: the file's
// detected type for a ready image or PDF and application/octet-stream for
// everything else, with nosniff and a CSP that sandboxes it and loads
// nothing. Nothing in a drive is ever shown inline from this API (the file
// page shows a PDF in the PDF viewer from these bytes, or as a download while
// that is off; images from a blob it fetched; text and CSV through
// GET /:id/preview).
//
// Switched off (DEFT_DRIVE_FILES_ENABLED, lib/drive-files-flag.ts): every
// route but GET /capabilities answers 404, and stored files stay as they are.
import { Hono, type Context } from 'hono';
import { and, eq } from 'drizzle-orm';
import type { PgTransactionConfig } from 'drizzle-orm/pg-core';
import { attachmentDerivatives, type files } from '@deft/db/schema';
import { MAX_ATTACHMENT_BYTES, processAttachmentHead } from '../lib/attachment-processor.js';
import { AttachmentDownloadAuthorityError, authorizeAttachmentDownload, getVisibleAttachment } from '../lib/attachment-access.js';
import { logAuditEvent } from '../lib/audit.js';
import { db } from '../lib/db.js';
import { roleAtLeast } from '../lib/document-access.js';
import {
  DriveFileChangedError, DriveFileStreamError, deliverWithRelease, openVerifiedDriveFile, takeDriveDownloadSlot, takeDriveUploadSlot,
  writeDriveFileStream,
} from '../lib/drive-file-store.js';
import { fileHasWorkingLink, fileLinksEnabled } from '../lib/drive-file-links.js';
import {
  DriveFileRefusal, addDriveFileVersion, canSeeDriveFileHistory, cleanDriveFileName, createDriveFile,
  deleteDriveFileForever, discardUnrecordedFile, downloadContentType, driveFileForViewer, driveFileProcessing, driveFileStorageKey, driveFileVersion,
  listDriveFileTrash, listDriveFileVersions, listDriveFiles, listFavoriteDriveFiles, listRecentDriveFiles, precheckNewVersion, precheckUpload,
  restoreDriveFile, starDriveFile, trashDriveFile, unstarDriveFile, updateDriveFile, type StoredUpload,
} from '../lib/drive-files.js';
import { driveFilesEnabled } from '../lib/drive-files-flag.js';
import {
  McpDriveUploadError,
  peekMcpDriveUploadSlotUserId,
  receiveMcpDriveUpload,
} from '../lib/mcp-drive-upload.js';
import { pdfViewerEnabled } from '../lib/pdf-viewer-flag.js';
import { logRouteFailure } from '../lib/log-metadata.js';
import { answeringRouteTemplate } from '../lib/telemetry/route-templates.js';
import { localFileStore } from '../lib/file-store.js';
import { verifyWebAccess } from '../lib/web-sessions.js';
import { WorkspaceLimitError, isDiskFullError, limitResponse, storageFullError } from '../lib/workspace-limits.js';

export const driveFileRoutes = new Hono();
export const mcpDriveUploadRoutes = new Hono();

mcpDriveUploadRoutes.use('*', async (c, next) => {
  if (!driveFilesEnabled()) return c.json({ error: 'Drive files are not enabled', code: 'DRIVE_FILES_DISABLED' }, 404);
  await next();
});

const READ_SNAPSHOT: PgTransactionConfig = { isolationLevel: 'repeatable read', accessMode: 'read only' };
/** The largest text preview answered (the processor stores at most this much text). */
const PREVIEW_TEXT_BYTES = 256 * 1024;
/** A download's CSP: it loads nothing, runs nothing and is framed nowhere, even if a browser ever renders it. */
const DOWNLOAD_CSP = "default-src 'none'; frame-ancestors 'none'; sandbox";

type Refusal = { status: 400 | 403 | 404 | 408 | 409 | 411 | 413 | 415 | 429 | 503; code: string; message: string };

function refuse(c: Context, refusal: Refusal): Response {
  return c.json({ error: refusal.message, code: refusal.code }, refusal.status);
}

const notFound: Refusal = { status: 404, code: 'NOT_FOUND', message: 'File not found' };

/**
 * How a thrown error is answered. Anything that throws while it is being classified (a Proxy,
 * a getter that throws) is 'internal': a 500 that names nothing (Sol tester, 8 Dec).
 */
export function failureKind(signal: AbortSignal, error: unknown): 'refusal' | 'limit' | 'full' | 'stream' | 'busy' | 'closed' | 'internal' {
  try {
    if (error instanceof DriveFileRefusal) return 'refusal';
    if (error instanceof WorkspaceLimitError) return 'limit';
    if (isDiskFullError(error)) return 'full';
    if (error instanceof DriveFileStreamError) return 'stream';
    if (isLockTimeout(error)) return 'busy';
    // The reader went away (the file page cancels an image preview it no longer shows) and the
    // read stopped because of it: nobody reads this answer and nothing failed here. 499, as
    // proxies record a closed request. Any other error stays a 500, even when the reader left.
    if (abandonedByReader(signal, error)) return 'closed';
  } catch { /* Classified below as a 500. */ }
  return 'internal';
}

/** The answer for a thrown error: a refusal, a limit, a closed request (499) or a 500 that names nothing. */
export function failed(c: Context, error: unknown, what: string): Response {
  const kind = failureKind(c.req.raw.signal, error);
  try {
    if (kind === 'refusal') {
      const refusal = error as DriveFileRefusal;
      return refuse(c, { status: refusal.status, code: refusal.code, message: refusal.message });
    }
    if (kind === 'limit') return limitResponse(c, error as WorkspaceLimitError);
    // The disk itself is full: the same words as a chat upload's (routes/upload.ts).
    if (kind === 'full') return limitResponse(c, storageFullError(null));
    if (kind === 'stream') {
      const stream = error as DriveFileStreamError;
      if (stream.code === 'TOO_LARGE') return refuse(c, { status: 413, code: 'SIZE_MISMATCH', message: 'The file is larger than its Content-Length' });
      if (stream.code === 'STALLED') return refuse(c, { status: 408, code: 'UPLOAD_STALLED', message: stream.message });
      return refuse(c, { status: 400, code: stream.code === 'INCOMPLETE' ? 'UPLOAD_INCOMPLETE' : 'UPLOAD_CANCELLED', message: stream.message });
    }
    if (kind === 'busy') return busy(c);
    if (kind === 'closed') return new Response(null, { status: 499 });
  } catch { /* One of our own errors with a getter that throws: a 500 like any other. */ }
  // The method, the route template and the error's class and code, from closed lists; never the message.
  console.error('[drive-files] a request failed:', logRouteFailure(c.req.method, answeringRouteTemplate(c), error));
  return c.json({ error: `Failed to ${what}`, code: 'INTERNAL_ERROR' }, 500);
}

/**
 * True when the request's own signal aborted and that abort is what was thrown
 * (its reason, or an AbortError). A timeout or any other error is not this.
 */
export function abandonedByReader(signal: AbortSignal, error: unknown): boolean {
  if (!signal.aborted) return false;
  return error === signal.reason || (error instanceof DOMException && error.name === 'AbortError');
}

/** Postgres lock_not_available (55P03): the file is busy; the client tries again. */
function isLockTimeout(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current && depth < 4; depth += 1) {
    if ((current as { code?: unknown }).code === '55P03') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function busy(c: Context): Response {
  c.header('Retry-After', '1');
  return refuse(c, { status: 503, code: 'FILE_BUSY', message: 'The file is busy. Try again in a moment.' });
}

// GET /api/drive-files/capabilities: whether files in drives are on, the size limit, whether the PDF viewer is on and
// whether the workspace allows links outside. Always answered.
driveFileRoutes.get('/capabilities', async (c) => c.json({
  files_enabled: driveFilesEnabled(), max_file_bytes: MAX_ATTACHMENT_BYTES,
  // The PDF viewer (lib/pdf-viewer-flag.ts): on unless DEFT_PDF_VIEWER_ENABLED is 'false' or '0', and only with files on.
  pdf_viewer: driveFilesEnabled() && pdfViewerEnabled(),
  // Unknown reads as off: only the offer to share depends on it, and the API decides again.
  links_outside: driveFilesEnabled() && await fileLinksEnabled(db, c.get('user').org_id).catch(() => false),
}));

// Switched off: nothing else exists.
driveFileRoutes.use('*', async (c, next) => {
  if (!driveFilesEnabled()) return refuse(c, { status: 404, code: 'NOT_FOUND', message: 'Not found' });
  await next();
});

// ---------------------------------------------------------------------------
// Uploads

/** The upload's declared size and name, or a refusal. */
function uploadHeaders(c: Context): { size: number; name: string; type: string } | Refusal {
  const length = c.req.header('Content-Length');
  if (length === undefined || !/^\d{1,12}$/.test(length.trim())) {
    return { status: 411, code: 'LENGTH_REQUIRED', message: 'Send the file with its Content-Length' };
  }
  const size = Number(length.trim());
  if (size > MAX_ATTACHMENT_BYTES) {
    return { status: 413, code: 'FILE_TOO_LARGE', message: `A file can be at most ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB` };
  }
  let raw: string;
  try {
    raw = decodeURIComponent(c.req.header('X-Deft-File-Name') ?? '');
  } catch {
    return { status: 400, code: 'INVALID_NAME', message: 'The file name is not valid' };
  }
  const name = cleanDriveFileName(raw);
  if (!name) return { status: 400, code: 'INVALID_NAME', message: 'Give the file a name of 1 to 255 characters' };
  return { size, name, type: (c.req.header('Content-Type') ?? '').slice(0, 200) };
}

/**
 * Streams the body to a new storage key and checks what it is
 * (driveFileProcessing: refused types are a 415). The caller records it
 * with `record`; when that fails, the stored bytes are removed unless they
 * were recorded after all.
 */
async function receive<T>(c: Context, header: { size: number; name: string; type: string },
  record: (upload: StoredUpload) => Promise<T>): Promise<T> {
  const storageKey = driveFileStorageKey(header.name);
  const body = c.req.raw.body ?? new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
  const streamed = await writeDriveFileStream(storageKey, body, header.size, c.req.raw.signal);
  try {
    const processing = driveFileProcessing(processAttachmentHead({
      filename: header.name, declaredMimeType: header.type, head: streamed.head, totalBytes: streamed.size, contentSha256: streamed.contentSha256,
    }));
    return await record({ storageKey, size: streamed.size, declaredMimeType: header.type.split(';', 1)[0]!.trim().toLowerCase(), processing });
  } catch (error) {
    await discardUnrecordedFile(c.get('user').org_id, storageKey, error).catch(() => undefined);
    throw error;
  }
}

/** Runs `work` holding one of the caller's upload slots (429 when they or the server have too many running). */
async function withUploadSlot(c: Context, work: () => Promise<Response>, userId?: string): Promise<Response> {
  const release = takeDriveUploadSlot(userId ?? c.get('user').id);
  if (!release) {
    c.header('Retry-After', '5');
    return refuse(c, { status: 429, code: 'TOO_MANY_UPLOADS', message: 'Too many uploads are running. Wait for one to finish.' });
  }
  try {
    return await work();
  } finally {
    release();
  }
}

// POST /api/drive-files?drive_id=…[&folder_id=…]: a new file (edit on the drive).
driveFileRoutes.post('/', async (c) => {
  const user = c.get('user');
  const driveId = c.req.query('drive_id') ?? '';
  const folderId = c.req.query('folder_id') || null;
  if (!driveId) return refuse(c, { status: 400, code: 'VALIDATION_ERROR', message: 'drive_id is required' });
  const header = uploadHeaders(c);
  if ('status' in header) return refuse(c, header);
  return withUploadSlot(c, async () => {
    try {
      await precheckUpload(user, driveId, folderId);
      const file = await receive(c, header, (upload) => createDriveFile(user, { driveId, folderId, name: header.name, upload }));
      return c.json({ file }, 201);
    } catch (error) {
      return failed(c, error, 'upload the file');
    }
  });
});

// POST /api/drive-files/:id/versions: replace the file with a new version (edit on its drive). The name stays the file's.
driveFileRoutes.post('/:id/versions', async (c) => {
  const user = c.get('user');
  const fileId = c.req.param('id');
  const header = uploadHeaders(c);
  if ('status' in header) return refuse(c, header);
  return withUploadSlot(c, async () => {
    try {
      await precheckNewVersion(user, fileId);
      const file = await receive(c, header, (upload) => addDriveFileVersion(user, fileId, upload));
      return c.json({ file }, 201);
    } catch (error) {
      return failed(c, error, 'upload the new version');
    }
  });
});

// Shared handler for direct out-of-band binary staging of MCP Drive uploads.
// Mounted pre-auth at `/api/mcp-drive-upload/:uploadId` (so MCP-only clients
// without a web JWT can upload using the single-use HMAC-SHA256
// X-Deft-Upload-Token) and at `/api/drive-files/mcp-upload/:uploadId` for
// backwards compatibility.
async function handleMcpDriveUploadPut(c: Context) {
  const uploadId = c.req.param('uploadId') ?? '';
  const token = c.req.header('X-Deft-Upload-Token')?.trim() || c.req.query('token')?.trim() || '';
  if (!token) {
    return c.json({ error: 'X-Deft-Upload-Token header is required', code: 'MISSING_UPLOAD_TOKEN' }, 401);
  }
  const rawLength = c.req.header('Content-Length');
  let declaredLength: number | null = null;
  if (rawLength !== undefined) {
    if (!/^\d{1,12}$/.test(rawLength.trim())) {
      return refuse(c, { status: 411, code: 'LENGTH_REQUIRED', message: 'Send a valid Content-Length header' });
    }
    declaredLength = Number(rawLength.trim());
    if (declaredLength > MAX_ATTACHMENT_BYTES) {
      return refuse(c, { status: 413, code: 'FILE_TOO_LARGE', message: `A file can be at most ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB` });
    }
  }
  const authenticatedUser = c.get('user') ?? null;
  const slotUserId = authenticatedUser?.id ?? peekMcpDriveUploadSlotUserId(uploadId, token);
  const runReceive = async (): Promise<Response> => {
    try {
      const body = c.req.raw.body ?? new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
      const staged = await receiveMcpDriveUpload(
        uploadId,
        token,
        body,
        c.req.header('Content-Type') ?? undefined,
        {
          declaredLength,
          signal: c.req.raw.signal,
          authenticatedUser,
        },
      );
      return c.json({ upload: staged }, 200);
    } catch (error) {
      if (error instanceof McpDriveUploadError) {
        return c.json({ error: error.message, code: error.code }, error.status);
      }
      return failed(c, error, 'stage the MCP upload');
    }
  };
  if (!slotUserId) return runReceive();
  return withUploadSlot(c, runReceive, slotUserId);
}

mcpDriveUploadRoutes.put('/:uploadId', handleMcpDriveUploadPut);
driveFileRoutes.put('/mcp-upload/:uploadId', handleMcpDriveUploadPut);

// ---------------------------------------------------------------------------
// Reading

// GET /api/drive-files?drive_id=…: the drive's live files (view).
driveFileRoutes.get('/', async (c) => {
  try {
    const user = c.get('user');
    const driveId = c.req.query('drive_id') ?? '';
    if (!driveId) return refuse(c, { status: 400, code: 'VALIDATION_ERROR', message: 'drive_id is required' });
    const rows = await db.transaction((tx) => listDriveFiles(tx, user, driveId), READ_SNAPSHOT);
    if (!rows) return refuse(c, { status: 404, code: 'NOT_FOUND', message: 'Drive not found' });
    return c.json({ files: rows });
  } catch (error) {
    return failed(c, error, 'list the files');
  }
});

// GET /api/drive-files/trash?drive_id=…: the drive's trashed files (edit).
driveFileRoutes.get('/trash', async (c) => {
  try {
    const user = c.get('user');
    const driveId = c.req.query('drive_id') ?? '';
    if (!driveId) return refuse(c, { status: 400, code: 'VALIDATION_ERROR', message: 'drive_id is required' });
    const trash = await db.transaction((tx) => listDriveFileTrash(tx, user, driveId), READ_SNAPSHOT);
    if (!trash) return refuse(c, { status: 404, code: 'NOT_FOUND', message: 'Drive not found' });
    return c.json({
      files: trash.rows.map((row) => ({
        id: row.id, name: row.name, size_bytes: row.size_bytes, mime_type: row.mime_type ?? 'application/octet-stream',
        deleted_at: row.deleted_at?.toISOString() ?? null, deleted_by: row.deleted_by,
      })),
      can_delete_forever: trash.canDeleteForever,
    });
  } catch (error) {
    return failed(c, error, 'list the trash');
  }
});

// GET /api/drive-files/recent and /favorites (Drive Home): the caller's recently changed and starred
// files in drives they can view. Registered before /:id.
driveFileRoutes.get('/recent', async (c) => {
  try {
    const user = c.get('user');
    return c.json({ files: await db.transaction((tx) => listRecentDriveFiles(tx, user), READ_SNAPSHOT) });
  } catch (error) {
    return failed(c, error, 'list recent files');
  }
});

driveFileRoutes.get('/favorites', async (c) => {
  try {
    const user = c.get('user');
    return c.json({ files: await db.transaction((tx) => listFavoriteDriveFiles(tx, user), READ_SNAPSHOT) });
  } catch (error) {
    return failed(c, error, 'list starred files');
  }
});

// GET /api/drive-files/:id: a file's details, where it is and what the caller may do (view).
driveFileRoutes.get('/:id', async (c) => {
  try {
    const user = c.get('user');
    const answer = await db.transaction(async (tx) => {
      const viewer = await driveFileForViewer(tx, user, c.req.param('id'));
      if (!viewer) return null;
      const history = await canSeeDriveFileHistory(tx, user, viewer.role);
      return { viewer, history };
    }, READ_SNAPSHOT);
    if (!answer) return refuse(c, notFound);
    const { viewer, history } = answer;
    return c.json({
      file: viewer.file,
      drive: viewer.drive,
      folders: viewer.folders,
      role: viewer.role,
      // Writes need the drive role (a chat folder gives reading only: lib/drive-files.ts).
      can_edit: roleAtLeast(viewer.driveRole, 'edit'),
      can_see_versions: history,
      can_delete_forever: roleAtLeast(viewer.driveRole, 'full'),
    });
  } catch (error) {
    return failed(c, error, 'load the file');
  }
});

// POST /api/drive-files/:id/favorite (view): a per-person star. DELETE removes only the caller's own.
driveFileRoutes.post('/:id/favorite', async (c) => {
  try {
    if (!(await starDriveFile(c.get('user'), c.req.param('id')))) return refuse(c, notFound);
    return c.json({ favorite: true });
  } catch (error) {
    return failed(c, error, 'star the file');
  }
});

driveFileRoutes.delete('/:id/favorite', async (c) => {
  try {
    await unstarDriveFile(c.get('user'), c.req.param('id'));
    return c.json({ favorite: false });
  } catch (error) {
    return failed(c, error, 'unstar the file');
  }
});

// GET /api/drive-files/:id/versions: every version, newest first (edit, never a guest).
driveFileRoutes.get('/:id/versions', async (c) => {
  try {
    const user = c.get('user');
    const versions = await db.transaction((tx) => listDriveFileVersions(tx, user, c.req.param('id')), READ_SNAPSHOT);
    if (versions === null) return refuse(c, notFound);
    if (versions === 'forbidden') return refuse(c, { status: 403, code: 'FORBIDDEN_ROLE', message: 'Only editors see a file’s versions' });
    return c.json({ versions });
  } catch (error) {
    return failed(c, error, 'list the versions');
  }
});

// GET /api/drive-files/:id/preview: the current version's text (text and CSV files; view), at most PREVIEW_TEXT_BYTES.
driveFileRoutes.get('/:id/preview', async (c) => {
  c.header('Cache-Control', 'private, no-store');
  c.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  try {
    const user = c.get('user');
    const viewer = await db.transaction((tx) => driveFileForViewer(tx, user, c.req.param('id')), READ_SNAPSHOT);
    if (!viewer) return refuse(c, notFound);
    if (viewer.file.preview !== 'text' && viewer.file.preview !== 'csv') {
      return refuse(c, { status: 415, code: 'NO_PREVIEW', message: 'This file has no text preview' });
    }
    // The bytes' own check (the drive branch of lib/attachment-access.ts) decides again.
    const visible = await getVisibleAttachment(viewer.currentFileId, user.org_id, user.id, { driveFiles: true });
    if (!visible) return refuse(c, notFound);
    const [text] = await db.select({ content: attachmentDerivatives.content, size_bytes: attachmentDerivatives.size_bytes })
      .from(attachmentDerivatives).where(and(eq(attachmentDerivatives.org_id, user.org_id), eq(attachmentDerivatives.file_id, visible.id),
        eq(attachmentDerivatives.kind, 'text'))).limit(1);
    if (!text) return refuse(c, { status: 415, code: 'NO_PREVIEW', message: 'This file has no text preview' });
    const content = Buffer.byteLength(text.content, 'utf8') > PREVIEW_TEXT_BYTES
      ? Buffer.from(text.content, 'utf8').subarray(0, PREVIEW_TEXT_BYTES).toString('utf8') : text.content;
    // A preview reads the file's content as a download does, so it is audited as one (purpose 'preview').
    await logAuditEvent({
      orgId: user.org_id, actorType: 'user', actorId: user.id, action: 'drive_file.download', entityType: 'drive_file', entityId: viewer.file.id,
      metadata: { drive_id: viewer.drive.id, version: viewer.file.version_count, current: true, purpose: 'preview' },
    });
    return c.json({ kind: viewer.file.preview, text: content, truncated: content.length < text.content.length || visible.size_bytes > PREVIEW_TEXT_BYTES });
  } catch (error) {
    return failed(c, error, 'load the preview');
  }
});

/** `attachment` with an ASCII-only fallback name (letters, digits, dot, dash, underscore) and the UTF-8 name. */
export function attachmentDisposition(name: string): string {
  const ascii = name.replace(/[^A-Za-z0-9._-]/g, '_').slice(-150) || 'file';
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

/** The headers every download of a drive file is sent with, here and through a file link (routes/drive-file-links.ts). */
export function driveFileDownloadHeaders(file: Parameters<typeof downloadContentType>[0] & { size_bytes: number }, name: string): Record<string, string> {
  return {
    'Content-Type': downloadContentType(file),
    'Content-Length': String(file.size_bytes),
    'Content-Disposition': attachmentDisposition(name),
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': DOWNLOAD_CSP,
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
}

// GET /api/drive-files/:id/content[?version=<version id>][&purpose=preview]: download the current version (view) or an older
// one (edit, never a guest). Audited as drive_file.download either way; `purpose=preview` (the file page's image preview) is
// recorded in the entry and changes nothing else.
driveFileRoutes.get('/:id/content', async (c) => {
  c.header('Cache-Control', 'private, no-store');
  const user = c.get('user');
  const fileId = c.req.param('id');
  const versionId = c.req.query('version') || null;
  const purpose = c.req.query('purpose') === 'preview' ? 'preview' : 'download';
  const isHead = c.req.method === 'HEAD';
  let jwtExpiresAtMs: number;
  if (typeof user.exp === 'number' && user.id && user.org_id && user.sid) {
    jwtExpiresAtMs = user.exp * 1000;
    if (jwtExpiresAtMs <= Date.now()) {
      return c.json({ error: 'Invalid or expired token', code: 'INVALID_TOKEN' }, 401);
    }
  } else {
    const authorization = c.req.header('Authorization');
    try {
      const current = await verifyWebAccess(authorization?.startsWith('Bearer ') ? authorization.slice(7) : '');
      if (current.id !== user.id || current.org_id !== user.org_id || current.sid !== user.sid) throw new Error('Session changed');
      jwtExpiresAtMs = current.exp * 1000;
    } catch {
      return c.json({ error: 'Invalid or expired token', code: 'INVALID_TOKEN' }, 401);
    }
  }
  const release = takeDriveDownloadSlot(user.id);
  if (!release) return busy(c);
  let handedOff = false;
  try {
    const viewer = await db.transaction((tx) => driveFileForViewer(tx, user, fileId), READ_SNAPSHOT);
    if (!viewer) return refuse(c, notFound);
    let target: typeof files.$inferSelect | null;
    let versionNumber: number | null = null;
    if (versionId) {
      const version = await driveFileVersion(db, user.org_id, fileId, versionId);
      if (!version) return refuse(c, { ...notFound, message: 'Version not found' });
      versionNumber = version.version.version_number;
      target = version.file;
    } else {
      target = null;
    }
    // Every read of the bytes goes through the attachment check, whose drive
    // branch needs view for the current version and edit (never a guest) for
    // an older one.
    const visible = await getVisibleAttachment(target?.id ?? viewer.currentFileId, user.org_id, user.id, { driveFiles: true });
    if (!visible) return refuse(c, notFound);
    if (visible.size_bytes < 0 || visible.size_bytes > MAX_ATTACHMENT_BYTES) return refuse(c, notFound);
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(10_000)]);
    let stream: ReadableStream<Uint8Array> | null = null;
    if (isHead) {
      const info = await localFileStore.stat(visible.storage_key);
      if (!info || info.size !== visible.size_bytes) throw new DriveFileChangedError();
    } else {
      // The bytes are checked (size and hash) before anything is sent; the decision is made after, under its locks.
      stream = await openVerifiedDriveFile(visible.storage_key, visible.size_bytes, visible.content_sha256, signal);
    }
    let delivery: Awaited<ReturnType<typeof authorizeAttachmentDownload>>;
    try {
      delivery = await authorizeAttachmentDownload({ org_id: user.org_id, user_id: user.id, sid: user.sid,
        jwt_expires_at: jwtExpiresAtMs, file: visible, signal, driveFiles: true });
      signal.throwIfAborted();
      if (delivery.expires_at <= Date.now()) throw new AttachmentDownloadAuthorityError('INVALID_TOKEN', 401);
    } catch (error) {
      await stream?.cancel().catch(() => undefined);
      throw error;
    }
    await logAuditEvent({
      orgId: user.org_id, actorType: 'user', actorId: user.id, action: 'drive_file.download', entityType: 'drive_file', entityId: fileId,
      metadata: { drive_id: viewer.drive.id, version: versionNumber ?? viewer.file.version_count, current: versionId === null || visible.id === viewer.currentFileId,
        purpose },
    });
    const headers = driveFileDownloadHeaders(delivery.file, versionNumber && versionNumber !== viewer.file.version_count
      ? versionedName(viewer.file.name, versionNumber) : viewer.file.name);
    // Nobody reads the body of this answer, so there is none to hold the slot.
    if (isHead) {
      return new Response(null, { headers });
    }
    // The slot is held until the stream ends, fails, stalls or the client goes away (deliverWithRelease).
    const tracked = deliverWithRelease(stream!, release, { signal: c.req.raw.signal });
    handedOff = true;
    return new Response(tracked, { headers });
  } catch (error) {
    if (error instanceof AttachmentDownloadAuthorityError) return c.json({ error: error.message, code: error.code }, error.status);
    if (error instanceof DriveFileChangedError) return c.json({ error: 'File not found on disk', code: 'FILE_MISSING' }, 404);
    return failed(c, error, 'download the file');
  } finally {
    if (!handedOff) release();
  }
});

/** `report.pdf` as version 3: `report (version 3).pdf`. */
function versionedName(name: string, version: number): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)} (version ${version})${name.slice(dot)}` : `${name} (version ${version})`;
}

// ---------------------------------------------------------------------------
// Changes

/** After a restore or a move, which have committed: failing to ask never makes them fail. */
const linksWorkAgain = (orgId: string, fileId: string) => fileHasWorkingLink(orgId, fileId).catch(() => false);

// `links_work_again`, in the answer to a move to another drive and to a restore: people without an account can download the
// file again through its links (lib/drive-file-links.ts), which the person who did it is told.

// PATCH /api/drive-files/:id { name?, drive_id?, folder_id? }: rename and/or move (edit; a move needs edit on both drives).
driveFileRoutes.patch('/:id', async (c) => {
  try {
    const user = c.get('user');
    const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') return refuse(c, { status: 400, code: 'VALIDATION_ERROR', message: 'Send a JSON body' });
    const patch: { name?: string; driveId?: string; folderId?: string | null } = {};
    if ('name' in body) {
      const name = typeof body.name === 'string' ? cleanDriveFileName(body.name) : null;
      if (!name) return refuse(c, { status: 400, code: 'INVALID_NAME', message: 'Give the file a name of 1 to 255 characters' });
      patch.name = name;
    }
    if ('drive_id' in body) {
      if (typeof body.drive_id !== 'string' || !body.drive_id) return refuse(c, { status: 400, code: 'VALIDATION_ERROR', message: 'drive_id must be a drive id' });
      patch.driveId = body.drive_id;
    }
    if ('folder_id' in body) {
      if (body.folder_id !== null && (typeof body.folder_id !== 'string' || !body.folder_id)) {
        return refuse(c, { status: 400, code: 'VALIDATION_ERROR', message: 'folder_id must be a folder id or null' });
      }
      patch.folderId = body.folder_id as string | null;
    }
    if (Object.keys(patch).length === 0) return refuse(c, { status: 400, code: 'VALIDATION_ERROR', message: 'Nothing to change' });
    const id = c.req.param('id');
    const worked = patch.driveId === undefined || await fileHasWorkingLink(user.org_id, id);
    const file = await updateDriveFile(user, id, patch);
    return c.json({ file, links_work_again: !worked && await linksWorkAgain(user.org_id, id) });
  } catch (error) {
    return failed(c, error, 'change the file');
  }
});

// DELETE /api/drive-files/:id: move the file to its drive's trash (edit).
driveFileRoutes.delete('/:id', async (c) => {
  try {
    await trashDriveFile(c.get('user'), c.req.param('id'));
    return c.json({ success: true });
  } catch (error) {
    return failed(c, error, 'move the file to the trash');
  }
});

// POST /api/drive-files/:id/restore: bring the file back from the trash (edit).
driveFileRoutes.post('/:id/restore', async (c) => {
  try {
    const user = c.get('user');
    const file = await restoreDriveFile(user, c.req.param('id'));
    return c.json({ file, links_work_again: await linksWorkAgain(user.org_id, file.id) });
  } catch (error) {
    return failed(c, error, 'restore the file');
  }
});

// DELETE /api/drive-files/:id/permanent: delete a trashed file and every version for good (full).
driveFileRoutes.delete('/:id/permanent', async (c) => {
  try {
    await deleteDriveFileForever(c.get('user'), c.req.param('id'));
    return c.json({ success: true });
  } catch (error) {
    return failed(c, error, 'delete the file');
  }
});

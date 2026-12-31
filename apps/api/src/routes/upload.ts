import { Hono, type Context } from 'hono';
import { and, eq } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { attachmentDerivatives, files, messageAttachments, taskAttachments } from '@deft/db/schema';
import { documentAttachments } from '@deft/db/documents';
import { basename } from 'node:path';
import {
  canAccessAttachmentMessage,
  canAccessAttachmentTask,
  getVisibleAttachment,
  authorizeAttachmentDownload,
  AttachmentDownloadAuthorityError,
} from '../lib/attachment-access.js';
import {
  deliverWithRelease, discardDriveFile, DriveFileStreamError, waitForDriveUploadSlot, writeDriveFileStream, type StreamedFile,
} from '../lib/drive-file-store.js';
import { cleanDriveFileName, driveFileStorageKey, MAX_DRIVE_FILE_NAME } from '../lib/drive-files.js';
import { attachmentDisposition } from './drive-files.js';
import { localFileStore, StoredFileChangedError } from '../lib/file-store.js';
import { logId } from '../lib/log-metadata.js';
import { createTextCheck, MAX_ATTACHMENT_BYTES, processAttachmentHead } from '../lib/attachment-processor.js';
import { canHavePicturePreview, enqueuePicturePreview, readPicturePreview } from '../lib/picture-preview.js';
import { stagedAttachmentExpiry } from '../lib/attachment-retention.js';
import { documentRoleFor, roleAtLeast } from '../lib/document-access.js';
import { DocumentRefusal, lockDocumentForEditInTx } from '../lib/documents.js';
import { inDeletedProject, PROJECT_DELETED } from '../lib/deleted-project.js';
import { verifyWebAccess } from '../lib/web-sessions.js';
import { isPausedStart } from '../lib/paused-start.js';
import { readUploadForm, streamOf, UploadFormTooLargeError, type FormFile } from '../lib/upload-form.js';
import { discardUnrecordedFile } from '../lib/drive-files.js';
import { isDiskFullError, storageFullError, WorkspaceLimitError, limitResponse } from '../lib/workspace-limits.js';
import { unattachedFileSql } from '../lib/task-attachments.js';
import { fileAddedToTask } from '../lib/task-sign-offs.js';

export const uploadRoutes = new Hono();
export const fileServingRoutes = new Hono();
export const UPLOAD_MAX_BODY_BYTES = MAX_ATTACHMENT_BYTES + 1024 * 1024;
/** A request of at most this many bytes, by its Content-Length, takes no upload slot. */
const SMALL_UPLOAD_BYTES = 10 * 1024 * 1024;

/** What every document id looks like (they are crypto.randomUUID()); anything else is malformed. */
const DOCUMENT_ID = /^[A-Za-z0-9_-]{1,200}$/;

type UploadTarget = { taskId: string | null; messageId: string | null; documentId: string | null };

/** What the file is for, from the query, or the 400 for a query that names no one thing. */
function uploadTarget(c: Context): UploadTarget | Response {
  const taskId = c.req.query('task_id') || null;
  const messageId = c.req.query('message_id') || null;
  if (taskId && messageId) {
    return c.json({ error: 'A file can target either a task or a message', code: 'VALIDATION_ERROR' }, 400);
  }
  // Present, document_id must be one document id; an empty or malformed one
  // is refused rather than taken for no document.
  const documentIds = c.req.queries('document_id');
  if (documentIds && (documentIds.length !== 1 || !DOCUMENT_ID.test(documentIds[0]!))) {
    return c.json({ error: 'document_id must be a document id', code: 'VALIDATION_ERROR' }, 400);
  }
  const documentId = documentIds?.[0] ?? null;
  if (documentId && (taskId || messageId)) {
    return c.json({ error: 'A file in a document can’t also target a task or a message', code: 'VALIDATION_ERROR' }, 400);
  }
  return { taskId, messageId, documentId };
}

/** The refusal when the caller may not add a file to the target now, else null. */
async function refuseTarget(c: Context, { taskId, messageId, documentId }: UploadTarget): Promise<Response | null> {
  const user = c.get('user');
  if (taskId && !(await canAccessAttachmentTask(taskId, user.org_id, user.id))) {
    return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);
  }
  if (taskId && await inDeletedProject([taskId], user.org_id, user.id)) return c.json(PROJECT_DELETED, 409);
  if (messageId && !(await canAccessAttachmentMessage(messageId, user.org_id, user.id))) {
    return c.json({ error: 'Message not found', code: 'NOT_FOUND' }, 404);
  }
  if (documentId) {
    const role = await documentRoleFor(user.id, user.org_id, documentId);
    if (!role) return c.json({ error: 'Document not found', code: 'NOT_FOUND' }, 404);
    if (!roleAtLeast(role, 'edit')) return c.json({ error: 'You need edit access to this document', code: 'FORBIDDEN_ROLE' }, 403);
  }
  return null;
}

/** The file's name as people see it, by the rule Drive has: its letters, accents and spaces stay. On disk it is stored under a plain one. */
function shownFileName(raw: string): string {
  // Too long: its end stays, with the extension.
  return cleanDriveFileName([...basename(raw)].slice(-MAX_DRIVE_FILE_NAME).join('')) ?? '';
}

type ReceivedFile = FormFile & { originalName: string; storageKey: string; stored: StreamedFile; isText: boolean };

/**
 * Streams the request's form to disk and answers its `file` (the last one,
 * when there are several), 'none' when it holds none or 'too_large' when the
 * file is. The caller removes the stored file when it is not recorded; when
 * this throws, nothing is left on disk.
 */
async function receiveFile(c: Context, declaredBytes: number | null): Promise<ReceivedFile | 'none' | 'too_large'> {
  let found: ReceivedFile | 'none' | 'too_large' = 'none';
  const drop = async () => {
    if (typeof found === 'object') await discardDriveFile(found.storageKey);
    found = 'none';
  };
  try {
    await readUploadForm(c.req.raw.body, c.req.header('Content-Type') ?? '', {
      field: 'file',
      maxBytes: UPLOAD_MAX_BODY_BYTES,
      signal: c.req.raw.signal,
      onEntry: async (file, bytes) => {
        await drop();
        if (!file) return;
        const originalName = shownFileName(file.name);
        const storageKey = driveFileStorageKey(originalName);
        const text = createTextCheck();
        const checked = async function* () {
          for await (const chunk of bytes) {
            text.add(chunk);
            yield chunk;
          }
        };
        try {
          // The form is a little longer than its file. Without a declared length, room for the largest file is held.
          const stored = await writeDriveFileStream(storageKey, streamOf(checked()), {
            atMost: MAX_ATTACHMENT_BYTES,
            reserve: Math.min(declaredBytes ?? MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_BYTES),
          }, c.req.raw.signal);
          found = { ...file, originalName, storageKey, stored, isText: text.isText() };
        } catch (error) {
          if (!(error instanceof DriveFileStreamError && error.code === 'TOO_LARGE')) throw error;
          found = 'too_large';
        }
      },
    });
  } catch (error) {
    await drop();
    throw isDiskFullError(error) ? storageFullError(null) : error;
  }
  return found;
}

// POST /api/upload — multipart file upload (protected)
//
// The file is streamed to disk (lib/upload-form.ts, lib/drive-file-store.ts)
// under one of the upload slots drives use, unless it is small. Whether the caller may add it is
// checked before anything is read, and again once the file has arrived.
//
// With `document_id` (plan Task F10) the file is an image in that document:
// it needs edit on the document (404 when the caller can't open it, 403 for a
// viewer or commenter; 400 for a document_id that is empty or isn't an id),
// is never staged, and is linked through document_attachments in the same
// transaction, which first takes the document write locks
// (lockDocumentForEditInTx) and checks edit again under them. The link starts
// outside the content (`in_current` false): editors can fetch the file at
// once, and everyone who can open the document once a store of it holds the
// image (lib/document-attachment-access.ts).
uploadRoutes.post(
  '/',
  async (c, next) => {
    const user = c.get('user');
    if (!user?.id || !user.org_id) {
      return c.json({ error: 'Authentication required', code: 'NO_TOKEN' }, 401);
    }
    return next();
  },
  async (c) => {
  let releaseSlot: (() => void) | null = null;
  try {
    const user = c.get('user');
    if (!user?.id || !user.org_id) {
      return c.json({ error: 'Authentication required', code: 'NO_TOKEN' }, 401);
    }
    // A length counts only when it is what ends the body. Without one the bytes are counted as they arrive.
    const length = c.req.header('Content-Length') ?? '';
    const declaredBytes = c.req.header('Transfer-Encoding') === undefined && /^\d+$/.test(length) ? Number(length) : null;
    if (declaredBytes !== null && declaredBytes > UPLOAD_MAX_BODY_BYTES) throw new UploadFormTooLargeError();
    const target = uploadTarget(c);
    if (target instanceof Response) return target;
    const refused = await refuseTarget(c, target);
    if (refused) return refused;

    // A small file needs no slot: it is not held up by large ones, and holds up none.
    const small = declaredBytes !== null && declaredBytes <= SMALL_UPLOAD_BYTES;
    if (!small) releaseSlot = await waitForDriveUploadSlot(user.id, c.req.raw.signal);
    if (!small && !releaseSlot) {
      c.header('Retry-After', '5');
      return c.json({ error: 'Too many uploads are running. Wait for one to finish.', code: 'TOO_MANY_UPLOADS' }, 429);
    }
    const file = await receiveFile(c, declaredBytes);
    if (file === 'none') return c.json({ error: 'No file provided', code: 'VALIDATION_ERROR' }, 400);
    if (file === 'too_large') return c.json({ error: 'File too large (max 50MB)', code: 'FILE_TOO_LARGE' }, 400);
    const { originalName, storageKey } = file;
    const { taskId, messageId, documentId } = target;

    let inserted: typeof files.$inferSelect | undefined;
    try {
      // The upload may have taken minutes: the caller's access is what it is now.
      const refusedNow = await refuseTarget(c, target);
      if (refusedNow) {
        await discardDriveFile(storageKey);
        return refusedNow;
      }
      const processing = processAttachmentHead({
        filename: originalName,
        declaredMimeType: file.type,
        head: file.stored.head,
        totalBytes: file.stored.size,
        contentSha256: file.stored.contentSha256,
        wholeIsText: file.isText,
      });
      inserted = await db.transaction(async (tx) => {
        // The document's write locks come first: the actor, its drive, then
        // the document (lib/drive-locks.ts's order), before the file row.
        if (documentId) await lockDocumentForEditInTx(tx, { id: user.id, org_id: user.org_id }, documentId);
        const [row] = await tx.insert(files).values({
          org_id: user.org_id,
          uploaded_by: user.id,
          filename: originalName,
          mime_type: file.type || 'application/octet-stream',
          size_bytes: file.stored.size,
          storage_key: storageKey,
          detected_mime_type: processing.detectedMimeType,
          attachment_kind: processing.kind,
          content_sha256: processing.contentSha256,
          processing_status: processing.status,
          processing_error: processing.error,
          processed_at: new Date(),
          staged_expires_at: taskId || messageId || documentId ? null : stagedAttachmentExpiry(),
          task_id: taskId,
          message_id: messageId,
        }).returning();
        if (!row) throw new Error('File insert returned no row');

        if (processing.derivative) {
          await tx.insert(attachmentDerivatives).values({
            org_id: user.org_id,
            file_id: row.id,
            kind: processing.derivative.kind,
            mime_type: processing.derivative.mimeType,
            content: processing.derivative.content,
            size_bytes: processing.derivative.sizeBytes,
            metadata: processing.derivative.metadata,
          });
        }

        // Chat shows a small preview, made by a worker after this commits. A
        // task lists its files by name and a document shows the file itself.
        if (!taskId && !documentId && canHavePicturePreview(row)) await enqueuePicturePreview(user.org_id, row.id, tx);

        if (messageId) {
          await tx.insert(messageAttachments).values({
            org_id: user.org_id,
            message_id: messageId,
            file_id: row.id,
            position: 0,
          });
        }
        if (taskId) {
          await tx.insert(taskAttachments).values({
            org_id: user.org_id,
            task_id: taskId,
            file_id: row.id,
            position: 0,
          });
        }
        if (documentId) {
          // Not in the document's content yet: only its editors can fetch it
          // until a store of the document holds it, when the stored listener
          // (lib/document-versions.ts) marks it current.
          await tx.insert(documentAttachments).values({
            org_id: user.org_id,
            document_id: documentId,
            file_id: row.id,
            in_current: false,
            added_by: user.id,
          });
        }
        return row;
      });
    } catch (error) {
      await discardUnrecordedFile(user.org_id, storageKey, error).catch(() => undefined);
      throw error;
    }

    if (taskId) await fileAddedToTask(user.org_id, taskId).catch(() => console.warn('[upload] open screens were not told of a new task file'));
    return c.json({
      id: inserted!.id,
      name: inserted!.filename,
      type: inserted!.mime_type,
      size: inserted!.size_bytes,
      created_at: inserted!.created_at,
      url: `/api/files/${inserted!.id}`,
      detected_type: inserted!.detected_mime_type,
      kind: inserted!.attachment_kind,
      processing_status: inserted!.processing_status,
      processing_error: inserted!.processing_error,
    }, 201);
  } catch (err) {
    if (err instanceof WorkspaceLimitError) return limitResponse(c, err);
    if (err instanceof DocumentRefusal) return c.json({ error: err.message, code: err.code }, err.status);
    if (err instanceof UploadFormTooLargeError) return c.json({ error: 'File too large (max 50MB)', code: 'FILE_TOO_LARGE' }, 413);
    if (err instanceof DriveFileStreamError) {
      return err.code === 'STALLED' ? c.json({ error: err.message, code: 'UPLOAD_STALLED' }, 408)
        : c.json({ error: err.message, code: 'UPLOAD_CANCELLED' }, 400);
    }
    console.error('Failed to upload file:');
    return c.json({ error: 'Failed to upload file', code: 'INTERNAL_ERROR' }, 500);
  } finally {
    releaseSlot?.();
  }
});

// DELETE /api/files/:id — delete an upload that has not been attached yet. A
// document's image never qualifies: its versions keep showing it; nor does a
// drive file's version.
fileServingRoutes.delete('/:id', async (c) => {
  const user = c.get('user');
  const fileId = c.req.param('id');
  const [deleted] = await db.delete(files)
    .where(and(
      eq(files.id, fileId),
      eq(files.org_id, user.org_id),
      eq(files.uploaded_by, user.id),
      unattachedFileSql(fileId, user.org_id),
    ))
    .returning({ storage_key: files.storage_key });
  if (!deleted) return c.json({ error: 'File not found', code: 'NOT_FOUND' }, 404);

  try {
    await discardUnrecordedFile(user.org_id, deleted.storage_key);
    return c.json({ success: true, storage_cleanup: 'complete' });
  } catch (error) {
    console.warn('Attachment row deleted but storage cleanup must be retried:');
    return c.json({ success: true, storage_cleanup: 'pending' }, 202);
  }
});

// GET /api/files/:id — serve a file visible to the authenticated caller.
//
// With the request header `X-Deft-Picture: preview` a picture is answered as
// its small preview (lib/picture-preview.ts) once it has one, under the same
// checks; the answer's own X-Deft-Picture header then holds the full
// picture's size as WIDTHxHEIGHT. Without a preview the answer is the file,
// with no such header.
fileServingRoutes.get('/:id', async (c) => {
  c.header('Cache-Control', 'private, no-store');
  try {
    const user = c.get('user');
    const fileId = c.req.param('id');
    let jwtExpiresAtMs: number;
    if (typeof user.exp === 'number' && user.id && user.org_id && user.sid) {
      jwtExpiresAtMs = user.exp * 1000;
      if (jwtExpiresAtMs <= Date.now()) return c.json({ error: 'Invalid or expired token', code: 'INVALID_TOKEN' }, 401);
    } else {
      const authorization = c.req.header('Authorization');
      try {
        const current = await verifyWebAccess(authorization?.startsWith('Bearer ') ? authorization.slice(7) : '');
        if (current.id !== user.id || current.org_id !== user.org_id || current.sid !== user.sid) throw new Error('Session changed');
        jwtExpiresAtMs = current.exp * 1000;
      } catch { return c.json({ error: 'Invalid or expired token', code: 'INVALID_TOKEN' }, 401); }
    }

    const fileRecord = await getVisibleAttachment(fileId, user.org_id, user.id);
    if (!fileRecord) {
      return c.json({ error: 'File not found', code: 'NOT_FOUND' }, 404);
    }
    if (fileRecord.processing_status === 'blocked') {
      return c.json({ error: 'File is blocked by attachment safety policy', code: 'FILE_BLOCKED' }, 423);
    }

    const isHead = c.req.method === 'HEAD';
    const preview = c.req.header('X-Deft-Picture') === 'preview' && canHavePicturePreview(fileRecord)
      ? await readPicturePreview(user.org_id, fileRecord.id) : 'none';
    if (preview === 'missing' && !isPausedStart()) {
      await enqueuePicturePreview(user.org_id, fileRecord.id)
        .catch(() => console.warn('[files] could not queue a picture preview; the file is shown instead'));
    }

    try {
      const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(10_000)]);
      if (fileRecord.size_bytes < 0 || fileRecord.size_bytes > MAX_ATTACHMENT_BYTES) throw new Error('Invalid file size');
      let stream: ReadableStream<Uint8Array> | null = null;
      if (typeof preview !== 'object') {
        if (isHead) {
          const info = await localFileStore.stat(fileRecord.storage_key);
          if (!info || info.size !== fileRecord.size_bytes) throw new StoredFileChangedError();
        } else {
          // The size and hash are checked before anything is sent, holding one small
          // piece at a time, and checked again as the pieces go out.
          stream = await localFileStore.openVerified(fileRecord.storage_key, fileRecord.size_bytes, fileRecord.content_sha256, signal);
        }
      }
      let delivery: Awaited<ReturnType<typeof authorizeAttachmentDownload>>;
      try {
        delivery = await authorizeAttachmentDownload({ org_id: user.org_id, user_id: user.id, sid: user.sid,
          jwt_expires_at: jwtExpiresAtMs, file: fileRecord, signal });
        signal.throwIfAborted();
        if (delivery.expires_at <= Date.now()) throw new AttachmentDownloadAuthorityError('INVALID_TOKEN', 401);
      } catch (error) {
        await stream?.cancel().catch(() => undefined);
        throw error;
      }
      if (typeof preview === 'object') {
        return new Response(isHead ? null : new Uint8Array(preview.data), {
          headers: {
            'Content-Type': preview.mimeType,
            'Content-Length': String(preview.data.length),
            'Content-Disposition': 'attachment; filename="preview.webp"',
            'Cache-Control': 'private, no-store',
            'X-Content-Type-Options': 'nosniff',
            'X-Deft-Picture': `${preview.size.width}x${preview.size.height}`,
          },
        });
      }
      const headers = {
        'Content-Type': delivery.file.detected_mime_type || 'application/octet-stream',
        'Content-Length': String(delivery.file.size_bytes),
        'Content-Disposition': attachmentDisposition(delivery.file.filename),
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      };
      if (isHead) {
        return new Response(null, { headers });
      }
      // Ends the transfer if the bytes changed after the first check, or the reader goes away or stops reading.
      const body = deliverWithRelease(stream!, () => undefined, { signal: c.req.raw.signal, onFailure: (error) => {
        if (error instanceof StoredFileChangedError) console.error(`[files] ${logId(fileRecord.id)} changed while it was being sent; the transfer was ended`);
      } });
      return new Response(body, { headers });
    } catch (error) {
      if (error instanceof AttachmentDownloadAuthorityError) return c.json({ error: error.message, code: error.code }, error.status);
      if (error instanceof StoredFileChangedError) console.error(`[files] ${logId(fileRecord.id)} is missing or not the file that was uploaded; nothing was sent`);
      return c.json({ error: 'File not found on disk', code: 'FILE_MISSING' }, 404);
    }
  } catch (err) {
    console.error('Failed to serve file:');
    return c.json({ error: 'Failed to serve file', code: 'INTERNAL_ERROR' }, 500);
  }
});

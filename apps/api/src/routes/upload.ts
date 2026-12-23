import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { attachmentDerivatives, files, messageAttachments, taskAttachments } from '@deft/db/schema';
import { documentAttachments } from '@deft/db/documents';
import { basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  canAccessAttachmentMessage,
  canAccessAttachmentTask,
  getVisibleAttachment,
  authorizeAttachmentDownload,
  AttachmentDownloadAuthorityError,
} from '../lib/attachment-access.js';
import { deliverWithRelease } from '../lib/drive-file-store.js';
import { localFileStore, StoredFileChangedError } from '../lib/file-store.js';
import { logId } from '../lib/log-metadata.js';
import { MAX_ATTACHMENT_BYTES, processAttachment } from '../lib/attachment-processor.js';
import { canHavePicturePreview, enqueuePicturePreview, readPicturePreview } from '../lib/picture-preview.js';
import { stagedAttachmentExpiry } from '../lib/attachment-retention.js';
import { documentRoleFor, roleAtLeast } from '../lib/document-access.js';
import { DocumentRefusal, lockDocumentForEditInTx } from '../lib/documents.js';
import { inDeletedProject, PROJECT_DELETED } from '../lib/deleted-project.js';
import { verifyWebAccess } from '../lib/web-sessions.js';
import { WorkspaceLimitError, limitResponse } from '../lib/workspace-limits.js';
import { notADriveFileSql } from '../lib/drive-file-guards.js';

export const uploadRoutes = new Hono();
export const fileServingRoutes = new Hono();
export const UPLOAD_MAX_BODY_BYTES = MAX_ATTACHMENT_BYTES + 1024 * 1024;

/** What every document id looks like (they are crypto.randomUUID()); anything else is malformed. */
const DOCUMENT_ID = /^[A-Za-z0-9_-]{1,200}$/;

// POST /api/upload — multipart file upload (protected)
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
  bodyLimit({
    maxSize: UPLOAD_MAX_BODY_BYTES,
    onError: (c) => c.json({ error: 'File too large (max 50MB)', code: 'FILE_TOO_LARGE' }, 413),
  }),
  async (c) => {
  try {
    const user = c.get('user');
    if (!user?.id || !user.org_id) {
      return c.json({ error: 'Authentication required', code: 'NO_TOKEN' }, 401);
    }
    const body = await c.req.parseBody();
    const file = body['file'];

    if (!file || typeof file === 'string') {
      return c.json({ error: 'No file provided', code: 'VALIDATION_ERROR' }, 400);
    }

    if (file.size > MAX_ATTACHMENT_BYTES) {
      return c.json({ error: 'File too large (max 50MB)', code: 'FILE_TOO_LARGE' }, 400);
    }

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

    const originalName = basename(file.name).replace(/[^\w.\-]/g, '_');
    const uniqueName = `${randomUUID()}-${originalName}`;
    const buffer = Buffer.from(await file.arrayBuffer());
    const processing = processAttachment({
      filename: originalName,
      declaredMimeType: file.type,
      bytes: buffer,
    });
    await localFileStore.put(uniqueName, buffer);

    let inserted: typeof files.$inferSelect | undefined;
    try {
      inserted = await db.transaction(async (tx) => {
        // The document's write locks come first: the actor, its drive, then
        // the document (lib/drive-locks.ts's order), before the file row.
        if (documentId) await lockDocumentForEditInTx(tx, { id: user.id, org_id: user.org_id }, documentId);
        const [row] = await tx.insert(files).values({
          org_id: user.org_id,
          uploaded_by: user.id,
          filename: originalName,
          mime_type: file.type || 'application/octet-stream',
          size_bytes: file.size,
          storage_key: uniqueName,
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
      await localFileStore.delete(uniqueName);
      throw error;
    }

    return c.json({
      id: inserted!.id,
      name: inserted!.filename,
      type: inserted!.mime_type,
      size: inserted!.size_bytes,
      url: `/api/files/${inserted!.id}`,
      detected_type: inserted!.detected_mime_type,
      kind: inserted!.attachment_kind,
      processing_status: inserted!.processing_status,
      processing_error: inserted!.processing_error,
    }, 201);
  } catch (err) {
    if (err instanceof WorkspaceLimitError) return limitResponse(c, err);
    if (err instanceof DocumentRefusal) return c.json({ error: err.message, code: err.code }, err.status);
    console.error('Failed to upload file:');
    return c.json({ error: 'Failed to upload file', code: 'INTERNAL_ERROR' }, 500);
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
      isNull(files.message_id),
      isNull(files.task_id),
      sql`NOT EXISTS (
        SELECT 1 FROM message_attachments
        WHERE message_attachments.org_id = ${user.org_id}
          AND message_attachments.file_id = ${fileId}
      )`,
      sql`NOT EXISTS (
        SELECT 1 FROM task_attachments
        WHERE task_attachments.org_id = ${user.org_id}
          AND task_attachments.file_id = ${fileId}
      )`,
      sql`NOT EXISTS (
        SELECT 1 FROM document_attachments
        WHERE document_attachments.org_id = ${user.org_id}
          AND document_attachments.file_id = ${fileId}
      )`,
      // A drive file's version goes only through its drive's trash (lib/drive-files.ts).
      notADriveFileSql(files.id, files.org_id),
    ))
    .returning({ storage_key: files.storage_key });
  if (!deleted) return c.json({ error: 'File not found', code: 'NOT_FOUND' }, 404);

  try {
    await localFileStore.delete(deleted.storage_key);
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
    const authorization = c.req.header('Authorization');
    let current: Awaited<ReturnType<typeof verifyWebAccess>>;
    try {
      current = await verifyWebAccess(authorization?.startsWith('Bearer ') ? authorization.slice(7) : '');
      if (current.id !== user.id || current.org_id !== user.org_id || current.sid !== user.sid) throw new Error('Session changed');
    } catch { return c.json({ error: 'Invalid or expired token', code: 'INVALID_TOKEN' }, 401); }

    const fileRecord = await getVisibleAttachment(fileId, user.org_id, user.id);
    if (!fileRecord) {
      return c.json({ error: 'File not found', code: 'NOT_FOUND' }, 404);
    }
    if (fileRecord.processing_status === 'blocked') {
      return c.json({ error: 'File is blocked by attachment safety policy', code: 'FILE_BLOCKED' }, 423);
    }

    const preview = c.req.header('X-Deft-Picture') === 'preview' && canHavePicturePreview(fileRecord)
      ? await readPicturePreview(user.org_id, fileRecord.id) : 'none';
    if (preview === 'missing') {
      await enqueuePicturePreview(user.org_id, fileRecord.id)
        .catch(() => console.warn('[files] could not queue a picture preview; the file is shown instead'));
    }

    try {
      const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(10_000)]);
      if (fileRecord.size_bytes < 0 || fileRecord.size_bytes > MAX_ATTACHMENT_BYTES) throw new Error('Invalid file size');
      // The size and hash are checked before anything is sent, holding one small
      // piece at a time, and checked again as the pieces go out.
      const stream = typeof preview === 'object' ? null
        : await localFileStore.openVerified(fileRecord.storage_key, fileRecord.size_bytes, fileRecord.content_sha256, signal);
      let delivery: Awaited<ReturnType<typeof authorizeAttachmentDownload>>;
      try {
        delivery = await authorizeAttachmentDownload({ org_id: user.org_id, user_id: user.id, sid: user.sid,
          jwt_expires_at: current.exp * 1000, file: fileRecord, signal });
        signal.throwIfAborted();
        if (delivery.expires_at <= Date.now()) throw new AttachmentDownloadAuthorityError('INVALID_TOKEN', 401);
      } catch (error) {
        await stream?.cancel().catch(() => undefined);
        throw error;
      }
      if (typeof preview === 'object') {
        return new Response(new Uint8Array(preview.data), {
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
        'Content-Disposition': `attachment; filename="${encodeURIComponent(delivery.file.filename)}"`,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      };
      // HEAD runs this handler too, and its body is never read: the file is closed here.
      if (c.req.method === 'HEAD') {
        await stream!.cancel().catch(() => undefined);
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

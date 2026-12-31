import { emitCurrentMessageToSpaceViewers } from '../lib/agent-message-run-details.js';
// Clip routes — upload, process, retrieve, play async voice/video clips
import { Hono } from 'hono';
import { eq, and, desc, inArray, sql } from 'drizzle-orm';
import { open } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { MIMEType } from 'node:util';
import { bufferToFormData } from 'hono/utils/buffer';
import { db } from '../lib/db.js';
import { againAfterDeadlock } from '../lib/deadlock.js';
import { holdRoomForMember } from '../lib/space-membership.js';
import { threadRootId } from '../lib/thread-root.js';
import { clips, messages, projects, spaceMembers, spaces, tasks, users } from '@deft/db/schema';
import { enqueue, QUEUE_NAMES } from '../lib/queues.js';
import { getIO } from '../socket.js';
import { randomUUID } from 'node:crypto';
import { visibleTaskCondition } from '../lib/task-visibility.js';
import { projectHiddenFromGuestSql, visibleProjectSql } from '../lib/project-visibility.js';
import { WorkspaceLimitError, isDiskFullError, limitResponse, storageFullError } from '../lib/workspace-limits.js';
import { accessibleClipSql, spaceAccessSql, type SpaceAccess } from '../lib/clip-visibility.js';
import { clipFiles } from '../lib/uploaded-media.js';
import { LocalFileStore } from '../lib/file-store.js';
import { MAX_UPLOAD_MS, readWithin } from '../lib/drive-file-store.js';
import { clipFormatOfFile, clipFormatOfType } from '../lib/clip-format.js';
import { parseRecordedSeconds } from '../lib/clip-summary.js';

export const clipRoutes = new Hono();
export const MAX_CLIP_BYTES = 50 * 1024 * 1024;
export const CLIP_MAX_BODY_BYTES = MAX_CLIP_BYTES + 1024 * 1024;

const clipWriteStore = new LocalFileStore(clipFiles.rootDir);
const CRLF = Buffer.from('\r\n');
const HEADERS_END = Buffer.from('\r\n\r\n');
const MAX_FORM_HEADER_BYTES = 64 * 1024;
const MAX_FORM_FIELD_BYTES = 16 * 1024;

class ClipTooLargeError extends Error {}
class ClipBodyTooLargeError extends Error {}
class ClipFormUnreadableError extends Error {}

type ParsedClipUpload = {
  fields: Record<string, string>;
  file: { name: string; type: string; key: string; size: number } | null;
};

async function parseClipUploadStream(
  body: ReadableStream<Uint8Array> | null,
  contentType: string,
  signal: AbortSignal | undefined,
  reserveBytes: number,
): Promise<ParsedClipUpload> {
  const fields: Record<string, string> = {};
  let storedFile: ParsedClipUpload['file'] = null;
  let boundary: string | null = null;
  try {
    boundary = new MIMEType(contentType).params.get('boundary') || null;
  } catch {
    boundary = null;
  }
  if (!boundary) throw new ClipFormUnreadableError('Missing multipart boundary');

  const reader = (body ?? new ReadableStream<Uint8Array>({ start: (c) => c.close() })).getReader();
  const deadline = Date.now() + MAX_UPLOAD_MS;
  let total = 0;
  let headerBytes = 0;
  let held: Buffer = Buffer.alloc(0);

  const dropStored = async () => {
    if (storedFile) {
      await clipFiles.delete(storedFile.key).catch(() => undefined);
      storedFile = null;
    }
  };

  const next = async (): Promise<Buffer | null> => {
    const { done, value } = await readWithin(reader, deadline, signal);
    if (done) return null;
    total += value.byteLength;
    if (total > CLIP_MAX_BODY_BYTES) throw new ClipBodyTooLargeError();
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  };
  const more = async (): Promise<void> => {
    const chunk = await next();
    if (!chunk) throw new ClipFormUnreadableError('Unexpected end of form');
    held = held.length > 0 ? Buffer.concat([held, chunk]) : chunk;
  };
  const startsWith = async (bytes: Buffer): Promise<boolean> => {
    while (held.length < bytes.length) await more();
    return held.subarray(0, bytes.length).equals(bytes);
  };
  async function* until(delimiter: Buffer): AsyncGenerator<Buffer> {
    for (;;) {
      const at = held.indexOf(delimiter);
      if (at >= 0) {
        const last = held.subarray(0, at);
        held = held.subarray(at + delimiter.length);
        if (last.length > 0) yield last;
        return;
      }
      const sure = held.length - (delimiter.length - 1);
      if (sure > 0) {
        const chunk = held.subarray(0, sure);
        held = held.subarray(sure);
        yield chunk;
      }
      await more();
    }
  }
  const readHeaders = async (): Promise<{ name: string; file: { name: string; type: string } | null }> => {
    let at = held.indexOf(HEADERS_END);
    while (at < 0) {
      if (headerBytes + held.length > MAX_FORM_HEADER_BYTES) throw new ClipFormUnreadableError('Form headers too large');
      await more();
      at = held.indexOf(HEADERS_END);
    }
    headerBytes += at;
    if (headerBytes > MAX_FORM_HEADER_BYTES) throw new ClipFormUnreadableError('Form headers too large');
    const rawHeaders = held.subarray(0, at);
    held = held.subarray(at + HEADERS_END.length);
    const wrapped = Buffer.concat([Buffer.from(`--${boundary}\r\n`), rawHeaders, Buffer.from(`\r\n\r\nAAAA\r\n--${boundary}--\r\n`)]);
    const entries = [...await bufferToFormData(new Uint8Array(wrapped).buffer, contentType)];
    const [name, value] = entries.length === 1 ? entries[0]! : [];
    if (name === undefined || value === undefined) throw new ClipFormUnreadableError('Invalid part headers');
    const file = typeof value === 'string' ? null : { name: value.name, type: value.type };
    return { name, file };
  };

  try {
    while (await startsWith(CRLF)) held = held.subarray(CRLF.length);
    const line = Buffer.from(`--${boundary}`);
    if (!await startsWith(line)) throw new ClipFormUnreadableError('Missing opening boundary');
    held = held.subarray(line.length);
    const delimiter = Buffer.concat([CRLF, line]);
    while (await startsWith(CRLF)) {
      held = held.subarray(CRLF.length);
      if (await startsWith(CRLF)) throw new ClipFormUnreadableError('Empty part');
      const entry = await readHeaders();
      const bytes = until(delimiter);
      if (entry.name === 'file' && entry.file) {
        await dropStored();
        const fileKey = `${randomUUID()}.${clipFormatOfType(entry.file.type)}`;
        try {
          const { size } = await clipWriteStore.putStream(fileKey, bytes, {
            maxBytes: MAX_CLIP_BYTES,
            reserve: reserveBytes,
          });
          storedFile = { name: entry.file.name, type: entry.file.type, key: fileKey, size };
        } catch (err) {
          if (err instanceof Error && err.message === 'STREAM_TOO_LARGE') {
            throw new ClipTooLargeError();
          }
          throw isDiskFullError(err) ? storageFullError(null) : err;
        }
      } else if (!entry.file && ['context_type', 'context_id', 'space_id', 'parent_id', 'duration'].includes(entry.name)) {
        const chunks: Buffer[] = [];
        let fieldBytes = 0;
        for await (const chunk of bytes) {
          fieldBytes += chunk.byteLength;
          if (fieldBytes > MAX_FORM_FIELD_BYTES) throw new ClipFormUnreadableError('Form field too large');
          chunks.push(chunk);
        }
        fields[entry.name] = Buffer.concat(chunks, fieldBytes).toString('utf8');
      } else {
        for await (const _ of bytes) { /* drain ignored entry */ }
      }
    }
    if (!await startsWith(Buffer.from('--'))) throw new ClipFormUnreadableError('Missing closing boundary');
    return { fields, file: storedFile };
  } catch (err) {
    await dropStored();
    throw err;
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function parseByteRange(rangeHeader: string | undefined, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  if (!rangeHeader) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return null;
  if (size === 0) return 'unsatisfiable';
  if (!rawStart) {
    const suffix = Number.parseInt(rawEnd!, 10);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'unsatisfiable';
    const start = Math.max(0, size - suffix);
    return { start, end: size - 1 };
  }
  const start = Number.parseInt(rawStart, 10);
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return 'unsatisfiable';
  if (!rawEnd) return { start, end: size - 1 };
  const end = Number.parseInt(rawEnd, 10);
  if (!Number.isSafeInteger(end) || end < start) return 'unsatisfiable';
  return { start, end: Math.min(end, size - 1) };
}

async function canAccessMessage(messageId: string, orgId: string, userId: string) {
  const [row] = await db.select({ id: messages.id, space_id: messages.space_id })
    .from(messages)
    .innerJoin(spaceMembers, and(
      eq(messages.space_id, spaceMembers.space_id),
      eq(spaceMembers.user_id, userId),
    ))
    .innerJoin(spaces, and(
      eq(messages.space_id, spaces.id),
      eq(spaces.org_id, orgId),
    ))
    .where(and(
      eq(messages.id, messageId),
      eq(messages.org_id, orgId),
      eq(messages.is_deleted, false),
      eq(spaces.is_archived, false),
    ))
    .limit(1);
  return row ?? null;
}

async function canAccessTask(taskId: string, orgId: string, userId: string) {
  const [row] = await db.select({ id: tasks.id })
    .from(tasks)
    .innerJoin(projects, eq(tasks.project_id, projects.id))
    .where(and(
      eq(tasks.id, taskId),
      eq(tasks.org_id, orgId),
      eq(tasks.is_deleted, false),
      eq(projects.org_id, orgId),
      eq(projects.is_deleted, false),
      eq(projects.is_archived, false),
      visibleTaskCondition(userId),
    ))
    .limit(1);
  return Boolean(row);
}

async function canAccessSpace(spaceId: string, orgId: string, userId: string, access: SpaceAccess = 'member') {
  const [row] = await db
    .select({ id: spaces.id })
    .from(spaces)
    .where(and(
      eq(spaces.id, spaceId),
      eq(spaces.org_id, orgId),
      spaceAccessSql(userId, access),
    ))
    .limit(1);
  return Boolean(row);
}

async function projectExists(projectId: string, orgId: string, userId: string) {
  const [row] = await db.select({ id: projects.id })
    .from(projects)
    .where(and(
      eq(projects.id, projectId),
      eq(projects.org_id, orgId),
      // A guest sees only connected projects (lib/project-visibility.ts).
      visibleProjectSql(userId),
      eq(projects.is_deleted, false),
      eq(projects.is_archived, false),
    ))
    .limit(1);
  return Boolean(row);
}

/** True when the caller may use this clip (see `accessibleClipSql`). Reading passes `'read'`; deleting keeps the default. */
export async function canAccessClip(clip: { id: string }, orgId: string, userId: string, access: SpaceAccess = 'member') {
  const [row] = await db.select({ id: clips.id })
    .from(clips)
    .where(and(eq(clips.id, clip.id), accessibleClipSql(orgId, userId, access)))
    .limit(1);
  return Boolean(row);
}

async function serializeClipForViewer(
  clip: typeof clips.$inferSelect,
  orgId: string,
  userId: string,
) {
  if (clip.context_type === 'task' && !(await canAccessTask(clip.context_id, orgId, userId))) {
    // A clip can be visible through its destination space even when its linked
    // task is restricted. Keep the playable clip visible without exposing the
    // restricted task's direct identifier.
    return { ...clip, context_id: null };
  }
  // Likewise a project a guest may not see (lib/project-visibility.ts).
  if (clip.context_type === 'project' && clip.context_id) {
    const [hidden] = (await db.execute(sql`SELECT ${projectHiddenFromGuestSql(userId, sql`${clip.context_id}`, sql`${orgId}`)} AS hidden`) as any).rows ?? [];
    if (hidden?.hidden === true) return { ...clip, context_id: null };
  }
  return clip;
}

async function serializeClipsForViewer(
  rows: Array<typeof clips.$inferSelect>,
  orgId: string,
  userId: string,
) {
  const taskIds = [...new Set(rows.filter((c) => c.context_type === 'task' && c.context_id).map((c) => c.context_id))];
  const projectIds = [...new Set(rows.filter((c) => c.context_type === 'project' && c.context_id).map((c) => c.context_id))];

  const [visibleTaskRows, hiddenProjectRows] = await Promise.all([
    taskIds.length > 0
      ? db.select({ id: tasks.id })
          .from(tasks)
          .innerJoin(projects, eq(tasks.project_id, projects.id))
          .where(and(
            inArray(tasks.id, taskIds),
            eq(tasks.org_id, orgId),
            eq(tasks.is_deleted, false),
            eq(projects.org_id, orgId),
            eq(projects.is_deleted, false),
            eq(projects.is_archived, false),
            visibleTaskCondition(userId),
          ))
      : Promise.resolve([]),
    projectIds.length > 0
      ? db.select({ id: projects.id })
          .from(projects)
          .where(and(
            inArray(projects.id, projectIds),
            eq(projects.org_id, orgId),
            sql`${visibleProjectSql(userId)} IS NOT TRUE`,
          ))
      : Promise.resolve([]),
  ]);

  const visibleTaskIds = new Set(visibleTaskRows.map((row) => row.id));
  const hiddenProjectIds = new Set(hiddenProjectRows.map((row) => row.id));

  return rows.map((clip) => {
    if (clip.context_type === 'task' && !visibleTaskIds.has(clip.context_id)) {
      return { ...clip, context_id: null };
    }
    if (clip.context_type === 'project' && clip.context_id && hiddenProjectIds.has(clip.context_id)) {
      return { ...clip, context_id: null };
    }
    return clip;
  });
}

// POST /api/clips — stream-upload a clip recording
clipRoutes.post(
  '/',
  async (c, next) => {
    const user = c.get('user');
    if (!user?.id || !user.org_id) {
      return c.json({ error: 'Authentication required', code: 'NO_TOKEN' }, 401);
    }
    return next();
  },
  async (c) => {
  let uploadedKey: string | null = null;
  let written = false;
  try {
    const user = c.get('user');
    const lengthHeader = c.req.header('Content-Length') ?? '';
    const declaredBytes = c.req.header('Transfer-Encoding') === undefined && /^\d+$/.test(lengthHeader)
      ? Number(lengthHeader)
      : null;
    if (declaredBytes !== null && declaredBytes > CLIP_MAX_BODY_BYTES) {
      return c.json({ error: 'Clip too large (max 50MB)', code: 'FILE_TOO_LARGE' }, 413);
    }

    const parsed = await parseClipUploadStream(
      c.req.raw.body,
      c.req.header('Content-Type') ?? '',
      c.req.raw.signal,
      Math.min(declaredBytes ?? MAX_CLIP_BYTES, MAX_CLIP_BYTES),
    );
    const { fields, file } = parsed;
    const contextType = fields['context_type'] || 'space';
    const contextId = fields['context_id'] ?? '';
    const spaceId = fields['space_id'];
    const parentId = fields['parent_id'];
    const durationStr = fields['duration'];

    if (!file) {
      return c.json({ error: 'No file provided', code: 'VALIDATION_ERROR' }, 400);
    }
    uploadedKey = file.key;
    const cleanupUploaded = async () => {
      if (uploadedKey && !written) {
        await clipFiles.delete(uploadedKey).catch(() => undefined);
        uploadedKey = null;
      }
    };

    if (!contextId) {
      await cleanupUploaded();
      return c.json({ error: 'context_id is required', code: 'VALIDATION_ERROR' }, 400);
    }

    if (!['space', 'thread', 'task', 'project'].includes(contextType)) {
      await cleanupUploaded();
      return c.json({ error: 'Invalid context_type', code: 'VALIDATION_ERROR' }, 400);
    }

    const targetSpaceId = spaceId || (contextType === 'space' ? contextId : null);
    if (!targetSpaceId) {
      await cleanupUploaded();
      return c.json({ error: 'space_id is required for this clip context', code: 'VALIDATION_ERROR' }, 400);
    }
    const spaceRefusal = async () => {
      const [targetSpace] = await db.select({ is_archived: spaces.is_archived })
        .from(spaces)
        .innerJoin(spaceMembers, and(eq(spaceMembers.space_id, spaces.id), eq(spaceMembers.user_id, user.id)))
        .where(and(eq(spaces.id, targetSpaceId), eq(spaces.org_id, user.org_id)))
        .limit(1);
      if (!targetSpace) {
        await cleanupUploaded();
        return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
      }
      if (targetSpace.is_archived) {
        await cleanupUploaded();
        return c.json({ error: 'This space is archived', code: 'SPACE_ARCHIVED' }, 409);
      }
      return null;
    };
    const refusal = await spaceRefusal();
    if (refusal) return refusal;
    // A message is not found either when the space was archived, or the seat lost, since the check above: that answer goes first.
    if (contextType === 'thread') {
      const parent = await canAccessMessage(contextId, user.org_id, user.id);
      if (!parent) {
        const ref = await spaceRefusal();
        if (ref) return ref;
        await cleanupUploaded();
        return c.json({ error: 'Thread not found', code: 'NOT_FOUND' }, 404);
      }
      if (targetSpaceId && parent.space_id !== targetSpaceId) {
        await cleanupUploaded();
        return c.json({ error: 'Thread is not in this space', code: 'VALIDATION_ERROR' }, 400);
      }
    }
    if (contextType === 'task' && !(await canAccessTask(contextId, user.org_id, user.id))) {
      await cleanupUploaded();
      return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);
    }
    if (contextType === 'project' && !(await projectExists(contextId, user.org_id, user.id))) {
      await cleanupUploaded();
      return c.json({ error: 'Project not found', code: 'NOT_FOUND' }, 404);
    }
    if (parentId) {
      const parent = await canAccessMessage(parentId, user.org_id, user.id);
      if (!parent) {
        const ref = await spaceRefusal();
        if (ref) return ref;
        await cleanupUploaded();
        return c.json({ error: 'Parent message not found', code: 'NOT_FOUND' }, 404);
      }
      if (targetSpaceId && parent.space_id !== targetSpaceId) {
        await cleanupUploaded();
        return c.json({ error: 'Parent message is not in this space', code: 'VALIDATION_ERROR' }, 400);
      }
    }

    // Look up user name and thread root in parallel
    const [[userRecord], threadId] = await Promise.all([
      db.select({ name: users.name, kind: users.kind })
        .from(users).where(eq(users.id, user.id)).limit(1),
      parentId ? threadRootId(parentId, user.org_id) : Promise.resolve(null),
    ]);
    const userName = userRecord?.name || 'Unknown';
    const fileKey = file.key;

    // The clip, its placeholder message in the space/thread and their link are saved together, while the person's seat
    // is held. When nothing is saved, the stored file goes. Once all is written only the commit is left, and the clip may
    // be there although its answer was lost: then the file stays.
    const saved = await againAfterDeadlock(() => db.transaction(async (tx) => {
      const room = await holdRoomForMember(tx, targetSpaceId, user.id);
      if (!room) return null;
      if (room.is_archived) return 'archived' as const;
      const [clip] = await tx.insert(clips).values({
        org_id: user.org_id,
        space_id: targetSpaceId || null,
        context_type: contextType as any,
        context_id: contextId,
        mode: 'async',
        created_by: user.id,
        duration_s: parseRecordedSeconds(durationStr),
        file_key: fileKey,
        file_size: file.size,
        mime_type: file.type || 'audio/webm',
        status: 'transcribing',
        participants: [{ id: user.id, name: userName }],
      }).returning();
      const [msg] = await tx.insert(messages).values({
        org_id: user.org_id,
        space_id: targetSpaceId || contextId,
        user_id: user.id,
        content: `[[clip:${clip!.id}:uploading]]`,
        parent_id: threadId,
        metadata: { clip_id: clip!.id, clip_status: 'processing' },
      }).returning();
      await tx.update(clips)
        .set({ message_id: msg!.id })
        .where(eq(clips.id, clip!.id));
      written = true;
      return { clip, msg };
    })).catch(async (error) => {
      if (!written) await cleanupUploaded();
      throw error;
    });
    if (!saved || saved === 'archived') {
      await cleanupUploaded();
      return saved ? c.json({ error: 'This space is archived', code: 'SPACE_ARCHIVED' }, 409)
        : c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
    }
    const { clip, msg } = saved;

    // Broadcast the message in real time
    const io = getIO();
    await emitCurrentMessageToSpaceViewers(io, targetSpaceId, 'message:new', {
      id: msg!.id,
      content: msg!.content,
      user_id: user.id,
      user_name: userName,
      user_avatar: null,
      is_deleted: false,
      edited_at: null,
      created_at: msg!.created_at,
      reactions: [],
      reply_count: 0,
      latest_reply_at: null,
      file_ids: [],
      files: [],
      metadata: { clip_id: clip!.id, clip_status: 'processing' },
      space_id: targetSpaceId || contextId,
      parent_id: msg!.parent_id,
    });

    // Enqueue transcription + summarization job
    await enqueue(QUEUE_NAMES.AGENT_JOBS, 'clip-process', {
      clip_id: clip!.id,
      org_id: user.org_id,
      message_id: msg!.id,
      space_id: targetSpaceId || contextId,
      file_key: fileKey,
      context_type: contextType,
      context_id: contextId,
      user_id: user.id,
      user_name: userName,
    });

    return c.json({
      id: clip!.id,
      message_id: msg!.id,
      user_kind: userRecord?.kind ?? 'human',
      status: 'transcribing',
    }, 201);
  } catch (err) {
    if (uploadedKey && !written) {
      await clipFiles.delete(uploadedKey).catch(() => undefined);
    }
    if (err instanceof ClipBodyTooLargeError) return c.json({ error: 'Clip too large (max 50MB)', code: 'FILE_TOO_LARGE' }, 413);
    if (err instanceof ClipTooLargeError) return c.json({ error: 'Clip too large (max 50MB)', code: 'FILE_TOO_LARGE' }, 400);
    if (err instanceof ClipFormUnreadableError) return c.json({ error: 'Invalid clip upload', code: 'VALIDATION_ERROR' }, 400);
    if (err instanceof WorkspaceLimitError) return limitResponse(c, err);
    console.error('[clips] Upload failed:');
    return c.json({ error: 'Failed to upload clip', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/clips/:id — get clip details
clipRoutes.get('/:id', async (c) => {
  try {
    const user = c.get('user');
    const clipId = c.req.param('id');

    const [clip] = await db.select()
      .from(clips)
      .where(and(eq(clips.id, clipId), accessibleClipSql(user.org_id, user.id, 'read')))
      .limit(1);

    if (!clip) {
      return c.json({ error: 'Clip not found', code: 'NOT_FOUND' }, 404);
    }

    return c.json(await serializeClipForViewer(clip, user.org_id, user.id));
  } catch (err) {
    console.error('[clips] Get failed:');
    return c.json({ error: 'Failed to get clip', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/clips/:id/audio — stream clip audio with Content-Length and HTTP Range/206
clipRoutes.get('/:id/audio', async (c) => {
  try {
    const user = c.get('user');
    const clipId = c.req.param('id');

    const [clip] = await db.select()
      .from(clips)
      .where(and(eq(clips.id, clipId), accessibleClipSql(user.org_id, user.id, 'read')))
      .limit(1);

    if (!clip) {
      return c.json({ error: 'Clip not found', code: 'NOT_FOUND' }, 404);
    }

    let handle: Awaited<ReturnType<typeof open>> | null = null;
    try {
      const filePath = await clipFiles.locate(clip.file_key);
      handle = await open(filePath, 'r');
      const info = await handle.stat();
      const totalSize = info.size;
      const baseHeaders: Record<string, string> = {
        'Content-Type': clip.mime_type,
        // Sent as a download like every other file route (check 14.3). The
        // player fetches the bytes and plays them from memory, so this does
        // not change playback.
        'Content-Disposition': `attachment; filename="clip-${clipId}.${clipFormatOfFile(clip.file_key)}"`,
        // Clip visibility follows mutable space membership. Never allow an
        // authenticated response to become a shared/public cache entry.
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Accept-Ranges': 'bytes',
      };

      const range = parseByteRange(c.req.header('Range'), totalSize);
      if (range === 'unsatisfiable') {
        await handle.close().catch(() => undefined);
        handle = null;
        return new Response(null, {
          status: 416,
          headers: { ...baseHeaders, 'Content-Range': `bytes */${totalSize}` },
        });
      }

      const start = range ? range.start : 0;
      const end = range ? range.end : Math.max(0, totalSize - 1);
      const length = totalSize === 0 ? 0 : end - start + 1;
      const headers: Record<string, string> = {
        ...baseHeaders,
        'Content-Length': String(length),
        ...(range ? { 'Content-Range': `bytes ${start}-${end}/${totalSize}` } : {}),
      };
      const status = range ? 206 : 200;

      if (c.req.method === 'HEAD' || length === 0) {
        await handle.close().catch(() => undefined);
        handle = null;
        return new Response(null, { status, headers });
      }

      const nodeStream = handle.createReadStream({
        start,
        end,
        highWaterMark: 64 * 1024,
        autoClose: true,
      });
      handle = null;
      const webStream = Readable.toWeb(nodeStream, {
        strategy: new ByteLengthQueuingStrategy({ highWaterMark: 64 * 1024 }),
      }) as unknown as ReadableStream<Uint8Array>;
      return new Response(webStream, { status, headers });
    } catch {
      await handle?.close().catch(() => undefined);
      return c.json({ error: 'Clip file not found on disk', code: 'FILE_MISSING' }, 404);
    }
  } catch (err) {
    console.error('[clips] Audio serve failed:');
    return c.json({ error: 'Failed to serve clip', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/clips/space/:spaceId — list clips in a space
clipRoutes.get('/space/:spaceId', async (c) => {
  try {
    const user = c.get('user');
    const spaceId = c.req.param('spaceId');

    // Reading: a member of the space, or a member of the workspace (never a
    // guest) reading a public space before joining it.
    const canRead = await canAccessSpace(spaceId, user.org_id, user.id, 'read');
    if (!canRead) {
      return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
    }

    // Being able to read the space is not enough: each clip must also pass
    // the check its own routes use (for example, its message was not deleted).
    const result = await db.select()
      .from(clips)
      .where(and(
        eq(clips.space_id, spaceId),
        accessibleClipSql(user.org_id, user.id, 'read'),
      ))
      .orderBy(desc(clips.created_at))
      .limit(50);

    return c.json(await serializeClipsForViewer(result, user.org_id, user.id));
  } catch (err) {
    console.error('[clips] List failed:');
    return c.json({ error: 'Failed to list clips', code: 'INTERNAL_ERROR' }, 500);
  }
});

// DELETE /api/clips/:id — soft delete
clipRoutes.delete('/:id', async (c) => {
  try {
    const user = c.get('user');
    const clipId = c.req.param('id');

    const [clip] = await db.select()
      .from(clips)
      .where(and(eq(clips.id, clipId), accessibleClipSql(user.org_id, user.id, 'member')))
      .limit(1);

    if (!clip) {
      return c.json({ error: 'Clip not found', code: 'NOT_FOUND' }, 404);
    }

    if (clip.created_by !== user.id) {
      return c.json({ error: 'Not authorized', code: 'UNAUTHORIZED' }, 403);
    }

    await db.update(clips)
      .set({ is_deleted: true })
      .where(eq(clips.id, clipId));

    return c.json({ ok: true });
  } catch (err) {
    console.error('[clips] Delete failed:');
    return c.json({ error: 'Failed to delete clip', code: 'INTERNAL_ERROR' }, 500);
  }
});

// Clip routes — upload, process, retrieve, play async voice/video clips
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { eq, and, desc, sql } from 'drizzle-orm';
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
import { WorkspaceLimitError, limitResponse } from '../lib/workspace-limits.js';
import { accessibleClipSql, spaceAccessSql, type SpaceAccess } from '../lib/clip-visibility.js';
import { clipFiles } from '../lib/uploaded-media.js';
import { clipFormatOfFile, clipFormatOfType } from '../lib/clip-format.js';
import { parseRecordedSeconds } from '../lib/clip-summary.js';
import { announceChatMessage, getReplyStats } from '../lib/announce-chat-message.js';
import { announcingMessage, enqueueMessageAlerts } from '../lib/message-alerts.js';
import { roomMessageDeleted } from '../lib/room-notices.js';

export const clipRoutes = new Hono();
export const MAX_CLIP_BYTES = 50 * 1024 * 1024;
export const CLIP_MAX_BODY_BYTES = MAX_CLIP_BYTES + 1024 * 1024;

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
  // Defense-in-depth: never expose a space or thread context_id outside the
  // destination space when the viewer cannot read that source space.
  if (clip.context_type === 'space' && clip.context_id && clip.context_id !== clip.space_id) {
    if (!(await canAccessSpace(clip.context_id, orgId, userId, 'read'))) {
      return { ...clip, context_id: null };
    }
  }
  if (clip.context_type === 'thread' && clip.context_id) {
    const [msgSpace] = await db.select({ space_id: messages.space_id })
      .from(messages)
      .where(and(eq(messages.id, clip.context_id), eq(messages.org_id, orgId)))
      .limit(1);
    if (!msgSpace || (msgSpace.space_id !== clip.space_id && !(await canAccessSpace(msgSpace.space_id, orgId, userId, 'read')))) {
      return { ...clip, context_id: null };
    }
  }
  return clip;
}

// POST /api/clips — upload a clip recording
clipRoutes.post(
  '/',
  async (c, next) => {
    const user = c.get('user');
    if (!user?.id || !user.org_id) {
      return c.json({ error: 'Authentication required', code: 'NO_TOKEN' }, 401);
    }
    return next();
  },
  bodyLimit({
    maxSize: CLIP_MAX_BODY_BYTES,
    onError: (c) => c.json({ error: 'Clip too large (max 50MB)', code: 'FILE_TOO_LARGE' }, 413),
  }),
  async (c) => {
  let announced: (() => void) | undefined;
  try {
    const user = c.get('user');
    const body = await c.req.parseBody();
    const file = body['file'];
    const contextType = (body['context_type'] as string) || 'space';
    const contextId = body['context_id'] as string;
    const spaceId = body['space_id'] as string | undefined;
    const parentId = body['parent_id'] as string | undefined; // thread parent message ID
    const durationStr = body['duration'] as string | undefined;

    if (!file || typeof file === 'string') {
      return c.json({ error: 'No file provided', code: 'VALIDATION_ERROR' }, 400);
    }

    if (!contextId) {
      return c.json({ error: 'context_id is required', code: 'VALIDATION_ERROR' }, 400);
    }

    // Max 50MB (5 min audio is typically 2-5MB, video up to 30MB)
    if (file.size > MAX_CLIP_BYTES) {
      return c.json({ error: 'Clip too large (max 50MB)', code: 'FILE_TOO_LARGE' }, 400);
    }

    if (!['space', 'thread', 'task', 'project'].includes(contextType)) {
      return c.json({ error: 'Invalid context_type', code: 'VALIDATION_ERROR' }, 400);
    }

    const targetSpaceId = spaceId || (contextType === 'space' ? contextId : null);
    if (!targetSpaceId) {
      return c.json({ error: 'space_id is required for this clip context', code: 'VALIDATION_ERROR' }, 400);
    }
    if (contextType === 'space' && spaceId && spaceId !== contextId) {
      return c.json({ error: 'context_id must match space_id', code: 'VALIDATION_ERROR' }, 400);
    }
    const isMember = await canAccessSpace(targetSpaceId, user.org_id, user.id);
    if (!isMember) {
      return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
    }
    if (contextType === 'thread') {
      const parent = await canAccessMessage(contextId, user.org_id, user.id);
      if (!parent) return c.json({ error: 'Thread not found', code: 'NOT_FOUND' }, 404);
      if (targetSpaceId && parent.space_id !== targetSpaceId) {
        return c.json({ error: 'Thread is not in this space', code: 'VALIDATION_ERROR' }, 400);
      }
    }
    if (contextType === 'task' && !(await canAccessTask(contextId, user.org_id, user.id))) {
      return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);
    }
    if (contextType === 'project' && !(await projectExists(contextId, user.org_id, user.id))) {
      return c.json({ error: 'Project not found', code: 'NOT_FOUND' }, 404);
    }
    if (parentId) {
      const parent = await canAccessMessage(parentId, user.org_id, user.id);
      if (!parent) return c.json({ error: 'Parent message not found', code: 'NOT_FOUND' }, 404);
      if (targetSpaceId && parent.space_id !== targetSpaceId) {
        return c.json({ error: 'Parent message is not in this space', code: 'VALIDATION_ERROR' }, 400);
      }
    }

    let threadId: string | null = null;
    if (contextType === 'thread') {
      const contextThreadRoot = await threadRootId(contextId, user.org_id);
      if (parentId) {
        const parentThreadRoot = await threadRootId(parentId, user.org_id);
        if (parentThreadRoot !== contextThreadRoot) {
          return c.json({ error: 'parent_id must belong to the same thread as context_id', code: 'VALIDATION_ERROR' }, 400);
        }
      }
      threadId = contextThreadRoot;
    } else if (parentId) {
      threadId = await threadRootId(parentId, user.org_id);
    }

    // Look up user name
    const [userRecord] = await db.select({ name: users.name, kind: users.kind })
      .from(users).where(eq(users.id, user.id)).limit(1);
    const userName = userRecord?.name || 'Unknown';

    const buffer = Buffer.from(await file.arrayBuffer());
    const fileKey = `${randomUUID()}.${clipFormatOfType(file.type)}`;

    // The hosted storage limit applies (file-store.ts put).
    await clipFiles.put(fileKey, buffer);

    // The clip, its placeholder message in the space/thread and their link are saved together, while the person's seat
    // is held. When nothing is saved, the stored file goes. Once all is written only the commit is left, and the clip may
    // be there although its answer was lost: then the file stays.
    let written = false;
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
      await enqueueMessageAlerts(tx, {
        orgId: user.org_id,
        spaceId: targetSpaceId,
        messageId: msg!.id,
        senderId: user.id,
        mentionedUserIds: [],
        nativeRecipientIds: [],
        plainBroadcasts: true,
        content: msg!.content,
        parentId: threadId,
      });
      announced?.();
      announced = announcingMessage(msg!.id);
      written = true;
      return { clip, msg };
    })).catch(async (error) => {
      if (!written) await clipFiles.delete(fileKey);
      throw error;
    });
    if (!saved || saved === 'archived') {
      await clipFiles.delete(fileKey);
      return saved ? c.json({ error: 'This space is archived', code: 'SPACE_ARCHIVED' }, 409)
        : c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
    }
    const { clip, msg } = saved;

    // Broadcast the message (and thread stats when replying to a thread) in real time
    await announceChatMessage({
      spaceId: targetSpaceId,
      message: {
        ...msg!,
        user_name: userName,
        user_avatar: null,
        reactions: [],
        reply_count: 0,
        latest_reply_at: null,
        file_ids: [],
        files: [],
        metadata: { clip_id: clip!.id, clip_status: 'processing' },
      },
      typedContent: '',
      parentId: msg!.parent_id,
    });
    announced?.();
    announced = undefined;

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
    if (err instanceof WorkspaceLimitError) return limitResponse(c, err);
    console.error('[clips] Upload failed:');
    return c.json({ error: 'Failed to upload clip', code: 'INTERNAL_ERROR' }, 500);
  } finally {
    announced?.();
  }
});

// GET /api/clips/:id — get clip details
clipRoutes.get('/:id', async (c) => {
  try {
    const user = c.get('user');
    const clipId = c.req.param('id');

    const [clip] = await db.select()
      .from(clips)
      .where(and(eq(clips.id, clipId), eq(clips.org_id, user.org_id)))
      .limit(1);

    if (!clip || !(await canAccessClip(clip, user.org_id, user.id, 'read'))) {
      return c.json({ error: 'Clip not found', code: 'NOT_FOUND' }, 404);
    }

    return c.json(await serializeClipForViewer(clip, user.org_id, user.id));
  } catch (err) {
    console.error('[clips] Get failed:');
    return c.json({ error: 'Failed to get clip', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/clips/:id/audio — stream clip audio
clipRoutes.get('/:id/audio', async (c) => {
  try {
    const user = c.get('user');
    const clipId = c.req.param('id');

    const [clip] = await db.select()
      .from(clips)
      .where(and(eq(clips.id, clipId), eq(clips.org_id, user.org_id)))
      .limit(1);

    if (!clip || !(await canAccessClip(clip, user.org_id, user.id, 'read'))) {
      return c.json({ error: 'Clip not found', code: 'NOT_FOUND' }, 404);
    }

    try {
      const data = await clipFiles.get(clip.file_key);
      // The bytes as read: a clip can be large, so no second copy.
      return new Response(data as Buffer<ArrayBuffer>, {
        headers: {
          'Content-Type': clip.mime_type,
          // Sent as a download like every other file route (check 14.3). The
          // player fetches the bytes and plays them from memory, so this does
          // not change playback.
          'Content-Disposition': `attachment; filename="clip-${clipId}.${clipFormatOfFile(clip.file_key)}"`,
          // Clip visibility follows mutable space membership. Never allow an
          // authenticated response to become a shared/public cache entry.
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    } catch {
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

    return c.json(await Promise.all(
      result.map((clip) => serializeClipForViewer(clip, user.org_id, user.id)),
    ));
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
      .where(and(eq(clips.id, clipId), eq(clips.org_id, user.org_id)))
      .limit(1);

    if (!clip || !(await canAccessClip(clip, user.org_id, user.id))) {
      return c.json({ error: 'Clip not found', code: 'NOT_FOUND' }, 404);
    }

    if (clip.created_by !== user.id) {
      return c.json({ error: 'Not authorized', code: 'UNAUTHORIZED' }, 403);
    }

    const deletedMessage = await againAfterDeadlock(() => db.transaction(async (tx) => {
      await tx.update(clips)
        .set({ is_deleted: true })
        .where(and(eq(clips.id, clipId), eq(clips.org_id, user.org_id)));

      if (!clip.message_id) return null;
      const [deleted] = await tx.update(messages)
        .set({ is_deleted: true })
        .where(and(
          eq(messages.id, clip.message_id),
          eq(messages.org_id, user.org_id),
          eq(messages.is_deleted, false),
        ))
        .returning({
          id: messages.id,
          space_id: messages.space_id,
          parent_id: messages.parent_id,
          removed_reply_at: sql<string>`to_char(${messages.created_at}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
        });
      return deleted ?? null;
    }));

    if (deletedMessage) {
      if (!deletedMessage.parent_id) {
        await roomMessageDeleted({ orgId: user.org_id, spaceId: deletedMessage.space_id, messageId: deletedMessage.id });
      }
      const io = getIO();
      if (io) {
        io.to(`space:${deletedMessage.space_id}`).emit('message:deleted', {
          id: deletedMessage.id,
          space_id: deletedMessage.space_id,
        });
        if (deletedMessage.parent_id) {
          const stats = (await getReplyStats([deletedMessage.parent_id])).get(deletedMessage.parent_id);
          io.to(`space:${deletedMessage.space_id}`).emit('thread:updated', {
            parent_id: deletedMessage.parent_id,
            removed_reply_at: deletedMessage.removed_reply_at,
            reply_count: stats?.reply_count ?? 0,
            latest_reply_at: stats?.latest_reply_at ?? null,
          });
        }
      }
    }

    return c.json({ ok: true });
  } catch (err) {
    console.error('[clips] Delete failed:');
    return c.json({ error: 'Failed to delete clip', code: 'INTERNAL_ERROR' }, 500);
  }
});

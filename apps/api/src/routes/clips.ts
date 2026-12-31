// Clip routes — upload, process, retrieve, play async voice/video clips
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { eq, and, desc, sql } from 'drizzle-orm';
import { announceChatMessage } from '../lib/announce-chat-message.js';
import { db } from '../lib/db.js';
import { againAfterDeadlock } from '../lib/deadlock.js';
import { announcingMessage, enqueueMessageAlerts } from '../lib/message-alerts.js';
import { holdRoomForMember } from '../lib/space-membership.js';
import { threadRootId } from '../lib/thread-root.js';
import { clips, messages, projects, spaceMembers, spaces, tasks, users } from '@deft/db/schema';
import { enqueue, QUEUE_NAMES } from '../lib/queues.js';
import { randomUUID } from 'node:crypto';
import { visibleTaskCondition } from '../lib/task-visibility.js';
import { projectHiddenFromGuestSql, visibleProjectSql } from '../lib/project-visibility.js';
import { WorkspaceLimitError, limitResponse } from '../lib/workspace-limits.js';
import { accessibleClipSql, spaceAccessSql, type SpaceAccess } from '../lib/clip-visibility.js';
import { clipFiles } from '../lib/uploaded-media.js';
import { clipFormatOfFile, clipFormatOfType } from '../lib/clip-format.js';
import { parseRecordedSeconds } from '../lib/clip-summary.js';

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
  const release = () => {
    announced?.();
    announced = undefined;
  };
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
    const spaceRefusal = async () => {
      const [targetSpace] = await db.select({ is_archived: spaces.is_archived })
        .from(spaces)
        .innerJoin(spaceMembers, and(eq(spaceMembers.space_id, spaces.id), eq(spaceMembers.user_id, user.id)))
        .where(and(eq(spaces.id, targetSpaceId), eq(spaces.org_id, user.org_id)))
        .limit(1);
      if (!targetSpace) return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
      if (targetSpace.is_archived) return c.json({ error: 'This space is archived', code: 'SPACE_ARCHIVED' }, 409);
      return null;
    };
    const refusal = await spaceRefusal();
    if (refusal) return refusal;
    if (contextType === 'space' && contextId !== targetSpaceId) {
      return c.json({ error: 'Clip context is not in this space', code: 'VALIDATION_ERROR' }, 400);
    }
    // A message is not found either when the space was archived, or the seat lost, since the check above: that answer goes first.
    if (contextType === 'thread') {
      const parent = await canAccessMessage(contextId, user.org_id, user.id);
      if (!parent) return (await spaceRefusal()) ?? c.json({ error: 'Thread not found', code: 'NOT_FOUND' }, 404);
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
      if (!parent) return (await spaceRefusal()) ?? c.json({ error: 'Parent message not found', code: 'NOT_FOUND' }, 404);
      if (targetSpaceId && parent.space_id !== targetSpaceId) {
        return c.json({ error: 'Parent message is not in this space', code: 'VALIDATION_ERROR' }, 400);
      }
    }

    // Look up user name and avatar
    const [userRecord] = await db.select({ name: users.name, avatar_url: users.avatar_url, kind: users.kind })
      .from(users).where(eq(users.id, user.id)).limit(1);
    const userName = userRecord?.name || 'Unknown';

    const buffer = Buffer.from(await file.arrayBuffer());
    const fileKey = `${randomUUID()}.${clipFormatOfType(file.type)}`;

    const threadId = parentId ? await threadRootId(parentId, user.org_id) : null;

    // The hosted storage limit applies (file-store.ts put).
    await clipFiles.put(fileKey, buffer);

    // The clip, its placeholder message in the space/thread, their link and the alert/processing jobs are saved
    // together while the person's seat is held. When nothing is saved, the stored file goes. Once all is written only
    // the commit is left, and the clip may be there although its answer was lost: then the file stays.
    let written = false;
    const saved = await againAfterDeadlock(async () => {
      written = false;
      release();
      try {
        return await db.transaction(async (tx) => {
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
          if (!clip) throw new Error('Failed to persist clip');
          const [msg] = await tx.insert(messages).values({
            org_id: user.org_id,
            space_id: targetSpaceId,
            user_id: user.id,
            content: `[[clip:${clip.id}:uploading]]`,
            parent_id: threadId,
            metadata: { clip_id: clip.id, clip_status: 'processing' },
          }).returning();
          if (!msg) throw new Error('Failed to persist clip message');
          await tx.update(clips)
            .set({ message_id: msg.id })
            .where(eq(clips.id, clip.id));
          await enqueueMessageAlerts(tx, {
            orgId: user.org_id,
            spaceId: targetSpaceId,
            messageId: msg.id,
            senderId: user.id,
            mentionedUserIds: [],
            nativeRecipientIds: [],
            content: msg.content,
            parentId: threadId,
          });
          await enqueue(QUEUE_NAMES.AGENT_JOBS, 'clip-process', {
            clip_id: clip.id,
            org_id: user.org_id,
            message_id: msg.id,
            space_id: targetSpaceId,
            file_key: fileKey,
            context_type: contextType,
            context_id: contextId,
            user_id: user.id,
            user_name: userName,
          }, {
            executor: tx,
            orgId: user.org_id,
            dedupeKey: `clip-process:${clip.id}`,
          });
          announced = announcingMessage(msg.id);
          written = true;
          return { clip, msg };
        });
      } catch (error) {
        release();
        throw error;
      }
    }).catch(async (error) => {
      if (!written) await clipFiles.delete(fileKey);
      throw error;
    });
    if (!saved || saved === 'archived') {
      await clipFiles.delete(fileKey);
      return saved ? c.json({ error: 'This space is archived', code: 'SPACE_ARCHIVED' }, 409)
        : c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
    }
    const { clip, msg } = saved;

    // Broadcast the message (and thread counts for replies) before releasing the alert wait.
    await announceChatMessage({
      spaceId: targetSpaceId,
      message: {
        ...msg,
        user_name: userName,
        user_avatar: userRecord?.avatar_url ?? null,
        user_kind: userRecord?.kind,
        reactions: [],
        reply_count: 0,
        latest_reply_at: null,
        file_ids: [],
        files: [],
      },
      typedContent: '',
      parentId: msg.parent_id,
    });
    release();

    return c.json({
      id: clip.id,
      message_id: msg.id,
      user_kind: userRecord?.kind ?? 'human',
      status: 'transcribing',
    }, 201);
  } catch (err) {
    if (err instanceof WorkspaceLimitError) return limitResponse(c, err);
    console.error('[clips] Upload failed:');
    return c.json({ error: 'Failed to upload clip', code: 'INTERNAL_ERROR' }, 500);
  } finally {
    release();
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

    await db.update(clips)
      .set({ is_deleted: true })
      .where(eq(clips.id, clipId));

    return c.json({ ok: true });
  } catch (err) {
    console.error('[clips] Delete failed:');
    return c.json({ error: 'Failed to delete clip', code: 'INTERNAL_ERROR' }, 500);
  }
});

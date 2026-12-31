import { Hono } from 'hono';
import { eq, and, desc } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { avatarInRows, withAvatars } from '../lib/avatar-address.js';
import { pinnedMessages, messages, users } from '@deft/db/schema';
import { getIO } from '../socket.js';
import { canReadSpace, holdRoomForMember, requireSpaceMembership } from '../lib/space-membership.js';
import { againAfterDeadlock } from '../lib/deadlock.js';

export const pinRoutes = new Hono();

// POST /api/spaces/:spaceId/pins — pin a message
pinRoutes.post('/:spaceId/pins', async (c) => {
  const user = c.get('user');
  const spaceId = c.req.param('spaceId');
  const body = await c.req.json().catch(() => ({})) as { message_id?: unknown };
  const message_id = typeof body?.message_id === 'string' ? body.message_id : '';

  if (!message_id) return c.json({ error: 'message_id required', code: 'VALIDATION_ERROR' }, 400);

  const isMember = await requireSpaceMembership(spaceId, user.id, user.org_id);
  if (!isMember) return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);

  const outcome = await againAfterDeadlock(() => db.transaction(async (tx) => {
    const room = await holdRoomForMember(tx, spaceId, user.id);
    if (!room) return { status: 'forbidden' as const };
    if (room.is_archived) return { status: 'archived' as const };

    const [msg] = await tx.select({ id: messages.id, content: messages.content })
      .from(messages)
      .where(and(
        eq(messages.id, message_id),
        eq(messages.space_id, spaceId),
        eq(messages.org_id, user.org_id),
        eq(messages.is_deleted, false),
      ))
      .limit(1);
    if (!msg) return { status: 'not_found' as const };

    const [existing] = await tx.select({ id: pinnedMessages.id })
      .from(pinnedMessages)
      .where(and(eq(pinnedMessages.message_id, message_id), eq(pinnedMessages.space_id, spaceId)))
      .limit(1);
    if (existing) return { status: 'already_pinned' as const };

    const [pin] = await tx.insert(pinnedMessages).values({
      message_id, space_id: spaceId, pinned_by: user.id,
    }).returning();

    await tx.update(messages).set({ is_pinned: true })
      .where(and(
        eq(messages.id, message_id),
        eq(messages.space_id, spaceId),
        eq(messages.org_id, user.org_id),
        eq(messages.is_deleted, false),
      ));

    return { status: 'ok' as const, pin };
  }));

  if (outcome.status === 'forbidden') return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
  if (outcome.status === 'archived') return c.json({ error: 'This space is archived', code: 'SPACE_ARCHIVED' }, 409);
  if (outcome.status === 'not_found') return c.json({ error: 'Message not found', code: 'NOT_FOUND' }, 404);
  if (outcome.status === 'already_pinned') return c.json({ error: 'Already pinned', code: 'ALREADY_PINNED' }, 409);

  // Broadcast pin — no system message, just a socket event
  const io = getIO();
  if (io) {
    io.to(`space:${spaceId}`).emit('message:pinned', { message_id });
    // Also emit pins:updated so the pinned bar refreshes
    io.to(`space:${spaceId}`).emit('pins:updated', { space_id: spaceId });
  }

  return c.json(outcome.pin, 201);
});

// DELETE /api/spaces/:spaceId/pins/:messageId — unpin
pinRoutes.delete('/:spaceId/pins/:messageId', async (c) => {
  const user = c.get('user');
  const spaceId = c.req.param('spaceId');
  const messageId = c.req.param('messageId');

  const isMember = await requireSpaceMembership(spaceId, user.id, user.org_id);
  if (!isMember) return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);

  const outcome = await againAfterDeadlock(() => db.transaction(async (tx) => {
    const room = await holdRoomForMember(tx, spaceId, user.id);
    if (!room) return 'forbidden' as const;
    if (room.is_archived) return 'archived' as const;

    await tx.delete(pinnedMessages).where(and(eq(pinnedMessages.message_id, messageId), eq(pinnedMessages.space_id, spaceId)));
    // Bound to the authorized space and active org: a message id from another
    // space or org must not be touched through this space's URL.
    await tx.update(messages).set({ is_pinned: false })
      .where(and(eq(messages.id, messageId), eq(messages.space_id, spaceId), eq(messages.org_id, user.org_id)));
    return 'ok' as const;
  }));

  if (outcome === 'forbidden') return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
  if (outcome === 'archived') return c.json({ error: 'This space is archived', code: 'SPACE_ARCHIVED' }, 409);

  const io = getIO();
  if (io) {
    io.to(`space:${spaceId}`).emit('message:unpinned', { message_id: messageId });
    io.to(`space:${spaceId}`).emit('pins:updated', { space_id: spaceId });
  }

  return c.json({ success: true });
});

// GET /api/spaces/:spaceId/pins — get all pinned messages
pinRoutes.get('/:spaceId/pins', async (c) => {
  const user = c.get('user');
  const spaceId = c.req.param('spaceId');

  // Reading: a member of the space, or a member of the workspace (never a
  // guest) reading a public space before joining it. Pinning stays for members.
  const canRead = await canReadSpace(spaceId, user.id, user.org_id);
  if (!canRead) return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);

  const pins = await db.select({
    id: pinnedMessages.id,
    message_id: pinnedMessages.message_id,
    pinned_by: pinnedMessages.pinned_by,
    pinned_at: pinnedMessages.pinned_at,
    content: messages.content,
    // A reply opens in its thread.
    parent_id: messages.parent_id,
    user_id: messages.user_id,
    created_at: messages.created_at,
    author_name: users.name,
    author_avatar: avatarInRows(c),
  })
    .from(pinnedMessages)
    // A pinned message that was later deleted is left out: its text must not be returned.
    .innerJoin(messages, and(
      eq(pinnedMessages.message_id, messages.id),
      eq(messages.space_id, spaceId),
      eq(messages.org_id, user.org_id),
      eq(messages.is_deleted, false),
    ))
    .innerJoin(users, eq(messages.user_id, users.id))
    .where(eq(pinnedMessages.space_id, spaceId))
    .orderBy(desc(pinnedMessages.pinned_at));

  return c.json(await withAvatars(c, pins, 'user_id', 'author_avatar'));
});

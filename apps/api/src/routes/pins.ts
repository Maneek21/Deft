import { Hono } from 'hono';
import { eq, and, desc } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { againAfterDeadlock } from '../lib/deadlock.js';
import { avatarInRows, withAvatars } from '../lib/avatar-address.js';
import { pinnedMessages, messages, users } from '@deft/db/schema';
import { getIO } from '../socket.js';
import { canReadSpace, holdRoomForMember, requireSpaceMembership } from '../lib/space-membership.js';
import { isNotHiddenMessageSql } from '../lib/thread-turns.js';
import type { CoreDatabaseTransaction } from '../lib/database-transaction.js';

export const pinRoutes = new Hono();

/**
 * The message, and the room if the person has a seat in it, both held until `tx` ends. A pin and an unpin start with
 * this, so one ends before the other begins. The account goes first (holdRoom). The message goes before its space, as in
 * every update of a message (trigger on messages): the other way round the two would wait for each other.
 */
async function holdMessageAndRoom(
  tx: CoreDatabaseTransaction, at: { messageId: string; spaceId: string; orgId: string; userId: string; shownOnly?: boolean },
) {
  await tx.select({ id: users.id }).from(users).where(eq(users.id, at.userId)).for('key share');
  const [message] = await tx.select({ id: messages.id }).from(messages)
    .where(and(
      eq(messages.id, at.messageId),
      eq(messages.space_id, at.spaceId),
      eq(messages.org_id, at.orgId),
      at.shownOnly ? and(eq(messages.is_deleted, false), isNotHiddenMessageSql(messages.metadata)) : undefined,
    ))
    .for('no key update');
  return { message, room: await holdRoomForMember(tx, at.spaceId, at.userId) };
}

// POST /api/spaces/:spaceId/pins — pin a message
pinRoutes.post('/:spaceId/pins', async (c) => {
  const user = c.get('user');
  const spaceId = c.req.param('spaceId');
  const { message_id } = await c.req.json();

  if (!message_id) return c.json({ error: 'message_id required', code: 'VALIDATION_ERROR' }, 400);

  const isMember = await requireSpaceMembership(spaceId, user.id, user.org_id);
  if (!isMember) return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);

  const outcome = await againAfterDeadlock(() => db.transaction(async (tx) => {
    const { message, room } = await holdMessageAndRoom(tx, { messageId: message_id, spaceId, orgId: user.org_id, userId: user.id, shownOnly: true });
    if (!room) return { status: 403 as const, body: { error: 'Not a member of this space', code: 'FORBIDDEN' } };
    if (room.is_archived) return { status: 409 as const, body: { error: 'This space is archived', code: 'SPACE_ARCHIVED' } };
    if (!message) return { status: 404 as const, body: { error: 'Message not found', code: 'NOT_FOUND' } };

    const [existing] = await tx.select({ id: pinnedMessages.id })
      .from(pinnedMessages)
      .where(and(eq(pinnedMessages.message_id, message_id), eq(pinnedMessages.space_id, spaceId)))
      .limit(1);
    if (existing) return { status: 409 as const, body: { error: 'Already pinned', code: 'ALREADY_PINNED' } };

    const [pin] = await tx.insert(pinnedMessages).values({
      message_id, space_id: spaceId, pinned_by: user.id,
    }).returning();

    await tx.update(messages).set({ is_pinned: true })
      .where(and(eq(messages.id, message_id), eq(messages.space_id, spaceId), eq(messages.org_id, user.org_id)));

    return { status: 201 as const, body: pin };
  }));
  if (outcome.status !== 201) return c.json(outcome.body, outcome.status);

  // Broadcast pin — no system message, just a socket event
  const io = getIO();
  if (io) {
    io.to(`space:${spaceId}`).emit('message:pinned', { message_id });
    // Also emit pins:updated so the pinned bar refreshes
    io.to(`space:${spaceId}`).emit('pins:updated', { space_id: spaceId });
  }

  return c.json(outcome.body, 201);
});

// DELETE /api/spaces/:spaceId/pins/:messageId — unpin
pinRoutes.delete('/:spaceId/pins/:messageId', async (c) => {
  const user = c.get('user');
  const spaceId = c.req.param('spaceId');
  const messageId = c.req.param('messageId');

  const isMember = await requireSpaceMembership(spaceId, user.id, user.org_id);
  if (!isMember) return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);

  const done = await againAfterDeadlock(() => db.transaction(async (tx) => {
    // An archived space keeps its pins until a member takes them away.
    const { room } = await holdMessageAndRoom(tx, { messageId, spaceId, orgId: user.org_id, userId: user.id });
    if (!room) return false;
    await tx.delete(pinnedMessages).where(and(eq(pinnedMessages.message_id, messageId), eq(pinnedMessages.space_id, spaceId)));
    // Bound to the authorized space and active org: a message id from another
    // space or org must not be touched through this space's URL.
    await tx.update(messages).set({ is_pinned: false })
      .where(and(eq(messages.id, messageId), eq(messages.space_id, spaceId), eq(messages.org_id, user.org_id)));
    return true;
  }));
  if (!done) return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);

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
      isNotHiddenMessageSql(messages.metadata),
    ))
    .innerJoin(users, eq(messages.user_id, users.id))
    .where(eq(pinnedMessages.space_id, spaceId))
    .orderBy(desc(pinnedMessages.pinned_at));

  return c.json(await withAvatars(c, pins, 'user_id', 'author_avatar'));
});

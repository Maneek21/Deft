import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { users } from '@deft/db/schema';
import { DO_NOT_DISTURB_STATUS } from '../lib/do-not-disturb.js';
import { emitToVisiblePeople } from '../socket.js';

export const userStatusRoutes = new Hono();

// PATCH /api/users/status — set status
userStatusRoutes.patch('/status', async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => null);
  const { emoji, text, expires_at } = (body ?? {}) as Record<string, unknown>;
  const optionalText = (value: unknown) => value == null || typeof value === 'string';
  // Check every type before building the expiry date.
  if (!body || typeof body !== 'object' || !optionalText(emoji) || !optionalText(text) || !optionalText(expires_at)) {
    return c.json({ error: 'Invalid status', code: 'VALIDATION_ERROR' }, 400);
  }
  const expiresAt = expires_at ? new Date(expires_at as string) : null;
  if (expiresAt && Number.isNaN(expiresAt.getTime())) {
    return c.json({ error: 'Invalid status', code: 'VALIDATION_ERROR' }, 400);
  }

  await db.update(users).set({
    status_emoji: (emoji as string | null | undefined) || null,
    status_text: (text as string | null | undefined) || null,
    status_expires_at: expiresAt,
  }).where(eq(users.id, user.id));

  // Broadcast status change only to people who may see this user, plus actor's own sockets
  emitToVisiblePeople(user.org_id, user.id, 'user:status_changed', {
    user_id: user.id,
    status_emoji: emoji || null,
    status_text: text || null,
  });

  return c.json({ success: true });
});

// PATCH /api/users/dnd — set DND (uses status system)
userStatusRoutes.patch('/dnd', async (c) => {
  const user = c.get('user');
  const body = await c.req.json();
  const { enabled } = body;

  const emoji = enabled ? '🌙' : null;
  const text = enabled ? DO_NOT_DISTURB_STATUS : null;

  await db.update(users).set({
    status_emoji: emoji,
    status_text: text,
    status_expires_at: null,
  }).where(eq(users.id, user.id));

  emitToVisiblePeople(user.org_id, user.id, 'user:status_changed', {
    user_id: user.id,
    status_emoji: emoji,
    status_text: text,
    dnd: enabled,
  });

  return c.json({ success: true, dnd: enabled });
});

// DELETE /api/users/status — clear status
userStatusRoutes.delete('/status', async (c) => {
  const user = c.get('user');

  await db.update(users).set({
    status_emoji: null,
    status_text: null,
    status_expires_at: null,
  }).where(eq(users.id, user.id));

  emitToVisiblePeople(user.org_id, user.id, 'user:status_changed', {
    user_id: user.id,
    status_emoji: null,
    status_text: null,
  });

  return c.json({ success: true });
});

import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../lib/db.js';
import { users } from '@deft/db/schema';
import { MAX_MESSAGE_CONTENT_LENGTH } from '@deft/shared';
import { DO_NOT_DISTURB_STATUS } from '../lib/do-not-disturb.js';
import { emitToVisiblePeople } from '../socket.js';

export const userStatusRoutes = new Hono();

// Only spaces is empty. The Profile page takes a marker of 8 characters, and a
// text can be typed as a chat command, so it may be as long as a message.
const statusSchema = z.object({
  emoji: z.string().trim().max(32).nullable().optional(),
  text: z.string().trim().max(MAX_MESSAGE_CONTENT_LENGTH).nullable().optional(),
  expires_at: z.string().nullable().optional().refine((value) => !value || !Number.isNaN(new Date(value).getTime())),
});

const dndSchema = z.object({
  enabled: z.boolean(),
});

// PATCH /api/users/status — set status. A field that is not sent stays as it
// is, but a new marker or text takes nothing from Do Not Disturb, and nothing
// is taken from a status whose end time has passed.
userStatusRoutes.patch('/status', async (c) => {
  const user = c.get('user');
  const parsed = statusSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid status', code: 'VALIDATION_ERROR' }, 400);
  const { emoji, text, expires_at } = parsed.data;
  if (emoji === undefined && text === undefined && expires_at === undefined) {
    return c.json({ error: 'No fields to update', code: 'EMPTY_UPDATE' }, 400);
  }

  const saved = await db.transaction(async (tx) => {
    const [current] = await tx.select({ emoji: users.status_emoji, text: users.status_text, expiresAt: users.status_expires_at })
      .from(users).where(eq(users.id, user.id)).for('no key update');
    const over = !!current?.expiresAt && current.expiresAt.getTime() <= Date.now();
    const replaced = current?.text === DO_NOT_DISTURB_STATUS && (emoji !== undefined || text !== undefined);
    const live = over || replaced ? null : current;
    const status_emoji = emoji === undefined ? live?.emoji ?? null : emoji || null;
    const status_text = text === undefined ? live?.text ?? null : text || null;
    const end = expires_at === undefined ? live?.expiresAt ?? null : expires_at ? new Date(expires_at) : null;
    const next = { status_emoji, status_text, status_expires_at: status_emoji || status_text ? end : null };
    await tx.update(users).set(next).where(eq(users.id, user.id));
    return next;
  });

  // Broadcast status change only to people who may see this user, plus actor's own sockets
  emitToVisiblePeople(user.org_id, user.id, 'user:status_changed', { user_id: user.id, ...saved });

  return c.json({ success: true });
});

// PATCH /api/users/dnd — set DND (uses status system)
userStatusRoutes.patch('/dnd', async (c) => {
  const user = c.get('user');
  const parsed = dndSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'enabled must be a boolean', code: 'VALIDATION_ERROR' }, 400);
  const { enabled } = parsed.data;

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

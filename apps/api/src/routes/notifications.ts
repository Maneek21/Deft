import { Hono } from 'hono';
import { z } from 'zod';
import { eq, and, desc, inArray, sql } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { notifications } from '@deft/db/schema';
import {
  currentlyVisibleNotificationIds, nativeNotificationAccessSql, noticeShapeOf, notificationShapeColumns,
} from '../lib/native-mention-visibility.js';
import { withoutUnverifiableReplyText } from '../lib/reply-notification-text.js';
import { withoutHiddenRequesters } from '../lib/access-request-notice-people.js';
import { withoutUnreadablePreps } from '../lib/meeting-prep-access.js';
import { withMentionNames } from '../lib/mention-preview-text.js';
import { parseRoomAlertId } from '../lib/room-notice-ids.js';

export const notificationRoutes = new Hono();

// GET /api/notifications — list notifications for current user
notificationRoutes.get('/', async (c) => {
  try {
    const user = c.get('user');

    const results = await db.select()
      .from(notifications)
      .where(
        and(
          eq(notifications.user_id, user.id),
          eq(notifications.org_id, user.org_id),
          nativeNotificationAccessSql(user.id, sql`${notifications.metadata}`, sql`${notifications.org_id}`),
        )
      )
      .orderBy(desc(notifications.created_at))
      .limit(50);

    const [unreadResult] = await db.select({
      count: sql<number>`count(*)::int`,
    })
      .from(notifications)
      .where(
        and(
          eq(notifications.user_id, user.id),
          eq(notifications.org_id, user.org_id),
          nativeNotificationAccessSql(user.id, sql`${notifications.metadata}`, sql`${notifications.org_id}`),
          eq(notifications.is_read, false),
        )
      );

    const visible = await currentlyVisibleNotificationIds(user, results.map((row) => row.id));
    return c.json({
      // Owner review (c): a request's requester only for a reader who can see them.
      // A body's mentions are named for the reader, never served as tokens.
      notifications: (await withMentionNames(await withoutUnreadablePreps(await withoutHiddenRequesters(results.filter((row) => visible.has(row.id)))))).map(withoutUnverifiableReplyText),
      unread_count: unreadResult?.count ?? 0,
    });
  } catch (err) {
    console.error('Failed to fetch notifications:');
    return c.json({ error: 'Failed to fetch notifications', code: 'INTERNAL_ERROR' }, 500);
  }
});

// PATCH /api/notifications/:id/read — mark single notification as read
notificationRoutes.patch('/:id/read', async (c) => {
  try {
    const user = c.get('user');
    // The live notice of a room's message has an id of its own: the room's notice, while it is about that message.
    const alert = parseRoomAlertId(c.req.param('id'));
    const notificationId = alert?.noticeId ?? c.req.param('id');

    const [existing] = await db.select()
      .from(notifications)
      .where(
        and(
          eq(notifications.id, notificationId),
          alert ? sql`${notifications.metadata}->>'message_id' = ${alert.messageId}` : undefined,
          eq(notifications.user_id, user.id),
          eq(notifications.org_id, user.org_id),
          nativeNotificationAccessSql(user.id, sql`${notifications.metadata}`, sql`${notifications.org_id}`),
        )
      )
      .limit(1);

    if (!existing) {
      return c.json({ error: 'Notification not found', code: 'NOT_FOUND' }, 404);
    }

    const [updated] = await db.update(notifications)
      .set({ is_read: true })
      // Asked again: a newer message may have taken the notice since it was read above.
      .where(and(eq(notifications.id, notificationId), eq(notifications.user_id, user.id), eq(notifications.org_id, user.org_id),
        alert ? sql`${notifications.metadata}->>'message_id' = ${alert.messageId}` : undefined,
        nativeNotificationAccessSql(user.id, sql`${notifications.metadata}`, sql`${notifications.org_id}`)))
      .returning();

    if (!updated) return c.json({ error: 'Notification not found', code: 'NOT_FOUND' }, 404);
    return c.json(withoutUnverifiableReplyText((await withoutUnreadablePreps(await withoutHiddenRequesters([updated])))[0]!));
  } catch (err) {
    console.error('Failed to mark notification as read:');
    return c.json({ error: 'Failed to update notification', code: 'INTERNAL_ERROR' }, 500);
  }
});

const shownBody = z.object({ ids: z.array(z.string().min(1).max(128)).min(1).max(100) });

/** The messages of a room whose pop-ups a notice remembers, the newest ones: their browser alerts may still wait. */
const SHOWN_MESSAGES_KEPT = 50;

/**
 * Marks those of these room messages (lib/room-notice-ids.ts, roomAlertId) that the caller was told of and may see as
 * shown in the app, on their notice of the room; the first time is kept. Answers how many there are.
 */
async function markRoomMessagesShown(user: { id: string; org_id: string }, alerts: Array<{ noticeId: string; messageId: string }>): Promise<number> {
  if (alerts.length === 0) return 0;
  return db.transaction(async (tx) => {
    const own = and(inArray(notifications.id, alerts.map((alert) => alert.noticeId)), eq(notifications.user_id, user.id), eq(notifications.org_id, user.org_id));
    const stored = await tx.select({ id: notifications.id, metadata: notifications.metadata, ...notificationShapeColumns })
      .from(notifications).where(own).orderBy(notifications.id).for('no key update');
    if (stored.length === 0) return 0;
    const visible = await tx.select({ id: notifications.id }).from(notifications).where(and(own,
      nativeNotificationAccessSql(user.id, sql`${notifications.metadata}`, sql`${notifications.org_id}`, undefined, undefined, noticeShapeOf(stored))));
    const now = new Date().toISOString();
    let marked = 0;
    for (const { id } of visible) {
      const metadata = stored.find((row) => row.id === id)!.metadata as { message_id?: unknown; shown_messages?: Record<string, string>; shown_in_app_at?: string };
      const shown = { ...metadata.shown_messages };
      for (const { messageId } of alerts.filter((alert) => alert.noticeId === id)) {
        shown[messageId] ??= now;
        marked += 1;
      }
      const kept = Object.entries(shown).sort(([, one], [, other]) => one < other ? 1 : -1).slice(0, SHOWN_MESSAGES_KEPT);
      await tx.update(notifications).set({ metadata: {
        ...metadata, shown_messages: Object.fromEntries(kept),
        // Of the message the notice shows, also in the place every other notice has it.
        ...(typeof metadata.message_id === 'string' && shown[metadata.message_id] ? { shown_in_app_at: metadata.shown_in_app_at ?? shown[metadata.message_id] } : {}),
      } }).where(eq(notifications.id, id));
    }
    return marked;
  });
}

/**
 * Marks those of these notifications that are the caller's own and that they may see as shown in the app; the first
 * time is kept. Answers how many of them there are, marked before or now.
 */
async function markShown(user: { id: string; org_id: string }, asked: string[]): Promise<number> {
  const rooms = await markRoomMessagesShown(user, asked.flatMap((id) => parseRoomAlertId(id) ?? []));
  const ids = asked.filter((id) => !parseRoomAlertId(id));
  return ids.length === 0 ? rooms : rooms + await markOwnShown(user, ids);
}

async function markOwnShown(user: { id: string; org_id: string }, ids: string[]): Promise<number> {
  const own = and(inArray(notifications.id, ids), eq(notifications.user_id, user.id), eq(notifications.org_id, user.org_id));
  return db.transaction(async (tx) => {
    // Locked, so what a notification names cannot change before the access rule, planned for that alone, runs on it.
    // In the order of their ids (the first column), so two requests naming the same ones never wait for each other.
    const stored = await tx.select({
      id: notifications.id, shown_at: sql<string | null>`${notifications.metadata}->>'shown_in_app_at'`, ...notificationShapeColumns,
    }).from(notifications).where(own).orderBy(sql`1`).for('no key update');
    if (stored.length === 0) return 0;
    const visibleAmong = (rows: typeof stored) => and(own, inArray(notifications.id, rows.map((row) => row.id)),
      nativeNotificationAccessSql(user.id, sql`${notifications.metadata}`, sql`${notifications.org_id}`, undefined, undefined, noticeShapeOf(rows)));
    const before = stored.filter((row) => row.shown_at !== null);
    const now = stored.filter((row) => row.shown_at === null);
    const known = before.length === 0 ? [] : await tx.select({ id: notifications.id }).from(notifications).where(visibleAmong(before));
    const marked = now.length === 0 ? [] : await tx.update(notifications)
      .set({ metadata: sql`COALESCE(${notifications.metadata}, '{}'::jsonb) || jsonb_build_object('shown_in_app_at', now())` })
      .where(visibleAmong(now)).returning({ id: notifications.id });
    return known.length + marked.length;
  });
}

// POST /api/notifications/shown { ids } — the web app showed these notifications as in-app pop-ups in a tab that was
// visible and focused (169). Their browser alerts, still waiting to leave, are then held (lib/web-push.ts
// shownInApp), as one for a message already read is. Only the caller's own notifications; the answer carries nothing
// and is the same whatever the ids are. Under the default /api limiter, like the other notification routes.
notificationRoutes.post('/shown', async (c) => {
  try {
    const body = shownBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    await markShown(c.get('user'), body.data.ids);
    return c.body(null, 204);
  } catch {
    console.error('Failed to mark notifications as shown:');
    return c.json({ error: 'Failed to update notifications', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /api/notifications/:id/shown — the same for one notification, for web pages from before the address above.
notificationRoutes.post('/:id/shown', async (c) => {
  try {
    if (await markShown(c.get('user'), [c.req.param('id')]) === 0) return c.json({ error: 'Notification not found', code: 'NOT_FOUND' }, 404);
    return c.body(null, 204);
  } catch {
    console.error('Failed to mark notification as shown:');
    return c.json({ error: 'Failed to update notification', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /api/notifications/read-all — mark all as read for current user
notificationRoutes.post('/read-all', async (c) => {
  try {
    const user = c.get('user');

    await db.update(notifications)
      .set({ is_read: true })
      .where(
        and(
          eq(notifications.user_id, user.id),
          eq(notifications.org_id, user.org_id),
          nativeNotificationAccessSql(user.id, sql`${notifications.metadata}`, sql`${notifications.org_id}`),
          eq(notifications.is_read, false),
        )
      );

    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to mark all notifications as read:');
    return c.json({ error: 'Failed to update notifications', code: 'INTERNAL_ERROR' }, 500);
  }
});

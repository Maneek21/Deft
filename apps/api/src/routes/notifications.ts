import { Hono } from 'hono';
import { eq, and, desc, sql } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { notifications } from '@deft/db/schema';
import {
  currentlyVisibleNotificationIds, nativeNotificationAccessSql, noticeShapeOf, notificationShapeColumns,
} from '../lib/native-mention-visibility.js';
import { withoutUnverifiableReplyText } from '../lib/reply-notification-text.js';
import { withoutHiddenRequesters } from '../lib/access-request-notice-people.js';
import { withMentionNames } from '../lib/mention-preview-text.js';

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
      notifications: (await withMentionNames(await withoutHiddenRequesters(results.filter((row) => visible.has(row.id))))).map(withoutUnverifiableReplyText),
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
    const notificationId = c.req.param('id');

    const [existing] = await db.select()
      .from(notifications)
      .where(
        and(
          eq(notifications.id, notificationId),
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
      .where(and(eq(notifications.id, notificationId), eq(notifications.user_id, user.id), eq(notifications.org_id, user.org_id),
        nativeNotificationAccessSql(user.id, sql`${notifications.metadata}`, sql`${notifications.org_id}`)))
      .returning();

    if (!updated) return c.json({ error: 'Notification not found', code: 'NOT_FOUND' }, 404);
    return c.json(withoutUnverifiableReplyText((await withoutHiddenRequesters([updated]))[0]!));
  } catch (err) {
    console.error('Failed to mark notification as read:');
    return c.json({ error: 'Failed to update notification', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /api/notifications/:id/shown — the web app showed this notification as an in-app pop-up in a tab that was
// visible and focused (169). Its browser alert, still waiting to leave, is then held (lib/web-push.ts
// shownInApp), as one for a message already read is. Only the caller's own notification; the first time is kept;
// the answer carries nothing. Under the default /api limiter, like the other notification routes.
notificationRoutes.post('/:id/shown', async (c) => {
  try {
    const user = c.get('user');
    const notificationId = c.req.param('id');
    const own = and(eq(notifications.id, notificationId), eq(notifications.user_id, user.id), eq(notifications.org_id, user.org_id));
    const found = await db.transaction(async (tx) => {
      // Locked, so what the notification names cannot change before the access rule, planned for that alone, runs on it.
      const [stored] = await tx.select({
        shown: sql<boolean>`(${notifications.metadata}->>'shown_in_app_at') IS NOT NULL`, ...notificationShapeColumns,
      }).from(notifications).where(own).for('no key update');
      if (!stored) return false;
      const visible = and(own, nativeNotificationAccessSql(user.id, sql`${notifications.metadata}`, sql`${notifications.org_id}`,
        undefined, undefined, noticeShapeOf([stored])));
      const rows = stored.shown
        ? await tx.select({ id: notifications.id }).from(notifications).where(visible)
        : await tx.update(notifications)
          .set({ metadata: sql`COALESCE(${notifications.metadata}, '{}'::jsonb) || jsonb_build_object('shown_in_app_at', now())` })
          .where(visible).returning({ id: notifications.id });
      return rows.length > 0;
    });
    if (!found) return c.json({ error: 'Notification not found', code: 'NOT_FOUND' }, 404);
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

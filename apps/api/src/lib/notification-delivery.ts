import { and, inArray, sql } from 'drizzle-orm';
import { notifications } from '@deft/db/schema';
import { db } from './db.js';
import { nativeNotificationAccessSql, noticeShapeOf, notificationShapeColumns } from './native-mention-visibility.js';
import { withoutUnverifiableReplyText } from './reply-notification-text.js';
import { withoutHiddenRequesters } from './access-request-notice-people.js';
import { withoutUnreadablePreps } from './meeting-prep-access.js';
import { withMentionNames } from './mention-preview-text.js';
import { emitToUser } from '../socket.js';

type NotificationTarget = { id: string; org_id: string; user_id: string };

/** One current-source query for the whole fan-out, with each row's own recipient. */
export async function emitVisibleNotifications(targets: NotificationTarget[]): Promise<number> {
  if (targets.length === 0) return 0;
  const expected = new Map(targets.map(target => [target.id, target]));
  const theseRows = inArray(notifications.id, [...expected.keys()]);
  // What the notifications name is read on the same snapshot, so the access rule is planned for that alone.
  const visible = await db.transaction(async (tx) => {
    const named = await tx.selectDistinct(notificationShapeColumns).from(notifications).where(theseRows);
    if (named.length === 0) return [];
    return tx.select().from(notifications).where(and(theseRows, nativeNotificationAccessSql(
      sql`${notifications.user_id}`, sql`${notifications.metadata}`, sql`${notifications.org_id}`, undefined, undefined, noticeShapeOf(named))));
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  let sent = 0;
  // Owner review (c): a request's requester only for a recipient who can see them.
  // A body's mentions are named for its own recipient, never sent as tokens.
  for (const current of await withMentionNames(await withoutUnreadablePreps(await withoutHiddenRequesters(visible)))) {
    const target = expected.get(current.id);
    if (target?.org_id !== current.org_id || target.user_id !== current.user_id) continue;
    emitToUser(current.org_id, current.user_id, 'notification:new', withoutUnverifiableReplyText(current));
    sent++;
  }
  return sent;
}

/** Reload and authorize a legacy notification immediately before socket delivery. */
export async function emitVisibleNotification(target: NotificationTarget): Promise<boolean> {
  return (await emitVisibleNotifications([target])) === 1;
}

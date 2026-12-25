import { and, inArray, sql } from 'drizzle-orm';
import { notifications } from '@deft/db/schema';
import { db } from './db.js';
import { nativeNotificationAccessSql, noticeShapeColumns, noticeShapeOf, notificationShapeColumns, type NoticeShape } from './native-mention-visibility.js';
import { withoutUnverifiableReplyText } from './reply-notification-text.js';
import { withoutHiddenRequesters } from './access-request-notice-people.js';
import { withoutUnreadablePreps } from './meeting-prep-access.js';
import { withMentionNames } from './mention-preview-text.js';
import { emitToUser } from '../socket.js';

type Notice = typeof notifications.$inferSelect;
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
  return emitNotices(visible, expected);
}

/** `visible` to their own recipients. */
async function emitNotices(visible: Notice[], expected: ReadonlyMap<string, NotificationTarget>): Promise<number> {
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

/**
 * Notices about one thing that are not stored one by one (a room's message,
 * room-notices.ts), each to its recipient while they may read what it names:
 * the rule of a stored notice, asked of these.
 */
export async function emitVisibleNotices(notices: Notice[]): Promise<number> {
  const [first] = notices;
  if (!first) return 0;
  const asked = sql`jsonb_to_recordset(${JSON.stringify(notices.map(({ id, org_id, user_id, type, link, metadata }) => ({ id, org_id, user_id, type, link, metadata })))}::jsonb)
    AS asked(id text, org_id text, user_id text, type text, link text, metadata jsonb)`;
  const column = (name: string) => sql.raw(`asked.${name}`);
  const visible = await db.transaction(async (tx) => {
    const shape = noticeShapeColumns(column('metadata'), column('link'), column('type'));
    const { rows: named } = await tx.execute(sql`SELECT DISTINCT ${sql.join(Object.entries(shape).map(([part, test]) => sql`${test} AS ${sql.identifier(part)}`), sql`, `)} FROM ${asked}`);
    const { rows } = await tx.execute(sql`SELECT asked.id FROM ${asked} WHERE ${nativeNotificationAccessSql(column('user_id'), column('metadata'), column('org_id'),
      column('link'), column('type'), noticeShapeOf(named as Array<Record<keyof NoticeShape, unknown>>))}`);
    return new Set(rows.map((row) => String(row.id)));
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  return emitNotices(notices.filter((notice) => visible.has(notice.id)), new Map(notices.map((notice) => [notice.id, notice])));
}

/** Reload and authorize a legacy notification immediately before socket delivery. */
export async function emitVisibleNotification(target: NotificationTarget): Promise<boolean> {
  return (await emitVisibleNotifications([target])) === 1;
}

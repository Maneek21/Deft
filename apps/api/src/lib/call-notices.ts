import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { attentionEvents, attentionItems, notifications } from '@deft/db/schema';
import { filterVisibleAttentionItemsForDelivery, projectAttentionItemsForReader } from './attention.js';
import { db } from './db.js';
import { getRoomIds } from '../huddle-rooms.js';
import { emitToUser, getIO } from '../socket.js';

/**
 * The Inbox rows of calls. A person has one per room, urgent while the call
 * runs. It closes when they join; when the call ends, the rows still open say
 * "Missed call" and are not urgent any more, whatever the person had put on
 * them ("Own this", "Later"). So who was in a call is known from the rows
 * alone, also after a restart. Nobody is alerted by any of this.
 *
 * A call lives in the memory of one server. Once a minute that server writes
 * the time on the rows of its calls (`call_sign_at`), so another one knows
 * that they go on.
 */
export const CALL_SIGN_MS = 60_000;
/** Without a sign for this long, a call is over. */
export const CALL_FORGOTTEN_MS = 3 * CALL_SIGN_MS;
type Item = typeof attentionItems.$inferSelect;
type Call = { orgId: string; spaceId: string; huddleId: string };

const openRow = and(
  eq(attentionItems.kind, 'huddle_started'), eq(attentionItems.source_type, 'space'),
  inArray(attentionItems.state, ['open_unseen', 'open_seen', 'acknowledged', 'snoozed']),
);
const huddleId = sql<string | null>`${attentionItems.metadata}->>'huddle_id'`;
/** No sign of the call for three minutes; one that never gave any counts from when it rang. */
const withoutSign = sql`(${attentionItems.last_event_at} < now() - ${CALL_FORGOTTEN_MS} * interval '1 millisecond'
  AND COALESCE((${attentionItems.metadata}->>'call_sign_at')::timestamptz, '-infinity') < now() - ${CALL_FORGOTTEN_MS} * interval '1 millisecond')`;
const stillRinging = sql`NOT ${attentionItems.metadata} ? 'call_ended'`;
const missedTitle = (title: SQL | typeof attentionItems.title | typeof notifications.title) =>
  sql`regexp_replace(${title}, '^(.*) started a huddle$', 'Missed call from \\1')`;

/** The notices the rows came from. */
const noticesOf = (orgId: string, items: readonly Item[]) => and(eq(notifications.org_id, orgId), inArray(notifications.id,
  items.flatMap((item) => (typeof item.metadata.legacy_notification_id === 'string' ? [item.metadata.legacy_notification_id] : []))));

/** Open pages show the rows as they are now, each to its own person while they may see it. */
async function show(items: Item[]): Promise<void> {
  for (const item of await projectAttentionItemsForReader(await filterVisibleAttentionItemsForDelivery(items))) {
    emitToUser(item.org_id, item.user_id, 'attention:updated', item);
  }
}

/** The person is in the call: their row for its room closes, and the calls on it are not counted on the next one. Never fails the call. */
export async function callJoined({ orgId, spaceId, huddleId: joined, userId }: Call & { userId: string }): Promise<void> {
  try {
    const now = new Date();
    await show(await db.transaction(async (tx) => {
      const closed = await tx.update(attentionItems).set({
        state: 'resolved', resolution: 'joined_call', resolved_at: now, seen_at: sql`COALESCE(${attentionItems.seen_at}, ${now})`, snoozed_until: null,
        priority: 'normal', event_count: 0, version: sql`${attentionItems.version} + 1`, updated_at: now,
      }).where(and(eq(attentionItems.org_id, orgId), eq(attentionItems.user_id, userId), eq(attentionItems.source_id, spaceId), sql`${huddleId} = ${joined}`, openRow)).returning();
      if (closed.length === 0) return closed;
      await tx.update(notifications).set({ is_read: true }).where(noticesOf(orgId, closed));
      await tx.insert(attentionEvents).values(closed.map((item) => ({
        org_id: orgId, attention_item_id: item.id, user_id: userId, event_type: 'resolved',
        source_event_id: `transition:${item.id}:${item.version}:resolved:${now.getTime()}`, actor_user_id: userId, payload: { resolution: 'joined_call', snoozed_until: null },
      })));
      return closed;
    }));
  } catch {
    console.error('[call-notices] the row of a call that was joined could not be closed');
  }
}

/** The call is over: its open rows are missed calls. Never fails what ended it; `endForgottenCalls` finds what is left. */
export async function callEnded(call: Call): Promise<void> {
  await missCall(call);
}

/** A row from before calls had ids names none. `also` is asked of the rows as they change. */
async function missCall(call: Omit<Call, 'huddleId'> & { huddleId: string | null }, also?: SQL): Promise<void> {
  try {
    await show(await db.transaction(async (tx) => {
      const missed = await tx.update(attentionItems).set({
        title: missedTitle(attentionItems.title), priority: 'normal', metadata: sql`${attentionItems.metadata} || '{"call_ended": true}'::jsonb`,
        version: sql`${attentionItems.version} + 1`, updated_at: new Date(),
      }).where(and(eq(attentionItems.org_id, call.orgId), eq(attentionItems.source_id, call.spaceId),
        call.huddleId === null ? sql`${huddleId} IS NULL` : sql`${huddleId} = ${call.huddleId}`, openRow, stillRinging, also)).returning();
      if (missed.length > 0) await tx.update(notifications).set({ title: missedTitle(notifications.title) }).where(noticesOf(call.orgId, missed));
      return missed;
    }));
  } catch {
    console.error('[call-notices] the rows of a call that ended could not be changed');
  }
}

/** The calls this server holds go on: the time on their rows, and nothing else of them. Never fails; the next minute tries again. */
export async function signOfCalls(): Promise<void> {
  const held = getRoomIds();
  if (held.length === 0) return;
  try {
    await db.update(attentionItems).set({ metadata: sql`${attentionItems.metadata} || jsonb_build_object('call_sign_at', now())`, updated_at: sql`${attentionItems.updated_at}` })
      .where(and(openRow, stillRinging, inArray(huddleId, held)));
  } catch {
    console.error('[call-notices] the rows of the calls that go on could not be signed');
  }
}

/**
 * Ends the rows of calls that no server holds any more: those that ran when
 * theirs stopped. Open pages are told by the server with the sockets.
 */
export async function endForgottenCalls(): Promise<void> {
  if (!getIO()) return;
  const held = new Set(getRoomIds());
  const calls = await db.selectDistinct({ orgId: attentionItems.org_id, spaceId: attentionItems.source_id, huddleId })
    .from(attentionItems).where(and(openRow, stillRinging, withoutSign));
  for (const call of calls) if (!call.huddleId || !held.has(call.huddleId)) await missCall(call, withoutSign);
}

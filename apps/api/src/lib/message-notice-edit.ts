import { and, eq, inArray, sql } from 'drizzle-orm';
import { attentionItems, notifications, spaceMembers, users } from '@deft/db/schema';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { storedMessagePreview } from './preview-cut.js';
import { roomEntryKey, roomNoticeId } from './room-notice-ids.js';

/** The edit box writes an ordinary mention `<@id|Name>` as text; chat shows both forms as the mention. */
export function plainMentionMarkers(content: string): string {
  return content.replace(/&lt;@([^|&<>\s]{1,80})\|([^<>\n]{1,200}?)&gt;/g, '<@$1|$2>');
}

/**
 * An edited message's notices carry its new words: the Inbox rows made for it
 * (a room notice, a thread reply, a keyword alert, an ordinary mention) and
 * the items made from them. As for the mentions published from the composer
 * (native-mentions.ts refreshMessageMentionText), someone an edit untagged
 * keeps what they were sent, and nobody is told again.
 *
 * Each notice left an event naming its message on the item it belongs to
 * (attention.ts), so they are found from the room's people and the few keys
 * such an item can have, not by reading everyone's notifications. A notice
 * whose item is still to be made (its job is queued) is found from that job,
 * which reads the notice's words when it runs. A read notice older than 12
 * months may be deleted (old-records-retention.ts): the item that shows it
 * still gets the new words.
 */
export async function refreshMessageNoticeText(tx: CoreDatabaseTransaction, message: {
  id: string; orgId: string; spaceId: string; parentId: string | null; content: string; mentionedUserIds: readonly string[];
}): Promise<void> {
  const body = storedMessagePreview(plainMentionMarkers(message.content)) || null;
  // Everyone with an entry for the room, whatever it shows: a delete may put this message on it before their row is held.
  const inRoom = message.parentId ? [] : await tx.select({ id: attentionItems.user_id }).from(attentionItems)
    .innerJoin(spaceMembers, and(eq(spaceMembers.space_id, message.spaceId), eq(spaceMembers.user_id, attentionItems.user_id)))
    .where(and(eq(attentionItems.org_id, message.orgId), eq(attentionItems.dedupe_key, roomEntryKey(message.spaceId))));
  const keys = [`mention:${message.id}`, `message:${message.id}`,
    ...(message.parentId ? [`mention:${message.parentId}`, `thread:${message.parentId}`] : [])];
  const told = await tx.execute(sql`
    SELECT substring(ae.source_event_id from 14) AS id, ai.user_id, n.id IS NULL AS gone,
      CASE WHEN n.id IS NULL THEN ai.metadata ELSE n.metadata END->>'message_id' AS message_id
    FROM space_members sm
    JOIN attention_items ai ON ai.org_id = ${message.orgId} AND ai.user_id = sm.user_id
      AND ai.dedupe_key IN (${sql.join(keys.map(key => sql`${key}`), sql`, `)})
    JOIN attention_events ae ON ae.attention_item_id = ai.id AND ae.event_type = 'source_event'
      AND ae.payload->>'source_type' = 'message' AND ae.payload->>'source_id' = ${message.id}
      AND ae.source_event_id LIKE 'notification:%'
    LEFT JOIN notifications n ON n.id = substring(ae.source_event_id from 14) AND n.org_id = ai.org_id AND n.user_id = ai.user_id
    WHERE sm.space_id = ${message.spaceId}
      AND (n.type IN ('mention', 'message')
        OR (n.id IS NULL AND ai.source_event_id = ae.source_event_id AND NOT ai.metadata ? 'retention_redacted_at'))
    UNION
    SELECT n.id, n.user_id, false AS gone, n.metadata->>'message_id' AS message_id
    FROM job_queue jq
    CROSS JOIN LATERAL jsonb_array_elements_text(jq.data->'notificationIds') AS waiting(id)
    JOIN notifications n ON n.id = waiting.id AND n.org_id = jq.org_id AND n.type IN ('mention', 'message')
    JOIN space_members sm ON sm.space_id = ${message.spaceId} AND sm.user_id = n.user_id
    WHERE jq.org_id = ${message.orgId} AND jq.name = 'notification-attention-sync' AND jq.status IN ('pending', 'running')
      AND jq.data->'roomMessage' IS NULL
      AND position(${`message=${message.id}`} in n.link) > 0`);
  const tagged = new Set(message.mentionedUserIds);
  // An ordinary mention names its message only in its link.
  const notices = ((told.rows ?? []) as Array<{ id: string; user_id: string; gone: boolean; message_id: string | null }>)
    .filter(row => row.message_id === message.id || (row.message_id === null && tagged.has(row.user_id)));
  const people = [...new Set([...inRoom, ...notices.map(row => ({ id: row.user_id }))].map(person => person.id))];
  if (people.length === 0) return;
  // As every change of an entry (room-notices.ts): the people's rows, once and in one order, then the entries, then the notices.
  await tx.select({ id: users.id }).from(users).where(inArray(users.id, people)).orderBy(users.id).for('no key update');

  const ids = notices.map(row => row.id);
  const old = ids.length === 0 ? [] : await tx.select({ id: notifications.id, userId: notifications.user_id }).from(notifications)
    .where(and(inArray(notifications.id, ids), eq(notifications.org_id, message.orgId), sql`${notifications.body} IS DISTINCT FROM ${body}`));
  const roomNotices = inRoom.length === 0 ? [] : await refreshRoomEntryText(tx, message, body);
  // An item shows its latest notice: one that has moved on to a later reply keeps that reply's words.
  const shown = [...old.map(row => row.userId), ...notices.filter(row => row.gone).map(row => row.user_id)];
  if (shown.length > 0) await tx.update(attentionItems).set({ body, updated_at: new Date() }).where(and(
    eq(attentionItems.org_id, message.orgId),
    inArray(attentionItems.user_id, [...new Set(shown)]),
    inArray(attentionItems.dedupe_key, keys),
    inArray(attentionItems.source_event_id, ids.map(id => `notification:${id}`)),
  ));
  if (old.length > 0) await tx.update(notifications).set({ body })
    .where(and(inArray(notifications.id, old.map(row => row.id)), eq(notifications.org_id, message.orgId)));
  if (roomNotices.length > 0) await tx.update(notifications).set({ body }).where(and(
    eq(notifications.org_id, message.orgId), inArray(notifications.id, roomNotices), sql`${notifications.metadata}->>'message_id' = ${message.id}`,
  ));
}

/** The room entries that show the message (room-notices.ts) get its new words; answers the ids of their notices. */
async function refreshRoomEntryText(tx: CoreDatabaseTransaction, message: { id: string; orgId: string; spaceId: string }, body: string | null): Promise<string[]> {
  // Only of someone in the room: whoever left it never gets the new words.
  const refreshed = await tx.update(attentionItems).set({ body, updated_at: new Date() }).where(and(
    eq(attentionItems.org_id, message.orgId), eq(attentionItems.source_type, 'message'),
    eq(attentionItems.source_id, message.id), eq(attentionItems.dedupe_key, roomEntryKey(message.spaceId)),
    sql`EXISTS (SELECT 1 FROM space_members sm WHERE sm.space_id = ${message.spaceId} AND sm.user_id = ${attentionItems.user_id})`,
    sql`${attentionItems.body} IS DISTINCT FROM ${body}`,
  )).returning({ userId: attentionItems.user_id });
  return refreshed.map(row => roomNoticeId(message.spaceId, row.userId));
}

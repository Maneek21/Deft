import { and, eq, inArray, sql } from 'drizzle-orm';
import { attentionItems, notifications } from '@deft/db/schema';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { storedMessagePreview } from './preview-cut.js';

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
 * which reads the notice's words when it runs.
 */
export async function refreshMessageNoticeText(tx: CoreDatabaseTransaction, message: {
  id: string; orgId: string; spaceId: string; parentId: string | null; content: string; mentionedUserIds: readonly string[];
}): Promise<void> {
  const keys = [`mention:${message.id}`, `message:${message.id}`,
    ...(message.parentId ? [`mention:${message.parentId}`, `thread:${message.parentId}`] : [])];
  const told = await tx.execute(sql`
    SELECT n.id, n.user_id, n.metadata->>'message_id' AS message_id
    FROM space_members sm
    JOIN attention_items ai ON ai.org_id = ${message.orgId} AND ai.user_id = sm.user_id
      AND ai.dedupe_key IN (${sql.join(keys.map(key => sql`${key}`), sql`, `)})
    JOIN attention_events ae ON ae.attention_item_id = ai.id AND ae.event_type = 'source_event'
      AND ae.payload->>'source_type' = 'message' AND ae.payload->>'source_id' = ${message.id}
      AND ae.source_event_id LIKE 'notification:%'
    JOIN notifications n ON n.id = substring(ae.source_event_id from 14) AND n.org_id = ai.org_id AND n.user_id = ai.user_id
      AND n.type IN ('mention', 'message')
    WHERE sm.space_id = ${message.spaceId}
    UNION
    SELECT n.id, n.user_id, n.metadata->>'message_id' AS message_id
    FROM job_queue jq
    CROSS JOIN LATERAL jsonb_array_elements_text(jq.data->'notificationIds') AS waiting(id)
    JOIN notifications n ON n.id = waiting.id AND n.org_id = jq.org_id AND n.type IN ('mention', 'message')
    JOIN space_members sm ON sm.space_id = ${message.spaceId} AND sm.user_id = n.user_id
    WHERE jq.org_id = ${message.orgId} AND jq.name = 'notification-attention-sync' AND jq.status IN ('pending', 'running')
      AND position(${`message=${message.id}`} in n.link) > 0`);
  const tagged = new Set(message.mentionedUserIds);
  // An ordinary mention names its message only in its link.
  const ids = ((told.rows ?? []) as Array<{ id: string; user_id: string; message_id: string | null }>)
    .filter(row => row.message_id === message.id || (row.message_id === null && tagged.has(row.user_id)))
    .map(row => row.id);
  if (ids.length === 0) return;
  const body = storedMessagePreview(plainMentionMarkers(message.content)) || null;
  const refreshed = await tx.update(notifications).set({ body })
    .where(and(inArray(notifications.id, ids), eq(notifications.org_id, message.orgId), sql`${notifications.body} IS DISTINCT FROM ${body}`))
    .returning({ userId: notifications.user_id });
  if (refreshed.length === 0) return;
  // An item shows its latest notice: one that has moved on to a later reply keeps that reply's words.
  await tx.update(attentionItems).set({ body, updated_at: new Date() }).where(and(
    eq(attentionItems.org_id, message.orgId),
    inArray(attentionItems.user_id, [...new Set(refreshed.map(row => row.userId))]),
    inArray(attentionItems.dedupe_key, keys),
    inArray(attentionItems.source_event_id, ids.map(id => `notification:${id}`)),
  ));
}

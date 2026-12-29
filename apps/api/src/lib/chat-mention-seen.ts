import { sql, type SQL } from 'drizzle-orm';
import { db } from './db.js';
import { transitionAttentionItem } from './attention.js';
import { nativeDeliveryAccessSql } from './native-mention-visibility.js';

/**
 * A mention read in chat is seen in the Inbox too (168 M1). After `userId`
 * reads a room (`spaceId`) or a thread (`parentId`), each of their unseen
 * Inbox items for a mention in a chat message they have now read becomes
 * seen: a top-level message at or before the room's read marker, or a reply
 * at or before the thread's. Reading a room never counts for a reply in one
 * of its threads (as web-push.ts readInChat). Only mention items the person
 * may still see change; nothing is resolved, and an item already seen, done
 * or snoozed is left.
 *
 * Best effort: a read must never fail because of this, so errors are logged
 * and swallowed.
 */
export async function markChatMentionsSeen(params: {
  orgId: string; userId: string; spaceId?: string; parentId?: string;
}): Promise<number> {
  const { orgId, userId, spaceId, parentId } = params;
  if (!spaceId && !parentId) return 0;
  return markSeen(orgId, userId, parentId ? sql`m.parent_id = ${parentId}` : roomSql(spaceId!));
}

const roomSql = (spaceId: string): SQL => sql`m.space_id = ${spaceId} AND m.parent_id IS NULL`;

/**
 * The same, for one item just delivered (native-mentions.ts): a mention whose
 * message the person had already read before the notice was made (they had
 * the room open as it arrived) is seen from the start.
 */
export async function markDeliveredMentionSeenIfRead(params: { orgId: string; userId: string; itemId: string }): Promise<boolean> {
  return (await markSeen(params.orgId, params.userId, sql`ai.id = ${params.itemId}`)) > 0;
}

/** Items are taken in pages of PAGE, newest first, until none are left (at most PAGES pages per read). */
const PAGE = 100;
const PAGES = 10;

async function markSeen(orgId: string, userId: string, which: SQL): Promise<number> {
  let seen = 0;
  for (let page = 0; page < PAGES; page += 1) {
    const { picked, changed } = await markSeenPage(orgId, userId, which);
    seen += changed;
    // A short page is the last; a page where nothing could change would only be picked again.
    if (picked < PAGE || changed === 0) break;
  }
  return seen;
}

/** The unseen Inbox items `which` selects, for mentions in messages the person has read: the FROM and WHERE of a query. */
function readMentionsSql(orgId: string, userId: string, which: SQL): SQL {
  return sql`FROM attention_items ai
    JOIN native_mention_deliveries nd ON nd.id = ai.source_id AND nd.org_id = ai.org_id AND nd.recipient_user_id = ai.user_id
    JOIN native_reference_states nr ON nr.id = nd.source_state_id AND nr.org_id = nd.org_id AND nr.source_kind = 'message'
    JOIN messages m ON m.id = nr.source_id AND m.org_id = nr.org_id AND m.is_deleted = false
    WHERE ai.org_id = ${orgId} AND ai.user_id = ${userId}
      AND ai.source_type = 'native_mention' AND ai.state = 'open_unseen'
      AND ${which}
      AND CASE WHEN m.parent_id IS NULL
        THEN EXISTS (SELECT 1 FROM space_members sm WHERE sm.space_id = m.space_id
          AND sm.user_id = ${userId} AND sm.last_read_at >= m.created_at)
        ELSE EXISTS (SELECT 1 FROM thread_reads tr WHERE tr.parent_message_id = m.parent_id
          AND tr.user_id = ${userId} AND tr.last_read_at >= m.created_at) END`;
}

/** The same for a room, as a condition: whether marking it read has any to mark seen (room-notices.ts asks it with its own). */
export const roomMentionsReadSql = (orgId: string, userId: string, spaceId: string): SQL =>
  sql`EXISTS (SELECT 1 ${readMentionsSql(orgId, userId, roomSql(spaceId))})`;

async function markSeenPage(orgId: string, userId: string, which: SQL): Promise<{ picked: number; changed: number }> {
  try {
    const readMentions = readMentionsSql(orgId, userId, which);
    // Most reads find no such item, and the access rule below takes long to plan: it is asked only when there is one.
    const waiting = await db.execute(sql`SELECT 1 ${readMentions} LIMIT 1`);
    if (waiting.rows.length === 0) return { picked: 0, changed: 0 };
    // It is asked of the items found, one by one, and never joined to them: it runs once per item, whatever PostgreSQL's
    // table statistics say, also for a person they do not know yet.
    const result = await db.execute(sql`WITH waiting AS MATERIALIZED (
        SELECT ai.id, ai.source_id, ai.org_id, ai.last_event_at ${readMentions})
      SELECT waiting.id FROM waiting
      WHERE ${nativeDeliveryAccessSql(userId, sql`waiting.source_id`, sql`waiting.org_id`, { planOnce: true })}
      ORDER BY waiting.last_event_at DESC
      LIMIT ${PAGE}`);
    const ids = (result.rows ?? []).map(row => String(row.id));
    let changed = 0;
    for (const itemId of ids) {
      const item = await transitionAttentionItem({ orgId, userId, itemId, state: 'open_seen', actorUserId: userId, viewerId: userId });
      if (item) changed += 1;
    }
    return { picked: ids.length, changed };
  } catch {
    console.error('[chat-mention-seen] mentions read in chat could not be marked seen');
    return { picked: 0, changed: 0 };
  }
}

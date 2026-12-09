import { sql } from 'drizzle-orm';
import { messages, spaceMembers } from '@deft/db/schema';

/**
 * The person's read marker for the room of the message being compared, read
 * in SQL at full precision. A marker can be the exact time of the message read
 * up to (microseconds); passed back through a JS Date it would be cut to the
 * millisecond and that message would count as unread again. No marker: the
 * whole room is unread, as `new Date(0)` was before.
 */
export function roomReadMarker(userId: string) {
  return sql`COALESCE((SELECT ${spaceMembers.last_read_at} FROM ${spaceMembers}
    WHERE ${spaceMembers.space_id} = ${messages.space_id} AND ${spaceMembers.user_id} = ${userId}), 'epoch'::timestamp)`;
}

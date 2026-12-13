import { and, eq, gt, lt, or, sql } from 'drizzle-orm';
import { messages } from '@deft/db/schema';
import { db } from './db.js';

/** Keep both ends of the history window at PostgreSQL precision. A JS Date
 * loses microseconds. Only an exact tie uses the room's message ID order. */
export function beforeDeftyMessage(orgId: string, spaceId: string, messageId: string, withinMs?: number) {
  const triggerAt = db.select({ at: messages.created_at }).from(messages).where(and(
    eq(messages.org_id, orgId), eq(messages.space_id, spaceId), eq(messages.id, messageId),
  ));
  const earlier = or(lt(messages.created_at, triggerAt),
    and(eq(messages.created_at, triggerAt), lt(messages.id, messageId)));
  return withinMs === undefined ? earlier : and(earlier,
    gt(messages.created_at, sql`${triggerAt} - ${withinMs} * interval '1 millisecond'`));
}

import { sql } from 'drizzle-orm';
import { db } from './db.js';

/**
 * The first message of the thread `messageId` is in: itself, unless it is a
 * reply. A thread shows what answers its first message, so a reply to a reply
 * is stored under that first message; stored under the reply, nobody would see
 * it. An id that is no message of this org is returned as it is, for the
 * caller's own check to refuse.
 */
export async function threadRootId(messageId: string, orgId: string): Promise<string> {
  const result = await db.execute(sql`
    WITH RECURSIVE up AS (
      SELECT id, parent_id, space_id, 0 AS depth FROM messages WHERE id = ${messageId} AND org_id = ${orgId}
      UNION ALL
      SELECT m.id, m.parent_id, m.space_id, up.depth + 1 FROM up JOIN messages m ON m.id = up.parent_id
      WHERE m.org_id = ${orgId} AND m.space_id = up.space_id AND up.depth < 50
    )
    SELECT id FROM up ORDER BY depth DESC LIMIT 1`);
  const rows = (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as Array<{ id: string }>;
  return rows[0]?.id ?? messageId;
}

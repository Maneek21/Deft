import { agentMemory } from '@deft/db/schema';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { db } from './db.js';

// Older saves can leave multiple rows per key. Pick the current row before
// matching search text, so an obsolete value cannot resurface on its own.
export function latestPersonalMemoryIds(
  database: Pick<typeof db, 'selectDistinctOn'>, orgId: string, userId: string, key?: string,
) {
  return database.selectDistinctOn([agentMemory.key], { id: agentMemory.id })
    .from(agentMemory)
    .where(and(
      eq(agentMemory.org_id, orgId),
      eq(agentMemory.user_id, userId),
      eq(agentMemory.scope, 'user'),
      isNull(agentMemory.conversation_id),
      key === undefined ? undefined : eq(agentMemory.key, key),
    ))
    .orderBy(agentMemory.key, desc(agentMemory.updated_at), desc(agentMemory.created_at), desc(agentMemory.id));
}

export async function savePersonalMemory(
  database: typeof db, orgId: string, userId: string, key: string, value: string,
) {
  await database.transaction(async (tx) => {
    // The conversation index treats NULLs as distinct. Serialize even the
    // first save, when there is no row to lock yet.
    const lockKey = JSON.stringify(['personal-memory', orgId, userId, key]);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
    const updated = await tx.update(agentMemory)
      .set({ value, updated_at: sql`clock_timestamp()` })
      .where(and(
        eq(agentMemory.org_id, orgId),
        inArray(agentMemory.id, latestPersonalMemoryIds(tx, orgId, userId, key)),
      ))
      .returning({ id: agentMemory.id });
    if (!updated.length) {
      await tx.insert(agentMemory).values({
        org_id: orgId, user_id: userId, conversation_id: null, scope: 'user', key, value,
      });
    }
  });
}

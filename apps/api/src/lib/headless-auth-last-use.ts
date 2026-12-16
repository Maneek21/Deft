import { and, eq, isNull, lte, or } from 'drizzle-orm';
import type { mcpTokens, oauthAccessTokens } from '@deft/db/schema';

// Connection history is informational. Record first use immediately, then
// recheck the interval in Postgres so concurrent requests cannot move it back.
export function lastUseUpdate(
  table: typeof mcpTokens | typeof oauthAccessTokens,
  row: { id: string; org_id: string; last_used_at: Date | null },
) {
  const now = new Date();
  const cutoff = new Date(now.getTime() - 5 * 60_000);
  if (row.last_used_at && row.last_used_at > cutoff) return null;
  const where = and(
    eq(table.org_id, row.org_id),
    eq(table.id, row.id),
    isNull(table.revoked_at),
    or(isNull(table.last_used_at), lte(table.last_used_at, cutoff)),
  );
  return { values: { last_used_at: now }, where };
}

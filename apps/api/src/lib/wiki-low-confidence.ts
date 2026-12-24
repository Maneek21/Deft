import { and, lt, sql, type SQL } from 'drizzle-orm';
import { wikiPages } from '@deft/db/schema';

/**
 * A page with a low confidence, to be looked at by somebody. Not a reversed decision: reversing one sets its confidence
 * to 0.2 and adds the tag 'reversed' (routes/decisions.ts), so it is low on purpose.
 */
export const lowConfidencePageSql: SQL = and(
  lt(wikiPages.confidence, 0.5),
  sql`NOT COALESCE(${wikiPages.type} = 'decision' AND 'reversed' = ANY(${wikiPages.tags}), false)`,
)!;

import { and, lt, sql, type SQL } from 'drizzle-orm';
import { wikiPages } from '@deft/db/schema';

/** A decision that was taken back (routes/decisions.ts): its tag says so, whatever its confidence. */
export const reversedDecisionSql = sql<boolean>`COALESCE(${wikiPages.type} = 'decision' AND 'reversed' = ANY(${wikiPages.tags}), false)`;

/** A page with a low confidence, to be looked at by somebody. Not a reversed decision: nobody relies on it any more. */
export const lowConfidencePageSql: SQL = and(
  lt(wikiPages.confidence, 0.5),
  sql`NOT ${reversedDecisionSql}`,
)!;

/**
 * What a page counts for when pages are put in order, and what an agent is told of it: its confidence. A reversed
 * decision counts little however sure it was, so it does not stand before what holds now.
 */
export const wikiWeightSql = sql<number>`CASE WHEN ${reversedDecisionSql} THEN LEAST(${wikiPages.confidence}, 0.2::real) ELSE ${wikiPages.confidence} END`;

/** For an agent: whether a decision was taken back. Nothing for any other page. */
export const decisionState = (page: { type: string; tags?: string[] | null }): { is_reversed?: boolean } =>
  (page.type === 'decision' ? { is_reversed: (page.tags ?? []).includes('reversed') } : {});

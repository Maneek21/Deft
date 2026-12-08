import { and, eq, isNull, or, sql, type SQL } from 'drizzle-orm';
import { wikiPages } from '@deft/db/schema';
import { visibleWikiPageCondition } from '../wiki-visibility.js';

const WIKI_FALLBACK_STOPWORDS = new Set([
  'about', 'after', 'agent', 'answer', 'based', 'before', 'could', 'defty',
  'from', 'give', 'have', 'just', 'know', 'knowledge', 'please', 'read',
  'should', 'tell', 'that', 'their', 'there', 'this', 'using', 'what', 'when',
  'where', 'wiki', 'with', 'workspace',
]);

/**
 * Employee-owned memory rows written by `memory_write` (`scope = 'user'`,
 * `user_id IS NULL`, `agent_employee_id = employeeId`) from non-routed origins.
 * Used only inside employee-authenticated MCP tools (never human callers).
 */
export function employeeOwnMemoryCondition(employeeId: string) {
  return and(
    eq(wikiPages.agent_employee_id, employeeId),
    eq(wikiPages.scope, 'user'),
    isNull(wikiPages.user_id),
    or(isNull(wikiPages.created_via), eq(wikiPages.created_via, 'hermes_memory_sync')),
  );
}

/**
 * Employee MCP wiki visibility: pages visible to the employee's shadow user via
 * `visibleWikiPageCondition`, plus the employee's own `memory_write` rows.
 */
export function employeeMcpWikiVisibilityCondition(
  employeeId: string,
  employeeUserId: string,
  orgId: string,
) {
  return or(
    visibleWikiPageCondition(employeeUserId, orgId),
    employeeOwnMemoryCondition(employeeId),
  );
}

/**
 * Literal ILIKE fallback predicate matching `retrieve-context.ts`'s `fetchWikiIlike`
 * for employee-owned `memory_write` rows when FTS does not fill the limit.
 */
export function employeeOwnMemoryIlikeCondition(query: string): SQL | null {
  const forIlike = query
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[^a-zA-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (forIlike.length < 2) return null;
  const words = forIlike.toLowerCase().split(' ').filter(Boolean);
  const terms = Array.from(
    new Set(
      [
        forIlike,
        ...words
          .filter((w) => w.length >= 4 && !WIKI_FALLBACK_STOPWORDS.has(w))
          .slice(0, 10),
      ].filter((term) => term.length >= 2),
    ),
  );
  if (terms.length === 0) return null;
  const clauses = terms.flatMap((term) => {
    const pattern = `%${term}%`;
    return [
      sql`${wikiPages.title} ILIKE ${pattern}`,
      sql`${wikiPages.slug} ILIKE ${pattern}`,
      sql`${wikiPages.summary} ILIKE ${pattern}`,
      sql`${wikiPages.content} ILIKE ${pattern}`,
    ];
  });
  return or(...clauses) ?? null;
}


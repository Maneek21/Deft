import { personalWorkAllowedSql } from './agent-personal-work.js';
import { logId } from './log-metadata.js';
/**
 * Canonical user/agent-employee lookup helper for agent tool calls.
 *
 * Resolves a name-or-id input into a { id, name, is_agent, kind } row.
 * Searches across:
 *   - Org members (human users with an org_members row in this org)
 *   - Agent employees (users.is_agent=true with an agent_employees row in this org)
 *
 * Strategy (in order):
 *   1. Direct id match (either users.id or agent_employees.id -> user_id)
 *   2. Exact case-insensitive, accent-insensitive name match
 *   3. Partial accent-insensitive match. If multiple rows match, returns null and
 *      emits a console.warn — callers should return a disambiguation error to
 *      the LLM with the list of matches.
 *
 * Returns null if no match found or match is ambiguous.
 */
import { personVisibleToAudienceSql, type DeftyAudience } from './defty-audience.js';
import { db } from './db.js';
import { canSeePerson, peopleViewer, personVisibleSql, visibleEmailSql, visiblePersonIds } from './people-visibility.js';
import { users, orgMembers, agentEmployees } from '@deft/db/schema';
import { and, or, sql } from 'drizzle-orm';

export type ResolvedAssignee = {
  id: string;
  name: string;
  is_agent: boolean;
  kind: 'user' | 'agent';
};

export async function resolveAssignee(
  nameOrId: string,
  orgId: string,
): Promise<ResolvedAssignee | null> {
  if (!nameOrId || typeof nameOrId !== 'string') return null;
  const input = nameOrId.trim();
  if (input.length === 0) return null;

  // Org-scoped user universe: either a member of this org OR an agent employee of this org.
  // Built as a Drizzle query so org isolation is enforced once here.
  // We fetch all candidates and filter in memory — the candidate set is at
  // most the org's member + agent-employee count (tens/hundreds, not millions).
  const candidates = await db
    .select({
      id: users.id,
      name: users.name,
      is_agent: users.is_agent,
    })
    .from(users)
    .where(
      or(
        // Human member of this org
        sql`EXISTS (SELECT 1 FROM ${orgMembers} WHERE ${orgMembers.user_id} = ${users.id} AND ${orgMembers.org_id} = ${orgId} AND ${orgMembers.is_active} = true)`,
        // Agent employee of this org. Paused, deleted, or unhealthy
        // employees are not assignable until an admin clears the state.
        sql`EXISTS (SELECT 1 FROM ${agentEmployees} WHERE ${agentEmployees.user_id} = ${users.id} AND ${agentEmployees.org_id} = ${orgId} AND ${agentEmployees.is_active} = true AND ${agentEmployees.is_deleted} = false AND ${agentEmployees.unhealthy} = false)`,
      ),
    );

  if (candidates.length === 0) return null;

  // 1. Direct id match
  const idMatch = candidates.find((c) => c.id === input);
  if (idMatch) return toResolved(idMatch);

  // 2. Exact case-insensitive name match
  const normalizedInput = normalizeAssigneeLookup(input);
  const exactMatches = candidates.filter((c) => normalizeAssigneeLookup(c.name) === normalizedInput);
  if (exactMatches.length === 1) return toResolved(exactMatches[0]!);
  if (exactMatches.length > 1) {
    console.warn(`[resolveAssignee] ambiguous exact match for "<redacted>" in org ${logId(orgId)}: <redacted>`
    );
    return null;
  }

  // 3. Partial ilike match
  const partialMatches = candidates.filter((c) =>
    normalizeAssigneeLookup(c.name).includes(normalizedInput),
  );
  if (partialMatches.length === 1) return toResolved(partialMatches[0]!);
  if (partialMatches.length > 1) {
    console.warn(`[resolveAssignee] ambiguous partial match for "<redacted>" in org ${logId(orgId)}: <redacted>`
    );
    return null;
  }

  return null;
}

/**
 * Variant of {@link resolveAssignee} that, on an ambiguous match, returns the
 * candidate list so the caller can surface a disambiguation error to the LLM.
 */
export async function resolveAssigneeWithMatches(
  nameOrId: string,
  orgId: string,
  /**
   * The person the lookup is for. When they are a guest, only the people who
   * share a space with them are candidates, before any matching, so a hidden
   * person is never matched, ranked or named (lib/people-visibility.ts).
   */
  options: { visibleTo?: string; audience?: DeftyAudience; matchEmail?: boolean } = {},
): Promise<
  | { ok: true; value: ResolvedAssignee }
  | { ok: false; ambiguous: boolean; matches: ResolvedAssignee[] }
> {
  if (!nameOrId || typeof nameOrId !== 'string') {
    return { ok: false, ambiguous: false, matches: [] };
  }
  const input = nameOrId.trim();
  if (input.length === 0) return { ok: false, ambiguous: false, matches: [] };

  const viewer = options.visibleTo ? await peopleViewer(orgId, options.visibleTo) : null;
  const candidates = await db
    .select({
      ...(viewer && options.matchEmail && input.includes('@')
        ? { email: visibleEmailSql(viewer, users.id, users.email) } : {}),
      id: users.id,
      name: users.name,
      is_agent: users.is_agent,
    })
    .from(users)
    .where(and(
      or(
        sql`EXISTS (SELECT 1 FROM ${orgMembers} WHERE ${orgMembers.user_id} = ${users.id} AND ${orgMembers.org_id} = ${orgId} AND ${orgMembers.is_active} = true)`,
        sql`EXISTS (SELECT 1 FROM ${agentEmployees} WHERE ${agentEmployees.user_id} = ${users.id} AND ${agentEmployees.org_id} = ${orgId} AND ${agentEmployees.is_active} = true AND ${agentEmployees.is_deleted} = false AND ${agentEmployees.unhealthy} = false)`,
      ),
      viewer ? personVisibleSql(viewer, users.id) : undefined,
      options.audience ? personVisibleToAudienceSql(options.audience, users.id) : undefined,
    ));

  if (candidates.length === 0) {
    return { ok: false, ambiguous: false, matches: [] };
  }

  const idMatch = candidates.find((c) => c.id === input);
  if (idMatch) return { ok: true, value: toResolved(idMatch) };

  if (options.matchEmail && input.includes('@')) {
    const byEmail = candidates.find((c) => typeof c.email === 'string' && c.email.toLowerCase() === input.toLowerCase());
    if (byEmail) return { ok: true, value: toResolved(byEmail) };
  }
  const normalizedInput = normalizeAssigneeLookup(input);
  const exact = candidates.filter((c) => normalizeAssigneeLookup(c.name) === normalizedInput);
  if (exact.length === 1) return { ok: true, value: toResolved(exact[0]!) };
  if (exact.length > 1) {
    return { ok: false, ambiguous: true, matches: exact.map(toResolved) };
  }

  const partial = candidates.filter((c) =>
    normalizeAssigneeLookup(c.name).includes(normalizedInput),
  );
  if (partial.length === 1) return { ok: true, value: toResolved(partial[0]!) };
  if (partial.length > 1) {
    return { ok: false, ambiguous: true, matches: partial.map(toResolved) };
  }

  return { ok: false, ambiguous: false, matches: [] };
}

export async function resolveAssignableAssigneeId(
  userId: string,
  orgId: string,
  /** The person assigning: a guest may assign only people who share a space with them; anyone else reads as unknown. */
  options: { visibleTo?: string } = {},
): Promise<ResolvedAssignee | null> {
  const resolved = await resolveAssignee(userId, orgId);
  if (resolved?.id !== userId) return null;
  if (options.visibleTo && !canSeePerson(await visiblePersonIds(await peopleViewer(orgId, options.visibleTo)), userId)) return null;
  if (resolved.is_agent && options.visibleTo) {
    const allowed = personalWorkAllowedSql({ kind: 'seat', orgId, actor: options.visibleTo, userId });
    if (!(await db.execute(sql`select ${allowed} as ok`)).rows[0]?.ok) return null;
  }
  return resolved;
}

function toResolved(row: { id: string; name: string; is_agent: boolean }): ResolvedAssignee {
  return {
    id: row.id,
    name: row.name,
    is_agent: row.is_agent,
    kind: row.is_agent ? 'agent' : 'user',
  };
}

function normalizeAssigneeLookup(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

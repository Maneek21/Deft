import { personalAgentLine } from './agent-access-hint.js';
import { PERSONAL_AGENT_REFUSAL } from './agent-management.js';
import { currentEmployeeOwnerSql } from './agent-owner-rule.js';
import { personalEmployeeSql } from './agent-personal-program.js';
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
import { users, orgMembers, agentActions, agentEmployees } from '@deft/db/schema';
import { and, eq, or, sql } from 'drizzle-orm';

export type ResolvedAssignee = {
  id: string;
  name: string;
  is_agent: boolean;
  kind: 'user' | 'agent';
};

/** Who gives the work, by the account that does it and by what it does it for. Only its owner gives someone's personal agent any (lib/agent-personal-work.ts). */
type Assigning = {
  /** The person who asked for it, when the account assigning is an agent's. */
  assignedBy?: string | null;
  /** Everyone whose request is being answered. One alone asked for it; of several, nobody can say who did. */
  askedBy?: readonly string[];
  /** The stored proposal being carried out. Whoever approved it gives the work too. */
  approvedIn?: string | null;
  /** The task's current assignee. Naming them again assigns nothing. */
  keeps?: string | null;
};
type Reader = Pick<typeof db, 'select' | 'execute'>;
export type AssigneeOptions = Assigning & { visibleTo?: string; audience?: DeftyAudience };

export type AssigneeMatch =
  | { ok: true; value: ResolvedAssignee }
  /** `refusal`: they were found, and this is why the task cannot be given to them. */
  | { ok: false; ambiguous: boolean; matches: ResolvedAssignee[]; refusal?: string };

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
 *
 * It resolves someone to give a task to, so a personal agent is refused to
 * everyone but its owner, with the reason to pass on. `lookup` is for reading
 * alone: finding a person, or the tasks and messages that name them.
 */
export async function resolveAssigneeWithMatches(
  nameOrId: string,
  orgId: string,
  /**
   * The person the lookup is for. When they are a guest, only the people who
   * share a space with them are candidates, before any matching, so a hidden
   * person is never matched, ranked or named (lib/people-visibility.ts).
   */
  options: AssigneeOptions & { matchEmail?: boolean; lookup?: true } = {},
): Promise<AssigneeMatch> {
  const found = await matchAssignee(nameOrId, orgId, options);
  if (!found.ok || options.lookup || await mayAssign(found.value.id, orgId, options)) return found;
  return { ok: false, ambiguous: false, matches: [], refusal: await whyNotAssigned(found.value.id, orgId, options) };
}

async function matchAssignee(
  nameOrId: string,
  orgId: string,
  options: { visibleTo?: string; audience?: DeftyAudience; matchEmail?: boolean },
): Promise<AssigneeMatch> {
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
  options: AssigneeOptions = {},
): Promise<ResolvedAssignee | null> {
  const resolved = await resolveAssignee(userId, orgId);
  if (resolved?.id !== userId) return null;
  if (options.visibleTo && !canSeePerson(await visiblePersonIds(await peopleViewer(orgId, options.visibleTo)), userId)) return null;
  if (resolved.is_agent && options.visibleTo && !(await mayAssign(userId, orgId, options))) return null;
  return resolved;
}

/** Why a task cannot be given to someone, answered the same by every route and app. */
export type AssigneeRefusal =
  | { status: 400; body: { error: string; code: 'INVALID_ASSIGNEE' } }
  | { status: 403; body: { error: string; code: 'FORBIDDEN'; reason: 'invoke_not_allowed' } };

const refusedBecause = (error: string): AssigneeRefusal => ({ status: 403, body: { error, code: 'FORBIDDEN', reason: 'invoke_not_allowed' } });

/** Carries the refusal out of a create that stops for it. */
export class AssigneeRefusedError extends Error {
  constructor(readonly refusal: AssigneeRefusal) {
    super(refusal.body.error);
  }

  static because(reason: string) {
    return new AssigneeRefusedError(refusedBecause(reason));
  }
}

/**
 * What to answer once resolveAssignableAssigneeId has said no. Someone's
 * personal agent gets its reason. Everyone else, an agent this person may not
 * see included, reads as `unknown`.
 */
export async function assigneeRefusal(
  userId: unknown,
  orgId: string,
  options: AssigneeOptions & { visibleTo: string },
  unknown = 'Assignee must be an active user or healthy agent in this organization',
): Promise<AssigneeRefusal> {
  const id = typeof userId === 'string' ? userId.trim() : '';
  const found = await matchAssignee(id, orgId, options);
  return found.ok && found.value.id === id && !(await mayAssign(id, orgId, options))
    ? refusedBecause(await whyNotAssigned(id, orgId, options))
    : { status: 400, body: { error: unknown, code: 'INVALID_ASSIGNEE' } };
}

/** The account the work comes from: whoever asked for it, else the one assigning. */
function giverOf({ assignedBy, askedBy, visibleTo }: AssigneeOptions): string | null {
  return assignedBy ?? (askedBy?.length === 1 ? askedBy[0] : undefined) ?? visibleTo ?? null;
}

/**
 * For a write that holds its transaction and assigns people chosen earlier:
 * may this account still give each of them work? It reads on `tx` alone, and
 * says `refusal` for someone's personal agent.
 */
export async function assertStillAssignable(
  tx: Reader, orgId: string, assigneeIds: readonly string[], options: AssigneeOptions, refusal = PERSONAL_AGENT_REFUSAL,
): Promise<void> {
  for (const id of assigneeIds) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await mayAssign(id, orgId, options, tx))) throw AssigneeRefusedError.because(refusal);
  }
}

/** May this work be theirs? Everyone but somebody else's personal agent may get it. Inside a transaction, pass it as `reader`. */
export async function mayAssign(assigneeId: string, orgId: string, options: AssigneeOptions, reader: Reader = db): Promise<boolean> {
  if (assigneeId === options.keeps) return true;
  const givenBy = async (actor: string | null) => {
    const allowed = personalWorkAllowedSql({ kind: 'seat', orgId, actor, userId: assigneeId });
    return Boolean((await reader.execute(sql`select ${allowed} as ok`)).rows[0]?.ok);
  };
  // Anyone may give a person or a shared agent work.
  if (await givenBy(null)) return true;
  const giver = await personBehind(orgId, giverOf(options), reader);
  if (giver && await givenBy(giver)) return true;
  if (!options.approvedIn) return false;
  const [approval] = await reader.select({ by: agentActions.approved_by_user_id }).from(agentActions)
    .where(and(eq(agentActions.id, options.approvedIn), eq(agentActions.org_id, orgId))).limit(1);
  return Boolean(approval?.by && await givenBy(approval.by));
}

/** A personal agent works for its owner alone, so its owner gives what it assigns. A shared agent speaks for nobody. */
async function personBehind(orgId: string, account: string | null, reader: Reader): Promise<string | null> {
  if (!account) return null;
  const agents = await reader.select({ personal: sql<boolean>`${personalEmployeeSql()}`, owner: sql<string | null>`${currentEmployeeOwnerSql(orgId)}` })
    .from(agentEmployees)
    .where(and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.user_id, account), eq(agentEmployees.is_deleted, false)));
  if (agents.length === 0) return account;
  const owners = new Set(agents.map((agent) => agent.personal ? agent.owner : null));
  return owners.size === 1 ? [...owners][0] ?? null : null;
}

/** In a conversation with other readers its owner is not named. */
async function whyNotAssigned(assigneeId: string, orgId: string, options: AssigneeOptions): Promise<string> {
  const told = options.audience ? null : giverOf(options);
  return (told && await personalAgentLine(orgId, told, assigneeId)) || PERSONAL_AGENT_REFUSAL;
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

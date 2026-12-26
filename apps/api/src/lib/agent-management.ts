import { and, eq, inArray, sql } from 'drizzle-orm';
import { agentEmployees, orgMembers, users } from '@deft/db/schema';
import { db } from './db.js';
import { orgMemberPrivilegeHistory } from '@deft/db/two-step';
import { currentAgentOwnerId, employeeOwnerSql } from './agent-owner-rule.js';
import { isOwnAgent, personalEmployeeSql } from './agent-personal-program.js';
import { FIXED_AGENT_REFUSAL, personalAgentRowSql } from './personal-agent-rule.js';
import { OWNER_LEFT_MESSAGE } from './agent-access-policy.js';
import { DEFTY_SYSTEM_RUNTIME_KIND } from './defty-identity.js';
import { isProtectedMembership } from './membership-guard.js';

/**
 * The one way to manage an agent employee.
 *
 * THE RULE (owner's decision, 17 Nov). An agent employee whose membership is,
 * or ever was, owner or admin is managed only by the workspace owner.
 * "Managed" is anything that changes its credentials, its active state, its
 * authority or what can wake it: its MCP keys and channel keys, API keys
 * bound to it, pause, resume and mark healthy (over HTTP and over MCP), its
 * webhooks, its budget, its triggers, its certification, its settings,
 * deleting it, and cloning it. All other agents require an owner or admin
 * except for the creator's basic settings and templates, and skill edits.
 *
 * THE CHOKE POINT. Every such write runs inside `manageAgent(...)`'s `work`
 * callback, on the transaction it is handed:
 *   1. the caller's account row is locked FOR KEY SHARE, so they cannot be
 *      removed meanwhile; then the agent's account row and its membership row
 *      FOR NO KEY UPDATE, all on that transaction's own connection (the order
 *      a role change takes, so a promotion waits for the write or the write
 *      waits for the promotion; never both, never a second pooled connection);
 *   2. whether the agent is protected is read under those locks (current
 *      role, or org_member_privilege_history);
 *   3. check and hold the caller's current role FOR SHARE and check who
 *      owns the employee, including whether the owner has become a guest;
 *   4. `work(tx, agent)` runs; it must use `tx` only. Using the global `db`
 *      inside it would take a second pooled connection while this one is
 *      held (round 8's deadlock), and test/protected-agent-writers.test.ts
 *      fails if any writer of an agent's credentials or state is outside a
 *      `work` callback or uses `db` inside one.
 *
 * An operation on several agents (reassigning a trigger away from peers)
 * uses `manageAgents`, which locks them all in id order first.
 */

export type AgentManagementTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type ManagementActor = {
  userId: string;
  orgId: string;
  /** These operations also admit a non-admin member. */
  memberAccess?: 'creator' | 'skill' | 'skillMetadata';
  /** True for operations that wake the employee or grant it access. */
  requiresOwner?: boolean;
  /** Validated settings, or the operation for a write with no editable fields.
   * An absent or empty list never grants a non-owner a personal write. */
  changes?: Readonly<Record<string, unknown>>;
  /** Recipient of new work. A trigger move also locks peers losing the trigger. */
  startsWorkFor?: string;
  /** Deletion and takeover retire the account through lockMembership. */
  retireAccount?: boolean;
};
export type ManagedAgent = {
  employeeId: string;
  /** The agent's own user (its membership). Null only for broken legacy rows. */
  userId: string | null;
  /** Is or was owner or admin. */
  protected: boolean;
  ownerLeft: boolean;
  personal: boolean;
  /** A member's own Claude or Codex (lib/personal-agents.ts), whose settings are fixed. */
  personalAgent: boolean;
  actorIsManager: boolean;
  ownedByActor: boolean;
};

export type AgentManagementRefusal = { status: 403 | 404 | 409; error: string; code: 'FORBIDDEN' | 'NOT_FOUND' | 'OWNER_LEFT' | 'NAME_TAKEN' | 'INVALID_NAME' | 'AGENT_KEY_ENDED' | 'AGENT_KEY_FIXED' };
export type AgentManagementResult<T> = { ok: true; value: T; agent: ManagedAgent } | ({ ok: false } & AgentManagementRefusal);

export const PROTECTED_AGENT_REFUSAL = 'Only the owner can manage an agent that is or was an owner or admin';

class Refused extends Error {
  constructor(readonly refusal: AgentManagementRefusal) {
    super(refusal.error);
  }
}

export function agentOwnerLeftSql(orgId: string) {
  return sql<boolean>`${agentEmployees.runtime_kind} <> ${DEFTY_SYSTEM_RUNTIME_KIND} and ${employeeOwnerSql(orgId)} is null`;
}

/**
 * Inside an open transaction: lock the agent's account and membership, decide
 * the rule, and return the agent, or throw a refusal that `manageAgent` turns
 * into its result (and that rolls the transaction back).
 */
export async function authorizeAgentManagement(tx: AgentManagementTx, actor: ManagementActor, employeeId: string, retryMovedAccount = true): Promise<ManagedAgent> {
  const [employee] = await tx.select({ id: agentEmployees.id, user_id: agentEmployees.user_id }).from(agentEmployees)
    .where(and(eq(agentEmployees.id, employeeId), eq(agentEmployees.org_id, actor.orgId))).limit(1);
  if (!employee) throw new Refused({ status: 404, error: 'Agent employee not found', code: 'NOT_FOUND' });

  // The caller's account first: removing them holds it, and then takes the
  // agents they own (lib/agent-ownership.ts), so a key they ask for at that
  // moment is made before the removal and ends with it, or is refused below.
  await tx.select({ id: users.id }).from(users).where(eq(users.id, actor.userId)).for('key share');
  let isProtected = false;
  if (employee.user_id) {
    // Same order as a role change (membership-guard lockMembership): account, then membership.
    const strength = actor.retireAccount ? 'update' : 'no key update';
    await tx.select({ id: users.id }).from(users).where(eq(users.id, employee.user_id)).for(strength);
    const [membership] = await tx.select({ role: orgMembers.role }).from(orgMembers)
      .where(and(eq(orgMembers.org_id, actor.orgId), eq(orgMembers.user_id, employee.user_id))).for(strength);
    isProtected = membership ? await isProtectedMembership(tx, actor.orgId, employee.user_id, membership.role) : false;
  }
  // Read the current owner after locking the agent. An older clone may have
  // moved to its own account while we waited. Never manage it under stale locks.
  const [current] = await tx.select({
    userId: agentEmployees.user_id, created_by: agentEmployees.created_by,
    ownerLeft: agentOwnerLeftSql(actor.orgId),
    personal: personalEmployeeSql(), personalAgent: personalAgentRowSql,
  }).from(agentEmployees).where(and(eq(agentEmployees.org_id, actor.orgId), eq(agentEmployees.id, employeeId))).limit(1);
  if (current && current.userId !== employee.user_id && retryMovedAccount) {
    return authorizeAgentManagement(tx, actor, employeeId, false);
  }
  if (!current || current.userId !== employee.user_id) throw new Refused({ status: 404, error: 'Agent employee not found', code: 'NOT_FOUND' });
  const role = await lockedManagerRole(tx, actor);
  // A shared skill's display metadata is editable without managing its
  // protected employees. Changing its live config still requires their locks.
  if (isProtected && role !== 'owner' && actor.memberAccess !== 'skillMetadata') throw new Refused({ status: 403, error: PROTECTED_AGENT_REFUSAL, code: 'FORBIDDEN' });
  const agent = {
    employeeId: employee.id, userId: employee.user_id, protected: isProtected,
    ownerLeft: current.ownerLeft, personal: current.personal, personalAgent: current.personalAgent,
    actorIsManager: role === 'owner' || role === 'admin',
    ownedByActor: currentAgentOwnerId(current, current.ownerLeft) === actor.userId,
  };
  if (agent.personalAgent) {
    const refusal = fixedAgentRefusal(agent, role, actor.changes);
    if (refusal) refuseAgentManagement({ status: 403, code: 'FORBIDDEN', error: refusal });
    return agent;
  }
  if (actor.startsWorkFor === employeeId) requireCurrentOwner(agent);
  const runtime = actor.changes?.runtime_kind;
  const personal = agent.personal || (typeof runtime === 'string' && isOwnAgent(runtime));
  if (!personalChangeAllowed({ ...agent, personal }, actor.changes)) {
    // Without an owner, taking it over comes first, as with a shared agent.
    requireCurrentOwner(agent);
    refuseAgentManagement({
      status: 403, code: 'FORBIDDEN',
      error: actor.startsWorkFor === employeeId ? PERSONAL_AGENT_REFUSAL
        : agent.personal ? PERSONAL_AGENT_CHANGE_REFUSAL : 'Only the owner of this agent can make it a personal agent.',
    });
  }
  if (role === 'member' && actor.memberAccess === 'creator' && !agent.ownedByActor) {
    throw new Refused({ status: 403, error: 'Only owners, admins or the person who created this agent can change it', code: 'FORBIDDEN' });
  }
  return agent;
}

async function lockedManagerRole(tx: AgentManagementTx, actor: ManagementActor) {
  const [acting] = await tx.select({ role: orgMembers.role }).from(orgMembers)
    .where(and(eq(orgMembers.org_id, actor.orgId), eq(orgMembers.user_id, actor.userId), eq(orgMembers.is_active, true))).for('share');
  if (!acting || !(acting.role === 'owner' || acting.role === 'admin' || (acting.role === 'member' && actor.memberAccess))) {
    throw new Refused({ status: 403, error: 'Only owners or admins can manage agent employees', code: 'FORBIDDEN' });
  }
  return acting.role;
}

const OWNER_CHANGES = new Set(['is_active', 'deleteAgent', 'setupCode', 'cancel']);
const ADMIN_CHANGES = new Set(['is_active', 'deleteAgent']);

/** The only changes a member's own Claude or Codex takes. Anything not listed, also a field added later, is refused to everyone. */
function fixedAgentRefusal(agent: ManagedAgent, role: string, changes: ManagementActor['changes']): string | null {
  if (role === 'member' && !agent.ownedByActor) return PERSONAL_AGENT_CHANGE_REFUSAL;
  const fields = Object.keys(changes ?? {});
  const allowed = (set: Set<string>) => fields.length > 0 && fields.every((field) => set.has(field));
  if (agent.ownedByActor ? allowed(OWNER_CHANGES) : allowed(ADMIN_CHANGES)) return null;
  return agent.ownedByActor ? FIXED_AGENT_REFUSAL : 'An owner or admin can pause, resume or delete a personal agent, and nothing else.';
}

export function requireCurrentOwner(agent: ManagedAgent) {
  if (agent.ownerLeft && agent.personalAgent) refuseAgentManagement({ status: 409, error: 'Its owner has left. You can delete it.', code: 'OWNER_LEFT' });
  if (agent.ownerLeft) refuseAgentManagement({ status: 409, error: OWNER_LEFT_MESSAGE, code: 'OWNER_LEFT' });
}

/** For work that somebody else gives it. A change of the agent itself is refused with the next one. */
export const PERSONAL_AGENT_REFUSAL = 'Only the owner of this personal agent can send it work.';
export const PERSONAL_AGENT_CHANGE_REFUSAL = 'Only the owner of this personal agent can change it. An owner or admin of the workspace can pause it.';

/** Only stop operations are safe on another person's program. Check every
 * field so adding a stop to a larger edit never authorizes the rest. */
export function personalChangeAllowed(
  agent: Pick<ManagedAgent, 'personal' | 'ownedByActor' | 'ownerLeft'>,
  changes: ManagementActor['changes'],
): boolean {
  if (!agent.personal || agent.ownedByActor) return true;
  const fields = Object.entries(changes ?? {});
  return fields.length > 0 && fields.every(([key, value]) =>
    ((key === 'is_active' || key === 'heartbeat_enabled') && value === false)
    || ((key === 'unhealthy' || key === 'cancel') && value === true)
    || (key === 'takeOver' && value === true && agent.ownerLeft));
}

/**
 * The account behind an agent, on the members page, in a team or as the lead
 * of a project: why `actorId` may not change it, or null for a person, a
 * shared agent and the agent's own owner. It adds to the ordinary role rules
 * and never replaces them. A write of its membership reads it on the
 * transaction that holds the account (membership-guard.ts).
 */
export async function personalAccountRefusal(
  reader: Pick<AgentManagementTx, 'select'>, orgId: string, userIds: readonly string[], actorId: string, act: 'membership' | 'team' | 'project',
): Promise<string | null> {
  if (userIds.length === 0) return null;
  const agents = await reader.select({
    owner: sql<string | null>`${employeeOwnerSql(orgId)}`,
    ownerLeft: agentOwnerLeftSql(orgId), personal: sql<boolean>`${personalEmployeeSql()}`, personalAgent: personalAgentRowSql,
  }).from(agentEmployees)
    .where(and(eq(agentEmployees.org_id, orgId), inArray(agentEmployees.user_id, [...userIds]), eq(agentEmployees.is_deleted, false)));
  // Its role, teams and projects are fixed for its owner too.
  const refused = agents.filter((agent) => agent.personalAgent || !personalChangeAllowed({ ...agent, ownedByActor: agent.owner === actorId }, undefined));
  if (refused.length === 0) return null;
  if (refused.some((agent) => agent.personalAgent)) return FIXED_AGENT_REFUSAL;
  if (act === 'team') return 'Only the owner of this personal agent can add it to a team or change its role there.';
  if (act === 'project') return 'Only the owner of this personal agent can make it the lead of a project.';
  return refused.some((agent) => agent.ownerLeft)
    ? 'The owner of this personal agent has left. Take it over to change its role or remove it, or pause it instead.'
    : 'Only the owner of this personal agent can change its role or remove it. You can pause it instead.';
}

/** The choke point: authorize under the agent's locks, then run `work` on the same transaction. */
export async function manageAgent<T>(
  actor: ManagementActor,
  employeeId: string,
  work: (tx: AgentManagementTx, agent: ManagedAgent) => Promise<T>,
): Promise<AgentManagementResult<T>> {
  try {
    return await db.transaction(async (tx) => {
      const agent = await authorizeAgentManagement(tx, actor, employeeId);
      if (actor.requiresOwner) requireCurrentOwner(agent);
      const value = await work(tx, agent);
      return { ok: true as const, value, agent };
    });
  } catch (err) {
    if (err instanceof Refused) return { ok: false, ...err.refusal };
    throw err;
  }
}

/**
 * The choke point for one operation on several agents (reassigning a
 * trigger away from peers): every agent is locked and decided in the order
 * of its account (clones share one) and then its own id, so two such
 * operations never wait on each other in opposite orders. If `work` finds
 * it needs an agent outside the set, it throws `AgentSetGrew` and the caller
 * retries with the larger set, rather than locking out of order.
 */
export async function manageAgents<T>(
  actor: ManagementActor,
  employeeIds: string[],
  work: (tx: AgentManagementTx, agents: ManagedAgent[]) => Promise<T>,
): Promise<AgentManagementResult<T>> {
  const unique = [...new Set(employeeIds)];
  const accounts = new Map((await db.select({ id: agentEmployees.id, user_id: agentEmployees.user_id }).from(agentEmployees)
    .where(and(inArray(agentEmployees.id, unique), eq(agentEmployees.org_id, actor.orgId)))).map((row) => [row.id, row.user_id ?? '']));
  const ordered = unique.sort((a, b) => (accounts.get(a) ?? '').localeCompare(accounts.get(b) ?? '') || a.localeCompare(b));
  try {
    return await db.transaction(async (tx) => {
      const agents: ManagedAgent[] = [];
      if (ordered.length === 0) await lockedManagerRole(tx, actor);
      for (const id of ordered) agents.push(await authorizeAgentManagement(tx, actor, id));
      if (actor.requiresOwner) agents.forEach(requireCurrentOwner);
      const value = await work(tx, agents);
      return { ok: true as const, value, agent: agents[0]! };
    });
  } catch (err) {
    if (err instanceof Refused) return { ok: false, ...err.refusal };
    throw err;
  }
}

/** Thrown from `manageAgents` work when it needs more agents than it locked. */
export class AgentSetGrew extends Error {
  constructor(readonly employeeIds: string[]) {
    super('The set of agents to manage changed; retry with the larger set');
  }
}

/**
 * For a write that may or may not be bound to an agent (an API key): with an
 * agent, exactly `manageAgent`; without one, `work` runs on a plain
 * transaction with no agent. Either way the write is inside the choke point.
 */
export async function manageAgentIfBound<T>(
  actor: ManagementActor,
  employeeId: string | null | undefined,
  work: (tx: AgentManagementTx, agent: ManagedAgent | null) => Promise<T>,
): Promise<{ ok: true; value: T; agent: ManagedAgent | null } | ({ ok: false } & AgentManagementRefusal)> {
  if (employeeId) return manageAgent(actor, employeeId, work);
  try {
    return await db.transaction(async (tx) => {
      await lockedManagerRole(tx, actor);
      return { ok: true as const, value: await work(tx, null), agent: null };
    });
  } catch (err) {
    if (err instanceof Refused) return { ok: false, ...err.refusal };
    throw err;
  }
}

/** Throw from inside `work` to refuse and roll back (for example a peer found protected). */
export function refuseAgentManagement(refusal: AgentManagementRefusal): never {
  throw new Refused(refusal);
}

/**
 * Read-only, for showing or hiding controls (GET responses): is this agent
 * owner-only, and may this person manage it? The write itself is decided
 * again under the lock by `manageAgent`.
 */
export async function agentManagementView(
  actor: ManagementActor & { role: string | null | undefined },
  agentUserId: string | null,
  reader: Pick<AgentManagementTx, 'select'> = db,
): Promise<{ owner_only: boolean; can_manage: boolean }> {
  let ownerOnly = false;
  if (agentUserId) {
    const [membership] = await reader.select({ role: orgMembers.role }).from(orgMembers)
      .where(and(eq(orgMembers.org_id, actor.orgId), eq(orgMembers.user_id, agentUserId))).limit(1);
    ownerOnly = Boolean(membership && await isProtectedMembership(reader, actor.orgId, agentUserId, membership.role));
  }
  return managementFor(actor.role, ownerOnly);
}

/** For a list (GET /api/agent-employees): the agent users in this org that are owner-only. */
export async function ownerOnlyAgentUsers(orgId: string): Promise<Set<string>> {
  const privileged = await db.select({ user_id: orgMembers.user_id }).from(orgMembers)
    .where(and(eq(orgMembers.org_id, orgId), inArray(orgMembers.role, ['owner', 'admin'])));
  const former = await db.select({ user_id: orgMemberPrivilegeHistory.user_id }).from(orgMemberPrivilegeHistory)
    .where(eq(orgMemberPrivilegeHistory.org_id, orgId));
  return new Set([...privileged, ...former].map((row) => row.user_id));
}

export function managementFor(viewerRole: string | null | undefined, ownerOnly: boolean): { owner_only: boolean; can_manage: boolean } {
  return { owner_only: ownerOnly, can_manage: viewerRole === 'owner' || (viewerRole === 'admin' && !ownerOnly) };
}

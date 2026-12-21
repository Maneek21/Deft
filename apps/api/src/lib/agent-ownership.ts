/**
 * An agent answers to the person who owns it (`created_by`). When that person
 * leaves the workspace or becomes a guest, the agents they own are paused
 * and every key ends, with the keys they made for other people's agents.
 * Coming back revives nothing. An owner or admin may take such an agent over;
 * it stays paused, with no key, until they resume it and make a new one.
 * Defty has no owner in this sense and is never touched.
 *
 * An agent whose owner left before this rule keeps running; the agents list
 * and its access page say that its owner has left.
 */
import { and, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import {
  agentChannelConnections, agentChannelEvents, agentChannelTokens, agentEmployees, agentWebhooks, apiKeys, mcpTokens, orgMembers, spaceMembers, spaces, users,
} from '@deft/db/schema';
import { db } from './db.js';
import { eligibleAgentOwner } from './agent-access-policy.js';
import { ownerOnlyAgentUsers, manageAgent, refuseAgentManagement, type AgentManagementResult, type AgentManagementTx, type ManagementActor } from './agent-management.js';
import { logAuditEvent } from './audit.js';
import { DEFTY_SYSTEM_RUNTIME_KIND } from './defty-identity.js';
import { accessLossInTx, type PendingAccessLoss } from './document-access-change.js';

/** The agents that stop when this person goes: the ones they own, and their own account when it is an agent. */
const agentsEndingWith = (orgId: string, memberId: string) => and(
  eq(agentEmployees.org_id, orgId),
  or(eq(agentEmployees.user_id, memberId), and(eq(agentEmployees.created_by, memberId), ne(agentEmployees.runtime_kind, DEFTY_SYSTEM_RUNTIME_KIND))),
)!;

/**
 * Pauses these agents and ends everything that lets something act as one or
 * wake it from outside: MCP keys (and the older one on the agent's own row),
 * API keys, channel keys, the live connection, and webhooks, whose secret
 * their maker knows.
 */
async function stopAgentsInTx(tx: AgentManagementTx, orgId: string, employeeIds: string[], at: Date): Promise<void> {
  if (employeeIds.length === 0) return;
  // As in access settings, take the agent accounts first, then claimed
  // requests by id before changing the employee row an acknowledgement writes.
  await tx.select({ id: agentChannelEvents.id }).from(agentChannelEvents).where(and(
    eq(agentChannelEvents.org_id, orgId), inArray(agentChannelEvents.agent_employee_id, employeeIds),
    inArray(agentChannelEvents.status, ['pending', 'delivered', 'acknowledged', 'running', 'approval_pending']),
    isNotNull(agentChannelEvents.claim_token),
  )).orderBy(agentChannelEvents.id).for('update');
  await tx.update(mcpTokens).set({ revoked_at: at, updated_at: at })
    .where(and(eq(mcpTokens.org_id, orgId), inArray(mcpTokens.agent_employee_id, employeeIds), isNull(mcpTokens.revoked_at)));
  await tx.update(apiKeys).set({ is_active: false, updated_at: at })
    .where(and(eq(apiKeys.org_id, orgId), inArray(apiKeys.agent_employee_id, employeeIds), eq(apiKeys.is_active, true)));
  await tx.update(agentChannelTokens).set({ is_active: false, revoked_at: at })
    .where(and(eq(agentChannelTokens.org_id, orgId), inArray(agentChannelTokens.agent_employee_id, employeeIds), eq(agentChannelTokens.is_active, true)));
  await tx.update(agentWebhooks).set({ enabled: false, updated_at: at })
    .where(and(eq(agentWebhooks.org_id, orgId), inArray(agentWebhooks.agent_employee_id, employeeIds), eq(agentWebhooks.enabled, true)));
  await tx.update(agentChannelConnections).set({ status: 'disconnected', updated_at: at })
    .where(and(eq(agentChannelConnections.org_id, orgId), inArray(agentChannelConnections.agent_employee_id, employeeIds)));
  await tx.update(agentEmployees).set({ is_active: false, mcp_token_hash: null })
    .where(and(eq(agentEmployees.org_id, orgId), inArray(agentEmployees.id, employeeIds)));
}

/**
 * Part of ending a person's access (`endWorkspaceAccess`, routes/members.ts),
 * in its transaction. Returns the accounts whose document access must be
 * rechecked after the requests and proposals have been locked.
 */
export async function endAgentsOfDepartedInTx(tx: AgentManagementTx, orgId: string, memberId: string, at: Date, guest = false): Promise<string[]> {
  const agents = await tx.select({ id: agentEmployees.id, user_id: agentEmployees.user_id }).from(agentEmployees)
    .where(and(agentsEndingWith(orgId, memberId), guest ? ne(agentEmployees.user_id, memberId) : undefined)).orderBy(agentEmployees.user_id, agentEmployees.id);
  // The locks `manageAgent` takes, in its order, so a key being made or an
  // agent being resumed right now is over before this, or comes after it.
  const accounts = [...new Set(agents.map((agent) => agent.user_id))].filter((id) => id !== memberId);
  if (accounts.length > 0) {
    await tx.select({ id: users.id }).from(users).where(inArray(users.id, accounts)).orderBy(users.id).for('no key update');
    await tx.select({ id: orgMembers.id }).from(orgMembers)
      .where(and(eq(orgMembers.org_id, orgId), inArray(orgMembers.user_id, accounts))).orderBy(orgMembers.user_id).for('no key update');
  }
  // The keys they made for other people's agents.
  await tx.update(mcpTokens).set({ revoked_at: at, updated_at: at })
    .where(and(eq(mcpTokens.org_id, orgId), eq(mcpTokens.created_by, memberId), isNotNull(mcpTokens.agent_employee_id), isNull(mcpTokens.revoked_at)));
  await tx.update(agentChannelTokens).set({ is_active: false, revoked_at: at })
    .where(and(eq(agentChannelTokens.org_id, orgId), eq(agentChannelTokens.created_by, memberId), eq(agentChannelTokens.is_active, true)));

  await tx.update(agentWebhooks).set({ enabled: false, updated_at: at })
    .where(and(eq(agentWebhooks.org_id, orgId), eq(agentWebhooks.created_by, memberId), eq(agentWebhooks.enabled, true)));
  // On removal all their API keys end. A guest loses only their agent keys.
  if (guest) await tx.update(apiKeys).set({ is_active: false, updated_at: at })
    .where(and(eq(apiKeys.org_id, orgId), eq(apiKeys.created_by, memberId), isNotNull(apiKeys.agent_employee_id), eq(apiKeys.is_active, true)));
  await stopAgentsInTx(tx, orgId, agents.map((agent) => agent.id), at);
  if (accounts.length === 0) return [];
  // A shared account follows the employee it points at. Keep a surviving
  // clone's document access live even before the other agent is taken over.
  const siblings = await tx.select({ userId: agentEmployees.user_id, id: agentEmployees.id }).from(agentEmployees)
    .where(and(eq(agentEmployees.org_id, orgId), inArray(agentEmployees.user_id, accounts),
      eq(agentEmployees.is_active, true), eq(agentEmployees.is_deleted, false)))
    .orderBy(agentEmployees.created_at, agentEmployees.id);
  const stopping = agents.map(agent => agent.id);
  for (const sibling of siblings) {
    await tx.update(users).set({ agent_employee_id: sibling.id })
      .where(and(eq(users.id, sibling.userId), inArray(users.agent_employee_id, stopping)));
  }
  return accounts.filter(id => !siblings.some(sibling => sibling.userId === id));
}

/**
 * For the confirmation before a removal: the agents that will stop, and how
 * many live keys end. An agent's key is kept as an MCP token, as an API key
 * and on the agent's own row, with one hash; it is counted once.
 */
export async function previewDepartureOfAgents(orgId: string, memberId: string) {
  const agents = await db.select({ id: agentEmployees.id, name: agentEmployees.name, userId: agentEmployees.user_id }).from(agentEmployees)
    .where(and(agentsEndingWith(orgId, memberId), eq(agentEmployees.is_active, true), eq(agentEmployees.is_deleted, false), ne(agentEmployees.user_id, memberId)))
    .orderBy(agentEmployees.name, agentEmployees.id);
  const theirs = db.select({ id: agentEmployees.id }).from(agentEmployees).where(agentsEndingWith(orgId, memberId));
  const total = sql<number>`count(*)::int`;
  const [mcp, api, channel, older] = await Promise.all([
    db.select({ total }).from(mcpTokens).where(and(eq(mcpTokens.org_id, orgId), isNull(mcpTokens.revoked_at), or(
      eq(mcpTokens.user_id, memberId),
      inArray(mcpTokens.agent_employee_id, theirs),
      and(eq(mcpTokens.created_by, memberId), isNotNull(mcpTokens.agent_employee_id)),
    ))),
    db.select({ total }).from(apiKeys).where(and(eq(apiKeys.org_id, orgId), eq(apiKeys.is_active, true), or(
      eq(apiKeys.created_by, memberId), inArray(apiKeys.agent_employee_id, theirs),
    ), sql`not exists (select 1 from ${mcpTokens} where ${mcpTokens.org_id} = ${apiKeys.org_id}
      and ${mcpTokens.token_hash} = ${apiKeys.key_hash} and ${mcpTokens.revoked_at} is null)`)),
    db.select({ total }).from(agentChannelTokens).where(and(eq(agentChannelTokens.org_id, orgId), eq(agentChannelTokens.is_active, true), or(
      eq(agentChannelTokens.created_by, memberId), inArray(agentChannelTokens.agent_employee_id, theirs),
    ))),
    // An older key kept only on the agent's row.
    db.select({ total }).from(agentEmployees).where(and(agentsEndingWith(orgId, memberId), isNotNull(agentEmployees.mcp_token_hash),
      sql`not exists (select 1 from ${mcpTokens} where ${mcpTokens.org_id} = ${agentEmployees.org_id} and ${mcpTokens.token_hash} = ${agentEmployees.mcp_token_hash})`,
      sql`not exists (select 1 from ${apiKeys} where ${apiKeys.org_id} = ${agentEmployees.org_id} and ${apiKeys.key_hash} = ${agentEmployees.mcp_token_hash})`)),
  ]);
  const count = (rows: Array<{ total: number }>) => Number(rows[0]?.total ?? 0);
  const protectedUsers = agents.length ? await ownerOnlyAgentUsers(orgId) : new Set<string>();
  return {
    agents: agents.map(({ userId, ...agent }) => ({ ...agent, owner_only: protectedUsers.has(userId) })),
    mcpTokens: count(mcp) + count(older), apiKeys: count(api), channelKeys: count(channel),
  };
}

/** Of these agents, the ones whose owner is no longer an active member. */
export async function agentsWhoseOwnerLeft(orgId: string, agents: ReadonlyArray<{ id: string; created_by: string; runtime_kind: string }>): Promise<Set<string>> {
  const owned = agents.filter((agent) => agent.runtime_kind !== DEFTY_SYSTEM_RUNTIME_KIND);
  if (owned.length === 0) return new Set();
  const here = new Set((await db.select({ user_id: orgMembers.user_id }).from(orgMembers).where(and(
    eligibleAgentOwner(orgId), inArray(orgMembers.user_id, [...new Set(owned.map((agent) => agent.created_by))]),
  ))).map((row) => row.user_id));
  return new Set(owned.filter((agent) => !here.has(agent.created_by)).map((agent) => agent.id));
}

export type TakeOverResult = { taken: false } | { taken: true; name: string; roomsLeft: number; documentLosses: PendingAccessLoss[] };

/**
 * Makes `actor`, an owner or admin the route has checked, the owner of an
 * agent whose owner has left. The agent is paused and its keys end, also when
 * it was still running, because the person who left may hold one. It leaves
 * every direct message and private room its new owner is not in, so the new
 * owner's key opens none of them. `taken: false`: its owner is still here,
 * which also answers the second of two admins doing this at once.
 */
export async function takeOverAgent(actor: ManagementActor, employeeId: string): Promise<AgentManagementResult<TakeOverResult>> {
  return manageAgent(actor, employeeId, async (tx, managed): Promise<TakeOverResult> => {
    const [agent] = await tx.select({ name: agentEmployees.name, user_id: agentEmployees.user_id, owner_id: agentEmployees.created_by, is_active: agentEmployees.is_active })
      .from(agentEmployees)
      .where(and(
        eq(agentEmployees.id, employeeId), eq(agentEmployees.org_id, actor.orgId), eq(agentEmployees.is_deleted, false),
        ne(agentEmployees.runtime_kind, DEFTY_SYSTEM_RUNTIME_KIND),
      )).limit(1);
    if (!agent) return refuseAgentManagement({ status: 404, error: 'Agent employee not found', code: 'NOT_FOUND' });
    if (!managed.ownerLeft) return { taken: false };

    const at = new Date();
    await stopAgentsInTx(tx, actor.orgId, [employeeId], at);
    await tx.update(agentEmployees).set({ created_by: actor.userId, updated_at: at }).where(eq(agentEmployees.id, employeeId));
    const left = await tx.delete(spaceMembers).where(and(
      eq(spaceMembers.user_id, agent.user_id),
      inArray(spaceMembers.space_id, tx.select({ id: spaces.id }).from(spaces).where(and(
        eq(spaces.org_id, actor.orgId), ne(spaces.type, 'public'),
        sql`not exists (select 1 from space_members new_owner_seat where new_owner_seat.space_id = ${spaces.id} and new_owner_seat.user_id = ${actor.userId})`,
      ))),
    )).returning({ space_id: spaceMembers.space_id });
    // What those rooms had given the agent leaves with them (lib/document-access-change.ts), and so does a paused agent's own access.
    const documentLosses: PendingAccessLoss[] = [];
    for (const { space_id } of left) documentLosses.push(await accessLossInTx(tx, { orgId: actor.orgId, spaceId: space_id, userIds: [agent.user_id] }));
    documentLosses.push(await accessLossInTx(tx, { orgId: actor.orgId, userIds: [agent.user_id] }));
    await logAuditEvent({
      orgId: actor.orgId, actorType: 'user', actorId: actor.userId, action: 'agent_employee.take_over', entityType: 'agent_employee', entityId: employeeId,
      beforeState: { owner_user_id: agent.owner_id, is_active: agent.is_active },
      afterState: { owner_user_id: actor.userId, is_active: false },
      metadata: { rooms_left: left.length },
    }, tx);
    return { taken: true, name: agent.name, roomsLeft: left.length, documentLosses };
  });
}

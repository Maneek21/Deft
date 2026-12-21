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
import { and, desc, eq, inArray, isNotNull, isNull, ne, not, or, sql } from 'drizzle-orm';
import {
  agentCertificationChallenges, agentChannelConnections, agentChannelTokens, agentEmployees, agentWebhooks, apiKeys, mcpTokens, orgMembers, spaceMembers, spaces, users,
  agentMemory, notes, projects, taskAssignees, tasks, taskWatchers, wikiPages,
} from '@deft/db/schema';
import { docFolderLinks, documentShares, driveMembers, drives } from '@deft/db/documents';
import { visibleDriveCondition, visibleDriveIdSql, visibleDocumentIdSql } from './document-access.js';
import { endDriveAccessOnDepartureInTx } from './drives.js';
import { lockMembership, recordMembershipChange, recordPrivilege } from './membership-guard.js';
import { visibleTaskSql } from './task-visibility.js';
import { closeStoppedAgentWorkInTx, lockOpenAgentWorkInTx, STOPPED_WORK_DETAIL, type StoppedAgentWork } from './agent-stopped-work.js';
import { db } from './db.js';
import { buildTaskAssignmentRevisionMetadataSql } from './task-assignment-revision.js';
import { agentOwnerLeftSql, ownerOnlyAgentUsers, manageAgent, refuseAgentManagement, type AgentManagementResult, type AgentManagementTx, type ManagementActor } from './agent-management.js';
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
  await lockOpenAgentWorkInTx(tx, orgId, employeeIds);
  await tx.select({ id: agentEmployees.id }).from(agentEmployees).where(and(
    eq(agentEmployees.org_id, orgId), inArray(agentEmployees.id, employeeIds),
  )).orderBy(agentEmployees.id).for('no key update');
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
  await rememberDepartedOwnerInTx(tx, orgId, memberId);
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

export async function agentsWhoseOwnerLeft(orgId: string, agents: ReadonlyArray<{ id: string }>): Promise<Set<string>> {
  if (!agents.length) return new Set();
  const rows = await db.select({ id: agentEmployees.id }).from(agentEmployees).where(and(
    eq(agentEmployees.org_id, orgId), inArray(agentEmployees.id, agents.map(agent => agent.id)), agentOwnerLeftSql(orgId),
  ));
  return new Set(rows.map(row => row.id));
}

// A return also covers owners who left before departures recorded a marker.
// Keep the marker separate from editable settings, until takeover commits.
export async function rememberDepartedOwnerInTx(tx: AgentManagementTx, orgId: string, memberId: string) {
  const owned = and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.created_by, memberId),
    ne(agentEmployees.runtime_kind, DEFTY_SYSTEM_RUNTIME_KIND), eq(agentEmployees.is_deleted, false),
    sql`${agentEmployees.heartbeat_overrides}->>'owner_left' is distinct from 'true'`);
  const accounts = tx.select({ id: agentEmployees.user_id }).from(agentEmployees).where(owned);
  const locked = await tx.select({ id: users.id }).from(users).where(inArray(users.id, accounts)).orderBy(users.id).for('no key update');
  if (!locked.length) return;
  await tx.update(agentEmployees).set({
    heartbeat_overrides: sql`(case when jsonb_typeof(${agentEmployees.heartbeat_overrides}) = 'object'
      then ${agentEmployees.heartbeat_overrides} else '{}'::jsonb end) || '{"owner_left":true}'::jsonb`,
  }).where(and(owned, inArray(agentEmployees.user_id, locked.map(row => row.id))));
}

/**
 * A task's author and project lead can always read it. When that would
 * reveal a restricted task, keep the historical account on it and give the
 * employee a fresh one, just as for a clone sharing another agent's account.
 * Other agents and historical authorship stay intact.
 */
async function takeOverAccount(
  tx: AgentManagementTx, actor: ManagementActor, agent: typeof agentEmployees.$inferSelect, protectedAgent: boolean,
) {
  const { orgId, userId: ownerId } = actor;
  const oldId = agent.user_id;
  const [sibling] = await tx.select({ id: agentEmployees.id }).from(agentEmployees).where(and(
    eq(agentEmployees.org_id, orgId), eq(agentEmployees.user_id, oldId), ne(agentEmployees.id, agent.id), eq(agentEmployees.is_deleted, false),
  )).orderBy(desc(agentEmployees.is_active), agentEmployees.created_at, agentEmployees.id).limit(1);
  const restricted = and(eq(tasks.org_id, orgId), sql`${tasks.metadata}->>'visibility' = 'restricted'`);
  const hidden = and(restricted, not(visibleTaskSql(ownerId)));
  const [historical] = await tx.select({ id: tasks.id }).from(tasks)
    .innerJoin(projects, and(eq(projects.id, tasks.project_id), eq(projects.org_id, orgId)))
    .where(and(hidden, or(eq(tasks.created_by, oldId), eq(projects.lead_id, oldId)))).limit(1);
  let userId = oldId;
  if (sibling || historical) {
    const [original] = await tx.select({ role: orgMembers.role, is_active: orgMembers.is_active }).from(orgMembers)
      .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, oldId)));
    const [account] = await tx.insert(users).values({
      name: agent.name, kind: 'agent', is_agent: true, email_verified: true, agent_employee_id: agent.id,
      avatar_url: agent.avatar_url, title: agent.job_title,
    }).returning({ id: users.id });
    userId = account!.id;
    await tx.insert(orgMembers).values({ org_id: orgId, user_id: userId, role: original?.role ?? 'member', is_active: original?.is_active ?? false });
    if (protectedAgent) await recordPrivilege(tx, { orgId, userId, generation: 0 });
    await tx.update(users).set({ agent_employee_id: sibling?.id ?? null })
      .where(and(eq(users.id, oldId), eq(users.agent_employee_id, agent.id)));
    if (!sibling) {
      const locked = await lockMembership(tx, { orgId, targetUserId: oldId });
      await recordMembershipChange(tx, { orgId, targetUserId: oldId, locked, change: { isActive: false } });
      await tx.update(orgMembers).set({ is_active: false }).where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, oldId)));
    }
  }

  const rooms = await tx.select({
    id: spaces.id,
    type: spaces.type,
    shared: sql<boolean>`exists (
      select 1 from space_members seat where seat.space_id = ${spaces.id} and seat.user_id = ${ownerId})`,
  }).from(spaceMembers).innerJoin(spaces, eq(spaces.id, spaceMembers.space_id))
    .where(and(eq(spaces.org_id, orgId), eq(spaceMembers.user_id, oldId)));
  const drivesHeld = and(eq(driveMembers.org_id, orgId), eq(driveMembers.principal_type, 'user'), eq(driveMembers.principal_id, oldId));
  const sharesHeld = and(eq(documentShares.org_id, orgId), eq(documentShares.principal_type, 'user'), eq(documentShares.principal_id, oldId));
  const driveAllowed = visibleDriveIdSql(ownerId, orgId, sql`${driveMembers.drive_id}`);
  const shareAllowed = visibleDocumentIdSql(ownerId, orgId, sql`${documentShares.document_id}`);
  // A public room can give its members a private drive, document or
  // folder. Keep an unshared seat only when it gives no such extra access.
  const publicIds = rooms.filter(room => !room.shared && room.type === 'public').map(room => room.id);
  const leave = new Set(rooms.filter(room => !room.shared && room.type !== 'public').map(room => room.id));
  if (publicIds.length) {
    const grants = [
      ...await tx.select({ room: driveMembers.principal_id }).from(driveMembers).where(and(
        eq(driveMembers.org_id, orgId), eq(driveMembers.principal_type, 'space'), inArray(driveMembers.principal_id, publicIds), not(driveAllowed))),
      ...await tx.select({ room: documentShares.principal_id }).from(documentShares).where(and(
        eq(documentShares.org_id, orgId), eq(documentShares.principal_type, 'space'), inArray(documentShares.principal_id, publicIds), not(shareAllowed))),
      ...await tx.select({ room: docFolderLinks.principal_id }).from(docFolderLinks).where(and(
        eq(docFolderLinks.org_id, orgId), inArray(docFolderLinks.principal_id, publicIds),
        not(visibleDriveIdSql(ownerId, orgId, sql`${docFolderLinks.drive_id}`)))),
    ];
    for (const grant of grants) leave.add(grant.room);
  }
  const left = [...leave];
  const keep = rooms.map(room => room.id).filter(id => !leave.has(id));
  if (userId !== oldId) {
    if (keep.length) await tx.insert(spaceMembers).values(keep.map(space_id => ({ space_id, user_id: userId })));
    const memberships = await tx.select({ drive_id: driveMembers.drive_id, role: driveMembers.role }).from(driveMembers)
      .where(and(drivesHeld, driveAllowed));
    const shares = await tx.select({ document_id: documentShares.document_id, role: documentShares.role }).from(documentShares)
      .where(and(sharesHeld, shareAllowed));
    if (memberships.length) await tx.insert(driveMembers).values(memberships.map(row => ({
      ...row, org_id: orgId, principal_id: userId, principal_type: 'user' as const, added_by: ownerId,
    })));
    if (shares.length) await tx.insert(documentShares).values(shares.map(row => ({
      ...row, org_id: orgId, principal_id: userId, principal_type: 'user' as const, shared_by: ownerId,
    })));
    // Preserve the overlap, including visibility formerly derived from
    // authorship or leading the project, without changing the other clone.
    await tx.update(tasks).set({
      metadata: sql`jsonb_set(${tasks.metadata}, '{visible_user_ids}', coalesce(${tasks.metadata}->'visible_user_ids', '[]'::jsonb) || to_jsonb(${userId}::text))`,
    }).where(and(restricted, visibleTaskSql(ownerId), visibleTaskSql(oldId)));
    if (!sibling) {
      const allowed = tx.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.org_id, orgId), visibleTaskSql(ownerId)));
      await tx.update(tasks).set({ assignee_id: userId, metadata: buildTaskAssignmentRevisionMetadataSql(crypto.randomUUID()), updated_at: new Date() }).where(and(eq(tasks.org_id, orgId), eq(tasks.assignee_id, oldId), visibleTaskSql(ownerId)));
      await tx.update(taskAssignees).set({ user_id: userId }).where(and(eq(taskAssignees.user_id, oldId), inArray(taskAssignees.task_id, allowed)));
      await tx.update(taskWatchers).set({ user_id: userId }).where(and(eq(taskWatchers.user_id, oldId), inArray(taskWatchers.task_id, allowed)));
    }
  } else {
    if (left.length) await tx.delete(spaceMembers).where(and(eq(spaceMembers.user_id, oldId), inArray(spaceMembers.space_id, left)));
    await tx.delete(documentShares).where(and(sharesHeld, not(shareAllowed)));
    await tx.delete(driveMembers).where(and(drivesHeld, not(driveAllowed)));
    const denied = tx.select({ id: tasks.id }).from(tasks).where(hidden);
    await tx.delete(taskAssignees).where(and(eq(taskAssignees.user_id, oldId), inArray(taskAssignees.task_id, denied)));
    await tx.delete(taskWatchers).where(and(eq(taskWatchers.user_id, oldId), inArray(taskWatchers.task_id, denied)));
    await tx.update(tasks).set({ assignee_id: null, metadata: buildTaskAssignmentRevisionMetadataSql(crypto.randomUUID()), updated_at: new Date() }).where(and(hidden, eq(tasks.assignee_id, oldId)));
    await tx.update(tasks).set({
      metadata: sql`jsonb_set(${tasks.metadata}, '{visible_user_ids}', (${tasks.metadata}->'visible_user_ids') - ${oldId}::text)`,
    }).where(and(hidden, sql`(${tasks.metadata}->'visible_user_ids') ? ${oldId}`));
    await tx.update(notes).set({ is_deleted: true }).where(and(eq(notes.org_id, orgId), eq(notes.user_id, oldId), eq(notes.visibility, 'private')));
    await tx.update(agentMemory).set({ scope: 'archived' }).where(and(
      eq(agentMemory.org_id, orgId), eq(agentMemory.user_id, oldId), inArray(agentMemory.scope, ['user', 'conversation']),
    ));
  }
  // Employee memory is keyed by employee, even for a shared account.
  await tx.update(wikiPages).set({ is_deleted: true, updated_at: new Date() }).where(and(
    eq(wikiPages.org_id, orgId), eq(wikiPages.scope, 'user'),
    or(and(eq(wikiPages.agent_employee_id, agent.id), isNull(wikiPages.user_id)),
      !sibling ? eq(wikiPages.user_id, oldId) : undefined),
  ));
  const documentLosses: PendingAccessLoss[] = [];
  if (!sibling) {
    for (const spaceId of left) documentLosses.push(await accessLossInTx(tx, { orgId, spaceId, userIds: [oldId] }));
    const [personal] = await tx.select({ id: drives.id }).from(drives).where(and(
      eq(drives.org_id, orgId), eq(drives.owner_user_id, oldId), eq(drives.kind, 'personal'), isNull(drives.frozen_at),
      eq(drives.is_deleted, false), not(visibleDriveCondition(ownerId, orgId)),
    ));
    if (personal) documentLosses.push(...await endDriveAccessOnDepartureInTx(tx, orgId, oldId));
    else documentLosses.push(await accessLossInTx(tx, { orgId, userIds: [oldId] }));
  }
  return { userId, left, documentLosses };
}

export type TakeOverResult = { taken: false } | { taken: true; name: string; roomsLeft: number; stopped: StoppedAgentWork; documentLosses: PendingAccessLoss[] };

/**
 * Makes `actor`, an owner or admin the route has checked, the owner of an
 * agent whose owner has left. The agent is paused and its keys end, also when
 * it was still running, because the person who left may hold one. It leaves
 * every direct message and private room its new owner is not in, so the new
 * owner's key opens none of them. `taken: false`: its owner is still here,
 * which also answers the second of two admins doing this at once.
 */
export async function takeOverAgent(actor: ManagementActor, employeeId: string): Promise<AgentManagementResult<TakeOverResult>> {
  return manageAgent({ ...actor, retireAccount: true }, employeeId, async (tx, managed): Promise<TakeOverResult> => {
    const [agent] = await tx.select()
      .from(agentEmployees)
      .where(and(
        eq(agentEmployees.id, employeeId), eq(agentEmployees.org_id, actor.orgId), eq(agentEmployees.is_deleted, false),
        ne(agentEmployees.runtime_kind, DEFTY_SYSTEM_RUNTIME_KIND),
      )).limit(1);
    if (!agent) return refuseAgentManagement({ status: 404, error: 'Agent employee not found', code: 'NOT_FOUND' });
    if (!managed.ownerLeft) return { taken: false };

    const at = new Date();
    await stopAgentsInTx(tx, actor.orgId, [employeeId], at);
    const stopped = await closeStoppedAgentWorkInTx(tx, { orgId: actor.orgId, employeeId, takeover: true });
    await tx.update(agentCertificationChallenges).set({
      status: 'cancelled', failure_reason: STOPPED_WORK_DETAIL, completed_at: at, updated_at: at,
    }).where(and(eq(agentCertificationChallenges.org_id, actor.orgId), eq(agentCertificationChallenges.employee_id, employeeId),
      eq(agentCertificationChallenges.status, 'pending')));
    const { userId, left, documentLosses } = await takeOverAccount(tx, actor, agent, managed.protected);
    await tx.update(agentEmployees).set({
      created_by: actor.userId, user_id: userId, updated_at: at,
      heartbeat_overrides: sql`${agentEmployees.heartbeat_overrides} - 'owner_left'`,
      space_ids: agent.space_ids?.filter(id => !left.includes(id)) ?? null,
    }).where(and(eq(agentEmployees.org_id, actor.orgId), eq(agentEmployees.id, employeeId)));
    await logAuditEvent({
      orgId: actor.orgId, actorType: 'user', actorId: actor.userId, action: 'agent_employee.take_over', entityType: 'agent_employee', entityId: employeeId,
      beforeState: { owner_user_id: agent.created_by, is_active: agent.is_active },
      afterState: { owner_user_id: actor.userId, is_active: false },
      metadata: { rooms_left: left.length },
    }, tx);
    return { taken: true, name: agent.name, roomsLeft: left.length, stopped, documentLosses };
  });
}

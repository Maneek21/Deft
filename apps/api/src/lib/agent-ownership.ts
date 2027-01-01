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
import { and, desc, eq, exists, inArray, isNotNull, isNull, ne, notInArray, or, sql } from 'drizzle-orm';
import {
  agentCertificationChallenges, agentChannelConnections, agentChannelTokens, agentEmployees, agentWebhooks, apiKeys, mcpTokens, orgMembers, spaceMembers, spaces, users,
  agentMemory, taskAssignees, tasks, taskWatchers, teamMembers, teams, wikiPages,
} from '@deft/db/schema';
import { docFolderLinks, documents, documentShares, driveMembers, drives } from '@deft/db/documents';
import { folderIdLinkVisibleSql, highestRoleSql, roleAtLeast, visibleDriveCondition, visibleDriveIdSql, visibleDocumentIdSql, type DocRole } from './document-access.js';
import { endDriveAccessOnDepartureInTx } from './drives.js';
import { lockSchedulesInTx, stopSchedulesInTx, type StoppedSchedule } from './agent-schedules.js';
import { lockMembership, recordMembershipChange, recordPrivilege } from './membership-guard.js';
import { visibleTaskSql } from './task-visibility.js';
import { closeStoppedAgentWorkInTx, lockAffectedAgentsInTx, STOPPED_WORK_DETAIL, type StoppedAgentWork } from './agent-stopped-work.js';
import { getAppRunApprovalResolver } from './app-run-runtime.js';
import { db } from './db.js';
import { againAfterDeadlock } from './deadlock.js';
import { mergeAccessPolicyIntoHeartbeatOverrides } from './agent-access-policy.js';
import { JS_WHITESPACE } from './agent-channel-authority.js';
import { isOwnAgent } from './agent-personal-program.js';
import { agentOwnerLeftSql, ownerOnlyAgentUsers, manageAgent, refuseAgentManagement, type AgentManagementResult, type AgentManagementTx, type ManagementActor } from './agent-management.js';
import { logAuditEvent } from './audit.js';
import { DEFTY_SYSTEM_RUNTIME_KIND } from './defty-identity.js';
import { personalAgentRowSql } from './personal-agent-rule.js';
import { workspaceAgentNames } from './agent-names.js';
import { keyIsOnSql, recordOlderKeysEndedInTx } from './mcp-token.js';
import type { PendingAccessLoss } from './document-access-change.js';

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
  // Takeover pauses one agent. Departure already holds these employee rows
  // with the other affected agents. Requests are locked later in id order.
  await tx.select({ id: agentEmployees.id }).from(agentEmployees)
    .where(and(eq(agentEmployees.org_id, orgId), inArray(agentEmployees.id, employeeIds)))
    .orderBy(agentEmployees.id).for('no key update');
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
  await recordOlderKeysEndedInTx(tx, { orgId, employeeIds, at });
  await tx.update(agentEmployees).set({ is_active: false, mcp_token_hash: null })
    .where(and(eq(agentEmployees.org_id, orgId), inArray(agentEmployees.id, employeeIds)));
}

/**
 * The agents whose own row holds a key this person made, with its hash. An
 * older key is known as theirs only by its `api_keys` row, whatever that row's
 * switch says. No key of theirs is added while their account is locked.
 */
export function agentsHoldingKeysOf(tx: AgentManagementTx, orgId: string, memberId: string) {
  return tx.select({ id: agentEmployees.id, hash: agentEmployees.mcp_token_hash }).from(agentEmployees).where(and(
    eq(agentEmployees.org_id, orgId), ne(agentEmployees.runtime_kind, DEFTY_SYSTEM_RUNTIME_KIND),
    or(
      exists(tx.select({ id: apiKeys.id }).from(apiKeys).where(and(eq(apiKeys.org_id, orgId), eq(apiKeys.created_by, memberId),
        eq(apiKeys.agent_employee_id, agentEmployees.id), eq(apiKeys.key_hash, agentEmployees.mcp_token_hash)))),
      exists(tx.select({ id: mcpTokens.id }).from(mcpTokens).where(and(eq(mcpTokens.org_id, orgId), eq(mcpTokens.created_by, memberId),
        eq(mcpTokens.agent_employee_id, agentEmployees.id), eq(mcpTokens.token_hash, agentEmployees.mcp_token_hash)))),
    ),
  ));
}

/**
 * Ends every agent key this person made, whoever owns the agent: MCP keys, the
 * same key on an agent's own row, channel keys, webhooks, and the agent keys in
 * the list. The agents themselves stay as they are. `held` is what
 * `agentsHoldingKeysOf` found; run it with the agents' rows locked.
 */
export async function endAgentKeysMadeByInTx(
  tx: AgentManagementTx,
  { orgId, memberId, at, held }: { orgId: string; memberId: string; at: Date; held: Awaited<ReturnType<typeof agentsHoldingKeysOf>> },
): Promise<void> {
  await tx.update(mcpTokens).set({ revoked_at: at, updated_at: at })
    .where(and(eq(mcpTokens.org_id, orgId), eq(mcpTokens.created_by, memberId), isNotNull(mcpTokens.agent_employee_id), isNull(mcpTokens.revoked_at)));
  // The same keys on the agents' own rows, unless one was replaced meanwhile.
  for (const { id, hash } of held) {
    await recordOlderKeysEndedInTx(tx, { orgId, employeeIds: [id], at, keyHash: hash! });
    await tx.update(agentEmployees).set({ mcp_token_hash: null })
      .where(and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.id, id), eq(agentEmployees.mcp_token_hash, hash!)));
  }
  await tx.update(agentChannelTokens).set({ is_active: false, revoked_at: at })
    .where(and(eq(agentChannelTokens.org_id, orgId), eq(agentChannelTokens.created_by, memberId), eq(agentChannelTokens.is_active, true)));
  await tx.update(agentWebhooks).set({ enabled: false, updated_at: at })
    .where(and(eq(agentWebhooks.org_id, orgId), eq(agentWebhooks.created_by, memberId), eq(agentWebhooks.enabled, true)));
  // Their other API keys end only on removal (routes/members.ts).
  await tx.update(apiKeys).set({ is_active: false, updated_at: at })
    .where(and(eq(apiKeys.org_id, orgId), eq(apiKeys.created_by, memberId), isNotNull(apiKeys.agent_employee_id), eq(apiKeys.is_active, true)));
}

/**
 * Part of ending a person's access (`endWorkspaceAccess`, routes/members.ts),
 * in its transaction. Recheck account access in the transaction and
 * refresh the paused employees' waiting questions after commit.
 */
export async function endAgentsOfDepartedInTx(tx: AgentManagementTx, orgId: string, memberId: string, at: Date, guest = false) {
  const agents = await tx.select({ id: agentEmployees.id, user_id: agentEmployees.user_id }).from(agentEmployees)
    .where(and(agentsEndingWith(orgId, memberId), guest ? ne(agentEmployees.user_id, memberId) : undefined)).orderBy(agentEmployees.user_id, agentEmployees.id);
  // Include agents the departing member asked, even if someone else owns them.
  // Take all accounts, memberships and employees in the same order as a sweep.
  const accounts = [...new Set(agents.map((agent) => agent.user_id))].filter((id) => id !== memberId);
  const stopping = new Set(agents.map((agent) => agent.id));
  const held = (await agentsHoldingKeysOf(tx, orgId, memberId)).filter((agent) => !stopping.has(agent.id));
  await lockAffectedAgentsInTx(tx, { orgId, askerId: memberId, alsoEmployeeIds: held.map((agent) => agent.id) });
  await endAgentKeysMadeByInTx(tx, { orgId, memberId, at, held });
  const pausedEmployeeIds = agents.map(agent => agent.id);
  await stopAgentsInTx(tx, orgId, pausedEmployeeIds, at);
  await lockSchedulesInTx(tx, orgId, { ownerId: memberId, employeeIds: [...pausedEmployeeIds, ...agents.filter(agent => agent.user_id === memberId).map(agent => agent.id)] });
  const stoppedSchedules = [
    ...await stopSchedulesInTx(tx, orgId, 'owner_left', { employeeIds: [], ownerId: memberId }),
    ...await stopSchedulesInTx(tx, orgId, 'agent_gone', { employeeIds: agents.filter(agent => agent.user_id === memberId).map(agent => agent.id) }),
    ...await stopSchedulesInTx(tx, orgId, 'agent_owner', { employeeIds: pausedEmployeeIds }),
  ];
  await rememberDepartedOwnerInTx(tx, orgId, memberId);
  if (accounts.length === 0) return { pausedAccounts: [], pausedEmployeeIds, stoppedSchedules };
  // A shared account follows the employee it points at. Keep a surviving
  // clone's document access live even before the other agent is taken over.
  const siblings = await tx.select({ userId: agentEmployees.user_id, id: agentEmployees.id }).from(agentEmployees)
    .where(and(eq(agentEmployees.org_id, orgId), inArray(agentEmployees.user_id, accounts),
      eq(agentEmployees.is_active, true), eq(agentEmployees.is_deleted, false)))
    .orderBy(agentEmployees.created_at, agentEmployees.id);
  for (const sibling of siblings) {
    await tx.update(users).set({ agent_employee_id: sibling.id })
      .where(and(eq(users.id, sibling.userId), inArray(users.agent_employee_id, pausedEmployeeIds)));
  }
  return { pausedAccounts: accounts.filter(id => !siblings.some(sibling => sibling.userId === id)), pausedEmployeeIds, stoppedSchedules };
}

/**
 * For the confirmation before a removal: the agents that will stop, and how
 * many live keys end. An agent's key is kept as an MCP token, as an API key
 * and on the agent's own row, with one hash; it is counted once.
 */
export async function previewDepartureOfAgents(orgId: string, memberId: string) {
  const agents = await db.select({ id: agentEmployees.id, name: agentEmployees.name, userId: agentEmployees.user_id, personal: personalAgentRowSql }).from(agentEmployees)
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
    db.select({ total: sql<number>`count(distinct ${apiKeys.key_hash})::int` }).from(apiKeys).where(and(eq(apiKeys.org_id, orgId), keyIsOnSql, or(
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
    agents: agents.map(({ userId, personal, ...agent }) => ({ ...agent, owner_only: protectedUsers.has(userId), ...(personal && { personal }) })),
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

/** Their agents that do not say yet that their owner has left. */
const ownedUnmarked = (orgId: string, memberId: string) => and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.created_by, memberId),
  ne(agentEmployees.runtime_kind, DEFTY_SYSTEM_RUNTIME_KIND), eq(agentEmployees.is_deleted, false),
  sql`${agentEmployees.heartbeat_overrides}->>'owner_left' is distinct from 'true'`);

// A return also covers owners who left before departures recorded a marker.
// Keep the marker separate from editable settings, until takeover commits.
export async function rememberDepartedOwnerInTx(tx: AgentManagementTx, orgId: string, memberId: string) {
  const owned = ownedUnmarked(orgId, memberId);
  const accounts = tx.select({ id: agentEmployees.user_id }).from(agentEmployees).where(owned);
  const locked = await tx.select({ id: users.id }).from(users).where(inArray(users.id, accounts)).orderBy(users.id).for('no key update');
  if (!locked.length) return;
  await tx.update(agentEmployees).set({
    heartbeat_overrides: sql`(case when jsonb_typeof(${agentEmployees.heartbeat_overrides}) = 'object'
      then ${agentEmployees.heartbeat_overrides} else '{}'::jsonb end) || '{"owner_left":true}'::jsonb`,
  }).where(and(owned, inArray(agentEmployees.user_id, locked.map(row => row.id))));
}

/**
 * The agents of somebody invited back, in the invitation's transaction: those
 * they owned need a new owner (`rememberDepartedOwnerInTx`), and one that is
 * shared with people by name is theirs to use once they are named again. Only
 * they are taken off those lists: how each agent is shared, and everything
 * else in its settings, stays as it is saved at that moment.
 */
export async function returnToAgentsInTx(tx: AgentManagementTx, orgId: string, memberId: string) {
  const settings = agentEmployees.heartbeat_overrides;
  const list = sql`${settings} #> '{access_policy,allowed_user_ids}'`;
  const entries = sql`jsonb_array_elements(case when jsonb_typeof(${list}) = 'array' then ${list} else '[]'::jsonb end)`;
  // Read as lib/agent-access-policy.ts reads it.
  const isTheirs = sql`btrim(named.entry #>> '{}', ${JS_WHITESPACE}) = ${memberId}`;
  const naming = and(eq(agentEmployees.org_id, orgId), sql`exists (select 1 from ${entries} named(entry) where ${isTheirs})`);
  // All accounts at once and before any agent, like every change of an agent:
  // `manageAgent` reads the settings under this lock and writes them back.
  const affected = tx.select({ id: agentEmployees.user_id }).from(agentEmployees)
    .where(or(naming, ownedUnmarked(orgId, memberId)));
  await tx.select({ id: users.id }).from(users).where(inArray(users.id, affected)).orderBy(users.id).for('no key update');
  await rememberDepartedOwnerInTx(tx, orgId, memberId);
  await tx.update(agentEmployees).set({
    heartbeat_overrides: sql`jsonb_set(${settings}, '{access_policy,allowed_user_ids}', coalesce((
      select jsonb_agg(named.entry order by named.place) from ${entries} with ordinality named(entry, place) where ${isTheirs} is not true), '[]'::jsonb))`,
  }).where(naming);
}

// A room grant cannot be lowered for a single member. Leave an unjoined
// public room if any of its grants would give more than the owner has.
async function transferShares(
  tx: AgentManagementTx, { orgId, userId: ownerId }: ManagementActor, oldId: string, userId: string,
  publicIds: string[], leave: Set<string>,
) {
  const staysBehind = (drive: { kind: string; holder: string | null }) =>
    drive.kind === 'personal' && drive.holder === oldId;
  const grants = await tx.select({
    driveId: driveMembers.drive_id, type: driveMembers.principal_type, principal: driveMembers.principal_id,
    role: driveMembers.role, kind: drives.kind, holder: drives.owner_user_id,
    ownerRole: sql<DocRole | null>`(${highestRoleSql(min => visibleDriveIdSql(ownerId, orgId, sql`${driveMembers.drive_id}`, min))})`,
  }).from(driveMembers).innerJoin(drives, and(eq(drives.id, driveMembers.drive_id), eq(drives.org_id, orgId)))
    .where(and(eq(driveMembers.org_id, orgId), or(
      and(eq(driveMembers.principal_type, 'user'), eq(driveMembers.principal_id, oldId)),
      and(eq(driveMembers.principal_type, 'space'), inArray(driveMembers.principal_id, publicIds)),
    )));
  const memberships: (typeof driveMembers.$inferInsert)[] = [];
  for (const grant of grants) {
    if (grant.type === 'space') {
      if (staysBehind(grant) || !roleAtLeast(grant.ownerRole, grant.role)) leave.add(grant.principal);
    } else if (grant.ownerRole && !staysBehind(grant)) {
      memberships.push({
        org_id: orgId, drive_id: grant.driveId, principal_type: 'user', principal_id: userId,
        role: roleAtLeast(grant.ownerRole, grant.role) ? grant.role : grant.ownerRole,
      });
    }
  }
  if (memberships.length) await tx.insert(driveMembers).values(memberships);

  const shares = await tx.select({
    documentId: documentShares.document_id, type: documentShares.principal_type, principal: documentShares.principal_id,
    role: documentShares.role, kind: drives.kind, holder: drives.owner_user_id,
    ownerRole: sql<DocRole | null>`(${highestRoleSql(min => visibleDocumentIdSql(ownerId, orgId, sql`${documentShares.document_id}`, min))})`,
  }).from(documentShares).innerJoin(documents, and(eq(documents.id, documentShares.document_id), eq(documents.org_id, orgId)))
    .innerJoin(drives, and(eq(drives.id, documents.drive_id), eq(drives.org_id, orgId)))
    .where(and(eq(documentShares.org_id, orgId), or(
      and(eq(documentShares.principal_type, 'user'), eq(documentShares.principal_id, oldId)),
      and(eq(documentShares.principal_type, 'space'), inArray(documentShares.principal_id, publicIds)),
    )));
  const direct: (typeof documentShares.$inferInsert)[] = [];
  for (const share of shares) {
    if (share.type === 'space') {
      if (staysBehind(share) || !roleAtLeast(share.ownerRole, share.role)) leave.add(share.principal);
    } else if (share.ownerRole && !staysBehind(share)) {
      direct.push({
        org_id: orgId, document_id: share.documentId, principal_type: 'user', principal_id: userId,
        role: share.ownerRole === 'full' || roleAtLeast(share.ownerRole, share.role) ? share.role : share.ownerRole,
      });
    }
  }
  if (direct.length) await tx.insert(documentShares).values(direct);
  if (publicIds.length) {
    const folders = await tx.select({
      room: docFolderLinks.principal_id, role: docFolderLinks.role, kind: drives.kind, holder: drives.owner_user_id,
      ownerRole: sql<DocRole | null>`(${highestRoleSql(min => sql`(
        ${visibleDriveIdSql(ownerId, orgId, sql`${docFolderLinks.drive_id}`, min)}
        or ${folderIdLinkVisibleSql(ownerId, orgId, sql`${docFolderLinks.folder_id}`, min)})`)})`,
    }).from(docFolderLinks).innerJoin(drives, and(eq(drives.id, docFolderLinks.drive_id), eq(drives.org_id, orgId)))
      .where(and(eq(docFolderLinks.org_id, orgId), eq(docFolderLinks.principal_type, 'space'),
        inArray(docFolderLinks.principal_id, publicIds)));
    for (const folder of folders) if (staysBehind(folder) || !roleAtLeast(folder.ownerRole, folder.role)) leave.add(folder.room);
  }
}

async function transferTasks(
  tx: AgentManagementTx, { orgId, userId: ownerId }: ManagementActor, oldId: string, userId: string, sibling: boolean,
) {
  const visible = and(eq(tasks.org_id, orgId), eq(tasks.is_deleted, false), visibleTaskSql(ownerId));
  const open = and(visible, notInArray(tasks.status, ['done', 'cancelled']));
  // Preserve named viewers, including object keys. Authorship and project
  // leadership stay with the historical account, never with the new one.
  const viewers = sql`${tasks.metadata}->'visible_user_ids'`;
  const restrictedTarget = and(visible, sql`${tasks.metadata}->>'visibility' = 'restricted'`,
    or(sql`(${viewers}) ? ${oldId}`, and(open, eq(tasks.assignee_id, oldId))));
  const primaryTarget = and(open, eq(tasks.assignee_id, oldId));
  // Lock all affected task rows in ascending ID order before updating so concurrent handovers serialize cleanly.
  // Both targets in one condition: who may see a task is the expensive part, and is asked once, of these tasks only.
  const lockedTasks = await tx.select({ id: tasks.id }).from(tasks)
    .where(and(visible, or(
      and(notInArray(tasks.status, ['done', 'cancelled']), eq(tasks.assignee_id, oldId)),
      and(sql`${tasks.metadata}->>'visibility' = 'restricted'`, sql`(${viewers}) ? ${oldId}`),
    )))
    .orderBy(tasks.id)
    .for('no key update');
  const lockedTaskIds = lockedTasks.map((row) => row.id);
  if (lockedTaskIds.length > 0) {
    await tx.update(tasks).set({
      metadata: sql`jsonb_set(${tasks.metadata}, '{visible_user_ids}', (case jsonb_typeof(${viewers})
        when 'object' then to_jsonb(array(select jsonb_object_keys(${viewers})))
        when 'array' then jsonb_path_query_array(${viewers}, '$[*] ? (@.type() == "string")')
        else '[]'::jsonb end) || to_jsonb(${userId}::text))`,
    }).where(and(inArray(tasks.id, lockedTaskIds), restrictedTarget));
  }
  const allowed = tx.select({ id: tasks.id }).from(tasks).where(open);
  const secondary = and(eq(taskAssignees.user_id, oldId), inArray(taskAssignees.task_id, allowed));
  const watching = and(eq(taskWatchers.user_id, oldId), inArray(taskWatchers.task_id, allowed));
  if (sibling) {
    // The clone stays primary. The new account can be an additional assignee.
    const assigned = [
      ...await tx.select({ task_id: tasks.id }).from(tasks).where(and(open, eq(tasks.assignee_id, oldId))),
      ...await tx.select({ task_id: taskAssignees.task_id }).from(taskAssignees).where(secondary),
    ];
    const watched = await tx.select({ task_id: taskWatchers.task_id }).from(taskWatchers).where(watching);
    if (assigned.length) await tx.insert(taskAssignees).values(assigned.map(row => ({ ...row, user_id: userId }))).onConflictDoNothing();
    if (watched.length) await tx.insert(taskWatchers).values(watched.map(row => ({ ...row, user_id: userId })));
  } else {
    const primaryTasks = lockedTaskIds.length > 0
      ? await tx.update(tasks).set({ assignee_id: userId, updated_at: new Date() })
        .where(and(inArray(tasks.id, lockedTaskIds), primaryTarget))
        .returning({ id: tasks.id })
      : [];
    if (primaryTasks.length) {
      // Remove the retired account's additional-assignee rows on tasks where the taken-over
      // agent becomes primary (even for personal-runtime agents) before moving remaining rows.
      await tx.delete(taskAssignees).where(and(
        eq(taskAssignees.user_id, oldId),
        inArray(taskAssignees.task_id, primaryTasks.map((row) => row.id)),
      ));
    }
    await tx.update(taskAssignees).set({ user_id: userId }).where(secondary);
    await tx.update(taskWatchers).set({ user_id: userId }).where(watching);
  }
}

async function takeOverAccount(
  tx: AgentManagementTx, actor: ManagementActor, agent: typeof agentEmployees.$inferSelect, protectedAgent: boolean,
  sibling: typeof agentEmployees.$inferSelect | undefined,
) {
  const { orgId, userId: ownerId } = actor;
  const oldId = agent.user_id;
  const [account] = await tx.insert(users).values({
    name: agent.name, kind: 'agent', is_agent: true, email_verified: true, agent_employee_id: agent.id,
    avatar_url: agent.avatar_url, title: agent.job_title,
  }).returning({ id: users.id });
  const userId = account!.id;
  await tx.insert(orgMembers).values({ org_id: orgId, user_id: userId, role: 'member' });
  if (protectedAgent) await recordPrivilege(tx, { orgId, userId, generation: 0 });

  const rooms = await tx.select({
    seat: spaceMembers, type: spaces.type,
    shared: sql<boolean>`exists (select 1 from space_members seat where seat.space_id = ${spaces.id} and seat.user_id = ${ownerId})`,
  }).from(spaceMembers).innerJoin(spaces, eq(spaces.id, spaceMembers.space_id))
    .where(and(eq(spaces.org_id, orgId), eq(spaceMembers.user_id, oldId)));
  const leave = new Set<string>(), publicIds: string[] = [];
  for (const { seat, type, shared } of rooms) {
    // A clone's direct conversation cannot acquire an extra participant.
    if (sibling && (type === 'dm' || type === 'group_dm' || type === 'agent_conversation')) leave.add(seat.space_id);
    else if (!shared && type === 'public') publicIds.push(seat.space_id);
    else if (!shared) leave.add(seat.space_id);
  }
  // Decide which drives follow the account before evaluating their shares.
  // Any personal drive still held by oldId belongs to a sibling or will freeze.
  if (!sibling) {
    await tx.update(drives).set({ owner_user_id: userId, updated_at: new Date() }).where(and(
      eq(drives.org_id, orgId), eq(drives.owner_user_id, oldId), eq(drives.kind, 'personal'), isNull(drives.frozen_at),
      visibleDriveCondition(ownerId, orgId, 'full'),
    ));
  }
  await transferShares(tx, actor, oldId, userId, publicIds, leave);
  const keep = rooms.filter(({ seat }) => !leave.has(seat.space_id));
  const left = [...leave];
  // Only workspace owners and admins reach here. Both can see every live team.
  const memberships = await tx.select({ team_id: teamMembers.team_id }).from(teamMembers)
    .innerJoin(teams, and(eq(teams.id, teamMembers.team_id), eq(teams.org_id, orgId), eq(teams.is_archived, false)))
    .where(and(eq(teamMembers.org_id, orgId), eq(teamMembers.user_id, oldId)));
  if (memberships.length) await tx.insert(teamMembers).values(memberships.map(row => ({ ...row, org_id: orgId, user_id: userId })));
  await transferTasks(tx, actor, oldId, userId, Boolean(sibling));

  const documentLosses: PendingAccessLoss[] = [];
  if (sibling) {
    if (keep.length) await tx.insert(spaceMembers).values(keep.map(({ seat }) => ({
      space_id: seat.space_id, user_id: userId, last_read_at: seat.last_read_at, last_read_message_id: seat.last_read_message_id,
    })));
    await tx.update(users).set({
      agent_employee_id: sibling.id, name: sibling.name, avatar_url: sibling.avatar_url, title: sibling.job_title,
    }).where(eq(users.id, oldId));
  } else {
    if (keep.length) await tx.update(spaceMembers).set({ user_id: userId })
      .where(and(eq(spaceMembers.user_id, oldId), inArray(spaceMembers.space_id, keep.map(({ seat }) => seat.space_id))));
    if (left.length) await tx.delete(spaceMembers).where(and(eq(spaceMembers.user_id, oldId), inArray(spaceMembers.space_id, left)));
    await tx.delete(teamMembers).where(and(eq(teamMembers.org_id, orgId), eq(teamMembers.user_id, oldId)));
    const locked = await lockMembership(tx, { orgId, targetUserId: oldId });
    await recordMembershipChange(tx, { orgId, targetUserId: oldId, locked, change: { isActive: false } });
    await tx.update(orgMembers).set({ is_active: false }).where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, oldId)));
    await tx.update(users).set({ agent_employee_id: null }).where(eq(users.id, oldId));
    await tx.update(agentMemory).set({ scope: 'archived' }).where(and(
      eq(agentMemory.org_id, orgId), eq(agentMemory.user_id, oldId), inArray(agentMemory.scope, ['user', 'conversation']),
    ));
    documentLosses.push(...await endDriveAccessOnDepartureInTx(tx, orgId, oldId, []));
    await tx.delete(documentShares).where(and(eq(documentShares.org_id, orgId), eq(documentShares.principal_type, 'user'), eq(documentShares.principal_id, oldId)));
    await tx.delete(driveMembers).where(and(eq(driveMembers.org_id, orgId), eq(driveMembers.principal_type, 'user'), eq(driveMembers.principal_id, oldId)));
  }
  // Employee memory can be keyed by employee even on a shared account.
  await tx.update(wikiPages).set({ is_deleted: true, updated_at: new Date() }).where(and(
    eq(wikiPages.org_id, orgId), or(eq(wikiPages.scope, 'user'), and(eq(wikiPages.scope, 'space'), isNull(wikiPages.space_id))),
    or(eq(wikiPages.agent_employee_id, agent.id),
      !sibling ? eq(wikiPages.user_id, oldId) : undefined),
  ));
  return { userId, left, documentLosses, kept: new Set(keep.map(({ seat }) => seat.space_id)) };
}

export type TakeOverResult = { taken: false } | { taken: true; name: string; roomsLeft: number; stopped: StoppedAgentWork; stoppedSchedules: StoppedSchedule[]; documentLosses: PendingAccessLoss[] };

/**
 * Makes `actor`, an owner or admin the route has checked, the owner of an
 * agent whose owner has left. The agent is paused and its keys end, also when
 * it was still running, because the person who left may hold one. It leaves
 * every direct message and private room its new owner is not in, so the new
 * owner's key opens none of them. `taken: false`: its owner is still here,
 * which also answers the second of two admins doing this at once.
 */
export async function takeOverAgent(actor: ManagementActor, employeeId: string): Promise<AgentManagementResult<TakeOverResult>> {
  // Cold runtime setup uses the pool. Finish it before taking a transaction connection.
  const approvalResolver = await getAppRunApprovalResolver();
  // It takes the agent out of its teams and rooms, which others may be changing in another order.
  return againAfterDeadlock(() => manageAgent({ ...actor, retireAccount: true, changes: { takeOver: true } }, employeeId, async (tx, managed): Promise<TakeOverResult> => {
    const [agent] = await tx.select()
      .from(agentEmployees)
      .where(and(
        eq(agentEmployees.id, employeeId), eq(agentEmployees.org_id, actor.orgId), eq(agentEmployees.is_deleted, false),
        ne(agentEmployees.runtime_kind, DEFTY_SYSTEM_RUNTIME_KIND),
      )).limit(1);
    if (!agent) return refuseAgentManagement({ status: 404, error: 'Agent employee not found', code: 'NOT_FOUND' });
    if (!managed.ownerLeft) return { taken: false };

    // Older clones can share an account. Check both names before moving the
    // agent or restoring its sibling's name on the old account.
    const names = await workspaceAgentNames(tx, actor.orgId, agent);
    agent.name = names.requireName(agent.name);
    const [sibling] = await tx.select().from(agentEmployees).where(and(
      eq(agentEmployees.org_id, actor.orgId), eq(agentEmployees.user_id, agent.user_id), ne(agentEmployees.id, agent.id), eq(agentEmployees.is_deleted, false),
    )).orderBy(desc(agentEmployees.is_active), agentEmployees.created_at, agentEmployees.id).limit(1);
    if (sibling) {
      const siblingNames = await workspaceAgentNames(tx, actor.orgId, sibling);
      const name = siblingNames.requireName(sibling.name);
      if (name !== sibling.name) {
        await tx.update(agentEmployees).set({ name }).where(and(eq(agentEmployees.org_id, actor.orgId), eq(agentEmployees.id, sibling.id)));
        sibling.name = name;
      }
    }

    const at = new Date();
    await stopAgentsInTx(tx, actor.orgId, [employeeId], at);
    const stoppedSchedules = await stopSchedulesInTx(tx, actor.orgId, 'agent_owner', { employeeIds: [employeeId] });
    const stopped = await closeStoppedAgentWorkInTx(tx, {
      orgId: actor.orgId, employeeId, takeover: true, newOwnerId: actor.userId, approvalResolver,
    });
    await tx.update(agentCertificationChallenges).set({
      status: 'cancelled', failure_reason: STOPPED_WORK_DETAIL, completed_at: at, updated_at: at,
    }).where(and(eq(agentCertificationChallenges.org_id, actor.orgId), eq(agentCertificationChallenges.employee_id, employeeId),
      eq(agentCertificationChallenges.status, 'pending')));
    const { userId, left, kept, documentLosses } = await takeOverAccount(tx, actor, agent, managed.protected, sibling);
    await tx.update(agentEmployees).set({
      created_by: actor.userId, user_id: userId, name: agent.name, updated_at: at,
      ...(managed.personal && { heartbeat_enabled: false }),
      // Never carry an old grant to the new owner's personal program.
      heartbeat_overrides: isOwnAgent(agent.runtime_kind)
        ? sql`${JSON.stringify(mergeAccessPolicyIntoHeartbeatOverrides(agent.heartbeat_overrides, { preset: 'private' }))}::jsonb - 'owner_left' - 'trigger_owners' - 'heartbeat_owner' - 'heartbeat_revision'`
        : sql`${agentEmployees.heartbeat_overrides} - 'owner_left' - 'trigger_owners' - 'heartbeat_owner' - 'heartbeat_revision'`,
      space_ids: agent.space_ids?.filter(id => kept.has(id)) ?? null,
    }).where(and(eq(agentEmployees.org_id, actor.orgId), eq(agentEmployees.id, employeeId)));
    await logAuditEvent({
      orgId: actor.orgId, actorType: 'user', actorId: actor.userId, action: 'agent_employee.take_over', entityType: 'agent_employee', entityId: employeeId,
      beforeState: { owner_user_id: agent.created_by, account_user_id: agent.user_id, is_active: agent.is_active },
      afterState: { owner_user_id: actor.userId, is_active: false },
      metadata: { rooms_left: left.length },
    }, tx);
    return { taken: true, name: agent.name, roomsLeft: left.length, stopped, stoppedSchedules, documentLosses };
  }));
}

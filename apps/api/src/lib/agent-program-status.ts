import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { agentChannelConnections, agentChannelEvents, agentChannelTokens, agentEmployees, jobQueue, teamMembers, teams } from '@deft/db/schema';
import { canUserInvokeAgent, isOnlyForItsOwner, readAgentAccessPolicy, type AgentAccessPreset } from './agent-access-policy.js';
import { claimableChannelEventSql } from './agent-channel.js';
import { isPersonalProgram } from './agent-personal-program.js';
import { isPostMessagesOnly } from './agent-posting-only.js';
import { describeAgentRuntimeRecovery, isOwnAgent, type AgentRuntimeRecovery } from './agent-runtime-recovery.js';
import { db } from './db.js';

type Employee = Pick<typeof agentEmployees.$inferSelect,
  'id' | 'name' | 'slug' | 'runtime_kind' | 'is_active' | 'unhealthy' | 'is_deleted' | 'disabled_tools'
  | 'daily_action_count' | 'max_daily_actions' | 'daily_cost_cents' | 'daily_budget_cents'
  | 'heartbeat_overrides' | 'project_ids'>;
type Connection = Pick<typeof agentChannelConnections.$inferSelect, 'status' | 'last_seen_at' | 'metadata'>;
// The list has already removed internal settings. Carry the resolved owner separately.
type Program = { employee: Employee; ownerId: string | null; connection?: Connection; ownerName?: string | null };
type Status = { recovery: AgentRuntimeRecovery; viewerCanUse: boolean; access: AgentAccessPreset; pending: number };

const atLimit = (e: Employee) => e.daily_action_count >= e.max_daily_actions;
const overBudget = (e: Employee) => e.daily_budget_cents !== null && e.daily_cost_cents >= e.daily_budget_cents;

/** Read the same facts for one Developer page or a whole list, without a query per agent. */
export async function agentProgramStatuses(orgId: string, viewerId: string, rows: Program[]): Promise<Map<string, Status>> {
  const programs = rows.filter(({ employee }) => isOwnAgent(employee.runtime_kind));
  const result = new Map<string, Status>();
  if (programs.length === 0) return result;

  const ids = programs.map(({ employee }) => employee.id);
  const teamIds = programs.flatMap(({ employee }) => readAgentAccessPolicy(employee).allowed_team_ids);
  const [keys, work, memberships, resets] = await Promise.all([
    db.selectDistinct({
      id: agentChannelTokens.agent_employee_id,
      now: sql<number>`extract(epoch from now()) * 1000`.mapWith(Number),
    }).from(agentChannelTokens).where(and(
      eq(agentChannelTokens.org_id, orgId), inArray(agentChannelTokens.agent_employee_id, ids),
      eq(agentChannelTokens.is_active, true), isNull(agentChannelTokens.revoked_at),
    )),
    db.select({
      id: agentChannelEvents.agent_employee_id,
      pending: sql<number>`count(*) filter (where ${agentChannelEvents.status} = 'pending'
        and ${agentChannelEvents.kind} <> 'certification.challenge' and ${claimableChannelEventSql()})::int`,
      busy: sql<boolean>`bool_or(${agentChannelEvents.claim_token} is not null
        and ${agentChannelEvents.claim_owner} not like 'mcp-manual:%' and ${agentChannelEvents.lease_expires_at} > now())`,
    }).from(agentChannelEvents).where(and(
      eq(agentChannelEvents.org_id, orgId), inArray(agentChannelEvents.agent_employee_id, ids),
      inArray(agentChannelEvents.status, ['pending', 'delivered', 'acknowledged', 'running', 'approval_pending']),
    )).groupBy(agentChannelEvents.agent_employee_id),
    teamIds.length === 0 ? [] : db.select({ id: teamMembers.team_id }).from(teamMembers)
      .innerJoin(teams, eq(teams.id, teamMembers.team_id)).where(and(
        eq(teamMembers.org_id, orgId), eq(teamMembers.user_id, viewerId), inArray(teamMembers.team_id, teamIds),
        eq(teams.org_id, orgId), eq(teams.is_archived, false),
      )),
    // The reset is a single system job. Its next scheduled run can differ from midnight.
    !programs.some(({ employee }) => atLimit(employee) || overBudget(employee)) ? []
      : db.select({ at: jobQueue.run_at }).from(jobQueue).where(and(
          isNull(jobQueue.org_id), eq(jobQueue.cron_key, 'agent-daily-reset'), eq(jobQueue.status, 'pending'),
        )).orderBy(asc(jobQueue.run_at)).limit(1),
  ]);
  const active = new Set(keys.map(({ id }) => id));
  const now = keys[0] ? new Date(keys[0].now) : new Date();
  const queue = new Map(work.map((row) => [row.id, row]));
  const actorTeamIds = memberships.map(({ id }) => id);

  for (const { employee, ownerId, connection, ownerName } of programs) {
    const policy = readAgentAccessPolicy(employee);
    const owner = ownerName?.trim() || 'its owner';
    const others = policy.allowed_user_ids.filter((id) => id !== ownerId).length;
    const onlyOwner = isOnlyForItsOwner(employee, isPersonalProgram(connection?.metadata))
      || (policy.preset === 'private' && others === 0);
    const viewerCanUse = onlyOwner ? ownerId === viewerId : canUserInvokeAgent({
      policy, actorUserId: viewerId, actorTeamIds, ownerUserId: ownerId ?? '',
    });
    const viewerNote = viewerCanUse ? null
      : !ownerId ? 'Ask an admin for access.'
      : onlyOwner ? `It answers only ${owner}.`
      : policy.preset === 'private' && others > 0 ? `It answers ${owner} and ${others} other ${others === 1 ? 'person' : 'people'}.`
      : `Ask ${ownerName?.trim() || 'an admin'} for access.`;
    const current = queue.get(employee.id);
    const recovery = describeAgentRuntimeRecovery({
      runtimeKind: employee.runtime_kind, name: employee.name, slug: employee.slug, viewerNote,
      isDeleted: employee.is_deleted, isActive: employee.is_active, unhealthy: employee.unhealthy,
      postingOnly: isPostMessagesOnly(employee.disabled_tools), dailyLimitReached: atLimit(employee),
      overBudget: overBudget(employee), nextReset: resets[0]?.at,
      programState: connection?.metadata.program_state, hasChannelToken: active.has(employee.id),
      connectionStatus: connection?.status, lastSeenAt: connection?.last_seen_at,
      busy: current?.busy, pendingDeliveries: current?.pending ?? 0, failedDeliveries: 0, now,
    });
    result.set(employee.id, { recovery, viewerCanUse, access: onlyOwner ? 'private' : policy.preset, pending: current?.pending ?? 0 });
  }
  return result;
}

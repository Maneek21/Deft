/**
 * What a person is told about an agent they may not use: whom to ask. The same
 * words in every list that offers agents, and to the sender alone after a
 * message, a comment or an assignment the agent will not act on.
 *
 * It names the agent's owner and nobody else who may use the agent, and only to
 * someone who may see the owner (lib/people-visibility.ts). It decides nothing:
 * who may use an agent is lib/agent-access-policy.ts.
 */
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { agentChannelConnections, agentEmployees, orgMembers, users } from '@deft/db/schema';
import { canActorInvokeEmployee, isOnlyForItsOwner, type AgentAccessEmployeeShape } from './agent-access-policy.js';
import { isPersonalProgram } from './agent-personal-program.js';
import { employeeNotPostingOnlyCondition } from './agent-posting-only.js';
import { currentAgentOwnerSql, eligibleAgentOwner, ownerLeftMarker } from './agent-owner-rule.js';
import { db } from './db.js';
import { DEFTY_SYSTEM_RUNTIME_KIND } from './defty-identity.js';
import type { AgentTaskDispatchResult } from './dispatch-agent-task.js';
import { peopleViewer, personVisibleSql, type PeopleViewer } from './people-visibility.js';

export const askForAccess = (ownerName: string | null | undefined): string => `Ask ${ownerName?.trim() || 'an admin'} for access`;

/** Said of an agent nobody but its owner can ever use: there is no access to ask for. */
export const answersOnly = (ownerName: string | null | undefined): string => `Answers only ${ownerName?.trim() || 'its owner'}`;

type Agent = Pick<AgentAccessEmployeeShape, 'created_by' | 'heartbeat_overrides' | 'project_ids'> & { id: string };

/** Which of these agents are only for their owner (lib/agent-access-policy.ts), by employee id. */
async function onlyForTheirOwners(orgId: string, employeeIds: string[]): Promise<Set<string>> {
  if (employeeIds.length === 0) return new Set();
  const rows = await db.select({
    id: agentEmployees.id, runtime_kind: agentEmployees.runtime_kind, heartbeat_overrides: agentEmployees.heartbeat_overrides,
    project_ids: agentEmployees.project_ids, connected_as: agentChannelConnections.metadata,
  }).from(agentEmployees)
    .leftJoin(agentChannelConnections, and(eq(agentChannelConnections.agent_employee_id, agentEmployees.id), eq(agentChannelConnections.org_id, orgId)))
    .where(and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.is_deleted, false), inArray(agentEmployees.id, employeeIds),
      sql`${currentAgentOwnerSql({ orgId, ownerId: agentEmployees.created_by, overrides: agentEmployees.heartbeat_overrides })} is not null`));
  return new Set(rows.flatMap((row) => isOnlyForItsOwner(row, isPersonalProgram(row.connected_as)) ? [row.id] : []));
}

/** Whom to ask, by employee id, for each of `agents` the reader may not use. The caller passes only agents the reader may see. */
export async function accessHints(viewer: PeopleViewer, agents: readonly Agent[]): Promise<Map<string, string>> {
  const refused: Agent[] = [];
  for (const agent of agents) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await canActorInvokeEmployee(viewer.orgId, agent, viewer.userId))) refused.push(agent);
  }
  const ownerIds = [...new Set(refused.flatMap((agent) => agent.created_by ? [agent.created_by] : []))];
  const owners = ownerIds.length === 0 ? [] : await db.select({ id: users.id, name: users.name }).from(users)
    .innerJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eligibleAgentOwner(viewer.orgId)))
    .where(and(inArray(users.id, ownerIds), eq(users.kind, 'human'), personVisibleSql(viewer, users.id)));
  const names = new Map(owners.map((owner) => [owner.id, owner.name]));
  const ownersAlone = await onlyForTheirOwners(viewer.orgId, refused.map((agent) => agent.id));
  return new Map(refused.map((agent) => [agent.id, (ownersAlone.has(agent.id) ? answersOnly : askForAccess)(ownerLeftMarker(agent.heartbeat_overrides) ? null : names.get(agent.created_by ?? ''))]));
}

export function agentAccessLine(name: string, hint: string): string {
  return hint.startsWith('Answers only ') ? `${name} a${hint.slice(1)}.` : `${name} won’t respond. ${hint}.`;
}

/**
 * The line for someone who has just mentioned, messaged or assigned these
 * agents: "Robin won’t respond. Ask Dana for access.", or "Robin answers only
 * Dana.", for each they may not use. Null when there is nothing to say. Never throws: what they sent stands.
 */
export async function agentAccessNotice(orgId: string, senderId: string, agentUserIds: readonly string[]): Promise<string | null> {
  const ids = [...new Set(agentUserIds)];
  if (ids.length === 0) return null;
  try {
    const viewer = await peopleViewer(orgId, senderId);
    const agents = await db.select({
      id: agentEmployees.id, is_active: agentEmployees.is_active, user_id: agentEmployees.user_id, name: agentEmployees.name, created_by: agentEmployees.created_by,
      heartbeat_overrides: agentEmployees.heartbeat_overrides, project_ids: agentEmployees.project_ids,
    }).from(agentEmployees).where(and(
      eq(agentEmployees.org_id, orgId), inArray(agentEmployees.user_id, ids),
      eq(agentEmployees.is_deleted, false), ne(agentEmployees.runtime_kind, DEFTY_SYSTEM_RUNTIME_KIND),
      personVisibleSql(viewer, agentEmployees.user_id),
    ));
    const active = agents.filter(agent => agent.is_active);
    const activeUsers = new Set(active.map(agent => agent.user_id));
    const hints = await accessHints(viewer, active);
    const lines = agents.flatMap((agent) => {
      if (!agent.is_active) return activeUsers.has(agent.user_id) ? [] : [`${agent.name} is paused.`];
      const hint = hints.get(agent.id);
      if (hint === undefined) return [];
      return [agentAccessLine(agent.name, hint)];
    });
    return lines.length > 0 ? lines.join(' ') : null;
  } catch {
    console.error('[agent-access-hint] could not say which agents will not respond');
    return null;
  }
}

export type AgentNotInRoom = { user_id: string; message: string; can_add: boolean };

/**
 * For the sender alone, about each agent they mentioned that is not in the
 * room: it cannot see the message, and whether they may add it. An agent is
 * never added for them. Never throws: what they sent stands.
 */
export async function agentsNotInRoom(
  orgId: string, senderId: string, absent: { userIds: readonly string[]; canAdd: boolean } | undefined,
): Promise<AgentNotInRoom[]> {
  if (!absent || absent.userIds.length === 0) return [];
  try {
    const viewer = await peopleViewer(orgId, senderId);
    const agents = await db.select({
      user_id: users.id, name: sql<string>`coalesce(nullif(trim(${agentEmployees.name}), ''), ${users.name})`,
    }).from(agentEmployees).innerJoin(users, eq(users.id, agentEmployees.user_id))
      .where(and(eq(agentEmployees.org_id, orgId), inArray(users.id, [...absent.userIds]),
        eq(agentEmployees.is_active, true), eq(agentEmployees.is_deleted, false), employeeNotPostingOnlyCondition(),
        personVisibleSql(viewer, users.id))).orderBy(agentEmployees.name);
    return agents.map(({ user_id, name }) => ({
      user_id, message: `${name} isn’t in this ${absent.canAdd ? 'room' : 'conversation'}, so it can’t see your message.`, can_add: absent.canAdd,
    }));
  } catch {
    console.error('[agent-access-hint] could not say which agents are not in the room');
    return [];
  }
}

export type TaskDispatchNotice = { queued: false; reason: string; message: string };

/**
 * Why a task given to an agent started no work, for the person who gave it.
 * Null when it did, when the assignee is a person, or when the task has moved
 * on since.
 */
export async function taskDispatchNotice(
  result: AgentTaskDispatchResult | null | undefined,
  { orgId, assignedBy, assigneeUserId, replay }: { orgId: string; assignedBy: string; assigneeUserId: string | null; replay?: boolean },
): Promise<TaskDispatchNotice | null> {
  if (!assigneeUserId || !result || result.queued || result.reason === 'not_agent' || result.reason === 'stale_assignee') return null;
  const notice = (message: string): TaskDispatchNotice => ({ queued: false, reason: result.reason, message });
  if (result.reason === 'invoke_not_allowed') {
    const line = await agentAccessNotice(orgId, assignedBy, [assigneeUserId]);
    if (replay && !line) return null;
    return notice(line ?? `This agent won’t respond. ${askForAccess(null)}.`);
  }
  let name = 'This agent';
  try {
    const viewer = await peopleViewer(orgId, assignedBy);
    const [agent] = await db.select({ name: users.name }).from(users)
      .innerJoin(agentEmployees, and(eq(agentEmployees.user_id, users.id), eq(agentEmployees.org_id, orgId)))
      .where(and(eq(users.id, assigneeUserId), personVisibleSql(viewer, users.id))).limit(1);
    if (agent?.name) name = agent.name;
  } catch { /* The assignment stands. Keep the general wording if visibility could not be checked. */ }
  if (result.reason === 'paused') return notice(`${name} is paused.`);
  if (result.reason === 'project_not_allowed') return notice(`${name} won’t work on this task. It has no access to this project.`);
  if (result.reason === 'posting_only') return notice(`${name} won’t work on this task. It only posts messages.`);
  return notice(`${name} could not be told about this task. Try again.`);
}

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
import { employeeNotPostingOnlyCondition, isPostMessagesOnly } from './agent-posting-only.js';
import { eligibleAgentOwner, employeeOwnerSql } from './agent-owner-rule.js';
import { db } from './db.js';
import { DEFTY_SYSTEM_RUNTIME_KIND } from './defty-identity.js';
import { documentRoleFor } from './document-access.js';
import type { AgentTaskDispatchResult } from './dispatch-agent-task.js';
import { plainHandles } from './conversation-text.js';
import { loadOrgMentionCollisionContext } from './agent-mention-context.js';
import { normalizePlainAgentMentions } from './agent-mention-normalization.js';
import { isPersonalAgent, personalAgentsOnFor, PERSONAL_PROGRAM_LABEL, PERSONAL_PROGRAMS } from './personal-agent-rule.js';
import { peopleViewer, personVisibleSql, type PeopleViewer } from './people-visibility.js';
import { FAILED_TASK_HANDOVER_SUFFIX } from './task-visibility.js';

export const askForAccess = (ownerName: string | null | undefined): string => `Ask ${ownerName?.trim() || 'an admin'} for access`;

/** Said of an agent nobody but its owner can ever use: there is no access to ask for. */
export const answersOnly = (ownerName: string | null | undefined): string => `Answers only ${ownerName?.trim() || 'its owner'}`;

type Agent = Pick<AgentAccessEmployeeShape, 'created_by' | 'heartbeat_overrides' | 'project_ids'> & { id: string };

/**
 * For the sender alone, after a plain @claude or @codex that meant nobody:
 * they can connect their own. Null when it reached an agent, when a person has
 * that name, and for a guest or a workspace with personal agents off. Never throws.
 */
export async function connectOwnNotice(orgId: string, senderId: string, content: string): Promise<string | null> {
  const handles = plainHandles(content);
  const asked = PERSONAL_PROGRAMS.filter((program) => handles.includes(program));
  if (asked.length === 0) return null;
  try {
    const { activeEmployees, competingHumanNames, connectsOwn } = await loadOrgMentionCollisionContext(orgId, senderId, content);
    if (!connectsOwn) return null;
    const people = new Set(competingHumanNames.map((name) => name.toLowerCase()));
    const lines = asked.flatMap((program) => {
      const reached = normalizePlainAgentMentions(`@${program}`, activeEmployees, competingHumanNames).resolvedUserIds.length > 0;
      return reached || people.has(program) ? [] : [`@${program} reached nobody. Connect your own ${PERSONAL_PROGRAM_LABEL[program]} in Settings, Personal AI connections.`];
    });
    return lines.join(' ') || null;
  } catch {
    console.error('[agent-access-hint] could not say how to connect an own agent');
    return null;
  }
}

/** The private line under what someone just wrote: agents that will not answer them, and how to connect their own. */
export async function mentionNotice(orgId: string, senderId: string, agentUserIds: readonly string[], content: string): Promise<string | null> {
  const lines = await Promise.all([agentAccessNotice(orgId, senderId, agentUserIds), connectOwnNotice(orgId, senderId, content)]);
  return lines.filter(Boolean).join(' ') || null;
}

/** Whom to ask, by employee id, for each of `agents` the reader may not use. The caller passes only agents the reader may see. */
export async function accessHints(viewer: PeopleViewer, agents: readonly Agent[]): Promise<Map<string, string>> {
  const refused: Agent[] = [];
  for (const agent of agents) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await canActorInvokeEmployee(viewer.orgId, agent, viewer.userId))) refused.push(agent);
  }
  if (!refused.length) return new Map();
  const rows = await db.select({
    id: agentEmployees.id, ownerId: employeeOwnerSql(viewer.orgId),
    runtime_kind: agentEmployees.runtime_kind, heartbeat_overrides: agentEmployees.heartbeat_overrides,
    project_ids: agentEmployees.project_ids, connected_as: agentChannelConnections.metadata,
  }).from(agentEmployees)
    .leftJoin(agentChannelConnections, and(eq(agentChannelConnections.agent_employee_id, agentEmployees.id), eq(agentChannelConnections.org_id, viewer.orgId)))
    .where(and(eq(agentEmployees.org_id, viewer.orgId), eq(agentEmployees.is_deleted, false), inArray(agentEmployees.id, refused.map(agent => agent.id))));
  const ownerIds = [...new Set(rows.flatMap(row => row.ownerId ?? []))];
  const owners = ownerIds.length === 0 ? [] : await db.select({ id: users.id, name: users.name }).from(users)
    .innerJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eligibleAgentOwner(viewer.orgId)))
    .where(and(inArray(users.id, ownerIds), eq(users.kind, 'human'), personVisibleSql(viewer, users.id)));
  const names = new Map(owners.map((owner) => [owner.id, owner.name]));
  const off = rows.some((row) => isPersonalAgent(row.heartbeat_overrides)) && !(await personalAgentsOnFor(viewer.orgId, db));
  return new Map(rows.map(row => {
    if (off && isPersonalAgent(row.heartbeat_overrides) && row.ownerId === viewer.userId) return [row.id, PERSONAL_AGENTS_OFF];
    const onlyOwner = row.ownerId && isOnlyForItsOwner(row, isPersonalProgram(row.connected_as));
    return [row.id, (onlyOwner ? answersOnly : askForAccess)(names.get(row.ownerId ?? ''))];
  }));
}

/** Said to its owner while the workspace has personal agents off. */
const PERSONAL_AGENTS_OFF = 'Personal agents are off in this workspace';

export function agentAccessLine(name: string, hint: string): string {
  return hint.startsWith('Answers only ') ? `${name} a${hint.slice(1)}.` : `${name} won’t respond. ${hint}.`;
}

/** Said to whoever asked an agent about a document that is not shared with it. */
function cannotOpenLine(name: string): string {
  return `${name} can’t open this yet. An agent opens a document only when it is shared with the agent itself, even when everyone in the workspace can open it. Share it with ${name}, then ask again.`;
}

function visibleAgents(viewer: PeopleViewer, agentUserIds: string[]) {
  return db.select({
    id: agentEmployees.id, is_active: agentEmployees.is_active, user_id: agentEmployees.user_id, name: agentEmployees.name, created_by: agentEmployees.created_by,
    heartbeat_overrides: agentEmployees.heartbeat_overrides, project_ids: agentEmployees.project_ids, disabled_tools: agentEmployees.disabled_tools,
  }).from(agentEmployees).where(and(
    eq(agentEmployees.org_id, viewer.orgId), inArray(agentEmployees.user_id, agentUserIds),
    eq(agentEmployees.is_deleted, false), ne(agentEmployees.runtime_kind, DEFTY_SYSTEM_RUNTIME_KIND),
    personVisibleSql(viewer, agentEmployees.user_id),
  ));
}

/**
 * Why someone's personal agent takes no work from this person: "Robin answers
 * only Dana." A paused one says the same, since resuming it would not help.
 * Null when they may not see it, or it could not be read.
 */
export async function personalAgentLine(orgId: string, personId: string, agentUserId: string): Promise<string | null> {
  try {
    const viewer = await peopleViewer(orgId, personId);
    const agents = await visibleAgents(viewer, [agentUserId]);
    const hints = await accessHints(viewer, agents);
    const refused = agents.find((agent) => hints.has(agent.id));
    return refused ? agentAccessLine(refused.name, hints.get(refused.id)!) : null;
  } catch {
    console.error('[agent-access-hint] could not say why an agent takes no work');
    return null;
  }
}

/**
 * The line for someone who has just mentioned, messaged or assigned these
 * agents: "Robin won’t respond. Ask Dana for access.", or "Robin answers only
 * Dana.", for each they may not use. `cannotOpen`: the agents they asked in a comment on a file those agents cannot
 * open ("everyone in the workspace" is its people), who hear nothing until it is shared with them.
 * Null when there is nothing to say. Never throws: what they sent stands.
 */
export async function agentAccessNotice(
  orgId: string, senderId: string, agentUserIds: readonly string[], cannotOpen: readonly string[] = [],
): Promise<string | null> {
  const ids = [...new Set([...agentUserIds, ...cannotOpen])];
  if (ids.length === 0) return null;
  try {
    const viewer = await peopleViewer(orgId, senderId);
    const agents = await visibleAgents(viewer, ids);
    const active = agents.filter(agent => agent.is_active);
    const activeUsers = new Set(active.map(agent => agent.user_id));
    const hints = await accessHints(viewer, active);
    const lines = agents.flatMap((agent) => {
      if (!agent.is_active) return activeUsers.has(agent.user_id) ? [] : [`${agent.name} is paused.`];
      const hint = hints.get(agent.id);
      if (hint !== undefined) return [agentAccessLine(agent.name, hint)];
      return cannotOpen.includes(agent.user_id) ? [cannotOpenLine(agent.name)] : [];
    });
    return lines.length > 0 ? lines.join(' ') : null;
  } catch {
    console.error('[agent-access-hint] could not say which agents will not respond');
    return null;
  }
}

export type AgentThatCannotOpen = { user_id: string; name: string; message: string };

/**
 * Which of these agents, asked by `readerId` in a comment on this document, still cannot open it: only agents the
 * reader may see and use, that are active and answer. By the agent's user.
 */
export async function agentsThatCannotOpen(
  orgId: string, readerId: string, documentId: string, agentUserIds: readonly string[],
): Promise<Map<string, AgentThatCannotOpen>> {
  if (agentUserIds.length === 0) return new Map();
  try {
    const viewer = await peopleViewer(orgId, readerId);
    const agents = (await visibleAgents(viewer, [...new Set(agentUserIds)])).filter((agent) => agent.is_active && !isPostMessagesOnly(agent.disabled_tools));
    const refused = await accessHints(viewer, agents);
    const roles = await Promise.all(agents.map((agent) => refused.has(agent.id) ? 'refused' : documentRoleFor(agent.user_id, orgId, documentId)));
    return new Map(agents.flatMap((agent, index) => roles[index] ? []
      : [[agent.user_id, { user_id: agent.user_id, name: agent.name, message: cannotOpenLine(agent.name) }] as const]));
  } catch {
    console.error('[agent-access-hint] could not say which agents cannot open a document');
    return new Map();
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
  return notice(`${name}${FAILED_TASK_HANDOVER_SUFFIX}`);
}

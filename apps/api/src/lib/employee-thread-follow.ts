import { and, asc, eq, inArray, ne, or } from 'drizzle-orm';
import { agentEmployees, messages, spaceMembers, spaces, userGroups, users } from '@deft/db/schema';
import { leadingNativeMentions } from '@deft/shared';
import { db } from './db.js';
import { DEFTY_EMAIL, DEFTY_SYSTEM_RUNTIME_KIND } from './defty-identity.js';
import { isPostMessagesOnly } from './agent-posting-only.js';
import { canActorInvokeEmployee, type AgentAccessEmployeeShape } from './agent-access-policy.js';
import { isAgentThreadFollowEnabled } from './agent-rollout-flags.js';
import { BROADCAST_HANDLES, parseMentions } from './mentions.js';
import { hasExplicitNonDeftyHandleMention } from './defty-thread-follow.js';
import { isAgentSilentNotice } from './message-notice.js';
import { isDeftNotice, openingName, peopleNamed } from './thread-turns.js';

const THREAD_FOLLOW_SPACE_TYPES = new Set(['public', 'private', 'group_dm']);
const LEGACY_DEFTY_MENTION_RE =
  /(^|[^\p{L}\p{M}\p{N}_-])@(agent|defty|deft)(?![\p{L}\p{M}\p{N}_-])|<@agent\|Defty?>/iu;
const STRUCTURED_MENTION_RE = /<@[^<>]+>/u;
const GROUP_HANDLE_RE = /(^|[\s(>])@([a-z0-9][a-z0-9-]*[a-z0-9]|[a-z0-9])\b/gi;

export type EmployeeThreadFollowReason =
  | 'single_employee_thread'
  | 'asked_last'
  | 'not_a_thread'
  | 'unsupported_space_type'
  | 'silent_notice'
  | 'bot_origin_suppressed'
  | 'explicit_mention'
  | 'directed_to_participant'
  | 'directed_away'
  | 'no_employee_in_thread'
  | 'mixed_agents'
  | 'employee_unavailable'
  | 'thread_follow_disabled';

export type EmployeeThreadFollowDecision = {
  followEmployeeId: string | null;
  reason: EmployeeThreadFollowReason;
};

export type ThreadEmployeeRecord = {
  id: string;
  userId: string;
  isActive: boolean;
  isDeleted: boolean;
  isPostingOnly: boolean;
  hasSpaceAccess: boolean;
};

export type ThreadPriorMessage = {
  id?: string;
  userId: string;
  createdAt?: Date;
  content?: string | null;
  /** True when the speaker is Defty (system agent). */
  isDefty?: boolean;
  /** True when the speaker is any agent user (Defty, active BYOA, or unavailable agent). */
  isAgentUser?: boolean;
  /** Matching non-Defty employee row when the speaker is a BYOA employee. */
  employee?: ThreadEmployeeRecord | null;
  /** A line Deft wrote about a request (thread-turns.ts): with it, nobody took part. */
  isNotice?: boolean;
  /** The agents a person asked here by mention, of those that person may use. */
  asked?: ThreadEmployeeRecord[];
};

type FollowUp = {
  actorUserId: string;
  content: string;
  /** Chronological (oldest -> newest) prior messages in the thread (root + prior replies). */
  priorMessages: ThreadPriorMessage[];
  /** First names of the people in the conversation (never of an agent). */
  participantFirstNames?: string[];
};

export type DecideEmployeeThreadFollowInput = FollowUp & {
  spaceType: string;
  parentId: string | null | undefined;
  actorIsAgent: boolean;
  mentionedUserIds?: string[];
  hasExplicitGroupMention?: boolean;
  notice?: string | null;
};

export type ResolveEmployeeThreadFollowParams = {
  orgId: string;
  spaceId: string;
  parentId: string | null | undefined;
  actorUserId: string;
  actorIsAgent?: boolean;
  content: string;
  mentionedUserIds?: string[];
  notice?: string | null;
  /** Optional message ID to exclude when called after message insertion (e.g. MCP post path). */
  excludeMessageId?: string | null;
  /** Optional preloaded space type to avoid redundant lookup when called from dispatch-agent-message. */
  spaceType?: string;
  /** Optional preloaded space member user IDs (for non-public spaces). */
  accessibleUserIds?: Set<string> | null;
};

/**
 * True when a chat message explicitly addresses any user, agent, broadcast
 * (`@here` / `@all` / `@channel`), or `@group` handle.
 */
export function hasExplicitChatMention(params: {
  content: string;
  mentionedUserIds?: string[];
  hasExplicitGroupMention?: boolean;
}): boolean {
  if ((params.mentionedUserIds?.length ?? 0) > 0) return true;
  if (params.hasExplicitGroupMention) return true;
  const parsed = parseMentions(params.content);
  if (parsed.userIds.length > 0 || parsed.here || parsed.all) return true;
  if (STRUCTURED_MENTION_RE.test(params.content)) return true;
  if (LEGACY_DEFTY_MENTION_RE.test(params.content)) return true;
  if (hasExplicitNonDeftyHandleMention(params.content)) return true;
  return false;
}

function extractCandidateGroupHandles(content: string): string[] {
  return Array.from(
    new Set(
      Array.from(content.matchAll(GROUP_HANDLE_RE))
        .map((match) => match[2]?.toLowerCase())
        .filter((handle): handle is string => typeof handle === 'string' && handle.length > 0 && !BROADCAST_HANDLES.includes(handle)),
    ),
  );
}

/**
 * Pure decision function for implicit single-employee BYOA thread follow-up.
 *
 * Invariants:
 * - Applies only to human replies in non-DM threads (`public`, `private`, `group_dm`)
 *   that are not silent notices and carry zero explicit mentions.
 * - Strict bot-origin loop suppression: agent-authored messages never trigger follow-up.
 * - Then `decideFollowUp`.
 */
export function decideEmployeeThreadFollow(
  input: DecideEmployeeThreadFollowInput,
): EmployeeThreadFollowDecision {
  if (!isAgentThreadFollowEnabled()) {
    return { followEmployeeId: null, reason: 'thread_follow_disabled' };
  }
  if (!input.parentId) {
    return { followEmployeeId: null, reason: 'not_a_thread' };
  }
  if (!THREAD_FOLLOW_SPACE_TYPES.has(input.spaceType)) {
    return { followEmployeeId: null, reason: 'unsupported_space_type' };
  }
  if (isAgentSilentNotice(input.notice)) {
    return { followEmployeeId: null, reason: 'silent_notice' };
  }
  if (input.actorIsAgent) {
    return { followEmployeeId: null, reason: 'bot_origin_suppressed' };
  }
  if (
    hasExplicitChatMention({
      content: input.content,
      mentionedUserIds: input.mentionedUserIds,
      hasExplicitGroupMention: input.hasExplicitGroupMention,
    })
  ) {
    return { followEmployeeId: null, reason: 'explicit_mention' };
  }
  return decideFollowUp(input);
}

/**
 * Whose turn a person's reply without a mention is, in a thread or under a comment.
 *
 * - The agent asked last, answered or not; else the only agent that wrote there.
 * - Two agents that both wrote (Defty and Studio, or Studio and QA), or two asked
 *   in one message: nobody.
 * - Deft's own lines about a request are no turn (thread-turns.ts).
 * - Nobody once the conversation turned to someone else, by mention or by name.
 * - The agent must be active, may answer, and still see the conversation.
 */
function decideFollowUp(input: FollowUp): EmployeeThreadFollowDecision {
  const people = new Set((input.participantFirstNames ?? []).map((name) => name.toLowerCase()));
  const namesAPerson = (content: string) => people.has(openingName(content) ?? '');
  if (namesAPerson(input.content)) return { followEmployeeId: null, reason: 'directed_to_participant' };

  const newestFirst = input.priorMessages.filter((message) => !message.isNotice).reverse();
  const speakers = new Set(newestFirst.filter((turn) => turn.isDefty || turn.isAgentUser || turn.employee).map((turn) => turn.userId));
  const asked = newestFirst.find((turn) => turn.asked?.length)?.asked ?? [];
  if (speakers.size === 0 && asked.length === 0) return { followEmployeeId: null, reason: 'no_employee_in_thread' };
  if (speakers.size > 1 || asked.length > 1) return { followEmployeeId: null, reason: 'mixed_agents' };

  const lastSpoken = newestFirst.find((turn) => speakers.has(turn.userId));
  if (asked.length === 0 && lastSpoken?.isDefty) return { followEmployeeId: null, reason: 'no_employee_in_thread' };
  const agent = asked[0] ?? lastSpoken?.employee;
  if (!agent) return { followEmployeeId: null, reason: 'employee_unavailable' };
  if (agent.userId === input.actorUserId) return { followEmployeeId: null, reason: 'bot_origin_suppressed' };
  if (!agent.isActive || agent.isDeleted || agent.isPostingOnly || !agent.hasSpaceAccess) {
    return { followEmployeeId: null, reason: 'employee_unavailable' };
  }

  // If a person turned to someone else after the agent was asked or answered,
  // do not pull the agent back in uninvited.
  const involved = newestFirst.findIndex((turn) => turn.userId === agent.userId || turn.asked?.some((one) => one.userId === agent.userId));
  for (const later of newestFirst.slice(0, involved)) {
    if (!later.content || speakers.has(later.userId)) continue;
    const mentions = parseMentions(later.content);
    if (
      mentions.here
      || mentions.all
      || mentions.userIds.some((id) => id !== agent.userId)
      || LEGACY_DEFTY_MENTION_RE.test(later.content)
      || namesAPerson(later.content)
    ) {
      return { followEmployeeId: null, reason: 'directed_away' };
    }
  }

  return { followEmployeeId: agent.id, reason: speakers.has(agent.userId) ? 'single_employee_thread' : 'asked_last' };
}

/**
 * Loads thread state from Postgres and runs `decideEmployeeThreadFollow`.
 */
export async function resolveEmployeeThreadFollowTarget(
  params: ResolveEmployeeThreadFollowParams,
): Promise<EmployeeThreadFollowDecision> {
  if (!isAgentThreadFollowEnabled()) {
    return { followEmployeeId: null, reason: 'thread_follow_disabled' };
  }
  if (!params.parentId) {
    return { followEmployeeId: null, reason: 'not_a_thread' };
  }
  if (params.spaceType && !THREAD_FOLLOW_SPACE_TYPES.has(params.spaceType)) {
    return { followEmployeeId: null, reason: 'unsupported_space_type' };
  }
  if (isAgentSilentNotice(params.notice)) {
    return { followEmployeeId: null, reason: 'silent_notice' };
  }
  if (params.actorIsAgent === true) {
    return { followEmployeeId: null, reason: 'bot_origin_suppressed' };
  }
  if (
    hasExplicitChatMention({
      content: params.content,
      mentionedUserIds: params.mentionedUserIds,
    })
  ) {
    return { followEmployeeId: null, reason: 'explicit_mention' };
  }

  let spaceType = params.spaceType;
  if (!spaceType) {
    const [space] = await db
      .select({ type: spaces.type })
      .from(spaces)
      .where(and(eq(spaces.id, params.spaceId), eq(spaces.org_id, params.orgId)))
      .limit(1);
    spaceType = space?.type;
  }
  if (!spaceType || !THREAD_FOLLOW_SPACE_TYPES.has(spaceType)) {
    return { followEmployeeId: null, reason: 'unsupported_space_type' };
  }

  if (params.actorIsAgent === undefined && !(await isPerson(params.actorUserId))) {
    return { followEmployeeId: null, reason: 'bot_origin_suppressed' };
  }

  // Catch @group mentions even when callers did not pre-expand mentionedUserIds.
  const candidateGroupHandles = extractCandidateGroupHandles(params.content);
  if (candidateGroupHandles.length > 0) {
    const matchedGroups = await db
      .select({ id: userGroups.id })
      .from(userGroups)
      .where(and(
        eq(userGroups.org_id, params.orgId),
        inArray(userGroups.handle, candidateGroupHandles),
      ))
      .limit(1);
    if (matchedGroups.length > 0) {
      return { followEmployeeId: null, reason: 'explicit_mention' };
    }
  }

  const threadRows = await db
    .select({
      id: messages.id,
      userId: messages.user_id,
      content: messages.content,
      createdAt: messages.created_at,
      userName: users.name,
      userEmail: users.email,
      userKind: users.kind,
      userIsAgent: users.is_agent,
      metadata: messages.metadata,
    })
    .from(messages)
    .innerJoin(users, eq(messages.user_id, users.id))
    .where(and(
      eq(messages.org_id, params.orgId),
      eq(messages.space_id, params.spaceId),
      eq(messages.is_deleted, false),
      or(eq(messages.id, params.parentId), eq(messages.parent_id, params.parentId)),
      ...(params.excludeMessageId ? [ne(messages.id, params.excludeMessageId)] : []),
    ))
    .orderBy(asc(messages.created_at), asc(messages.id));

  if (threadRows.length === 0) {
    return { followEmployeeId: null, reason: 'no_employee_in_thread' };
  }

  const mentionsOf = new Map(threadRows.map((row) => [row.id, parseMentions(row.content).userIds]));
  const { deftyUserIds: deftyEmployeeUserIds, employees } = await loadThreadAgents(params.orgId,
    [...threadRows.map((row) => row.userId), ...Array.from(mentionsOf.values()).flat()]);

  let accessibleUserIds = params.accessibleUserIds ?? null;
  if (spaceType !== 'public' && !accessibleUserIds) {
    const members = await db
      .select({ user_id: spaceMembers.user_id })
      .from(spaceMembers)
      .where(eq(spaceMembers.space_id, params.spaceId));
    accessibleUserIds = new Set(members.map((member) => member.user_id));
  }

  const employeeByUserId = new Map(Array.from(employees.values(), (employee) => [employee.record.userId, {
    ...employee.record,
    hasSpaceAccess: spaceType === 'public' || Boolean(accessibleUserIds?.has(employee.record.userId)),
  }]));

  const participantFirstNamesSet = new Set<string>();
  const priorMessages: ThreadPriorMessage[] = threadRows.map((row) => {
    const isDefty = row.userEmail === DEFTY_EMAIL || deftyEmployeeUserIds.has(row.userId);
    const employee = isDefty ? null : (employeeByUserId.get(row.userId) ?? null);
    const isAgentUser =
      isDefty
      || row.userIsAgent === true
      || row.userKind === 'agent'
      || Boolean(employee);

    if (!isAgentUser && row.userId !== params.actorUserId) {
      const firstName = row.userName?.trim().split(/\s+/)[0];
      if (firstName) participantFirstNamesSet.add(firstName);
    }

    return {
      id: row.id,
      userId: row.userId,
      createdAt: row.createdAt,
      content: row.content,
      isDefty,
      isAgentUser,
      employee,
      isNotice: isDeftNotice(row.metadata),
    };
  });
  await markLastAsk(params.orgId, priorMessages, (message) => mentionsOf.get(message.id!) ?? [], employees, employeeByUserId);
  for (const name of await peopleNamed(params.orgId, [params.content, ...threadRows.map((row) => row.content)], db)) {
    participantFirstNamesSet.add(name);
  }

  return decideEmployeeThreadFollow({
    spaceType,
    parentId: params.parentId,
    actorUserId: params.actorUserId,
    actorIsAgent: false,
    content: params.content,
    mentionedUserIds: params.mentionedUserIds,
    notice: params.notice,
    priorMessages,
    participantFirstNames: Array.from(participantFirstNamesSet),
  });
}

/**
 * Whom a comment without a mention continues with, by user id: the same rule as
 * in a thread, for the comments before it, oldest first. Defty does not answer
 * in comments, so what is there under its name is no turn.
 */
export async function commentFollowUserId(params: {
  orgId: string;
  actorUserId: string;
  text: string;
  earlier: ReadonlyArray<{ userId: string; text: string }>;
}): Promise<string | null> {
  const { orgId, actorUserId, text, earlier } = params;
  const mentionsOf = earlier.map((comment) => mentionedUserIds(comment.text));
  if (!isAgentThreadFollowEnabled() || hasExplicitChatMention({ content: text, mentionedUserIds: mentionedUserIds(text) })) return null;
  if (!(await isPerson(actorUserId))) return null;
  const { deftyUserIds, employees } = await loadThreadAgents(orgId, [...earlier.map((comment) => comment.userId), ...mentionsOf.flat()]);
  if (employees.size === 0) return null;
  const records = new Map(Array.from(employees, ([userId, agent]) => [userId, agent.record]));
  const turns = earlier.map((comment, index): ThreadPriorMessage => ({
    id: String(index),
    userId: comment.userId,
    content: comment.text,
    employee: records.get(comment.userId) ?? null,
    isAgentUser: records.has(comment.userId),
    isNotice: deftyUserIds.has(comment.userId),
  }));
  await markLastAsk(orgId, turns, (turn) => mentionsOf[Number(turn.id)]!, employees, records);
  const { followEmployeeId } = decideFollowUp({
    actorUserId, content: text, priorMessages: turns,
    participantFirstNames: await peopleNamed(orgId, [text, ...earlier.map((comment) => comment.text)], db),
  });
  return Array.from(records.values()).find((record) => record.id === followEmployeeId)?.userId ?? null;
}

/** The people and agents mentioned in a comment, which keeps mentions as the editor writes them. */
function mentionedUserIds(text: string): string[] {
  const ids = new Set(parseMentions(text).userIds);
  for (const ref of leadingNativeMentions(text)) if (ref.resource_type === 'person') ids.add(ref.resource_id);
  return [...ids];
}

async function isPerson(userId: string): Promise<boolean> {
  const [user] = await db
    .select({ kind: users.kind, is_agent: users.is_agent })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return user?.kind === 'human' && user.is_agent !== true;
}

type ThreadAgent = { record: ThreadEmployeeRecord; access: Pick<AgentAccessEmployeeShape, 'created_by' | 'heartbeat_overrides' | 'project_ids'> };

/** The agents among `userIds`: Defty's users apart, the rest by user id. Whether each sees the conversation is the caller's to say. */
async function loadThreadAgents(orgId: string, userIds: readonly string[]): Promise<{ deftyUserIds: Set<string>; employees: Map<string, ThreadAgent> }> {
  const deftyUserIds = new Set<string>();
  const employees = new Map<string, ThreadAgent>();
  const rows = userIds.length === 0 ? [] : await db
    .select({
      id: agentEmployees.id,
      user_id: agentEmployees.user_id,
      is_active: agentEmployees.is_active,
      is_deleted: agentEmployees.is_deleted,
      runtime_kind: agentEmployees.runtime_kind,
      disabled_tools: agentEmployees.disabled_tools,
      created_by: agentEmployees.created_by,
      heartbeat_overrides: agentEmployees.heartbeat_overrides,
      project_ids: agentEmployees.project_ids,
    })
    .from(agentEmployees)
    .where(and(eq(agentEmployees.org_id, orgId), inArray(agentEmployees.user_id, [...new Set(userIds)])));
  for (const row of rows) {
    if (!row.user_id) continue;
    if (row.runtime_kind === DEFTY_SYSTEM_RUNTIME_KIND) {
      deftyUserIds.add(row.user_id);
      continue;
    }
    const record: ThreadEmployeeRecord = {
      id: row.id,
      userId: row.user_id,
      isActive: row.is_active === true,
      isDeleted: row.is_deleted === true,
      isPostingOnly: isPostMessagesOnly(row.disabled_tools),
      hasSpaceAccess: true,
    };
    if (!employees.has(row.user_id) || (record.isActive && !record.isDeleted)) employees.set(row.user_id, { record, access: row });
  }
  return { deftyUserIds, employees };
}

/**
 * Marks the newest message in which a person asked an agent. Only an agent its
 * writer may use was asked: another one never heard of it.
 */
async function markLastAsk(
  orgId: string,
  messages: ThreadPriorMessage[],
  mentionsOf: (message: ThreadPriorMessage) => readonly string[],
  agents: ReadonlyMap<string, ThreadAgent>,
  records: ReadonlyMap<string, ThreadEmployeeRecord>,
): Promise<void> {
  for (const message of [...messages].reverse()) {
    if (message.isDefty || message.isAgentUser) continue;
    const asked: ThreadEmployeeRecord[] = [];
    for (const userId of new Set(mentionsOf(message))) {
      const agent = agents.get(userId);
      // eslint-disable-next-line no-await-in-loop
      if (agent && await canActorInvokeEmployee(orgId, agent.access, message.userId)) asked.push(records.get(userId)!);
    }
    if (asked.length === 0) continue;
    message.asked = asked;
    return;
  }
}

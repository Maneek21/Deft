import { and, desc, eq, inArray, ne, not, or } from 'drizzle-orm';
import { agentEmployees, messages, spaceMembers, spaces, users } from '@deft/db/schema';
import { db } from './db.js';
import { DEFTY_EMAIL, DEFTY_NAME, DEFTY_SYSTEM_RUNTIME_KIND } from './defty-identity.js';
import { isPostMessagesOnly } from './agent-posting-only.js';
import { canActorInvokeEmployee, type AgentAccessEmployeeShape } from './agent-access-policy.js';
import { isAgentThreadFollowEnabled } from './agent-rollout-flags.js';
import { conversationText, plainHandles } from './conversation-text.js';
import { peopleViewer } from './people-visibility.js';
import { personVisibleSql } from './people-visibility-sql.js';
import { isAgentSilentNotice } from './message-notice.js';
import { GROUP_FOLLOW_MS, isDeftNoticeSql, isSimpleThanks, isNotHiddenMessageSql, openingName, participantNames, threadMentions, threadRecipients, THREAD_TURN_LIMIT } from './thread-turns.js';

const THREAD_FOLLOW_SPACE_TYPES = new Set(['public', 'private', 'group_dm']);
const STRUCTURED_MENTION_RE = /<@[^<>]+>/u;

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
  | 'expired'
  | 'acknowledgement'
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
  name?: string;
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
  directed?: boolean;
  /** The agents a person asked here by mention, of those that person may use. */
  asked?: ThreadEmployeeRecord[];
};

type FollowUp = {
  actorUserId: string;
  content: string;
  /** Chronological (oldest -> newest) prior messages in the thread (root + prior replies). */
  priorMessages: ThreadPriorMessage[];
  now?: Date;
  participantAgents?: ThreadEmployeeRecord[];
  deftyParticipated?: boolean;
  /** Visible participants other than the writer. */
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
  const parsed = threadMentions(params.content);
  if (parsed.userIds.length > 0 || parsed.here || parsed.all) return true;
  return STRUCTURED_MENTION_RE.test(conversationText(params.content)) || plainHandles(params.content).length > 0;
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
 * - Whoever was asked or answered last, even before an answer arrives.
 * - Two agents asked in the same message: nobody until one answers.
 * - Deft's own lines about a request are no turn (thread-turns.ts).
 * - Naming or mentioning a participant changes who is next.
 * - The agent must be active, may answer, and still see the conversation.
 */
function decideFollowUp(input: FollowUp): EmployeeThreadFollowDecision {
  if (isSimpleThanks(input.content)) return { followEmployeeId: null, reason: 'acknowledgement' };
  const newestFirst = input.priorMessages.filter((message) => !message.isNotice).reverse();
  const speakers = new Set(newestFirst.filter((turn) => turn.isDefty || turn.isAgentUser || turn.employee).map((turn) => turn.userId));
  // Recognize every participating agent by its current name, including a
  // different one from the last speaker. A plain name can also start the
  // next turn while that agent is still preparing its answer.
  const agents = input.participantAgents ?? newestFirst.flatMap(turn => turn.employee ? [turn.employee] : turn.asked ?? []);
  const defty = input.deftyParticipated || newestFirst.some(turn => turn.isDefty);
  const target = (name: string | null) => {
    if (!name) return undefined;
    if (defty && name === DEFTY_NAME.toLowerCase()) return { isDefty: true };
    const matches = agents.filter(agent => !agent.isDeleted && agent.name?.trim().split(/\s+/)[0]?.toLowerCase() === name);
    return matches.length ? { asked: [...new Map(matches.map(agent => [agent.id, agent])).values()] } : undefined;
  };
  const name = openingName(input.content);
  const direct = target(name);
  let latest: ThreadPriorMessage | undefined;
  let involved = 0;
  for (const turn of newestFirst) {
    if (turn.asked?.length || speakers.has(turn.userId)) {
      latest = turn;
      break;
    }
    const named = target(openingName(turn.content ?? ''));
    if (named && !turn.directed && !hasExplicitChatMention({ content: turn.content ?? '' })) {
      latest = { ...turn, ...named };
      break;
    }
    involved++;
  }
  if (direct) latest = { userId: input.actorUserId, ...direct };
  if (!latest || latest.isDefty) return { followEmployeeId: null, reason: 'no_employee_in_thread' };
  if ((latest.asked?.length ?? 0) > 1) return { followEmployeeId: null, reason: 'mixed_agents' };
  const agent = latest.asked?.[0] ?? latest.employee;
  if (!agent) return { followEmployeeId: null, reason: 'employee_unavailable' };
  const agentName = agent.name?.trim().split(/\s+/)[0]?.toLowerCase();
  const names = new Set(input.participantFirstNames?.map(person => person.toLowerCase()));
  if (name && name !== agentName && names.has(name)) {
    return { followEmployeeId: null, reason: 'directed_to_participant' };
  }
  if (agent.userId === input.actorUserId) return { followEmployeeId: null, reason: 'bot_origin_suppressed' };
  if (!agent.isActive || agent.isDeleted || agent.isPostingOnly || !agent.hasSpaceAccess) {
    return { followEmployeeId: null, reason: 'employee_unavailable' };
  }

  // Work backwards to the last change of addressee. A second person
  // answering a human is not a continuation of that human’s question.
  if (!name || name !== agentName) {
    // The original asker may still add detail while an answer is pending.
    const awaitingReply = latest.asked?.length && latest.userId === input.actorUserId;
    for (const turn of newestFirst.slice(0, involved)) {
      const content = turn.content ?? '';
      const addressed = openingName(content);
      if (turn.directed || hasExplicitChatMention({ content }) || (turn.userId !== input.actorUserId && !awaitingReply)) {
        return { followEmployeeId: null, reason: 'directed_away' };
      }
      if (addressed && names.has(addressed)) return { followEmployeeId: null, reason: 'directed_away' };
    }
    const group = newestFirst.some(turn => turn.userId !== input.actorUserId && !speakers.has(turn.userId));
    if (group && latest.createdAt && (input.now?.getTime() ?? Date.now()) - latest.createdAt.getTime() > GROUP_FOLLOW_MS) {
      return { followEmployeeId: null, reason: 'expired' };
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

  const threadRows = await db
    .select({
      id: messages.id,
      userId: messages.user_id,
      content: messages.content,
      metadata: messages.metadata,
      createdAt: messages.created_at,
      userEmail: users.email,
      userKind: users.kind,
      userIsAgent: users.is_agent,
    })
    .from(messages)
    .innerJoin(users, eq(messages.user_id, users.id))
    .where(and(
      eq(messages.org_id, params.orgId),
      eq(messages.space_id, params.spaceId),
      eq(messages.is_deleted, false),
      isNotHiddenMessageSql(messages.metadata),
      not(isDeftNoticeSql(messages.metadata)),
      or(eq(messages.id, params.parentId), eq(messages.parent_id, params.parentId)),
      ...(params.excludeMessageId ? [ne(messages.id, params.excludeMessageId)] : []),
    ))
    .orderBy(desc(messages.created_at), desc(messages.id))
    .limit(THREAD_TURN_LIMIT);

  if (threadRows.length === 0) {
    return { followEmployeeId: null, reason: 'no_employee_in_thread' };
  }

  const mentionsOf = threadRecipients(threadRows);
  if (!threadRows.some(row => row.userIsAgent || row.userKind === 'agent' || mentionsOf.get(row.id)?.userIds.length)) {
    return { followEmployeeId: null, reason: 'no_employee_in_thread' };
  }
  const participants = [...threadRows.map((row) => row.userId), ...Array.from(mentionsOf.values()).flatMap(value => value.userIds)];
  const { deftyUserIds: deftyEmployeeUserIds, employees } = await loadThreadAgents(params.orgId, params.actorUserId, participants);

  if (!employees.size) return { followEmployeeId: null, reason: 'no_employee_in_thread' };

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

  const priorMessages: ThreadPriorMessage[] = threadRows.reverse().map((row) => {
    const isDefty = row.userEmail === DEFTY_EMAIL || deftyEmployeeUserIds.has(row.userId);
    const employee = isDefty ? null : (employeeByUserId.get(row.userId) ?? null);
    const isAgentUser =
      isDefty
      || row.userIsAgent === true
      || row.userKind === 'agent'
      || Boolean(employee);

    return {
      id: row.id,
      userId: row.userId,
      createdAt: row.createdAt,
      content: row.content,
      directed: Boolean(mentionsOf.get(row.id)?.userIds.length),
      isDefty,
      isAgentUser,
      employee,
    };
  });
  await markLastAsk(params.orgId, priorMessages, (message) => mentionsOf.get(message.id!)?.userIds ?? [], employees, employeeByUserId);
  return decideEmployeeThreadFollow({
    spaceType,
    parentId: params.parentId,
    actorUserId: params.actorUserId,
    actorIsAgent: false,
    content: params.content,
    mentionedUserIds: params.mentionedUserIds,
    notice: params.notice,
    priorMessages,
    participantAgents: [...employeeByUserId.values()],
    deftyParticipated: deftyEmployeeUserIds.size > 0,
    participantFirstNames: await participantNames(params.orgId, params.actorUserId,
      [params.content, ...threadRows.map(row => row.content)], participants, db),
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
  earlier: ReadonlyArray<{ userId: string; text: string; createdAt?: Date; askedUserIds?: string[] }>;
}): Promise<string | null> {
  const { orgId, actorUserId, text, earlier } = params;
  if (!isAgentThreadFollowEnabled() || hasExplicitChatMention({ content: text })) return null;
  const mentionsOf = earlier.map((comment) => [...threadMentions(comment.text).userIds, ...(comment.askedUserIds ?? [])]);
  if (!(await isPerson(actorUserId))) return null;
  const { deftyUserIds, employees } = await loadThreadAgents(orgId, actorUserId, [...earlier.map((comment) => comment.userId), ...mentionsOf.flat()]);
  if (employees.size === 0) return null;
  const records = new Map(Array.from(employees, ([userId, agent]) => [userId, agent.record]));
  const turns = earlier.map((comment, index): ThreadPriorMessage => ({
    id: String(index),
    userId: comment.userId,
    content: comment.text,
    createdAt: comment.createdAt,
    employee: records.get(comment.userId) ?? null,
    isAgentUser: records.has(comment.userId),
    isNotice: deftyUserIds.has(comment.userId),
  }));
  await markLastAsk(orgId, turns, (turn) => mentionsOf[Number(turn.id)]!, employees, records);
  const participants = [...earlier.map(comment => comment.userId), ...mentionsOf.flat()];
  const { followEmployeeId } = decideFollowUp({
    actorUserId, content: text, priorMessages: turns, participantAgents: [...records.values()],
    participantFirstNames: await participantNames(orgId, actorUserId, [text, ...earlier.map(comment => comment.text)], participants, db),
  });
  return Array.from(records.values()).find((record) => record.id === followEmployeeId)?.userId ?? null;
}

async function isPerson(userId: string): Promise<boolean> {
  const [user] = await db
    .select({ kind: users.kind, is_agent: users.is_agent })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return user?.kind === 'human' && user.is_agent !== true;
}

type ThreadAgent = { record: ThreadEmployeeRecord; access: Pick<AgentAccessEmployeeShape, 'created_by' | 'heartbeat_overrides' | 'project_ids'> & { id: string } };

/** The agents among `userIds`: Defty's users apart, the rest by user id. Whether each sees the conversation is the caller's to say. */
async function loadThreadAgents(orgId: string, actorUserId: string, userIds: readonly string[]): Promise<{ deftyUserIds: Set<string>; employees: Map<string, ThreadAgent> }> {
  const deftyUserIds = new Set<string>();
  const employees = new Map<string, ThreadAgent>();
  if (!userIds.length) return { deftyUserIds, employees };
  const viewer = await peopleViewer(orgId, actorUserId);
  const rows = await db
    .select({
      id: agentEmployees.id,
      name: agentEmployees.name,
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
    .where(and(eq(agentEmployees.org_id, orgId), inArray(agentEmployees.user_id, [...new Set(userIds)]),
      personVisibleSql(viewer, agentEmployees.user_id)));
  for (const row of rows) {
    if (!row.user_id) continue;
    if (row.runtime_kind === DEFTY_SYSTEM_RUNTIME_KIND) {
      deftyUserIds.add(row.user_id);
      continue;
    }
    const record: ThreadEmployeeRecord = {
      id: row.id,
      userId: row.user_id,
      name: row.name,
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

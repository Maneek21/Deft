import { and, asc, eq, inArray, ne, or } from 'drizzle-orm';
import { agentEmployees, messages, spaceMembers, spaces, userGroups, users } from '@deft/db/schema';
import { db } from './db.js';
import { DEFTY_EMAIL, DEFTY_SYSTEM_RUNTIME_KIND } from './defty-identity.js';
import { isPostMessagesOnly } from './agent-posting-only.js';
import { isAgentThreadFollowEnabled } from './agent-rollout-flags.js';
import { BROADCAST_HANDLES, parseMentions } from './mentions.js';
import { hasExplicitNonDeftyHandleMention } from './defty-thread-follow.js';
import { isAgentSilentNotice } from './message-notice.js';
import { toPlainText } from './plain-text.js';

const THREAD_FOLLOW_SPACE_TYPES = new Set(['public', 'private', 'group_dm']);
const LEGACY_DEFTY_MENTION_RE =
  /(^|[^\p{L}\p{M}\p{N}_-])@(agent|defty|deft)(?![\p{L}\p{M}\p{N}_-])|<@agent\|Defty?>/iu;
const STRUCTURED_MENTION_RE = /<@[^<>]+>/u;
const GROUP_HANDLE_RE = /(^|[\s(>])@([a-z0-9][a-z0-9-]*[a-z0-9]|[a-z0-9])\b/gi;

export type EmployeeThreadFollowReason =
  | 'single_employee_thread'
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
};

export type DecideEmployeeThreadFollowInput = {
  spaceType: string;
  parentId: string | null | undefined;
  actorUserId: string;
  actorIsAgent: boolean;
  content: string;
  mentionedUserIds?: string[];
  hasExplicitGroupMention?: boolean;
  notice?: string | null;
  /** Chronological (oldest -> newest) prior messages in the thread (root + prior replies). */
  priorMessages: ThreadPriorMessage[];
  /** First names of other human participants in the thread (excluding the actor and any agents). */
  participantFirstNames?: string[];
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
 * - Mixed-agent threads (e.g. Defty + Studio, or Studio + QA) NEVER implicitly fan out.
 * - Wakes a BYOA employee only when it is the sole agent speaker in the thread, is
 *   active, non-deleted, non-posting-only, currently has space access, and no later
 *   message explicitly directed the thread elsewhere.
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
  if (input.participantFirstNames && input.participantFirstNames.length > 0) {
    const addressedName = toPlainText(input.content).match(/^([^\s,:]+)\s*[:,]/u)?.[1]?.toLowerCase();
    if (
      addressedName
      && input.participantFirstNames.some((name) => name.toLowerCase() === addressedName)
    ) {
      return { followEmployeeId: null, reason: 'directed_to_participant' };
    }
  }

  const distinctAgentUserIds = new Set<string>();
  const employeeByUserId = new Map<string, ThreadEmployeeRecord>();
  let deftySpoke = false;
  let latestAgentIndex = -1;
  let latestAgentUserId: string | null = null;

  for (let i = 0; i < input.priorMessages.length; i++) {
    const msg = input.priorMessages[i]!;
    const isDefty = Boolean(msg.isDefty);
    const isAgent = isDefty || Boolean(msg.isAgentUser) || Boolean(msg.employee);
    if (!isAgent) continue;

    distinctAgentUserIds.add(msg.userId);
    if (isDefty) deftySpoke = true;
    if (msg.employee) employeeByUserId.set(msg.userId, msg.employee);
    latestAgentIndex = i;
    latestAgentUserId = msg.userId;
  }

  if (distinctAgentUserIds.size === 0) {
    return { followEmployeeId: null, reason: 'no_employee_in_thread' };
  }
  if (distinctAgentUserIds.size > 1) {
    return { followEmployeeId: null, reason: 'mixed_agents' };
  }
  if (deftySpoke || !latestAgentUserId) {
    return { followEmployeeId: null, reason: 'no_employee_in_thread' };
  }

  const soleEmployee = employeeByUserId.get(latestAgentUserId) ?? null;
  if (!soleEmployee) {
    return { followEmployeeId: null, reason: 'employee_unavailable' };
  }
  if (soleEmployee.userId === input.actorUserId) {
    return { followEmployeeId: null, reason: 'bot_origin_suppressed' };
  }
  if (
    !soleEmployee.isActive
    || soleEmployee.isDeleted
    || soleEmployee.isPostingOnly
    || !soleEmployee.hasSpaceAccess
  ) {
    return { followEmployeeId: null, reason: 'employee_unavailable' };
  }

  // If a human explicitly redirected the thread to someone else after the employee's
  // last reply, do not pull the employee back in uninvited.
  for (let i = latestAgentIndex + 1; i < input.priorMessages.length; i++) {
    const later = input.priorMessages[i]!;
    if (!later.content) continue;
    const parsedLater = parseMentions(later.content);
    const directedElsewhere =
      parsedLater.here
      || parsedLater.all
      || parsedLater.userIds.some((id) => id !== soleEmployee.userId)
      || LEGACY_DEFTY_MENTION_RE.test(later.content);
    if (directedElsewhere) {
      return { followEmployeeId: null, reason: 'directed_away' };
    }
  }

  return { followEmployeeId: soleEmployee.id, reason: 'single_employee_thread' };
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

  let actorIsAgent: boolean;
  if (params.actorIsAgent === undefined) {
    const [actor] = await db
      .select({ kind: users.kind, is_agent: users.is_agent })
      .from(users)
      .where(eq(users.id, params.actorUserId))
      .limit(1);
    actorIsAgent = !actor || actor.kind !== 'human' || actor.is_agent === true;
  } else {
    actorIsAgent = params.actorIsAgent;
  }
  if (actorIsAgent) {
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

  const distinctSpeakerUserIds = Array.from(new Set(threadRows.map((row) => row.userId)));

  const employeeRows = await db
    .select({
      id: agentEmployees.id,
      user_id: agentEmployees.user_id,
      is_active: agentEmployees.is_active,
      is_deleted: agentEmployees.is_deleted,
      runtime_kind: agentEmployees.runtime_kind,
      disabled_tools: agentEmployees.disabled_tools,
    })
    .from(agentEmployees)
    .where(and(
      eq(agentEmployees.org_id, params.orgId),
      inArray(agentEmployees.user_id, distinctSpeakerUserIds),
    ));

  let accessibleUserIds = params.accessibleUserIds ?? null;
  if (spaceType !== 'public' && !accessibleUserIds) {
    const members = await db
      .select({ user_id: spaceMembers.user_id })
      .from(spaceMembers)
      .where(eq(spaceMembers.space_id, params.spaceId));
    accessibleUserIds = new Set(members.map((member) => member.user_id));
  }

  const deftyEmployeeUserIds = new Set<string>();
  const employeeByUserId = new Map<string, ThreadEmployeeRecord>();
  for (const emp of employeeRows) {
    if (!emp.user_id) continue;
    if (emp.runtime_kind === DEFTY_SYSTEM_RUNTIME_KIND) {
      deftyEmployeeUserIds.add(emp.user_id);
      continue;
    }
    const record: ThreadEmployeeRecord = {
      id: emp.id,
      userId: emp.user_id,
      isActive: emp.is_active === true,
      isDeleted: emp.is_deleted === true,
      isPostingOnly: isPostMessagesOnly(emp.disabled_tools),
      hasSpaceAccess: spaceType === 'public' ? true : Boolean(accessibleUserIds?.has(emp.user_id)),
    };
    const existing = employeeByUserId.get(emp.user_id);
    if (!existing || (record.isActive && !record.isDeleted)) {
      employeeByUserId.set(emp.user_id, record);
    }
  }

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
    };
  });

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

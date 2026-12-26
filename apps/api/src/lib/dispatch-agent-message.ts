import { and, eq, inArray, ne, notExists, sql } from 'drizzle-orm';
import { personalAgentRowSql } from './personal-agent-rule.js';
import { agentChannelEvents, agentEmployees, jobQueue, spaceMembers, spaces } from '@deft/db/schema';
import { canActorInvokeEmployee } from './agent-access-policy.js';
import { employeeNotPostingOnlyCondition } from './agent-posting-only.js';
import { db } from './db.js';
import { agentOwnerLeftSql } from './agent-management.js';
import { hasExplicitChatMention, resolveEmployeeThreadFollowTarget } from './employee-thread-follow.js';
import { conversationText } from './conversation-text.js';
import { parseMentions } from './mentions.js';
import { enqueue, QUEUE_NAMES, type QueueExecutor } from './queues.js';
import { isAgentSilentNotice } from './message-notice.js';

export type AgentMessageDispatchResult = {
  queuedEmployeeIds: string[];
  isDirect: boolean;
  followed?: boolean;
};

/** The BYOA employees a message wakes, resolved without reading the message
 * row itself, so it can be computed before the message's transaction. */
export type AgentEmployeeMessageTargets = {
  employeeIds: string[];
  isDirect: boolean;
  followed?: boolean;
  /** The users of the employees the post is for but its author may not use: they are not woken, and the author is told (agent-access-hint.ts). */
  refusedUserIds?: string[];
  /** The users of the employees the post is for that are not in its room and so cannot see it: not woken either, and the author is told. */
  absent?: { userIds: string[]; canAdd: boolean };
};

export type TargetParams = {
  spaceId: string;
  orgId: string;
  actorUserId: string;
  content: string;
  mentionedUserIds?: string[];
  /** A notice the post records (message-notice.ts): it wakes no employee. */
  notice?: string | null;
  /** Thread root message ID when the post is a thread reply. */
  parentId?: string | null;
  /** True when the message author is an agent/bot (suppresses implicit follow-up). */
  actorIsAgent?: boolean;
  /** Optional message ID when called after insert (excluded from prior thread messages). */
  messageId?: string;
};

/**
 * Resolve which BYOA employees receive a post. Direct questions wait through a pause:
 *  1) Explicit mentions ALWAYS win (if any user, agent, broadcast, or unbound
 *     `@handle` is explicitly mentioned, neither DM fan-out nor implicit
 *     thread-follow may wake a different agent).
 *  2) Unaddressed direct DM / `agent_conversation` wakes every non-author employee member.
 *  3) Otherwise, for thread replies (`parentId` set), the BYOA employee whose
 *     turn it is (employee-thread-follow.ts), if the writer may use it.
 *
 * A notice (`/note`'s card) wakes nobody. Throws on database errors.
 */
export async function resolveAgentEmployeeMessageTargets(params: TargetParams): Promise<AgentEmployeeMessageTargets> {
  if (isAgentSilentNotice(params.notice)) return { employeeIds: [], isDirect: false, followed: false };
  const [space] = await db
    .select({ type: spaces.type })
    .from(spaces)
    .where(and(eq(spaces.id, params.spaceId), eq(spaces.org_id, params.orgId)))
    .limit(1);
  if (!space) return { employeeIds: [], isDirect: false, followed: false };

  const targetUserIds = new Set<string>([
    ...(params.mentionedUserIds ?? []),
    ...parseMentions(conversationText(params.content)).userIds,
  ]);
  const hasExplicitMention = hasExplicitChatMention({
    content: params.content,
    mentionedUserIds: params.mentionedUserIds,
  });
  const isDirect = space.type === 'dm' || space.type === 'agent_conversation';

  let accessibleUserIds: Set<string> | null = null;
  if (space.type !== 'public' && (hasExplicitMention || isDirect)) {
    const members = await db
      .select({ user_id: spaceMembers.user_id })
      .from(spaceMembers)
      .where(eq(spaceMembers.space_id, params.spaceId));
    accessibleUserIds = new Set(members.map((member) => member.user_id));
    if (isDirect && !hasExplicitMention) {
      for (const member of members) {
        if (member.user_id !== params.actorUserId) targetUserIds.add(member.user_id);
      }
    }
  }

  // 1) Explicit mentions ALWAYS win; 2) Direct DM / agent_conversation stays unchanged.
  if (hasExplicitMention || isDirect) {
    if (targetUserIds.size === 0) {
      return { employeeIds: [], isDirect, followed: false };
    }
    const employees = await db
      .select({
        id: agentEmployees.id,
        active: agentEmployees.is_active,
        ownerLeft: agentOwnerLeftSql(params.orgId),
        // A member's own Claude or Codex answers only in rooms it was added to, public ones too.
        needsSeat: personalAgentRowSql,
        seated: sql<boolean>`exists (select 1 from space_members seat where seat.space_id = ${params.spaceId} and seat.user_id = agent_employees.user_id)`,
        user_id: agentEmployees.user_id,
        created_by: agentEmployees.created_by,
        heartbeat_overrides: agentEmployees.heartbeat_overrides,
      })
      .from(agentEmployees)
      .where(and(
        eq(agentEmployees.org_id, params.orgId),
        inArray(agentEmployees.user_id, [...targetUserIds]),
        eq(agentEmployees.is_deleted, false),
        ne(agentEmployees.runtime_kind, 'defty_system'),
        employeeNotPostingOnlyCondition(),
      ));
    const allowedIds: string[] = [];
    const refusedUserIds: string[] = [];
    const absentUserIds: string[] = [];
    for (const employee of employees) {
      if (!targetUserIds.has(employee.user_id)) continue;
      // An ordinary pause can hold a question. A takeover must not inherit it.
      if ((!employee.active && employee.ownerLeft) || !(await canActorInvokeEmployee(params.orgId, employee, params.actorUserId))) {
        refusedUserIds.push(employee.user_id);
      } else if (employee.needsSeat ? employee.seated : !accessibleUserIds || accessibleUserIds.has(employee.user_id)) {
        allowedIds.push(employee.id);
      } else {
        absentUserIds.push(employee.user_id);
      }
    }
    return {
      employeeIds: allowedIds, isDirect, followed: false, ...(refusedUserIds.length > 0 ? { refusedUserIds } : {}),
      // Any member of a room may add someone to it; a direct message is between the people in it.
      ...(absentUserIds.length > 0 ? { absent: { userIds: absentUserIds, canAdd: space.type === 'private' || space.type === 'public' } } : {}),
    };
  }

  // 3) Implicit single-employee thread follow-up for unaddressed thread replies.
  if (params.parentId) {
    const follow = await resolveEmployeeThreadFollowTarget({
      orgId: params.orgId,
      spaceId: params.spaceId,
      parentId: params.parentId,
      actorUserId: params.actorUserId,
      actorIsAgent: params.actorIsAgent,
      content: params.content,
      mentionedUserIds: params.mentionedUserIds,
      notice: params.notice,
      excludeMessageId: params.messageId,
      spaceType: space.type,
      accessibleUserIds,
    });
    if (follow.followEmployeeId) {
      const employeeRows = await db
        .select({
          id: agentEmployees.id,
          user_id: agentEmployees.user_id,
          created_by: agentEmployees.created_by,
          heartbeat_overrides: agentEmployees.heartbeat_overrides,
        })
        .from(agentEmployees)
        .where(and(
          eq(agentEmployees.id, follow.followEmployeeId),
          eq(agentEmployees.org_id, params.orgId),
          eq(agentEmployees.is_active, true),
          eq(agentEmployees.is_deleted, false),
        ))
        .limit(1);
      const followedEmployee = employeeRows.find((row) => row.id === follow.followEmployeeId) ?? employeeRows[0];
      if (
        followedEmployee
        && await canActorInvokeEmployee(params.orgId, followedEmployee, params.actorUserId)
      ) {
        return { employeeIds: [follow.followEmployeeId], isDirect: false, followed: true };
      }
    }
  }

  return { employeeIds: [], isDirect: false, followed: false };
}

function employeeMessageJobKey(messageId: string, employeeId: string): string {
  return `agent-employee-message:${messageId}:${employeeId}`;
}

export const MESSAGE_DELIVERY_PENDING = 'This message is still being delivered. Collect your work first, then try again.';

/**
 * A proposal made before delivery cannot bind its asker, even after delivery.
 * The job can only delay a citation, never prove who asked. Check both records
 * together because the worker commits the event before it finishes the job.
 */
export async function pendingMessageDeliveryRefusal(
  orgId: string, employeeId: string, messageId: string,
): Promise<string | null> {
  const [pending] = await db.select({ id: jobQueue.id }).from(jobQueue).where(and(
    // The dedupe index uses org_id on upgrades and coalesce(org_id, '') on fresh installs.
    eq(jobQueue.org_id, orgId),
    sql`coalesce(${jobQueue.org_id}, '') = ${orgId}`,
    eq(jobQueue.name, 'agent-employee-message'),
    eq(jobQueue.dedupe_key, employeeMessageJobKey(messageId, employeeId)),
    inArray(jobQueue.status, ['pending', 'running']),
    notExists(db.select({ id: agentChannelEvents.id }).from(agentChannelEvents).where(and(
      eq(agentChannelEvents.org_id, orgId),
      eq(agentChannelEvents.agent_employee_id, employeeId),
      eq(agentChannelEvents.idempotency_key, `message:${messageId}:employee:${employeeId}`),
      eq(agentChannelEvents.kind, 'message.created'),
      eq(agentChannelEvents.source_kind, 'message'),
      eq(agentChannelEvents.source_id, messageId),
    ))),
  )).limit(1);
  return pending ? MESSAGE_DELIVERY_PENDING : null;
}

/**
 * Insert one `agent-employee-message` job per resolved employee. The dedupe key
 * is derived from (message, employee), so a retried or replayed enqueue is
 * absorbed by the queue's unique (org_id, dedupe_key) index. Pass the message's
 * transaction as `executor` so the jobs commit (or roll back) with the message.
 * Throws on failure.
 */
export async function enqueueAgentEmployeeMessageJobs(
  targets: AgentEmployeeMessageTargets,
  params: { messageId: string; spaceId: string; orgId: string },
  executor?: QueueExecutor,
): Promise<void> {
  for (const employeeId of targets.employeeIds) {
    await enqueue(QUEUE_NAMES.AGENT_JOBS, 'agent-employee-message', {
      messageId: params.messageId,
      spaceId: params.spaceId,
      orgId: params.orgId,
      employeeId,
      isDM: targets.isDirect,
      ...(targets.followed ? { followed: true } : {}),
    }, {
      orgId: params.orgId,
      dedupeKey: employeeMessageJobKey(params.messageId, employeeId),
      ...(executor ? { executor } : {}),
    });
  }
}

/**
 * Resolve BYOA recipients and enqueue their durable message wake.
 * This is the single publication seam for UI, REST, and human MCP writes.
 *
 * By default failures are logged and swallowed (best-effort, post-commit).
 * Pass `executor` to insert the jobs in the caller's transaction and
 * `throwOnFailure: true` to propagate errors so that transaction rolls back.
 */
export async function dispatchAgentEmployeeMessage(params: TargetParams & {
  messageId: string;
  /** Resolved before the insert, when the caller needed them there. */
  targets?: AgentEmployeeMessageTargets;
  executor?: QueueExecutor;
  throwOnFailure?: boolean;
}): Promise<AgentMessageDispatchResult> {
  try {
    const targets = params.targets ?? await resolveAgentEmployeeMessageTargets(params);
    await enqueueAgentEmployeeMessageJobs(targets, params, params.executor);
    return {
      queuedEmployeeIds: targets.employeeIds,
      isDirect: targets.isDirect,
      followed: targets.followed ?? false,
    };
  } catch (err) {
    if (params.throwOnFailure) throw err;
    console.error('[dispatch-agent-message] enqueue failed:');
    return { queuedEmployeeIds: [], isDirect: false, followed: false };
  }
}

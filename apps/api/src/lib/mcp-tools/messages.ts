/**
 * thread_fetch MCP tool — Phase 3 read-only conversation history fetch.
 *
 * Given a parent message id, returns the parent + its replies in chronological
 * order. The employee uses this to get context before replying in a thread.
 *
 * message_post (write) is Phase 4 and gated by trust level.
 */
import { isConversationMessageSql, isNotHiddenMessageSql } from '../thread-turns.js';
import { and, eq, asc, or, desc, inArray, isNull, ne, notInArray, sql } from 'drizzle-orm';
import { actionPlanRoomsReadableSql } from '../plan-room-access.js';
import { db } from '../db.js';
import { messages, users, spaces, spaceMembers, agentEmployees, agentActions } from '@deft/db/schema';
import { messageAuthorForAgents } from '../message-author-for-agents.js';
import { personVisibleToAudienceSql, roomReadableByAudience, roomReadableByAudienceSql } from '../defty-audience.js';
import type { ToolContext, ToolResult } from './types.js';
import { errorResult, textResult } from './types.js';
import { manifestsByMessageId } from '../attachment-manifests.js';
import { boundMentionAttention } from './mention-attention.js';
import { workForRoomSql } from './room-reads.js';
import { waitingInAgentProjectsSql } from './employee-project-access.js';
import { personalWorkAllowedSql } from '../agent-personal-work.js';
import { actionAskerAuthoritySql, currentAgentActionSourceAuthoritySql } from '../agent-channel-authority.js';
import { currentPendingTaskAssignmentActionSql } from '../task-assignment-revision.js';
import { documentTextParamsForViewer } from '../document-draft-params.js';
import { roomReadMarker } from '../room-read-marker.js';
import { refreshDeliveryLines } from '../agent-delivery-line.js';
import {
  filterUnclaimedChannelWork,
  claimManualPendingActions,
  loadActiveLeasedWorkRefs,
  ownNamedEventActionMatchSql,
  ownNamedEventActionOrUnboundWorkSql,
  resolveOwnNamedChannelEvent,
  triggerOfferedSql,
  waitingWorkOrder,
} from '../agent-work-lease.js';
import { ownEventWorkItemForUnread } from './documents.js';
import { unansweredActionSql } from './request-space.js';
import { answeredRequestSql } from '../agent-daily-limit.js';

/**
 * Phase 12 review fix: before returning any thread content, verify the
 * caller employee is allowed to see the parent message's space:
 *   - same org
 *   - space is active public OR the employee's shadow user has joined it
 *
 * Without this, an employee bearer-scoped to the org can read any private
 * space's threads by id-guessing a parent_message_id.
 */
async function canEmployeeSeeSpace(
  spaceId: string,
  orgId: string,
  employeeId: string,
): Promise<boolean> {
  const [space] = await db
    .select({ id: spaces.id, type: spaces.type, is_archived: spaces.is_archived })
    .from(spaces)
    .where(and(eq(spaces.id, spaceId), eq(spaces.org_id, orgId)))
    .limit(1);
  if (!space) return false;
  if (space.type === 'public' && !space.is_archived) return true;

  const [emp] = await db
    .select({ user_id: agentEmployees.user_id })
    .from(agentEmployees)
    .where(and(eq(agentEmployees.id, employeeId), eq(agentEmployees.org_id, orgId)))
    .limit(1);
  if (!emp?.user_id) return false;

  const [member] = await db
    .select({ id: spaceMembers.id })
    .from(spaceMembers)
    .where(
      and(eq(spaceMembers.space_id, spaceId), eq(spaceMembers.user_id, emp.user_id)),
    )
    .limit(1);
  return !!member;
}

export type ThreadFetchArgs = {
  caller_employee_slug: string;
  parent_message_id: string;
  limit?: number;
};

export async function threadFetch(
  args: ThreadFetchArgs,
  ctx: ToolContext,
): Promise<ToolResult> {
  if (!args.parent_message_id) {
    return errorResult('thread_fetch requires parent_message_id');
  }
  const limit = Math.min(Math.max(1, args.limit ?? 50), 200);

  try {
    // Resolve the parent's space first so we can do a membership check.
    const [parent] = await db
      .select({ space_id: messages.space_id })
      .from(messages)
      .where(
        and(
          eq(messages.id, args.parent_message_id),
          eq(messages.org_id, ctx.org_id),
          isConversationMessageSql(messages.metadata),
          isNotHiddenMessageSql(messages.metadata),
        ),
      )
      .limit(1);
    if (!parent || !(await canEmployeeSeeSpace(parent.space_id, ctx.org_id, ctx.employee_id))
      || !(await roomReadableByAudience(ctx.room?.audience, parent.space_id))) {
      return errorResult('Thread not found');
    }

    const rows = await db
      .select({
        id: messages.id,
        parent_id: messages.parent_id,
        user_id: messages.user_id,
        user_name: messageAuthorForAgents,
        author_visible: personVisibleToAudienceSql(ctx.room?.audience, messages.user_id),
        content: messages.content,
        created_at: messages.created_at,
        edited_at: messages.edited_at,
        is_deleted: messages.is_deleted,
        space_id: messages.space_id,
      })
      .from(messages)
      .innerJoin(users, eq(messages.user_id, users.id))
      .where(
        and(
          eq(messages.org_id, ctx.org_id),
          eq(messages.space_id, parent.space_id),
          isConversationMessageSql(messages.metadata),
          isNotHiddenMessageSql(messages.metadata),
          or(
            eq(messages.id, args.parent_message_id),
            eq(messages.parent_id, args.parent_message_id),
          ),
        ),
      )
      .orderBy(asc(messages.created_at))
      .limit(limit);

    const attachmentsByMessage = await manifestsByMessageId({
      messageIds: rows.filter((row) => !row.is_deleted).map((row) => row.id),
      orgId: ctx.org_id,
    });

    return textResult(
      rows.map((r) => ({
        id: r.id,
        parent_id: r.parent_id,
        user_id: r.author_visible ? r.user_id : null,
        user_name: r.author_visible ? r.user_name : 'Someone',
        content: r.is_deleted ? '[deleted]' : r.content,
        created_at: r.created_at,
        edited_at: r.edited_at,
        space_id: r.space_id,
        attachments: r.is_deleted ? [] : (attachmentsByMessage.get(r.id) ?? []),
      })),
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return errorResult(`thread_fetch failed: ${msg}`);
  }
}

// ─── fetch_unread ────────────────────────────────────────────────────────────

export type FetchUnreadArgs = {
  caller_employee_slug: string;
  limit?: number;
  space_id?: string;
};

/**
 * Phase 3 of agent-chat unification — unified inbox tool.
 *
 * Returns:
 *   unread_messages: messages newer than caller's last_read_at in spaces they
 *     are a member of (via their shadow user), excluding their own posts.
 *   pending_actions: pending agent_actions for the calling employee.
 *
 * One MCP roundtrip surfaces both kinds of pending work, superseding
 * poll_pending_work for agents that also need to track chat.
 */
export async function fetchUnread(
  args: FetchUnreadArgs,
  ctx: ToolContext,
): Promise<ToolResult> {
  const limit = Math.min(Math.max(1, args.limit ?? 20), 100);

  try {
    // Resolve the employee's shadow user_id so we can check space membership.
    const [emp] = await db
      .select({ user_id: agentEmployees.user_id })
      .from(agentEmployees)
      .where(
        and(eq(agentEmployees.id, ctx.employee_id), eq(agentEmployees.org_id, ctx.org_id)),
      )
      .limit(1);

    if (!emp?.user_id) {
      return errorResult('fetch_unread: employee has no shadow user — cannot resolve space membership');
    }

    const shadowUserId = emp.user_id;
    const ownEvent = await resolveOwnNamedChannelEvent(ctx);
    const leased = await loadActiveLeasedWorkRefs(ctx.org_id, ctx.employee_id, new Date(), true, ownEvent?.id);
    const excludedMessageIds = [
      ...new Set([...leased.messageIds, ...leased.eventIds, ...leased.actionIds]),
    ];

    const unreadBaseWhere = and(
      personalWorkAllowedSql({ kind: 'message', orgId: ctx.org_id, employeeId: ctx.employee_id, author: messages.user_id }),
      eq(messages.org_id, ctx.org_id),
      eq(messages.is_deleted, false),
      isConversationMessageSql(messages.metadata),
      isNotHiddenMessageSql(messages.metadata),
      ne(messages.user_id, shadowUserId),
      // The room's read position moves with the employee. Its own replies
      // after that position still belong to it, up to the account change.
      sql`not exists (select 1 from audit_log change
        where change.org_id = ${ctx.org_id} and change.entity_type = 'agent_employee'
          and change.entity_id = ${ctx.employee_id} and change.action = 'agent_employee.take_over'
          and change.before_state->>'account_user_id' = ${messages.user_id}
          and change.created_at >= ${messages.created_at})`,
      // A mention that was cancelled, or that the agent has answered, must not come back through the unread message list.
      sql`NOT EXISTS (
        SELECT 1 FROM agent_channel_events settled
        WHERE settled.org_id = ${messages.org_id} AND settled.agent_employee_id = ${ctx.employee_id}
          AND settled.source_kind = 'message' AND settled.source_id = ${messages.id}
          AND settled.kind = 'message.created' AND (settled.status = 'cancelled'
            OR (${answeredRequestSql(sql`settled`)} ${ownEvent ? sql`AND settled.id <> ${ownEvent.id}` : sql``}))
      )`,
      // Newer than the read marker, compared in SQL at full precision: a
      // marker can be the exact time of the message read up to.
      sql`${messages.created_at} > ${roomReadMarker(shadowUserId)}`,
      ...(args.space_id ? [eq(messages.space_id, args.space_id)] : []),
      roomReadableByAudienceSql(ctx.room?.audience, messages.space_id, messages.org_id),
    );

    let sqlSkippedUnreadLeases = 0;
    if (excludedMessageIds.length > 0) {
      const [skippedMsgRow] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(messages)
        .innerJoin(
          spaceMembers,
          and(
            eq(spaceMembers.space_id, messages.space_id),
            eq(spaceMembers.user_id, shadowUserId),
          ),
        )
        .innerJoin(spaces, eq(spaces.id, messages.space_id))
        .innerJoin(users, eq(users.id, messages.user_id))
        .where(and(unreadBaseWhere, inArray(messages.id, excludedMessageIds)));
      sqlSkippedUnreadLeases = Number(skippedMsgRow?.count ?? 0);
    }

    // Unread chat messages (spaces the shadow user is a member of, newer than
    // last_read_at, excluding the caller's own posts and actively leased messages
    // BEFORE pagination limit so older unread work is never hidden).
    const unreadRows = await db
      .select({
        id: messages.id,
        space_id: messages.space_id,
        user_id: messages.user_id,
        user_name: messageAuthorForAgents,
        author_visible: personVisibleToAudienceSql(ctx.room?.audience, messages.user_id),
        content: messages.content,
        parent_id: messages.parent_id,
        space_type: spaces.type,
        created_at: messages.created_at,
      })
      .from(messages)
      .innerJoin(
        spaceMembers,
        and(
          eq(spaceMembers.space_id, messages.space_id),
          eq(spaceMembers.user_id, shadowUserId),
        ),
      )
      .innerJoin(spaces, eq(spaces.id, messages.space_id))
      .innerJoin(users, eq(users.id, messages.user_id))
      .where(
        excludedMessageIds.length > 0
          ? and(unreadBaseWhere, notInArray(messages.id, excludedMessageIds))
          : unreadBaseWhere,
      )
      .orderBy(desc(messages.created_at))
      .limit(limit);

    // Exclude the caller's own shadow-user posts and any messages currently
    // claimed by an active Agent Channel v2 lease (defense-in-depth).
    const visibleUnreadRows = unreadRows.filter((r) => r.user_id !== shadowUserId);
    const unclaimedUnreadRows = filterUnclaimedChannelWork(
      visibleUnreadRows,
      leased.eventIds,
      leased.actionIds,
      leased.messageIds,
    );
    const attachmentsByMessage = await manifestsByMessageId({
      messageIds: unclaimedUnreadRows.map((row) => row.id),
      orgId: ctx.org_id,
    });
    const unreadMessages = unclaimedUnreadRows.map((r) => ({
        id: r.id,
        space_id: r.space_id,
        user_id: r.author_visible ? r.user_id : null,
        user_name: r.author_visible ? r.user_name : 'Someone',
        content: r.content,
        parent_id: r.parent_id,
        space_type: r.space_type,
        is_dm: r.space_type === 'dm' || r.space_type === 'group_dm' || r.space_type === 'agent_conversation',
        created_at: r.created_at,
        attachments: attachmentsByMessage.get(r.id) ?? [],
      }));

    // Pending agent_actions for the calling employee (excluding actively leased
    // actions BEFORE pagination limit so older pending work is never hidden).
    const leasedActionIds = [...leased.actionIds];
    const leasedEventIds = [...leased.eventIds];
    const leasedMessageIds = [...leased.messageIds];

    const actionBaseWhere = and(
      eq(agentActions.org_id, ctx.org_id),
      eq(agentActions.agent_employee_id, ctx.employee_id),
      eq(agentActions.approval_status, 'pending'),
      currentAgentActionSourceAuthoritySql(),
      actionAskerAuthoritySql(),
      currentPendingTaskAssignmentActionSql(),
      personalWorkAllowedSql({ kind: 'action' }),
      // A step of a plan whose creator lost one of its rooms is not
      // offered (DFX3), as a person no longer sees it.
      actionPlanRoomsReadableSql(),
      workForRoomSql(ctx),
      waitingInAgentProjectsSql(ctx.employee_id),
      triggerOfferedSql(),
      unansweredActionSql(ownEvent?.id),
    );

    const actionLeaseExclusionConditions = [
      ...(leasedActionIds.length > 0 ? [notInArray(agentActions.id, leasedActionIds)] : []),
      ...(leasedEventIds.length > 0
        ? [or(isNull(agentActions.channel_event_id), notInArray(agentActions.channel_event_id, leasedEventIds))]
        : []),
      ...(leasedMessageIds.length > 0
        ? [or(isNull(agentActions.message_id), notInArray(agentActions.message_id, leasedMessageIds))]
        : []),
    ];

    const actionLeaseMatchConditions = [
      ...(leasedActionIds.length > 0 ? [inArray(agentActions.id, leasedActionIds)] : []),
      ...(leasedEventIds.length > 0 ? [inArray(agentActions.channel_event_id, leasedEventIds)] : []),
      ...(leasedMessageIds.length > 0 ? [inArray(agentActions.message_id, leasedMessageIds)] : []),
    ];

    let sqlSkippedActionLeases = 0;
    if (actionLeaseMatchConditions.length > 0) {
      const [skippedActionRow] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(agentActions)
        .where(and(actionBaseWhere, or(...actionLeaseMatchConditions)));
      sqlSkippedActionLeases = Number(skippedActionRow?.count ?? 0);
    }

    const actionQueryWhere = ownEvent
      ? and(actionBaseWhere, ownNamedEventActionOrUnboundWorkSql(ownEvent), ...actionLeaseExclusionConditions)
      : actionLeaseExclusionConditions.length > 0
        ? and(actionBaseWhere, ...actionLeaseExclusionConditions)
        : actionBaseWhere;

    const actionRows = await db
      .select({
        id: agentActions.id,
        user_id: agentActions.user_id,
        channel_event_id: agentActions.channel_event_id,
        message_id: agentActions.message_id,
        action: agentActions.action,
        params: agentActions.params,
        approval_tier: agentActions.approval_tier,
        created_at: agentActions.created_at,
      })
      .from(agentActions)
      .where(actionQueryWhere)
      .orderBy(
        ...(ownEvent ? [sql`CASE WHEN ${ownNamedEventActionMatchSql(ownEvent)} THEN 0 ELSE 1 END`] : []),
        ...waitingWorkOrder,
      )
      .limit(25);

    const unclaimedActionRows = filterUnclaimedChannelWork(
      actionRows,
      leased.eventIds,
      leased.actionIds,
      leased.messageIds,
    );
    const { page, skipped, skippedMessages } = await claimManualPendingActions(unclaimedActionRows, ctx, 25, ownEvent?.id);
    if (page.length > 0 && !ownEvent) await refreshDeliveryLines(ctx.org_id, ctx.employee_id);
    const skippedActiveLeases =
      skipped + sqlSkippedUnreadLeases
      + sqlSkippedActionLeases
      + (visibleUnreadRows.length - unclaimedUnreadRows.length)
      + (actionRows.length - unclaimedActionRows.length);

    let pendingActions: Array<Record<string, unknown>> = page.map((row) => {
      const {
        user_id: _requester,
        channel_event_id: channelEventId,
        message_id: _messageId,
        ...shown
      } = documentTextParamsForViewer(row, shadowUserId, 'agent');
      return (row.claim_token || (ownEvent && channelEventId === ownEvent.id)) && channelEventId
        ? { ...shown, channel_event_id: channelEventId }
        : shown;
    });
    const hasOwnAction = ownEvent ? page.some((row) => row.channel_event_id === ownEvent.id) : false;
    if (ownEvent && !hasOwnAction) {
      const eventWork = await ownEventWorkItemForUnread(ctx, ownEvent.id);
      if (eventWork) {
        pendingActions = [{
          ...eventWork,
          approval_tier: 'auto',
        }, ...pendingActions].slice(0, 25);
      }
    }

    return textResult({
      unread_messages: unreadMessages.filter(row => !skippedMessages.has(row.id)),
      // M7 fix round 5: a draft's text reaches only its requester. The
      // employee reads as its own user, so it sees the text of its own
      // drafts only; a person's draft is "Document draft, N bytes".
      pending_actions: pendingActions,
      mention_attention: ctx.room && ctx.room.lookups !== 'all' ? [] : await boundMentionAttention(ctx),
      skipped_active_leases: skippedActiveLeases,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return errorResult(`fetch_unread failed: ${msg}`);
  }
}

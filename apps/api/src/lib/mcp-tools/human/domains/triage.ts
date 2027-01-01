import { ensureFallbackActionApprovers } from '../../../action-fallback-approvers.js';
import { withContentVisible } from '../../../action-content.js';
import { and, desc, eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import { db } from '../../../db.js';
import { messageAuthorForAgentsSql } from '../../../message-author-for-agents.js';
import { isConversationMessageSql, isNotHiddenMessageSql } from '../../../thread-turns.js';
import { documentTextParamsForViewer } from '../../../document-draft-params.js';
import { nativeNotificationAccessSql } from '../../../native-mention-visibility.js';
import { withoutUnverifiableReplyText } from '../../../reply-notification-text.js';
import { withoutHiddenRequesters } from '../../../access-request-notice-people.js';
import { withoutUnreadablePreps } from '../../../meeting-prep-access.js';
import { withMentionNames } from '../../../mention-preview-text.js';
import { agentActions, attentionItems, notifications, notificationTypeEnum, orgMembers, orgs, users } from '@deft/db/schema';
import { errorResult, textResult, type ToolResult } from '../../types.js';
import { enrichOAuthAuditActions } from '../../../oauth-audit-receipts.js';
import { calendarDayInZone, resolveViewerTimezone } from '../../../task-dates.js';
import { liveHumanCalendarEventCondition } from '../../../calendar-event-visibility.js';
import { withMeetingChannels } from '../../../meeting-link.js';
import { notRepeatingSql, rawRow, rawTime, repeatingEvents } from '../../../event-repeat.js';
import { readableSpaceSql } from '../../../space-membership.js';
import { Context } from 'hono';
import { approvalEmployeeStateSql } from '../../../approval-review-facts.js';
import { currentActionReviewerSql } from '../../../agent-action-review-gate.js';
import {
  ensureAttentionBackfillForUser,
  filterVisibleAttentionItems,
  projectAttentionItemsForReader,
  readAttentionWithSourceTypes,
  visibleAttentionCondition,
  transitionAttentionItem,
  type AttentionLane,
  type AttentionState,
} from '../../../attention.js';
import {
  redactActionContent,
  visibleAppNoticeScopeSql,
  visibleModuleActionScopeSql,
  visibleModuleAttentionScopeSql,
} from '../../../module-action-visibility.js';
import { mcpApprovableActionSql } from '../../../mcp-approval-scopes.js';
import {
  type HumanToolContext,
  hasScope,
  requireScope,
  requireAnyScope,
  parseOptionalDate,
  cleanSnippet,
  resolveVisibleSpace,
  type HumanToolDescriptor,
} from '../shared.js';
import { withIdempotency } from '../idempotency.js';
import { humanMessagesRecent } from './chat.js';
import { read, write, id, limit, iso } from '../schema-helpers.js';

type HumanAttentionDigestArgs = {
  limit?: number;
  since?: string;
  space_id?: string;
  space_name?: string;
  include_recent?: boolean;
  include_calendar?: boolean;
};

export async function humanAttentionDigest(args: HumanAttentionDigestArgs, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireAnyScope(ctx, ['read:workspace', 'read:messages', 'read:tasks', 'read:calendar']);
  if (scopeError) return scopeError;

  const limit = Math.min(Math.max(1, args.limit ?? 20), 50);
  const since = parseOptionalDate(args.since, 'since');
  if (since && 'content' in since) return since;
  const spaceResult = await resolveVisibleSpace(ctx, args);
  if (spaceResult.error) return spaceResult.error;

  const digest: Record<string, unknown> = {
    generated_at: new Date().toISOString(),
    scopes_used: ctx.scopes.filter((scope) => ['read:workspace', 'read:messages', 'read:tasks', 'read:calendar'].includes(scope)),
    workspace: {},
    unread_messages: [],
    mentions: [],
    assigned_tasks: [],
    overdue_tasks: [],
    upcoming_events: [],
    pending_approvals: [],
    recommended_next_actions: [],
  };

  if (hasScope(ctx, 'read:workspace')) {
    const [org] = await db.select({ id: orgs.id, name: orgs.name }).from(orgs).where(eq(orgs.id, ctx.org_id)).limit(1);
    const [me] = await db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(eq(users.id, ctx.user_id)).limit(1);
    digest.workspace = { org, user: me };

    // The approvals the user reviews now, by the web's gate (as approval_list).
    const reviewer = await approvalReviewerSql(ctx, 'read');
    const approvals = !reviewer ? [] : await db.select({
      id: agentActions.id,
      user_id: agentActions.user_id,
      action: agentActions.action,
      params: agentActions.params,
      approval_tier: agentActions.approval_tier,
      approval_status: agentActions.approval_status,
      employee_state: proposingEmployeeState(ctx),
      created_at: agentActions.created_at,
    }).from(agentActions).where(and(
      eq(agentActions.org_id, ctx.org_id),
      eq(agentActions.approval_status, 'pending'),
      inArray(agentActions.approval_tier, ['quick', 'full']),
      reviewer,
    )).orderBy(desc(agentActions.created_at)).limit(limit);
    // M7 fix round 4: a document draft's text only for the person who asked (a fallback reviewer sees its size), as approval_list.
    // D-003 last, so it always wins: content the reviewer may not read is redacted (redactActionContent).
    digest.pending_approvals = (await withContentVisible(contentViewer(ctx), approvals)).map((row) => {
      const { user_id: _requester, ...shown } = redactActionContent(documentTextParamsForViewer(row, ctx.user_id));
      return shown;
    });
  }

  if (hasScope(ctx, 'read:messages')) {
    const unreadRows = await db.execute(sql`
      SELECT
        m.id,
        m.space_id,
        s.name AS space_name,
        s.type AS space_type,
        m.user_id,
        ${messageAuthorForAgentsSql('m', 'u')} AS user_name,
        m.content,
        m.parent_id,
        m.created_at,
        sm.last_read_at
      FROM space_members sm
      JOIN spaces s ON s.id = sm.space_id AND s.org_id = ${ctx.org_id}
      JOIN messages m ON m.space_id = s.id AND m.org_id = ${ctx.org_id}
      JOIN users u ON u.id = m.user_id
      WHERE sm.user_id = ${ctx.user_id}
        AND s.is_archived = false
        AND m.is_deleted = false
        AND ${isConversationMessageSql(sql`m.metadata`)}
        AND ${isNotHiddenMessageSql(sql`m.metadata`)}
        AND m.user_id != ${ctx.user_id}
        AND m.created_at > coalesce(sm.last_read_at, timestamp '1970-01-01')
        AND (${spaceResult.space ? sql`m.space_id = ${spaceResult.space.id}` : sql`true`})
        AND (${since instanceof Date ? sql`m.created_at >= ${since}` : sql`true`})
      ORDER BY m.created_at DESC
      LIMIT ${limit}
    `);
    const unread = (((unreadRows as any).rows ?? []) as Array<Record<string, unknown>>).map((row) => ({
      ...row,
      snippet: cleanSnippet(row.content),
      url: `/chat?space=${encodeURIComponent(String(row.space_id))}&message=${encodeURIComponent(String(row.id))}`,
    }));
    digest.unread_messages = unread;

    const [me] = await db.select({ name: users.name }).from(users).where(eq(users.id, ctx.user_id)).limit(1);
    const mentionPattern = me?.name ? `%${me.name.toLowerCase()}%` : `%${ctx.user_id.toLowerCase()}%`;
    const mentionsRows = await db.execute(sql`
      SELECT
        m.id,
        m.space_id,
        s.name AS space_name,
        m.user_id,
        ${messageAuthorForAgentsSql('m', 'u')} AS user_name,
        m.content,
        m.created_at
      FROM messages m
      JOIN spaces s ON s.id = m.space_id AND s.org_id = ${ctx.org_id}
      JOIN users u ON u.id = m.user_id
      LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = ${ctx.user_id}
      WHERE m.org_id = ${ctx.org_id}
        AND m.is_deleted = false
        AND s.is_archived = false
        AND ${readableSpaceSql(ctx.user_id, sql`s.id`, sql`s.org_id`)}
        AND m.user_id != ${ctx.user_id}
        AND (m.content ILIKE ${`%${ctx.user_id}%`} OR lower(m.content) LIKE ${mentionPattern})
        AND (${spaceResult.space ? sql`m.space_id = ${spaceResult.space.id}` : sql`true`})
        AND (${since instanceof Date ? sql`m.created_at >= ${since}` : sql`m.created_at >= now() - interval '14 days'`})
      ORDER BY m.created_at DESC
      LIMIT ${limit}
    `);
    digest.mentions = (((mentionsRows as any).rows ?? []) as Array<Record<string, unknown>>).map((row) => ({
      ...row,
      snippet: cleanSnippet(row.content),
      url: `/chat?space=${encodeURIComponent(String(row.space_id))}&message=${encodeURIComponent(String(row.id))}`,
    }));

    if (args.include_recent !== false && unread.length === 0) {
      const recent = await humanMessagesRecent({ space_id: spaceResult.space?.id, limit: Math.min(limit, 10) }, ctx);
      if (!recent.isError) digest.recent_messages = JSON.parse(recent.content[0]?.text ?? '{}');
    }
  }

  if (hasScope(ctx, 'read:tasks')) {
    // Overdue once the due day has ended for this person (lib/task-dates.ts).
    const today = calendarDayInZone(await resolveViewerTimezone({ userId: ctx.user_id, orgId: ctx.org_id }));
    const taskRows = await db.execute(sql`
      SELECT
        t.id,
        t.title,
        t.status,
        t.priority,
        t.due_date,
        (t.due_date)::date < ${today}::date AS is_overdue,
        p.name AS project_name,
        p.prefix AS project_prefix,
        (p.prefix || '-' || t.number) AS task_key
      FROM tasks t
      JOIN projects p ON p.id = t.project_id AND p.org_id = ${ctx.org_id}
      WHERE t.org_id = ${ctx.org_id}
        AND t.is_deleted = false
        AND p.is_deleted = false
        AND p.is_archived = false
        AND t.assignee_id = ${ctx.user_id}
        AND t.status NOT IN ('done', 'cancelled')
      ORDER BY
        CASE WHEN t.due_date IS NULL THEN 1 ELSE 0 END,
        t.due_date ASC,
        t.priority ASC,
        t.updated_at DESC
      LIMIT ${limit}
    `);
    const assigned = (((taskRows as any).rows ?? []) as Array<Record<string, unknown>>).map(({ is_overdue, ...row }) => ({
      overdue: is_overdue === true,
      task: { ...row, url: `/tasks?task=${encodeURIComponent(String(row.id))}` },
    }));
    digest.assigned_tasks = assigned.map((entry) => entry.task);
    digest.overdue_tasks = assigned.filter((entry) => entry.overdue).map((entry) => entry.task);
  }

  if ((args.include_calendar ?? true) && hasScope(ctx, 'read:calendar')) {
    const eventRows = await db.execute(sql`
      SELECT events.id, events.title, events.body, events.source, events.event_type, events.timestamp, events.url, events.metadata
      FROM events
      WHERE ${liveHumanCalendarEventCondition(ctx.org_id, ctx.user_id)}
        AND ${notRepeatingSql}
        AND events.timestamp >= now() - interval '2 hours'
        AND events.timestamp <= now() + interval '7 days'
      ORDER BY events.timestamp ASC
      LIMIT ${Math.min(limit, 20)}
    `);
    const now = Date.now();
    const repeating = await repeatingEvents(db, liveHumanCalendarEventCondition(ctx.org_id, ctx.user_id), () => ({ from: new Date(now - 2 * 3_600_000), to: new Date(now + 7 * 86_400_000) }));
    digest.upcoming_events = await withMeetingChannels({ orgId: ctx.org_id, userId: ctx.user_id }, [...((eventRows as any).rows ?? []), ...repeating.map((event) =>
      rawRow(event, ['id', 'title', 'body', 'source', 'event_type', 'timestamp', 'url', 'metadata']))]
      .sort((a, b) => rawTime(a) - rawTime(b)).slice(0, Math.min(limit, 20)));
  }

  const unreadCount = Array.isArray(digest.unread_messages) ? digest.unread_messages.length : 0;
  const mentionsCount = Array.isArray(digest.mentions) ? digest.mentions.length : 0;
  const taskCount = Array.isArray(digest.assigned_tasks) ? digest.assigned_tasks.length : 0;
  const approvalCount = Array.isArray(digest.pending_approvals) ? digest.pending_approvals.length : 0;
  digest.recommended_next_actions = [
    unreadCount > 0 ? `Review ${unreadCount} unread message${unreadCount === 1 ? '' : 's'}` : null,
    mentionsCount > 0 ? `Reply to ${mentionsCount} mention${mentionsCount === 1 ? '' : 's'}` : null,
    taskCount > 0 ? `Work through ${taskCount} assigned open task${taskCount === 1 ? '' : 's'}` : null,
    approvalCount > 0 ? `Resolve ${approvalCount} pending approval${approvalCount === 1 ? '' : 's'}` : null,
  ].filter(Boolean);

  return textResult(digest);
}

export async function humanActivityQuery(args: { limit?: number; tool_name?: string; since?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace');
  if (scopeError) return scopeError;
  const limit = Math.min(Math.max(1, args.limit ?? 25), 100);
  const toolName = args.tool_name?.trim();
  const since = args.since && !Number.isNaN(Date.parse(args.since)) ? new Date(args.since) : null;
  const rows = await db.execute(sql`
    SELECT id, client_id, event, metadata, created_at
    FROM oauth_audit_events
    WHERE org_id = ${ctx.org_id}
      AND user_id = ${ctx.user_id}
      AND event IN ('mcp_tool_call', 'mcp_idempotency_result', 'token_issued', 'grant_revoked', 'token_revoked')
      AND (${toolName ? sql`metadata->>'tool_name' = ${toolName}` : sql`true`})
      AND (${since ? sql`created_at >= ${since}` : sql`true`})
    ORDER BY created_at DESC
    LIMIT ${limit}
  `);
  const actions = ((rows as any).rows ?? []) as Array<{
    id: string;
    client_id: string;
    event: string;
    metadata: Record<string, unknown> | null;
    created_at: Date;
  }>;
  const enriched = await enrichOAuthAuditActions(ctx.org_id, ctx.user_id, actions);
  if (hasScope(ctx, 'read:modules')) return textResult(enriched);
  // Read here: the registry is made of these files.
  const { HUMAN_TOOLS } = await import('../registry.js');
  return textResult(enriched.map((action) => withoutAppRecords(action, HUMAN_TOOLS)));
}

/**
 * A call of an app tool, for a key that may not read apps: that it happened, and nothing of what it was about. The log
 * holds the calls of all the person's keys, so another key's record ids would come through here. An installed app
 * chooses the names of its tools, so every tool that is not one of Deft's own (`own`) counts as an app's.
 */
function withoutAppRecords<T extends { metadata: Record<string, unknown> | null; receipt: { title: string; detail: string; target_kind?: string } }>(
  action: T, own: Readonly<Record<string, unknown>>,
): T {
  const tool = action.metadata?.tool_name;
  if (typeof tool !== 'string' || (Object.hasOwn(own, tool) && !/^(?:module|app)_/.test(tool))) return action;
  const { title, detail, target_kind } = action.receipt;
  const success = action.metadata?.success;
  return {
    ...action,
    metadata: { tool_name: tool, ...(typeof success === 'boolean' ? { success } : {}) },
    receipt: { title, detail, ...(target_kind ? { target_kind } : {}) },
  };
}

const MCP_OPEN_ATTENTION_STATES: AttentionState[] = ['open_unseen', 'open_seen', 'acknowledged'];

const MCP_ALL_ATTENTION_STATES: AttentionState[] = [
  ...MCP_OPEN_ATTENTION_STATES,
  'snoozed',
  'resolved',
  'expired',
  'superseded',
];

function parseAttentionLane(value: unknown): AttentionLane | null | 'all' {
  if (value === undefined || value === null || value === 'all') return 'all';
  return value === 'needs_you' || value === 'updates' ? value : null;
}

function parseAttentionStates(value: unknown): AttentionState[] | null {
  if (value === undefined || value === null || value === 'open') return MCP_OPEN_ATTENTION_STATES;
  if (value === 'all') return MCP_ALL_ATTENTION_STATES;
  return typeof value === 'string' && MCP_ALL_ATTENTION_STATES.includes(value as AttentionState)
    ? [value as AttentionState]
    : null;
}

export async function humanAttentionList(args: { lane?: string; state?: string; limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace');
  if (scopeError) return scopeError;
  const lane = parseAttentionLane(args.lane);
  const states = parseAttentionStates(args.state);
  if (!lane) return errorResult('lane must be needs_you, updates, or all');
  if (!states) return errorResult('state must be open, all, or a valid attention lifecycle state');

  await ensureAttentionBackfillForUser({ orgId: ctx.org_id, userId: ctx.user_id, role: ctx.role });
  // The list and the counts each read their items' source types on their own
  // snapshot, so their visibility condition plans only those types' rules
  // (lib/attention.ts, readAttentionWithSourceTypes).
  const listWhere = and(
    eq(attentionItems.org_id, ctx.org_id),
    eq(attentionItems.user_id, ctx.user_id),
    lane === 'all' ? sql`true` : eq(attentionItems.lane, lane),
    inArray(attentionItems.state, states),
  );
  const rows = await readAttentionWithSourceTypes(listWhere, (tx, sourceTypes) => tx
    .select()
    .from(attentionItems)
    .where(and(listWhere, visibleAttentionCondition(ctx.user_id, sourceTypes), visibleModuleAttentionScopeSql(ctx.scopes, 'read')))
    .orderBy(desc(attentionItems.last_event_at))
    .limit(Math.min(Math.max(1, args.limit ?? 50), 100)));
  const openWhere = and(
    eq(attentionItems.org_id, ctx.org_id),
    eq(attentionItems.user_id, ctx.user_id),
    inArray(attentionItems.state, MCP_OPEN_ATTENTION_STATES),
  );
  const counts = await readAttentionWithSourceTypes(openWhere, (tx, sourceTypes) => tx
    .select({
      lane: attentionItems.lane,
      count: sql<number>`count(*)::int`,
      unseen: sql<number>`count(*) FILTER (WHERE ${attentionItems.state} = 'open_unseen')::int`,
    })
    .from(attentionItems)
    .where(and(openWhere, visibleAttentionCondition(ctx.user_id, sourceTypes), visibleModuleAttentionScopeSql(ctx.scopes, 'read')))
    .groupBy(attentionItems.lane));
  // M7 fix round 5: a draft's item body only for its requester.
  const visibleRows = await projectAttentionItemsForReader(await filterVisibleAttentionItems(ctx.user_id, rows));
  return textResult({
    items: visibleRows.map((row) => ({ ...row, url: row.link ?? `/inbox?lane=${row.lane}` })),
    counts: Object.fromEntries(counts.map((row) => [row.lane, { count: Number(row.count), unseen: Number(row.unseen) }])),
  });
}

export async function humanAttentionGet(args: { attention_id?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace');
  if (scopeError) return scopeError;
  if (!args.attention_id) return errorResult('attention_id is required');
  const itemWhere = and(
    eq(attentionItems.id, args.attention_id),
    eq(attentionItems.org_id, ctx.org_id),
    eq(attentionItems.user_id, ctx.user_id),
  );
  const [row] = await readAttentionWithSourceTypes(itemWhere, (tx, sourceTypes) => tx
    .select()
    .from(attentionItems)
    .where(and(
      itemWhere,
      visibleAttentionCondition(ctx.user_id, sourceTypes),
      visibleModuleAttentionScopeSql(ctx.scopes, 'read'),
    ))
    .limit(1));
  if (!row) return errorResult('Attention item not found');
  // M7 fix round 5: a draft's item body only for its requester.
  const visible = await projectAttentionItemsForReader(await filterVisibleAttentionItems(ctx.user_id, [row]));
  return visible[0]
    ? textResult({ ...visible[0], url: visible[0].link ?? `/inbox?lane=${visible[0].lane}` })
    : errorResult('Attention item not found');
}

async function transitionHumanAttention(
  args: Record<string, unknown>,
  ctx: HumanToolContext,
  action: 'acknowledge' | 'snooze' | 'resolve',
): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:workspace');
  if (scopeError) return scopeError;
  if (typeof args.attention_id !== 'string') return errorResult('attention_id is required');
  const until = action === 'snooze' && typeof args.until === 'string' ? new Date(args.until) : null;
  if (action === 'snooze' && (!until || Number.isNaN(until.getTime()) || until <= new Date())) {
    return errorResult('until must be a future ISO timestamp');
  }
  const itemId = args.attention_id;
  const itemWhere = and(
    eq(attentionItems.id, itemId),
    eq(attentionItems.org_id, ctx.org_id),
    eq(attentionItems.user_id, ctx.user_id),
  );
  const visible = async () => (await readAttentionWithSourceTypes(itemWhere, (tx, sourceTypes) => tx
    .select()
    .from(attentionItems)
    .where(and(
      itemWhere,
      visibleAttentionCondition(ctx.user_id, sourceTypes),
      visibleModuleAttentionScopeSql(ctx.scopes, 'write'),
    ))
    .limit(1)))[0];
  if (!await visible()) return errorResult('Attention item not found');
  // A stored result answers only a call for the same item, and the item is
  // checked again before anything is returned.
  const result = await withIdempotency(`attention_${action}`, args, ctx, async () => {
    const row = await transitionAttentionItem({
      orgId: ctx.org_id,
      userId: ctx.user_id,
      itemId: args.attention_id as string,
      state: action === 'acknowledge' ? 'acknowledged' : action === 'snooze' ? 'snoozed' : 'resolved',
      snoozedUntil: until,
      resolution: action !== 'resolve' ? action : typeof args.resolution === 'string' ? args.resolution.slice(0, 120) : 'dismissed',
      actorUserId: ctx.user_id,
    });
    return row ? textResult({ updated: true }) : errorResult('Attention item not found');
  }, { bind: itemId });
  if (result.isError) return result;
  // Dedupe may reuse this id for a newer reply. Never replay a prior item's body.
  const current = await visible();
  return current ? textResult({ updated: true, item: (await projectAttentionItemsForReader([current]))[0] }) : errorResult('Attention item not found');
}

export function humanAttentionAcknowledge(args: Record<string, unknown>, ctx: HumanToolContext) {
  return transitionHumanAttention(args, ctx, 'acknowledge');
}

export function humanAttentionSnooze(args: Record<string, unknown>, ctx: HumanToolContext) {
  return transitionHumanAttention(args, ctx, 'snooze');
}

export function humanAttentionResolve(args: Record<string, unknown>, ctx: HumanToolContext) {
  return transitionHumanAttention(args, ctx, 'resolve');
}

/** The person may read the notice now, and their key what it names. */
const readableNoticeSql = (ctx: HumanToolContext) => and(
  nativeNotificationAccessSql(ctx.user_id, sql`${notifications.metadata}`, sql`${notifications.org_id}`),
  visibleAppNoticeScopeSql(ctx.scopes, notifications.metadata))!;

export async function humanInboxList(args: { unread_only?: boolean; type?: string; limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace');
  if (scopeError) return scopeError;
  const type = notificationTypeEnum.enumValues.find((value) => value === args.type);
  if (args.type != null && !type) return errorResult(`type must be one of ${notificationTypeEnum.enumValues.join(', ')}`);
  const rows = await db.select().from(notifications).where(and(
    eq(notifications.org_id, ctx.org_id), eq(notifications.user_id, ctx.user_id),
    readableNoticeSql(ctx),
    args.unread_only === false ? sql`true` : eq(notifications.is_read, false),
    type ? eq(notifications.type, type) : sql`true`,
  )).orderBy(desc(notifications.created_at)).limit(Math.min(Math.max(1, args.limit ?? 50), 100));
  return textResult((await withMentionNames(await withoutUnreadablePreps(await withoutHiddenRequesters(rows)))).map(withoutUnverifiableReplyText));
}

export async function humanInboxGet(args: { notification_id?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace'); if (scopeError) return scopeError;
  if (!args.notification_id) return errorResult('notification_id is required');
  const [row] = await db.select().from(notifications).where(and(eq(notifications.id, args.notification_id), eq(notifications.org_id, ctx.org_id), eq(notifications.user_id, ctx.user_id),
    readableNoticeSql(ctx))).limit(1);
  return row ? textResult(withoutUnverifiableReplyText((await withMentionNames(await withoutUnreadablePreps(await withoutHiddenRequesters([row]))))[0]!)) : errorResult('Notification not found');
}

export async function humanInboxMarkRead(args: Record<string, unknown>, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:workspace'); if (scopeError) return scopeError;
  if (typeof args.notification_id !== 'string') return errorResult('notification_id is required');
  const result = await withIdempotency('inbox_mark_read', args, ctx, async () => {
    const [row] = await db.update(notifications).set({ is_read: true }).where(and(eq(notifications.id, args.notification_id as string), eq(notifications.org_id, ctx.org_id), eq(notifications.user_id, ctx.user_id),
      readableNoticeSql(ctx))).returning();
    return row ? textResult({ marked_read: true }) : errorResult('Notification not found');
  }, { bind: args.notification_id });
  if (result.isError) return result;
  // A replay records the write outcome, never authority to read an old snapshot.
  const [row] = await db.select().from(notifications).where(and(
    eq(notifications.id, args.notification_id), eq(notifications.org_id, ctx.org_id), eq(notifications.user_id, ctx.user_id),
    readableNoticeSql(ctx),
  )).limit(1);
  return row ? textResult({ marked_read: true, notification: withoutUnverifiableReplyText((await withMentionNames(await withoutUnreadablePreps(await withoutHiddenRequesters([row]))))[0]!) }) : errorResult('Notification not found');
}

export async function humanInboxMarkAllRead(args: Record<string, unknown>, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:workspace'); if (scopeError) return scopeError;
  return withIdempotency('inbox_mark_all_read', args, ctx, async () => {
    const rows = await db.update(notifications).set({ is_read: true }).where(and(eq(notifications.org_id, ctx.org_id), eq(notifications.user_id, ctx.user_id), eq(notifications.is_read, false),
      readableNoticeSql(ctx))).returning({ id: notifications.id });
    return textResult({ marked_read: rows.length });
  });
}

/**
 * The approvals the connected user reviews now, by the same gate as the web
 * (their current role, re-checked in the statement), within the token's
 * module scopes. Null when they are no longer an active member. To approve,
 * the token also needs the scope of the action's own direct tool
 * (mcp-approval-scopes.ts): approving runs the action.
 */
async function approvalReviewerSql(ctx: HumanToolContext, access: 'read' | 'write' | 'approve') {
  const reviewer = await currentActionReviewerSql({ id: ctx.user_id, org_id: ctx.org_id });
  if (!reviewer) return null;
  return and(
    reviewer,
    visibleModuleActionScopeSql(ctx.scopes, access === 'read' ? 'read' : 'write'),
    access === 'approve' ? mcpApprovableActionSql(ctx.scopes) : undefined,
  )!;
}

function proposingEmployeeState(ctx: HumanToolContext) {
  return sql`(SELECT ${approvalEmployeeStateSql(ctx.org_id)} FROM agent_employees
    WHERE agent_employees.org_id = agent_actions.org_id AND agent_employees.id = agent_actions.agent_employee_id)`;
}

function approvalColumns(ctx: HumanToolContext) {
  return { ...getTableColumns(agentActions), employee_state: proposingEmployeeState(ctx) };
}

/**
 * The reader of `content_visible` (D-003, lib/module-action-visibility.ts).
 * These reads are reviewer-gated, the gate's room check included, so the rule
 * redacts nothing for a reviewer; it keeps every action read on the one rule.
 */
const contentViewer = (ctx: HumanToolContext) => ({ id: ctx.user_id, org_id: ctx.org_id, role: ctx.role });

async function ownApproval(
  ctx: HumanToolContext,
  actionId: string,
  access: 'read' | 'write' | 'approve' = 'read',
) {
  const reviewer = await approvalReviewerSql(ctx, access);
  if (!reviewer) return null;
  const [row] = await db.select(approvalColumns(ctx)).from(agentActions).where(and(
    eq(agentActions.id, actionId),
    eq(agentActions.org_id, ctx.org_id),
    reviewer,
  )).limit(1);
  return row ?? null;
}

/**
 * Decides the action through the web's approve or reject function, as the
 * connected user with their current role. MCP carries no web session, so the
 * approvals that need one are refused as they would be without it on the web.
 */
async function decideAsWebReviewer(
  decision: 'approve' | 'reject',
  ctx: HumanToolContext,
  actionId: string,
  reason?: string,
  taskChangeMark?: unknown,
): Promise<ToolResult> {
  const [membership] = await db.select({ role: orgMembers.role }).from(orgMembers).where(and(
    eq(orgMembers.org_id, ctx.org_id), eq(orgMembers.user_id, ctx.user_id), eq(orgMembers.is_active, true),
  )).limit(1);
  if (!membership) return errorResult('Approval not found');
  const { approveActionAsReviewer, rejectActionAsReviewer } = await import('../../../../routes/agent.js');
  const c = new Context(new Request(`http://deft.mcp/actions/${encodeURIComponent(actionId)}/${decision}`, { method: 'POST' }));
  const reviewer = { id: ctx.user_id, org_id: ctx.org_id, role: membership.role };
  let response: Response;
  try {
    response = decision === 'approve'
      ? await approveActionAsReviewer(c, reviewer, actionId, taskChangeMark)
      : await rejectActionAsReviewer(c, reviewer, actionId, reason);
  } catch (error) {
    // As the web's error boundary: the failure is logged, never returned.
    console.error('[mcp-human] approval decision failed');
    return errorResult('INTERNAL_ERROR: The approval request failed');
  }
  const body = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) {
    const { code, error, ...rest } = body;
    const retryAfter = response.headers.get('Retry-After');
    const details = { ...rest, ...(retryAfter ? { retry_after_seconds: Number(retryAfter) } : {}) };
    return errorResult(`${typeof code === 'string' ? code : 'ERROR'}: ${typeof error === 'string' ? error : 'Approval failed'}${
      Object.keys(details).length > 0 ? ` ${JSON.stringify(details)}` : ''}`);
  }
  if (decision === 'approve' && body.status === 'failed') {
    // Approved, but the action failed for good: an error, with the
    // structured outcome kept in the content.
    return textResult(body, true);
  }
  if (decision === 'approve' && body.status === 'pending' && body.retryable === true) {
    return textResult({
      ...body,
      message: body.approve_again === false
        ? 'The action did not complete. It is still pending, but approving it again would not change that. It can be rejected.'
        : 'The action did not complete. It is still pending and can be approved again.',
    });
  }
  // The web's ordinary path answers without a status; MCP callers always get one.
  return textResult({ status: decision === 'approve' ? 'approved' : 'rejected', ...body });
}

/**
 * An answer is stored for replay only once the action itself is settled:
 * rejected, expired, or approved with its execution recorded. An answer given
 * while the action still runs (or may reopen) is never stored.
 */
async function isSettledDecision(orgId: string, actionId: string): Promise<boolean> {
  const [row] = await db.select({ approval_status: agentActions.approval_status, executed_at: agentActions.executed_at })
    .from(agentActions).where(and(eq(agentActions.id, actionId), eq(agentActions.org_id, orgId))).limit(1);
  if (!row) return false;
  return row.approval_status === 'rejected' || row.approval_status === 'expired'
    || (row.approval_status === 'approved' && row.executed_at !== null);
}

/**
 * Runs an approval decision for the connected user: checked before any stored
 * result is replayed, a stored result answers only the same action, and the
 * check runs again before anything is returned.
 */
async function decideApproval(
  toolName: 'approval_approve' | 'approval_reject',
  args: Record<string, unknown>,
  ctx: HumanToolContext,
  decide: (actionId: string) => Promise<ToolResult>,
): Promise<ToolResult> {
  const actionId = args.action_id as string;
  const access = toolName === 'approval_approve' ? 'approve' : 'write';
  try {
    if (!(await ownApproval(ctx, actionId, access))) return errorResult('Approval not found');
    // Results are stored under the web-decision binding only; earlier stored
    // answers for the action are not replayed. An answer that says the
    // decision is still running is never stored, whatever the action's state.
    const result = await withIdempotency(toolName, args, ctx, () => decide(actionId), {
      bind: `web-decision:${actionId}`,
      store: async (answer) => !isExecutingAnswer(answer) && await isSettledDecision(ctx.org_id, actionId),
    });
    if (!(await ownApproval(ctx, actionId, access))) return errorResult('Approval not found');
    return result;
  } catch (error) {
    // As the web's error boundary: the failure is logged, never returned.
    console.error('[mcp-human] approval decision failed');
    return errorResult('INTERNAL_ERROR: The approval request failed');
  }
}

/** True for an answer that only says the decision is still running. */
export function isExecutingAnswer(answer: ToolResult): boolean {
  try {
    return (JSON.parse(answer.content[0]?.text ?? '{}') as { status?: unknown }).status === 'executing';
  } catch {
    return false;
  }
}

export async function humanApprovalList(args: { status?: string; limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace'); if (scopeError) return scopeError;
  const status = args.status ?? 'pending';
  if (!['pending', 'approved', 'rejected', 'expired', 'all'].includes(status)) return errorResult('status must be pending, approved, rejected, expired, or all');
  const reviewer = await approvalReviewerSql(ctx, 'read');
  if (!reviewer) return textResult([]);
  const rows = await db.select(approvalColumns(ctx)).from(agentActions).where(and(eq(agentActions.org_id, ctx.org_id), reviewer, status === 'all' ? sql`true` : eq(agentActions.approval_status, status as any),
    // Pending approvals are the ones awaiting a person, as on the web.
    status === 'pending' ? inArray(agentActions.approval_tier, ['quick', 'full']) : undefined)).orderBy(desc(agentActions.created_at)).limit(Math.min(Math.max(1, args.limit ?? 50), 100));
  if (status === 'pending' || status === 'all') {
    const pendingIds = rows
      .filter((row) => row.approval_status === 'pending' && row.approval_tier !== 'auto')
      .map((row) => row.id);
    if (pendingIds.length > 0) {
      await ensureFallbackActionApprovers({ id: ctx.user_id, org_id: ctx.org_id }, pendingIds);
    }
  }
  // M7 fix round 3: a document draft's text only for the person who asked (a fallback reviewer sees its size),
  // then D-003's redaction of content the reviewer may not read, which always wins.
  return textResult((await withContentVisible(contentViewer(ctx), rows)).map((row) => ({ ...redactActionContent(documentTextParamsForViewer(row, ctx.user_id)), url: '/inbox?lane=needs_you' })));
}

export async function humanApprovalGet(args: { action_id?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace'); if (scopeError) return scopeError;
  if (!args.action_id) return errorResult('action_id is required');
  const own = await ownApproval(ctx, args.action_id);
  if (own && own.approval_status === 'pending' && own.approval_tier !== 'auto') {
    await ensureFallbackActionApprovers({ id: ctx.user_id, org_id: ctx.org_id }, [own.id]);
  }
  const [row] = await withContentVisible(contentViewer(ctx), own ? [own] : []);
  return row ? textResult({ ...redactActionContent(documentTextParamsForViewer(row, ctx.user_id)), url: '/inbox?lane=needs_you' }) : errorResult('Approval not found');
}

export async function humanApprovalApprove(args: Record<string, unknown>, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireAnyScope(ctx, ['approve:actions', 'write:workspace']); if (scopeError) return scopeError;
  if (typeof args.action_id !== 'string') return errorResult('action_id is required');
  return decideApproval('approval_approve', args, ctx, (actionId) => decideAsWebReviewer('approve', ctx, actionId, undefined, args.task_change_mark));
}

export async function humanApprovalReject(args: Record<string, unknown>, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireAnyScope(ctx, ['approve:actions', 'write:workspace']); if (scopeError) return scopeError;
  if (typeof args.action_id !== 'string') return errorResult('action_id is required');
  return decideApproval('approval_reject', args, ctx, (actionId) => decideAsWebReviewer(
    'reject', ctx, actionId, typeof args.reason === 'string' ? args.reason : undefined,
  ));
}

export const triageTools: HumanToolDescriptor[] = [
  {
    name: 'attention_digest', order: 28, mode: 'read', modeOrder: 15,
    scope: 'read:workspace', scopeOrder: 5,
    handler: humanAttentionDigest,
    schemaOrder: 37,
    schema: () => ({
      name: 'attention_digest',
      title: 'Get My Deft Attention Digest',
      description: 'Single-call triage for a connected human: unread messages, mentions, assigned tasks, overdue work, upcoming calendar items, and pending approvals. Use this first for "what needs my attention?" Human personal-MCP read: uses whichever read scopes are granted.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          space_id: { type: 'string', description: 'Optional space id to focus the digest.' },
          space_name: { type: 'string', description: 'Optional space name to focus the digest, such as marketing-launch.' },
          since: { type: 'string', description: 'Optional ISO timestamp lower bound.' },
          include_recent: { type: 'boolean', description: 'Include recent messages when there are no unread messages. Defaults to true.' },
          include_calendar: { type: 'boolean', description: 'Include upcoming calendar events when read:calendar is granted. Defaults to true.' },
          limit: { type: 'integer', minimum: 1, maximum: 50 },
        },
      },
    }),
  },
  {
    name: 'activity_query', order: 54, mode: 'read', modeOrder: 34,
    scope: 'read:workspace', scopeOrder: 10,
    handler: humanActivityQuery,
    schemaOrder: 50,
    schema: () => ({
      name: 'activity_query',
      title: 'Query Deft MCP Activity',
      description: 'Query recent OAuth/Codex MCP activity for the connected human user: tool calls, idempotency results, token events, and grant revocations. Use this to answer "what did my connected AI app do?" Human personal-MCP read: requires read:workspace.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          tool_name: { type: 'string', description: 'Optional tool name filter such as task_create, task_update, message_post, or search.' },
          since: { type: 'string', description: 'Optional ISO timestamp lower bound.' },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
        },
      },
    }),
  },
  {
    name: 'inbox_list', order: 85, mode: 'read', modeOrder: 53,
    scope: 'read:workspace', scopeOrder: 62,
    handler: humanInboxList,
    schemaOrder: 14,
    schema: () => read('inbox_list', 'List Deft Inbox', 'List notifications for the connected user.', { unread_only: { type: 'boolean' }, type: { type: 'string', enum: notificationTypeEnum.enumValues }, limit: limit() }),
  },
  {
    name: 'inbox_get', order: 86, mode: 'read', modeOrder: 54,
    scope: 'read:workspace', scopeOrder: 63,
    handler: humanInboxGet,
    schemaOrder: 15,
    schema: () => read('inbox_get', 'Get Deft Inbox Item', 'Read one notification owned by the connected user.', { notification_id: id('Notification id') }, ['notification_id']),
  },
  {
    name: 'inbox_mark_read', order: 87, mode: 'write', modeOrder: 28,
    scope: 'write:workspace', scopeOrder: 64,
    handler: humanInboxMarkRead,
    schemaOrder: 16,
    schema: () => write('inbox_mark_read', 'Mark Deft Inbox Item Read', 'Mark one owned notification read.', { notification_id: id('Notification id') }, ['notification_id']),
  },
  {
    name: 'inbox_mark_all_read', order: 88, mode: 'write', modeOrder: 29,
    scope: 'write:workspace', scopeOrder: 65,
    handler: humanInboxMarkAllRead,
    schemaOrder: 17,
    schema: () => write('inbox_mark_all_read', 'Mark Deft Inbox Read', 'Mark all unread notifications for the connected user read.'),
  },
  {
    name: 'approval_list', order: 89, mode: 'read', modeOrder: 55,
    scope: 'read:workspace', scopeOrder: 71,
    handler: humanApprovalList,
    schemaOrder: 23,
    schema: () => read('approval_list', 'List Deft Approvals', 'List pending or historical approval actions assigned to the connected user.', { status: { type: 'string', enum: ['pending', 'approved', 'rejected', 'expired', 'all'] }, limit: limit() }),
  },
  {
    name: 'approval_get', order: 90, mode: 'read', modeOrder: 56,
    scope: 'read:workspace', scopeOrder: 72,
    handler: humanApprovalGet,
    schemaOrder: 24,
    schema: () => read('approval_get', 'Get Deft Approval', 'Read one approval assigned to the connected user, including exact action parameters.', { action_id: id('Approval action id') }, ['action_id']),
  },
  {
    name: 'approval_approve', order: 91, mode: 'write', modeOrder: 30,
    scope: ['approve:actions', 'write:workspace'], scopeOrder: 73,
    handler: humanApprovalApprove,
    schemaOrder: 25,
    schema: () => ({ ...write('approval_approve', 'Approve Deft Action', 'Approve and execute one pending action assigned to the connected user through the canonical approval resolver. If the action then fails for good, the result is an error whose content is {"status":"failed","message","error"} (plus "code" for a typed refusal). If it fails in a way that can be retried, the result is not an error: {"status":"pending","retryable":true,"message","error"}; the action did not complete and can be approved again. A bulk import proposed with a personal token is approved in Deft, not here.', { action_id: id('Approval action id'), task_change_mark: { type: 'string', description: 'Only after the reviewer confirms the changes described in TASK_CHANGED, return the mark from that warning.' } }, ['action_id']),
      annotations: { readOnlyHint: false, destructiveHint: true } }),
  },
  {
    name: 'approval_reject', order: 92, mode: 'write', modeOrder: 31,
    scope: ['approve:actions', 'write:workspace'], scopeOrder: 74,
    handler: humanApprovalReject,
    schemaOrder: 26,
    schema: () => write('approval_reject', 'Reject Deft Action', 'Reject one pending action assigned to the connected user.', { action_id: id('Approval action id'), reason: { type: 'string' } }, ['action_id']),
  },
  {
    name: 'attention_list', order: 93, mode: 'read', modeOrder: 57,
    scope: 'read:workspace', scopeOrder: 66,
    handler: humanAttentionList,
    schemaOrder: 18,
    schema: () => read('attention_list', 'List Deft Attention', 'List the connected user\'s durable Needs-you or Updates items with counts and lifecycle state.', { lane: { type: 'string', enum: ['needs_you', 'updates', 'all'] }, state: { type: 'string', enum: ['open', 'all', 'open_unseen', 'open_seen', 'acknowledged', 'snoozed', 'resolved', 'expired', 'superseded'] }, limit: limit() }),
  },
  {
    name: 'attention_get', order: 94, mode: 'read', modeOrder: 58,
    scope: 'read:workspace', scopeOrder: 67,
    handler: humanAttentionGet,
    schemaOrder: 19,
    schema: () => read('attention_get', 'Get Deft Attention Item', 'Read one durable attention item owned by the connected user.', { attention_id: id('Attention item id') }, ['attention_id']),
  },
  {
    name: 'attention_acknowledge', order: 95, mode: 'write', modeOrder: 32,
    scope: 'write:workspace', scopeOrder: 68,
    handler: humanAttentionAcknowledge,
    schemaOrder: 20,
    schema: () => write('attention_acknowledge', 'Acknowledge Deft Attention', 'Accept responsibility for an open item without claiming the underlying work is resolved.', { attention_id: id('Attention item id') }, ['attention_id']),
  },
  {
    name: 'attention_snooze', order: 96, mode: 'write', modeOrder: 33,
    scope: 'write:workspace', scopeOrder: 69,
    handler: humanAttentionSnooze,
    schemaOrder: 21,
    schema: () => write('attention_snooze', 'Snooze Deft Attention', 'Hide an attention item until a future ISO timestamp.', { attention_id: id('Attention item id'), until: iso('Future ISO timestamp') }, ['attention_id', 'until']),
  },
  {
    name: 'attention_resolve', order: 97, mode: 'write', modeOrder: 34,
    scope: 'write:workspace', scopeOrder: 70,
    handler: humanAttentionResolve,
    schemaOrder: 22,
    schema: () => write('attention_resolve', 'Resolve Deft Attention', 'Clear an attention item without mutating its source object.', { attention_id: id('Attention item id'), resolution: { type: 'string' } }, ['attention_id']),
  },
];

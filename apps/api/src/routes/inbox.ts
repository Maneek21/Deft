import { currentlyVisibleNotificationIds, nativeNotificationAccessSql } from '../lib/native-mention-visibility.js';
import { withoutUnverifiableReplyText } from '../lib/reply-notification-text.js';
import { withoutUnreadablePreps } from '../lib/meeting-prep-access.js';
// apps/api/src/routes/inbox.ts
import { Hono } from 'hono';
import { eq, and, desc, sql, lt, inArray, getTableColumns } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { countedMessageSql } from '../lib/thread-turns.js';
import { documentTextParamsForViewer } from '../lib/document-draft-params.js';
import { mentionPreviewTexts, notificationBodyShape } from '../lib/mention-preview-text.js';
import {
  notifications,
  spaces,
  spaceMembers,
  messages,
  agentActions,
  agentEmployees,
} from '@deft/db/schema';
import { ensureFallbackActionApprovers } from '../lib/action-fallback-approvers.js';
import { withContentVisible } from '../lib/action-content.js';
import { redactActionContent } from '../lib/module-action-visibility.js';
import { viewerReviewAuthority } from '../lib/agent-approval-resolver.js';
import { approvalReviewFacts, type ApprovalProposer, type ApprovalReviewFacts } from '../lib/approval-review-facts.js';
import { pendingApprovalSql } from '../lib/pending-approval-audience.js';
import { isVoiceMessageText, VOICE_MESSAGE_PREVIEW } from '../lib/preview-cut.js';
import { asStoredNotificationType, type AnyNotificationType, type NotificationType } from '../lib/notification-types.js';
import { isValidTimestampCursor } from '../lib/timestamp-cursor.js';

export const inboxRoutes = new Hono();

export type InboxItemKind =
  | 'mention'
  | 'dm_unread'
  | 'task_assigned'
  | 'task_updated'
  | 'blocked'
  | 'cross_reference'
  | 'wiki_update'
  | 'system'
  | 'work_capture'
  | 'pending_approval';

export type InboxItem = {
  id: string;
  kind: InboxItemKind;
  title: string;
  body: string | null;
  link: string | null;
  created_at: string;
  read: boolean;
  source: 'notification' | 'dm' | 'approval';
  approval?: {
    action_id: string;
    action: string;
    params: Record<string, unknown>;
    approval_tier: 'auto' | 'quick' | 'full';
    agent_employee_id: string | null;
    employee_name: string | null;
    employee_slug: string | null;
    employee_avatar: string | null;
    /** D-003: params replaced by a placeholder (lib/module-action-visibility.ts). */
    content_redacted?: true;
    /**
     * Whether this viewer may approve or reject it, as the approve and reject
     * routes answer. Absent when only the action's own path can tell.
     */
    viewer_can_approve?: boolean;
    viewer_can_reject?: boolean;
  } & Partial<ApprovalReviewFacts>;
  dm?: { space_id: string; unread_count: number; last_message_preview: string | null };
};

/** Who proposes what. An action nobody is known to have proposed is never put down to Defty. */
function approvalTitle(proposer: ApprovalProposer, employeeName: string | null, action: string): string {
  const who = proposer === 'user' ? 'Workspace user'
    : proposer === 'defty' ? 'Defty'
    : proposer === 'employee' ? employeeName ?? 'Agent'
    : 'An agent';
  return `${who} proposes: ${action}`;
}

/**
 * Every notification type, the labels only upgrade SQL adds included
 * (lib/notification-types.ts): a new label won't compile until it is mapped.
 */
const NOTIF_KIND_MAP: Record<AnyNotificationType, InboxItemKind> = {
  mention: 'mention',
  task_assigned: 'task_assigned',
  task_updated: 'task_updated',
  blocked: 'blocked',
  cross_reference: 'cross_reference',
  wiki_update: 'wiki_update',
  system: 'system',
  task: 'task_updated',
  message: 'mention',
  reminder: 'system',
  huddle_started: 'system',
  workload_imbalance: 'system',
  // Agent suggestions are task/work attention, not background system noise.
  // This includes bundled overdue, stalled, and upcoming-due nudges.
  agent_suggestion: 'task_updated',
  skill_update_available: 'system',
  // A document or drive shared with the reader (F4, F6, F9).
  document_shared: 'system',
  // A comment on a document, and an @-mention in one (S1, S2): both in the Mentions tab.
  document_comment: 'mention',
  document_mention: 'mention',
  // A person's suggested edit (Phase E) and a request for access (B3): both in the Mentions tab.
  document_suggestion: 'mention',
  document_access_request: 'mention',
  // An agent's edit suggestion that expired (B4).
  document_suggestion_expired: 'system',
};

const ATTENTION_INBOX_KINDS = new Set<InboxItemKind>([
  'mention',
  'dm_unread',
  'task_assigned',
  'task_updated',
  'blocked',
  'pending_approval',
]);

const INBOX_KINDS = new Set<InboxItemKind>([
  'mention',
  'dm_unread',
  'task_assigned',
  'task_updated',
  'blocked',
  'cross_reference',
  'wiki_update',
  'system',
  'work_capture',
  'pending_approval',
]);

function parseKindFilter(value: string | undefined): Set<InboxItemKind> | null {
  if (!value) return null;
  const values = value.split(',').map((kind) => kind.trim()).filter(Boolean);
  if (values.length === 0 || values.some((kind) => !INBOX_KINDS.has(kind as InboxItemKind))) {
    return new Set();
  }
  return new Set(values as InboxItemKind[]);
}

/** The stored notification types of `kinds` (every type when null), for filtering `notifications.type`. */
function notificationTypesForKinds(kinds: Set<InboxItemKind> | null): NotificationType[] {
  return (Object.entries(NOTIF_KIND_MAP) as Array<[AnyNotificationType, InboxItemKind]>)
    .filter(([, kind]) => !kinds || kinds.has(kind))
    .map(([type]) => asStoredNotificationType(type));
}

type InboxSource = InboxItem['source'];
type InboxCursor =
  | { kind: 'plain'; before: Date }
  | { kind: 'composite'; at: string; source: InboxSource; id: string };

const INBOX_SOURCE_PREFIX: Record<InboxSource, string> = {
  notification: 'notif:',
  dm: 'dm:',
  approval: 'approval:',
};

function parseInboxCursor(raw: string): InboxCursor | null {
  if (!raw.includes('|')) {
    const before = new Date(raw);
    return Number.isNaN(before.getTime()) ? null : { kind: 'plain', before };
  }
  const parts = raw.split('|');
  if (parts.length !== 3) return null;
  const [at, source, id] = parts as [string, string, string];
  if (!isValidTimestampCursor(at)) return null;
  if (source !== 'notification' && source !== 'dm' && source !== 'approval') return null;
  const prefix = INBOX_SOURCE_PREFIX[source];
  if (!id.startsWith(prefix) || !/^[A-Za-z0-9_.:-]{1,256}$/.test(id.slice(prefix.length))) return null;
  return { kind: 'composite', at, source, id };
}

function descText(a: string, b: string): number {
  return a > b ? -1 : a < b ? 1 : 0;
}

function compareInboxKey(
  a: { at: string; source: InboxSource; id: string },
  b: { at: string; source: InboxSource; id: string },
): number {
  return descText(a.at, b.at) || descText(a.source, b.source) || descText(a.id, b.id);
}

function notificationCursorSql(cursor: InboxCursor | null) {
  if (!cursor) return sql`TRUE`;
  if (cursor.kind === 'plain') return lt(notifications.created_at, cursor.before);
  if (cursor.source !== 'notification') return sql`${notifications.created_at} < ${cursor.at}::timestamp`;
  const rawId = cursor.id.slice(INBOX_SOURCE_PREFIX.notification.length);
  return sql`(${notifications.created_at}, ${notifications.id} COLLATE "C") < (${cursor.at}::timestamp, ${rawId}::text COLLATE "C")`;
}

function isAfterInboxCursor(item: InboxItem, at: string, cursor: InboxCursor | null): boolean {
  if (!cursor) return true;
  if (cursor.kind === 'plain') return new Date(item.created_at).getTime() < cursor.before.getTime();
  return compareInboxKey({ at, source: item.source, id: item.id }, cursor) > 0;
}

inboxRoutes.get('/', async (c) => {
  try {
    const user = c.get('user') as { id: string; org_id: string; role?: string };
    const limit = Math.min(parseInt(c.req.query('limit') ?? '50', 10) || 50, 100);
    const cursor = c.req.query('cursor');
    const parsedCursor = cursor ? parseInboxCursor(cursor) : null;
    if (cursor && !parsedCursor) {
      return c.json({ error: 'Invalid cursor', code: 'VALIDATION_ERROR' }, 400);
    }
    const parsedKinds = parseKindFilter(c.req.query('kind'));
    const requestedKinds = parsedKinds ?? ATTENTION_INBOX_KINDS;
    const countOnly = c.req.query('count_only') === '1';
    const includeRead = c.req.query('include_read') === '1';

    if (requestedKinds && requestedKinds.size === 0) {
      return c.json({ error: 'Invalid inbox kind', code: 'VALIDATION_ERROR' }, 400);
    }

    const wantsKind = (kind: InboxItemKind) => requestedKinds.has(kind);
    const notificationTypes = notificationTypesForKinds(requestedKinds);

    const notificationWhere = and(
      eq(notifications.user_id, user.id),
      eq(notifications.org_id, user.org_id),
          nativeNotificationAccessSql(user.id, sql`${notifications.metadata}`, sql`${notifications.org_id}`),
      includeRead ? sql`TRUE` : eq(notifications.is_read, false),
      notificationTypes.length > 0 ? inArray(notifications.type, notificationTypes) : sql`FALSE`,
      notificationCursorSql(parsedCursor),
    );
    const unreadNotificationWhere = and(
      eq(notifications.user_id, user.id),
      eq(notifications.org_id, user.org_id),
          nativeNotificationAccessSql(user.id, sql`${notifications.metadata}`, sql`${notifications.org_id}`),
      eq(notifications.is_read, false),
      notificationTypes.length > 0 ? inArray(notifications.type, notificationTypes) : sql`FALSE`,
    );

    const notifRows = countOnly || notificationTypes.length === 0
      ? []
      : await db.select({
        ...getTableColumns(notifications),
        exact_at: sql<string>`to_char(${notifications.created_at}, 'YYYY-MM-DD"T"HH24:MI:SS.US')`,
      })
        .from(notifications)
        .where(notificationWhere)
        .orderBy(desc(notifications.created_at), sql`${notifications.id} COLLATE "C" DESC`)
        .limit(limit);

    const [notificationCountRow] = notificationTypes.length === 0
      ? [{ count: 0 }]
      : await db.select({ count: sql<number>`count(*)::int` })
        .from(notifications)
        .where(unreadNotificationWhere);
    const unreadNotificationCount = Number(notificationCountRow?.count ?? 0);

    const exactAtById = new Map<string, string>(notifRows.map((n) => [`notif:${n.id}`, n.exact_at]));
    const notifItems: InboxItem[] = (await withoutUnreadablePreps(notifRows)).map(withoutUnverifiableReplyText).map((n) => ({
      id: `notif:${n.id}`,
      kind: NOTIF_KIND_MAP[n.type] ?? 'system',
      title: n.title,
      body: n.body ?? null,
      link: n.link ?? null,
      created_at: (n.created_at instanceof Date ? n.created_at : new Date(n.created_at as unknown as string)).toISOString(),
      read: n.is_read,
      source: 'notification',
    }));

    // One statement for every DM. Compare the room marker in PostgreSQL to
    // preserve microseconds and return previews for rooms with unread messages.
    const incoming = and(
      eq(messages.org_id, user.org_id),
      eq(messages.space_id, spaceMembers.space_id),
      sql`${messages.user_id} <> ${user.id}`,
      countedMessageSql(),
    );
    const unread = db.select({
      count: sql<number>`count(*)::int`.as('unread_count'),
      latest: sql<Date>`MAX(${messages.created_at})`.mapWith(messages.created_at).as('latest_at'),
      exact: sql<string>`to_char(MAX(${messages.created_at}), 'YYYY-MM-DD"T"HH24:MI:SS.US')`.as('exact_at'),
    }).from(messages).where(and(
      incoming,
      sql`${messages.created_at} > COALESCE(${spaceMembers.last_read_at}, 'epoch'::timestamp)`,
    )).as('unread');
    const last = db.select({ content: messages.content }).from(messages)
      .where(incoming).orderBy(desc(messages.created_at), desc(messages.id)).limit(1).as('last_incoming');
    const dmSpaces = !wantsKind('dm_unread') ? [] : await db.select({
      space_id: spaceMembers.space_id,
      space_name: spaces.name,
      count: unread.count,
      latest: unread.latest,
      exact: unread.exact,
      preview: last.content,
    })
      .from(spaceMembers)
      .innerJoin(spaces, eq(spaceMembers.space_id, spaces.id))
      .innerJoinLateral(unread, sql`${unread.count} > 0`)
      .innerJoinLateral(last, sql`true`)
      .where(and(
        eq(spaceMembers.user_id, user.id),
        eq(spaces.org_id, user.org_id),
        eq(spaces.is_archived, false),
        sql`${spaces.type} IN ('dm','group_dm')`,
      ));

    const dmItems: InboxItem[] = [];
    for (const s of dmSpaces) {
      const count = s.count;
      const preview = s.preview !== null && isVoiceMessageText(s.preview) ? VOICE_MESSAGE_PREVIEW : s.preview;
      exactAtById.set(`dm:${s.space_id}`, s.exact);
      dmItems.push({
        id: `dm:${s.space_id}`,
        kind: 'dm_unread',
        title: `${count} unread message${count === 1 ? '' : 's'} in ${s.space_name ?? 'DM'}`,
        body: preview,
        link: `/chat?space=${s.space_id}`,
        created_at: s.latest.toISOString(),
        read: false,
        source: 'dm',
        dm: { space_id: s.space_id, unread_count: count, last_message_preview: preview },
      });
    }

    const wantsApprovals = wantsKind('pending_approval') || wantsKind('work_capture');
    const approvalWhere = pendingApprovalSql(user);
    // A count needs no rows: the same approvals, counted by kind (see approvalKind).
    const [approvalCounts] = !(countOnly && wantsApprovals) ? [] : await db.select({
      captures: sql<number>`count(*) FILTER (WHERE ${agentActions.source} = 'defty_capture')::int`,
      others: sql<number>`count(*) FILTER (WHERE ${agentActions.source} IS DISTINCT FROM 'defty_capture')::int`,
    }).from(agentActions).where(approvalWhere);
    const rawApprovalRows = !wantsApprovals || countOnly ? [] : await db.select({
      id: agentActions.id,
      user_id: agentActions.user_id,
      action: agentActions.action,
      params: agentActions.params,
      action_source: agentActions.source,
      approval_tier: agentActions.approval_tier,
      created_at: agentActions.created_at,
      exact_at: sql<string>`to_char(${agentActions.created_at}, 'YYYY-MM-DD"T"HH24:MI:SS.US')`,
      agent_employee_id: agentActions.agent_employee_id,
      employee_name: agentEmployees.name,
      employee_slug: agentEmployees.slug,
      employee_avatar: agentEmployees.avatar_url,
    })
      .from(agentActions)
      .leftJoin(agentEmployees, and(
        eq(agentActions.agent_employee_id, agentEmployees.id),
        eq(agentEmployees.org_id, user.org_id),
      ))
      .where(approvalWhere)
      .orderBy(desc(agentActions.created_at), sql`${agentActions.id} COLLATE "C" DESC`);

    const approvalKind = (r: { action_source: string | null }): InboxItemKind =>
      r.action_source === 'defty_capture' ? 'work_capture' : 'pending_approval';
    const wantedApprovalRows = rawApprovalRows.filter((r) => wantsKind(approvalKind(r)));
    // The count covers every approval; the list is the page before the cursor.
    const rawApprovalById = new Map(wantedApprovalRows.map((r) => [r.id, r]));
    const approvalItems = wantedApprovalRows.map<InboxItem>((r) => {
      const isCapture = r.action_source === 'defty_capture';
      exactAtById.set(`approval:${r.id}`, r.exact_at);
      return {
        id: `approval:${r.id}`,
        kind: isCapture ? 'work_capture' : 'pending_approval',
        title: approvalTitle('unknown', null, r.action), // who proposed it is added to this page's approvals, below
        body: null,
        link: `/inbox?tab=${isCapture ? 'captures' : 'approvals'}&action=${r.id}`,
        created_at: (r.created_at instanceof Date ? r.created_at : new Date(r.created_at as unknown as string)).toISOString(),
        read: false,
        source: 'approval',
        approval: {
          action_id: r.id,
          action: r.action,
          params: {},
          approval_tier: r.approval_tier as 'auto' | 'quick' | 'full',
          agent_employee_id: null,
          employee_name: null,
          employee_slug: null,
          employee_avatar: null,
        },
      };
    }).filter((item) => isAfterInboxCursor(item, exactAtById.get(item.id)!, parsedCursor));

    // Like the approvals: all are counted, and listed are those of the page before the cursor.
    const listedDmItems = dmItems.filter((item) => isAfterInboxCursor(item, exactAtById.get(item.id)!, parsedCursor));
    const all = [...notifItems, ...listedDmItems, ...approvalItems]
      .sort((a, b) => compareInboxKey(
        { at: exactAtById.get(a.id)!, source: a.source, id: a.id },
        { at: exactAtById.get(b.id)!, source: b.source, id: b.id },
      ));

    const approvalCount = !countOnly ? wantedApprovalRows.length
      : (wantsKind('work_capture') ? Number(approvalCounts?.captures ?? 0) : 0)
        + (wantsKind('pending_approval') ? Number(approvalCounts?.others ?? 0) : 0);
    const unreadCount = unreadNotificationCount + dmItems.length + approvalCount;

    if (countOnly) {
      return c.json({ unread_count: unreadCount });
    }

    const items = all.slice(0, limit);
    // Assign fallback approvers and read content visibility only for the approvals in this page.
    const pageApprovals = items.flatMap((item) => item.approval ? [item.approval] : []);
    const pageApprovalRows = pageApprovals
      .map((approval) => rawApprovalById.get(approval.action_id))
      .filter((row): row is NonNullable<typeof row> => Boolean(row));
    if (pageApprovalRows.length > 0) {
      await ensureFallbackActionApprovers(user, pageApprovalRows.map((row) => row.id));
      const visibleApprovals = (await withContentVisible(user, pageApprovalRows)).map((r) =>
        // D-003 last, so it always wins, as on the other lists.
        redactActionContent(documentTextParamsForViewer(r, user.id)));
      const visibleById = new Map(visibleApprovals.map((row) => [row.id, row]));
      for (const approval of pageApprovals) {
        const shown = visibleById.get(approval.action_id);
        if (!shown) continue;
        approval.params = (shown.params ?? {}) as Record<string, unknown>;
        approval.agent_employee_id = shown.agent_employee_id;
        approval.employee_name = shown.employee_name;
        approval.employee_slug = shown.employee_slug;
        approval.employee_avatar = shown.employee_avatar;
        if (shown.content_redacted) approval.content_redacted = true;
      }
    }
    // Review flags only for the approvals in this page; `viewer_can_approve`
    // is absent when only the App Run approval path can tell.
    const reviewAuthority = await viewerReviewAuthority(user, pageApprovals.map((approval) => approval.action_id));
    const facts = await approvalReviewFacts(user, pageApprovals.map((approval) => approval.action_id));
    for (const approval of pageApprovals) Object.assign(approval, facts.get(approval.action_id), reviewAuthority.get(approval.action_id));
    for (const item of items) {
      if (item.approval) item.title = approvalTitle(item.approval.proposer ?? 'unknown', item.approval.employee_name, item.approval.action);
    }
    const lastItem = items[items.length - 1];
    // Recheck the page's notifications last, after the other queries above.
    const pageNotificationIds = items.flatMap((item) => item.source === 'notification' ? [item.id.slice('notif:'.length)] : []);
    const stillVisible = await currentlyVisibleNotificationIds(user, pageNotificationIds);
    const visibleItems = items.filter((item) => item.source !== 'notification' || stillVisible.has(item.id.slice('notif:'.length)));
    const lastVisible = visibleItems[visibleItems.length - 1];
    const nextCursor = items.length === limit && lastItem
      ? (lastVisible ? `${exactAtById.get(lastVisible.id)!}|${lastVisible.source}|${lastVisible.id}` : lastItem.created_at)
      : null;
    // A mention stored as `[[deft:kind:id]]` in a notification's body or a DM's
    // last message is shown as the name this reader may be told, or its kind.
    // A notification's body is HTML (a mention's at most 200 characters as shown); a DM's preview is as before.
    const bodies = await mentionPreviewTexts({ orgId: user.org_id, userId: user.id }, visibleItems.map((item) => item.body), undefined,
      visibleItems.map((item) => (item.source === 'notification' ? notificationBodyShape(item.kind === 'mention') : undefined)));

    return c.json({
      items: visibleItems.map((item, at) => {
        const body = bodies[at] ?? null;
        return item.dm ? { ...item, body, dm: { ...item.dm, last_message_preview: body } } : { ...item, body };
      }),
      unread_count: unreadCount,
      has_more: nextCursor !== null,
      next_cursor: nextCursor,
    });
  } catch (err) {
    console.error('Failed to fetch inbox:');
    return c.json({ error: 'Failed to fetch inbox', code: 'INTERNAL_ERROR' }, 500);
  }
});

inboxRoutes.post('/read', async (c) => {
  try {
    const user = c.get('user') as { id: string; org_id: string };
    const body = await c.req.json().catch(() => ({})) as { ids?: string[]; all?: boolean; kinds?: unknown };

    if (body.all) {
      const requestedKinds = Array.isArray(body.kinds)
        ? new Set(body.kinds.filter((kind): kind is InboxItemKind => typeof kind === 'string' && INBOX_KINDS.has(kind as InboxItemKind)))
        : ATTENTION_INBOX_KINDS;
      const notificationTypes = notificationTypesForKinds(requestedKinds);
      if (notificationTypes.length === 0) {
        return c.json({ success: true, updated: 0 });
      }
      const updated = await db.update(notifications)
        .set({ is_read: true })
        .where(and(
          eq(notifications.user_id, user.id),
          eq(notifications.org_id, user.org_id),
          nativeNotificationAccessSql(user.id, sql`${notifications.metadata}`, sql`${notifications.org_id}`),
          eq(notifications.is_read, false),
          inArray(notifications.type, notificationTypes),
        ))
        .returning({ id: notifications.id });
      return c.json({ success: true, updated: updated.length });
    }

    // Filter for valid string ids before parsing — clients (or attackers)
    // may send non-string entries (numbers, null, etc.) which would crash
    // the .startsWith call without a typeof guard.
    const notifIds = (Array.isArray(body.ids) ? body.ids : [])
      .filter((id): id is string => typeof id === 'string' && id.startsWith('notif:'))
      .map((id) => id.slice('notif:'.length));

    if (notifIds.length === 0) {
      return c.json({ success: true, updated: 0 });
    }

    const updated = await db.update(notifications)
      .set({ is_read: true })
      .where(and(
        inArray(notifications.id, notifIds),
        eq(notifications.user_id, user.id),
        eq(notifications.org_id, user.org_id),
          nativeNotificationAccessSql(user.id, sql`${notifications.metadata}`, sql`${notifications.org_id}`),
      ))
      .returning({ id: notifications.id });

    return c.json({ success: true, updated: updated.length });
  } catch (err) {
    console.error('Failed to mark inbox read:');
    return c.json({ error: 'Failed to mark read', code: 'INTERNAL_ERROR' }, 500);
  }
});

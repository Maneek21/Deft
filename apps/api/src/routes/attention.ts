import { agentActionReceipts } from '../lib/agent-action-receipts.js';
import { viewerReviewAuthority } from '../lib/agent-approval-resolver.js';
import { approvalReviewFacts } from '../lib/approval-review-facts.js';
import { Hono } from 'hono';
import { and, desc, eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { ensureFallbackActionApprovers } from '../lib/action-fallback-approvers.js';
import { withContentVisible } from '../lib/action-content.js';
import { redactActionContent } from '../lib/module-action-visibility.js';
import {
  agentActions,
  agentEmployees,
  attentionEvents,
  attentionItems,
} from '@deft/db/schema';
import { db } from '../lib/db.js';
import { documentTextParamsForViewer } from '../lib/document-draft-params.js';
import { readReviewGateScope } from '../lib/agent-action-review-gate.js';
import {
  currentApprovalRecipientSql,
  ensureAttentionBackfillForBadge,
  ensureAttentionBackfillForUser,
  lockedAttentionIdsSql,
  filterVisibleAttentionItems,
  projectAttentionItem,
  projectAttentionItemsForReader,
  withReaderDraftItemBodies,
  recordAttentionFeedback,
  transitionAttentionItem,
  readAttentionWithSourceTypes,
  visibleAttentionCondition,
  writeAttentionWithSourceTypes,
  type AttentionLane,
  type AttentionState,
} from '../lib/attention.js';
import { guestMeetings } from '../lib/event-replies.js';

export const attentionRoutes = new Hono();

const OPEN_STATES: AttentionState[] = ['open_unseen', 'open_seen', 'acknowledged'];
const ATTENTION_LANES = ['needs_you', 'updates'] as const satisfies readonly AttentionLane[];
const markAllSeenSchema = z.strictObject({
  lane: z.enum(ATTENTION_LANES).nullable().optional(),
});
/** Events per insert in mark-all-seen (eight parameters each, at most 65,535 per statement). */
export const MARK_ALL_SEEN_EVENT_BATCH = 1_000;
const ALL_STATES: AttentionState[] = [
  ...OPEN_STATES,
  'snoozed',
  'resolved',
  'expired',
  'superseded',
];

/**
 * Where a page walk stands: after the row at `position` (null: from the start),
 * and how many times in a row that same position was handed back because every
 * row of the page after it was dropped by the final check (see the page route).
 */
type PageCursor = { position: { at: string; id: string } | null; retry: number };

const CURSOR_AT = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})?$/i;

function parseCursorAt(value: string): string | null {
  const match = CURSOR_AT.exec(value);
  if (!match) return null;
  const [, whole, fraction = '', zone = 'Z'] = match;
  // Reject invalid calendar dates before applying an optional legacy offset.
  const wall = new Date(`${whole}Z`);
  if (Number.isNaN(wall.getTime()) || wall.getUTCFullYear() === 0 || wall.toISOString().slice(0, 19) !== whole) return null;
  const utc = zone === 'Z' ? wall : new Date(`${whole}${zone}`);
  if (Number.isNaN(utc.getTime()) || utc.getUTCFullYear() < 1 || utc.getUTCFullYear() > 9999) return null;
  // Date drops fractions below a millisecond. Keep the full fraction separately.
  return `${utc.toISOString().slice(0, 19)}.${fraction.padEnd(6, '0')}`;
}

/** Preserve exact-millisecond ISO formatting while carrying microseconds when present. */
function formatCursorAt(at: string): string {
  return at.endsWith('000') ? `${at.slice(0, -3)}Z` : `${at}Z`;
}

function encodeCursor(item: { cursor_at: string; id: string }): string {
  return Buffer.from(JSON.stringify({ at: formatCursorAt(item.cursor_at), id: item.id })).toString('base64url');
}

/** The same position again with the next retry count, so the cursor differs from the one asked with. */
function encodeRetryCursor(cursor: PageCursor): string {
  const { position, retry } = cursor;
  return Buffer.from(JSON.stringify(position
    ? { at: formatCursorAt(position.at), id: position.id, retry: retry + 1 }
    : { retry: retry + 1 })).toString('base64url');
}

function decodeCursor(value: string): PageCursor | null {
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as { at?: unknown; id?: unknown; retry?: unknown } | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const retry = parsed.retry ?? 0;
    if (typeof retry !== 'number' || !Number.isSafeInteger(retry) || retry < 0) return null;
    if (parsed.at === undefined && parsed.id === undefined) return retry > 0 ? { position: null, retry } : null;
    const at = typeof parsed.at === 'string' ? parseCursorAt(parsed.at) : null;
    if (!at || typeof parsed.id !== 'string' || parsed.id.includes('\u0000')) return null;
    return { position: { at, id: parsed.id }, retry };
  } catch {
    return null;
  }
}

function parseLane(value: string | undefined): AttentionLane | null {
  if (!value) return null;
  return value === 'needs_you' || value === 'updates' ? value : null;
}

function parseStates(value: string | undefined): AttentionState[] | null {
  if (!value || value === 'open') return OPEN_STATES;
  if (value === 'all') return ALL_STATES;
  const states = value.split(',').map((state) => state.trim()) as AttentionState[];
  if (states.length === 0 || states.some((state) => !ALL_STATES.includes(state))) return null;
  return states;
}

async function hasVisibleItem(orgId: string, userId: string, itemId: string) {
  const itemWhere = and(
    eq(attentionItems.id, itemId),
    eq(attentionItems.org_id, orgId),
    eq(attentionItems.user_id, userId),
  );
  const [item] = await readAttentionWithSourceTypes(itemWhere, (tx, sourceTypes) => tx
    .select({ id: attentionItems.id })
    .from(attentionItems)
    .where(and(itemWhere, visibleAttentionCondition(userId, sourceTypes)))
    .limit(1));
  return Boolean(item);
}

/**
 * Attach each agent-action item's approval for the viewer. An item whose
 * action the viewer cannot review now (under the current role) is dropped, so neither its params nor its summary are served.
 */
async function hydrateApprovals(
  viewer: { id: string; org_id: string; role?: string },
  storedRows: Array<typeof attentionItems.$inferSelect>,
) {
  const actionIds = storedRows
    .filter((item) => item.source_type === 'agent_action')
    .map((item) => item.source_id);
  if (actionIds.length === 0) return storedRows.map((item) => ({ ...projectAttentionItem(item), approval: null }));

  const theseActions = and(inArray(agentActions.id, actionIds), eq(agentActions.org_id, viewer.org_id));
  // The review gate planned only for the kinds of these actions, read on the
  // snapshot it runs on (lib/agent-action-review-gate.ts, ReviewGateScope).
  const rawActions = await db.transaction(async (tx) => tx
    .select({
      id: agentActions.id,
      user_id: agentActions.user_id,
      action: agentActions.action,
      source: agentActions.source,
      has_receipt: sql<boolean>`EXISTS (SELECT 1 FROM action_receipts r WHERE r.action_id = ${agentActions.id})`,
      params: agentActions.params,
      approval_tier: agentActions.approval_tier,
      approval_status: agentActions.approval_status,
      result: agentActions.result,
      error: agentActions.error,
      agent_employee_id: agentActions.agent_employee_id,
      employee_name: agentEmployees.name,
      employee_slug: agentEmployees.slug,
      employee_avatar: agentEmployees.avatar_url,
    })
    .from(agentActions)
    .leftJoin(agentEmployees, eq(agentEmployees.id, agentActions.agent_employee_id))
    .where(and(
      theseActions,
      currentApprovalRecipientSql(viewer.id, await readReviewGateScope(tx, sql`FROM ${agentActions} WHERE ${theseActions}`)),
    )), { isolationLevel: 'repeatable read', accessMode: 'read only' });
  const pendingFallbackIds = rawActions
    .filter((action) => action.approval_status === 'pending' && action.approval_tier !== 'auto')
    .map((action) => action.id);
  if (pendingFallbackIds.length > 0) {
    await ensureFallbackActionApprovers(viewer, pendingFallbackIds);
  }
  const actions = (await withContentVisible(viewer, rawActions)).map((action) =>
      // D-003 last, so it always wins, as on the other lists.
      redactActionContent(documentTextParamsForViewer(action, viewer.id)));
  // Whether this viewer may approve or reject, as the approve and reject routes
  // answer; `viewer_can_approve` is absent when only the App Run approval path
  // can tell. The ids keep the page's order.
  const visible = new Set(actions.map((action) => action.id));
  const visibleIds = actionIds.filter((id) => visible.has(id));
  const reviewAuthority = await viewerReviewAuthority(viewer, visibleIds);
  const facts = await approvalReviewFacts(viewer, visibleIds);
  // What was decided says who did it, to what and when, as the same line does in its room.
  const receipts = await agentActionReceipts(viewer, actions.filter((action) => action.approval_status !== 'pending').map((action) => action.id));
  const byId = new Map(actions.map((action) => {
    const { user_id: _requester, ...shown } = action;
    return [action.id, { ...shown, ...facts.get(action.id), ...reviewAuthority.get(action.id), receipt: receipts.get(action.id) ?? null }] as const;
  }));
  // The words of a request only for whom its card is told in full; a draft's item body only for its requester
  // (M7 fix round 5, an item raised before says it too).
  const rows = await withReaderDraftItemBodies(storedRows.filter((item) => item.source_type !== 'agent_action' || byId.has(item.source_id)),
    new Set(actions.flatMap((action) => (action.content_redacted ? [] : [action.id]))));
  return rows.map((item) => ({
    ...projectAttentionItem(item),
    approval: item.source_type === 'agent_action' ? byId.get(item.source_id) ?? null : null,
  }));
}

/** The requests whose card tells the viewer what they hold: their items' words follow the card, so nothing is asked twice. */
const toldByCard = (items: ReadonlyArray<{ approval: { id: string; content_redacted?: boolean } | null }>) =>
  new Set(items.flatMap(({ approval }) => (approval && !approval.content_redacted ? [approval.id] : [])));

/** A guest's own notices with the way into the meeting (lib/event-replies.ts): only in what they read here, never in a live update or a browser alert. */
async function withGuestMeetings<T extends { id: string; kind: string; source_type: string; source_id: string }>(viewer: { id: string; org_id: string }, items: T[]) {
  const meetings = await guestMeetings({ orgId: viewer.org_id, userId: viewer.id }, items);
  return items.map((item) => (meetings.has(item.id) ? { ...item, meeting: meetings.get(item.id) } : item));
}

attentionRoutes.get('/', async (c) => {
  const user = c.get('user') as { id: string; org_id: string; role: string };
  const laneParam = c.req.query('lane');
  const lane = parseLane(laneParam);
  if (laneParam && !lane) return c.json({ error: 'Invalid attention lane', code: 'VALIDATION_ERROR' }, 400);
  const states = parseStates(c.req.query('state'));
  if (!states) return c.json({ error: 'Invalid attention state', code: 'VALIDATION_ERROR' }, 400);
  const limit = Math.min(Math.max(Number.parseInt(c.req.query('limit') ?? '50', 10) || 50, 1), 100);
  const cursorValue = c.req.query('cursor');
  const cursor: PageCursor | null = cursorValue ? decodeCursor(cursorValue) : { position: null, retry: 0 };
  if (!cursor) return c.json({ error: 'Invalid cursor', code: 'VALIDATION_ERROR' }, 400);
  const position = cursor.position;

  // The badge wants its lane's two numbers alone (use-inbox-count.ts): the same count, without the page, its approvals
  // and the other lane, and the back-fill at most once a minute. Without a lane, both lanes are counted. It stays on
  // this path because the back-fill writes, which a paused start refuses here.
  const viewer = { orgId: user.org_id, userId: user.id, role: user.role };
  if (c.req.query('count_only') === '1') {
    await ensureAttentionBackfillForBadge(viewer);
    return c.json({ counts: await readOpenCounts(user.org_id, user.id, lane) });
  }
  await ensureAttentionBackfillForUser(viewer);

  // The page and the counts below each read their items' source types on
  // their own snapshot, so their visibility condition plans only those
  // types' rules (lib/attention.ts, readAttentionWithSourceTypes).
  const pageWhere = and(
    eq(attentionItems.org_id, user.org_id),
    eq(attentionItems.user_id, user.id),
    lane ? eq(attentionItems.lane, lane) : sql`true`,
    inArray(attentionItems.state, states),
    position
      ? sql`(${attentionItems.last_event_at}, ${attentionItems.id}) < (${position.at}::timestamp, ${position.id})`
      : sql`true`,
  );
  // Both queries use the same table name, including the sorted subquery.
  const pageColumns = {
    ...getTableColumns(attentionItems),
    cursor_at: sql<string>`to_char(${attentionItems.last_event_at}, 'YYYY-MM-DD"T"HH24:MI:SS.US')`,
  };
  const rows = await readAttentionWithSourceTypes(pageWhere, (tx, sourceTypes) => {
    if (lane) {
      // A lane's index gives the page's order: the rule runs on its rows in that order until the page is full.
      return tx
        .select(pageColumns)
        .from(attentionItems)
        .where(and(pageWhere, visibleAttentionCondition(user.id, sourceTypes)))
        .orderBy(desc(attentionItems.last_event_at), desc(attentionItems.id))
        .limit(limit + 1);
    }
    // Both lanes: no index gives this order, so the rows are sorted first,
    // without the rule (OFFSET 0 keeps the rule out of that subquery), and
    // the rule then runs on the sorted rows only until the page is full,
    // not on every open item before the sort. The same rows, rule and order
    // as one statement with the rule in its WHERE. The subquery takes the
    // table's name, so the rule's columns name its rows.
    const sorted = tx
      .select()
      .from(attentionItems)
      .where(pageWhere)
      .orderBy(desc(attentionItems.last_event_at), desc(attentionItems.id))
      .offset(sql`0` as unknown as number)
      .as('attention_items');
    return tx
      .select(pageColumns)
      .from(sorted)
      .where(visibleAttentionCondition(user.id, sourceTypes))
      .orderBy(desc(sorted.last_event_at), desc(sorted.id))
      .limit(limit + 1);
  }, limit + 1);

  // The page statement applied the rule on its snapshot; the re-read below,
  // after hydration, applies it again to the page rows and is the last word
  // (M7 fix round 5): it drops a row hidden in between. Only the page rows
  // hydration kept may be resolved there, as before; a page row hydration
  // dropped is checked only, never written, so the cursor below never names a
  // row the re-read dropped. The lookahead row (limit + 1) only tells whether
  // there is a next page; it is not re-read, and the next request's page
  // statement answers for it.
  const hasMore = rows.length > limit;
  const pageWithCursor = rows.slice(0, limit);
  const page = pageWithCursor.map(({ cursor_at: _cursorAt, ...row }) => row);
  const hydrated = await hydrateApprovals(user, page);
  const counts = await readOpenCounts(user.org_id, user.id);
  const resolve = new Set(hydrated.map((item) => item.id));
  const checked = new Map((await filterVisibleAttentionItems(user.id, page, { resolve })).map((row) => [row.id, row]));
  // Each shown row carries the body the re-read loaded (M7 fix round 5).
  const finalRows = hydrated.flatMap((item) => {
    const current = checked.get(item.id);
    return current ? [{ ...item, ...current }] : [];
  });

  // The next page starts after the last row of this page that the re-read kept
  // (shown, or kept but not shown because its approval is not this reader's),
  // so a cursor never names a row the re-read dropped. Rows after it on this
  // page that were dropped are read again from there; the page statement on
  // the next request answers for them on its own snapshot. When the re-read
  // dropped every row of the page, the same position is handed back with the
  // retry count raised: the cursor differs from the one asked with (a client
  // that keys pages by URL fetches again), and the next request reads from
  // the same place. That repeats only while rows keep being hidden or changed
  // between a request's page statement and its re-read; a row hidden before
  // a page statement is not selected by it, so the walk moves on once the
  // changes stop. It ends (no cursor) only when the page statement found no
  // row after the page, never because rows were dropped.
  const lastKept = pageWithCursor.filter((row) => checked.has(row.id)).at(-1);
  const nextCursor = !hasMore ? null : lastKept ? encodeCursor(lastKept) : encodeRetryCursor(cursor);

  return c.json({
    // M7 fix round 5: after the visibility re-read, which reloads each stored body.
    items: await withGuestMeetings(user, await projectAttentionItemsForReader(finalRows, toldByCard(finalRows))),
    counts,
    next_cursor: nextCursor,
  });
});

/**
 * The open items per lane that `userId` may see now, under the Inbox rule (visibleAttentionCondition), counted on one
 * snapshot. With `lane`, only that lane is counted and answered.
 */
async function readOpenCounts(orgId: string, userId: string, lane: AttentionLane | null = null) {
  const openWhere = and(
    eq(attentionItems.org_id, orgId),
    eq(attentionItems.user_id, userId),
    inArray(attentionItems.state, OPEN_STATES),
    lane ? eq(attentionItems.lane, lane) : undefined,
  );
  const rows = await readAttentionWithSourceTypes(openWhere, (tx, sourceTypes) => tx
    .select({
      lane: attentionItems.lane,
      count: sql<number>`count(*)::int`,
      unseen: sql<number>`count(*) FILTER (WHERE ${attentionItems.state} = 'open_unseen')::int`,
    })
    .from(attentionItems)
    .where(and(openWhere, visibleAttentionCondition(userId, sourceTypes)))
    .groupBy(attentionItems.lane));
  const byLane = Object.fromEntries(rows.map((row) => [row.lane, {
    count: Number(row.count),
    unseen: Number(row.unseen),
  }]));
  if (lane) return { [lane]: byLane[lane] ?? { count: 0, unseen: 0 } };
  return {
    needs_you: byLane.needs_you ?? { count: 0, unseen: 0 },
    updates: byLane.updates ?? { count: 0, unseen: 0 },
  };
}

attentionRoutes.get('/:id', async (c) => {
  const user = c.get('user') as { id: string; org_id: string; role?: string };
  const itemWhere = and(
    eq(attentionItems.id, c.req.param('id')),
    eq(attentionItems.org_id, user.org_id),
    eq(attentionItems.user_id, user.id),
  );
  const [item] = await readAttentionWithSourceTypes(itemWhere, (tx, sourceTypes) => tx
    .select()
    .from(attentionItems)
    .where(and(itemWhere, visibleAttentionCondition(user.id, sourceTypes)))
    .limit(1));
  if (!item) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  const visible = await filterVisibleAttentionItems(user.id, [item]);
  if (visible.length === 0) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  const [hydrated] = await filterVisibleAttentionItems(user.id, await hydrateApprovals(user, visible));
  if (!hydrated) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  return c.json({ item: (await withGuestMeetings(user, await projectAttentionItemsForReader([hydrated], toldByCard([hydrated]))))[0] });
});

attentionRoutes.post('/:id/seen', async (c) => {
  const user = c.get('user') as { id: string; org_id: string };
  if (!await hasVisibleItem(user.org_id, user.id, c.req.param('id'))) {
    return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  }
  const item = await transitionAttentionItem({
    orgId: user.org_id,
    userId: user.id,
    itemId: c.req.param('id'),
    state: 'open_seen',
    actorUserId: user.id,
    viewerId: user.id,
  });
  if (!item) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  return c.json({ item: (await projectAttentionItemsForReader([item]))[0] });
});

attentionRoutes.post('/:id/acknowledge', async (c) => {
  const user = c.get('user') as { id: string; org_id: string };
  if (!await hasVisibleItem(user.org_id, user.id, c.req.param('id'))) {
    return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  }
  const item = await transitionAttentionItem({
    orgId: user.org_id,
    userId: user.id,
    itemId: c.req.param('id'),
    state: 'acknowledged',
    actorUserId: user.id,
    viewerId: user.id,
  });
  if (!item) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  return c.json({ item: (await projectAttentionItemsForReader([item]))[0] });
});

attentionRoutes.post('/:id/snooze', async (c) => {
  const user = c.get('user') as { id: string; org_id: string };
  if (!await hasVisibleItem(user.org_id, user.id, c.req.param('id'))) {
    return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  }
  const body = await c.req.json().catch(() => ({}));
  const until = typeof body?.until === 'string' ? new Date(body.until) : null;
  if (!until || Number.isNaN(until.getTime()) || until <= new Date()) {
    return c.json({ error: 'A future snooze time is required', code: 'VALIDATION_ERROR' }, 400);
  }
  const item = await transitionAttentionItem({
    orgId: user.org_id,
    userId: user.id,
    itemId: c.req.param('id'),
    state: 'snoozed',
    snoozedUntil: until,
    actorUserId: user.id,
    viewerId: user.id,
  });
  if (!item) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  return c.json({ item: (await projectAttentionItemsForReader([item]))[0] });
});

attentionRoutes.post('/:id/resolve', async (c) => {
  const user = c.get('user') as { id: string; org_id: string };
  if (!await hasVisibleItem(user.org_id, user.id, c.req.param('id'))) {
    return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  }
  const body = await c.req.json().catch(() => ({}));
  const item = await transitionAttentionItem({
    orgId: user.org_id,
    userId: user.id,
    itemId: c.req.param('id'),
    state: 'resolved',
    resolution: typeof body?.resolution === 'string' ? body.resolution.slice(0, 120) : 'dismissed',
    actorUserId: user.id,
    viewerId: user.id,
  });
  if (!item) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  return c.json({ item: (await projectAttentionItemsForReader([item]))[0] });
});

attentionRoutes.post('/:id/feedback', async (c) => {
  const user = c.get('user') as { id: string; org_id: string };
  if (!await hasVisibleItem(user.org_id, user.id, c.req.param('id'))) {
    return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  }
  const body = await c.req.json().catch(() => ({}));
  if (body?.feedback !== 'not_for_me' && body?.feedback !== 'not_urgent') {
    return c.json({ error: 'Invalid feedback', code: 'VALIDATION_ERROR' }, 400);
  }
  const item = await recordAttentionFeedback({
    orgId: user.org_id,
    userId: user.id,
    itemId: c.req.param('id'),
    feedback: body.feedback,
  });
  if (!item) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  return c.json({ item: (await projectAttentionItemsForReader([item]))[0] });
});

attentionRoutes.post('/mark-all-seen', async (c) => {
  const user = c.get('user') as { id: string; org_id: string };
  // Empty body marks both lanes; any non-empty body must parse as JSON and match the strict schema.
  const rawBody = await c.req.text();
  let payload: unknown = {};
  if (rawBody.length > 0) {
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return c.json({ error: 'Invalid request body', code: 'VALIDATION_ERROR' }, 400);
    }
  }
  const parsed = markAllSeenSchema.safeParse(payload);
  if (!parsed.success) {
    return c.json({ error: 'Invalid request body', code: 'VALIDATION_ERROR' }, 400);
  }
  const lane: AttentionLane | null = parsed.data.lane ?? null;
  const now = new Date();
  const unseen = and(
    eq(attentionItems.org_id, user.org_id),
    eq(attentionItems.user_id, user.id),
    eq(attentionItems.state, 'open_unseen'),
    lane ? eq(attentionItems.lane, lane) : sql`true`,
  );
  // The unseen items are locked first, so none changes its source type or what
  // it names before the update reads them (lib/attention.ts, writeAttentionWithSourceTypes).
  // Only the locked items change: one that arrives or reopens meanwhile stays
  // unseen, whole, as if it had arrived a moment later. Their events commit
  // with the change, in batches (a statement may have at most 65,535
  // parameters, eight per event).
  const updated = await writeAttentionWithSourceTypes(unseen, async (tx, sourceTypes, lockedIds) => {
    const changed = await tx
      .update(attentionItems)
      .set({
        state: 'open_seen',
        seen_at: now,
        version: sql`${attentionItems.version} + 1`,
        updated_at: now,
      })
      .where(and(unseen, lockedAttentionIdsSql(lockedIds), visibleAttentionCondition(user.id, sourceTypes)))
      .returning({ id: attentionItems.id, version: attentionItems.version });
    for (let start = 0; start < changed.length; start += MARK_ALL_SEEN_EVENT_BATCH) {
      await tx.insert(attentionEvents).values(changed.slice(start, start + MARK_ALL_SEEN_EVENT_BATCH).map((item) => ({
        org_id: user.org_id,
        attention_item_id: item.id,
        user_id: user.id,
        event_type: 'open_seen',
        source_event_id: `mark-all-seen:${item.id}:${item.version}:${now.getTime()}`,
        actor_user_id: user.id,
        payload: { bulk: true },
      })));
    }
    return changed;
  }, []);
  return c.json({ updated: updated.length });
});

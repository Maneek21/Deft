import { rejectKey, suppliedKey } from '../unkeyed-policy.js';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { PoolClient, QueryConfig } from 'pg';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../../../env.js';
import { DEFTY_EMAIL } from '../../../defty-identity.js';
import { and, desc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { McpWriteError } from '../../../mcp-intent.js';
import { APP_DATABASE_POOL_BUDGET } from '../../../app-database-pool-budget.js';
import { db, type DbTransaction } from '../../../db.js';
import { isTaskCommentTooLong, TASK_COMMENT_TOO_LONG_ERROR } from '@deft/shared';
import type { LegacyResult } from '../../../mcp-receipts-core.js';
import type { McpIntentScope } from '../../../mcp-intent.js';
import { projectNameSchema } from '../../../input-text.js';
import { enqueueNativeMentionPublication } from '../../../native-mentions.js';
import { mcpTokens, oauthAccessTokens, oauthAuditEvents, oauthGrants, messages, orgMembers, users, agentEmployees, projects, taskActivity, taskComments, tasks, savedViews } from '@deft/db/schema';
import { taskAliasColumns, visibleTaskSql } from '../../../task-visibility.js';
import { projectAliasColumns, visibleProjectSql } from '../../../project-visibility.js';
import { canShareSavedViews, savedViewProjectRefs, savedViewWriteError, visibleSavedViewSql } from '../../../saved-view-visibility.js';
import { errorResult, textResult, type ToolResult } from '../../types.js';
import { HumanTaskBundleRefusal, prepareHumanTaskBundle, validateTaskBundleSubtasks, type TaskBundleSubtaskInput } from '../../../task-bundle.js';
import { lockHumanBulkActor, BulkTaskUpdateError, bulkTaskUpdateSchema, type BulkTaskUpdateInput } from '../../../task-bulk-update.js';
import { isTaskStatus, taskPriorityError, type TaskStatus } from '../../../task-priority.js';
import { queryCompactTasks, type CompactTaskQuery } from '../../../task-compact-query.js';
import { readableSpaceSql } from '../../../space-membership.js';
import { resolveProjectTargetFromRows } from '../../../resolve-project-target.js';
import { dispatchAgentEmployeeTask, publishTaskChannelEventForAssignee } from '../../../dispatch-agent-task.js';
import { peopleViewer, personVisibleSql, visibleEmailSql } from '../../../people-visibility.js';
import { leadChangeWriteCondition, projectLeadChangeRefusal } from '../../../project-lead.js';
import { projectLifecycleRefusal, projectLifecycleWriteCondition } from '../../../project-lifecycle.js';
import {
  type HumanToolContext,
  requireScope,
  userCanSeeProject,
  taskReference,
  parseOptionalDate,
  resolveActiveMember,
  resolveProjectForHumanTask,
  type HumanToolDescriptor,
} from '../shared.js';
import { getActiveOrgMembership } from '../../../org-membership.js';
import { isAlreadyCompletedReceipt, withIdempotency, writeScope, runUnkeyedTaskCreate } from '../idempotency.js';
import { personalRetryKey, read, write, id, limit } from '../schema-helpers.js';

// An undecodable match returns before either callback. Keep membership
// refusal first without changing legitimate execution or projection errors.
export const withCheckedReceipt: typeof withIdempotency = async (tool, args, ctx, execute, options) => {
  let handled = false;
  const result = await withIdempotency(tool, args, ctx, () => {
    handled = true;
    return execute();
  }, {...options, replay: async stored => {
    handled = true;
    return options?.replay ? options.replay(stored) : stored;
  }});
  if (!handled && result.isError && !await getActiveOrgMembership(ctx.org_id, ctx.user_id)) {
    return errorResult('Workspace membership required');
  }
  return result;
};

// The shared guest response can also represent an inactive member. Check that
// case after replay projection without doing another read on initial writes.
export const withActiveReplay: typeof withIdempotency = async (tool, args, ctx, execute, options) => {
  let executed = false;
  const result = await withCheckedReceipt(tool, args, ctx, () => {
    executed = true;
    return execute();
  }, options);
  if (executed || result.isError) return result;
  let payload: unknown;
  try { payload = JSON.parse(result.content[0]?.text ?? ''); }
  catch { return errorResult('Stored result unavailable'); }
  if (isAlreadyCompletedReceipt(payload) && !await getActiveOrgMembership(ctx.org_id, ctx.user_id)) {
    return errorResult('Workspace membership required');
  }
  return result;
};

function validTaskStatus(value: unknown): value is TaskStatus {
  return isTaskStatus(value);
}

export function activeHumanMemberSql(ctx: HumanToolContext) {
  return sql`EXISTS (SELECT 1 FROM org_members live_reader WHERE live_reader.org_id = ${ctx.org_id}
    AND live_reader.user_id = ${ctx.user_id} AND live_reader.is_active = true)`;
}

// Match the web room roster. The system account has no required employee row.
export function liveRoomPersonSql(orgId: string, alias: 'u' | 'other_person' | 'dm_target', lock = false) {
  const person = sql.identifier(alias);
  return sql`(${person}.kind <> 'agent' OR ${person}.email = ${DEFTY_EMAIL} OR EXISTS (
    SELECT 1 FROM agent_employees employee WHERE employee.org_id = ${orgId}
      AND employee.user_id = ${person}.id AND employee.is_active AND NOT employee.is_deleted
      ${lock ? sql`FOR SHARE` : sql``}))`;
}

// Keep counts and member details on the same live roster as the web DM list.
export function roomRoster(ctx: HumanToolContext) {
  return sql`FROM space_members sm
    JOIN users u ON u.id = sm.user_id
    JOIN org_members target ON target.user_id = u.id AND target.org_id = ${ctx.org_id} AND target.is_active
      AND ${liveRoomPersonSql(ctx.org_id, 'u')}`;
}

// A generated label can outlive its members. Rebuild it from live names in
// display order. Preserve a custom one-to-one label while both people remain.
export function rosterNameSql(ctx: HumanToolContext, alias: 's' | 'spaces' = 's') {
  const room = sql.identifier(alias);
  return sql<string>`CASE
    WHEN ${room}.type NOT IN ('dm', 'group_dm') THEN ${room}.name
    WHEN count(*) FILTER (WHERE u.id <> ${ctx.user_id}) = 0 THEN 'Unknown'
    WHEN ${room}.type = 'dm' AND count(*) = 2 AND bool_or(u.id = ${ctx.user_id})
      AND strpos(${room}.name, ', ') = 0 THEN ${room}.name
    ELSE coalesce(string_agg(u.name, ', ' ORDER BY array_position(string_to_array(${room}.name, ', '), u.name), u.id)
      FILTER (WHERE ${room}.type IN ('dm', 'group_dm')), 'Unknown')
  END`;
}

export function currentRoomNameSql(ctx: HumanToolContext, alias: 's' | 'spaces' = 's') {
  const room = sql.identifier(alias);
  return sql<string>`CASE WHEN ${room}.type IN ('dm', 'group_dm') THEN (
    SELECT ${rosterNameSql(ctx, alias)} ${roomRoster(ctx)} WHERE sm.space_id = ${room}.id
  ) ELSE ${room}.name END`;
}

/** The caller joins tasks t to projects p by both project and workspace. */
export function visibleTaskRead(ctx: HumanToolContext) {
  return sql`t.org_id = ${ctx.org_id} AND t.is_deleted = false AND p.is_deleted = false
    AND ${activeHumanMemberSql(ctx)}
    AND ${visibleTaskSql(ctx.user_id, taskAliasColumns('t'))}
    AND ${visibleProjectSql(ctx.user_id, projectAliasColumns('p'))}`;
}

/** Task data shared by fetch and detail. Search indexes stay in the database. */
export function taskDetailColumns(ctx: HumanToolContext) {
  return sql`t.id, t.org_id, t.project_id, t.number, t.title, t.description,
  t.status, t.priority, t.assignee_id, t.created_by, t.due_date, t.start_date, t.estimation,
  t.is_template, t.recurrence, t.recurrence_source_id, t.sort_order, ${visibleTaskSource(ctx)} AS source_message_id,
  t.is_deleted, t.metadata, t.created_at, t.updated_at`;
}

export function visibleParentId(ctx: HumanToolContext) {
  return sql`(SELECT parent.id FROM tasks parent
    JOIN projects parent_project ON parent_project.id = parent.project_id AND parent_project.org_id = parent.org_id
    WHERE parent_project.is_deleted = false
      AND ${visibleProjectSql(ctx.user_id, projectAliasColumns('parent_project'))}
      AND parent.org_id = t.org_id AND parent.id = t.parent_task_id
      AND parent.is_deleted = false AND ${visibleTaskSql(ctx.user_id, taskAliasColumns('parent'))})`;
}

type AssignedTasks = {
  status?: string;
  include_completed?: boolean;
  filter?: { status?: string; project_id?: string };
  limit?: number;
};

/** Platform supplies the verified keyset. Keep microseconds for ties. */
export async function assignedTaskPage(args: AssignedTasks, ctx: HumanToolContext, after?: TaskPosition, preview = false, ceiling?: string) {
  if (requireScope(ctx, 'read:tasks')) throw new McpWriteError('FORBIDDEN');
  const status = args.status ?? args.filter?.status;
  const limit = Math.min(Math.max(1, args.limit ?? 20), 50);
  const { rows } = await db.execute<{ id: string; updated_at: string; title: string; [key: string]: unknown }>(sql`
    SELECT t.id, t.number, ${preview ? sql`left(t.title, 49)` : sql`t.title`} AS title, t.status, t.priority, t.due_date, t.assignee_id, t.project_id,
      ${visibleParentId(ctx)} AS parent_task_id, to_char(t.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at
    FROM tasks t JOIN projects p ON p.id = t.project_id AND p.org_id = t.org_id
    WHERE ${visibleTaskRead(ctx)} AND t.assignee_id = ${ctx.user_id}
      ${status ? sql`AND t.status = ${status}` : args.include_completed ? sql`` : sql`AND t.status NOT IN ('done', 'cancelled')`}
      ${args.filter?.project_id ? sql`AND t.project_id = ${args.filter.project_id}` : sql``}
      ${ceiling ? sql`AND t.updated_at <= ${ceiling}::timestamp` : sql``}
      ${after ? sql`AND (t.updated_at, t.id) < (${after.updated_at}::timestamp, ${after.id})` : sql``}
    ORDER BY t.updated_at DESC, t.id DESC LIMIT ${limit + 1}
  `);
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    next: rows.length > limit && last ? { updated_at: last.updated_at, id: last.id } : undefined,
  };
}

/** For transports with a signed continuation. The legacy array cannot carry one.
 * Return a prefix only and bind the next page to the last task actually shown. */
export async function boundedAssignedTaskPage(args: AssignedTasks, ctx: HumanToolContext, after?: TaskPosition, ceiling?: string) {
  const page = await assignedTaskPage({ ...args, limit: Math.min(args.limit ?? 20, 8) }, ctx, after, true, ceiling);
  const items: typeof page.items = [];
  for (const row of page.items) {
    const title = Array.from(row.title.slice(0, 97)).slice(0, 48).join('');
    const item = title.length < row.title.length ? { ...row, title, title_truncated: true } : row;
    if (Buffer.byteLength(JSON.stringify([...items, item])) > 1100) {
      const last = items.at(-1);
      if (!last) throw new McpWriteError('VALIDATION_ERROR');
      return { items, next: { updated_at: last.updated_at, id: last.id } };
    }
    items.push(item);
  }
  return { items, next: page.next };
}

/** The platform verifies and signs cursors, binding the task, field and viewer.
 * PostgreSQL counts characters, so a page never divides a surrogate pair. */
export async function taskBodyPage(ctx: HumanToolContext, taskId: string, field: 'title' | 'description',
  after?: { offset: number; version: string }) {
  if (requireScope(ctx, 'read:tasks')) throw new McpWriteError('FORBIDDEN');
  const offset = after?.offset ?? 0;
  // PostgreSQL substring uses one-based int4 coordinates and also has a text-pattern overload.
  if (!Number.isInteger(offset) || offset < 0 || offset > 2147483646) throw new McpWriteError('VALIDATION_ERROR');
  const column = field === 'title' ? sql`t.title` : sql`t.description`;
  const size = 512;
  const { rows: [row] } = await db.execute<{ body: string; version: string }>(sql`
    SELECT substring(coalesce(${column}, '') FROM ${offset + 1}::integer FOR ${size + 1}::integer) AS body,
      t.updated_at::text AS version
    FROM tasks t JOIN projects p ON p.id = t.project_id AND p.org_id = t.org_id
    WHERE t.id = ${taskId} AND ${visibleTaskRead(ctx)}
      ${after ? sql`AND t.updated_at = ${after.version}::timestamp` : sql``}
  `);
  if (!row) return undefined;
  const chars = Array.from(row.body);
  return {
    text: chars.slice(0, size).join(''),
    next: chars.length > size ? { offset: offset + size, version: row.version } : undefined,
  };
}

type TaskPosition = { updated_at: string; id: string };

/** Server-only integration. Platform binds both callbacks to the caller, grant,
 * normalized filter, snapshot ceiling and expiry. No keyset from tool arguments. */
export type TaskPaging = {
  readonly ceiling: string;
  /** Platform-owned state for a single follow-up pass, never a tool argument. */
  readonly reconciling?: boolean;
  verify(cursor: string): TaskPosition | undefined;
  sign(position: TaskPosition): string;
};

function pageReply(items: Record<string, unknown>[], cursor: string | null, rescan: boolean) {
  // An update can move a pending row above the ceiling. At the end, platform
  // must reconcile changes or rescan with a new ceiling and deduplicate by ID.
  return textResult({ items, page: {
    has_more: cursor !== null, next_cursor: cursor, truncated: items.some(item => item.title_truncated === true),
    ...(cursor === null ? { coverage: rescan ? 'rescan_required' : 'best_effort' } : {}),
  } });
}

export async function humanListMyTasks(args: AssignedTasks & { cursor?: string }, ctx: HumanToolContext & { taskPaging?: TaskPaging }): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:tasks');
  if (scopeError) return scopeError;
  const paging = ctx.taskPaging;
  const invalid = () => errorResult('Invalid or expired task cursor. Request the first page again.');
  let after: TaskPosition | undefined;
  if (args.cursor !== undefined) {
    if (!paging || typeof args.cursor !== 'string' || !args.cursor) return invalid();
    try { after = paging.verify(args.cursor); } catch { return invalid(); }
    if (!after) return invalid();
  }
  // Do not silently shorten arrays for clients without the platform page contract.
  if (!paging) return textResult((await assignedTaskPage(args, ctx)).items);
  if (!paging.ceiling) return errorResult('Task snapshot unavailable. Please retry.');
  const page = await boundedAssignedTaskPage(args, ctx, after, paging.ceiling);
  const rescan = !!after && !paging.reconciling;
  if (!page.items.length) return pageReply([], null, rescan);
  for (let count = page.items.length; count > 0; count--) {
    const items = page.items.slice(0, count);
    const last = items[count - 1]!;
    const more = count < page.items.length || !!page.next;
    const cursor = more ? paging.sign({ updated_at: last.updated_at, id: last.id }) : null;
    if (more && !cursor) return invalid();
    const result = pageReply(items, cursor, rescan);
    // UTF-8 bytes upper-bound byte-level tokens including double JSON escaping.
    if (Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: 1, result })) <= 1500) return result;
  }
  return errorResult('The task page is too large. Request a smaller page or open Tasks.');
}

export async function humanTaskGet(args: { task_id?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:tasks');
  if (scopeError) return scopeError;
  if (!args.task_id) return errorResult('task_get requires task_id');
  // Project the task and both timelines from one snapshot. Limit before aggregating.
  const { rows: [row] } = await db.execute(sql`
    SELECT ${taskDetailColumns(ctx)}, ${visibleParentId(ctx)} AS parent_task_id,
      p.name AS project_name, p.prefix AS project_prefix, (p.prefix || '-' || t.number) AS task_key,
      assignee.name AS assignee_name, creator.name AS created_by_name,
      CASE WHEN reader.role IN ('member','admin','owner') OR assignee.id = reader.user_id THEN assignee.email END AS assignee_email,
      CASE WHEN reader.role IN ('member','admin','owner') OR creator.id = reader.user_id THEN creator.email END AS created_by_email,
      (SELECT json_agg(c ORDER BY c.created_at, c.id) FROM (
        SELECT item.id, item.user_id, u.name AS user_name,
          CASE WHEN reader.role IN ('member','admin','owner') OR u.id = reader.user_id THEN u.email END AS user_email,
          item.content, to_char(item.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at
        FROM task_comments item LEFT JOIN users u ON u.id = item.user_id
        WHERE item.org_id = t.org_id AND item.task_id = t.id AND item.is_deleted = false
        ORDER BY item.created_at DESC, item.id DESC LIMIT 10
      ) c) AS recent_comments,
      (SELECT json_agg(a ORDER BY a.created_at, a.id) FROM (
        SELECT item.id, item.user_id, u.name AS user_name,
          CASE WHEN reader.role IN ('member','admin','owner') OR u.id = reader.user_id THEN u.email END AS user_email,
          item.action, item.field, item.old_value, item.new_value,
          to_char(item.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at
        FROM task_activity item LEFT JOIN users u ON u.id = item.user_id
        WHERE item.org_id = t.org_id AND item.task_id = t.id
        ORDER BY item.created_at DESC, item.id DESC LIMIT 10
      ) a) AS recent_activity
    FROM tasks t
    JOIN projects p ON p.id = t.project_id AND p.org_id = t.org_id
    JOIN org_members reader ON reader.org_id = t.org_id AND reader.user_id = ${ctx.user_id} AND reader.is_active
    LEFT JOIN users assignee ON assignee.id = t.assignee_id
    LEFT JOIN users creator ON creator.id = t.created_by
    WHERE t.id = ${args.task_id} AND ${visibleTaskRead(ctx)}
    LIMIT 1
  `);
  if (!row) return errorResult('task_get: task not found');
  const { recent_comments, recent_activity, ...task } = row;
  return textResult({ task, recent_comments: recent_comments ?? [], recent_activity: recent_activity ?? [] });
}

export async function humanTaskQuery(args: CompactTaskQuery & { filter?: { status?: string; assignee_id?: string; project_id?: string } }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:tasks');
  if (scopeError) return scopeError;
  const legacy = args.filter ?? {};
  try {
    if (!await getActiveOrgMembership(ctx.org_id, ctx.user_id)) return textResult([]);
    const rows = await queryCompactTasks({
      ...args,
      project_id: args.project_id ?? legacy.project_id,
      statuses: args.statuses ?? (legacy.status ? [legacy.status] : undefined),
      assignee_ids: args.assignee_ids ?? (legacy.assignee_id ? [legacy.assignee_id] : undefined),
    }, { orgId: ctx.org_id, userId: ctx.user_id });
    return textResult(rows);
  } catch (err) {
    const reason = err instanceof Error ? err.message : '';
    return errorResult(['Invalid task status filter', 'Invalid task priority filter', 'Invalid task date filter'].includes(reason)
      ? `task_query failed: ${reason}` : 'task_query failed: Could not load tasks');
  }
}

export async function humanTaskSavedViewGet(args: { saved_view_id?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:tasks');
  if (scopeError) return scopeError;
  if (!args.saved_view_id) return errorResult('task_saved_view_get requires saved_view_id');
  const [view] = await db.select().from(savedViews).where(and(
    eq(savedViews.id, args.saved_view_id), activeHumanMemberSql(ctx),
    visibleSavedViewSql(ctx.user_id, ctx.org_id),
  )).limit(1);
  if (!view) return errorResult('task_saved_view_get: saved view not found');
  return textResult({
    id: view.id,
    name: view.name,
    project_id: view.project_id,
    is_shared: view.is_shared,
    query_config: view.config,
    read_only: true,
  });
}

function projectOrViewReplay(ctx: HumanToolContext, key: 'project' | 'saved_view') {
  function reference(answer: ToolResult) {
    try {
      const value = JSON.parse(answer.content[0]!.text);
      const { id } = z.object({ id: z.string().min(1) }).parse(value[key]);
      const outcome = Object.fromEntries(['created', 'updated', 'archived']
        .filter(field => typeof value[field] === 'boolean').map(field => [field, value[field]]));
      return textResult({ ...outcome, [key]: { id } });
    } catch { return errorResult('Item not found'); }
  }
  return {
    storedAs: reference,
    async replay(answer: ToolResult) {
      const ref = reference(answer);
      if (ref.isError) return ref;
      const outcome = JSON.parse(ref.content[0]!.text);
      const id: string = outcome[key].id;
      if (key === 'project') {
        const [row] = await db.select().from(projects).where(and(
          eq(projects.id, id), eq(projects.org_id, ctx.org_id), eq(projects.is_deleted, false),
          activeHumanMemberSql(ctx), visibleProjectSql(ctx.user_id)));
        if (!row) return errorResult('Project not found');
        if (requireScope(ctx, 'read:workspace')) return ref;
        return textResult({ ...outcome, project: await projectForViewer(ctx, row), url: `/tasks?project=${id}` });
      }
      const [row] = await db.select().from(savedViews).where(and(eq(savedViews.id, id),
        activeHumanMemberSql(ctx), visibleSavedViewSql(ctx.user_id, ctx.org_id)));
      if (!row) return errorResult('Saved view not found');
      return requireScope(ctx, 'read:tasks') ? ref : textResult({ ...outcome, saved_view: row });
    },
  };
}

const bulkSummarySchema = z.object({
  requested: z.number().int().min(1).max(50).optional(),
  updated_ids: z.array(z.string().min(1)).max(50),
  fields: z.array(z.string()).optional(),
});
const bulkFields = new Set(['status', 'priority', 'assignee_id', 'due_date', 'start_date', 'estimation', 'labels']);

function bulkSummary(value: unknown) {
  const {requested, updated_ids, fields} = bulkSummarySchema.parse(value);
  return {success: true, requested, updated: updated_ids.length, updated_ids,
    fields: fields?.filter(field => bulkFields.has(field))};
}

type BulkArgs = { task_ids?: string[]; updates?: Record<string, unknown>; idempotency_key?: string };

function bulkIdentity(args: BulkArgs, ctx: HumanToolContext, client: string) {
  const key = typeof args.idempotency_key === 'string' ? args.idempotency_key.trim() : '';
  if (!key) return undefined;
  // The legacy index caps keys. Serialize every alias together, but only the
  // complete trimmed key can authenticate a replay. Never use the lock as proof.
  const capped = key.slice(0, 160);
  return {capped, identity: ['explicit', key],
    lock: JSON.stringify(['task_bulk_update', ctx.org_id, ctx.user_id, client, capped, null])};
}

type LockedBulkActor = NonNullable<Awaited<ReturnType<typeof lockHumanBulkActor>>>;

async function bulkPreflight(tx: Pick<DbTransaction,'select'>, ctx: HumanToolContext) {
  const member = tx.select({role: orgMembers.role}).from(orgMembers).where(and(
    eq(orgMembers.org_id, ctx.org_id), eq(orgMembers.user_id, ctx.user_id), eq(orgMembers.is_active, true)));
  const [row] = await member;
  if (!row) return errorResult('Workspace membership required');
  return bulkCredentialError(tx,ctx,false);
}

async function bulkCredentialError(tx: Pick<DbTransaction,'select'>, ctx: HumanToolContext, lock: boolean) {
  const forbidden = errorResult(new McpWriteError('FORBIDDEN').message);
  // Transport calls carry a verified principal kind. Direct domain calls
  // still require an active actor and the supplied scopes.
  const scopes = ctx.scopes.includes('read:tasks') ? ['write:tasks','read:tasks'] : ['write:tasks'];
  if (ctx.principal_kind === 'human') {
    if (!ctx.token_id) return forbidden;
    const token = tx.select({scopes:mcpTokens.scopes}).from(mcpTokens).where(and(
      eq(mcpTokens.id,ctx.token_id), eq(mcpTokens.org_id,ctx.org_id), eq(mcpTokens.user_id,ctx.user_id),
      eq(mcpTokens.principal_kind,'human'), isNull(mcpTokens.revoked_at)));
    const [current] = await (lock ? token.for('share') : token);
    if (!current || !scopes.every(scope => current.scopes.includes(scope))) return forbidden;
  } else if (ctx.principal_kind === 'oauth') {
    if (!ctx.token_id || !ctx.client_id || !ctx.grant_id) return forbidden;
    const token = tx.select({scopes:oauthAccessTokens.scopes, grant:oauthGrants.scopes}).from(oauthAccessTokens)
      .innerJoin(oauthGrants, eq(oauthGrants.id,oauthAccessTokens.grant_id)).where(and(
        eq(oauthAccessTokens.id,ctx.token_id), eq(oauthAccessTokens.org_id,ctx.org_id),
        eq(oauthAccessTokens.user_id,ctx.user_id), eq(oauthAccessTokens.client_id,ctx.client_id),
        eq(oauthGrants.id,ctx.grant_id), eq(oauthGrants.org_id,ctx.org_id), eq(oauthGrants.user_id,ctx.user_id),
        eq(oauthGrants.client_id,ctx.client_id), isNull(oauthGrants.revoked_at), isNull(oauthAccessTokens.revoked_at),
        sql`${oauthAccessTokens.expires_at} > (clock_timestamp() AT TIME ZONE 'UTC')`));
    const [current] = await (lock ? token.for('share') : token);
    if (!current || !scopes.every(scope => current.scopes.includes(scope) && current.grant.includes(scope))) return forbidden;
  }
  return undefined;
}

const bulkProof = z.object({
  bulkRequest: z.string().regex(/^v3:[a-f0-9]{64}$/),
  writeOnly: z.boolean(),
  receiptMac: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

function bulkMac(purpose: 'request.v3' | 'receipt.v4' | 'receipt.v5', fields: unknown[]) {
  return createHmac('sha256', env.ENCRYPTION_KEY)
    .update(`deft.task_bulk_update.${purpose}\0`)
    .update(JSON.stringify(fields)).digest('hex');
}

function bulkReplay(ctx: HumanToolContext, input: BulkTaskUpdateInput, ids: string[], identity: string[]) {
  const writeOnly = !ctx.scopes.includes('read:tasks');
  // Parsed fields have stable order. Arrays retain order and duplicates for
  // comparison, even though visibility is checked once per distinct task.
  const kind = ctx.principal_kind ?? (ctx.grant_id ? 'oauth' : 'human');
  const credential = kind === 'oauth' && ctx.grant_id ? ['grant', ctx.grant_id] : ['token', ctx.token_id];
  const connection = [kind, ctx.client_id, credential];
  const bulkRequest = 'v3:' + bulkMac('request.v3', [ctx.org_id, ctx.user_id, connection, input]);
  const refuse = (code: 'UNKNOWN_COMPLETION' | 'IDEMPOTENCY_CONFLICT') => errorResult(new McpWriteError(code).message);
  return {
    storedAs(answer: ToolResult) {
      // Keep Settings' text unchanged. Authenticate the stored projection
      // separately so a rotated key isn't reported as changed user input.
      const block = answer.content[0]!;
      const receiptMac = bulkMac('receipt.v5', [identity, bulkRequest, writeOnly, block.text]);
      return {...answer, content: [{...block, _meta: {bulkRequest, writeOnly, receiptMac}}]};
    },
    async replay(viewer: LockedBulkActor, stored: unknown) {
      const answer = stored as Partial<ToolResult> | null;
      if (!Array.isArray(answer?.content) || answer.content.length !== 1 || answer.isError !== false) return refuse('UNKNOWN_COMPLETION');
      const block = answer.content[0];
      // Without the complete proof, an old summary and a stripped receipt
      // are indistinguishable. Neither establishes that this request ran.
      if (!block || block.type !== 'text' || typeof block.text !== 'string' ||
          !('_meta' in block) || !Object.hasOwn(block, '_meta')) return refuse('UNKNOWN_COMPLETION');
      const meta = block._meta;
      if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return refuse('UNKNOWN_COMPLETION');
      const parsed = bulkProof.safeParse({...meta});
      if (!parsed.success) return refuse('UNKNOWN_COMPLETION');
      const proof = parsed.data;
      const fields = [identity, proof.bulkRequest, proof.writeOnly, block.text];
      const matches = (version: 'receipt.v4' | 'receipt.v5') =>
        timingSafeEqual(Buffer.from(bulkMac(version, fields)), Buffer.from(proof.receiptMac));
      // A v4 explicit key at the cutoff may have lost a suffix.
      const ambiguous = identity[1]!.length >= 160;
      if (!matches('receipt.v5') && (ambiguous || !matches('receipt.v4'))) return refuse('UNKNOWN_COMPLETION');
      if (!timingSafeEqual(Buffer.from(bulkRequest), Buffer.from(proof.bulkRequest))) return refuse('IDEMPOTENCY_CONFLICT');
      let summary;
      try { summary = bulkSummary(JSON.parse(block.text)); }
      catch { return errorResult('Tasks not found'); }
      const updated = summary.updated_ids;
      if (new Set(updated).size !== updated.length || updated.some(id => !ids.includes(id))) return errorResult('Tasks not found');
      if (!await viewer.visible(ids)) return errorResult('Tasks not found');
      if (viewer.guest) return textResult({status:'already_completed', replayed:true,
        message:'This request was already completed. Read the current state with the matching read tool.'});
      return textResult(writeOnly && !proof.writeOnly ? {success: true, updated_ids: updated} : summary);
    },
  };
}

function liveTaskAndProject(ctx: HumanToolContext) {
  return and(eq(tasks.org_id, ctx.org_id), eq(tasks.is_deleted, false), activeHumanMemberSql(ctx),
    sql`EXISTS (SELECT 1 FROM ${projects} WHERE ${projects.id} = ${tasks.project_id}
      AND ${projects.org_id} = ${tasks.org_id} AND ${projects.is_deleted} = false AND ${visibleProjectSql(ctx.user_id)})`);
}

// One slot remains available to ordinary non-bulk queries, including while
// a rolled-back request reauthorizes or a committed request finishes delivery.
const bulkCapacity = APP_DATABASE_POOL_BUDGET.ordinary - 1;
let occupied = 0;
const checkoutMs = 5000;
const cleanupMs = 1501;
class BulkDeadline extends Error {}
class BulkExpired extends Error {}

function noBulkChange(): ToolResult {
  return {...errorResult('This attempt made no change. Retry with the same input and reuse the key if supplied.'),
    structuredContent: {code:'ATTEMPT_NOT_APPLIED',retryable:true}};
}

type BulkContext = HumanToolContext & {
  readonly requestStartedAtMs?: number;
  readonly afterResponse?: (finish: () => Promise<void>) => void;
};

function bulkBudget(ctx: BulkContext) {
  // Direct domain calls have no HTTP ingress. Never replace a supplied origin
  // or source one from tool arguments. Platform supplies the transport origin.
  const now = performance.now();
  const start = ctx.requestStartedAtMs ?? (ctx.principal_kind === undefined ? now : NaN);
  const end = Number.isFinite(start) && start >= 0 && start <= now ? start + 15000 - cleanupMs : 0;
  return () => Math.floor(end - performance.now());
}

type Remaining = ReturnType<typeof bulkBudget>;

// Each transaction installs exactly one pair of local timeouts. The upper
// bound is safe to use even when the server preserves a tighter setting.
const timeoutSql = `SELECT set_config('lock_timeout', least($1::int, nullif(l.setting::int, 0))::text, true) AS lock_limit,
    set_config('statement_timeout', least($2::int, nullif(s.setting::int, 0))::text, true) AS statement_limit
    FROM pg_settings l CROSS JOIN pg_settings s WHERE l.name = 'lock_timeout' AND s.name = 'statement_timeout'`;
const releaseReserveMs = 250;
const maxBulkStatementMs = 3500;

export function timedBulkTransaction(client: PoolClient, remaining: Remaining) {
  let limit = 0;
  let setupStarted = false;
  let terminal = false;
  let writing = false;
  let dispatched = false;
  function beginWrites() {
    requireTime(1);
    writing = true;
  }
  async function setup() {
    if (setupStarted) throw new BulkDeadline();
    setupStarted = true;
    const ms = Math.min(maxBulkStatementMs,Math.floor(remaining()/3));
    if (ms < 1) throw new BulkDeadline();
    const result = await client.query(timeoutSql,[Math.min(3000,ms),ms]);
    if (result.rows.length !== 1 || !result.rows[0].lock_limit || !result.rows[0].statement_limit) {
      throw new BulkDeadline();
    }
    limit = ms;
  }
  function requireTime(commands: number) {
    if (!limit || remaining() < commands * limit) throw new BulkDeadline();
  }
  const driver = drizzle({client:{
    async query(query: QueryConfig, params: unknown[]) {
      // The last OAuth check and COMMIT must both fit before dispatching
      // that check. Recheck COMMIT separately after its acknowledgement.
      requireTime(terminal ? 2 : 1);
      if (writing) dispatched = true;
      try { return await client.query(query,params); }
      catch (error) {
        // An abort can restore session defaults before pg rejects. Invalidate
        // here even if Drizzle wraps the error or a caller catches it.
        limit = 0;
        throw error;
      }
    },
  } as PoolClient});
  const tx = Object.freeze({
    select:driver.select.bind(driver), insert:driver.insert.bind(driver),
    update:driver.update.bind(driver), delete:driver.delete.bind(driver),
    execute:driver.execute.bind(driver),
  }) as unknown as DbTransaction;
  async function beforeCommit(check: (tx: DbTransaction) => Promise<void> | undefined) {
    terminal = true;
    await check(tx);
  }
  async function rollback() {
    // No SET is legal after a server abort. If the last bound cannot fit
    // alongside disposal, discard the connection without issuing more SQL.
    if (!limit || remaining()+cleanupMs < limit+releaseReserveMs) return false;
    const result = await client.query('ROLLBACK');
    if (result.command !== 'ROLLBACK') throw new BulkUncertain();
    return true;
  }
  return {tx,setup,beginWrites,hasDispatchedWrite:()=>dispatched,
    beforeCommit,checkCommit:()=>requireTime(1),rollback};
}

class BulkNotStarted extends Error {}
class BulkDiscarded extends Error {
  constructor(readonly failure: unknown) { super(); }
}
class BulkUncertain extends Error {}
class BulkRefused extends Error {
  constructor(readonly answer: ToolResult) { super(); }
}

async function withBulkClient<T>(remaining: Remaining, work: (tx: DbTransaction, beginWrites: () => void) => Promise<T>,
  terminal: (tx: DbTransaction) => Promise<void> | undefined) {
  if (remaining() < checkoutMs) throw new BulkNotStarted();
  let client: PoolClient;
  try { client = await db.$client.connect(); }
  catch { throw new BulkNotStarted(); }
  let clean = false;
  try {
    const guard = timedBulkTransaction(client,remaining);
    try {
      // Startup and BEGIN still depend on the driver's connection policy.
      // Leave one full work interval for BEGIN and at least the minimum
      // setup budget. The first two round trips have no local guard yet.
      if (remaining() < maxBulkStatementMs + 3) throw new BulkNotStarted();
      const begun = await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      if (begun.command !== 'BEGIN') throw new BulkNotStarted();
      await guard.setup();
    } catch { throw new BulkNotStarted(); }
    let answer: T;
    try {
      answer = await work(guard.tx,guard.beginWrites);
      await guard.beforeCommit(terminal);
      guard.checkCommit();
    } catch (error) {
      try { clean = await guard.rollback(); }
      catch { throw new BulkUncertain(); }
      if (!clean) {
        if (guard.hasDispatchedWrite()) throw new BulkUncertain();
        if (!(error instanceof BulkRefused)) throw new BulkDiscarded(error);
      }
      throw error;
    }
    try {
      const result = await client.query('COMMIT');
      if (result.command !== 'COMMIT') throw new BulkUncertain();
      clean = true;
      return answer;
    } catch { throw new BulkUncertain(); }
  } finally {
    // A delayed acknowledgement can consume the cleanup allowance. Never
    // recycle an uncertain connection or start follow-up work on stale time.
    try { client.release(!clean || remaining()+cleanupMs < releaseReserveMs); }
    catch {
      try { await client.end(); } catch { /* report only the operation */ }
      console.warn('Bulk task connection cleanup failed');
    }
  }
}

function terminalClock(ctx: BulkContext, tx: DbTransaction) {
  if (ctx.principal_kind !== 'oauth') return undefined;
  return bulkCredentialError(tx,ctx,false).then(denied => {
    if (denied) throw new BulkExpired();
  });
}

// A single hot identity can use an owner and a database waiter. Other
// requests wait outside the four-connection pool. No result, credential
// check or access decision is shared, even between identical calls.
type BulkLane = {active: number; waiting: Set<() => void>};
const bulkLanes = new Map<string | symbol, BulkLane>();
// Across keys allow one extra same-key database waiter per process.
// Two hot keys then occupy at most three of the four ordinary slots.
let extraBulkWaiter = false;

async function enterBulkLane(key: string | symbol, remaining: Remaining) {
  const waitMs = Math.min(10000, remaining() - checkoutMs);
  if (waitMs < 0) return undefined;
  let lane = bulkLanes.get(key);
  if (!lane) {
    if (occupied >= bulkCapacity) return undefined;
    lane = {active: 0, waiting: new Set()};
    bulkLanes.set(key, lane);
  }
  const current = lane;
  if (!current.active) { current.active++; occupied++; }
  else if (current.active === 1 && !extraBulkWaiter && occupied < bulkCapacity) {
    occupied++;
    extraBulkWaiter = true;
    current.active++;
  } else {
    if (waitMs < 1 || current.waiting.size >= 64) return undefined;
    const admitted = await new Promise<boolean>(resolve => {
      const admit = () => { clearTimeout(timer); resolve(true); };
      const timer = setTimeout(() => {
        current.waiting.delete(admit);
        resolve(false);
      }, waitMs);
      current.waiting.add(admit);
    });
    if (!admitted) return undefined;
  }
  return () => {
    const next = current.waiting.values().next().value;
    if (next) {
      current.waiting.delete(next);
      next();
    } else {
      occupied--;
      if (--current.active === 0) bulkLanes.delete(key);
      else extraBulkWaiter = false;
    }
  };
}

// A busy answer reveals an in-flight identity. Hold the membership and
// credential together on a fresh checkout after discarding the waiter.
async function bulkRollback(failure: unknown, ctx: BulkContext, advisory: boolean, keyed: boolean,
  remaining: Remaining, priorReceipt: boolean) {
  const error = failure instanceof BulkDiscarded ? failure.failure : failure;
  if (error instanceof BulkTaskUpdateError) return errorResult(`${error.code}: ${error.message}`);
  if (error instanceof BulkExpired) return errorResult(new McpWriteError('FORBIDDEN').message);
  const pg = error as {code?: string; cause?: {code?: string}} | undefined;
  const code = pg?.cause?.code ?? pg?.code;
  // Rolling back this attempt says nothing about a previous submission.
  if (priorReceipt) return errorResult(new McpWriteError('UNKNOWN_COMPLETION').message);
  if (error instanceof BulkDeadline || pg?.cause instanceof BulkDeadline || code === '57014' || remaining() < 1) {
    return noBulkChange();
  }
  if (code !== '55P03' && code !== '40P01' && code !== '40001') {
    if (failure instanceof BulkDiscarded) return noBulkChange();
    return errorResult(new McpWriteError('INVALID_EFFECT_RESULT').message);
  }
  if (!keyed || !advisory || remaining() < checkoutMs) return noBulkChange();
  try {
    const allowed = await withBulkClient(remaining,async tx => {
      const actor = await lockHumanBulkActor(tx,{orgId:ctx.org_id,userId:ctx.user_id});
      return !!actor && !await bulkCredentialError(tx,ctx,true);
    },tx => terminalClock(ctx,tx));
    if (allowed && remaining() > 0) return errorResult(new McpWriteError('INTENT_BUSY').message);
  } catch {
    // No mutation in this transaction. Never expose an unverified busy state.
  }
  return noBulkChange();
}

export async function humanTaskBulkUpdate(args: BulkArgs, ctx: BulkContext): Promise<ToolResult> {
  const remaining = bulkBudget(ctx);
  const scopeError = requireScope(ctx, 'write:tasks');
  if (scopeError) return scopeError;
  if (ctx.principal_kind !== undefined && ctx.principal_kind !== 'human' && ctx.principal_kind !== 'oauth') {
    return errorResult(new McpWriteError('FORBIDDEN').message);
  }
  const parsed = bulkTaskUpdateSchema.safeParse({ task_ids: args.task_ids, updates: args.updates });
  if (!parsed.success) return errorResult(parsed.error.issues[0]?.message ?? 'Invalid bulk task update');
  const ids = [...new Set(parsed.data.task_ids)];
  const client = ctx.client_id ?? 'personal-token:' + (ctx.token_id ?? 'unknown');
  const intent = bulkIdentity(args, ctx, client);
  const retry = intent && bulkReplay(ctx, parsed.data, ids, intent.identity);
  const unknown = intent
    ? errorResult(new McpWriteError('UNKNOWN_COMPLETION').message)
    : {...errorResult(new McpWriteError('UNKEYED_COMPLETION_UNKNOWN').message),
      structuredContent: {code:'UNKEYED_COMPLETION_UNKNOWN'}};
  // Each unkeyed submission occupies its own slot and evaluates live targets.
  const leave = await enterBulkLane(intent?.lock ?? Symbol(),remaining);
  if (!leave) return noBulkChange();
  const releaseLane = leave;
  let priorReceipt = false;
  let authorized = false;
  let advisory = false;
  let afterCommit: (() => Promise<void>) | undefined;
  // Register while rollback is still possible. An already-closed response
  // may call finish synchronously, so gate it on the final transaction outcome.
  let settle: ((deliver: boolean) => void) | undefined;
  let handedOff = false;
  const finish = async () => {
    try { await afterCommit?.(); }
    catch { console.warn('Bulk task post-commit delivery failed'); }
  };
  function registerDelivery() {
    const register = ctx.afterResponse;
    if (!register) {
      if (ctx.principal_kind !== undefined) throw new BulkRefused(noBulkChange());
      return; // Direct domain callers have no response lifecycle.
    }
    const ready = new Promise<boolean>(resolve => { settle = resolve; });
    let completion: Promise<void> | undefined;
    const deliver = () => completion ??= ready.then(async committed => {
      if (!committed) return;
      try { await finish(); }
      finally { releaseLane(); }
    });
    try { register(deliver); }
    catch { throw new BulkRefused(noBulkChange()); }
  }
  const run = async (tx: DbTransaction, beginWrites: () => void) => {
    // Check advancing database time even though credential rows are locked.
    const checkExpiry = async () => {
      if (ctx.principal_kind === 'oauth' && await bulkCredentialError(tx,ctx,false)) throw new BulkExpired();
    };
    if (intent) {
      const before = await bulkPreflight(tx,ctx);
      if (before) throw new BulkRefused(before);
      advisory = true;
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${intent.lock}, 0))`);
      advisory = false;
    }
    // A separate read-committed statement sees the winner after the wait.
    const viewer = await lockHumanBulkActor(tx,{orgId:ctx.org_id,userId:ctx.user_id});
    if (!viewer) throw new BulkRefused(errorResult('Workspace membership required'));
    const denied = await bulkCredentialError(tx,ctx,true);
    if (denied) throw new BulkRefused(denied);
    authorized = true;
    if (intent && retry) {
      const [existing] = await tx.select({metadata: oauthAuditEvents.metadata}).from(oauthAuditEvents)
        .where(and(eq(oauthAuditEvents.org_id,ctx.org_id), eq(oauthAuditEvents.user_id,ctx.user_id),
          eq(oauthAuditEvents.client_id,client), eq(oauthAuditEvents.event,'mcp_idempotency_result'),
          sql`${oauthAuditEvents.metadata}->>'tool_name' = 'task_bulk_update'`,
          sql`${oauthAuditEvents.metadata}->>'idempotency_key' = ${intent.capped}`))
        .orderBy(desc(oauthAuditEvents.created_at)).limit(1);
      if (existing) {
        priorReceipt = true;
        return retry.replay(viewer,existing.metadata?.result);
      }
    }

    let prepared = false;
    const beforeWrite = async (historyOnly = false) => {
      if (prepared) return;
      registerDelivery();
      // A history-only insert is followed immediately by the terminal
      // credential check. Expiry there rolls back the whole transaction.
      if (!historyOnly) await checkExpiry();
      beginWrites();
      prepared = true;
    };
    const effect = await viewer.bulkUpdateHumanTasks(parsed.data,beforeWrite);
    const summary = bulkSummary(effect.summary);
    const answer = textResult(summary);
    if (!prepared) await beforeWrite(!intent);
    // Settings and activity filter the count against current task access.
    // Unkeyed history has no lookup identity or replay proof.
    const {updated,updated_ids,fields} = summary;
    const record = intent && retry
      ? {idempotency_key:intent.capped, fallback_signature:null, fallback_window_seconds:null, result:retry.storedAs(answer)}
      : {idempotency_key:null, result:textResult({updated,updated_ids,fields})};
    await tx.insert(oauthAuditEvents).values({
      org_id:ctx.org_id, user_id:ctx.user_id, client_id:client,
      event:'mcp_idempotency_result', created_at:sql`statement_timestamp() AT TIME ZONE 'UTC'`,
      metadata:{tool_name:'task_bulk_update', grant_id:ctx.grant_id ?? null,
        principal_kind:ctx.principal_kind ?? 'human', ...record},
    });
    afterCommit = effect.afterCommit;
    return answer;
  };
  try {
    if (remaining() < checkoutMs) return noBulkChange();
    let result: ToolResult;
    try {
      result = await withBulkClient(remaining,async (tx,beginWrites) => {
        try { return await run(tx,beginWrites); }
        catch (error) {
          if (authorized && error instanceof BulkTaskUpdateError) await terminalClock(ctx,tx);
          throw error;
        }
      }, tx => authorized ? terminalClock(ctx,tx) : undefined);
    } catch (error) {
      if (error instanceof BulkRefused) return error.answer;
      if (error instanceof BulkNotStarted) return noBulkChange();
      if (error instanceof BulkUncertain) return unknown;
      return await bulkRollback(error,ctx,advisory,!!intent,remaining,priorReceipt);
    }
    if (settle) {
      handedOff = true;
      settle(true);
    } else await finish();
    return result;
  } finally {
    if (!handedOff) {
      settle?.(false);
      leave();
    }
  }
}

export async function humanProjectList(args: { query?: string; include_archived?: boolean; limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace');
  if (scopeError) return scopeError;
  const query = (args.query ?? '').trim().toLowerCase();
  const limit = Math.min(Math.max(1, args.limit ?? 50), 100);
  const rows = await db.execute(sql`
    SELECT p.id, p.name, p.prefix, p.lead_id, lead.name AS lead_name, p.is_archived, p.created_at, p.updated_at,
           count(t.id) FILTER (WHERE t.is_deleted = false AND t.status NOT IN ('done', 'cancelled'))::int AS open_tasks
    FROM projects p
    LEFT JOIN users lead ON lead.id = p.lead_id
    LEFT JOIN tasks t ON t.project_id = p.id AND t.org_id = p.org_id
      AND ${visibleTaskSql(ctx.user_id, taskAliasColumns('t'))}
    WHERE p.org_id = ${ctx.org_id} AND ${activeHumanMemberSql(ctx)}
      AND p.is_deleted = false
      AND ${visibleProjectSql(ctx.user_id, projectAliasColumns('p'))}
      AND (${args.include_archived ? sql`true` : sql`p.is_archived = false`})
      AND (${query ? sql`lower(p.name) LIKE ${`%${query}%`} OR lower(p.prefix) LIKE ${`%${query}%`}` : sql`true`})
    GROUP BY p.id, p.name, p.prefix, p.lead_id, lead.name, p.is_archived, p.created_at, p.updated_at
    ORDER BY p.updated_at DESC
    LIMIT ${limit}
  `);
  return textResult((rows as any).rows ?? []);
}

export async function humanResolveProject(args: { query?: string; limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace');
  if (scopeError) return scopeError;
  const query = args.query?.trim();
  if (!query) return errorResult('resolve_project requires query');
  const lookupQuery = query.includes('-') ? (query.split('-')[0] ?? query) : query;
  const rows = await db.execute(sql`
    SELECT p.id, p.name, p.prefix, p.lead_id, lead.name AS lead_name, p.is_archived, p.updated_at
    FROM projects p
    LEFT JOIN users lead ON lead.id = p.lead_id
    WHERE p.org_id = ${ctx.org_id} AND ${activeHumanMemberSql(ctx)}
      AND p.is_deleted = false
      AND p.is_archived = false
      AND ${visibleProjectSql(ctx.user_id, projectAliasColumns('p'))}
    ORDER BY p.updated_at DESC
    LIMIT 200
  `);
  const projectsRows = (((rows as any).rows ?? []) as Array<Record<string, unknown>>)
    .map((project) => ({ ...project, is_deleted: false })) as Array<{
      id: string;
      name: string;
      prefix: string | null;
      is_archived: boolean;
      is_deleted: boolean;
      [key: string]: unknown;
    }>;
  const resolution = resolveProjectTargetFromRows(projectsRows, { projectName: lookupQuery });
  const limit = Math.min(Math.max(1, args.limit ?? 5), 20);
  const candidates = resolution.candidates.slice(0, limit);
  return textResult({
    query,
    status: resolution.status === 'missing' ? 'not_found' : resolution.status,
    selected: resolution.status === 'resolved' ? resolution.project : null,
    candidates,
    needs_confirmation: resolution.status !== 'resolved',
    confidence: candidates[0]?.confidence ?? 0,
  });
}

export async function humanProjectGet(args: { project_id?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace');
  if (scopeError) return scopeError;
  if (!args.project_id) return errorResult('project_get requires project_id');
  const rows = await db.execute(sql`
    SELECT p.id, p.name, p.prefix, p.description, p.lead_id, lead.name AS lead_name, p.is_archived, p.created_at, p.updated_at,
           count(t.id) FILTER (WHERE t.is_deleted = false)::int AS total_tasks,
           count(t.id) FILTER (WHERE t.is_deleted = false AND t.status NOT IN ('done', 'cancelled'))::int AS open_tasks,
           count(t.id) FILTER (WHERE t.is_deleted = false AND t.status = 'done')::int AS done_tasks
    FROM projects p
    LEFT JOIN users lead ON lead.id = p.lead_id
    LEFT JOIN tasks t ON t.project_id = p.id AND t.org_id = p.org_id
      AND ${visibleTaskSql(ctx.user_id, taskAliasColumns('t'))}
    WHERE p.org_id = ${ctx.org_id} AND ${activeHumanMemberSql(ctx)}
      AND p.id = ${args.project_id}
      AND p.is_archived = false
      AND p.is_deleted = false
      AND ${visibleProjectSql(ctx.user_id, projectAliasColumns('p'))}
    GROUP BY p.id, p.name, p.prefix, p.description, p.lead_id, lead.name, p.is_archived, p.created_at, p.updated_at
    LIMIT 1
  `);
  const project = ((rows as any).rows ?? [])[0];
  if (!project) return errorResult('project_get: project not found');
  const linkedSpaces = await db.execute(sql`
    SELECT s.id, ${currentRoomNameSql(ctx)} AS name, s.type
    FROM project_spaces ps
    JOIN spaces s ON s.id = ps.space_id AND s.org_id = ${ctx.org_id}
    LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = ${ctx.user_id}
    WHERE ps.project_id = ${args.project_id} AND ${activeHumanMemberSql(ctx)}
      AND ${readableSpaceSql(ctx.user_id, sql`s.id`, sql`s.org_id`)}
      AND s.is_archived = false
    ORDER BY name ASC
  `);
  return textResult({ project, linked_spaces: (linkedSpaces as any).rows ?? [] });
}

// This capability belongs to the server, never to the caller or the wire
// arguments. Only a complete historical match or serialized evidence of
// absence can admit an existing operation into its first receipt transaction.
type TaskHistory = (tx: DbTransaction, scope: McpIntentScope, payload: Record<string, unknown>) => Promise<LegacyResult>;
const unresolvedHistory: TaskHistory = async () => ({status: 'unknown'});

export function taskWritersWithHistory(history: TaskHistory) {
  return {
    humanTaskCreate: taskCreate.bind(null, history),
    humanTaskBulkUpdate,
    humanTaskUpdate: taskUpdate.bind(null, history),
    humanTaskTransition: taskTransition.bind(null, history),
    humanCommentOnTask: commentOnTask.bind(null, history),
    humanTaskSavedViewCreate: taskSavedViewCreate.bind(null, history),
  };
}

export const {humanTaskCreate, humanTaskUpdate, humanTaskTransition,
  humanTaskSavedViewCreate} = taskWritersWithHistory(unresolvedHistory);

type TaskEffect = {
  id: string;
  answer: ToolResult;
  afterCommit?: () => Promise<void>;
};

async function keyedTaskWrite(
  history: TaskHistory, operation: string, args: Record<string, unknown>, ctx: HumanToolContext,
  effect: (tx: DbTransaction) => Promise<TaskEffect | ToolResult>,
  project: (tx: DbTransaction, id: string) => Promise<ToolResult | undefined>,
) {
  const {idempotency_key: key, ...payload} = args;
  let fresh: TaskEffect | undefined;
  let refusal: ToolResult | undefined;
  const result = await withIdempotency(operation, args, ctx, async () => {
    throw new McpWriteError('VALIDATION_ERROR');
  }, {transaction: {
    authorize: async () => ctx.scopes.includes('write:tasks'),
    compatibility: tx => history(tx, writeScope(operation, key as string, ctx), payload),
    effect: async tx => {
      const outcome = await effect(tx);
      if ('content' in outcome) {
        if (outcome.isError) refusal = outcome;
        throw new McpWriteError('INVALID_EFFECT_RESULT');
      }
      fresh = outcome;
      return outcome.id;
    },
    project: async (tx, id) => {
      const current = await project(tx, id);
      if (!current) {
        if (fresh) throw new McpWriteError('INVALID_EFFECT_RESULT');
        return undefined;
      }
      if (fresh) return fresh.answer;
      if (ctx.role !== 'guest') return current;
      if (operation === 'task_create') return textResult({status:'already_completed', replayed:true});
      return textResult({status:'already_completed', replayed:true,
        message:'This request was already completed. Read the current state with the matching read tool.'});
    },
  }});
  if (refusal) return refusal;
  if (!result.isError) await fresh?.afterCommit?.();
  return result;
}

// Legacy answers are references only. A write scope alone does not grant a fresh task read.
async function replayTask(tx: DbTransaction, ctx: HumanToolContext, id: string, taskId = id, comment = false) {
  if (!comment && taskId !== id) return undefined;
  const {rows: [visible]} = await tx.execute(sql`
    SELECT t.id FROM tasks t JOIN projects p ON p.id = t.project_id AND p.org_id = t.org_id
    ${comment ? sql`JOIN task_comments c ON c.task_id = t.id AND c.org_id = t.org_id` : sql``}
    WHERE t.id = ${taskId} AND ${visibleTaskRead(ctx)}
      ${comment ? sql`AND c.id = ${id} AND NOT c.is_deleted AND c.user_id = ${ctx.user_id}` : sql``}
    FOR SHARE`);
  return visible ? textResult({id}) : undefined;
}

// Employee job dispatch and channel events currently use a separate commit.
// Hold those effects until they can be enqueued with the receipt.
async function requireLocalAssignees(tx: DbTransaction, ctx: HumanToolContext, ids: string[]) {
  const unique = [...new Set(ids)];
  if (!unique.length) return;
  const viewer = {orgId:ctx.org_id, userId:ctx.user_id, guest:ctx.role === 'guest'};
  const local = await tx.select({id:users.id, name:users.name, email:visibleEmailSql(viewer, users.id, users.email)}).from(users).innerJoin(orgMembers, and(
    eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, ctx.org_id), eq(orgMembers.is_active, true),
  )).where(and(inArray(users.id, unique), personVisibleSql(viewer, users.id), eq(users.kind, 'human'), eq(users.is_agent, false),
    sql`NOT EXISTS (SELECT 1 FROM ${agentEmployees} WHERE ${agentEmployees.user_id} = ${users.id}
      AND ${agentEmployees.org_id} = ${ctx.org_id})`)).orderBy(users.id).for('share');
  if (local.length !== unique.length) throw new McpWriteError('UNKNOWN_COMPLETION');
  return local;
}

export function readableSourceMessageCondition(ctx: HumanToolContext, id: string | SQL) {
  return and(eq(messages.id, id), eq(messages.org_id, ctx.org_id), eq(messages.is_deleted, false),
    activeHumanMemberSql(ctx), readableSpaceSql(ctx.user_id, messages.space_id, messages.org_id));
}

function visibleTaskSource(ctx: HumanToolContext) {
  if (requireScope(ctx, 'read:messages')) return sql`NULL::text`;
  return sql`(SELECT ${messages.id} FROM ${messages}
    WHERE ${readableSourceMessageCondition(ctx, sql`t.source_message_id`)})`;
}

// Recheck references returned by helpers that read or commit before projection.
export async function readableSourceIds(ctx: HumanToolContext, candidates: unknown[]) {
  const ids = [...new Set(candidates.filter((id): id is string => typeof id === 'string' && !!id))];
  if (!ids.length || requireScope(ctx, 'read:messages')) return new Set<string>();
  const rows = await db.select({id: messages.id}).from(messages).where(and(
    inArray(messages.id, ids), eq(messages.org_id, ctx.org_id), eq(messages.is_deleted, false),
    activeHumanMemberSql(ctx), readableSpaceSql(ctx.user_id, messages.space_id, messages.org_id)));
  return new Set(rows.map(row => row.id));
}

type HumanTaskCreateArgs = {
  title?: string;
  description?: string;
  project_id?: string;
  project_name?: string;
  project_identifier?: string;
  assignee_id?: string;
  assignee_name?: string;
  assignee_email?: string;
  priority?: string;
  due_date?: string;
  start_date?: string;
  estimation?: string;
  source_message_id?: string;
  subtasks?: TaskBundleSubtaskInput[];
  idempotency_key?: string;
};

async function taskCreate(history: TaskHistory, args: HumanTaskCreateArgs, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:tasks');
  if (scopeError) return scopeError;
  const title = args.title?.trim();
  if (!title) return errorResult('task_create requires title');
  const priorityError = taskPriorityError(args.priority);
  if (priorityError) return errorResult(`task_create: ${priorityError}`);
  const sourceMessageId = args.source_message_id?.trim() || null;
  if (sourceMessageId) {
    const sourceScopeError = requireScope(ctx, 'read:messages');
    if (sourceScopeError) return sourceScopeError;
  }
  if (args.idempotency_key !== undefined) {
    return keyedTaskWrite(history, 'task_create', args, ctx, async tx => {
      // The shared fuzzy resolvers read the pool. Never consult them in a
      // receipt transaction or silently substitute a different assignee.
      let projectId = args.project_id?.trim();
      if (!projectId) {
        const identifier = args.project_identifier?.trim();
        const query = identifier?.split('-')[0] || args.project_name?.trim();
        const candidates = await tx.select({id:projects.id, name:projects.name, prefix:projects.prefix,
          is_archived:projects.is_archived, is_deleted:projects.is_deleted}).from(projects)
          .where(and(eq(projects.org_id, ctx.org_id), eq(projects.is_archived, false),
            eq(projects.is_deleted, false), visibleProjectSql(ctx.user_id)))
          .orderBy(desc(projects.updated_at)).limit(query ? 200 : 1);
        if (query) {
          const resolution = resolveProjectTargetFromRows(candidates, {projectName:query});
          if (resolution.status !== 'resolved') return errorResult('task_create: confirm an exact project ID.');
          projectId = resolution.project.id;
        } else projectId = candidates[0]?.id;
      }
      if (!projectId) return errorResult('task_create: no project available');
      try { validateTaskBundleSubtasks(args.subtasks); }
      catch (error) {
        return errorResult(error instanceof Error ? error.message : 'task_create: invalid subtasks');
      }
      if ((!args.assignee_id?.trim() && (args.assignee_name || args.assignee_email)) ||
          args.subtasks?.some(child => child.assignee_name && !child.assignee_id)) {
        return errorResult('VALIDATION_ERROR: Use exact assignee IDs for this request.');
      }
      const dueDate = parseOptionalDate(args.due_date, 'due_date');
      if (dueDate && 'content' in dueDate) return dueDate;
      const startDate = parseOptionalDate(args.start_date, 'start_date');
      if (startDate && 'content' in startDate) return startDate;
      const assigneeId = args.assignee_id?.trim() || null;
      const ids = [assigneeId, ...(args.subtasks ?? []).map(child => child.assignee_id?.trim())]
        .filter((id): id is string => !!id);
      const local = await requireLocalAssignees(tx, ctx, ids);
      const assignee = local?.find(row => row.id === assigneeId);
      const save = await prepareHumanTaskBundle({
        orgId: ctx.org_id, projectId, projectPrefix: 'TASK', createdBy: ctx.user_id, title,
        description: args.description, priority: args.priority ?? 'p2', assigneeId,
        dueDate: dueDate as Date | null, startDate: startDate as Date | null,
        estimation: args.estimation, sourceMessageId, subtasks: args.subtasks,
      }, {exactAssigneeIds:true});
      let bundle;
      try { bundle = await save(tx); }
      catch (err) {
        if (err instanceof HumanTaskBundleRefusal) return errorResult(err.message);
        throw err;
      }
      const task = bundle.parent;
      return {id: task.id, answer: textResult(requireScope(ctx, 'read:tasks') ? {id:task.id}
        : {...task, task_key: task.identifier, project_name:bundle.projectName,
          assignee_name:assignee?.name ?? null, assignee_email:assignee?.email ?? null, subtasks: bundle.subtasks})};
    }, (tx, id) => replayTask(tx, ctx, id));
  }
  return withActiveReplay('task_create', args, ctx, async () => {
    // A retained room link or lead assignment alone does not establish workspace membership.
    if (sourceMessageId) {
      const [source] = await db.select({id: messages.id}).from(messages)
        .where(readableSourceMessageCondition(ctx, sourceMessageId)).limit(1);
      if (!source) return errorResult('Source message not found or not visible');
    } else if (!await getActiveOrgMembership(ctx.org_id, ctx.user_id)) {
      return errorResult('Workspace membership required');
    }
    const projectResult = await resolveProjectForHumanTask(ctx, args);
    if (projectResult.error) return projectResult.error;
    const project = projectResult.project;
    if (!project) return errorResult('task_create: no project available');

    const assigneeResult = await resolveActiveMember(ctx, {
      user_id: args.assignee_id,
      email: args.assignee_email,
      name: args.assignee_name,
      label: 'task_create assignee',
    });
    if (assigneeResult.error) return assigneeResult.error;

    const dueDate = parseOptionalDate(args.due_date, 'due_date');
    if (dueDate && 'content' in dueDate) return dueDate;
    const startDate = parseOptionalDate(args.start_date, 'start_date');
    if (startDate && 'content' in startDate) return startDate;

    const subtasks = Array.isArray(args.subtasks) ? args.subtasks : null;
    let bundle;
    try {
      const save = await prepareHumanTaskBundle({
        orgId: ctx.org_id,
        projectId: project.id,
        projectPrefix: project.prefix ?? 'TASK',
        projectName: project.name,
        createdBy: ctx.user_id,
        title,
        description: args.description,
        priority: args.priority ?? 'p2',
        assigneeId: assigneeResult.user?.id ?? null,
        dueDate: dueDate as Date | null,
        startDate: startDate as Date | null,
        estimation: typeof args.estimation === 'string' && args.estimation.trim() ? args.estimation.trim() : null,
        sourceMessageId,
        subtasks,
      });
      const outcome = await runUnkeyedTaskCreate(ctx, save);
      if ('failure' in outcome) return outcome.failure;
      bundle = outcome.value;
    } catch (err) {
      // Only reproduce messages from the pure input validator. Database errors may contain query parameters.
      try { validateTaskBundleSubtasks(subtasks); }
      catch (validation) {
        if (validation instanceof Error) return errorResult(validation.message);
      }
      if (err instanceof HumanTaskBundleRefusal) return errorResult(err.message);
      if (err instanceof Error) {
        if (err.message.startsWith('task_create: ambiguous subtask assignee "')) return errorResult('task_create: ambiguous subtask assignee');
        if (err.message.startsWith('task_create: subtask assignee "')) return errorResult('task_create: subtask assignee not found');
      }
      return errorResult('task_create: Could not create task');
    }
    const task = bundle.parent;
    for (const assignedTask of bundle.allTasks) {
      if (!assignedTask.assignee_id) continue;
      await dispatchAgentEmployeeTask({
        taskId: assignedTask.id,
        orgId: ctx.org_id,
        assigneeUserId: assignedTask.assignee_id,
        assignedBy: ctx.user_id,
      });
    }
    if (requireScope(ctx, 'read:tasks')) return textResult({id: task.id});
    const sources = await readableSourceIds(ctx, bundle.allTasks.map(item => item.source_message_id));
    const projectSource = <T extends {source_message_id: string | null}>(item: T) =>
      item.source_message_id && !sources.has(item.source_message_id) ? {...item, source_message_id: null} : item;
    return textResult({
      ...projectSource(task),
      task_key: task.identifier,
      project_name: bundle.projectName,
      assignee_name: assigneeResult.user?.name ?? null,
      assignee_email: assigneeResult.user?.email ?? null,
      subtasks: bundle.subtasks.map(projectSource),
    });
  });
}

async function taskWriteResult(ctx: HumanToolContext, task: typeof tasks.$inferSelect, extra: Record<string, unknown> = {}, executor: Pick<typeof db, 'execute'> = db) {
  if (requireScope(ctx, 'read:tasks')) return textResult({ id: task.id });
  if (!task.parent_task_id && (!task.source_message_id || requireScope(ctx, 'read:messages'))) {
    return textResult({ ...task, source_message_id: null, ...extra });
  }
  const { rows: [row] } = await executor.execute<{parent_task_id: string | null; source_message_id: string | null}>(sql`
    SELECT ${visibleParentId(ctx)} AS parent_task_id, ${visibleTaskSource(ctx)} AS source_message_id
    FROM tasks t JOIN projects p ON p.id = t.project_id AND p.org_id = t.org_id
    WHERE t.id = ${task.id} AND ${visibleTaskRead(ctx)}
  `);
  if (!row) return textResult({ id: task.id });
  return textResult({ ...task, parent_task_id: row.parent_task_id, source_message_id: row.source_message_id, ...extra });
}

async function taskUpdate(history: TaskHistory, args: { task_id?: string; patch?: Record<string, unknown>; idempotency_key?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:tasks');
  if (scopeError) return scopeError;
  if (!args.task_id) return errorResult('task_update requires task_id');
  const taskId = args.task_id;
  const perform = async (outer?: DbTransaction) => {
    const patch = args.patch ?? {};
    const updates: Record<string, unknown> = {};
    if (typeof patch.title === 'string') updates.title = patch.title;
    if (typeof patch.description === 'string') updates.description = patch.description;
    if (patch.status !== undefined) {
      if (!validTaskStatus(patch.status)) return errorResult('task_update requires valid status: backlog, todo, in_progress, in_review, done, or cancelled');
      updates.status = patch.status;
    }
    if (patch.priority !== undefined) {
      const priorityError = taskPriorityError(patch.priority);
      if (priorityError) return errorResult(`task_update: ${priorityError}`);
      if (patch.priority !== null) updates.priority = patch.priority;
    }
    if (typeof patch.assignee_id === 'string' || patch.assignee_id === null) {
      updates.assignee_id = typeof patch.assignee_id === 'string' ? patch.assignee_id.trim() : null;
    }
    if (Object.keys(updates).length === 0) return errorResult('task_update requires at least one supported patch field');
    const write = async (tx: DbTransaction) => {
      const [existingTask] = await tx.select().from(tasks).where(and(eq(tasks.id, taskId), liveTaskAndProject(ctx), visibleTaskSql(ctx.user_id))).limit(1).for('update');
      if (!existingTask) return errorResult('task_update: task not found');
      // Compare under the lock so a complete no-op creates no activity.
      for (const key of ['assignee_id', 'status', 'priority', 'title', 'description'] as const) {
        if (updates[key] === existingTask[key]) delete updates[key];
      }
      // A guest may assign only people who share a space with them; anyone else
      // reads like a non-member (lib/people-visibility.ts).
      if (typeof updates.assignee_id === 'string') {
        const viewer = await peopleViewer(ctx.org_id, ctx.user_id, tx);
        const [member] = await tx
          .select({ id: orgMembers.id })
          .from(orgMembers)
          .where(and(eq(orgMembers.org_id, ctx.org_id), eq(orgMembers.user_id, updates.assignee_id), eq(orgMembers.is_active, true),
            personVisibleSql(viewer, orgMembers.user_id)))
          .limit(1).for('share');
        if (!member) return errorResult('task_update: assignee is not an active org member');
      }
      if (Object.keys(updates).length === 0) return {task: existingTask, existingTask};
      if (outer) {
        if (typeof updates.assignee_id === 'string') await requireLocalAssignees(tx, ctx, [updates.assignee_id]);
        else if (!('assignee_id' in updates) && updates.status && existingTask.assignee_id) {
          await requireLocalAssignees(tx, ctx, [existingTask.assignee_id]);
        }
      }
      const [task] = await tx.update(tasks).set(updates).where(and(eq(tasks.id, taskId), liveTaskAndProject(ctx), visibleTaskSql(ctx.user_id))).returning();
      if (!task) return errorResult('task_update: task not found');
      const activityEntries: Array<{ action: string; field: string; old_value: string | null; new_value: string | null }> = [];
      if (typeof updates.status === 'string' && updates.status !== existingTask.status) {
        activityEntries.push({ action: 'status_changed', field: 'status', old_value: existingTask.status, new_value: updates.status });
      }
      if (typeof updates.priority === 'string' && updates.priority !== existingTask.priority) {
        activityEntries.push({ action: 'priority_changed', field: 'priority', old_value: existingTask.priority, new_value: updates.priority });
      }
      if ('assignee_id' in updates && updates.assignee_id !== existingTask.assignee_id) {
        activityEntries.push({ action: 'assigned', field: 'assignee_id', old_value: existingTask.assignee_id ?? null, new_value: (updates.assignee_id as string | null) ?? null });
      }
      if (typeof updates.title === 'string' && updates.title !== existingTask.title) {
        activityEntries.push({ action: 'title_changed', field: 'title', old_value: existingTask.title, new_value: updates.title });
      }
      if (typeof updates.description === 'string' && updates.description !== (existingTask.description ?? null)) {
        activityEntries.push({ action: 'description_changed', field: 'description', old_value: existingTask.description ?? null, new_value: updates.description });
      }
      if (activityEntries.length === 0) {
        await tx.insert(taskActivity).values({ org_id: ctx.org_id, task_id: task.id, user_id: ctx.user_id, action: 'updated' });
      } else {
        await tx.insert(taskActivity).values(activityEntries.map((entry) => ({
          org_id: ctx.org_id,
          task_id: task.id,
          user_id: ctx.user_id,
          action: entry.action,
          field: entry.field,
          old_value: entry.old_value,
          new_value: entry.new_value,
        })));
      }
      return { task, existingTask };
    };
    const change = outer ? await write(outer) : await db.transaction(write);
    if ('content' in change) return change;
    const { task, existingTask } = change;
    if (outer) return taskWriteResult(ctx, task, {}, outer);
    const assigneeChanged = 'assignee_id' in updates && updates.assignee_id !== existingTask.assignee_id;
    if (assigneeChanged && task.assignee_id) {
      await dispatchAgentEmployeeTask({
        taskId: task.id,
        orgId: ctx.org_id,
        assigneeUserId: task.assignee_id,
        assignedBy: ctx.user_id,
      });
    }
    if (!assigneeChanged && typeof updates.status === 'string' && updates.status !== existingTask.status) {
      await publishTaskChannelEventForAssignee({
        orgId: ctx.org_id,
        task,
        actorUserId: ctx.user_id,
        kind: 'task.status_changed',
        idempotencyKey: `mcp:${task.id}:${existingTask.status}:${updates.status}`,
        payload: { old_status: existingTask.status, new_status: updates.status },
      });
    }
    return taskWriteResult(ctx, task);
  };
  if (args.idempotency_key === undefined) return perform();
  return keyedTaskWrite(history, 'task_update', args, ctx, async tx => {
    const answer = await perform(tx);
    return answer.isError ? answer : {id:taskId, answer};
  }, (tx, id) => replayTask(tx, ctx, id, taskId));
}

async function taskTransition(history: TaskHistory, args: { task_id?: string; status?: string; reason?: string; idempotency_key?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:tasks');
  if (scopeError) return scopeError;
  if (!args.task_id) return errorResult('task_transition requires task_id');
  if (!validTaskStatus(args.status)) return errorResult('task_transition requires valid status: backlog, todo, in_progress, in_review, done, or cancelled');
  const taskId = args.task_id;
  const status = args.status;
  const perform = async (outer?: DbTransaction) => {
    const write = async (tx: DbTransaction) => {
      const [existingTask] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, taskId), liveTaskAndProject(ctx), visibleTaskSql(ctx.user_id)))
        .limit(1).for('update');
      if (!existingTask) return errorResult('task_transition: task not found');
      if (existingTask.status === status) {
        return {task: existingTask, existingTask, project: undefined};
      }
      if (outer && existingTask.assignee_id) await requireLocalAssignees(tx, ctx, [existingTask.assignee_id]);
      const [task] = await tx
        .update(tasks)
        .set({ status })
        .where(and(eq(tasks.id, taskId), liveTaskAndProject(ctx), visibleTaskSql(ctx.user_id)))
        .returning();
      if (!task) return errorResult('task_transition: task not found');
      const [project] = await tx.select({ prefix: projects.prefix }).from(projects).where(and(eq(projects.id, task.project_id), eq(projects.org_id, ctx.org_id), eq(projects.is_deleted, false), activeHumanMemberSql(ctx), visibleProjectSql(ctx.user_id))).limit(1);
      await tx.insert(taskActivity).values({
        org_id: ctx.org_id,
        task_id: task.id,
        user_id: ctx.user_id,
        action: 'status_changed',
        field: 'status',
        old_value: existingTask.status,
        new_value: status,
      });
      return { task, existingTask, project };
    };
    const change = outer ? await write(outer) : await db.transaction(write);
    if ('content' in change) return change;
    const { task, existingTask, project } = change;
    if (existingTask.status === status) return taskWriteResult(ctx, task, { unchanged: true, task_key: null }, outer);
    if (!outer) await publishTaskChannelEventForAssignee({
      orgId: ctx.org_id,
      task,
      actorUserId: ctx.user_id,
      kind: 'task.status_changed',
      idempotencyKey: `mcp:${task.id}:${existingTask.status}:${status}`,
      projectPrefix: project?.prefix ?? null,
      payload: {
        old_status: existingTask.status,
        new_status: status,
        reason: args.reason ?? null,
      },
    });
    return taskWriteResult(ctx, task, {
      task_key: taskReference(project?.prefix ?? null, task.number),
      transition: {
        from: existingTask.status,
        to: status,
        reason: args.reason ?? null,
      },
    }, outer);
  };
  if (args.idempotency_key === undefined) return perform();
  return keyedTaskWrite(history, 'task_transition', args, ctx, async tx => {
    const answer = await perform(tx);
    return answer.isError ? answer : {id:taskId, answer};
  }, (tx, id) => replayTask(tx, ctx, id, taskId));
}

export async function humanCommentOnTask(args: Parameters<typeof commentOnTask>[1], ctx: HumanToolContext) {
  return commentOnTask(unresolvedHistory, args, ctx);
}

async function commentOnTask(history: TaskHistory, args: { task_id?: string; content?: string; idempotency_key?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:tasks');
  if (scopeError) return scopeError;
  if (!args.task_id) return errorResult('comment_on_task requires task_id');
  const taskId = args.task_id;
  const content = args.content?.trim();
  if (!content) return errorResult('comment_on_task requires content');
  if (isTaskCommentTooLong(content)) return errorResult(TASK_COMMENT_TOO_LONG_ERROR);
  const write = async (tx: DbTransaction) => {
    const [task] = await tx.select().from(tasks)
      .where(and(eq(tasks.id, taskId), liveTaskAndProject(ctx), visibleTaskSql(ctx.user_id)))
      .limit(1).for('share');
    if (!task) return undefined;
    if (args.idempotency_key !== undefined && task.assignee_id) await requireLocalAssignees(tx, ctx, [task.assignee_id]);
    const [comment] = await tx.insert(taskComments).values({
      org_id: ctx.org_id, task_id: taskId, user_id: ctx.user_id, content,
    }).returning();
    if (!comment) throw new McpWriteError('INVALID_EFFECT_RESULT');
    await enqueueNativeMentionPublication(tx, { orgId: ctx.org_id, userId: ctx.user_id },
      { kind: 'task_comment', id: comment.id }, content);
    await tx.insert(taskActivity).values({ org_id: ctx.org_id, task_id: taskId, user_id: ctx.user_id, action: 'commented' });
    return { task, comment };
  };
  if (args.idempotency_key !== undefined) {
    return keyedTaskWrite(history, 'comment_on_task', args, ctx, async tx => {
      const saved = await write(tx);
      if (!saved) return errorResult('comment_on_task: task not found');
      return {id:saved.comment.id, answer:textResult(requireScope(ctx, 'read:tasks') ? {id:saved.comment.id} : saved.comment)};
    }, (tx, id) => replayTask(tx, ctx, id, taskId, true));
  }
  const result = await db.transaction(write);
  if (!result) return errorResult('comment_on_task: task not found');
  const { task, comment } = result;
  await publishTaskChannelEventForAssignee({
    orgId: ctx.org_id,
    task,
    actorUserId: ctx.user_id,
    kind: 'task.commented',
    idempotencyKey: `comment:${comment.id}`,
    payload: {
      comment_id: comment.id,
      commenter_id: ctx.user_id,
      content,
    },
  });
  return textResult(comment);
}

type ProjectProgressArgs = {
  project_id?: string;
  project_identifier?: string;
  project_name?: string;
};

export async function humanProjectProgress(args: ProjectProgressArgs, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:tasks');
  if (scopeError) return scopeError;
  const projectId = args.project_id?.trim();
  const projectIdentifier = args.project_identifier?.trim();
  const projectName = args.project_name?.trim();
  const identifier = projectIdentifier ? projectIdentifier.toLowerCase() : '';
  const prefixIdentifier = identifier.includes('-') ? identifier.split('-')[0] : identifier;
  const hasSpecificProject = Boolean(projectId || projectIdentifier || projectName);
  const projectWhere = projectId
    ? sql`p.id = ${projectId}`
    : projectIdentifier
      ? sql`(lower(p.prefix) = ${prefixIdentifier} OR lower(p.name) = ${identifier} OR p.id = ${projectIdentifier})`
      : projectName
        ? sql`lower(p.name) = ${projectName.toLowerCase()}`
        : sql`true`;
  const rows = await db.execute(sql`
    SELECT
      p.id,
      p.name,
      p.prefix,
      p.updated_at,
      t.status,
      count(t.id)::int AS count,
      count(t.id) FILTER (WHERE t.status = 'done' AND t.updated_at >= now() - interval '7 days')::int AS done_last_7_days
    FROM projects p
    LEFT JOIN tasks t ON t.project_id = p.id
      AND t.org_id = p.org_id
      AND t.is_deleted = false
      AND ${visibleTaskSql(ctx.user_id, taskAliasColumns('t'))}
    WHERE p.org_id = ${ctx.org_id} AND ${activeHumanMemberSql(ctx)}
      AND p.is_deleted = false
      AND ${visibleProjectSql(ctx.user_id, projectAliasColumns('p'))}
      AND ${projectWhere}
    GROUP BY p.id, p.name, p.prefix, p.updated_at, t.status
    ORDER BY p.updated_at DESC
    LIMIT ${hasSpecificProject ? 20 : 200}
  `);
  const summaries = new Map<string, {
    project: { id: string; name: string; prefix: string | null };
    status_counts: Record<string, number>;
    total_tasks: number;
    open_tasks: number;
    done_tasks: number;
    cancelled_tasks: number;
    completion_rate: number;
    recent_velocity: { done_last_7_days: number };
  }>();

  for (const row of ((rows as any).rows ?? []) as Array<Record<string, unknown>>) {
    const id = String(row.id);
    const summary = summaries.get(id) ?? {
      project: { id, name: String(row.name), prefix: row.prefix == null ? null : String(row.prefix) },
      status_counts: {},
      total_tasks: 0,
      open_tasks: 0,
      done_tasks: 0,
      cancelled_tasks: 0,
      completion_rate: 0,
      recent_velocity: { done_last_7_days: 0 },
    };
    const status = row.status == null ? null : String(row.status);
    const count = Number(row.count ?? 0);
    if (status && count > 0) {
      summary.status_counts[status] = count;
      summary.total_tasks += count;
      if (status === 'done') summary.done_tasks += count;
      else if (status === 'cancelled') summary.cancelled_tasks += count;
      else summary.open_tasks += count;
    }
    summary.recent_velocity.done_last_7_days += Number(row.done_last_7_days ?? 0);
    summaries.set(id, summary);
  }

  const result = Array.from(summaries.values()).map((summary) => ({
    ...summary,
    completion_rate: summary.total_tasks > 0 ? Number((summary.done_tasks / summary.total_tasks).toFixed(2)) : 0,
  }));

  if (hasSpecificProject) {
    if (!result[0]) return errorResult('project_progress: project not found');
    return textResult(result[0]);
  }

  return textResult({ projects: result });
}

async function projectWriteResult(ctx: HumanToolContext, project: typeof projects.$inferSelect, outcome: Record<string, boolean>) {
  if (requireScope(ctx, 'read:workspace')) return textResult({ ...outcome, project: {id: project.id} });
  return textResult({ ...outcome, project: await projectForViewer(ctx, project), url: `/tasks?project=${project.id}` });
}

export async function humanProjectCreate(args: Record<string, unknown>, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:workspace'); if (scopeError) return scopeError;
  if (suppliedKey(args)) {
    if (ctx.role === 'guest') return textResult({ error: "project_create: Guests can't create projects; ask a member", code: 'FORBIDDEN' }, true);
    return rejectKey(ctx, true);
  }
  return withActiveReplay('project_create', args, ctx, async () => {
    const name = typeof args.name === 'string' ? args.name.trim() : '';
    const prefix = typeof args.prefix === 'string' ? args.prefix.trim().toUpperCase() : '';
    if (!name || !/^[A-Z0-9]{2,6}$/.test(prefix)) return errorResult('name and a unique 2-6 character alphanumeric prefix are required');
    // As on POST /api/projects: a guest cannot create a project, with or
    // without a lead. A new one is connected to nothing they can see
    // (lib/project-visibility.ts), and the prefix check would tell them which
    // prefixes other projects use.
    if ((await peopleViewer(ctx.org_id, ctx.user_id)).guest) {
      return textResult({ error: "project_create: Guests can't create projects; ask a member", code: 'FORBIDDEN' }, true);
    }
    const leadResult = await resolveActiveMember(ctx, { user_id: args.lead_id, label: 'project_create lead' });
    if (leadResult.error) return leadResult.error;
    const [duplicate] = await db.select({ id: projects.id }).from(projects).where(and(eq(projects.org_id, ctx.org_id), eq(projects.prefix, prefix))).limit(1);
    if (duplicate) return errorResult(`Project prefix ${prefix} is already in use`);
    const [created] = await db.insert(projects).values({ org_id: ctx.org_id, name, prefix, description: typeof args.description === 'string' ? args.description : null, color: typeof args.color === 'string' ? args.color : null, icon: typeof args.icon === 'string' ? args.icon : null, lead_id: leadResult.user?.id ?? null }).returning();
    return projectWriteResult(ctx, created!, {created: true});
  }, projectOrViewReplay(ctx, 'project'));
}

/** A project row as the caller may see it: a guest is not shown the task counter, which counts hidden tasks too (task-visibility.ts). */
async function projectForViewer<T extends { task_counter: number }>(ctx: HumanToolContext, project: T): Promise<T | (Omit<T, 'task_counter'> & { task_counter: null })> {
  return (await peopleViewer(ctx.org_id, ctx.user_id)).guest ? { ...project, task_counter: null } : project;
}

export async function humanProjectUpdate(args: Record<string, unknown>, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:workspace'); if (scopeError) return scopeError;
  if (typeof args.project_id !== 'string') return errorResult('project_id is required');
  if (args.name !== undefined && !projectNameSchema.safeParse(args.name).success) return errorResult('name must be a non-empty string');
  if (suppliedKey(args)) {
    if (ctx.role === 'guest' && args.lead_id !== undefined) {
      return textResult({ error: 'project_update: a guest cannot change a project lead', code: 'FORBIDDEN' }, true);
    }
    return rejectKey(ctx, true);
  }
  return withActiveReplay('project_update', args, ctx, async () => {
    if (!(await userCanSeeProject(ctx, args.project_id as string))) return errorResult('Project not found');
    const updates: Record<string, unknown> = {};
    for (const field of ['name', 'description', 'color', 'icon'] as const) if (args[field] !== undefined) updates[field] = args[field];
    // A project's lead reads all of its tasks, so a guest, who sees only the
    // tasks of their projects (task-visibility.ts), cannot change who leads one.
    if (args.lead_id !== undefined && (await peopleViewer(ctx.org_id, ctx.user_id)).guest) {
      return textResult({ error: 'project_update: a guest cannot change a project lead', code: 'FORBIDDEN' }, true);
    }
    // Only an owner, an admin or the current lead may change who leads a
    // project (lib/project-lead.ts), as on PATCH /api/projects/:id: checked
    // before the new lead is looked up, and applied only while the lead is
    // still the one it was checked against. An unchanged lead is not written.
    let expectedLead: string | null | undefined;
    if (args.lead_id !== undefined) {
      const [current] = await db.select({ lead_id: projects.lead_id }).from(projects)
        .where(and(eq(projects.id, args.project_id as string), eq(projects.org_id, ctx.org_id))).limit(1);
      // A member id (trimmed) or null; a blank id means no lead, as the
      // member lookup reads it.
      if (args.lead_id !== null && typeof args.lead_id !== 'string') return errorResult('project_update: lead_id must be a member id or null');
      const requested = typeof args.lead_id === 'string' && args.lead_id.trim() ? args.lead_id.trim() : null;
      if (current && requested !== current.lead_id) {
        const refusal = await projectLeadChangeRefusal(ctx.org_id, ctx.user_id, current.lead_id);
        if (refusal) return textResult({ error: `project_update: ${refusal.error}`, code: refusal.code }, true);
        expectedLead = current.lead_id;
        if (requested === null) updates.lead_id = null;
        else {
          const leadResult = await resolveActiveMember(ctx, { user_id: requested, label: 'project_update lead' });
          if (leadResult.error) return leadResult.error;
          updates.lead_id = leadResult.user?.id ?? null;
        }
      }
    }
    if (Object.keys(updates).length === 0) {
      if (args.lead_id !== undefined) {
        const [unchanged] = await db.select().from(projects).where(and(eq(projects.id, args.project_id as string), eq(projects.org_id, ctx.org_id),
          activeHumanMemberSql(ctx), eq(projects.is_deleted, false), visibleProjectSql(ctx.user_id))).limit(1);
        if (!unchanged) return errorResult('Project not found');
        return projectWriteResult(ctx, unchanged, {updated: false});
      }
      return errorResult('At least one editable project field is required');
    }
    const [updated] = await db.update(projects).set(updates).where(and(eq(projects.id, args.project_id as string), eq(projects.org_id, ctx.org_id),
      activeHumanMemberSql(ctx), eq(projects.is_deleted, false), visibleProjectSql(ctx.user_id),
      expectedLead !== undefined ? leadChangeWriteCondition(ctx.org_id, ctx.user_id, expectedLead) : undefined)).returning();
    if (!updated) {
      if (expectedLead === undefined || !await userCanSeeProject(ctx, args.project_id as string)) return errorResult('Project not found');
      const refusal = await projectLeadChangeRefusal(ctx.org_id, ctx.user_id, expectedLead);
      if (refusal) return textResult({ error: `project_update: ${refusal.error}`, code: refusal.code }, true);
      return textResult({ error: 'project_update: the project lead changed meanwhile; read the project and try again', code: 'CONFLICT' }, true);
    }
    return projectWriteResult(ctx, updated, {updated: true});
  }, projectOrViewReplay(ctx, 'project'));
}

export async function humanProjectArchive(args: Record<string, unknown>, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:workspace'); if (scopeError) return scopeError;
  if (typeof args.project_id !== 'string') return errorResult('project_id is required');
  if (suppliedKey(args)) {
    const denied = await rejectKey(ctx, true);
    if (!denied.structuredContent || ctx.role === 'owner' || ctx.role === 'admin') return denied;
    const [visible] = await db.select({ lead_id: projects.lead_id }).from(projects).where(and(
      eq(projects.id, args.project_id), eq(projects.org_id, ctx.org_id), eq(projects.is_deleted, false), visibleProjectSql(ctx.user_id))).limit(1);
    if (!visible) return errorResult('Project not found');
    const refusal = await projectLifecycleRefusal(ctx.org_id, ctx.user_id, visible.lead_id);
    return refusal ? textResult({ error: `project_archive: ${refusal.error}`, code: refusal.code }, true) : denied;
  }
  return withActiveReplay('project_archive', args, ctx, async () => {
    // Owner, admin or current lead only, never a guest, as REST (lib/project-lifecycle.ts), in the write itself.
    const [updated] = await db.update(projects).set({ is_archived: args.archived !== false }).where(and(eq(projects.id, args.project_id as string), eq(projects.org_id, ctx.org_id), eq(projects.is_deleted, false), visibleProjectSql(ctx.user_id), projectLifecycleWriteCondition(ctx.org_id, ctx.user_id))).returning();
    if (!updated) {
      const [visible] = await db.select({ lead_id: projects.lead_id }).from(projects).where(and(eq(projects.id, args.project_id as string), eq(projects.org_id, ctx.org_id), eq(projects.is_deleted, false), visibleProjectSql(ctx.user_id))).limit(1);
      const refusal = visible ? await projectLifecycleRefusal(ctx.org_id, ctx.user_id, visible.lead_id) : null;
      if (refusal) return textResult({ error: `project_archive: ${refusal.error}`, code: refusal.code }, true);
    }
    return updated ? projectWriteResult(ctx, updated, {archived: updated.is_archived}) : errorResult('Project not found');
  }, projectOrViewReplay(ctx, 'project'));
}

export async function humanTaskSavedViewList(args: { project_id?: string; limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:tasks'); if (scopeError) return scopeError;
  const rows = await db.select().from(savedViews).where(and(activeHumanMemberSql(ctx), visibleSavedViewSql(ctx.user_id, ctx.org_id), args.project_id ? eq(savedViews.project_id, args.project_id) : sql`true`)).orderBy(desc(savedViews.updated_at)).limit(Math.min(Math.max(1, args.limit ?? 50), 100));
  return textResult(rows);
}

async function taskSavedViewCreate(history: TaskHistory, args: Record<string, unknown>, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:tasks'); if (scopeError) return scopeError;
  const write = async (executor: Pick<typeof db, 'insert'>) => {
    if (typeof args.name !== 'string' || !args.name.trim() || !args.config || typeof args.config !== 'object') {
      return errorResult('name and config are required');
    }
    if (args.project_id != null && (typeof args.project_id !== 'string' || !args.project_id)) return errorResult('Project not found');
    const refs = savedViewProjectRefs({project_id: args.project_id, config: args.config});
    const shared = args.is_shared === true;
    const liveProjects = refs.length ? sql`AND (SELECT count(*) FROM ${projects}
      WHERE ${projects.org_id} = ${ctx.org_id} AND ${inArray(projects.id, refs)}
        AND ${projects.is_deleted} = false AND ${visibleProjectSql(ctx.user_id)}) = ${refs.length}` : sql``;
    const [created] = await executor.insert(savedViews).select(sql`
      SELECT ${crypto.randomUUID()}, ${ctx.org_id}, ${typeof args.project_id === 'string' ? args.project_id : null},
        ${ctx.user_id}, ${args.name.trim()}, ${JSON.stringify(args.config)}::jsonb, ${shared}, now(), now()
      WHERE ${activeHumanMemberSql(ctx)} ${liveProjects}
        ${shared ? sql`AND EXISTS (SELECT 1 FROM org_members sharer WHERE sharer.org_id = ${ctx.org_id}
          AND sharer.user_id = ${ctx.user_id} AND sharer.is_active AND sharer.role IN ('owner','admin'))` : sql``}
    `).returning();
    if (!created) return errorResult('Saved view could not be created');
    return {id: created.id, answer: textResult({created: true,
      saved_view: requireScope(ctx, 'read:tasks') ? {id: created.id} : created})};
  };
  if (args.idempotency_key === undefined) {
    const canShare = args.is_shared === true && await canShareSavedViews(ctx.org_id, ctx.user_id);
    const error = await savedViewWriteError(ctx.user_id, ctx.org_id, {
      project_id:args.project_id, config:args.config, is_shared:args.is_shared,
    }, canShare);
    if (error) return errorResult(error.error);
    const saved = await write(db);
    return 'answer' in saved ? saved.answer : saved;
  }
  return keyedTaskWrite(history, 'task_saved_view_create', args, ctx, async tx => {
    if (args.is_shared === true && ctx.role !== 'admin' && ctx.role !== 'owner') {
      return errorResult('Only workspace owners and admins can share saved views');
    }
    return write(tx);
  }, async (tx, id) => {
    const [view] = await tx.select().from(savedViews).where(and(eq(savedViews.id, id),
      eq(savedViews.user_id, ctx.user_id), visibleSavedViewSql(ctx.user_id, ctx.org_id))).for('share');
    if (!view) return undefined;
    const refs = savedViewProjectRefs(view);
    if (refs.length) {
      const visible = await tx.select({id:projects.id}).from(projects).where(and(eq(projects.org_id, ctx.org_id),
        inArray(projects.id, refs), eq(projects.is_deleted, false), visibleProjectSql(ctx.user_id))).for('share');
      if (visible.length !== refs.length) return undefined;
    }
    return textResult({created:true, saved_view:requireScope(ctx,'read:tasks') ? {id} : view});
  });
}

export const tasksTools: HumanToolDescriptor[] = [
  {
    name: 'list_my_tasks', order: 32, mode: 'read', modeOrder: 19,
    scope: 'read:tasks', scopeOrder: 15,
    handler: humanListMyTasks,
    schemaOrder: 39,
    schema: () => ({
      name: 'list_my_tasks',
      title: 'List My Deft Tasks',
      description: 'List tasks assigned to the connected human user. Human personal-MCP read: scoped to the token owner and requires read:tasks.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', description: 'Optional task status filter, such as todo, in_progress, in_review, done, or cancelled.' },
          include_completed: { type: 'boolean', description: 'Include done and cancelled tasks. Defaults to false.' },
          filter: {
            type: 'object',
            properties: {
              status: { type: 'string' },
              project_id: { type: 'string' },
            },
            additionalProperties: false,
          },
          limit: { type: 'number', minimum: 1, maximum: 50 },
        },
      },
    }),
  },
  {
    name: 'task_get', order: 33, mode: 'read', modeOrder: 20,
    scope: 'read:tasks', scopeOrder: 16,
    handler: humanTaskGet,
    schemaOrder: 40,
    schema: () => ({
      name: 'task_get',
      title: 'Get Deft Task',
      description: 'Fetch one visible task by id, including project key, assignee, recent comments, and recent activity. Human personal-MCP read: requires read:tasks.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: { task_id: { type: 'string' } },
        required: ['task_id'],
      },
    }),
  },
  {
    name: 'task_query', order: 35, mode: 'read', modeOrder: 21,
    scope: 'read:tasks', scopeOrder: 17,
    handler: humanTaskQuery,
  },
  {
    name: 'task_saved_view_get', order: 36, mode: 'read', modeOrder: 22,
    scope: 'read:tasks', scopeOrder: 18,
    handler: humanTaskSavedViewGet,
    schemaOrder: 51,
    schema: () => ({
      name: 'task_saved_view_get',
      title: 'Get Deft Task Saved View',
      description: 'Read one personal or shared saved task view as query configuration. Saved layouts are read-only through MCP. Human personal-MCP read: requires read:tasks.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: { saved_view_id: { type: 'string' } },
        required: ['saved_view_id'],
      },
    }),
  },
  {
    name: 'project_list', order: 37, mode: 'read', modeOrder: 23,
    scope: 'read:workspace', scopeOrder: 19,
    handler: humanProjectList,
    schemaOrder: 41,
    schema: () => ({
      name: 'project_list',
      title: 'List Deft Projects',
      description: 'List active projects in the connected user workspace. Human personal-MCP read: requires read:workspace.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          include_archived: { type: 'boolean' },
          limit: { type: 'number', minimum: 1, maximum: 100 },
        },
      },
    }),
  },
  {
    name: 'resolve_project', order: 38, mode: 'read', modeOrder: 24,
    scope: 'read:workspace', scopeOrder: 20,
    handler: humanResolveProject,
    schemaOrder: 42,
    schema: () => ({
      name: 'resolve_project',
      title: 'Resolve Deft Project',
      description: 'Resolve a human project name, prefix, or task key fragment to a Deft project id before creating tasks. Returns resolved/ambiguous/not_found plus candidates and confidence. Use this when a user says a project name in natural language. Human personal-MCP read: requires read:workspace.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Project name, prefix, or task key fragment such as Marketing Launch, MKT, or MKT-18.' },
          limit: { type: 'integer', minimum: 1, maximum: 20 },
        },
        required: ['query'],
      },
    }),
  },
  {
    name: 'project_get', order: 39, mode: 'read', modeOrder: 25,
    scope: 'read:workspace', scopeOrder: 21,
    handler: humanProjectGet,
    schemaOrder: 43,
    schema: () => ({
      name: 'project_get',
      title: 'Get Deft Project',
      description: 'Fetch one project by id, including task counts and linked visible spaces. Human personal-MCP read: requires read:workspace.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: { project_id: { type: 'string' } },
        required: ['project_id'],
      },
    }),
  },
  {
    name: 'task_create', order: 43, mode: 'write', modeOrder: 11,
    scope: 'write:tasks', scopeOrder: 35,
    handler: humanTaskCreate,
  },
  {
    name: 'task_update', order: 44, mode: 'write', modeOrder: 12,
    scope: 'write:tasks', scopeOrder: 36,
    handler: humanTaskUpdate,
  },
  {
    name: 'task_bulk_update', order: 45, mode: 'write', modeOrder: 13,
    scope: 'write:tasks', scopeOrder: 37,
    handler: humanTaskBulkUpdate,
    schemaOrder: 52,
    schema: () => ({
      name: 'task_bulk_update',
      title: 'Bulk Update Deft Tasks',
      description: 'Update up to 50 visible tasks atomically with the same canonical fields used by the task table. Reuse idempotency_key only for the same intent. Human personal-MCP write: requires write:tasks.',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          task_ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 50 },
          updates: {
            type: 'object',
            properties: {
              status: { type: 'string', enum: ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'cancelled'] },
              priority: { type: 'string', enum: ['p0', 'p1', 'p2', 'p3'] },
              assignee_id: { type: ['string', 'null'] },
              due_date: { type: ['string', 'null'] },
              start_date: { type: ['string', 'null'] },
              estimation: { type: ['string', 'null'] },
              add_label_ids: { type: 'array', items: { type: 'string' }, maxItems: 50 },
              remove_label_ids: { type: 'array', items: { type: 'string' }, maxItems: 50 },
            },
            additionalProperties: false,
          },
          idempotency_key: { type: 'string', description: personalRetryKey },
        },
        required: ['task_ids', 'updates'],
      },
    }),
  },
  {
    name: 'task_transition', order: 46, mode: 'write', modeOrder: 14,
    scope: 'write:tasks', scopeOrder: 38,
    handler: humanTaskTransition,
    schemaOrder: 53,
    schema: () => ({
      name: 'task_transition',
      title: 'Transition Deft Task',
      description: 'Change one visible task status as the connected human user. Prefer this over task_update for status-only changes. Reuse idempotency_key only for the same intent. Human personal-MCP write: requires write:tasks.',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string' },
          status: { type: 'string', enum: ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'cancelled'] },
          reason: { type: 'string' },
          idempotency_key: { type: 'string', description: personalRetryKey },
        },
        required: ['task_id', 'status'],
      },
    }),
  },
  {
    name: 'comment_on_task', order: 47, mode: 'write', modeOrder: 15,
    scope: 'write:tasks', scopeOrder: 39,
    handler: humanCommentOnTask,
    schemaOrder: 54,
    schema: () => ({
      name: 'comment_on_task',
      title: 'Comment On Deft Task',
      description: 'Add a comment to a visible task as the connected human user. Reuse idempotency_key only for the same intent. Human personal-MCP write: requires write:tasks.',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string' },
          content: { type: 'string' },
          idempotency_key: { type: 'string', description: personalRetryKey },
        },
        required: ['task_id', 'content'],
      },
    }),
  },
  {
    name: 'project_progress', order: 57, mode: 'read', modeOrder: 38,
    scope: 'read:tasks', scopeOrder: 28,
    handler: humanProjectProgress,
  },
  {
    name: 'project_create', order: 98, mode: 'write', modeOrder: 35,
    scope: 'write:workspace', scopeOrder: 75,
    handler: humanProjectCreate,
    schemaOrder: 27,
    schema: () => write('project_create', 'Create Deft Project', 'Create a project with fixed Deft workflow defaults.', { name: { type: 'string' }, prefix: { type: 'string', minLength: 2, maxLength: 6 }, description: { type: 'string' }, color: { type: 'string' }, icon: { type: 'string' }, lead_id: id('Optional member user id') }, ['name', 'prefix']),
  },
  {
    name: 'project_update', order: 99, mode: 'write', modeOrder: 36,
    scope: 'write:workspace', scopeOrder: 76,
    handler: humanProjectUpdate,
    schemaOrder: 28,
    schema: () => write('project_update', 'Update Deft Project', 'Update editable fields on an active project. Prefixes remain immutable.', { project_id: id('Project id'), name: { type: 'string' }, description: { type: ['string', 'null'] }, color: { type: ['string', 'null'] }, icon: { type: ['string', 'null'] }, lead_id: { type: ['string', 'null'] } }, ['project_id']),
  },
  {
    name: 'project_archive', order: 100, mode: 'write', modeOrder: 37,
    scope: 'write:workspace', scopeOrder: 77,
    handler: humanProjectArchive,
    schemaOrder: 29,
    schema: () => write('project_archive', 'Archive Or Restore Deft Project', 'Archive or unarchive a project without deleting its task history.', { project_id: id('Project id'), archived: { type: 'boolean', description: 'Defaults to true.' } }, ['project_id']),
  },
  {
    name: 'task_saved_view_list', order: 101, mode: 'read', modeOrder: 59,
    scope: 'read:tasks', scopeOrder: 78,
    handler: humanTaskSavedViewList,
    schemaOrder: 30,
    schema: () => read('task_saved_view_list', 'List Deft Task Saved Views', 'List personal and shared task views available to the connected user.', { project_id: id('Optional project id'), limit: limit() }),
  },
  {
    name: 'task_saved_view_create', order: 102, mode: 'write', modeOrder: 38,
    scope: 'write:tasks', scopeOrder: 79,
    handler: humanTaskSavedViewCreate,
    schemaOrder: 31,
    schema: () => write('task_saved_view_create', 'Create Deft Task Saved View', 'Save task filters, sorting, grouping, and columns as a personal view. Admins may share it.', { name: { type: 'string' }, project_id: id('Optional project id'), config: { type: 'object', additionalProperties: true }, is_shared: { type: 'boolean' } }, ['name', 'config']),
  },
];

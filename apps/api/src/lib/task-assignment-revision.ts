import { writableTaskCondition } from './deleted-project.js';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { tasks } from '@deft/db/schema';
import { db } from './db.js';
import type { TaskDispatchNotice } from './agent-access-hint.js';
import type { AgentTaskDispatchResult } from './dispatch-agent-task.js';

/**
 * Reserved internal key persisted inside `tasks.metadata` (JSONB) recording
 * the latest assignment revision for the task.
 *
 * Every assignee change (assign, reassign to a human, unassign, or return to
 * the same agent) advances this revision atomically so delayed `agent-employee-task`
 * jobs or already-published unclaimed `task.assigned` events from an older
 * assignment cannot publish or claim duplicate work after the task bounces
 * `Agent -> Human -> Agent`.
 */
export const TASK_ASSIGNMENT_REVISION_METADATA_KEY = '_agent_assignment_revision_id';

/**
 * Remember why a handoff failed for an idempotent create retry. The message
 * can name a private owner, so only render it for the caller at response time.
 */
export const TASK_DISPATCH_NOTICE_METADATA_KEY = '_agent_dispatch_notice';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function readTaskAssignmentRevisionId(metadata: unknown): string | null {
  if (!isPlainRecord(metadata)) return null;
  const raw = metadata[TASK_ASSIGNMENT_REVISION_METADATA_KEY];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function readTaskDispatchNotice(metadata: unknown): Extract<AgentTaskDispatchResult, { queued: false }> | null {
  if (!isPlainRecord(metadata)) return null;
  const raw = metadata[TASK_DISPATCH_NOTICE_METADATA_KEY];
  if (!isPlainRecord(raw) || raw.queued !== false) return null;
  // Older rows contain the original sender's message. Never replay that text.
  const { reason } = raw;
  switch (reason) {
    case 'invoke_not_allowed':
    case 'project_not_allowed':
    case 'posting_only':
    case 'paused':
    case 'enqueue_failed':
      return { queued: false, reason };
    default:
      return null;
  }
}

export function stripReservedAssignmentRevisionKey(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null | undefined {
  if (!metadata) return metadata;
  if (
    !(TASK_ASSIGNMENT_REVISION_METADATA_KEY in metadata)
    && !(TASK_DISPATCH_NOTICE_METADATA_KEY in metadata)
  ) {
    return metadata;
  }
  const copy = { ...metadata };
  delete copy[TASK_ASSIGNMENT_REVISION_METADATA_KEY];
  delete copy[TASK_DISPATCH_NOTICE_METADATA_KEY];
  return copy;
}

/** Keep custom fields on public task rows and leave the stored row intact for writes. */
export function withoutTaskAssignmentMetadata<T extends object>(task: T): T {
  if (!('metadata' in task) || !isPlainRecord(task.metadata)) return task;
  const metadata = stripReservedAssignmentRevisionKey(task.metadata);
  return metadata === task.metadata ? task : { ...task, metadata };
}

export function withTaskAssignmentRevision(
  metadata: unknown,
  revisionId: string,
): Record<string, unknown> {
  const base = isPlainRecord(metadata) ? { ...metadata } : {};
  base[TASK_ASSIGNMENT_REVISION_METADATA_KEY] = revisionId;
  // A fresh assignee change supersedes any stale creation-time handoff notice.
  delete base[TASK_DISPATCH_NOTICE_METADATA_KEY];
  return base;
}

/**
 * Shallow-merges a client metadata patch while preserving server-owned internal
 * keys (`_agent_assignment_revision_id`, `_agent_dispatch_notice`) even when
 * the client passes `null` to clear custom fields, and preventing spoofing.
 */
export function mergeTaskMetadataPreservingAssignmentRevision(
  currentMetadata: unknown,
  patch: Record<string, unknown> | null,
): Record<string, unknown> | null {
  const existingRevision = readTaskAssignmentRevisionId(currentMetadata);
  const existingNotice = readTaskDispatchNotice(currentMetadata);
  if (patch === null) {
    if (!existingRevision && !existingNotice) return null;
    const preserved: Record<string, unknown> = {};
    if (existingRevision) preserved[TASK_ASSIGNMENT_REVISION_METADATA_KEY] = existingRevision;
    if (existingNotice) preserved[TASK_DISPATCH_NOTICE_METADATA_KEY] = existingNotice;
    return preserved;
  }
  const sanitizedPatch = stripReservedAssignmentRevisionKey(patch) ?? {};
  const merged: Record<string, unknown> = {
    ...(isPlainRecord(currentMetadata) ? currentMetadata : {}),
    ...sanitizedPatch,
  };
  if (existingRevision) {
    merged[TASK_ASSIGNMENT_REVISION_METADATA_KEY] = existingRevision;
  } else {
    delete merged[TASK_ASSIGNMENT_REVISION_METADATA_KEY];
  }
  if (existingNotice) {
    merged[TASK_DISPATCH_NOTICE_METADATA_KEY] = existingNotice;
  } else {
    delete merged[TASK_DISPATCH_NOTICE_METADATA_KEY];
  }
  return merged;
}

export function buildTaskAssignmentRevisionMetadataSql(revisionId: string) {
  return sql`jsonb_set(COALESCE(${tasks.metadata}, '{}'::jsonb) - '_agent_dispatch_notice', '{_agent_assignment_revision_id}', to_jsonb(${revisionId}::text), true)`;
}

/**
 * Conditional key-scoped JSONB update that advances `_agent_assignment_revision_id`
 * (and clears `_agent_dispatch_notice`) ONLY when the live database row's
 * current `assignee_id` is distinct from `nextAssigneeId` (including NULL).
 * Prevents overlapping saved-only writes or repeated workflow actions from
 * invalidating a concurrent human assignment to the same owner.
 */
export function buildConditionalTaskAssignmentRevisionMetadataSql(
  nextAssigneeId: string | null,
  revisionId: string,
) {
  return sql`CASE WHEN ${tasks.assignee_id} IS DISTINCT FROM ${nextAssigneeId}::text THEN jsonb_set(COALESCE(${tasks.metadata}, '{}'::jsonb) - '_agent_dispatch_notice', '{_agent_assignment_revision_id}', to_jsonb(${revisionId}::text), true) ELSE ${tasks.metadata} END`;
}

export function buildTaskDispatchNoticeMetadataSql(notice: TaskDispatchNotice) {
  const failure = { queued: false, reason: notice.reason };
  return sql`jsonb_set(COALESCE(${tasks.metadata}, '{}'::jsonb), '{_agent_dispatch_notice}', ${JSON.stringify(failure)}::jsonb, true)`;
}

/**
 * Atomically stamps `assignmentRevisionId` onto `tasks.metadata` in Postgres.
 */
export async function persistTaskAssignmentRevision(params: {
  taskId: string;
  orgId: string;
  assignmentRevisionId: string;
  /** When supplied, only stamp the revision if the task is still assigned to this user. */
  expectedAssigneeUserId?: string;
  executor?: Pick<typeof db, 'update'>;
}): Promise<void> {
  const exec = params.executor ?? db;
  if (typeof (exec as { update?: unknown }).update !== 'function') return;
  await exec
    .update(tasks)
    .set({
      metadata: buildTaskAssignmentRevisionMetadataSql(params.assignmentRevisionId),
    })
    .where(and(
      eq(tasks.id, params.taskId),
      eq(tasks.org_id, params.orgId),
      writableTaskCondition(),
      ...(params.expectedAssigneeUserId !== undefined
        ? [eq(tasks.assignee_id, params.expectedAssigneeUserId)]
        : []),
    ));
}

/**
 * Atomically stores `_agent_dispatch_notice` onto the live row's `metadata`
 * ONLY IF the task still has the exact same `assignee_id` and
 * `_agent_assignment_revision_id` from creation. Never overwrites custom
 * fields or a newer assignment. Returns true iff the notice was persisted.
 */
export async function persistTaskDispatchNoticeIfCurrent(params: {
  taskId: string;
  orgId: string;
  expectedAssigneeUserId: string;
  expectedAssignmentRevisionId: string;
  notice: TaskDispatchNotice;
  executor?: Pick<typeof db, 'update'>;
}): Promise<boolean> {
  const exec = params.executor ?? db;
  if (typeof (exec as { update?: unknown }).update !== 'function') return false;
  const rows = await exec
    .update(tasks)
    .set({
      metadata: buildTaskDispatchNoticeMetadataSql(params.notice),
    })
    .where(and(
      eq(tasks.id, params.taskId),
      eq(tasks.org_id, params.orgId),
      writableTaskCondition(),
      eq(tasks.assignee_id, params.expectedAssigneeUserId),
      sql`COALESCE(${tasks.metadata}->>'_agent_assignment_revision_id', '') = ${params.expectedAssignmentRevisionId}`,
    ))
    .returning({ id: tasks.id });
  return Array.isArray(rows) && rows.length > 0;
}

/**
 * Shared SQL predicate enforcing that an unclaimed `task.assigned` channel event
 * still matches the task's current assignee, non-terminal status, and latest
 * persisted `_agent_assignment_revision_id`. Unrelated events (`task.commented`,
 * `message.created`, already-acknowledged/running work, etc.) pass through.
 */
export function currentPendingTaskAssignmentEventSql(eventAlias = 'agent_channel_events'): SQL {
  return sql`(
    ${sql.identifier(eventAlias)}.status NOT IN ('pending', 'delivered')
    OR ${currentTaskAssignmentEventSql(eventAlias)}
  )`;
}

/** A lease must still belong to the current assignment even after work starts. */
export function currentTaskAssignmentEventSql(eventAlias = 'agent_channel_events'): SQL {
  const ev = (col: string) => sql`${sql.identifier(eventAlias)}.${sql.identifier(col)}`;
  return sql`(
    ${ev('kind')} <> 'task.assigned'
    OR EXISTS (
      SELECT 1
      FROM tasks AS current_assigned_task
      JOIN agent_employees AS current_assigned_emp
        ON current_assigned_emp.id = ${ev('agent_employee_id')}
        AND current_assigned_emp.org_id = ${ev('org_id')}
      WHERE current_assigned_task.id = ${ev('source_id')}
        AND current_assigned_task.org_id = ${ev('org_id')}
        AND current_assigned_task.is_deleted = false
        AND current_assigned_task.assignee_id = current_assigned_emp.user_id
        AND current_assigned_task.status NOT IN ('done', 'cancelled')
        AND (
          NULLIF(current_assigned_task.metadata->>'_agent_assignment_revision_id', '') IS NULL
          OR current_assigned_task.metadata->>'_agent_assignment_revision_id' = ${ev('payload')}->>'assignment_revision_id'
        )
    )
  )`;
}

/**
 * Shared SQL predicate for manual MCP pickup (`fetch_unread`, `poll_pending_work`)
 * ensuring pending `task_assigned` fallback actions match the task's current
 * assignee, non-terminal status, and latest persisted `_agent_assignment_revision_id`
 * BEFORE pagination limits apply. Unrelated actions pass through unchanged.
 */
export function currentPendingTaskAssignmentActionSql(actionAlias = 'agent_actions'): SQL {
  const act = (col: string) => sql`${sql.identifier(actionAlias)}.${sql.identifier(col)}`;
  return sql`(
    ${act('action')} <> 'task_assigned'
    OR EXISTS (
      SELECT 1
      FROM tasks AS current_assigned_task
      JOIN agent_employees AS current_assigned_emp
        ON current_assigned_emp.id = ${act('agent_employee_id')}
        AND current_assigned_emp.org_id = ${act('org_id')}
      WHERE current_assigned_task.id = ${act('params')}->>'task_id'
        AND current_assigned_task.org_id = ${act('org_id')}
        AND current_assigned_task.is_deleted = false
        AND current_assigned_task.assignee_id = current_assigned_emp.user_id
        AND current_assigned_task.status NOT IN ('done', 'cancelled')
        AND (
          NULLIF(current_assigned_task.metadata->>'_agent_assignment_revision_id', '') IS NULL
          OR current_assigned_task.metadata->>'_agent_assignment_revision_id' = ${act('params')}->>'assignment_revision_id'
        )
    )
  )`;
}

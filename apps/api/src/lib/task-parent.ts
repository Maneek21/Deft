import { and, eq, inArray, sql } from 'drizzle-orm';
import { orgMembers, tasks, users } from '@deft/db/schema';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { ProjectDeletedError, taskLinkRefusal } from './deleted-project.js';
import { NativeCreateError } from './native-create.js';
import { holdAccount } from './task-held.js';

export const INVALID_TASK_PARENT = {
  error: 'Choose a different parent task.',
  code: 'INVALID_TASK_PARENT',
} as const;

export class InvalidTaskParentError extends NativeCreateError {
  constructor() {
    super(INVALID_TASK_PARENT.error, INVALID_TASK_PARENT.code, 400);
    this.name = 'InvalidTaskParentError';
  }
}

export class TaskParentNotFoundError extends NativeCreateError {
  constructor() {
    super('Task not found', 'NOT_FOUND', 404);
    this.name = 'TaskParentNotFoundError';
  }
}

export function normalizeTaskParentId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

type TaskParentSqlExecutor = Pick<CoreDatabaseTransaction, 'execute'>;
type TaskParentTx = Pick<CoreDatabaseTransaction, 'select' | 'execute'>;

function resultRows(result: unknown): Array<Record<string, unknown>> {
  return ((result as { rows?: Array<Record<string, unknown>> } | null | undefined)?.rows
    ?? (Array.isArray(result) ? result : [])) as Array<Record<string, unknown>>;
}

/**
 * Serializes parent-link mutations within one workspace in its own statement
 * so READ COMMITTED reads that follow see the committed winner.
 */
export async function lockTaskParentHierarchy(tx: TaskParentSqlExecutor, orgId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`task-parent:${orgId}`}, 0))`);
}

/**
 * Walks upward from `parentTaskId` within `orgId` without visibility or
 * `is_deleted` filtering, selecting only `(id, parent_task_id)` at each hop.
 * Distinct `UNION` terminates legacy cycles without a depth cap; valid
 * ancestry must reach a `NULL` root in `orgId` and never encounter `childTaskId`.
 */
export async function hasValidTaskParentAncestry(
  executor: TaskParentSqlExecutor,
  input: { orgId: string; parentTaskId: string; childTaskId?: string | null },
): Promise<boolean> {
  const { orgId, parentTaskId, childTaskId } = input;
  if (!parentTaskId || (childTaskId && parentTaskId === childTaskId)) return false;
  const hitsChildExpr = childTaskId
    ? sql`COALESCE(BOOL_OR(id = ${childTaskId}), false)`
    : sql`false`;
  const result = await executor.execute(sql`
    WITH RECURSIVE ancestry AS (
      SELECT id, parent_task_id
      FROM ${tasks}
      WHERE ${tasks.id} = ${parentTaskId}
        AND ${tasks.org_id} = ${orgId}
      UNION
      SELECT p.id, p.parent_task_id
      FROM ${tasks} p
      INNER JOIN ancestry a ON p.id = a.parent_task_id
      WHERE p.org_id = ${orgId}
    )
    SELECT
      COALESCE(BOOL_OR(parent_task_id IS NULL), false) AS has_root,
      ${hitsChildExpr} AS hits_child
    FROM ancestry
  `);
  const row = resultRows(result)[0];
  return row?.has_root === true && row?.hits_child === false;
}

/**
 * Correlated boolean column expression for locked task reads: true only when
 * `tasks.parent_task_id` is non-blank and its same-org upward ancestry fails to
 * reach a `NULL` root (distinct `UNION`, no visibility or `is_deleted` filter).
 */
export const invalidTaskParentAncestryColumnSql = sql<boolean>`
  NULLIF(BTRIM(tasks.parent_task_id), '') IS NOT NULL AND NOT COALESCE((
    WITH RECURSIVE ancestry AS (
      SELECT p.id, p.parent_task_id, p.org_id
      FROM ${tasks} p
      WHERE p.id = NULLIF(BTRIM(tasks.parent_task_id), '')
        AND p.org_id = tasks.org_id
      UNION
      SELECT up.id, up.parent_task_id, up.org_id
      FROM ${tasks} up
      INNER JOIN ancestry a ON up.id = a.parent_task_id AND up.org_id = a.org_id
    )
    SELECT COALESCE(BOOL_OR(parent_task_id IS NULL), false)
    FROM ancestry
  ), false)
`;

export async function assertValidTaskParent(
  executor: TaskParentSqlExecutor,
  input: { orgId: string; parentTaskId: string; childTaskId?: string | null },
): Promise<void> {
  if (!await hasValidTaskParentAncestry(executor, input)) {
    throw new InvalidTaskParentError();
  }
}

export async function holdAccountsForTaskParent(
  tx: Pick<CoreDatabaseTransaction, 'select'>,
  userId: string,
  assigneeId?: string | null,
): Promise<void> {
  if (assigneeId && assigneeId !== userId) {
    const accountIds = [userId, assigneeId].sort();
    await tx.select({ id: users.id }).from(users).where(inArray(users.id, accountIds)).orderBy(users.id).for('key share');
    return;
  }
  await holdAccount(tx, userId);
}

/**
 * Holds account(s), workspace parent hierarchy, and live same-org parent row in
 * canonical lock order, re-checks direct authorization, then validates ancestry.
 */
export async function holdAndValidateTaskParentForCreate(
  tx: TaskParentTx,
  input: { orgId: string; userId: string; parentTaskId: string; assigneeId?: string | null },
): Promise<void> {
  await holdAccountsForTaskParent(tx, input.userId, input.assigneeId);
  await lockTaskParentHierarchy(tx, input.orgId);
  await tx.select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.id, input.parentTaskId), eq(tasks.org_id, input.orgId), eq(tasks.is_deleted, false)))
    .for('no key update');
  const [inactiveMember] = await tx.select({ id: orgMembers.id })
    .from(orgMembers)
    .where(and(eq(orgMembers.org_id, input.orgId), eq(orgMembers.user_id, input.userId), eq(orgMembers.is_active, false)))
    .limit(1);
  if (inactiveMember) throw new TaskParentNotFoundError();
  const refusal = await taskLinkRefusal(input.parentTaskId, input.orgId, input.userId, tx);
  if (refusal?.status === 409) throw new ProjectDeletedError();
  if (refusal) throw new TaskParentNotFoundError();
  await assertValidTaskParent(tx, { orgId: input.orgId, parentTaskId: input.parentTaskId });
}

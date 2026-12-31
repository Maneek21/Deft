import assert from 'node:assert/strict';
import { test } from 'node:test';
import { and, eq, getTableColumns } from 'drizzle-orm';
import { PgDialect, QueryBuilder } from 'drizzle-orm/pg-core';
import { tasks } from '@deft/db/schema';
import { NativeCreateError } from '../src/lib/native-create.js';
import { bulkTaskUpdateSchema } from '../src/lib/task-bulk-update.js';
import {
  assertValidTaskParent,
  hasValidTaskParentAncestry,
  INVALID_TASK_PARENT,
  InvalidTaskParentError,
  invalidTaskParentAncestryColumnSql,
  lockTaskParentHierarchy,
  normalizeTaskParentId,
  TaskParentNotFoundError,
} from '../src/lib/task-parent.js';

const dialect = new PgDialect();
type SqlExecutor = Parameters<typeof hasValidTaskParentAncestry>[0];

function fakeExecutor(rows: Array<Record<string, unknown>>) {
  const captured: Array<{ sql: string; params: unknown[] }> = [];
  const executor = {
    execute: async (query: unknown) => {
      const sqlExpr = typeof query === 'object' && query !== null && 'getSQL' in query
        ? (query as { getSQL(): Parameters<PgDialect['sqlToQuery']>[0] }).getSQL()
        : (query as Parameters<PgDialect['sqlToQuery']>[0]);
      captured.push(dialect.sqlToQuery(sqlExpr));
      return { rows };
    },
  } as unknown as SqlExecutor;
  return { executor, captured };
}

test('normalizeTaskParentId maps empty, blank, null and undefined values to null and trims IDs', () => {
  assert.equal(normalizeTaskParentId(undefined), null);
  assert.equal(normalizeTaskParentId(null), null);
  assert.equal(normalizeTaskParentId(''), null);
  assert.equal(normalizeTaskParentId('   \t\n '), null);
  assert.equal(normalizeTaskParentId('task-123'), 'task-123');
  assert.equal(normalizeTaskParentId('  task-456  '), 'task-456');
});

test('InvalidTaskParentError and TaskParentNotFoundError extend NativeCreateError with exact contracts', () => {
  assert.deepEqual(INVALID_TASK_PARENT, {
    error: 'Choose a different parent task.',
    code: 'INVALID_TASK_PARENT',
  });

  const invalid = new InvalidTaskParentError();
  assert.ok(invalid instanceof Error);
  assert.ok(invalid instanceof NativeCreateError);
  assert.ok(invalid instanceof InvalidTaskParentError);
  assert.equal(invalid.status, 400);
  assert.equal(invalid.code, 'INVALID_TASK_PARENT');
  assert.equal(invalid.message, 'Choose a different parent task.');

  const missing = new TaskParentNotFoundError();
  assert.ok(missing instanceof NativeCreateError);
  assert.equal(missing.status, 404);
  assert.equal(missing.code, 'NOT_FOUND');
  assert.equal(missing.message, 'Task not found');
});

test('lockTaskParentHierarchy acquires a bound workspace advisory xact lock in its own statement', { timeout: 30_000 }, async () => {
  const { executor, captured } = fakeExecutor([]);
  await lockTaskParentHierarchy(executor, 'org-abc');
  assert.equal(captured.length, 1);
  const query = captured[0]!;
  assert.match(query.sql, /pg_advisory_xact_lock\s*\(\s*hashtextextended\s*\(/i);
  assert.deepEqual(query.params, ['task-parent:org-abc']);
});

test('hasValidTaskParentAncestry short-circuits direct self-parent and empty parent IDs', { timeout: 30_000 }, async () => {
  const { executor, captured } = fakeExecutor([{ has_root: true, hits_child: false }]);
  assert.equal(await hasValidTaskParentAncestry(executor, { orgId: 'org-1', parentTaskId: 't-1', childTaskId: 't-1' }), false);
  assert.equal(await hasValidTaskParentAncestry(executor, { orgId: 'org-1', parentTaskId: '', childTaskId: 't-1' }), false);
  assert.equal(captured.length, 0);

  await assert.rejects(
    () => assertValidTaskParent(executor, { orgId: 'org-1', parentTaskId: 't-1', childTaskId: 't-1' }),
    (err: unknown) => err instanceof InvalidTaskParentError && err.status === 400 && err.code === 'INVALID_TASK_PARENT',
  );
});

test('hasValidTaskParentAncestry emits unbounded distinct UNION walk scoped by org_id without visibility or deletion filters', { timeout: 30_000 }, async () => {
  const valid = fakeExecutor([{ has_root: true, hits_child: false }]);
  assert.equal(await hasValidTaskParentAncestry(valid.executor, {
    orgId: 'org-1',
    parentTaskId: 'p-1',
    childTaskId: 'c-1',
  }), true);
  assert.equal(valid.captured.length, 1);
  const stmt = valid.captured[0]!;
  assert.match(stmt.sql, /WITH RECURSIVE ancestry AS/i);
  assert.match(stmt.sql, /\bUNION\b/i);
  assert.doesNotMatch(stmt.sql, /\bUNION\s+ALL\b/i);
  assert.doesNotMatch(stmt.sql, /is_deleted/i);
  assert.doesNotMatch(stmt.sql, /visibility/i);
  assert.doesNotMatch(stmt.sql, /depth/i);
  assert.deepEqual(stmt.params, ['p-1', 'org-1', 'org-1', 'c-1']);

  const loop = fakeExecutor([{ has_root: false, hits_child: false }]);
  assert.equal(await hasValidTaskParentAncestry(loop.executor, { orgId: 'org-1', parentTaskId: 'p-1' }), false);
  await assert.rejects(() => assertValidTaskParent(loop.executor, { orgId: 'org-1', parentTaskId: 'p-1' }), InvalidTaskParentError);

  const hitsChild = fakeExecutor([{ has_root: true, hits_child: true }]);
  assert.equal(await hasValidTaskParentAncestry(hitsChild.executor, { orgId: 'org-1', parentTaskId: 'p-1', childTaskId: 'c-1' }), false);
  await assert.rejects(() => assertValidTaskParent(hitsChild.executor, { orgId: 'org-1', parentTaskId: 'p-1', childTaskId: 'c-1' }), InvalidTaskParentError);

  const empty = fakeExecutor([]);
  assert.equal(await hasValidTaskParentAncestry(empty.executor, { orgId: 'org-1', parentTaskId: 'p-1' }), false);
});

test('invalidTaskParentAncestryColumnSql keeps outer tasks qualifiers in single-table locked select', () => {
  const stmt = new QueryBuilder()
    .select({ ...getTableColumns(tasks), parent_ancestry_invalid: invalidTaskParentAncestryColumnSql })
    .from(tasks)
    .where(and(eq(tasks.id, 't-1'), eq(tasks.is_deleted, false)))
    .for('no key update')
    .toSQL();
  assert.equal(stmt.sql.match(/NULLIF\(BTRIM\(tasks\.parent_task_id\), ''\)/g)?.length, 2);
  assert.doesNotMatch(stmt.sql, /NULLIF\(BTRIM\("parent_task_id"\)/i);
  assert.match(stmt.sql, /p\.org_id = tasks\.org_id/i);
  assert.doesNotMatch(stmt.sql, /p\.org_id\s*=\s*"org_id"/i);
  assert.match(stmt.sql, /for no key update\s*$/i);
  assert.deepEqual(stmt.params, ['t-1', false]);

  const cte = stmt.sql.match(/WITH RECURSIVE ancestry AS[\s\S]*?FROM ancestry/i)?.[0] ?? '';
  assert.ok(cte.length > 0, 'rendered query includes recursive ancestry CTE');
  assert.match(cte, /\bUNION\b/i);
  assert.doesNotMatch(cte, /\bUNION\s+ALL\b/i);
  assert.match(cte, /ON up\.id = a\.parent_task_id AND up\.org_id = a\.org_id/i);
  assert.doesNotMatch(cte, /"parent_task_id"|"org_id"|is_deleted|visibility/i);
});

test('bulkTaskUpdateSchema excludes parent_task_id updates', () => {
  const parentOnly = bulkTaskUpdateSchema.safeParse({
    task_ids: ['t-1'],
    updates: { parent_task_id: 't-2' },
  });
  assert.equal(parentOnly.success, false);

  const mixed = bulkTaskUpdateSchema.safeParse({
    task_ids: ['t-1'],
    updates: { priority: 'p1', parent_task_id: 't-2' },
  });
  assert.equal(mixed.success, true);
  if (mixed.success) {
    assert.equal('parent_task_id' in mixed.data.updates, false);
  }
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { Context } from 'hono';

process.env.DATABASE_URL ||= 'postgres://fake:fake@127.0.0.1:1/unit_additional_assignees';
process.env.JWT_SECRET ||= 'unit-additional-assignees-secret';

const {
  additionalAssigneesByTask,
  groupAdditionalAssignees,
  listTaskAssignees,
  loadVisibleTaskAssigneeRows,
  standaloneTaskAssignees,
  withAdditionalAssignees,
} = await import('../src/lib/task-additional-assignees.js');
type RawTaskAssigneeRow = import('../src/lib/task-additional-assignees.js').RawTaskAssigneeRow;
type SelectExecutor = NonNullable<Parameters<typeof loadVisibleTaskAssigneeRows>[2]>;

const ACTOR = { orgId: 'org-1', userId: 'user-viewer' };

function makeRow(overrides: Partial<RawTaskAssigneeRow> & { id: string; task_id: string; user_id: string }): RawTaskAssigneeRow {
  return {
    primary_assignee_id: null,
    user_name: `Name ${overrides.user_id}`,
    user_avatar: `https://example.test/${overrides.user_id}.png`,
    user_kind: 'human',
    ...overrides,
  };
}

function makeFakeExecutor(rowsToReturn: RawTaskAssigneeRow[]) {
  const calls: Array<{ fields: Record<string, unknown>; where: unknown; orderBy: unknown[] }> = [];
  const executor = {
    select: (fields: Record<string, unknown>) => {
      const record: { fields: Record<string, unknown>; where: unknown; orderBy: unknown[] } = {
        fields,
        where: undefined,
        orderBy: [],
      };
      const chain: any = {
        from: () => chain,
        innerJoin: () => chain,
        where: (cond: unknown) => {
          record.where = cond;
          return chain;
        },
        orderBy: (...clauses: unknown[]) => {
          record.orderBy = clauses;
          calls.push(record);
          return Promise.resolve(rowsToReturn);
        },
      };
      return chain;
    },
  };
  return { executor: executor as unknown as SelectExecutor, calls };
}

function makeRestContext(acceptHeader?: string) {
  const headers = new Headers();
  const ctx = {
    req: { header: (name: string) => (name.toLowerCase() === 'accept' ? acceptHeader : undefined) },
    res: { headers },
    header: (name: string, value: string, opts?: { append?: boolean }) => {
      if (opts?.append) headers.append(name, value);
      else headers.set(name, value);
    },
    get: () => ({ id: ACTOR.userId, org_id: ACTOR.orgId }),
  };
  return { ctx: ctx as unknown as Context, headers };
}

test('empty, blank, and fail-closed project scopes skip database queries completely', { timeout: 30_000 }, async () => {
  const { executor, calls } = makeFakeExecutor([]);
  assert.deepEqual(await loadVisibleTaskAssigneeRows([], ACTOR, executor), []);
  assert.deepEqual(await loadVisibleTaskAssigneeRows(['', ''], ACTOR, executor), []);
  assert.equal((await additionalAssigneesByTask([], ACTOR, executor)).size, 0);
  assert.deepEqual(await withAdditionalAssignees([], ACTOR, executor), []);
  assert.deepEqual(await loadVisibleTaskAssigneeRows(['task-1'], { ...ACTOR, projectIds: [] }, executor), []);
  assert.equal((await additionalAssigneesByTask(['task-1'], { ...ACTOR, projectIds: [''] }, executor)).size, 0);
  assert.equal(calls.length, 0, 'zero queries must run when task IDs or scoped projects are empty');
});

test('groupAdditionalAssignees handles empty input, null primary, primary exclusion, dedupe, ties, and grouping', { timeout: 30_000 }, () => {
  assert.equal(groupAdditionalAssignees([]).size, 0);

  const t1 = '2026-05-01T10:00:00.000Z';
  const t2 = '2026-05-01T10:00:05.000Z';
  const grouped = groupAdditionalAssignees([
    // Later timestamp arrives first to confirm sorting.
    makeRow({ id: 'j-4', task_id: 'task-a', primary_assignee_id: 'u-primary', user_id: 'u-late', user_kind: 'agent', created_at: t2 }),
    // Same timestamp tie broken by junction id ASC (j-1 before j-2).
    makeRow({ id: 'j-2', task_id: 'task-a', primary_assignee_id: 'u-primary', user_id: 'u-tie-b', created_at: t1 }),
    makeRow({ id: 'j-1', task_id: 'task-a', primary_assignee_id: 'u-primary', user_id: 'u-tie-a', created_at: t1 }),
    // Duplicate user_id for task-a at later id must be dropped.
    makeRow({ id: 'j-3', task_id: 'task-a', primary_assignee_id: 'u-primary', user_id: 'u-tie-a', user_name: 'Duplicate', created_at: t2 }),
    // Stored primary duplicate must be excluded from additional_assignees.
    makeRow({ id: 'j-0', task_id: 'task-a', primary_assignee_id: 'u-primary', user_id: 'u-primary', created_at: new Date('2026-05-01T08:00:00.000Z') }),
    // Null primary keeps every co-assignee.
    makeRow({ id: 'j-6', task_id: 'task-b', primary_assignee_id: null, user_id: 'u-null-2', created_at: t2 }),
    makeRow({ id: 'j-5', task_id: 'task-b', primary_assignee_id: null, user_id: 'u-null-1', user_avatar: null, created_at: t1 }),
  ]);

  assert.deepEqual([...grouped.keys()].sort(), ['task-a', 'task-b']);
  assert.deepEqual(
    grouped.get('task-a'),
    [
      { user_id: 'u-tie-a', user_name: 'Name u-tie-a', user_avatar: 'https://example.test/u-tie-a.png', user_kind: 'human' },
      { user_id: 'u-tie-b', user_name: 'Name u-tie-b', user_avatar: 'https://example.test/u-tie-b.png', user_kind: 'human' },
      { user_id: 'u-late', user_name: 'Name u-late', user_avatar: 'https://example.test/u-late.png', user_kind: 'agent' },
    ],
  );
  assert.deepEqual(
    grouped.get('task-b'),
    [
      { user_id: 'u-null-1', user_name: 'Name u-null-1', user_avatar: null, user_kind: 'human' },
      { user_id: 'u-null-2', user_name: 'Name u-null-2', user_avatar: 'https://example.test/u-null-2.png', user_kind: 'human' },
    ],
  );
  // Ensure no extra junction/internal fields leak into projected items.
  for (const item of grouped.get('task-a')!) {
    assert.deepEqual(Object.keys(item).sort(), ['user_avatar', 'user_id', 'user_kind', 'user_name']);
  }
});

test('groupAdditionalAssignees preserves database ordering when created_at is omitted', { timeout: 30_000 }, () => {
  const grouped = groupAdditionalAssignees([
    makeRow({ id: 'z-first-by-db', task_id: 'task-1', user_id: 'u-1' }),
    makeRow({ id: 'a-second-by-db', task_id: 'task-1', user_id: 'u-2' }),
  ]);
  assert.deepEqual(grouped.get('task-1')?.map((item) => item.user_id), ['u-1', 'u-2']);
});

test('standaloneTaskAssignees preserves junction id and primary duplicates while deduplicating repeated user_id', { timeout: 30_000 }, () => {
  const t1 = '2026-05-01T10:00:00.000Z';
  const rows = standaloneTaskAssignees([
    makeRow({ id: 'j-b', task_id: 'task-1', primary_assignee_id: 'u-primary', user_id: 'u-extra', created_at: t1 }),
    makeRow({ id: 'j-a', task_id: 'task-1', primary_assignee_id: 'u-primary', user_id: 'u-primary', created_at: t1 }),
    makeRow({ id: 'j-c', task_id: 'task-1', primary_assignee_id: 'u-primary', user_id: 'u-extra', user_name: 'Later Dup', created_at: '2026-05-01T10:01:00.000Z' }),
  ]);

  assert.deepEqual(rows, [
    { id: 'j-a', user_id: 'u-primary', user_name: 'Name u-primary', user_avatar: 'https://example.test/u-primary.png', user_kind: 'human' },
    { id: 'j-b', user_id: 'u-extra', user_name: 'Name u-extra', user_avatar: 'https://example.test/u-extra.png', user_kind: 'human' },
  ]);
});

test('tool reads force null avatars while REST reads preserve stored avatars or select NULL::text for address mode', { timeout: 30_000 }, async () => {
  const fixture = [
    makeRow({ id: 'j-1', task_id: 'task-1', primary_assignee_id: 'u-primary', user_id: 'u-primary', user_avatar: 'data:image/png;base64,AAA' }),
    makeRow({ id: 'j-2', task_id: 'task-1', primary_assignee_id: 'u-primary', user_id: 'u-extra', user_avatar: 'https://cdn.test/avatar.png' }),
  ];

  // Tool mode (no Hono context): null avatars and deduplicated single query.
  const toolExec = makeFakeExecutor(fixture);
  const enriched = await withAdditionalAssignees(
    [{ id: 'task-1', title: 'Alpha' }, { id: 'task-2', title: 'Empty' }, { id: 'task-1', title: 'Dup ID' }],
    ACTOR,
    toolExec.executor,
  );
  assert.equal(toolExec.calls.length, 1);
  assert.deepEqual(enriched[0]!.additional_assignees, [
    { user_id: 'u-extra', user_name: 'Name u-extra', user_avatar: null, user_kind: 'human' },
  ]);
  assert.deepEqual(enriched[1]!.additional_assignees, []);

  const dialect = new PgDialect();
  const toolAvatarSql = dialect.sqlToQuery(toolExec.calls[0]!.fields.user_avatar as any);
  assert.equal(toolAvatarSql.sql, 'NULL::text');

  // REST mode without avatars=address: keeps stored avatar directly and adds Vary: Accept.
  const plainRest = makeRestContext('application/json');
  const restExec = makeFakeExecutor(fixture);
  const restMap = await additionalAssigneesByTask(['task-1'], { ...ACTOR, context: plainRest.ctx }, restExec.executor);
  assert.equal(restExec.calls.length, 1);
  assert.equal(restMap.get('task-1')?.[0]?.user_avatar, 'https://cdn.test/avatar.png');
  assert.match(plainRest.headers.get('vary') ?? '', /accept/i);

  const standalone = await listTaskAssignees('task-1', { ...ACTOR, context: plainRest.ctx }, restExec.executor);
  assert.deepEqual(standalone.map((row) => [row.id, row.user_id]), [
    ['j-1', 'u-primary'],
    ['j-2', 'u-extra'],
  ]);

  // REST mode with avatars=address: selects NULL::text on the junction query (no raw users.avatar_url read).
  const addrRest = makeRestContext('application/json;avatars=address');
  const addrExec = makeFakeExecutor([]);
  await additionalAssigneesByTask(['task-1'], { ...ACTOR, context: addrRest.ctx }, addrExec.executor);
  assert.equal(addrExec.calls.length, 1);
  const addrAvatarSql = dialect.sqlToQuery(addrExec.calls[0]!.fields.user_avatar as any);
  assert.equal(addrAvatarSql.sql, 'NULL::text');
  assert.match(addrRest.headers.get('vary') ?? '', /accept/i);
});

test('batch query compiles visibility, active membership, guest, project scope, and audience predicates without task_watchers', { timeout: 30_000 }, async () => {
  const dialect = new PgDialect();
  const { executor, calls } = makeFakeExecutor([]);
  await loadVisibleTaskAssigneeRows(
    ['task-1', 'task-2', 'task-1'],
    {
      orgId: 'org-alpha',
      userId: 'user-reader',
      projectIds: ['proj-1'],
      audience: {
        orgId: 'org-alpha',
        conversationId: 'space-1',
        askerId: 'user-reader',
        shared: true,
        readerIds: ['user-guest', 'user-reader'],
        narrowReaderIds: ['user-guest'],
        agentProjectScopes: [['proj-1']],
      },
    },
    executor,
  );
  assert.equal(calls.length, 1);
  const compiled = dialect.sqlToQuery(calls[0]!.where as any);
  const query = compiled.sql.toLowerCase();
  assert.ok(!query.includes('task_watchers'), 'must never reference task_watchers');
  assert.match(query, /"task_assignees"\."task_id" = any\(\$\d+::text\[\]\)/);
  assert.match(query, /"tasks"\."org_id" = \$\d+/);
  assert.match(query, /"tasks"\."is_deleted" = \$\d+/);
  assert.match(query, /"tasks"\."is_template" = \$\d+/);
  assert.match(query, /"tasks"\."project_id" = any\(\$\d+::text\[\]\)/);
  assert.match(query, /"org_members"/);
  assert.match(query, /"agent_employees"/);
  assert.match(query, /"space_members"/);
  assert.match(query, /audience_reader/);
  // Distinct task IDs only (2, not 3).
  assert.ok(compiled.params.some((param) => Array.isArray(param) && param.length === 2 && param[0] === 'task-1' && param[1] === 'task-2'));
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { Context } from 'hono';

process.env.DATABASE_URL ||= 'postgres://fake:fake@127.0.0.1:1/unit_additional_assignees';
process.env.JWT_SECRET ||= 'unit-additional-assignees-secret';

const {
  additionalAssigneesByTask,
  compactAdditionalAssigneesByTask,
  groupAdditionalAssignees,
  listTaskAssignees,
  loadVisibleTaskAssigneeRows,
  standaloneTaskAssignees,
  toCompactAdditionalAssignees,
  withAdditionalAssignees,
  withCompactAdditionalAssignees,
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
  const calls: Array<unknown> = [];
  const executor = {
    execute: (query: unknown) => {
      calls.push(query);
      return Promise.resolve({ rows: rowsToReturn });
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
      if (opts?.append) {
        headers.append(name, value);
      } else {
        headers.set(name, value);
      }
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
  assert.equal((await compactAdditionalAssigneesByTask([], ACTOR, executor)).size, 0);
  assert.deepEqual(await withAdditionalAssignees([], ACTOR, executor), []);
  assert.deepEqual(await withCompactAdditionalAssignees([], ACTOR, executor), []);
  assert.deepEqual(await loadVisibleTaskAssigneeRows(['task-1'], { ...ACTOR, projectIds: [] }, executor), []);
  assert.equal((await additionalAssigneesByTask(['task-1'], { ...ACTOR, projectIds: [''] }, executor)).size, 0);
  assert.equal((await compactAdditionalAssigneesByTask(['task-1'], { ...ACTOR, projectIds: [''] }, executor)).size, 0);
  assert.equal(calls.length, 0, 'zero queries must run when task IDs or scoped projects are empty');
});

test('groupAdditionalAssignees preserves query input order with empty input, null primary, primary exclusion, dedupe, and grouping', { timeout: 30_000 }, () => {
  assert.equal(groupAdditionalAssignees([]).size, 0);

  const grouped = groupAdditionalAssignees([
    // Stored primary duplicate must be excluded from additional_assignees.
    makeRow({ id: 'j-0', task_id: 'task-a', primary_assignee_id: 'u-primary', user_id: 'u-primary' }),
    // Preserve exact query input order even when junction ids are not lexicographically ascending.
    makeRow({ id: 'j-z', task_id: 'task-a', primary_assignee_id: 'u-primary', user_id: 'u-first' }),
    makeRow({ id: 'j-a', task_id: 'task-a', primary_assignee_id: 'u-primary', user_id: 'u-second' }),
    // Duplicate user_id for task-a arriving later must be dropped while keeping the first occurrence.
    makeRow({ id: 'j-3', task_id: 'task-a', primary_assignee_id: 'u-primary', user_id: 'u-first', user_name: 'Duplicate' }),
    makeRow({ id: 'j-4', task_id: 'task-a', primary_assignee_id: 'u-primary', user_id: 'u-agent', user_kind: 'agent' }),
    // Null primary keeps every co-assignee in query input order.
    makeRow({ id: 'j-6', task_id: 'task-b', primary_assignee_id: null, user_id: 'u-null-1', user_avatar: null }),
    makeRow({ id: 'j-5', task_id: 'task-b', primary_assignee_id: null, user_id: 'u-null-2' }),
  ]);

  assert.deepEqual([...grouped.keys()].sort(), ['task-a', 'task-b']);
  assert.deepEqual(
    grouped.get('task-a'),
    [
      { user_id: 'u-first', user_name: 'Name u-first', user_avatar: 'https://example.test/u-first.png', user_kind: 'human' },
      { user_id: 'u-second', user_name: 'Name u-second', user_avatar: 'https://example.test/u-second.png', user_kind: 'human' },
      { user_id: 'u-agent', user_name: 'Name u-agent', user_avatar: 'https://example.test/u-agent.png', user_kind: 'agent' },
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

test('standaloneTaskAssignees preserves query input order, junction id, and primary duplicates while deduplicating repeated user_id', { timeout: 30_000 }, () => {
  const rows = standaloneTaskAssignees([
    makeRow({ id: 'j-b', task_id: 'task-1', primary_assignee_id: 'u-primary', user_id: 'u-extra' }),
    makeRow({ id: 'j-a', task_id: 'task-1', primary_assignee_id: 'u-primary', user_id: 'u-primary' }),
    makeRow({ id: 'j-c', task_id: 'task-1', primary_assignee_id: 'u-primary', user_id: 'u-extra', user_name: 'Later Dup' }),
  ]);

  assert.deepEqual(rows, [
    { id: 'j-b', user_id: 'u-extra', user_name: 'Name u-extra', user_avatar: 'https://example.test/u-extra.png', user_kind: 'human' },
    { id: 'j-a', user_id: 'u-primary', user_name: 'Name u-primary', user_avatar: 'https://example.test/u-primary.png', user_kind: 'human' },
  ]);
});

test('compact helpers omit user_avatar and drop empty additional_assignees on lists while REST keeps avatars and empty arrays', { timeout: 30_000 }, async () => {
  const fixture = [
    makeRow({ id: 'j-1', task_id: 'task-1', primary_assignee_id: 'u-primary', user_id: 'u-primary', user_avatar: 'data:image/png;base64,AAA' }),
    makeRow({ id: 'j-2', task_id: 'task-1', primary_assignee_id: 'u-primary', user_id: 'u-extra', user_avatar: 'https://cdn.test/avatar.png', user_kind: 'agent' }),
  ];

  assert.deepEqual(
    toCompactAdditionalAssignees([
      { user_id: 'u-extra', user_name: 'Name u-extra', user_avatar: 'https://cdn.test/avatar.png', user_kind: 'agent' },
    ]),
    [{ user_id: 'u-extra', user_name: 'Name u-extra', user_kind: 'agent' }],
  );

  // Compact AI/MCP mode: omits user_avatar and omits additional_assignees property when empty on lists.
  const compactExec = makeFakeExecutor(fixture);
  const compactList = await withCompactAdditionalAssignees(
    [{ id: 'task-1', title: 'Alpha' }, { id: 'task-2', title: 'Empty' }, { id: 'task-1', title: 'Dup ID' }],
    ACTOR,
    compactExec.executor,
  );
  assert.equal(compactExec.calls.length, 1);
  assert.deepEqual(compactList[0]!.additional_assignees, [
    { user_id: 'u-extra', user_name: 'Name u-extra', user_kind: 'agent' },
  ]);
  assert.equal('user_avatar' in compactList[0]!.additional_assignees![0]!, false);
  assert.deepEqual(Object.keys(compactList[0]!.additional_assignees![0]!).sort(), ['user_id', 'user_kind', 'user_name']);
  assert.equal('additional_assignees' in compactList[1]!, false);

  const dialect = new PgDialect();
  const compactSql = dialect.sqlToQuery(compactExec.calls[0] as any).sql;
  assert.match(compactSql, /NULL::text\s+AS\s+user_avatar/i);
  assert.doesNotMatch(compactSql, /"avatar_url"/);

  // Tool mode (no Hono context) on full helper: null avatars and empty arrays kept for compatibility.
  const toolExec = makeFakeExecutor(fixture);
  const enriched = await withAdditionalAssignees(
    [{ id: 'task-1', title: 'Alpha' }, { id: 'task-2', title: 'Empty' }, { id: 'task-1', title: 'Dup ID' }],
    ACTOR,
    toolExec.executor,
  );
  assert.equal(toolExec.calls.length, 1);
  assert.deepEqual(enriched[0]!.additional_assignees, [
    { user_id: 'u-extra', user_name: 'Name u-extra', user_avatar: null, user_kind: 'agent' },
  ]);
  assert.deepEqual(enriched[1]!.additional_assignees, []);

  const toolSql = dialect.sqlToQuery(toolExec.calls[0] as any).sql;
  assert.match(toolSql, /NULL::text\s+AS\s+user_avatar/i);
  assert.doesNotMatch(toolSql, /"avatar_url"/);

  // REST mode without avatars=address: keeps stored avatar directly and adds Vary: Accept.
  const plainRest = makeRestContext('application/json');
  const restExec = makeFakeExecutor(fixture);
  const restMap = await additionalAssigneesByTask(['task-1'], { ...ACTOR, context: plainRest.ctx }, restExec.executor);
  assert.equal(restExec.calls.length, 1);
  assert.equal(restMap.get('task-1')?.[0]?.user_avatar, 'https://cdn.test/avatar.png');
  assert.match(plainRest.headers.get('vary') ?? '', /accept/i);
  assert.match(dialect.sqlToQuery(restExec.calls[0] as any).sql, /"users"\."avatar_url"\s+AS\s+user_avatar/i);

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
  const addrSql = dialect.sqlToQuery(addrExec.calls[0] as any).sql;
  assert.match(addrSql, /NULL::text\s+AS\s+user_avatar/i);
  assert.doesNotMatch(addrSql, /"avatar_url"/);
  assert.match(addrRest.headers.get('vary') ?? '', /accept/i);
});

test('batch query compiles materialized CTEs, visibility, active membership, guest, project scope, audience, and template gate without task_watchers', { timeout: 30_000 }, async () => {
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
  const compiled = dialect.sqlToQuery(calls[0] as any);
  const query = compiled.sql.toLowerCase();
  assert.ok(!query.includes('task_watchers'), 'must never reference task_watchers');
  assert.match(query, /with\s+candidate_links\s+as\s+materialized\s*\(/);
  assert.match(query, /viewer_scope\s+as\s+materialized\s*\(/);
  assert.match(query, /visible_people\s+as\s+materialized\s*\(/);
  assert.match(query, /visible_tasks\s+as\s+materialized\s*\(/);
  assert.match(query, /select\s+distinct\s+user_id\s+from\s+candidate_links/);
  assert.match(query, /select\s+distinct\s+cl\.task_id\s+from\s+candidate_links\s+cl\s+inner join\s+visible_people\s+vp/);
  assert.match(query, /"task_assignees"\."task_id" = any\(\$\d+::text\[\]\)/);
  assert.match(query, /"tasks"\."org_id" = \$\d+/);
  assert.match(query, /"tasks"\."is_deleted" = \$\d+/);
  assert.match(query, /"tasks"\."is_template" = \$\d+/);
  assert.match(query, /"tasks"\."project_id" = any\(\$\d+::text\[\]\)/);
  assert.match(query, /"org_members"/);
  assert.match(query, /"agent_employees"/);
  assert.match(query, /"space_members"/);
  assert.match(query, /audience_reader/);
  assert.match(query, /order by\s+candidate_links\.created_at\s+asc,\s*candidate_links\.id\s+asc/);
  // Distinct task IDs only (2, not 3).
  assert.ok(compiled.params.some((param) => Array.isArray(param) && param.length === 2 && param[0] === 'task-1' && param[1] === 'task-2'));

  // Opt-in includeTemplateTaskId scopes the template exception strictly to the single requested task ID.
  await loadVisibleTaskAssigneeRows(['tpl-1', 'tpl-sub'], { ...ACTOR, includeTemplateTaskId: 'tpl-1' }, executor);
  assert.equal(calls.length, 2);
  const templateCompiled = dialect.sqlToQuery(calls[1] as any);
  const templateQuery = templateCompiled.sql.toLowerCase();
  assert.match(templateQuery, /\("tasks"\."is_template" = false or "tasks"\."id" = \$\d+\)/);
  assert.ok(templateCompiled.params.includes('tpl-1'));
  assert.match(templateQuery, /"tasks"\."org_id" = \$\d+/);
  assert.match(templateQuery, /"tasks"\."is_deleted" = \$\d+/);
  assert.match(templateQuery, /"org_members"/);
});

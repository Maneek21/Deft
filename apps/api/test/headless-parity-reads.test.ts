import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { humanEventsQuery } from '../src/lib/mcp-tools/human/domains/calendar.js';
import { humanFetch, humanSearch } from '../src/lib/mcp-tools/human/domains/search.js';
import { humanTaskGet, humanListMyTasks } from '../src/lib/mcp-tools/human/domains/tasks.js';

const viewer = { org_id: 'org', user_id: 'reader', role: 'member' as const, scopes: ['read:workspace'] };
const assigned = { ...viewer, scopes: ['read:tasks'] };

test('workspace access alone never queries a calendar', async t => {
  const query = t.mock.method(pg.Pool.prototype, 'query', async () => ({ rows: [] }));
  assert.deepEqual(JSON.parse((await humanSearch({ query: 'schedule' }, viewer)).content[0]!.text), []);
  for (const result of [await humanFetch({ id: 'event:private' }, viewer), await humanEventsQuery({}, viewer)]) {
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /Missing MCP scope: read:calendar/);
  }
  assert.equal(query.mock.callCount(), 0);
});

test('point reads check task, parent and project in the data statement', async t => {
  const statements: string[] = [];
  t.mock.method(pg.Pool.prototype, 'query', async (q: { text: string }) => {
    statements.push(q.text);
    return { rows: [] };
  });
  for (const call of [() => humanTaskGet({task_id: 'absent'}, assigned), () => humanFetch({id: 'task:absent'}, assigned)]) {
    statements.length = 0;
    assert.equal((await call()).isError, true);
    assert.equal(statements.length, 1);
    assert.match(statements[0]!, /parent_task_id/);
    assert.match(statements[0]!, /parent_project\.is_deleted = false/);
    assert.match(statements[0]!, /p\.is_deleted = false/);
    assert.match(statements[0]!, /connected_task/);
    assert.match(statements[0]!, /is_active/);
    assert.doesNotMatch(statements[0]!, /SELECT t\.\*|embedding|search_vector/);
  }
});

test('assigned tasks use one compact projection for each requested page size', async t => {
  const statements: string[] = [];
  t.mock.method(pg.Pool.prototype, 'query', async (q: { text: string }) => {
    statements.push(q.text);
    return { rows: [] };
  });
  for (const limit of [1, 20, 50]) {
    statements.length = 0;
    await humanListMyTasks({limit}, assigned);
    assert.equal(statements.length, 1);
    assert.doesNotMatch(statements[0]!, /description/);
    assert.match(statements[0]!, /parent_task_id/);
    assert.match(statements[0]!, /parent_project\.is_deleted = false/);
    assert.match(statements[0]!, /p\.is_deleted = false/);
    assert.match(statements[0]!, /connected_task/);
  }
});

test('an inaccessible document replay carries no old title, link or identifier', async t => {
  const { documentCreateReplay } = await import('../src/lib/mcp-tools/documents.js');
  t.mock.method(pg.Pool.prototype, 'query', async () => ({ rows: [] }));
  const result = await documentCreateReplay(viewer)({
    content: [{type: 'text', text: JSON.stringify({ document_id: 'removed', title: 'Private', url: '/d/removed' })}],
  });
  assert.deepEqual(JSON.parse(result.content[0]!.text), { created: true });
});

test('a revoked credential denies both transaction adapters before domain access', async () => {
  const { memoryWriteAdapter } = await import('../src/lib/mcp-tools/human/domains/knowledge.js');
  const { calendarCreateAdapter } = await import('../src/lib/mcp-tools/human/domains/calendar.js');
  const ctx = {...viewer, scopes: ['write:wiki', 'write:calendar']};
  const revoked = async () => false;
  const tx = {} as import('../src/lib/db.js').DbTransaction;
  assert.equal(await memoryWriteAdapter(ctx, {title:'Title', body:'Text'}, revoked).authorize(tx), false);
  assert.equal(await calendarCreateAdapter(ctx, {
    title:'Title', start:'2026-01-01T10:00:00Z', end:'2026-01-01T11:00:00Z',
  }, revoked).authorize(tx), false);
});

test('successful point and list reads keep one statement at 1, 20 and 50', async t => {
  const { assignedTaskPage } = await import('../src/lib/mcp-tools/human/domains/tasks.js');
  const rows = Array.from({length: 51}, (_, index) => ({
    id: '00000000-0000-4000-8000-' + String(index).padStart(12,'0'), number: index + 1, title: 'Parcel ' + index,
    priority: 'p1', status: 'todo', assignee_id: assigned.user_id, parent_task_id: null, due_date: null,
    project_id: 'project', updated_at: '2026-01-01 00:00:00.123456',
  }));
  const query = t.mock.method(pg.Pool.prototype, 'query', async (q: {text:string}) => ({
    rows: q.text.includes('recent_comments') ? [{ ...rows[0], recent_comments: [], recent_activity: [] }] : rows,
  }));
  for (const limit of [1, 20, 50]) {
    query.mock.resetCalls();
    const page = await assignedTaskPage({limit}, assigned);
    assert.equal(query.mock.callCount(), 1);
    assert.equal(page.items.length, limit);
    assert.deepEqual(page.next, {id: rows[limit - 1]!.id, updated_at: rows[0]!.updated_at});
    query.mock.resetCalls();
    const result = await humanTaskGet({task_id: rows[0]!.id}, assigned);
    assert.equal(JSON.parse(result.content[0]!.text).task.id, rows[0]!.id);
    assert.equal(query.mock.callCount(), 1);
    console.log({limit, listQueries: 1, pointQueries: query.mock.callCount(), returned: page.items.length});
  }
});

test('a task body page checks the same audience and version on every read', async t => {
  const domain = await import('../src/lib/mcp-tools/human/domains/tasks.js');
  const statements: string[] = [];
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text:string}) => {
    statements.push(q.text);
    return {rows: []};
  });
  assert.equal(await domain.taskBodyPage(assigned, 'absent', 'description', { offset: 200, version: '2026-01-01 00:00:00' }), undefined);
  assert.equal(statements.length, 1);
  assert.match(statements[0]!, /connected_task/);
  assert.match(statements[0]!, /updated_at =/);
  assert.match(statements[0]!, /substring\(.* FROM \$1::integer FOR \$2::integer\)/);
  for (const offset of [-1, 0.5, 2147483647, Number.MAX_SAFE_INTEGER]) {
    await assert.rejects(domain.taskBodyPage(assigned, 'absent', 'title', {offset, version: 'v'}), {code: 'VALIDATION_ERROR'});
  }
  assert.equal(statements.length, 1);
});

test('platform pages bound previews and advance only through returned tasks', async t => {
  const { boundedAssignedTaskPage } = await import('../src/lib/mcp-tools/human/domains/tasks.js');
  const rows = Array.from({ length: 50 }, (_, index) => ({
    id: String(index), updated_at: '2026-01-01 00:00:00.123456', title: 'x'.repeat(10000),
  }));
  t.mock.method(pg.Pool.prototype, 'query', async () => ({ rows }));
  const result = await boundedAssignedTaskPage({limit: 50}, assigned);
  assert.ok(result.items.length > 0 && result.items.length <= 8);
  assert.equal(result.next?.id, result.items.at(-1)?.id);
  assert.equal(result.items[0]?.title_truncated, true);
  assert.ok(result.items[0]!.title.length <= 96);
});

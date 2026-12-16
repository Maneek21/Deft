import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import pg from 'pg';
import {db} from '../src/lib/db.js';
import {humanTaskBulkUpdate} from '../src/lib/mcp-tools/human/domains/tasks.js';
import {textResult, type ToolResult} from '../src/lib/mcp-tools/types.js';

const writer = {org_id: 'org', user_id: 'actor', client_id: 'client', token_id: 'token',
  role: 'member' as const, scopes: ['write:tasks']};
const reader = {...writer, scopes: ['write:tasks', 'read:tasks']};
const args = {task_ids: ['one', 'two'], updates: {priority: 'p3'}, idempotency_key: 'bulk'};
const full = {success: true, requested: 2, updated: 2, updated_ids: args.task_ids, fields: ['priority']};

function fixture(t: TestContext) {
  const state = {receipt: null as ToolResult | null, visible: [...args.task_ids], active: true, guest: false,
    writes: 0, activities: 0, receipts: 0, unchanged: new Set<string>(), checks: 0};
  t.mock.method(db, 'transaction', async (fn: (tx: typeof db) => Promise<unknown>) => fn(db));
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text:string}, values: unknown[]) => {
    const sql = q.text;
    if (sql.startsWith('insert') && sql.includes('client_id')) {
      const metadata = values.find(value => typeof value === 'string' && value.includes('"tool_name"'));
      state.receipt = JSON.parse(String(metadata)).result;
      state.receipts++;
    } else if (sql.includes('client_id')) {
      return {rows: state.receipt ? [[{result: state.receipt}]] : []};
    } else if (sql.includes('from "users" left join "org_members"')) {
      return {rows: [[!state.active ? null : state.guest ? 'guest' : 'member', 'human', false]]};
    } else if (sql.includes('from "org_members"')) {
      return {rows: state.active ? [['member']] : []};
    } else if (sql.startsWith('update "tasks"')) state.writes++;
    else if (sql.startsWith('insert into "task_activity"')) state.activities++;
    else if (sql.includes('from "tasks"')) {
      const ids = state.visible.filter(id => values.includes(id));
      if (sql.includes('"estimation"')) {
        return {rows: ids.map(id => [id, 'project', 'todo', state.unchanged.has(id) ? 'p3' : 'p1', null,null,null,null])};
      }
      assert.match(sql, /is_deleted/);
      assert.match(sql, /live_reader\.is_active/);
      state.checks++;
      return {rows: ids.map(id => [id])};
    } else assert.fail('Unexpected query');
    return {rows: []};
  });
  return state;
}

for (const unchanged of [[], ['two'], ['one','two']]) {
  test('write-only bulk retry returns exactly the initial summary with ' + unchanged.length + ' unchanged', async t => {
    const state = fixture(t);
    state.unchanged = new Set(unchanged);
    const ids = args.task_ids.filter(id => !state.unchanged.has(id));
    const first = await humanTaskBulkUpdate(args, writer);
    assert.deepEqual(first, textResult({...full, updated: ids.length, updated_ids: ids, fields: ids.length ? full.fields : []}));
    assert.deepEqual(await humanTaskBulkUpdate(args, writer), first);
    assert.equal(state.receipts, 1);
    assert.equal(state.activities, ids.length ? 1 : 0);
    assert.equal(state.writes, state.activities);
    assert.equal(state.checks, 2);
    state.visible = ['one'];
    assert.equal((await humanTaskBulkUpdate(args, writer)).isError, true);
    assert.equal(state.receipts, 1);
  });
}

test('a bulk key reused with different targets or changes cannot replay a summary or repeat the effect', async t => {
  const state = fixture(t);
  assert.deepEqual(await humanTaskBulkUpdate(args, writer), textResult(full));
  for (const input of [{...args, task_ids:['one','three']}, {...args, updates:{priority:'p2'}},
    {...args, updates:{estimation:'Private value'}}]) {
    const answer = await humanTaskBulkUpdate(input, writer);
    assert.equal(answer.isError, true);
    assert.doesNotMatch(JSON.stringify(answer), /updated_ids|priority|Private value|one|two/);
  }
  assert.equal(state.writes, 1);
  assert.equal(state.activities, 1);
  assert.equal(state.receipts, 1);
});

test('losing permission never expands a bulk replay', async t => {
  const state = fixture(t);
  assert.deepEqual(await humanTaskBulkUpdate(args, reader), textResult(full));
  const limited = await humanTaskBulkUpdate(args, writer);
  assert.doesNotMatch(limited.content[0]!.text, /requested|fields|priority/);
  state.guest = true;
  const guest = await humanTaskBulkUpdate(args, reader);
  assert.equal(JSON.parse(guest.content[0]!.text).status, 'already_completed');
  assert.doesNotMatch(guest.content[0]!.text, /updated_ids|priority/);
  state.active = false;
  assert.equal((await humanTaskBulkUpdate(args, reader)).isError, true);
  assert.equal(state.activities, 1);
});

test('legacy bulk references stay minimal without read scope and strip unrelated stored data', async t => {
  const state = fixture(t);
  const minimal = {success:true, updated_ids:args.task_ids};
  for (const legacy of [minimal, {...full, fields:['priority','Private value'], title:'Old title'}]) {
    state.receipt = textResult(legacy);
    assert.deepEqual(await humanTaskBulkUpdate(args, writer), textResult(minimal));
    const visible = await humanTaskBulkUpdate(args, reader);
    assert.deepEqual(visible, textResult('fields' in legacy ? full : {success:true, updated:2, updated_ids:args.task_ids}));
  }
  assert.equal(state.writes, 0);
  assert.equal(state.receipts, 0);
});

test('bulk replay keeps update values and receipt metadata out of both public answers', async t => {
  const state = fixture(t);
  const input = {...args, updates:{estimation:'Private estimate', priority:'p3'}};
  const first = await humanTaskBulkUpdate(input, writer);
  assert.deepEqual(first, textResult({...full, fields:['priority','estimation']}));
  assert.doesNotMatch(JSON.stringify(state.receipt), /Private estimate|p3|actor|client|token/);
  const replay = await humanTaskBulkUpdate({...args, updates:{priority:'p3', estimation:'Private estimate'}}, writer);
  assert.deepEqual(replay, first);
  const other = await humanTaskBulkUpdate(input, {...writer, token_id:'different-token'});
  assert.equal(other.isError, true);
  assert.doesNotMatch(other.content[0]!.text, /Private estimate|updated_ids|priority/);
  assert.equal(state.activities, 1);
  assert.equal(state.receipts, 1);
});

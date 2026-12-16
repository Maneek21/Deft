import {createHash, createHmac, randomBytes} from 'node:crypto';
import {env} from '../src/lib/env.js';
import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import pg from 'pg';
import {db} from '../src/lib/db.js';
import {humanTaskBulkUpdate} from '../src/lib/mcp-tools/human/domains/tasks.js';
import {errorResult, textResult, type ToolResult} from '../src/lib/mcp-tools/types.js';

const writer = {org_id: 'org', user_id: 'actor', client_id: 'client', token_id: 'token',
  role: 'member' as const, scopes: ['write:tasks']};
const reader = {...writer, scopes: ['write:tasks', 'read:tasks']};
const args = {task_ids: ['one', 'two'], updates: {priority: 'p3'}, idempotency_key: 'bulk'};
const full = {success: true, requested: 2, updated: 2, updated_ids: args.task_ids, fields: ['priority']};

function fixture(t: TestContext) {
  const state = {receipt: null as ToolResult | null, visible: [...args.task_ids], active: true, guest: false,
    lookups: 0, writes: 0, activities: 0, receipts: 0, unchanged: new Set<string>(), checks: 0, memberships: 0};
  t.mock.method(db, 'transaction', async (fn: (tx: typeof db) => Promise<unknown>) => fn(db));
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text:string}, values: unknown[]) => {
    const sql = q.text;
    if (sql.startsWith('insert') && sql.includes('client_id')) {
      const metadata = values.find(value => typeof value === 'string' && value.includes('"tool_name"'));
      state.receipt = JSON.parse(String(metadata)).result;
      state.receipts++;
    } else if (sql.includes('client_id')) {
      state.lookups++;
      return {rows: state.receipt ? [[{result: state.receipt}]] : []};
    } else if (sql.includes('from "users" left join "org_members"')) {
      return {rows: [[!state.active ? null : state.guest ? 'guest' : 'member', 'human', false]]};
    } else if (sql.includes('from "org_members"')) {
      state.memberships++;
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
      if (!state.active) return {rows: []};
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
    assert.equal(state.memberships, 0);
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

test('unmarked bulk results cannot prove a matching request for any scope', async t => {
  const state = fixture(t);
  const minimal = {success:true, updated_ids:args.task_ids};
  for (const legacy of [minimal, {...full, fields:['priority','Private value'], title:'Old title'}]) {
    state.receipt = textResult(legacy);
    for (const ctx of [reader, writer]) assert.deepEqual(await humanTaskBulkUpdate(args, ctx), uncertain);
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

const conflict = errorResult('This key belongs to different input. Use a new key for a new request.');

test('guest conflicts stay distinct from matching retries and inactive refusal takes precedence', async t => {
  const state = fixture(t);
  assert.deepEqual(await humanTaskBulkUpdate(args, writer), textResult(full));
  state.guest = true;
  assert.deepEqual(await humanTaskBulkUpdate(args, writer), textResult({
    status:'already_completed', replayed:true,
    message:'This request was already completed. Read the current state with the matching read tool.',
  }));
  for (const input of [{...args, task_ids:['one','three']}, {...args, task_ids:['two','one']},
    {...args, updates:{priority:'p2'}}]) {
    assert.deepEqual(await humanTaskBulkUpdate(input, writer), conflict);
  }
  const changed = {...writer, token_id:'new'};
  assert.deepEqual(await humanTaskBulkUpdate(args, changed), conflict);
  state.active = false;
  for (const ctx of [writer, changed]) {
    assert.deepEqual(await humanTaskBulkUpdate(args, ctx), errorResult('Workspace membership required'));
  }
  assert.deepEqual([state.writes,state.activities,state.receipts], [1,1,1]);
});

test('OAuth refresh preserves the grant but a different grant, client, actor or credential family conflicts', async t => {
  const state = fixture(t);
  const oauth = {...writer, principal_kind:'oauth' as const, grant_id:writer.token_id};
  assert.deepEqual(await humanTaskBulkUpdate(args, oauth), textResult(full));
  assert.deepEqual(await humanTaskBulkUpdate(args, {...oauth, token_id:'refresh'}), textResult(full));
  for (const ctx of [writer, {...oauth, grant_id:'new'}, {...oauth, client_id:'other'}, {...oauth, user_id:'other'}]) {
    assert.deepEqual(await humanTaskBulkUpdate(args, ctx), conflict);
  }
  assert.deepEqual([state.writes,state.activities,state.receipts], [1,1,1]);
});

const uncertain = errorResult('Check the original receipt before trying again.');
const input = {task_ids:args.task_ids, updates:args.updates};
const connection = ['human', writer.client_id, ['token', writer.token_id]];
const legacyHash = (credential: unknown) => createHash('sha256').update(JSON.stringify([
  'task_bulk_update', writer.org_id, writer.user_id, credential, input,
])).digest('hex');

test('bulk receipts use a keyed versioned request proof instead of the reproducible v2 digest', async t => {
  const state = fixture(t);
  const first = await humanTaskBulkUpdate(args, writer);
  assert.deepEqual(first, textResult(full));
  const stored = JSON.parse(JSON.stringify(state.receipt)).content[0];
  assert.equal(stored._meta.bulkRequest === 'v2:' + legacyHash(connection), false);
  const expected = createHmac('sha256', env.ENCRYPTION_KEY).update('deft.task_bulk_update.request.v3\0')
    .update(JSON.stringify([writer.org_id, writer.user_id, connection, input])).digest('hex');
  assert.ok(stored._meta.bulkRequest === 'v3:' + expected);
  assert.deepEqual(await humanTaskBulkUpdate(args, writer), first);
  assert.deepEqual([state.writes,state.activities,state.receipts], [1,1,1]);
});

test('rotated keys and altered receipt data refuse replay without new effects', async t => {
  const state = fixture(t);
  const first = await humanTaskBulkUpdate(args, writer);
  const original = env.ENCRYPTION_KEY;
  try {
    env.ENCRYPTION_KEY = randomBytes(32).toString('hex');
    assert.deepEqual(await humanTaskBulkUpdate(args, writer), uncertain);
    state.guest = true;
    assert.deepEqual(await humanTaskBulkUpdate(args, writer), uncertain);
    state.active = false;
    assert.deepEqual(await humanTaskBulkUpdate(args, writer), errorResult('Workspace membership required'));
    state.active = true;
    state.guest = false;
  } finally {
    env.ENCRYPTION_KEY = original;
  }
  assert.deepEqual(await humanTaskBulkUpdate(args, writer), first);
  const block = JSON.parse(JSON.stringify(state.receipt)).content[0];
  for (const altered of [
    {...block, text:JSON.stringify({...full, updated_ids:[]})},
    {...block, _meta:{...block._meta, writeOnly:false}},
    {...block, _meta:{...block._meta, bulkRequest:'v3:' + '0'.repeat(64)}},
    {...block, _meta:{...block._meta, receiptMac:undefined}},
  ]) {
    state.receipt = {content:[altered], isError:false};
    assert.deepEqual(await humanTaskBulkUpdate(args, writer), uncertain);
  }
  assert.deepEqual([state.writes,state.activities,state.receipts], [1,1,1]);
});

test('unkeyed v1 and v2 markers never verify or repeat effects, including after a guest downgrade', async t => {
  const state = fixture(t);
  for (const bulkRequest of [legacyHash(writer.token_id), 'v2:' + legacyHash(connection)]) {
    const block = {...textResult(full).content[0]!, _meta:{bulkRequest, writeOnly:true}};
    state.receipt = {content:[block], isError:false};
    for (const guest of [false,true]) {
      state.guest = guest;
      assert.deepEqual(await humanTaskBulkUpdate(args, writer), uncertain);
      assert.deepEqual(await humanTaskBulkUpdate({...args, updates:{priority:'p2'}}, reader), uncertain);
    }
  }
  assert.deepEqual([state.writes,state.activities,state.receipts], [0,0,0]);
});

for (const updated_ids of [['one'], []]) {
  test('verified replay checks unchanged targets in one batch with ' + updated_ids.length + ' changes', async t => {
    const state = fixture(t);
    state.unchanged = new Set(args.task_ids.filter(id => !updated_ids.includes(id)));
    const first = await humanTaskBulkUpdate(args, writer);
    assert.deepEqual(JSON.parse(first.content[0]!.text).updated_ids, updated_ids);
    state.visible = ['one'];
    for (const ctx of [reader, writer]) {
      assert.deepEqual(await humanTaskBulkUpdate(args, ctx), errorResult('Tasks not found'));
    }
    state.visible = [...args.task_ids];
    assert.deepEqual(await humanTaskBulkUpdate(args, writer), first);
    assert.deepEqual([state.checks,state.memberships], [4,0]);
    const count = updated_ids.length ? 1 : 0;
    assert.deepEqual([state.writes,state.activities,state.receipts], [count,count,1]);
  });
}

test('concurrent retries of an existing receipt recheck visibility and never repeat effects', async t => {
  const state = fixture(t);
  const first = await humanTaskBulkUpdate(args, writer);
  const retry = () => Promise.all(Array.from({length:5}, () => humanTaskBulkUpdate(args, writer)));
  assert.deepEqual(await retry(), Array(5).fill(first));
  state.visible = ['one'];
  assert.deepEqual(await retry(), Array(5).fill(errorResult('Tasks not found')));
  assert.deepEqual([state.lookups,state.checks,state.writes,state.activities,state.receipts], [11,11,1,1,1]);
});

test('stripped, inherited, extra or unreadable bulk proofs cannot produce a replay', async t => {
  const state = fixture(t);
  await humanTaskBulkUpdate(args, writer);
  const block = JSON.parse(JSON.stringify(state.receipt)).content[0];
  const plain = textResult(full).content[0]!;
  for (const bad of [plain, Object.assign(Object.create({_meta:block._meta}), plain),
    {...block,_meta:Object.create(block._meta)}, {...block,_meta:{...block._meta,extra:true}},
    {...block,text:42}]) {
    state.receipt = {content:[bad],isError:false};
    for (const guest of [false,true]) {
      state.guest = guest;
      assert.deepEqual(await humanTaskBulkUpdate(args, writer), uncertain);
    }
  }
  assert.deepEqual([state.writes,state.activities,state.receipts], [1,1,1]);
});

test('receipt binds the trimmed capped explicit key and rejects cross-key or fallback substitution', async t => {
  const state = fixture(t);
  const key = 'private-key-'.repeat(14).slice(0,160);
  const call = (idempotency_key?: string) => humanTaskBulkUpdate({...args,idempotency_key}, writer);
  const first = await call('  ' + key + 'tail ');
  assert.deepEqual(first, textResult(full));
  assert.ok(!JSON.stringify(state.receipt).includes(key));
  assert.deepEqual(await call(key), first);
  assert.deepEqual(await call(key + 'different'), first);
  for (const other of [key.slice(1), 'other', undefined, ' ']) assert.deepEqual(await call(other), uncertain);
  assert.deepEqual([state.lookups,state.writes,state.activities,state.receipts], [7,1,1,1]);
});

test('implicit receipts follow shared fallback identity including raw fields omitted by validation', async t => {
  const state = fixture(t);
  const implicit = {task_ids:args.task_ids,updates:{priority:'p3',extra:'a'}};
  const first = await humanTaskBulkUpdate(implicit, writer);
  assert.deepEqual(first, textResult(full));
  assert.deepEqual(await humanTaskBulkUpdate({...implicit,updates:{extra:'a',priority:'p3'},idempotency_key:'  '}, writer), first);
  assert.deepEqual(await humanTaskBulkUpdate({...implicit,updates:{priority:'p3',extra:'b'}}, writer), uncertain);
  assert.deepEqual(await humanTaskBulkUpdate({...implicit,idempotency_key:'fallback'}, writer), uncertain);
  assert.deepEqual([state.lookups,state.writes,state.activities,state.receipts], [4,1,1,1]);
});

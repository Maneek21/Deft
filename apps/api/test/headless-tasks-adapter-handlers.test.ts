import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import pg from 'pg';
import {getTableColumns} from 'drizzle-orm';
import {nativeCreateRequests, savedViews, tasks, taskComments} from '@deft/db/schema';
import {db} from '../src/lib/db.js';
import * as domain from '../src/lib/mcp-tools/human/domains/tasks.js';
import {wasReplayed} from '../src/lib/mcp-tools/human/idempotency.js';
import {textResult} from '../src/lib/mcp-tools/types.js';

const ctx = {org_id: 'org', user_id: 'actor', role: 'member' as const, scopes: ['write:tasks'],
  principal_kind: 'human' as const, token_id: 'fixture'};
const create = {title: 'Plant', project_id: 'garden', idempotency_key: 'retry'};
const batch = {task_ids: ['a','b'], updates: {priority: 'p3'}, idempotency_key: 'batch'};
function fixture(t: TestContext) {
  const state = {active: true, busyWitness:false, project:true, scopes: [...ctx.scopes], visible: ['a','b'], receipts: new Map<string,unknown[]>(),
    writes: 0, activities: 0, statements: 0, role: 'member', unchanged: false, tx: false, lost: false,
    fields: [] as unknown[][]};
  t.mock.method(db, 'transaction', async (fn: (tx: typeof db) => Promise<unknown>) => {
    assert.equal(state.tx, false);
    state.tx = true;
    try {
      const value = await fn(db);
      if (state.lost) throw new Error('simulated reply loss');
      return value;
    } finally { state.tx = false; }
  });
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text:string}, values: unknown[]) => {
    assert.ok(state.tx, 'all database operations use the receipt transaction');
    state.statements++;
    const sql = q.text.trim();
    if (sql.includes('pg_try_advisory')) return {rows: [{acquired: true}]};
    if (sql.startsWith('select') && sql.includes('from "mcp_tokens"')) return {rows: state.active ? [[state.scopes]] : []};
    if (sql.startsWith('select') && sql.includes('from "oauth_access_tokens"')) {
      return {rows: [[state.scopes, state.scopes, new Date(Date.now()+60000).toISOString().slice(0,-1)]]};
    }
    if (sql.startsWith('select') && sql.includes('from "native_create_requests"')) {
      const row = state.receipts.get(String(values[0]));
      return {rows: row ? [row] : []};
    }
    if (sql.startsWith('insert into "native_create_requests"')) {
      assert.equal(state.receipts.has(String(values[0])), false);
      assert.equal(Object.keys(getTableColumns(nativeCreateRequests)).length, 7);
      state.receipts.set(String(values[0]), [...values, new Date().toISOString()]);
      return {rows: []};
    }
    if (sql.startsWith('select') && sql.includes('from "org_members"') && !sql.includes('from "tasks"')) {
      return {rows: [[state.role]]};
    }
    if (state.busyWitness && sql.includes('FOR SHARE OF named_task NOWAIT')) {
      throw Object.assign(new Error('private witness'), {code:'55P03'});
    }
    if (sql.startsWith('select') && sql.includes('from "projects"')) return {rows: state.project ? [['garden','GRD','Garden']] : []};
    if (sql.startsWith('UPDATE projects')) return {rows: [{task_counter: 1}]};
    if (sql.startsWith('insert into "task_activity"')) {
      state.activities++;
      if (values.includes('priority_changed')) {
        state.fields = values.flatMap((value,index) => value === 'priority_changed'
          ? [[values[index-4], values[index-2], values[index+1]]] : []);
      }
      return {rows: []};
    }
    if (sql.includes('from "task_activity"')) return {rows: state.fields};
    if (sql.startsWith('insert into "saved_views"') || sql.includes('from "saved_views"')) {
      if (sql.startsWith('insert')) state.writes++;
      return {rows: state.visible.length ? [Object.keys(getTableColumns(savedViews)).map(k => k === 'id' ? 'view' : null)] : []};
    }
    if (sql.startsWith('insert into "task_comments"')) {
      state.writes++;
      return {rows: [Object.keys(getTableColumns(taskComments)).map(k => k === 'id' ? 'comment' : null)]};
    }
    if (sql.startsWith('SELECT t.id')) return {rows: state.visible.length ? [{id:'a'}] : []};
    if (sql.includes('from "tasks"') || sql.startsWith('insert into "tasks"') || sql.startsWith('update "tasks"')) {
      if (!sql.startsWith('select')) state.writes++;
      const row: Record<string,unknown> = {id:'a', number:1, title:'Plant', priority:'p1', status:'todo', project_id:'garden'};
      if (sql.includes('"title"')) return {rows: state.visible.length ? [Object.keys(getTableColumns(tasks)).map(k => row[k] ?? null)] : []};
      return {rows: state.visible.filter(id => values.includes(id)).map(id =>
        [id,'garden','todo',id === 'b' || state.unchanged ? 'p3' : 'p1',null,null,null,null])};
    }
    throw new Error('Unexpected statement');
  });
  return state;
}

// The mock store starts empty and has no older writer. The registered handler
// has no such evidence and must refuse the exact same missing receipt.
function isolated() {
  return domain.taskWritersWithHistory(async () => ({status:'absent', serialized:true}));
}

test('the registered handler holds ambiguous history and projects verified receipts', async t => {
  const state = fixture(t);
  assert.match((await domain.humanTaskCreate(create, ctx)).content[0]!.text, /UNKNOWN_COMPLETION/);
  assert.equal(state.writes, 0);
  const fresh = isolated();
  state.lost = true;
  assert.match((await fresh.humanTaskCreate(create, ctx)).content[0]!.text, /UNKNOWN_COMPLETION/);
  state.lost = false;
  const replay = await domain.humanTaskCreate(create, ctx);
  assert.deepEqual(replay, textResult({id:'a'}));
  assert.ok(wasReplayed(replay));
  assert.equal(state.writes, 1);
  assert.equal(state.activities, 1);
  assert.equal(state.receipts.size, 1);
  assert.doesNotMatch(JSON.stringify([...state.receipts.values()]), /Plant|retry/);
  state.visible = [];
  assert.match((await domain.humanTaskCreate(create, ctx)).content[0]!.text, /NOT_FOUND/);
  assert.match((await domain.humanTaskCreate({...create,title:'Water'}, ctx)).content[0]!.text, /IDEMPOTENCY_CONFLICT/);
  state.active = false;
  assert.match((await domain.humanTaskCreate(create, ctx)).content[0]!.text, /FORBIDDEN/);
});

test('update, transition, comment and saved view handlers project only live references', async t => {
  const state = fixture(t);
  const api = isolated();
  const args = {task_id:'a',idempotency_key:'same'};
  const calls = [
    () => api.humanTaskUpdate({...args,patch:{title:'Plant'}},ctx),
    () => api.humanTaskTransition({...args,status:'todo'},ctx),
    () => api.humanCommentOnTask({...args,content:'Hello'},ctx),
    () => api.humanTaskSavedViewCreate({name:'Mine',config:{},idempotency_key:'same'},ctx),
  ];
  for (const call of calls) {
    const first = await call();
    assert.equal(first.isError, false, first.content[0]?.text);
    const replay = await call();
    assert.ok(wasReplayed(replay));
    assert.doesNotMatch(replay.content[0]!.text, /Plant|Hello|Mine/);
  }
  assert.equal(state.receipts.size, 4);
  assert.equal(state.activities, 1);
  assert.equal(state.writes, 2);
  state.visible = [];
  for (const call of calls) assert.match((await call()).content[0]!.text, /NOT_FOUND/);
});

test('complete bulk no-op still checks unchanged targets, scopes and conflict before guest redaction', async t => {
  const state = fixture(t);
  state.unchanged = true;
  const api = isolated();
  const expected = textResult({success:true,requested:2,updated:0,updated_ids:[],fields:[]});
  assert.deepEqual(await api.humanTaskBulkUpdate(batch,ctx), expected);
  assert.deepEqual(await domain.humanTaskBulkUpdate(batch,ctx), expected);
  state.role = 'guest';
  const guest = {...ctx, role:'guest' as const};
  const minimal = await domain.humanTaskBulkUpdate(batch,guest);
  assert.deepEqual(JSON.parse(minimal.content[0]!.text), {status:'already_completed',replayed:true,
    message:'This request was already completed. Read the current state with the matching read tool.'});
  assert.match((await domain.humanTaskBulkUpdate({...batch,task_ids:['b','a']},guest)).content[0]!.text,/IDEMPOTENCY_CONFLICT/);
  state.visible = ['a'];
  assert.match((await domain.humanTaskBulkUpdate(batch,guest)).content[0]!.text, /NOT_FOUND/);
  assert.equal(state.activities, 0);
  assert.equal(state.writes, 0);
});

test('partial batch replays the original changes and rejects reordered duplicates or lost visibility', async t => {
  const state = fixture(t);
  const api = isolated();
  const first = await api.humanTaskBulkUpdate(batch, ctx);
  assert.deepEqual(first, textResult({success:true,requested:2,updated:1,updated_ids:['a'],fields:['priority']}));
  state.unchanged = true;
  assert.deepEqual(await domain.humanTaskBulkUpdate(batch, ctx), first);
  const changed = await domain.humanTaskBulkUpdate({...batch,task_ids:['a','b','a']},ctx);
  assert.match(changed.content[0]!.text, /IDEMPOTENCY_CONFLICT/);
  state.visible = ['a'];
  assert.match((await domain.humanTaskBulkUpdate(batch,ctx)).content[0]!.text, /NOT_FOUND/);
  state.visible = ['a','b'];
  state.fields = [];
  assert.match((await domain.humanTaskBulkUpdate(batch,ctx)).content[0]!.text, /UNKNOWN_COMPLETION/);
  assert.equal(state.activities, 1);
  assert.equal(state.writes, 1);
});

test('grant refresh preserves receipts, scope loss narrows them and different principals see no references', async t => {
  const state = fixture(t);
  const api = isolated();
  state.scopes.push('read:tasks');
  const oauth = {...ctx, principal_kind:'oauth' as const, grant_id:'grant', client_id:'client'};
  const first = await api.humanTaskBulkUpdate(batch, {...oauth,scopes:state.scopes});
  assert.equal(first.isError, false, first.content[0]!.text);
  assert.deepEqual(await domain.humanTaskBulkUpdate(batch, {...oauth, token_id:'rotated'}),
    textResult({success:true,updated_ids:['a']}));
  for (const other of [ctx, {...oauth,grant_id:'other'}, {...oauth,client_id:'other'}, {...oauth,user_id:'other'}]) {
    const result = await domain.humanTaskBulkUpdate(batch, other);
    assert.match(result.content[0]!.text, /UNKNOWN_COMPLETION/);
    assert.doesNotMatch(result.content[0]!.text, /updated_ids|priority/);
  }
  state.role = 'guest';
  assert.match((await domain.humanTaskBulkUpdate(batch,oauth)).content[0]!.text, /FORBIDDEN/);
  assert.equal(state.writes, 1);
});

test('readable create returns the live project and benchmark task identity', async t => {
  const state = fixture(t);
  state.scopes.push('read:tasks');
  const api = isolated();
  const first = await api.humanTaskCreate(create,{...ctx,scopes:state.scopes});
  const row = JSON.parse(first.content[0]!.text);
  assert.equal(row.task_id,row.id);
  assert.equal(row.identifier,row.task_key);
  assert.equal(row.number,1);
  assert.equal(row.project_name,'Garden');
  assert.equal(row.assignee_email,null);
  t.diagnostic(JSON.stringify({createStatements:state.statements}));
});

test('unauthorized shared views and missing projects are definite refusals without receipts', async t => {
  const state = fixture(t);
  const api = isolated();
  const denied = await api.humanTaskSavedViewCreate({name:'Mine',config:{},is_shared:true,idempotency_key:'view'},ctx);
  assert.match(denied.content[0]!.text, /owners and admins/);
  state.project = false;
  const missing = await api.humanTaskCreate(create,ctx);
  assert.match(missing.content[0]!.text, /project not found/);
  assert.equal(state.receipts.size,0);
  assert.equal(state.writes,0);
});

for (const size of [1,20,50]) {
  test('indexed bulk changes and exact summaries at ' + size + ' targets', async t => {
    const state = fixture(t);
    state.visible = Array.from({length:size}, (_,i) => 'row-' + i);
    const request = {...batch,task_ids:state.visible};
    const first = await isolated().humanTaskBulkUpdate(request,ctx);
    assert.deepEqual(first, textResult({success:true,requested:size,updated:size,updated_ids:state.visible,fields:['priority']}));
    const initial = state.statements;
    assert.deepEqual(await domain.humanTaskBulkUpdate(request,ctx),first);
    assert.equal(state.activities,1);
    assert.equal(state.writes,1);
    assert.equal(state.fields.length,size);
    assert.doesNotMatch(JSON.stringify([...state.receipts.values()]), /priority|row-|p3/);
    t.diagnostic(JSON.stringify({size,initial,replay:state.statements-initial}));
  });
}

test('guest witness contention leaves the key available for one successful retry', async t => {
  const state = fixture(t);
  state.role = 'guest';
  state.busyWitness = true;
  const guest = {...ctx, role:'guest' as const};
  const writer = isolated();
  const busy = await writer.humanTaskCreate(create, guest);
  assert.equal(busy.isError, true);
  assert.match(busy.content[0]!.text, /^INTENT_BUSY:/);
  assert.doesNotMatch(JSON.stringify(busy), /private witness|garden|named_task|55P03/);
  assert.deepEqual([state.receipts.size, state.writes, state.activities], [0,0,0]);
  state.busyWitness = false;
  const prior = state.statements;
  const fresh = await writer.humanTaskCreate(create, guest);
  assert.equal(fresh.isError, false);
  assert.equal(state.statements - prior, 12);
  const replay = await writer.humanTaskCreate(create, guest);
  assert.ok(wasReplayed(replay));
  assert.deepEqual([state.receipts.size, state.writes, state.activities], [1,1,1]);
});

for (const role of ['member', 'owner', 'guest'] as const) {
  test(`task_create projects only the authorized ${role} replay without another write`, async t => {
    const state = fixture(t);
    state.role = role;
    const actor = {...ctx, role};
    const fresh = await isolated().humanTaskCreate(create, actor);
    assert.deepEqual(fresh, textResult({id:'a'}));
    assert.equal(wasReplayed(fresh), false);
    const before = state.statements;
    const replay = await domain.humanTaskCreate(create, actor);
    const trusted = wasReplayed(replay);
    t.diagnostic(JSON.stringify({role, replay, trusted, statements:state.statements - before}));
    assert.ok(trusted);
    if (role === 'guest') {
      assert.deepEqual(replay, textResult({status:'already_completed', replayed:true}));
    } else {
      assert.equal(JSON.stringify(replay), JSON.stringify(fresh));
    }
    assert.equal(state.statements - before, 5);
    state.visible = [];
    assert.match((await domain.humanTaskCreate(create, actor)).content[0]!.text, /NOT_FOUND/);
    state.role = role === 'guest' ? 'member' : 'guest';
    assert.match((await domain.humanTaskCreate(create, actor)).content[0]!.text, /FORBIDDEN/);
    assert.deepEqual([state.receipts.size, state.writes, state.activities], [1,1,1]);
  });
}

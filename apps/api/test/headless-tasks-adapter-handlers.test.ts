import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import pg from 'pg';
import {getTableColumns} from 'drizzle-orm';
import {nativeCreateRequests, savedViews, tasks, taskComments} from '@deft/db/schema';
import {db} from '../src/lib/db.js';
import * as domain from '../src/lib/mcp-tools/human/domains/tasks.js';
import {wasReplayed} from '../src/lib/mcp-tools/human/idempotency.js';
import type {HumanToolContext} from '../src/lib/mcp-tools/human/shared.js';
import {McpWriteError} from '../src/lib/mcp-intent.js';
import {errorResult, textResult, type ToolResult} from '../src/lib/mcp-tools/types.js';

const ctx = {org_id: 'org', user_id: 'actor', role: 'member' as const, scopes: ['write:tasks'],
  principal_kind: 'human' as const, token_id: 'fixture'};
const create = {title: 'Plant', project_id: 'garden', idempotency_key: 'retry'};
const batch = {task_ids: ['a','b'], updates: {priority: 'p3'}, idempotency_key: 'batch'};
function fixture(t: TestContext, witness?: 'driver' | 'shape' | 'lost rollback' | 'lost commit') {
  const state = {active: true, busyWitness:false, project:true, scopes: [...ctx.scopes], visible: ['a','b'], receipts: new Map<string,unknown[]>(),
    writes: 0, activities: 0, statements: 0, role: 'member', unchanged: false, tx: false, lost: false,
    boundary: [] as string[], fields: [] as unknown[][]};
  if (witness) {
    // Leave Drizzle's transaction owner in charge of BEGIN/COMMIT/ROLLBACK.
    t.mock.method(db.$client, 'connect', async () => ({
      release() { state.boundary.push('release'); },
      async query(q: {text:string}, values: unknown[]) {
        if (['begin','commit','rollback'].includes(q.text)) {
          state.boundary.push(q.text);
          state.tx = q.text === 'begin';
          if (witness === 'lost ' + q.text) throw new Error('private acknowledgement loss');
          return {rows:[]};
        }
        return db.$client.query(q,values);
      },
    }));
  } else t.mock.method(db, 'transaction', async (fn: (tx: typeof db) => Promise<unknown>) => {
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
      state.boundary.push('witness');
      const failure = witness === 'shape' ? new Error('private witness') : new pg.DatabaseError('private witness',0,'error');
      throw Object.assign(failure, {code:'55P03'});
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

function assertBulkError(result:ToolResult, reason:'IDEMPOTENCY_CONFLICT'|'UNKNOWN_COMPLETION'|'NOT_FOUND'|'INACTIVE') {
  const text = {
    IDEMPOTENCY_CONFLICT:'This key belongs to different input. Use a new key for a new request.',
    UNKNOWN_COMPLETION:'Check the original receipt before trying again.',
    NOT_FOUND:'Tasks not found',
    INACTIVE:'Workspace membership required',
  }[reason];
  if (reason === 'IDEMPOTENCY_CONFLICT' || reason === 'UNKNOWN_COMPLETION') {
    assert.equal(text,new McpWriteError(reason).message);
  }
  assert.deepEqual(result,{content:[{type:'text',text}],isError:true});
  for (const key of ['structuredContent','_meta']) {
    assert.equal(Object.hasOwn(result,key),false);
    assert.equal(Object.hasOwn(result.content[0]!,key),false);
  }
}

// Bulk owns a timed checkout and a signed Settings receipt. Never use the
// isolated task_create history adapter to authorize a first bulk call.
function bulkFixture(t: TestContext) {
  const state = {
    visible:['a','b'], unchanged:false, role:'member', scopes:[...ctx.scopes], active:true, memberActive:true,
    priorities:new Map([['a','p1'],['b','p3']]), changes:[] as unknown[][],
    writes:0, activities:0, fields:0, statements:0, deliveries:0, releases:0,
    records:new Map<string, {result:{content:[{text:string; _meta:{receiptMac:string; bulkRequest:string; writeOnly:boolean}}]}}>(),
    checks:[] as string[][], traces:[] as string[][],
  };
  let actor: HumanToolContext;
  const failures: unknown[] = [];
  t.after(() => {
    assert.deepEqual(failures,[]);
    assert.equal(state.releases,state.traces.length);
  });
  const connect = async () => {
    const trace: string[] = [];
    state.traces.push(trace);
    const client = actor.client_id ?? 'personal-token:' + actor.token_id;
    const scope = bulkScope(actor);
    return {
      release() { state.releases++; trace.push('release'); },
      async query(q:string | {text:string}, values:unknown[] = []) {
        const sql = typeof q === 'string' ? q : q.text;
        trace.push(sql);
        try {
          if (sql === 'BEGIN ISOLATION LEVEL READ COMMITTED') return {command:'BEGIN',rows:[]};
          if (sql === 'COMMIT' || sql === 'ROLLBACK') return {command:sql,rows:[]};
          if (sql.includes('set_config')) {
            assert.equal(trace.length,2);
            assert.match(sql,/set_config\('lock_timeout', least\(\$1::int, nullif\(l.setting::int, 0\)\)::text, true\)/);
            assert.match(sql,/set_config\('statement_timeout', least\(\$2::int, nullif\(s.setting::int, 0\)\)::text, true\)/);
            const lock = Number(values[0]), limit = Number(values[1]);
            assert.ok(lock > 0 && lock <= Math.min(limit,3000) && limit <= 3500);
            return {rows:[{lock_limit:String(lock),statement_limit:String(limit)}]};
          }
          assert.equal(trace[0],'BEGIN ISOLATION LEVEL READ COMMITTED');
          assert.match(trace[1]!,/set_config/);
          state.statements++;
          if (sql.includes('pg_advisory_xact_lock')) {
            assert.deepEqual(values,[JSON.stringify(['task_bulk_update',actor.org_id,actor.user_id,client,'batch',null])]);
            return {rows:[{}]};
          }
          if (sql.includes('from "org_members"') && !sql.includes('from "tasks"')) {
            assert.match(sql,/is_active/);
            assert.deepEqual(values.slice(0,2),[actor.org_id,actor.user_id]);
            return {rows:state.memberActive ? [[state.role]] : []};
          }
          if (sql.includes('from "oauth_access_tokens"') || sql.includes('from "mcp_tokens"')) {
            assert.match(sql,/revoked_at" is null/);
            assert.deepEqual(values.slice(0,3),[actor.token_id,actor.org_id,actor.user_id]);
            if (actor.principal_kind === 'oauth') {
              assert.deepEqual(values.slice(3),[client,actor.grant_id,actor.org_id,actor.user_id,client]);
              assert.match(sql,/clock_timestamp/);
            }
            return {rows:state.active ? [[state.scopes,state.scopes]] : []};
          }
          if (sql.includes('"oauth_audit_events"')) {
            if (sql.startsWith('insert')) {
              assert.deepEqual(values.slice(1,5),[actor.org_id,actor.user_id,client,'mcp_idempotency_result']);
              const record = JSON.parse(String(values[5]));
              assert.equal(record.idempotency_key,'batch');
              assert.equal(record.tool_name,'task_bulk_update');
              assert.equal(state.records.has(scope),false);
              state.records.set(scope,record);
              return {rows:[]};
            }
            assert.deepEqual(values.slice(0,5),[actor.org_id,actor.user_id,client,'mcp_idempotency_result','batch']);
            const stored = state.records.get(scope);
            return {rows:stored ? [[stored]] : []};
          }
          if (sql.startsWith('update "tasks"')) {
            state.writes++;
            const priority = values.find(value => value === 'p2' || value === 'p3');
            assert.ok(priority === 'p2' || priority === 'p3');
            for (const id of state.visible) if (values.includes(id)) state.priorities.set(id,priority);
          }
          else if (sql.startsWith('insert into "task_activity"')) {
            state.activities++;
            values.forEach((value,i) => {
              if (value === 'priority_changed') state.changes.push(values.slice(i-3,i+4));
            });
            state.fields += values.filter(value => value === 'priority_changed').length;
          } else if (sql.includes('from "tasks"')) {
            const ids = state.visible.filter(id => values.includes(id));
            if (sql.includes('"estimation"')) return {rows:ids.map(id =>
              [id,'garden','todo',state.unchanged ? 'p3' : state.priorities.get(id) ?? 'p1',null,null,null,null])};
            assert.match(sql,/is_deleted/);
            state.checks.push(batch.task_ids.filter(id => values.includes(id)));
            return {rows:ids.map(id => [id])};
          } else assert.fail('Unexpected bulk statement: ' + sql);
          return {rows:[]};
        } catch (error) { failures.push(error); throw error; }
      },
    };
  };
  t.mock.method(db.$client,'connect',connect);
  t.mock.method(db,'transaction',() => assert.fail('bulk must check out its own client'));
  async function call(input:typeof batch, caller:HumanToolContext) {
    actor = caller;
    let finish: (() => Promise<void>) | undefined;
    const answer = await domain.humanTaskBulkUpdate(input,{...caller,requestStartedAtMs:performance.now(),
      afterResponse(callback) { assert.equal(finish,undefined); finish = callback; }});
    assert.equal(state.traces.at(-1)?.at(-1),'release');
    if (finish) { await finish(); state.deliveries++; }
    return answer;
  }
  return Object.assign(state,{call});
}

test('bulk binds the stored summary to its proof and checks both original targets before guest redaction',async t => {
  const state = bulkFixture(t);
  const first = await state.call(batch,ctx);
  assert.deepEqual(first,textResult({success:true,requested:2,updated:1,updated_ids:['a'],fields:['priority']}));
  const block = [...state.records.values()][0]!.result.content[0];
  assert.match(block._meta.receiptMac,/^[a-f0-9]{64}$/);
  assert.match(block._meta.bulkRequest,/^v3:[a-f0-9]{64}$/);
  assert.equal(block._meta.writeOnly,true);
  state.role = 'guest';
  state.visible = ['a'];
  assert.deepEqual(await state.call(batch,{...ctx,role:'guest'}),errorResult('Tasks not found'));
  assert.deepEqual(state.checks.at(-1),['a','b']);
  state.visible = ['a','b'];
  block.text = block.text.replace('priority','estimation');
  assert.deepEqual(await state.call(batch,{...ctx,role:'guest'}),errorResult('Check the original receipt before trying again.'));
  assert.deepEqual([state.writes,state.activities,state.records.size,state.deliveries],[1,1,1,1]);
});

test('no-op conflict precedes guest visibility and the unchanged target remains required',async t => {
  const state = bulkFixture(t);
  state.unchanged = true;
  const empty = textResult({success:true,requested:2,updated:0,updated_ids:[],fields:[]});
  assert.deepEqual(await state.call(batch,ctx),empty);
  const guest = {...ctx,role:'guest' as const};
  state.role = 'guest';
  state.visible = ['a'];
  const checks = state.checks.length;
  assert.deepEqual(await state.call({...batch,task_ids:['b','a']},guest),
    errorResult('This key belongs to different input. Use a new key for a new request.'));
  assert.equal(state.checks.length,checks);
  assert.deepEqual(await state.call(batch,guest),errorResult('Tasks not found'));
  assert.deepEqual(state.checks.at(-1),['a','b']);
  assert.deepEqual([state.writes,state.activities,state.records.size,state.deliveries],[0,0,1,1]);
});

function bulkScope(actor:HumanToolContext) {
  return JSON.stringify([actor.org_id,actor.user_id,actor.client_id ?? 'personal-token:' + actor.token_id,batch.idempotency_key]);
}

const originalCaller = {...ctx,principal_kind:'oauth' as const,grant_id:'grant',client_id:'client',token_id:'oauth-token'};
const independentCallers = [
  ['personal token',ctx],
  ['other client',{...originalCaller,client_id:'second-client',grant_id:'second-grant',token_id:'second-token'}],
  ['other member',{...originalCaller,user_id:'second-user',grant_id:'member-grant',token_id:'member-token'}],
] as const;

for (const [label,caller] of independentCallers) {
  for (const change of [false,true]) {
    test('independent bulk history for ' + label + (change ? ' changes only b' : ' records a no-op'),async t => {
      // Each case owns one garden project. Both callers are authorized there.
      const state = bulkFixture(t);
      const first = await state.call(batch,originalCaller);
      assert.deepEqual(first,textResult({success:true,requested:2,updated:1,updated_ids:['a'],fields:['priority']}));
      const original = state.records.get(bulkScope(originalCaller))!;
      const bytes = JSON.stringify(original);
      assert.equal(state.records.has(bulkScope(caller)),false);
      const request = change ? {...batch,task_ids:['b'],updates:{priority:'p2'}} : batch;
      const expected = textResult({success:true,requested:change ? 1 : 2,updated:change ? 1 : 0,
        updated_ids:change ? ['b'] : [],fields:change ? ['priority'] : []});
      const second = await state.call(request,caller);
      assert.deepEqual(second,expected);
      assert.deepEqual(await state.call(request,caller),expected);
      const own = state.records.get(bulkScope(caller))!;
      assert.equal(own.result.content[0].text,expected.content[0]!.text);
      assert.notEqual(own.result.content[0]._meta.receiptMac,original.result.content[0]._meta.receiptMac);
      assert.equal(JSON.stringify(state.records.get(bulkScope(originalCaller))),bytes);
      assert.equal(JSON.stringify(second).includes(original.result.content[0]._meta.receiptMac),false);
      assert.doesNotMatch(second.content[0]!.text,/"a"|bulkRequest|receiptMac|_meta|oauth-token/);
      assert.deepEqual(Object.fromEntries(state.priorities),{a:'p3',b:change ? 'p2' : 'p3'});
      assert.deepEqual(state.changes,[
        ['org','a','actor','priority_changed','priority','p1','p3'],
        ...(change ? [['org','b',caller.user_id,'priority_changed','priority','p3','p2']] : []),
      ]);
      const count = change ? 2 : 1;
      assert.deepEqual([state.writes,state.activities,state.fields,state.records.size,state.deliveries],[count,count,count,2,2]);
    });
  }
}

test('current guest must still see every original target and retain active membership',async t => {
  const state = bulkFixture(t);
  assert.deepEqual(await state.call(batch,originalCaller),textResult({success:true,requested:2,updated:1,updated_ids:['a'],fields:['priority']}));
  const before = JSON.stringify([...state.records]);
  state.role = 'guest';
  const guest = {...originalCaller,role:'guest' as const};
  assert.deepEqual(await state.call(batch,guest),textResult({status:'already_completed',replayed:true,
    message:'This request was already completed. Read the current state with the matching read tool.'}));
  state.visible = ['a'];
  assertBulkError(await state.call(batch,guest),'NOT_FOUND');
  state.memberActive = false;
  assertBulkError(await state.call(batch,guest),'INACTIVE');
  assert.equal(JSON.stringify([...state.records]),before);
  assert.deepEqual([state.writes,state.activities,state.fields,state.deliveries],[1,1,1,1]);
});

test('bulk checks live OAuth scopes on rotation and rejects an unverified receipt in each caller namespace', async t => {
  const state = bulkFixture(t);
  const oauth = {...ctx,principal_kind:'oauth' as const,grant_id:'grant',client_id:'client'};
  state.scopes = ['write:tasks','read:tasks'];
  const first = await state.call(batch,{...oauth,scopes:[...state.scopes]});
  assert.equal(first.isError,false,first.content[0]!.text);
  const rotated = {...oauth,token_id:'rotated'};
  state.scopes = ['write:tasks'];
  assert.deepEqual(await state.call(batch,rotated),textResult({success:true,updated_ids:['a']}));
  assert.deepEqual(await state.call(batch,{...rotated,scopes:['write:tasks','read:tasks']}),
    errorResult('This connection cannot perform the requested action.'));
  const original = [...state.records.values()][0]!;
  // A valid proof bound to the original grant cannot be used on another grant.
  const otherGrant = {...rotated,grant_id:'other',token_id:'other-token'};
  assertBulkError(await state.call(batch,otherGrant),'IDEMPOTENCY_CONFLICT');
  assert.deepEqual([state.writes,state.activities,state.records.size],[1,1,1]);
  for (const caller of [otherGrant,...independentCallers.map(([,principal]) => principal)]) {
    const scope = bulkScope(caller);
    const previous = state.records.get(scope);
    // This caller has ambiguous history, not evidence of first use.
    const invalid = structuredClone(original);
    invalid.result.content[0]._meta.receiptMac = '0'.repeat(64);
    state.records.set(scope,invalid);
    const result = await state.call(batch,caller);
    assertBulkError(result,'UNKNOWN_COMPLETION');
    assert.doesNotMatch(JSON.stringify(result),/updated_ids|priority/);
    assert.equal(state.records.get(scope),invalid);
    if (previous) state.records.set(scope,previous);
    else state.records.delete(scope);
  }
  state.active = false;
  assert.deepEqual(await state.call(batch,rotated),errorResult('This connection cannot perform the requested action.'));
  assert.deepEqual([state.activities,state.writes,state.deliveries],[1,1,1]);
});

for (const size of [1,20,50]) {
  test('bulk proof and response costs at ' + size + ' targets', async t => {
    const state = bulkFixture(t);
    state.visible = Array.from({length:size}, (_,i) => 'row-' + i);
    const request = {...batch,task_ids:state.visible};
    const first = await state.call(request,ctx);
    const initial = state.statements;
    assert.deepEqual(first,textResult({success:true,requested:size,updated:size,updated_ids:state.visible,fields:['priority']}));
    assert.deepEqual(await state.call(request,ctx),first);
    assert.equal(state.records.size,1);
    const record = [...state.records.values()][0]!;
    assert.equal(record.result.content[0].text,first.content[0]!.text);
    assert.doesNotMatch(JSON.stringify(record),/p3/);
    assert.doesNotMatch(JSON.stringify(record.result.content[0]._meta),/priority|row-|p3/);
    assert.deepEqual([state.fields,state.activities,state.writes,state.deliveries],[size,1,1,1]);
    assert.deepEqual([initial,state.statements-initial],[11,7]);
    assert.deepEqual(state.traces.map(trace => trace.length-1),[14,10]);
    t.diagnostic(JSON.stringify({size,initial,replay:state.statements-initial,includingControls:state.traces.map(trace => trace.length-1)}));
  });
}

test('complete bulk no-op still checks unchanged targets, scopes and conflict before guest redaction', async t => {
  const state = bulkFixture(t);
  state.unchanged = true;
  const expected = textResult({success:true,requested:2,updated:0,updated_ids:[],fields:[]});
  assert.deepEqual(await state.call(batch,ctx), expected);
  assert.deepEqual(await state.call(batch,ctx), expected);
  state.role = 'guest';
  const guest = {...ctx, role:'guest' as const};
  const minimal = await state.call(batch,guest);
  assert.deepEqual(JSON.parse(minimal.content[0]!.text), {status:'already_completed',replayed:true,
    message:'This request was already completed. Read the current state with the matching read tool.'});
  assertBulkError(await state.call({...batch,task_ids:['b','a']},guest),'IDEMPOTENCY_CONFLICT');
  state.visible = ['a'];
  assertBulkError(await state.call(batch,guest),'NOT_FOUND');
  assert.deepEqual([state.records.size,state.deliveries],[1,1]);
  assert.equal(state.activities, 0);
  assert.equal(state.writes, 0);
});

test('partial batch replays the original changes and rejects reordered duplicates or lost visibility', async t => {
  const state = bulkFixture(t);
  const first = await state.call(batch, ctx);
  assert.deepEqual(first, textResult({success:true,requested:2,updated:1,updated_ids:['a'],fields:['priority']}));
  state.unchanged = true;
  assert.deepEqual(await state.call(batch, ctx), first);
  const changed = await state.call({...batch,task_ids:['a','b','a']},ctx);
  assertBulkError(changed,'IDEMPOTENCY_CONFLICT');
  state.visible = ['a'];
  assertBulkError(await state.call(batch,ctx),'NOT_FOUND');
  state.visible = ['a','b'];
  const proof = [...state.records.values()][0]!.result.content[0]._meta;
  proof.receiptMac = (proof.receiptMac[0] === 'a' ? 'b' : 'a') + proof.receiptMac.slice(1);
  assertBulkError(await state.call(batch,ctx),'UNKNOWN_COMPLETION');
  assert.deepEqual([state.records.size,state.deliveries],[1,1]);
  assert.equal(state.activities, 1);
  assert.equal(state.writes, 1);
});

test('grant refresh preserves receipts, scope loss narrows them and different principals see no references', async t => {
  const state = bulkFixture(t);
  state.scopes.push('read:tasks');
  const oauth = {...ctx, principal_kind:'oauth' as const, grant_id:'grant', client_id:'client'};
  const first = await state.call(batch, {...oauth,scopes:state.scopes});
  assert.equal(first.isError, false, first.content[0]!.text);
  assert.deepEqual(await state.call(batch, {...oauth, token_id:'rotated'}),
    textResult({success:true,updated_ids:['a']}));
  const before = JSON.stringify([...state.records]);
  assertBulkError(await state.call(batch,{...oauth,grant_id:'other',token_id:'different'}),'IDEMPOTENCY_CONFLICT');
  state.role = 'guest';
  const guest = {...oauth,role:'guest' as const};
  assert.deepEqual(await state.call(batch,guest),textResult({status:'already_completed',replayed:true,
    message:'This request was already completed. Read the current state with the matching read tool.'}));
  state.visible = ['a'];
  assertBulkError(await state.call(batch,guest),'NOT_FOUND');
  state.memberActive = false;
  assertBulkError(await state.call(batch,guest),'INACTIVE');
  assert.equal(JSON.stringify([...state.records]),before);
  assert.deepEqual([state.writes,state.activities,state.fields,state.deliveries],[1,1,1,1]);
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
    const state = bulkFixture(t);
    state.visible = Array.from({length:size}, (_,i) => 'row-' + i);
    const request = {...batch,task_ids:state.visible};
    const first = await state.call(request,ctx);
    assert.deepEqual(first, textResult({success:true,requested:size,updated:size,updated_ids:state.visible,fields:['priority']}));
    const initial = state.statements;
    assert.deepEqual(await state.call(request,ctx),first);
    assert.equal(state.activities,1);
    assert.equal(state.writes,1);
    assert.equal(state.fields,size);
    assert.equal(state.records.size,1);
    const record = [...state.records.values()][0]!;
    const block = record.result.content[0];
    const summary = JSON.parse(block.text);
    const expectedIds = Array.from({length:size},(_,index) => 'row-' + index);
    assert.deepEqual(Object.keys(summary),['success','requested','updated','updated_ids','fields']);
    assert.deepEqual(summary,{success:true,requested:size,updated:size,updated_ids:expectedIds,fields:['priority']});
    assert.ok(Number.isInteger(summary.requested));
    assert.equal(summary.requested,request.task_ids.length);
    assert.equal(summary.updated,summary.updated_ids.length);
    assert.deepEqual(Object.keys(block._meta).sort(),['bulkRequest','receiptMac','writeOnly']);
    assert.match(block._meta.bulkRequest,/^v3:[a-f0-9]{64}$/);
    assert.match(block._meta.receiptMac,/^[a-f0-9]{64}$/);
    assert.equal(block._meta.writeOnly,true);
    assert.doesNotMatch(JSON.stringify(block._meta),/priority|row-|p3/);
    assert.doesNotMatch(JSON.stringify(record),/p3/);
    const outsideSummary = structuredClone(record);
    outsideSummary.result.content[0].text = '';
    assert.doesNotMatch(JSON.stringify(outsideSummary),/priority|row-|p3/);
    assert.deepEqual([initial,state.statements-initial],[11,7]);
    assert.deepEqual(state.traces.map(trace => trace.length-1),[14,10]);
    t.diagnostic(JSON.stringify({size,initial,replay:state.statements-initial}));
  });
}

for (const mode of ['shape','lost rollback','lost commit'] as const) {
  test('guest task_create preserves uncertainty after ' + mode, async t => {
    const state = fixture(t,mode);
    state.role = 'guest';
    state.busyWitness = mode !== 'lost commit';
    const result = await isolated().humanTaskCreate(create,{...ctx,role:'guest'});
    assert.deepEqual(result,textResult('UNKNOWN_COMPLETION: Check the original receipt before trying again.',true));
    assert.deepEqual(state.boundary,['begin',state.busyWitness ? 'witness' : 'commit','rollback','release']);
    const count = state.busyWitness ? 0 : 1;
    assert.deepEqual([state.receipts.size,state.writes,state.activities],[count,count,count]);
  });
}

test('guest witness contention leaves the key available for one successful retry', async t => {
  const state = fixture(t,'driver');
  state.role = 'guest';
  state.busyWitness = true;
  const guest = {...ctx, role:'guest' as const};
  const writer = isolated();
  const busy = await writer.humanTaskCreate(create, guest);
  assert.equal(busy.isError, true);
  assert.deepEqual(state.boundary,['begin','witness','rollback','release']);
  assert.deepEqual(busy,{
    ...textResult('ATTEMPT_NOT_APPLIED: This attempt made no change. Retry with the same input and reuse the key if supplied.',true),
    structuredContent:{code:'ATTEMPT_NOT_APPLIED',retryable:true},
  });
  assert.doesNotMatch(JSON.stringify(busy), /private witness|garden|named_task|55P03/);
  assert.deepEqual([state.receipts.size, state.writes, state.activities], [0,0,0]);
  state.busyWitness = false;
  const prior = state.statements;
  const fresh = await writer.humanTaskCreate(create, guest);
  assert.equal(fresh.isError, false);
  assert.equal(state.statements - prior, 12);
  const replayStart = state.statements;
  const replay = await writer.humanTaskCreate(create, guest);
  assert.equal(state.statements - replayStart, 5);
  assert.deepEqual(state.boundary.slice(4),['begin','commit','release','begin','commit','release']);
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

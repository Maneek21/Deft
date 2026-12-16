import {lockHumanBulkActor} from '../src/lib/task-bulk-update.js';
import {createHash, createHmac, randomBytes} from 'node:crypto';
import {env} from '../src/lib/env.js';
import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import pg from 'pg';
import {EventEmitter} from 'node:events';
import {createServer} from 'node:http';
import {setupSocket,captureRealtimeAccessGeneration} from '../src/socket.js';
import {tasks} from '@deft/db/schema';
import {db} from '../src/lib/db.js';
import {enrichOAuthAuditActions,type AuditActionRow} from '../src/lib/oauth-audit-receipts.js';
import {humanActivityQuery} from '../src/lib/mcp-tools/human/domains/triage.js';
import {humanTaskBulkUpdate as invokeBulk,timedBulkTransaction} from '../src/lib/mcp-tools/human/domains/tasks.js';
import {errorResult, textResult, type ToolResult} from '../src/lib/mcp-tools/types.js';

async function humanTaskBulkUpdate(...[args,ctx]: Parameters<typeof invokeBulk>) {
  let finish: (() => Promise<void>) | undefined;
  const answer = await invokeBulk(args,{requestStartedAtMs:performance.now(),
    ...(ctx.principal_kind ? {afterResponse:(callback:()=>Promise<void>)=>{finish=callback;}} : {}),...ctx});
  await finish?.();
  return answer;
}

const timeoutSql = `SELECT set_config('lock_timeout', least($1::int, nullif(l.setting::int, 0))::text, true) AS lock_limit,
    set_config('statement_timeout', least($2::int, nullif(s.setting::int, 0))::text, true) AS statement_limit
    FROM pg_settings l CROSS JOIN pg_settings s WHERE l.name = 'lock_timeout' AND s.name = 'statement_timeout'`;
const writer = {org_id: 'org', user_id: 'actor', client_id: 'client', token_id: 'token',
  role: 'member' as const, scopes: ['write:tasks']};
const reader = {...writer, scopes: ['write:tasks', 'read:tasks']};
const args = {task_ids: ['one', 'two'], updates: {priority: 'p3'}, idempotency_key: 'bulk'};
const full = {success: true, requested: 2, updated: 2, updated_ids: args.task_ids, fields: ['priority']};
type History = AuditActionRow & {org_id:string;user_id:string;client_id:string};
const manualCheck={
  content:[{type:'text',text:'Verify the current state manually. Do not retry automatically.'}],
  isError:true,
  structuredContent:{code:'UNKEYED_COMPLETION_UNKNOWN'},
};

function fixture(t: TestContext) {
  const state = {receipt: null as ToolResult | null, visible: [...args.task_ids], active: true, guest: false,
    history:[] as History[], historyAttempts:0,
    offsetMinutes:0, priority:undefined as string|undefined,
    releases:[] as boolean[], ends:0, failRelease:false, trace:[] as string[],
    onRollback:()=>{},onRelease:()=>{},onCheckout:()=>{}, failAt:(_n:number,_sql:string)=>false,onSetting:(_sql:string)=>{},eligible:true, limits:[] as number[], advance:()=>{}, onTimeout:()=>{}, onCommit:()=>{}, rowTimeout:false, accessFault:false, beforeCallback:'', rollbackLost:false, targetSql:'',
    controls:0, timeout:false, failReceipt:false, gate:undefined as Promise<void> | undefined, insertSql:'', assigneeSql:'',
    transactions:0, statements:0, locks:[] as string[], revoke:false, lostCommit:false, revokeToken:false, tokenActive:true,expiresAt:Infinity,databaseNow:0,
    lookups: 0, writes: 0, activities: 0, receipts: 0, unchanged: new Set<string>(), checks: 0, memberships: 0};
  const queue = new Map<string, Promise<void>>();
  const legacy = new Map<string,{minute:number,result:ToolResult}>();
  const oauthChecks = new Set<string>();
  // Assert outside the handler so a caught driver error cannot hide bad SQL.
  t.after(()=>{
    for (const sql of oauthChecks) assert.match(sql,/expires_at" > \(clock_timestamp\(\) AT TIME ZONE 'UTC'\)/);
  });
  let invalid=false;
  function verify(ok:boolean) {
    if(!ok) invalid=true;
    assert.ok(ok,'Unexpected checkout or control SQL');
  }
  t.after(()=>assert.equal(invalid,false));
  const checkout = async () => {
    const pending:History[]=[];
    let begun=false,configured=false;
    const number=++state.transactions;
    state.onCheckout();
    if (state.beforeCallback==='acquire') throw new Error('acquire');
    const prior=state.receipt;
    let unlock:(()=>void)|undefined;
    return {
      release(destroy=false) {
        state.releases.push(destroy);
        state.onRelease();
        unlock?.();
        if (state.failRelease) throw new Error('release');
      },
      async end(){ state.ends++; },
      async query(q:string|{text:string},params:unknown[]=[]){
        const sql=typeof q==='string'?q:q.text;
        state.trace.push(sql);
        if(state.failAt(number,sql)) throw new Error('injected');
        if(sql==='BEGIN ISOLATION LEVEL READ COMMITTED') {
          verify(!begun);
          begun=true;
          if(state.beforeCallback==='begin') throw new Error('begin');
          return {command:'BEGIN',rows:[]};
        }
        if(sql==='COMMIT'){
          verify(begun && configured);
          state.history.push(...pending);
          state.onCommit();
          if(state.lostCommit) throw new Error('lost commit');
          return {command:'COMMIT',rows:[]};
        }
        if(sql==='ROLLBACK'){
          verify(begun);
          state.onRollback();
          state.receipt=prior;
          if(state.rollbackLost) throw new Error('lost rollback');
          return {command:'ROLLBACK',rows:[]};
        }
        if(sql===timeoutSql){
          verify(begun && !configured && params.length===2);
          const [lock,limit]=params.map(Number);
          verify(Number.isInteger(limit) && limit!>0 && limit!<=3500);
          verify(Number.isInteger(lock) && lock!>0 && lock!<=Math.min(limit!,3000));
          configured=true;
          state.controls++;
          state.limits.push(limit!);
          state.onSetting(sql);
          return {rows:[{lock_limit:String(lock),statement_limit:String(limit)}]};
        }
        verify(begun && configured && typeof q!=='string' && !/set_config|^\s*(?:set|reset)\b/i.test(sql));
        if(!sql.includes('pg_advisory_xact_lock')) return query({text:sql},params,pending);
        verify(sql==='SELECT pg_advisory_xact_lock(hashtextextended($1, 0))' &&
          params.length===1 && typeof params[0]==='string' && params[0].length>0);
        const key=String(params[0]);
        state.locks.push(key);
        if(state.timeout) {
          state.onTimeout();
          throw Object.assign(new Error('lock timeout'),{code:'55P03'});
        }
        const previous=queue.get(key);
        queue.set(key,new Promise<void>(resolve=>{unlock=resolve;}));
        await previous;
        await state.gate;
        if(state.revoke) state.active=false;
        if(state.revokeToken) state.tokenActive=false;
        return {rows:[{}]};
      },
    };
  };
  Object.defineProperty(db.$client,'connect',{configurable:true,value:checkout});
  t.after(()=>{ Reflect.deleteProperty(db.$client,'connect'); });
  t.mock.method(db,'transaction',()=>verify(false));
  const query = async (q:{text:string}, values:unknown[],pending:History[]) => {
    const sql = q.text;
    try {
    state.statements++;
    if (sql.includes('from "oauth_access_tokens"') || sql.includes('from "mcp_tokens"')) {
      assert.match(sql,/revoked_at" is null/);
      if (sql.includes('oauth_access_tokens')) oauthChecks.add(sql);
      return {rows:state.tokenActive && state.expiresAt>state.databaseNow ? [[['write:tasks'],['write:tasks']]] : []};
    }
    if (sql.includes('from "users"') && sql.includes('agent_employees')) {
      state.assigneeSql = sql;
      return {rows:state.eligible ? [['recipient']] : []};
    }
    if(sql.includes('notification_preferences'))return {rows:[[{},null,null]]};
    if(sql.startsWith('insert into "notifications"')) return {rows:[['note','org','recipient','task_assigned','Assigned',null,'/tasks?mine=1',false,{},new Date(),new Date()]]};
    if (sql.includes('from "org_members"') && sql.includes('"role"')) {
      if (state.accessFault) throw new Error('private authorization detail');
      assert.match(sql, /is_active/);
      return {rows:state.active ? [[state.guest ? 'guest' : 'member']] : []};
    }
    if (sql.startsWith('insert') && sql.includes('client_id')) {
      state.insertSql = sql;
      if (state.failReceipt) throw new Error('Receipt fault');
      const metadata = values.find(value => typeof value === 'string' && value.includes('"tool_name"'));
      const stored=JSON.parse(String(metadata));
      if(stored.idempotency_key===null && !stored.fallback_signature){
        verify(/statement_timestamp\(\) AT TIME ZONE 'UTC'/.test(sql));
        verify(sql.includes('("id", "org_id", "user_id", "client_id", "event", "metadata", "created_at")'));
        const [id,org_id,user_id,client_id,event]=values.map(String);
        state.historyAttempts++;
        pending.push({id:id!,created_at:new Date(),org_id:org_id!,user_id:user_id!,
          client_id:client_id!,event:event!,metadata:stored});
        return {rows:[]};
      }
      if(stored.fallback_signature)legacy.set(stored.fallback_signature,{minute:state.offsetMinutes,result:stored.result});
      else state.receipt = stored.result;
      state.receipts++;
    } else if (sql.includes('client_id')) {
      state.lookups++;
      if(sql.includes('fallback_signature')){
        // At a fixed instant, a naive insertion stamp records the writer's
        // wall time. The old cutoff interprets it in the reader's zone.
        const key=values.find(v=>typeof v==='string' && legacy.has(v));
        const row=legacy.get(String(key));
        return {rows:row && row.minute>=state.offsetMinutes-2 ? [[{result:row.result}]] : []};
      }
      return {rows: state.receipt ? [[{result: state.receipt}]] : []};
    } else if (sql.includes('from "users" left join "org_members"')) {
      return {rows: [[!state.active ? null : state.guest ? 'guest' : 'member', 'human', false]]};
    } else if (sql.includes('from "org_members"')) {
      state.memberships++;
      return {rows: state.active ? [['member']] : []};
    } else if (sql.startsWith('update "tasks"')) {
      state.writes++;
      if(state.priority!==undefined)state.priority=String(values.find(v=>v==='p2'||v==='p3'));
    }
    else if (sql.startsWith('delete from "task_assignees"')) return {rows:[]};
    else if (sql.startsWith('insert into "task_activity"')) state.activities++;
    else if (sql.includes('from "tasks"')) {
      const ids = state.visible.filter(id => values.includes(id));
      if (state.rowTimeout) throw Object.assign(new Error('task wait'),{code:'55P03'});
      if (sql.includes('"estimation"')) {
        return {rows: ids.map(id => [id, 'project', 'todo', state.priority ?? (state.unchanged.has(id) ? 'p3' : 'p1'), null,null,null,null])};
      }
      state.targetSql = sql;
      assert.match(sql, /is_deleted/);
      if (sql.includes('for share')) assert.match(sql, /inner join "projects"/);
      else assert.match(sql, /live_reader\.is_active/);
      state.checks++;
      if (!state.active) return {rows: []};
      return {rows: ids.map(id => [id])};
    } else assert.fail('Unexpected query');
    return {rows: []};
    } finally {state.advance();}
  };
  t.mock.method(pg.Pool.prototype,'query',()=>verify(false));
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

test('guest replay requires every original target even when the lost task was unchanged', async t => {
  const state = fixture(t);
  const actor = {...writer, principal_kind:'human' as const};
  state.unchanged.add('two');
  assert.deepEqual(await humanTaskBulkUpdate(args, actor), textResult({...full, updated:1, updated_ids:['one']}));
  state.guest = true;
  const before = state.trace.length;
  state.visible = ['one'];
  assert.deepEqual(await humanTaskBulkUpdate(args, actor), errorResult('Tasks not found'));
  assert.equal(state.trace.length - before, 10);
  assert.match(state.targetSql, /project_spaces[\s\S]*for share of link, membership, room/i);
  state.visible = [...args.task_ids];
  assert.deepEqual(await humanTaskBulkUpdate(args, actor), textResult({
    status:'already_completed', replayed:true,
    message:'This request was already completed. Read the current state with the matching read tool.',
  }));
  const replays = state.trace.slice(before);
  assert.equal(replays.length, 20);
  assert.equal(replays.filter(sql => sql === state.targetSql).length, 2);
  assert.ok(!replays.some(sql => /^\s*(insert|update|delete)\b/i.test(sql)));
  assert.deepEqual([state.writes, state.activities, state.receipts], [1,1,1]);
});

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
  assert.deepEqual(await call(key + 'tail'), first);
  assert.deepEqual(await call(key), uncertain);
  assert.deepEqual(await call(key + 'different'), uncertain);
  assert.equal(new Set(state.locks).size, 1);
  assert.deepEqual([state.writes,state.activities,state.receipts], [1,1,1]);
  for (const other of [key.slice(1), 'other']) assert.deepEqual(await call(other), uncertain);
  assert.deepEqual([state.lookups,state.writes,state.activities,state.receipts], [6,1,1,1]);
  const saved=state.receipt;
  for(const other of [undefined,' '])assert.deepEqual(await call(other),first);
  assert.equal(state.receipt,saved);
  assert.deepEqual([state.lookups,state.writes,state.activities,state.receipts],[6,3,3,1]);
});

for(const [from,to] of [[330,-420],[-420,330]] as const){
  test('unkeyed offset '+from+' to '+to+' executes intentional repeats and A to B to A', async t=>{
    const state=fixture(t);
    state.offsetMinutes=from;
    state.priority='p1';
    const costs:number[]=[];
    const run=async(priority:string,key?:string)=>{
      const start=state.trace.length;
      const answer=await humanTaskBulkUpdate({...input,updates:{priority},idempotency_key:key},writer);
      costs.push(state.trace.length-start);
      return answer;
    };
    const first=await run('p3');
    assert.deepEqual(first,textResult(full));
    assert.equal(state.priority,'p3');
    state.priority='p1'; // independent edit between identical requests
    state.offsetMinutes=to;
    assert.deepEqual(await run('p3','  '),first);
    assert.equal(state.priority,'p3');
    assert.deepEqual([state.writes,state.activities],[2,2]);
    assert.deepEqual(await run('p3'),textResult({...full,updated:0,updated_ids:[],fields:[]}));
    assert.deepEqual([state.writes,state.activities],[2,2]);
    assert.deepEqual(await run('p2'),first);
    assert.equal(state.priority,'p2');
    state.offsetMinutes=from;
    assert.deepEqual(await run('p3'),first);
    assert.equal(state.priority,'p3');
    assert.deepEqual([state.transactions,state.controls,state.writes,state.activities],[5,5,4,4]);
    assert.deepEqual([state.locks.length,state.lookups,state.receipts],[0,0,0]);
    assert.equal(state.trace.filter(q=>q==='COMMIT').length,5);
    assert.equal(state.history.length,5);
    assert.deepEqual(costs,[9,9,7,9,9]);
    assert.equal(state.trace.length,43);
    t.diagnostic('unkeyed direct four changes and one unchanged: '+state.trace.length);
  });
}

test('unkeyed attempts preserve keyed history, permission checks and unknown commit without resending',async t=>{
  const state=fixture(t);
  const actor={...writer,principal_kind:'human' as const};
  const first=await humanTaskBulkUpdate(args,actor);
  assert.deepEqual(first,textResult(full));
  const saved=state.receipt;
  state.tokenActive=false;
  assert.deepEqual(await humanTaskBulkUpdate(input,actor),errorResult('This connection cannot perform the requested action.'));
  state.tokenActive=true;
  state.active=false;
  assert.deepEqual(await humanTaskBulkUpdate(input,actor),errorResult('Workspace membership required'));
  state.active=true;
  state.visible=[];
  assert.equal((await humanTaskBulkUpdate(input,actor)).isError,true);
  state.visible=[...input.task_ids];
  assert.deepEqual(await invokeBulk(input,{...actor,requestStartedAtMs:performance.now()}),noChange);
  assert.equal(state.writes,1);
  state.lostCommit=true;
  const before=state.transactions;
  assert.deepEqual(await humanTaskBulkUpdate(input,actor),manualCheck);
  assert.equal(state.transactions,before+1);
  assert.equal(state.releases.at(-1),true);
  state.lostCommit=false;
  assert.equal(state.receipt,saved);
  assert.deepEqual(await humanTaskBulkUpdate(args,actor),first);
  state.receipt=uncertain;
  assert.deepEqual(await humanTaskBulkUpdate(args,actor),uncertain);
  assert.deepEqual([state.writes,state.activities,state.lookups,state.receipts],[2,2,3,1]);
});

test('unkeyed input ignores raw field order and never supplies an explicit receipt', async t => {
  const state = fixture(t);
  const implicit = {task_ids:args.task_ids,updates:{priority:'p3',extra:'a'}};
  const first = await humanTaskBulkUpdate(implicit, writer);
  assert.deepEqual(first, textResult(full));
  assert.deepEqual(await humanTaskBulkUpdate({...implicit,updates:{extra:'a',priority:'p3'},idempotency_key:'  '}, writer), first);
  assert.deepEqual(await humanTaskBulkUpdate({...implicit,updates:{priority:'p3',extra:'b'}}, writer), first);
  assert.deepEqual([state.lookups,state.writes,state.activities,state.receipts], [0,3,3,0]);
  assert.deepEqual(await humanTaskBulkUpdate({...implicit,idempotency_key:'fallback'}, writer), first);
  assert.deepEqual([state.lookups,state.writes,state.activities,state.receipts], [1,4,4,1]);
});

test('an old fallback proof cannot authenticate an explicit key or suppress a fresh attempt',async t=>{
  const state=fixture(t);
  const block=textResult(full).content[0]!;
  const bulkRequest='v3:'+createHmac('sha256',env.ENCRYPTION_KEY).update('deft.task_bulk_update.request.v3\0')
    .update(JSON.stringify([writer.org_id,writer.user_id,connection,input])).digest('hex');
  const receiptMac=createHmac('sha256',env.ENCRYPTION_KEY).update('deft.task_bulk_update.receipt.v5\0')
    .update(JSON.stringify([['fallback',JSON.stringify(input)],bulkRequest,true,block.text])).digest('hex');
  const historical={...block,_meta:{bulkRequest,writeOnly:true,receiptMac}};
  state.receipt={content:[historical],isError:false};
  assert.deepEqual(await humanTaskBulkUpdate(args,writer),uncertain);
  assert.deepEqual(await humanTaskBulkUpdate(input,writer),textResult(full));
  assert.deepEqual([state.lookups,state.writes,state.activities,state.receipts],[1,1,1,0]);
});

for(const principal_kind of ['human','oauth'] as const){
  test('unkeyed '+principal_kind+' reauthorizes each attempt and delivers only changed targets',async t=>{
    const state=fixture(t);
    const server=setupSocket(createServer());
    const events=t.mock.method(server.of('/').adapter,'broadcast');
    const actor={...writer,principal_kind,grant_id:principal_kind==='oauth'?'grant':undefined};
    const costs:number[]=[];
    state.priority='p1';
    try {
      for(const changed of [true,false,true]){
        if(changed)state.priority='p1';
        const start=state.trace.length;
        const answer=await humanTaskBulkUpdate(input,actor);
        assert.equal(JSON.parse(answer.content[0]!.text).updated,changed?2:0);
        const trace=state.trace.slice(start);
        costs.push(trace.length);
        assert.match(trace[2]!,/org_members.*for share/);
        assert.match(trace[3]!,/(oauth_access_tokens|mcp_tokens).*for share/);
        if(principal_kind==='oauth')assert.match(trace.at(-2)!,/clock_timestamp/);
        assert.equal(trace.at(-1),'COMMIT');
      }
      assert.deepEqual(costs,principal_kind==='oauth'?[12,9,12]:[10,8,10]);
      assert.equal(state.history.length,3);
      t.diagnostic('unkeyed '+principal_kind+' changed, unchanged, changed: '+costs.join(', '));
      assert.deepEqual([state.controls,state.locks.length,state.lookups,state.receipts],[3,0,0,0]);
      assert.deepEqual([state.writes,state.activities],[2,2]);
      assert.equal(events.mock.calls.filter(c=>c.arguments[0]?.data?.[0]==='task:bulk_updated').length,2);
    } finally {await server.close();}
  });
}

for(const principal_kind of ['human','oauth'] as const){
  test('Settings and activity history for unkeyed '+principal_kind+' writes uses live task visibility',async t=>{
    const state=fixture(t);
    const oauth=principal_kind==='oauth';
    const actor={...writer,principal_kind,client_id:oauth?'client':undefined,grant_id:oauth?'grant':undefined};
    const client=oauth?'client':'personal-token:token';
    state.priority='p1';
    assert.deepEqual(await humanTaskBulkUpdate(input,actor),textResult(full));
    assert.equal(JSON.parse((await humanTaskBulkUpdate({...input,idempotency_key:'  '},actor)).content[0]!.text).updated,0);
    const settings=(org:string,user:string,connection:string,grant:string|null)=>state.history
      .filter(row=>row.org_id===org && row.user_id===user && row.client_id===connection && row.metadata?.grant_id===grant)
      .map(({id,event,metadata,created_at})=>({id,event,metadata,created_at}));
    const grant=actor.grant_id??null;
    const actions=settings('org','actor',client,grant);
    assert.deepEqual(settings('other','actor',client,grant),[]);
    assert.deepEqual(settings('org','other',client,grant),[]);
    assert.deepEqual(settings('org','actor','other',grant),[]);
    assert.deepEqual(settings('org','actor',client,'other'),[]);
    let visible=2;
    t.mock.method(pg.Pool.prototype,'query',async(q:{text:string},values:unknown[])=>{
      if(q.text.includes('FROM oauth_audit_events')){
        assert.match(q.text,/org_id = .*\n.*user_id = .*\n[\s\S]*is_active/);
        assert.ok(values.includes('actor'));
        return {rows:state.active?actions.map(row=>({...row,client_id:client})):[]};
      }
      assert.match(q.text,/from "tasks" inner join "projects"/);
      assert.match(q.text,/visibility/);
      assert.ok(['org','actor','one','two'].every(v=>values.includes(v)));
      return {rows:args.task_ids.map((id,i)=>[id,i+1,'Private task','todo','PRIVATE',i<visible])};
    });
    const activity=async()=>JSON.parse((await humanActivityQuery({tool_name:'task_bulk_update'},
      {...actor,role:state.guest?'guest':'member',scopes:['read:workspace']})).content[0]!.text);
    for(visible of [2,1,0]){
      state.guest=visible<2;
      const rendered=await enrichOAuthAuditActions('org','actor',actions);
      const expected=[visible+' task'+(visible===1?'':'s')+': priority','0 tasks']
        .map(detail=>({title:'Updated tasks',detail,target_kind:'task'}));
      assert.deepEqual(rendered.map(row=>row.receipt),expected);
      const feed=await activity();
      assert.deepEqual(feed,JSON.parse(JSON.stringify(rendered.map(row=>({...row,client_id:client})))));
      assert.doesNotMatch(JSON.stringify([rendered,feed]),/Private task|PRIVATE|updated_ids|"one"|"two"|"result"|_meta|fallback|signature/);
    }
    state.active=false;
    assert.deepEqual(await activity(),[]);
    for(const [i,row] of actions.entries()){
      assert.equal(row.event,'mcp_idempotency_result');
      assert.deepEqual(row.metadata,{tool_name:'task_bulk_update',principal_kind,grant_id:grant,idempotency_key:null,
        result:textResult(i?{updated:0,updated_ids:[],fields:[]}:{updated:2,updated_ids:args.task_ids,fields:['priority']})});
    }
    assert.deepEqual([state.writes,state.activities,state.lookups,state.receipts],[1,1,0,0]);
  });
}

for (const principal_kind of ['human','oauth'] as const) {
  test('Settings counts only currently visible tasks from a keyed ' + principal_kind + ' receipt',async t => {
    const state = fixture(t);
    const oauth = principal_kind === 'oauth';
    const actor = {...writer,principal_kind,client_id:oauth ? 'client' : undefined,grant_id:oauth ? 'grant' : undefined};
    assert.deepEqual(await humanTaskBulkUpdate(args,actor),textResult(full));
    assert.equal(state.receipts,1);
    assert.ok(state.receipt);
    const stored = JSON.stringify(state.receipt);
    assert.match(stored,/"bulkRequest":"v3:[a-f0-9]{64}"/);
    assert.match(stored,/"receiptMac":"[a-f0-9]{64}"/);
    assert.deepEqual(JSON.parse(state.receipt.content[0]!.text),full);
    // The fixture retains the actual keyed insert's result, including its MAC.
    const actions: AuditActionRow[] = [{id:'history',event:'mcp_idempotency_result',created_at:new Date(),
      metadata:{tool_name:'task_bulk_update',principal_kind,grant_id:actor.grant_id ?? null,
        idempotency_key:args.idempotency_key,fallback_signature:null,fallback_window_seconds:null,result:state.receipt}}];
    let visible = 2;
    const reads = t.mock.method(pg.Pool.prototype,'query',async (q:{text:string},values:unknown[]) => {
      assert.match(q.text,/from "tasks" inner join "projects"/);
      assert.match(q.text,/visibility/);
      assert.ok(['org','actor','one','two'].every(value => values.includes(value)));
      return {rows:args.task_ids.map((id,i) => [id,i+1,'Private task','todo','PRIVATE',i<visible])};
    });
    for (visible of [2,1,0]) {
      const rendered = await enrichOAuthAuditActions('org','actor',actions);
      assert.deepEqual(rendered.map(row => row.receipt),[{title:'Updated tasks',target_kind:'task',
        detail:visible + (visible === 1 ? ' task' : ' tasks') + ': priority'}]);
      assert.doesNotMatch(JSON.stringify(rendered),/Private task|PRIVATE|updated_ids|"one"|"two"|"result"|_meta|bulkRequest|receiptMac|writeOnly|p3/);
      assert.equal(JSON.stringify(state.receipt),stored);
    }
    assert.equal(reads.mock.callCount(),3);
    assert.deepEqual([state.writes,state.activities,state.receipts],[1,1,1]);
  });
}

test('unkeyed history requires registration before no-op insert and rolls back on terminal expiry',async t=>{
  const state=fixture(t);
  state.priority='p3';
  const actor={...writer,principal_kind:'oauth' as const,grant_id:'grant',requestStartedAtMs:performance.now()};
  assert.deepEqual(await invokeBulk(input,actor),noChange);
  assert.deepEqual(await invokeBulk(input,{...actor,afterResponse:()=>{throw Error('consumed');}}),noChange);
  assert.equal(state.historyAttempts,0);
  let registeredAt=-1;
  const finishes:Promise<void>[]=[];
  state.advance=()=>{if(state.historyAttempts)state.tokenActive=false;};
  const answer=await invokeBulk(input,{...actor,afterResponse:finish=>{
    registeredAt=state.historyAttempts;
    finishes.push(finish(),finish());
  }});
  await Promise.all(finishes);
  assert.equal(registeredAt,0);
  assert.deepEqual(answer,errorResult('This connection cannot perform the requested action.'));
  assert.equal(state.trace.at(-1),'ROLLBACK');
  assert.deepEqual([state.historyAttempts,state.history.length,state.writes,state.activities],[1,0,0,0]);
});

for(const idempotency_key of [undefined,'  ']){
  test('lost unkeyed commit gives manual guidance once for '+(idempotency_key?'blank':'absent')+' key',async t=>{
    const state=fixture(t);
    state.lostCommit=true;
    const server=setupSocket(createServer());
    const events=t.mock.method(server.of('/').adapter,'broadcast');
    try {
      const request=idempotency_key===undefined?input:{...input,idempotency_key};
      const answer=await humanTaskBulkUpdate(request,{...writer,principal_kind:'human'});
      assert.deepEqual(answer,manualCheck);
      assert.doesNotMatch(JSON.stringify(answer),/receipt|retryable/i);
      assert.deepEqual(state.releases,[true]);
      assert.deepEqual([state.transactions,state.history.length,state.writes,state.activities],[1,1,1,1]);
      assert.equal(events.mock.calls.length,0);
    } finally {await server.close();}
  });
}

test('only unkeyed uncertainty carries the manual verification code',async t=>{
  const state=fixture(t);
  const actor={...writer,principal_kind:'oauth' as const,grant_id:'grant'};
  state.failReceipt=true;
  for(const request of [input,{...input,idempotency_key:''},{...input,idempotency_key:' \t '}]){
    assert.deepEqual(await humanTaskBulkUpdate(request,actor),manualCheck);
  }
  assert.deepEqual(await humanTaskBulkUpdate(args,actor),{
    content:[{type:'text',text:'Check the original receipt before trying again.'}],isError:true,
  });
  assert.deepEqual(state.releases,[true,true,true,true]);
  assert.equal(state.transactions,4);
  state.failReceipt=false;
  state.tokenActive=false;
  assert.deepEqual(await humanTaskBulkUpdate(input,actor),errorResult('This connection cannot perform the requested action.'));
  state.tokenActive=true;
  state.beforeCallback='acquire';
  assert.deepEqual(await humanTaskBulkUpdate(input,actor),noChange);
});

test('twenty first submissions wait before lookup and commit one effect and receipt', async t => {
  const state = fixture(t);
  const results = await Promise.all(Array.from({length:20}, () => humanTaskBulkUpdate(args, writer)));
  assert.deepEqual(results, Array(20).fill(textResult(full)));
  assert.deepEqual([state.lookups,state.writes,state.activities,state.receipts], [20,1,1,1]);
  assert.deepEqual([state.transactions,state.locks.length,new Set(state.locks).size], [20,20,1]);
  assert.equal(state.controls,20);
  assert.equal(state.trace.length,164);
  assert.equal(state.statements,84); // one fewer membership read per transaction
  t.diagnostic('statements for 20 calls including transaction control and locks: ' +
    (state.statements + state.controls + state.locks.length + 2*state.transactions));
});

test('membership is checked before locking and again after waiting, including corrupt matches', async t => {
  const state = fixture(t);
  state.receipt = {content:[{type:'text',text:42}]} as unknown as ToolResult;
  state.active = false;
  assert.deepEqual(await humanTaskBulkUpdate(args, writer), errorResult('Workspace membership required'));
  assert.equal(state.locks.length, 0);
  state.active = true;
  state.revoke = true;
  assert.deepEqual(await humanTaskBulkUpdate(args, writer), errorResult('Workspace membership required'));
  assert.deepEqual([state.locks.length,state.lookups,state.writes,state.receipts], [1,0,0,0]);
});

test('lost commit acknowledgement does not automatically repeat a committed effect', async t => {
  const state = fixture(t);
  state.lostCommit = true;
  assert.deepEqual(await humanTaskBulkUpdate(args, writer), uncertain);
  state.lostCommit = false;
  assert.deepEqual(await humanTaskBulkUpdate(args, writer), textResult(full));
  assert.deepEqual([state.transactions,state.writes,state.activities,state.receipts], [2,1,1,1]);
});

test('previous v4 proofs work only when they establish the complete key', async t => {
  const state = fixture(t);
  const first = await humanTaskBulkUpdate(args, writer);
  const block = JSON.parse(JSON.stringify(state.receipt)).content[0];
  const oldProof = (key:string) => {
    block._meta.receiptMac = createHmac('sha256', env.ENCRYPTION_KEY).update('deft.task_bulk_update.receipt.v4\0')
      .update(JSON.stringify([['explicit',key],block._meta.bulkRequest,true,block.text])).digest('hex');
    state.receipt = {content:[block], isError:false};
  };
  const capped = 'x'.repeat(160);
  oldProof(capped);
  for (const idempotency_key of [capped,capped+'tail']) {
    assert.deepEqual(await humanTaskBulkUpdate({...args,idempotency_key}, writer), uncertain);
  }
  oldProof(args.idempotency_key);
  assert.deepEqual(await humanTaskBulkUpdate(args, writer), first);
  assert.deepEqual([state.writes,state.activities,state.receipts], [1,1,1]);
});

for (const principal_kind of ['human','oauth'] as const) {
  test('current ' + principal_kind + ' credential is required before and after lock acquisition', async t => {
    const state = fixture(t);
    const actor = {...writer,principal_kind,grant_id:principal_kind === 'oauth' ? 'grant' : undefined};
    state.revokeToken = true;
    for (let i=0; i<2; i++) {
      assert.deepEqual(await humanTaskBulkUpdate(args, actor), errorResult('This connection cannot perform the requested action.'));
    }
    assert.deepEqual([state.locks.length,state.lookups,state.writes,state.receipts], [1,0,0,0]);
  });
}

test('one hot identity leaves ordinary connections available and reauthorizes every waiter', async t => {
  const state = fixture(t);
  let resume!: () => void;
  state.gate = new Promise<void>(resolve => { resume = resolve; });
  const calls = Array.from({length:20}, () => humanTaskBulkUpdate(args, writer));
  await new Promise(resolve => setImmediate(resolve));
  const admitted = state.transactions;
  resume();
  const results = await Promise.all(calls);
  assert.equal(admitted,2);
  assert.deepEqual(results,Array(20).fill(textResult(full)));
  assert.deepEqual([state.controls,state.locks.length,state.lookups,state.transactions],[20,20,20,20]);
});

test('explicit receipts use UTC at insertion and unexpected credential kinds fail before locking', async t => {
  const state = fixture(t);
  const bad = {...writer,principal_kind:'invalid'} as unknown as Parameters<typeof humanTaskBulkUpdate>[1];
  assert.deepEqual(await humanTaskBulkUpdate(args,bad),errorResult('This connection cannot perform the requested action.'));
  assert.equal(state.locks.length,0);
  assert.deepEqual(await humanTaskBulkUpdate(args,writer),textResult(full));
  assert.match(state.insertSql,/statement_timestamp\(\) AT TIME ZONE 'UTC'/);
});

test('bounded lock contention rechecks access and receipt driver failure remains uncertain', async t => {
  const state = fixture(t);
  state.timeout = true;
  assert.deepEqual(await humanTaskBulkUpdate(args,writer),errorResult('Another request is in progress. Retry shortly with the same key and input.'));
  assert.deepEqual([state.controls,state.lookups,state.writes],[2,0,0]);
  state.timeout = false;
  state.failReceipt = true;
  assert.deepEqual(await humanTaskBulkUpdate(args,writer),uncertain);
  assert.equal(state.receipts,0);
});

test('guest assignee eligibility locks the space and both membership rows', async t => {
  const state = fixture(t);
  state.guest = true;
  const answer = await humanTaskBulkUpdate({...args,updates:{assignee_id:'recipient'}},writer);
  assert.equal(answer.isError,false);
  assert.match(state.assigneeSql,/for share of [^)]*viewer_membership[^)]*shared_space[^)]*shared_person/i);
});

for (const count of [1,20,50]) {
  test('bulk statement accounting with transaction, timeout and lock at ' + count, async t => {
    const state = fixture(t);
    state.visible = Array.from({length:count},(_,i) => 'task-' + i);
    const request = {...args,task_ids:state.visible};
    const costs: number[] = [];
    const sample = async (call: typeof request) => {
      const before = state.trace.length;
      const answer = await humanTaskBulkUpdate(call,writer);
      costs.push(state.trace.length - before);
      return answer;
    };
    const first = await sample(request);
    assert.equal(first.isError,false);
    assert.deepEqual(await sample(request),first);
    assert.deepEqual(await sample({...request,updates:{priority:'p2'}}),conflict);
    state.receipt = null;
    state.unchanged = new Set(state.visible);
    assert.equal(JSON.parse((await sample({...request,idempotency_key:'noop'})).content[0]!.text).updated,0);
    state.receipt = null;
    state.unchanged.clear();
    state.failReceipt = true;
    assert.deepEqual(await sample({...request,idempotency_key:'rollback'}),uncertain);
    state.timeout = true;
    assert.deepEqual(await sample({...request,idempotency_key:'busy'}),errorResult('Another request is in progress. Retry shortly with the same key and input.'));
    t.diagnostic('statements for ' + count + ' fresh, replay, conflict, no-op, receipt fault, lock timeout: ' + costs.join(', '));
    // One locked actor per transaction. Aborts destroy the checkout without another command.
    assert.deepEqual(costs,[12,8,7,10,11,8]);
  });
}

const noChange = {...errorResult('This attempt made no change. Retry with the same input and reuse the key if supplied.'),
  structuredContent:{code:'ATTEMPT_NOT_APPLIED',retryable:true}};

test('64 parked expiries and overflow disclose nothing and add no reads',async t => {
  const state = fixture(t);
  t.mock.timers.enable({apis:['setTimeout']});
  let release!: () => void;
  state.gate=new Promise(resolve => {release=resolve;});
  const actor={...writer,principal_kind:'human' as const};
  const call=()=>humanTaskBulkUpdate(args,actor);
  const pending=[call(),call()];
  await new Promise(resolve=>setImmediate(resolve));
  const snapshot=()=>[state.transactions,state.statements,state.locks.length,state.controls];
  const prior=snapshot();
  try {
    const queued=Array.from({length:64},call);
    state.accessFault=true;
    assert.deepEqual(await call(),noChange);
    t.mock.timers.tick(10001);
    assert.deepEqual(await Promise.all(queued),Array(64).fill(noChange));
    assert.deepEqual(snapshot(),prior);
  } finally {
    state.accessFault=false;
    release();
    await Promise.all(pending);
  }
});

test('elapsed ingress time limits checkout, setup and every subsequent query',async t=>{
  const state=fixture(t);
  let now=20000;
  t.mock.method(performance,'now',()=>now);
  for(const requestStartedAtMs of [NaN,Infinity,-1,20001,11500,1000]){
    const actor={...writer,requestStartedAtMs};
    assert.deepEqual(await humanTaskBulkUpdate(args,actor),noChange);
  }
  assert.equal(state.transactions,0);
  state.advance=()=>{now+=35;};
  const actor={...writer,requestStartedAtMs:11600};
  assert.deepEqual(await humanTaskBulkUpdate({...args,requestStartedAtMs:0} as typeof args,actor),textResult(full));
  assert.equal(state.limits.length,1);
  assert.ok(state.limits.every((n,i)=>n>0 && n<5100 && (!i || n<=state.limits[i-1]!)));
  assert.equal(state.trace.filter(q=>q===timeoutSql).length,1);
});

test('budget expiration before writes, after mutation and at commit are distinct',async t=>{
  const state=fixture(t);
  let now=20000;
  t.mock.method(performance,'now',()=>now);
  const actor={...writer,requestStartedAtMs:20000};
  const call=()=>humanTaskBulkUpdate(args,actor);
  state.advance=()=>{if(state.checks)now=34000;};
  assert.deepEqual(await call(),noChange);
  assert.equal(state.writes,0);
  now=20000;
  state.advance=()=>{if(state.writes)now=34000;};
  assert.deepEqual(await call(),uncertain);
  assert.equal(state.receipts,0);
  now=20000;
  state.advance=()=>{};
  state.onCommit=()=>{now=35000;};
  assert.deepEqual(await call(),textResult(full));
  assert.equal(state.releases.at(-1),true);
});

test('OAuth expiry after target waits, after effects and on protected replay never discloses success',async t=>{
  const state=fixture(t);
  const actor={...writer,principal_kind:'oauth' as const,grant_id:'grant'};
  const call=()=>humanTaskBulkUpdate(args,actor);
  const denied=errorResult('This connection cannot perform the requested action.');
  state.advance=()=>{if(state.checks)state.tokenActive=false;};
  assert.deepEqual(await call(),denied);
  assert.equal(state.writes,0);
  state.tokenActive=true;
  state.advance=()=>{if(state.receipts)state.tokenActive=false;};
  assert.deepEqual(await call(),denied);
  assert.equal(state.receipt,null);
  state.tokenActive=true;
  state.advance=()=>{};
  assert.deepEqual(await call(),textResult(full));
  const checks=state.checks;
  state.advance=()=>{if(state.checks>checks)state.tokenActive=false;};
  assert.deepEqual(await call(),denied);
});

test('rollback reauthorization has locked membership and credential or a neutral refusal',async t=>{
  const state=fixture(t);
  state.timeout=true;
  for(const loss of ['active','tokenActive','accessFault'] as const){
    state.onTimeout=()=>{state[loss]=!state[loss];};
    assert.deepEqual(await humanTaskBulkUpdate(args,{...writer,principal_kind:'human'}),noChange);
    state[loss]=!state[loss];
  }
  assert.equal(state.writes,0);
});

test('transaction-only guidance for inaccessible task batches and ineligible employees',async t=>{
  const state=fixture(t);
  state.visible=['one'];
  assert.match((await humanTaskBulkUpdate(args,writer)).content[0]!.text,/accessible tasks in a live project/i);
  state.visible=[...args.task_ids];
  state.eligible=false;
  assert.match((await humanTaskBulkUpdate({...args,updates:{assignee_id:'recipient'}},writer)).content[0]!.text,
    /INVALID_ASSIGNEE: Choose an active workspace member or an active, healthy, nondeleted agent/);
  assert.deepEqual([state.writes,state.receipts,state.activities],[0,0,0]);
});

test('64 calls across hot scopes reserve one connection for nonbulk work',async t => {
  const state = fixture(t);
  let release!: () => void;
  state.gate = new Promise(resolve => {release=resolve;});
  const pending = ['a','b','c','d'].flatMap(idempotency_key => Array.from({length:16},
    () => humanTaskBulkUpdate({...args,idempotency_key},writer)));
  await new Promise(resolve => setImmediate(resolve));
  const occupied = state.transactions;
  state.gate = undefined;
  try {
    assert.equal(occupied,3);
    assert.deepEqual(await humanTaskBulkUpdate({...args,idempotency_key:'other'},writer),noChange);
  } finally { release(); await Promise.all(pending); }
});

test('acquire and BEGIN failure precede execution, failed rollback remains uncertain',async t => {
  const state = fixture(t);
  for (const stage of ['acquire','begin']) {
    state.beforeCallback = stage;
    const response = await humanTaskBulkUpdate(args,writer);
    assert.equal(response.isError,true);
    assert.deepEqual(response,noChange);
    assert.doesNotMatch(response.content[0]!.text,/original receipt|in progress|private/);
  }
  assert.equal(state.lookups,0);
  state.beforeCallback='';
  state.failReceipt=state.rollbackLost=true;
  assert.deepEqual(await humanTaskBulkUpdate(args,writer),uncertain);
});

test('only locked access can authorize a bulk target, including watcher, co-assignee and space access',async t => {
  const state = fixture(t);
  for (const guest of [false,true]) {
    state.guest=guest;
    state.receipt=null;
    assert.deepEqual(await humanTaskBulkUpdate(args,writer),textResult(full));
    assert.match(state.targetSql,/task_assignees[^)]*for share/i);
    if (guest) assert.match(state.targetSql,/project_spaces[\s\S]*for share of [^)]*link[^)]*membership[^)]*room/i);
    else assert.match(state.targetSql,/task_watchers[^)]*for share/i);
  }
});

for (const principal_kind of ['human','oauth'] as const) {
  test(principal_kind + ' bulk cost includes current credentials, locks and transaction control', async t => {
    const state = fixture(t);
    const actor = {...writer, principal_kind, grant_id:principal_kind === 'oauth' ? 'grant' : undefined};
    const totals = () => state.statements + state.controls + state.locks.length + 2 * state.transactions;
    for (const size of [1,20,50]) {
      state.receipt=null;
      state.visible = Array.from({length:size},(_,i) => 'target-' + i);
      const request = {...args,idempotency_key:'count-' + size,task_ids:state.visible};
      const start=totals();
      const first=await humanTaskBulkUpdate(request,actor);
      const written=totals();
      assert.equal(first.isError,false);
      assert.deepEqual(await humanTaskBulkUpdate(request,actor),first);
      assert.deepEqual([written-start,totals()-written],principal_kind==='human' ? [14,10] : [16,11]);
      t.diagnostic(principal_kind + ' statements at ' + size + ' fresh, replay: ' + [written-start,totals()-written].join(', '));
      assert.deepEqual(await humanTaskBulkUpdate(request,{...actor,scopes:reader.scopes}),
        errorResult('This connection cannot perform the requested action.'));
    }
  });
}

test('unkeyed and unrelated row timeouts never claim a matching request is running',async t => {
  const state = fixture(t);
  state.rowTimeout=true;
  const unkeyed=await humanTaskBulkUpdate(input,writer);
  assert.equal(unkeyed.isError,true);
  assert.doesNotMatch(unkeyed.content[0]!.text,/another request|same key/i);
  assert.equal(state.locks.length,0);
  assert.deepEqual(await humanTaskBulkUpdate(args,writer),unkeyed);
  assert.equal(state.writes,0);
});

test('missing transport origin refuses before checkout and arguments cannot override it',async t=>{
  const state=fixture(t);
  const response=await invokeBulk({...args,requestStartedAtMs:performance.now()} as typeof args,
    {...writer,principal_kind:'human'});
  assert.deepEqual(response,noChange);
  assert.equal(state.transactions,0);
});

test('a previously admitted waiter must still fit the full checkout cap',async t=>{
  const state=fixture(t);
  let now=1000;
  t.mock.method(performance,'now',()=>now);
  let resume!:()=>void;
  state.gate=new Promise(resolve=>{resume=resolve;});
  const calls=Array.from({length:3},()=>humanTaskBulkUpdate(args,writer));
  await new Promise(resolve=>setImmediate(resolve));
  now+=8500;
  resume();
  const answers=await Promise.all(calls);
  assert.deepEqual(answers[2],noChange);
  assert.equal(state.transactions,2);
});

test('empty, duplicate and oversized visibility requests authorize no targets',async t=>{
  const state=fixture(t);
  const client=await db.$client.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const {tx,setup}=timedBulkTransaction(client,()=>5000);
    await setup();
    const actor=await lockHumanBulkActor(tx,{orgId:'org',userId:'actor'});
    assert.ok(actor);
    for (const ids of [[],['one','one'],Array.from({length:51},(_,i)=>String(i))]) {
      assert.equal(await actor.visible(ids),false);
    }
    assert.equal(state.checks,0);
  } finally { await client.query('ROLLBACK'); client.release(); }
});

test('owned checkout disposes failures on primary and busy transactions',async t=>{
  const state=fixture(t);
  for (const which of [1,2]) {
    state.timeout=which===2;
    for(const phase of ['BEGIN',timeoutSql,'COMMIT']) {
      state.releases=[];
      state.receipt=null;
      state.transactions=0;
      state.failAt=(n,sql)=>n===which && sql.startsWith(phase);
      const answer=await humanTaskBulkUpdate(args,writer);
      assert.equal(state.releases.length,which);
      assert.deepEqual(state.releases,which===1?[true]:[true,true]);
      if(phase==='COMMIT') assert.deepEqual(answer,which===1 ? uncertain:noChange);
      if(phase==='BEGIN' || phase===timeoutSql) assert.deepEqual(answer,noChange);
    }
  }
  state.failAt=()=>false;
  state.timeout=false;
  state.receipt=null;
  state.failRelease=true;
  assert.deepEqual(await humanTaskBulkUpdate(args,writer),textResult(full));
  assert.equal(state.ends,1);
  state.failRelease=false;
  state.receipt=null;
  state.failReceipt=state.rollbackLost=true;
  assert.deepEqual(await humanTaskBulkUpdate(args,writer),uncertain);
  assert.equal(state.releases.at(-1),true);
});

test('exact checkout boundary, delayed setup and exhausted cleanup use positive timeouts',async t=>{
  const state=fixture(t);
  let now=20000;
  t.mock.method(performance,'now',()=>now);
  const actor={...writer,requestStartedAtMs:11501};
  let delayed=false;
  state.onSetting=sql=>{
    if(sql===timeoutSql && !delayed){ delayed=true; now+=2000; }
  };
  state.advance=()=>{assert.ok(state.limits.at(-1)!<=3000);};
  assert.deepEqual(await humanTaskBulkUpdate(args,actor),textResult(full));
  assert.ok(delayed);
  state.receipt=null;
  now=20000;
  state.onSetting=sql=>{if(sql===timeoutSql) now=26000;};
  const start=state.trace.length;
  assert.deepEqual(await humanTaskBulkUpdate(args,actor),noChange);
  const cleanup=state.trace.slice(start);
  assert.ok(!cleanup.includes('ROLLBACK'));
  assert.equal(state.releases.at(-1),true);
  assert.ok(cleanup.every(sql=>!sql.endsWith(' = 0')));
  assert.ok(!cleanup.some(sql=>sql.includes('org_members')));
});

test('terminal database clock follows setup on fresh, replay, refusal and busy paths',async t=>{
  const state=fixture(t);
  const actor={...writer,principal_kind:'oauth' as const,grant_id:'grant'};
  const call=()=>humanTaskBulkUpdate(args,actor);
  const denied=errorResult('This connection cannot perform the requested action.');
  for (const path of ['write','replay','busy','refusal']) {
    state.tokenActive=true;
    state.timeout=path==='busy';
    state.visible=path==='refusal'?[]:[...args.task_ids];
    state.advance=()=>{};
    state.receipt=null;
    if(path==='replay') assert.deepEqual(await call(),textResult(full));
    state.trace=[];
    const baseline=await call();
    const last=state.trace.lastIndexOf('COMMIT');
    if(path!=='refusal') assert.match(state.trace[last-1]!,/expires_at" > \(clock_timestamp\(\) AT TIME ZONE 'UTC'\)/);
    assert.equal(baseline.isError,path==='busy'||path==='refusal');
    const terminal=state.trace.findLastIndex(sql=>sql.includes('clock_timestamp'));
    assert.ok(terminal>0);
    state.trace=[];
    if(path!=='replay')state.receipt=null;
    state.advance=()=>{if(state.trace.length===terminal)state.tokenActive=false;};
    assert.deepEqual(await call(),path==='busy'?noChange:denied);
    if(path==='write')assert.equal(state.receipt,null);
  }
});

test('finish, early disconnect, duplicate callback and registration failure release exactly once',async t=>{
  const state=fixture(t);
  for(const mode of ['finish','closed','throw','both']){
    let complete!:()=>Promise<void>;
    let registrations=0;
    const actor={...writer,afterResponse:(fn:()=>Promise<void>)=>{
      complete=fn;
      registrations++;
      if(mode==='closed'||mode==='both')void fn();
      if(mode==='throw'||mode==='both')throw new Error('private');
    }};
    state.receipt=null;
    const rejected=mode==='throw'||mode==='both';
    assert.deepEqual(await humanTaskBulkUpdate(args,actor),rejected ? noChange : textResult(full));
    assert.equal(registrations,1);
    const first=complete();
    assert.equal(complete(),first);
    await first;
  }
  assert.equal(state.writes,2);
});

test('delayed connected guest routing holds three bulk slots through finish and leaves nonbulk progress',async t=>{
  const state=fixture(t);
  const server=setupSocket(createServer(),{verifyAccess:async()=>({} as any),
    recordLastSeen:()=>{}});
  const socket=Object.assign(new EventEmitter(),{
    id:'guest-device',rooms:new Set<string>(),connected:true,handshake:{auth:{token:'fixture'}},
    realtimeAccessGeneration:captureRealtimeAccessGeneration(),
    user:{org_id:'org',role:'guest',id:'visitor',exp:Math.floor(Date.now()/1000)+60},
    join(rooms:string|string[]){for(const name of [rooms].flat())this.rooms.add(name);},
    use(){},to(){return {emit(){}};},disconnect(){this.emit('disconnect');},
  });
  const adapter=server.of('/').adapter;
  const events:string[][]=[];
  t.mock.method(adapter,'broadcast',(packet:any,opts:any)=>{
    if(opts.rooms.has(socket.id)&&packet.data[0]==='task:bulk_updated')events.push(packet.data[1].task_ids);
  });
  let resume!:()=>void;
  const gate=new Promise<void>(resolve=>{resume=resolve;});
  let pending=0;
  t.mock.method(pg.Pool.prototype,'query',async (q:{text:string})=>{
    if(q.text.includes('guest_task.id AS task_id')){
      pending++;
      try {await gate; return {rows:[{user_id:'visitor',task_id:'one'}]};}
      finally {pending--;}
    }
    return {rows:[]};
  });
  const finishes:Array<()=>Promise<void>>=[];
  const deliveries:Promise<void>[]=[];
  try {
    server.sockets.sockets.set(socket.id,socket as any);
    const connect=server.of('/').listeners('connection').at(-1)!;
    await connect(socket as any);
    assert.ok(socket.rooms.has('org:org'));
    for(const key of ['a','b','c']){
      state.receipt=null;
      const ctx={...writer,afterResponse:(fn:()=>Promise<void>)=>{finishes.push(fn);}};
      assert.deepEqual(await humanTaskBulkUpdate({...args,idempotency_key:key},ctx),textResult(full));
    }
    for(const finish of finishes) deliveries.push(finish(),finish());
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(pending,3);
    const rejected=await Promise.all(Array.from({length:64},(_,i)=>
      humanTaskBulkUpdate({...args,idempotency_key:'other'+i},writer)));
    assert.deepEqual(rejected,Array(64).fill(noChange));
    const nonbulk=await db.$client.connect();
    nonbulk.release();
    assert.equal(state.transactions,4);
  } finally {
    resume();
    await Promise.allSettled(deliveries);
    socket.disconnect();
    server.sockets.sockets.delete(socket.id);
    await server.close();
  }
  assert.deepEqual(events,[['one'],['one'],['one']]);
  assert.equal(pending,0);
  state.receipt=null;
  assert.deepEqual(await humanTaskBulkUpdate(args,writer),textResult(full));
});

test('driver times explicit execute, prepared, catch and finally paths and hides unsupported methods',async t=>{
  const state=fixture(t);
  for(const method of ['execute','prepared','catch','finally']){
    const client=await db.$client.connect();
    const controls=state.controls;
    try {
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      const guard=timedBulkTransaction(client,()=>5000);
      await guard.setup();
      const {tx}=guard;
      for (const name of ['query','selectDistinct','with','transaction','session','$client']) assert.equal(Reflect.get(tx,name),undefined);
      const read=tx.select({id:tasks.id}).from(tasks);
      // Each invalid statement aborts its own transaction.
      const before=state.trace.length;
      state.failAt=(_,sql)=>sql.startsWith('select');
      if(method==='execute')await assert.rejects(read.execute());
      else if(method==='prepared')await assert.rejects(read.prepare('fixture').execute());
      else if(method==='catch')assert.deepEqual(await read.catch(()=>[]),[]);
      else await assert.rejects(read.finally(()=>{}));
      assert.equal(await guard.rollback(),false);
      assert.equal(state.trace.length-before,1);
      assert.equal(state.controls-controls,1);
      assert.match(state.trace.at(-1)!,/^select/);
    } finally {client.release(true);}
  }
  assert.deepEqual(state.releases,[true,true,true,true]);
});

test('real Drizzle pool BEGIN failure reproduces missing release but owned BEGIN destroys its client',async t=>{
  const original=db.transaction.bind(db);
  const state=fixture(t);
  state.failAt=(_,sql)=>/^begin/i.test(sql);
  await assert.rejects(original(async()=>assert.fail('no callback before BEGIN')));
  assert.equal(state.releases.length,0);
  assert.deepEqual(await humanTaskBulkUpdate(args,writer),noChange);
  assert.deepEqual(state.releases,[true]);
});

test('grouped delivery failure after a closed response preserves one commit and logs no private data',async t=>{
  const state=fixture(t);
  state.visible=['one','two','three'];
  const warnings=t.mock.method(console,'warn',()=>{});
  let attempts=0;
  t.mock.method(pg.Pool.prototype,'query',async ()=>{
    attempts++;
    throw new Error('private projection failure');
  });
  let completion!:Promise<void>;
  const actor={...writer,afterResponse:(fn:()=>Promise<void>)=>{
    completion=fn();
    assert.equal(fn(),completion);
    // The response closed during registration. Completion waits for commit.
  }};
  const input={...args,task_ids:state.visible,updates:{assignee_id:'recipient'}};
  const saved=await humanTaskBulkUpdate(input,actor);
  assert.equal(saved.isError,false);
  await completion;
  assert.deepEqual(await humanTaskBulkUpdate(input,actor),saved);
  assert.equal(attempts,1);
  assert.equal(state.receipts,1);
  assert.deepEqual(warnings.mock.calls.map(c=>c.arguments),[['Bulk task attention sync failed']]);
});

test('short local timeout reserves rollback time and a failed cleanup is uncertain',async t=>{
  const state=fixture(t);
  let now=20000;
  t.mock.method(performance,'now',()=>now);
  const actor={...writer,requestStartedAtMs:20000};
  state.failAt=(_,sql)=>{if(sql.startsWith('BEGIN'))now=33495;return false;};
  state.advance=()=>{if(state.writes)now=33499;};
  state.rollbackLost=true;
  assert.deepEqual(await humanTaskBulkUpdate(args,actor),uncertain);
  assert.ok(state.limits.includes(1));
  assert.equal(state.trace.at(-1),'ROLLBACK');
  assert.equal(state.controls,1);
  assert.deepEqual(state.releases,[true]);
});

test('slow checkout gets no BEGIN, and a busy recheck with an aborted query stays neutral',async t=>{
  const state=fixture(t);
  let now=20000;
  t.mock.method(performance,'now',()=>now);
  const actor={...writer,requestStartedAtMs:11501};
  state.onCheckout=()=>{now+=5000;};
  assert.deepEqual(await humanTaskBulkUpdate(args,actor),noChange);
  assert.deepEqual(state.trace,[]);
  assert.deepEqual(state.releases,[true]);
  state.onCheckout=()=>{};
  state.timeout=true;
  state.failAt=(n,sql)=>n===3 && (sql.includes('org_members') || sql==='ROLLBACK');
  assert.deepEqual(await humanTaskBulkUpdate(args,writer),noChange);
  assert.deepEqual(state.releases,[true,true,true]);
});

test('unaffordable setup acknowledgements never send the protected query',async t=>{
  const state=fixture(t);
  let now=20000;
  t.mock.method(performance,'now',()=>now);
  const actor={...writer,requestStartedAtMs:20000};
  state.onSetting=sql=>{
    if(sql===timeoutSql)now=30600;
  };
  assert.deepEqual(await humanTaskBulkUpdate(args,actor),noChange);
  assert.equal(state.statements,0);
  assert.equal(state.writes,0);
  assert.ok(state.trace.includes('ROLLBACK'));
});

test('direct caller without transport waits for grouped projection and keeps capacity through exceptions',async t=>{
  const state=fixture(t);
  state.visible=['one','two','three'];
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const warnings=t.mock.method(console,'warn',()=>{});
  let projections=0;
  t.mock.method(pg.Pool.prototype,'query',async ()=>{
    projections++;
    await gate;
    throw new Error('sensitive projection detail');
  });
  const pending:Array<Promise<ToolResult>>=[];
  let resolved=0;
  try {
    for(const key of ['a','b','c']){
      state.receipt=null;
      const call=humanTaskBulkUpdate({task_ids:state.visible,updates:{assignee_id:'recipient'},idempotency_key:key},writer);
      pending.push(call.then(answer=>{resolved++;return answer;}));
      await new Promise(resolve=>setImmediate(resolve));
    }
    assert.equal(projections,3);
    assert.equal(resolved,0);
    assert.deepEqual(await humanTaskBulkUpdate(args,writer),noChange);
    assert.equal(state.transactions,3);
  } finally {
    release();
    for (const answer of await Promise.all(pending))assert.equal(answer.isError,false);
  }
  assert.deepEqual(warnings.mock.calls.map(c=>c.arguments),Array(3).fill(['Bulk task attention sync failed']));
  state.receipt=null;
  assert.deepEqual(await humanTaskBulkUpdate(args,writer),textResult(full));
});

test('transport completion must register before mutation, including batch and error paths',async t=>{
  const state=fixture(t);
  const actor={...writer,principal_kind:'human' as const,requestStartedAtMs:performance.now()};
  assert.deepEqual(await invokeBulk(args,actor),noChange);
  assert.deepEqual([state.writes,state.receipts],[0,0]);
  let finish: (()=>Promise<void>)|undefined;
  const request={...actor,afterResponse:(fn:()=>Promise<void>)=>{
    if(finish) throw Error('already registered');
    finish=fn;
  }};
  assert.deepEqual(await invokeBulk(args,request),textResult(full));
  state.receipt=null;
  assert.deepEqual(await invokeBulk({...args,idempotency_key:'second'},request),noChange);
  assert.deepEqual([state.writes,state.receipts],[1,1]);
  assert.ok(finish);
  await Promise.all([finish(),finish()]);
});

test('joint terminal and commit budget, and delayed final acknowledgement stop before COMMIT',async t=>{
  const state=fixture(t);
  let now=20000;
  t.mock.method(performance,'now',()=>now);
  for(const afterRead of [false,true]){
    now=20000;
    state.trace=[];
    state.receipts=0;
    state.advance=()=>{
      if(!state.receipts)return;
      const read=state.trace.at(-1)!.includes('clock_timestamp');
      if(read===afterRead) now=afterRead ? 30600 : 27500;
    };
    const actor={...writer,principal_kind:'oauth' as const,grant_id:'grant'};
    assert.deepEqual(await humanTaskBulkUpdate(args,actor),noChange);
    assert.equal(state.trace.includes('COMMIT'),false);
    assert.equal(state.trace.at(-1),'ROLLBACK');
    assert.equal(state.trace.at(-2)!.includes('clock_timestamp'),afterRead);
    assert.equal(state.receipt,null);
  }
});

test('aborted SQL, delayed rollback and disposal cannot authorize another checkout',async t=>{
  const state=fixture(t);
  let now=20000;
  t.mock.method(performance,'now',()=>now);
  state.failAt=(_,sql)=>{
    if(sql.includes('org_members'))throw Object.assign(Error('aborted'),{code:'25P02'});
    return false;
  };
  assert.deepEqual(await humanTaskBulkUpdate(args,writer),noChange);
  assert.match(state.trace.at(-1)!,/org_members/);
  assert.deepEqual(state.releases,[true]);
  now=20000;
  state.failAt=()=>false;
  state.active=false;
  state.onRollback=()=>{now=34999;};
  assert.equal((await humanTaskBulkUpdate(args,writer)).isError,true);
  assert.equal(state.trace.at(-1),'ROLLBACK');
  assert.deepEqual(state.releases,[true,true]);
  now=20000;
  state.active=true;
  state.onRollback=()=>{};
  state.onRelease=()=>{now=35000;};
  state.failAt=()=>false;
  state.timeout=true;
  assert.deepEqual(await humanTaskBulkUpdate(args,writer),noChange);
  assert.equal(state.transactions,3);
});

test('preauthorization refusal rolls back without a commit or a lookup',async t=>{
  const state=fixture(t);
  state.active=false;
  assert.deepEqual(await humanTaskBulkUpdate(args,writer),errorResult('Workspace membership required'));
  assert.equal(state.trace.at(-1),'ROLLBACK');
  assert.deepEqual([state.controls,state.lookups,state.writes],[1,0,0]);
});

test('OAuth equality is expired and cannot start task work',async t=>{
  const state=fixture(t);
  state.expiresAt=100;
  state.databaseNow=100;
  assert.deepEqual(await humanTaskBulkUpdate(args,{...writer,principal_kind:'oauth',grant_id:'grant'}),
    errorResult('This connection cannot perform the requested action.'));
  assert.deepEqual([state.locks.length,state.writes,state.receipts],[0,0,0]);
});

test('OAuth equality after protected replay lookup denies the previously valid receipt',async t=>{
  const state=fixture(t);
  const actor={...writer,principal_kind:'oauth' as const,grant_id:'grant'};
  state.expiresAt=100;
  state.databaseNow=99;
  const call=()=>humanTaskBulkUpdate(args,actor);
  assert.deepEqual(await call(),textResult(full));
  assert.deepEqual(await call(),textResult(full));
  const prior=state.receipt;
  const checks=state.checks;
  state.advance=()=>{if(state.checks>checks)state.databaseNow=100;};
  assert.deepEqual(await call(),errorResult('This connection cannot perform the requested action.'));
  assert.equal(state.trace.at(-1),'ROLLBACK');
  assert.equal(state.receipt,prior);
  assert.deepEqual([state.lookups,state.writes,state.receipts],[3,1,1]);
});

test('shared attention BEGIN failure under saturation preserves commits and releases bulk capacity',async t=>{
  const original=db.transaction.bind(db);
  const state=fixture(t);
  state.visible=['one','two','three'];
  const warnings=t.mock.method(console,'warn',()=>{});
  const callbacks:Array<()=>Promise<void>>=[];
  const answers:ToolResult[]=[];
  for(const key of ['a','b','c']){
    state.receipt=null;
    const result=await humanTaskBulkUpdate({task_ids:state.visible,updates:{assignee_id:'recipient'},idempotency_key:key},
      {...writer,afterResponse:finish=>{callbacks.push(finish);}});
    answers.push(result);
  }
  assert.equal(callbacks.length,3);
  assert.deepEqual(state.releases,[false,false,false]);
  assert.deepEqual(await humanTaskBulkUpdate(args,writer),noChange);
  // Only postcommit attention may use the installed Drizzle transaction here.
  let attentionStarts=0;
  const shared=t.mock.method(db,'transaction',original);
  t.mock.method(pg.Pool.prototype,'query',async (q:{text:string})=>{
    assert.match(q.text,/from "attention_events"/);
    return {rows:[]};
  });
  state.failAt=(_,sql)=>{
    if(sql==='begin'){attentionStarts++;return true;}
    return false;
  };
  await Promise.all(callbacks.map(finish=>finish()));
  shared.mock.restore();
  assert.equal(attentionStarts,3);
  assert.equal(state.transactions,6);
  assert.equal(state.receipts,3);
  assert.ok(answers.every(answer=>!answer.isError));
  assert.deepEqual(warnings.mock.calls.map(c=>c.arguments),Array(3).fill(['Bulk task attention sync failed']));
  // The shared driver's checkout cleanup is tracked separately by the conductor.
  state.receipt=null;
  assert.deepEqual(await humanTaskBulkUpdate(args,writer),textResult(full));
});

test('each execution method checks the installed bound without another setup',async t=>{
  const state=fixture(t);
  const client=await db.$client.connect();
  let remaining=12000;
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const {tx,setup}=timedBulkTransaction(client,()=>remaining);
    await setup();
    await assert.rejects(setup());
    remaining=state.limits[0]!-1;
    const read=()=>tx.select({id:tasks.id}).from(tasks);
    await assert.rejects(read().execute());
    await assert.rejects(read().prepare('budget').execute());
    await assert.rejects(read().finally(()=>{}));
    assert.deepEqual(await read().catch(()=>[]),[]);
    assert.deepEqual(state.trace,['BEGIN ISOLATION LEVEL READ COMMITTED',timeoutSql]);
  } finally { await client.query('ROLLBACK'); client.release(); }
});

test('unchanged tasks need one completion registration before a receipt, replay needs only live access',async t=>{
  const state=fixture(t);
  state.unchanged=new Set(args.task_ids);
  const actor={...writer,principal_kind:'human' as const,requestStartedAtMs:performance.now()};
  const early:Promise<void>[]=[];
  for(const afterResponse of [undefined,()=>{throw Error('registration failed');},
    (finish:()=>Promise<void>)=>{early.push(finish(),finish());throw Error('closed');}]){
    assert.deepEqual(await invokeBulk(args,{...actor,afterResponse}),noChange);
    assert.deepEqual([state.receipt,state.receipts,state.writes,state.activities],[null,0,0,0]);
    assert.equal(state.trace.at(-1),'ROLLBACK');
  }
  await Promise.all(early);
  let registrations=0;
  const before:number[]=[];
  const request={...actor,afterResponse:(finish:()=>Promise<void>)=>{
    if(++registrations>1)throw Error('slot consumed');
    before.push(state.receipts);
    early.push(finish(),finish());
  }};
  const answer=await invokeBulk(args,request);
  await Promise.all(early);
  assert.equal(answer.isError,false);
  assert.equal(JSON.parse(answer.content[0]!.text).updated,0);
  assert.deepEqual(before,[0]);
  assert.equal(early[2],early[3]);
  assert.deepEqual(await invokeBulk(args,actor),answer);
  assert.deepEqual(await invokeBulk(args,request),answer);
  assert.equal(registrations,1);
  state.tokenActive=false;
  assert.equal((await invokeBulk(args,actor)).isError,true);
  state.tokenActive=true;
  state.receipt=null;
  const next={...args,idempotency_key:'another'};
  assert.deepEqual(await invokeBulk(next,request),noChange);
  assert.equal(registrations,2);
  assert.deepEqual([state.receipts,state.writes,state.activities],[1,0,0]);
  assert.deepEqual(await humanTaskBulkUpdate(next,actor),answer);
  assert.equal(state.receipts,2);
});

test('three unchanged receipts hold three slots until completion and duplicate finishes release only once',async t=>{
  const state=fixture(t);
  state.unchanged=new Set(args.task_ids);
  const callbacks:Array<()=>Promise<void>>=[];
  const actor={...writer,principal_kind:'human' as const,requestStartedAtMs:performance.now(),
    afterResponse:(fn:()=>Promise<void>)=>{callbacks.push(fn);}};
  const run=(idempotency_key:string)=>invokeBulk({...args,idempotency_key},actor);
  try {
    for(const key of ['a','b','c']){
      state.receipt=null;
      assert.equal((await run(key)).isError,false);
    }
    assert.equal(callbacks.length,3);
    assert.deepEqual(await run('blocked'),noChange);
    await Promise.all([callbacks[0]!(),callbacks[0]!()]);
    state.receipt=null;
    assert.equal((await run('d')).isError,false);
    assert.deepEqual(await run('still-blocked'),noChange);
    assert.deepEqual([state.receipts,state.transactions,state.activities],[4,4,0]);
  } finally {await Promise.all(callbacks.map(fn=>fn()));}
});

test('server abort restores the long default before cleanup, even for wrapped errors',async t=>{
  const state=fixture(t);
  for(const code of ['25P02','57014','40001','08006']){
    let bound=30000;
    const afterAbort:string[]=[];
    state.onSetting=()=>{bound=3500;};
    state.failAt=(_,sql)=>{
      if(sql.startsWith('insert into "oauth_audit_events"')){
        bound=30000;
        const error=Object.assign(Error('server abort'),{code});
        throw code==='57014'?new Error('wrapped',{cause:error}):error;
      }
      if(bound===30000 && !sql.startsWith('BEGIN') && sql!==timeoutSql)afterAbort.push(sql);
      return false;
    };
    assert.deepEqual(await humanTaskBulkUpdate(args,writer),uncertain);
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(afterAbort,[]);
    assert.equal(state.releases.at(-1),true);
  }
  assert.equal(state.transactions,4);
  assert.equal(state.receipts,0);
});

test('a swallowed driver fault invalidates every subsequent command on that checkout',async t=>{
  const state=fixture(t);
  const client=await db.$client.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const guard=timedBulkTransaction(client,()=>12000);
    await guard.setup();
    state.failAt=()=>true;
    await guard.tx.select().from(tasks).catch(()=>[]);
    const count=state.trace.length;
    state.failAt=()=>false;
    await assert.rejects(guard.tx.select().from(tasks).execute());
    assert.throws(guard.checkCommit);
    assert.equal(await guard.rollback(),false);
    assert.equal(state.trace.length,count);
  } finally {client.release(true);}
});

test('deadline with a live rollback permits retry only for fresh work',async t=>{
  const state=fixture(t);
  let now=20000;
  t.mock.method(performance,'now',()=>now);
  for(const phase of ['before','after','lost','prior']){
    now=20000;
    state.trace=[];
    state.receipt=phase==='prior'?uncertain:null;
    state.rollbackLost=phase==='lost';
    const writes=state.writes;
    state.advance=()=>{
      if(phase==='prior'?state.trace.at(-1)!.includes('oauth_audit_events'):
        phase==='before'?state.trace.at(-1)!.includes('"estimation"'):state.writes>writes)now=30600;
    };
    assert.deepEqual(await humanTaskBulkUpdate(args,writer),phase==='lost'||phase==='prior'?uncertain:noChange);
    assert.equal(state.trace.at(-1),'ROLLBACK');
    assert.equal(state.releases.at(-1),phase==='lost');
    assert.equal(state.writes-writes,phase==='after'||phase==='lost'?1:0);
    assert.equal(state.receipts,0);
  }
});

test('checkout with only a few milliseconds left destroys the client before BEGIN',async t=>{
  const state=fixture(t);
  let now=20000;
  t.mock.method(performance,'now',()=>now);
  state.onCheckout=()=>{now=33495;};
  assert.deepEqual(await humanTaskBulkUpdate(args,writer),noChange);
  assert.deepEqual(state.trace,[]);
  assert.deepEqual(state.releases,[true]);
});

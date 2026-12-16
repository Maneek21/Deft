import assert from 'node:assert/strict';
import {test} from 'node:test';
import pg from 'pg';
import {randomUUID} from 'node:crypto';
import {db} from '../src/lib/db.js';
import {humanMessagePost, humanSendMessage} from '../src/lib/mcp-tools/human/domains/chat.js';
import {humanTaskCreate} from '../src/lib/mcp-tools/human/domains/tasks.js';
import {humanAttentionGet, humanAttentionList, humanInboxMarkAllRead} from '../src/lib/mcp-tools/human/domains/triage.js';

const ctx = {org_id: 'org', user_id: 'writer', role: 'owner' as const,
  scopes: ['write:messages', 'write:tasks', 'read:workspace', 'write:workspace']};

for (const [name, run] of [
  ['post', () => humanMessagePost({space_id: 'room', content: 'Hello'}, ctx)],
  ['room', () => humanSendMessage({space_id: 'room', content: 'Hello'}, ctx)],
  ['thread', () => humanSendMessage({thread_id: 'parent', content: 'Hello'}, ctx)],
  ['person', () => humanSendMessage({user_id: 'other', content: 'Hello'}, ctx)],
  ['task', () => humanTaskCreate({project_id: 'led', title: 'New'}, ctx)],
  ['attention', () => humanAttentionList({}, ctx)],
] as const) {
  test('inactive initial ' + name + ' stops before retained access or effects', async t => {
    const queries: string[] = [];
    t.mock.method(db, 'transaction', async () => assert.fail('Unexpected transaction'));
    t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
      if (!q.text.includes('client_id')) queries.push(q.text);
      return {rows: []};
    });
    const result = await run();
    if (name === 'attention') {
      assert.notEqual(result.isError, true);
      assert.deepEqual(JSON.parse(result.content[0]!.text), {items: [], counts: {}});
    } else assert.equal(result.isError, true);
    assert.equal(queries.length, 1);
    assert.match(queries[0]!, /from "org_members".*"is_active"/s);
    assert.doesNotMatch(queries[0]!, /space_members|notifications|projects/);
  });
}

test('attention item and source type reads both require active membership', async t => {
  const queries: string[] = [];
  t.mock.method(db, 'transaction', async (fn: (tx: typeof db) => Promise<unknown>) => fn(db));
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    queries.push(q.text);
    return {rows: []};
  });
  assert.equal((await humanAttentionGet({attention_id: 'item'}, ctx)).isError, true);
  assert.equal(queries.length, 2);
  for (const q of queries) assert.match(q, /live_reader\.is_active/);
});

const personal = () => ({...ctx, principal_kind:'human' as const, token_id:randomUUID()});

for (const name of ['inbox_mark_all_read','message_post'] as const) {
  const call = (identity:typeof ctx, key:string) => name==='inbox_mark_all_read'
    ? humanInboxMarkAllRead({idempotency_key:key},identity)
    : humanMessagePost({space_id:'room',content:'Hello',idempotency_key:key},identity);

  test(name+' refuses credentialless retries before the receipt transaction',async t=>{
    const queries:string[]=[];
    t.mock.method(pg.Pool.prototype,'query',async (q:{text:string})=>{
      queries.push(q.text);
      return {rows:[['membership',ctx.role]]};
    });
    const transaction=t.mock.method(db,'transaction',async()=>{throw Error('unexpected transaction');});
    const reply=await call(ctx,'missing');
    assert.equal(reply.isError,true);
    assert.equal(reply.content[0]!.text,'FORBIDDEN: This connection cannot perform the requested action.');
    assert.equal(transaction.mock.callCount(),0);
    assert.equal(queries.length,1);
    assert.match(queries[0]!,/from "org_members".*is_active/is);
  });

  test(name+' with a live credential cannot infer first use from missing history',async t=>{
    const identity=personal();
    let active=true;
    const trace:string[]=[];
    const client={
      release(){},
      async query({text}:{text:string},values:unknown[]=[]){
        if(text.includes('pg_try_advisory')){trace.push('lock');return {rows:[{acquired:true}]};}
        if(text.includes('from "org_members"') && text.includes('is_active') && text.includes('for share')
            && values.includes(identity.org_id) && values.includes(identity.user_id)){
          trace.push('member');return {rows:active?[[identity.role]]:[]};
        }
        if(text.includes('from "mcp_tokens"') && text.includes('revoked_at" is null') && text.includes('for share')
            && values.includes(identity.token_id) && values.includes(identity.org_id) && values.includes(identity.user_id)){
          trace.push('token');return {rows:[[identity.scopes]]};
        }
        if(text.includes('from "native_create_requests"')){trace.push('lookup');return {rows:[]};}
        trace.push(text);
        if(!['begin','rollback'].includes(text))throw Error('unexpected effect');
        return {rows:[]};
      },
    };
    Object.defineProperty(db.$client,'connect',{configurable:true,value:async()=>client});
    t.after(()=>{Reflect.deleteProperty(db.$client,'connect');});
    t.mock.method(pg.Pool.prototype,'query',async (q:{text:string})=>{
      trace.push(/from "org_members".*is_active/is.test(q.text)?'recheck':q.text);
      return {rows:active?[['membership',identity.role]]:[]};
    });
    if(name==='inbox_mark_all_read'){
      active=false;
      const denied=await call(identity,'inactive');
      assert.equal(denied.isError,true);
      assert.equal(denied.content[0]!.text,'Workspace membership required');
      assert.deepEqual(trace.splice(0),['begin','lock','member','rollback','recheck']);
      active=true;
    }
    const answer=await call(identity,name==='message_post'?'lost':'active');
    assert.equal(answer.isError,true);
    assert.equal(answer.content[0]!.text,'UNKNOWN_COMPLETION: Check the original receipt before trying again.');
    assert.deepEqual(trace,['begin','lock','member','token','lookup','rollback','recheck']);
  });
}

test('one statement distinguishes an active empty inbox from inactive access', async t => {
  const identity = personal();
  let active = false;
  const queries: string[] = [];
  let receiptQueries = 0;
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    if (q.text.includes('client_id')) {
      receiptQueries++;
      return {rows: []};
    }
    queries.push(q.text);
    return {rows: active ? [{marked_read: 0}] : []};
  });
  const inactive = await humanInboxMarkAllRead({}, identity);
  assert.equal(inactive.isError, true);
  assert.equal(inactive.content[0]!.text, 'Workspace membership required');
  assert.equal(receiptQueries, 0);
  active = true;
  const result = await humanInboxMarkAllRead({}, identity);
  assert.deepEqual(JSON.parse(result.content[0]!.text), {marked_read: 0});
  assert.equal(receiptQueries, 0); // Unkeyed calls have no receipt or fallback lookup.
  assert.equal(queries.length, 2);
  for (const q of queries) assert.match(q, /org_members.*is_active.*for share.*update.*notifications/is);
});

test('a post losing room access during preparation stops under the delivery lock', async t => {
  const queries: string[] = [];
  const identity = personal();
  let inside = false;
  let locks = 0;
  t.mock.method(db, 'transaction', async (fn: (tx: typeof db) => Promise<unknown>) => {
    inside = true;
    try { return await fn(db); } finally { inside = false; }
  });
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    queries.push(q.text);
    if (inside) {
      locks++;
      assert.match(q.text, /from "spaces".*join "space_members".*join "org_members".*is_active.*for share/is);
      return {rows: []};
    }
    if (q.text.includes('from "org_members"')) return {rows: [['membership',identity.role]]};
    if (q.text.includes('from "space_members"')) return {rows: [[q.text.includes('"is_archived"') ? false : 'retained']]};
    return {rows: []};
  });
  const result = await humanMessagePost({space_id: 'room', content: 'Hello'}, identity);
  assert.equal(result.isError, true);
  assert.equal(result.content[0]!.text, 'Message destination unavailable');
  assert.ok(!queries.some(q => /^(insert|update)/i.test(q.trim())));
  assert.equal(locks, 1);
  console.log({postBeforeDenial: queries.length, deliveryLocks: queries.filter(q => /for share/i.test(q)).length});
});

test('a direct message rechecks both people before creating a conversation', async t => {
  const statements: string[] = [];
  t.mock.method(db, 'transaction', async (fn: (tx: typeof db) => Promise<unknown>) => fn(db));
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    statements.push(q.text);
    if (q.text.includes('from "org_members"')) return {rows: [['membership','member']]};
    if (q.text.includes('from "users" left join "org_members"')) return {rows: [['member','human',false]]};
    if (q.text.includes('FROM org_members om')) return {rows: [{id: 'other', name: 'Person'}]};
    return {rows: []};
  });
  const result = await humanSendMessage({user_id: 'other', content: 'Hi'}, ctx);
  assert.equal(result.isError, true);
  assert.match(statements.at(-1)!, /sender.is_active.*recipient.is_active.*FOR SHARE OF sender, recipient/s);
  assert.ok(!statements.some(q => /^(insert|update)/i.test(q.trim())));
});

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
    const chatQueries:string[]=[];
    const client={
      release(){},
      async query({text}:{text:string},values:unknown[]=[]){
        if(name==='message_post'){
          chatQueries.push(text);
          if(text.includes('from "org_members"'))assert.deepEqual(values,[identity.org_id,identity.user_id,true]);
          if(text.includes('from "mcp_tokens"')){
            assert.match(text,/select "scopes".*"principal_kind" = \$4.*"agent_employee_id" is null.*"revoked_at" is null.*for share/is);
            assert.deepEqual(values,[identity.org_id,identity.user_id,identity.token_id,'human']);
          }
        }
        if(name==='message_post' && text.includes('set_config')){
          assertChatSetup(text);
          trace.push('setup');
          return {rows:[]};
        }
        if(name==='inbox_mark_all_read' && text.includes('set_config')){
          assert.match(text,/lock_timeout.*1500[\s\S]*statement_timeout.*10000/);
          trace.push('setup');
          return {rows:[]};
        }
        if(name==='inbox_mark_all_read' && text==='commit'){
          trace.push('commit');
          return {rows:[]};
        }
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
      if(name==='message_post')chatQueries.push(q.text);
      trace.push(/from "org_members".*is_active/is.test(q.text)?'recheck':q.text);
      return {rows:active?[['membership',identity.role]]:[]};
    });
    const missingHistory=async(key:string)=>{
      const {withActiveReplay}=await import('../src/lib/mcp-tools/human/domains/tasks.js');
      return withActiveReplay(name,{idempotency_key:key},identity,async()=>assert.fail('unexpected effect'));
    };
    if(name==='inbox_mark_all_read'){
      active=false;
      const lower=await missingHistory('inactive');
      assert.equal(lower.content[0]!.text,'Workspace membership required');
      assert.deepEqual(trace.splice(0),['begin','lock','member','rollback','recheck']);
      const denied=await call(identity,'inactive');
      assert.equal(denied.isError,true);
      assert.equal(denied.content[0]!.text,'Workspace membership required');
      assert.deepEqual(trace.splice(0),['begin','setup','member','commit','recheck']);
      active=true;
      const refused=await call(identity,'active');
      assert.deepEqual(refused,{isError:true,structuredContent:{code:'VALIDATION_ERROR'},
        content:[{type:'text',text:'VALIDATION_ERROR: idempotency_key is not accepted for this tool.'}]});
      assert.deepEqual(trace.splice(0),['begin','setup','member','token','commit']);
    }
    const answer=name==='message_post'?await call(identity,'lost'):await missingHistory('active');
    assert.equal(answer.isError,true);
    assert.equal(answer.content[0]!.text,'UNKNOWN_COMPLETION: Check the original receipt before trying again.');
    if(name==='message_post'){
      assert.deepEqual(trace,['begin','setup','lock','member','token','lookup','rollback','recheck']);
      assert.equal(chatQueries.length,8);
      assert.doesNotMatch(chatQueries.join(' '),/\b(insert|update|delete|merge)\b|messages|job_queue/i);
    }
    else assert.deepEqual(trace,['begin','lock','member','token','lookup','rollback','recheck']);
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

function assertChatSetup(sql: string) {
  assert.equal(sql.replace(/\s+/g, ''), [
    "SELECTset_config('lock_timeout',least(1500,nullif(l.setting::integer,0))::text||'ms',true),",
    "set_config('statement_timeout',least(10000,nullif(s.setting::integer,0))::text||'ms',true)",
    "FROMpg_settingslCROSSJOINpg_settingssWHEREl.name='lock_timeout'ANDs.name='statement_timeout'",
  ].join(''));
}

// Exercise Drizzle's checkout, transaction boundaries and release. Only the driver is inert.
function chatDriver(t: import('node:test').TestContext, identity: ReturnType<typeof personal>,
  respond: (sql: string, values: unknown[], inTx: boolean, attempt: number) => [string, unknown[]]) {
  const trace: string[] = [], statements: string[] = [], writes: string[] = [];
  let attempts = 0;
  async function query({text}: {text: string}, values: unknown[], inTx: boolean) {
    const sql = text.trim().replace(/\s+/g, ' ');
    statements.push(sql);
    if (/\b(insert|update|delete|merge)\b/i.test(sql.replace(/for update of "spaces"/i, ''))) writes.push(sql);
    if (inTx && ['begin','rollback','commit'].includes(sql)) {
      trace.push(sql);
      return {rows: []};
    }
    if (inTx && sql.includes('set_config')) {
      assertChatSetup(sql);
      trace.push('setup');
      return {rows: []};
    }
    if (sql.includes('join "mcp_tokens"')) {
      assert.match(sql, /select "mcp_tokens"\."scopes" from "org_members" inner join "mcp_tokens"/);
      assert.match(sql, /"mcp_tokens"\."org_id" = "org_members"\."org_id".*"mcp_tokens"\."user_id" = "org_members"\."user_id"/);
      assert.match(sql, /"org_members"\."org_id" = \$1.*"user_id" = \$2.*"role" = \$3.*"is_active" = \$4/);
      assert.match(sql, /"mcp_tokens"\."id" = \$5.*"principal_kind" = \$6.*"agent_employee_id" is null.*"revoked_at" is null/);
      assert.deepEqual(values, [identity.org_id, identity.user_id, identity.role, true, identity.token_id, 'human']);
      assert.equal(sql.endsWith('for share'), inTx);
      trace.push(inTx ? 'authority' : 'credential');
      return {rows: [[identity.scopes]]};
    }
    const [label, rows] = respond(sql, values, inTx, attempts);
    trace.push(label);
    return {rows};
  }
  t.mock.method(pg.Pool.prototype, 'query', (q: {text: string}, v: unknown[]) => query(q, v, false));
  Object.defineProperty(db.$client, 'connect', {configurable: true, value: async () => {
    attempts++;
    trace.push('checkout');
    return {query: (q: {text: string}, v: unknown[]) => query(q, v, true), release() { trace.push('release'); }};
  }});
  t.after(() => { Reflect.deleteProperty(db.$client, 'connect'); });
  return {trace, statements, writes};
}

test('a post losing room access during preparation stops under the delivery lock', async t => {
  const identity = personal();
  let locks = 0;
  const {trace, statements: queries, writes} = chatDriver(t, identity, (sql, values, inTx) => {
    if (!inTx) {
      assert.match(sql, /from "spaces" left join "space_members" on .*"spaces"\."id" = "space_members"\."space_id".*"space_members"\."user_id" =/);
      assert.match(sql, /"spaces"\."org_id" = .*"spaces"\."id" = .*org_members.*is_active/i);
      assert.match(sql, /app_private_defty_seals seal/);
      assert.ok(values.includes(identity.org_id) && values.includes(identity.user_id) && values.includes('room'));
      return ['precheck', [[false, 'public', false, identity.user_id, null, false]]];
    }
    if (sql.endsWith('for update of "spaces"')) {
      assert.match(sql, /from "spaces" where .*"org_id" = \$1.*"is_archived" = \$2.*"id" = \$3/);
      assert.deepEqual(values, [identity.org_id, false, 'room']);
      return ['room', [['room', 'public']]];
    }
    assert.match(sql.split('from "spaces"')[0]!, /EXISTS \(SELECT 1 FROM space_members sm WHERE sm\.space_id = "spaces"\."id" AND sm\.user_id = \$1 FOR KEY SHARE NOWAIT\)/);
    assert.match(sql, /from "spaces" where .*"org_id" = \$2.*"id" = \$3.*"is_archived" = \$4/);
    assert.match(sql, /NOT EXISTS \(SELECT 1 FROM app_private_defty_seals seal WHERE seal\.org_id = "spaces"\."org_id" AND seal\.space_id = "spaces"\."id"\)/);
    assert.match(sql, /"type" NOT IN \('dm','agent_conversation'\).*for share of "spaces"$/);
    assert.deepEqual(values, [identity.user_id, identity.org_id, 'room', false]);
    locks++;
    return ['delivery', [['room', [], [], null, false]]];
  });
  const result = await humanMessagePost({space_id: 'room', content: 'Hello'}, identity);
  assert.equal(result.isError, true);
  assert.equal(result.content[0]!.text, 'Message destination unavailable');
  assert.deepEqual(result, {content: [{type: 'text', text: 'Message destination unavailable'}], isError: true});
  assert.ok(!queries.some(q => /^(insert|update)/i.test(q.trim())));
  assert.deepEqual(writes, []);
  assert.equal(locks, 1);
  assert.deepEqual(trace, ['credential','precheck','checkout','begin','setup','authority','room','delivery','rollback','release']);
  console.log({postBeforeDenial: queries.length, deliveryLocks: queries.filter(q => /for share/i.test(q)).length});
});

test('a direct message rechecks both people before creating a conversation', async t => {
  const identity = personal();
  const peer = 'other';
  const {trace, statements, writes} = chatDriver(t, identity, (sql, values, inTx, attempt) => {
    if (!inTx && sql.includes('from "users" left join "org_members"')) {
      assert.match(sql, /"org_members"\."org_id" = .*"org_members"\."is_active" = .*"users"\."id" =/);
      assert.deepEqual(values.slice(0,4), [identity.org_id,identity.org_id,true,identity.user_id]);
      return ['viewer', [[identity.role, 'human', false]]];
    }
    if (!inTx) {
      assert.match(sql, /FROM org_members om JOIN users ON users\.id = om\.user_id WHERE om\.org_id = \$1 AND om\.is_active = true .*users\.id = \$/);
      assert.equal(values[0], identity.org_id);
      assert.ok(values.includes(peer));
      return ['resolve', [{id: peer, name: 'Person', email: null}]];
    }
    if (sql.includes('pg_advisory_xact_lock')) {
      assert.equal(sql, 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))');
      assert.deepEqual(values, [JSON.stringify(['human-dm', identity.org_id, peer, identity.user_id])]);
      return ['pair', []];
    }
    if (sql.includes('from "users"')) {
      assert.match(sql, /"id" in \(\$1, \$2\).*in \(select "user_id" from "org_members" where "org_members"\."org_id" = \$3\).*order by "users"\."id" for share$/);
      assert.deepEqual(values, [identity.user_id, peer, identity.org_id]);
      return ['users', [[peer], [identity.user_id]]];
    }
    if (sql.includes('from "org_members"')) {
      assert.match(sql, /"org_id" = \$1.*"user_id" in \(\$2, \$3\).*order by "org_members"\."user_id" for share$/);
      assert.deepEqual(values, [identity.org_id, identity.user_id, peer]);
      return ['members', [[peer], [identity.user_id]]];
    }
    if (sql.includes('from "agent_employees"')) {
      assert.match(sql, /"org_id" = \$1.*"user_id" in \(\$2, \$3\).*order by "agent_employees"\."id" for share$/);
      assert.deepEqual(values, [identity.org_id, identity.user_id, peer]);
      return ['employees', []];
    }
    if (sql.startsWith('SELECT me.name')) {
      assert.match(sql, /JOIN org_members recipient ON recipient\.org_id = sender\.org_id/);
      assert.match(sql, /sender\.org_id = \$1 AND sender\.user_id = \$2 AND sender\.is_active AND recipient\.user_id = \$3 AND recipient\.is_active/);
      assert.match(sql, /FOR SHARE OF sender, recipient$/);
      assert.deepEqual(values.slice(0,3), [identity.org_id, identity.user_id, peer]);
      return ['participants', attempt === 1 ? [{sender_name: 'Writer', recipient_name: 'Person'}] : []];
    }
    assert.equal(attempt, 1);
    assert.match(sql, /SELECT s\.id FROM spaces s .*s\.org_id = \$3 AND s\.type = 'dm' AND NOT s\.is_archived .*FOR SHARE OF s FOR KEY SHARE OF mine, theirs NOWAIT$/);
    assert.deepEqual(values, [identity.user_id, peer, identity.org_id]);
    return ['no conversation', []];
  });
  const result = await humanSendMessage({user_id: 'other', content: 'Hi'}, identity);
  assert.equal(result.isError, true);
  assert.deepEqual(result, {content: [{type: 'text', text: 'send_message: recipient unavailable'}], isError: true});
  const locked = statements.filter(sql => sql !== 'commit');
  assert.match(locked.at(-1)!, /sender.is_active.*recipient.is_active.*FOR SHARE OF sender, recipient/s);
  assert.ok(!statements.some(q => /^(insert|update)/i.test(q.trim())));
  assert.deepEqual(writes, []);
  const check = ['checkout','begin','setup','pair','users','members','employees','authority','participants'];
  assert.deepEqual(trace, ['credential','viewer','resolve',...check,'no conversation','commit','release',...check,'commit','release']);
});

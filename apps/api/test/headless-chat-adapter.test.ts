import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import pg from 'pg';
import { db } from '../src/lib/db.js';
import * as wake from '../src/lib/defty-wake.js';
import { env } from '../src/lib/env.js';
import { mcpIntent } from '../src/lib/mcp-intent.js';
import { humanMessagePost, humanSendMessage } from '../src/lib/mcp-tools/human/domains/chat.js';
import { wasReplayed, writeScope } from '../src/lib/mcp-tools/human/idempotency.js';
import type { HumanToolContext } from '../src/lib/mcp-tools/human/shared.js';

const ctx: HumanToolContext = {org_id:'org', user_id:'author', role:'member', principal_kind:'human',
  token_id:'connection', scopes:['write:messages']};
const args = {space_id:'room', content:'Hello', idempotency_key:'once'};
const secret = createHmac('sha256', env.JWT_SECRET).update('workspace-receipts-v1').digest();
const operations = [['message_post', humanMessagePost], ['send_message', humanSendMessage]] as const;

function assertTimeoutSetup(statement:string) {
  const s = statement.replace(/\s+/g,'');
  assert.ok(s.includes("set_config('lock_timeout',least(1500,nullif(l.setting::integer,0))::text||'ms',true)"));
  assert.ok(s.includes("set_config('statement_timeout',least(10000,nullif(s.setting::integer,0))::text||'ms',true)"));
  assert.ok(s.includes("l.name='lock_timeout'ANDs.name='statement_timeout'"));
  assert.equal(s.match(/set_config/g)?.length,2);
  assert.doesNotMatch(s,/oauth|clock_timestamp/i);
}

for (const scenario of ['valid OAuth loss','expired OAuth loss','expired OAuth joined','human loss',
  'null membership','missing membership','missing room','lost rollback acknowledgement']) {
  test('message_post locked access: ' + scenario, async t => {
    const human = scenario === 'human loss';
    const caller:HumanToolContext = human ? ctx : {...ctx,principal_kind:'oauth',client_id:'client',grant_id:'grant'};
    const trace:string[] = [], writes:string[] = [];
    const lostAck = new Error('rollback acknowledgement lost');
    let expired = false;
    async function query(q:{text:string}, values:unknown[], tx = true) {
      const s = q.text.trim();
      const reply = (label:string, rows:unknown[] = []) => {
        trace.push(label);
        return {rows};
      };
      if (/\b(insert|update|delete|merge)\b/i.test(s.replace(/for update of "spaces"/i,''))) writes.push(s);
      if (s === 'begin' || s === 'rollback') {
        trace.push(s);
        if (s === 'rollback' && scenario === 'lost rollback acknowledgement') throw lostAck;
        return {rows:[]};
      }
      if (s.includes(human ? 'join "mcp_tokens"' : 'join "oauth_access_tokens"')) {
        assert.equal(s.includes('for share'),tx);
        if (!human) assert.match(s,/clock_timestamp\(\) AT TIME ZONE 'UTC'/);
        return reply(tx ? 'authority' : 'credential',[human ? [ctx.scopes] : [ctx.scopes,ctx.scopes]]);
      }
      if (!tx && s.includes('from "spaces"') && s.includes('app_private_defty_seals')) {
        return reply('precheck',[[false,'public',false,ctx.user_id,null,false]]);
      }
      assert.ok(tx);
      if (s.includes("set_config('lock_timeout'")) {
        assertTimeoutSetup(s);
        return reply('setup');
      }
      if (s.includes('for update of "spaces"')) {
        // Simulate passage of time while waiting for the room after valid authority.
        expired = scenario.startsWith('expired');
        return reply('room',[['room','public']]);
      }
      if (s.includes('for share of "spaces"')) {
        assert.match(s.split('from "spaces"')[0]!,/sm\.space_id = "spaces"\."id"\s+AND sm\.user_id = \$1 FOR KEY SHARE NOWAIT/);
        assert.deepEqual(values,[ctx.user_id,ctx.org_id,'room',false]);
        const row:unknown[] = ['room',[],[],null];
        if (scenario !== 'missing membership') row.push(scenario === 'null membership' ? null : scenario === 'expired OAuth joined');
        return reply('delivery',scenario === 'missing room' ? [] : [row]);
      }
      if (s.startsWith('SELECT 1 FROM oauth_access_tokens')) {
        assert.match(s,/expires_at > \(clock_timestamp\(\) AT TIME ZONE 'UTC'\)/);
        assert.deepEqual(values,[ctx.org_id,ctx.user_id,ctx.token_id]);
        return reply('C',expired ? [] : [[1]]);
      }
      assert.fail('Unexpected statement ' + s);
    }
    t.mock.method(pg.Pool.prototype,'query',(q:{text:string},v:unknown[])=>query(q,v,false));
    const client = {query,release(){trace.push('release');}};
    Object.defineProperty(db.$client,'connect',{configurable:true,value:async()=>client});
    t.after(()=>{ Reflect.deleteProperty(db.$client,'connect'); });
    const post = () => humanMessagePost({space_id:'room',content:'Hello'},caller);
    if (scenario === 'lost rollback acknowledgement') {
      await assert.rejects(post(),(error:unknown)=>error instanceof Error && error.cause === lostAck);
    } else {
      const result = await post();
      const text = human || scenario === 'valid OAuth loss' ? 'Message destination unavailable'
        : 'FORBIDDEN: This connection cannot perform the requested action.';
      assert.deepEqual(result,{content:[{type:'text',text}],isError:true});
    }
    const check = scenario.includes('OAuth') || scenario === 'lost rollback acknowledgement';
    assert.deepEqual(writes,[]);
    assert.deepEqual(trace,['credential','precheck','begin','setup','authority','room','delivery',
      ...(check ? ['C'] : []),'rollback','release']);
    console.log('EXPIRY',scenario,trace.join(' '));
  });
}

test('person resolution cannot change room type or reveal preauthorization waits',async t => {
  let active = false, phase = '', delivery = false;
  const interrupted = () => { throw Object.assign(new Error('blocked'),{code:'55P03'}); };
  t.mock.method(db,'transaction',async (fn:(tx:typeof db)=>Promise<unknown>) => {
    active = true;
    try { return await fn(db); } finally { active = false; }
  });
  t.mock.method(pg.Pool.prototype,'query',async(q:{text:string}) => {
    const s = q.text.trim();
    if (s.includes('join "mcp_tokens"')) return active && phase === 'credential' ? interrupted() : {rows:[[ctx.scopes]]};
    if (!active) {
      if (s.includes('from "users"')) return {rows:[['member','human',false]]};
      if (s.startsWith('SELECT users.id')) return {rows:[{id:'peer',name:'Peer',email:null}]};
      if (s.includes('app_private_defty_seals') && s.includes('from "spaces"')) {
        delivery = true;
        return {rows:[[false,phase === 'drift' ? 'agent_conversation' : 'dm',false,'author','peer',false]]};
      }
      if (phase === 'drift') assert.fail('drift reached preparation');
      if (s.includes('from "spaces"')) return {rows:[['private']]};
      return {rows:[]};
    }
    if (s.includes('set_config')) { assertTimeoutSetup(s); return phase === 'setup' ? interrupted() : {rows:[]}; }
    if (s.includes('pg_advisory_xact_lock')) return phase === 'pair' ? interrupted() : {rows:[]};
    if (s.includes('from "users"') && (phase === 'identity' || delivery)) return interrupted();
    if (s.startsWith('SELECT me.name')) return phase === 'authorized' ? interrupted() : {rows:[{sender_name:'A',recipient_name:'B'}]};
    if (s.startsWith('SELECT s.id')) return {rows:[{id:'room'}]};
    return {rows:[]};
  });
  for (phase of ['setup','credential','pair','identity','delivery','drift','authorized']) {
    delivery = false;
    const result = await humanSendMessage({user_id:'peer',content:'Hello'},ctx);
    assert.match(result.content[0]!.text,phase === 'drift' ? /FORBIDDEN/ :
      phase === 'authorized' ? /CONFLICT: .*contention/ : /CANCELLED: .*No message was posted/,phase);
    if (phase !== 'authorized') assert.doesNotMatch(result.content[0]!.text,/contention|setup|rollback|peer|busy|retry/i);
    assert.equal(delivery,phase === 'delivery' || phase === 'drift');
  }
});

test('solo agent conversation reports an unavailable recipient',async t => {
  t.mock.method(pg.Pool.prototype,'query',async(q:{text:string}) => {
    if (q.text.includes('join "mcp_tokens"')) return {rows:[[ctx.scopes]]};
    assert.match(q.text,/count\(\*\) FROM space_members WHERE space_id = "spaces"\."id"\) > 2/);
    return {rows:[[false,'agent_conversation',false,'author',null,false]]};
  });
  assert.match((await humanMessagePost({space_id:'room',content:'Hello'},ctx)).content[0]!.text,/Recipient unavailable/);
});

test('Web and MCP use the same wake decision with equal identity, peer and thread evidence',async t => {
  assert.deepEqual(wake.groupMentionHandles('@crew (@crew) >@two-2 @all @channel @here a@work @UPPER'),['crew','two-2']);
  let type = 'private', peer:string|null = null;
  t.mock.method(pg.Pool.prototype,'query',async(q:{text:string},values:unknown[]) => {
    const s = q.text.trim();
    if (s.includes('app_private_defty_seals')) return {rows:[]};
    if (s.includes('from "users"')) return {rows:s.includes('"kind"') ? [['sys','Defty','agent',true]] :
      values.includes('sys') ? [['sys']] : []};
    if (s.startsWith('insert into "org_members"')) return {rows:[]};
    if (s.includes('from "space_members"')) return {rows:peer === 'sys' ? [['sys']] : []};
    if (s.includes('from "spaces"')) return {rows:[[type]]};
    if (s.includes('from "orgs"')) return {rows:s.includes('ai_config') ? [[{ollama_url:'http://localhost:11434'}]] : [['Chat']]};
    assert.fail(s);
  });
  for (const [room,member,ids,content,explicit,follow] of [
    ['private',null,[],'hello',false,'private'],['public',null,['sys'],'@crew',true,null],
    ['group_dm',null,['other'],'<@other|Defty>',false,'group_dm'],
    ['dm','sys',[],'hello',true,null],['agent_conversation','sys',[],'hello',true,null],
    ['dm','other',[],'hello',false,null],['private',null,[],'mail@deft',false,'private'],
    ['public',null,[],'<@agent|Deft>',true,null],['public',null,[],'@agent',true,null],
  ] as const) {
    type = room;
    peer = member;
    const input = {orgId:'org',spaceId:'room',userId:'author',parentId:'root',content,mentionedUserIds:[...ids]};
    const web = await wake.planDeftyWake(input);
    const decision = wake.deftyWakeDecision(input,{roomType:type,peer,systemId:'sys'});
    assert.deepEqual([web.explicit,web.followSpaceType],[explicit,follow]);
    assert.deepEqual([decision.explicit,decision.followSpaceType],[web.explicit,web.followSpaceType]);
    assert.equal(wake.deftyWakeDecision({...input,userId:'sys',content:'hi',mentionedUserIds:[]},
      {roomType:'dm',peer:'sys',systemId:'sys'}).explicit,false);
  }
});

test('#987 legacy normalization and wake outcomes through MCP',async t => {
  let active = false, stored:unknown[] = [], jobs = 0, scans = 0;
  t.mock.method(db,'transaction',async (fn:(tx:typeof db)=>Promise<unknown>) => {
    active = true;
    try { return await fn(db); } finally { active = false; }
  });
  t.mock.method(pg.Pool.prototype,'query',async(q:{text:string},values:unknown[]) => {
    const s = q.text.trim();
    if (s.includes('join "mcp_tokens"')) return {rows:[[ctx.scopes]]};
    if (!active) {
      if (s.includes('from "spaces"')) return {rows:[[false,'private',false,'author',null,false]]};
      if (s.includes('from "users"')) return {rows:[['sys','Defty','agent',true]]};
      if (s.includes('from "agent_employees"')) scans++;
      return {rows:[]};
    }
    if (s.includes('set_config') || s.includes('from "users"')) return {rows:[]};
    if (s.includes('from "spaces"') && s.includes('for update')) return {rows:[['room','private']]};
    if (s.includes('from "spaces"')) return {rows:[['room',[],[],'sys',true]]};
    if (s.includes('from "orgs"')) return {rows:[[{ollama_url:'http://localhost:11434'},'Chat']]};
    if (s.startsWith('insert into "messages"')) { stored = values; return {rows:[['posted']]}; }
    if (/^(?:WITH\s+queued\s+AS\s*\(\s*)?INSERT\s+INTO\s+job_queue\s*\(/.test(s)) { jobs++; return {rows:[]}; }
    if (s.includes('from "messages"')) return {rows:[['posted']]};
    assert.fail(s);
  });
  for (const [content,expected,count,scan] of [
    ['@agent hello','<@sys|Defty> hello',1,0],
    ['<@chosen|Defty> @deft','<@chosen|Defty> @deft',1,1],
    ['<@chosen>team|Deft> @agent','<@chosen>team|Deft> @agent',1,1],
    ['<@rory|@casey>','<@rory|@casey>',0,0],
    ['<@rory|unfinished @casey','<@rory|unfinished @casey',0,1],
    ['<@sys|Custom>','<@sys|Custom>',1,0],
    ['letters@defty','letters@defty',0,0],
  ] as const) {
    jobs = scans = 0;
    stored = [];
    const result = await humanMessagePost({space_id:'room',content},ctx);
    assert.equal(result.isError,false,content);
    assert.ok(stored.includes(expected),content);
    assert.deepEqual([jobs,scans],[count,scan],content);
  }
});

test('mention statement traces separate explicit identity from incidental candidates',async t => {
  let active = false, prepared = false, kind = '';
  const trace:string[] = [], jobs:string[] = [];
  t.mock.method(db,'transaction',async (fn:(tx:typeof db)=>Promise<unknown>) => {
    active = true;
    try { return await fn(db); } finally { active = false; }
  });
  t.mock.method(pg.Pool.prototype,'query',async(q:{text:string},values:unknown[]) => {
    const s = q.text.trim();
    const answer = (name:string,rows:unknown[] = []) => { trace.push(name); return {rows}; };
    if (s.includes('join "mcp_tokens"')) return answer(active?'authority':'credential',[[ctx.scopes]]);
    if (!active) {
      if (s.includes('app_private_defty_seals') && s.includes('from "spaces"')) return answer('room',[[false,'private',false,'author',null,false]]);
      if (s.includes('app_private_defty_seals')) return answer('seal');
      if (s.includes('from "user_groups"')) return answer('expand',kind === 'removed' ? [['a'],['b']] : [['b']]);
      if (s.includes('from "agent_employees"') && s.includes('join "users"')) return answer('normalize-agents');
      if (s.includes('from "org_members"')) return answer('normalize-humans');
      if (s.includes('from "users"')) return answer('defty-id',kind === 'defty' ? [['a']] : []);
      if (s.includes('from "orgs"')) return s.includes('ai_config')
        ? answer('provider',[[{ollama_url:'http://localhost:11434'}]]) : answer('org-name',[['Chat']]);
      if (s.includes('from "spaces"')) return answer('dispatch-type',[['private']]);
      if (s.includes('from "space_members"')) return answer('roster',[['a'],['b']]);
      if (s.includes('from "agent_employees"')) return answer('employees',prepared ? [['eb','b']] : []);
    }
    if (s.includes('set_config')) { assertTimeoutSetup(s); return answer('T1'); }
    if (s.includes('from "orgs"')) return answer('provider-name',[[{ollama_url:'http://localhost:11434'},'Chat']]);
    const people = [...(kind === 'employee' || kind === 'mixed' ? ['a'] : []),...(prepared ? ['b'] : [])];
    if (s.includes('from "users"')) {
      assert.ok(values.includes('defty_system'));
      assert.match(s,/runtime_kind" <>/);
      assert.match(s,/order by "users"."id" for share/i);
      return answer('users',people.map(id => [id]));
    }
    if (s.includes('from "org_members"')) {
      assert.ok(people.length,'empty membership query');
      return answer('members',people.map(id => [id]));
    }
    if (s.includes('from "agent_employees"')) {
      assert.match(s,/runtime_kind/);
      assert.match(s,/disabled_tools/);
      return answer('eligible',kind === 'defty' ? [] : people.map(id => ['e'+id,id]));
    }
    if (s.includes('from "space_members"')) return answer('audience',people.map(id => [id]));
    if (s.includes('from "spaces"') && s.includes('for update')) return answer('lock-room',[['room','private']]);
    if (s.includes('from "spaces"')) {
      if (kind === 'defty') assert.match(s,/FROM users .*FOR SHARE NOWAIT/is);
      if (kind === 'group') {
        assert.match(s,/FOR SHARE OF user_groups, user_group_members FOR SHARE OF org_members NOWAIT/i);
        assert.match(s,/"org_members"\."is_active" = \$\d+/);
        assert.match(s,/"org_members"\."org_id" = "user_groups"\."org_id"/);
        assert.ok(values.includes(true) && values.includes('crew'));
      }
      const current = kind === 'restored' ? ['a','b'] : trace.includes('expand') ? ['b'] : [];
      return answer('verify',[['room',[],current,['defty','removed','restored'].includes(kind) ? 'a' : null]]);
    }
    if (s.startsWith('insert into "messages"')) return answer('insert',[['posted']]);
    if (/^(?:WITH\s+queued\s+AS\s*\(\s*)?INSERT\s+INTO\s+job_queue\s*\(/.test(s)) {
      const payload = values.find((v):v is string => typeof v === 'string' && v.includes('"employeeId"'));
      const id = payload ? JSON.parse(payload).employeeId : 'defty';
      jobs.push(id);
      return answer('enqueue-'+id);
    }
    if (s.includes('from "messages"')) return answer('project',[['posted']]);
    assert.fail('Unclassified statement '+s.slice(0,80));
  });
  const totals = {human:[9],guest:[9],defty:[11],employee:[13],mixed:[19,20],'mixed-human':[15,19],group:[14,19],
    removed:[14,19],restored:[16,21]};
  for (const scenario of Object.keys(totals) as Array<keyof typeof totals>) {
    kind = scenario;
    for (prepared of (totals[scenario].length === 2 ? [false,true] : [false])) {
      trace.length = jobs.length = 0;
      const groupOnly = ['group','removed','restored'].includes(kind);
      const content = (kind.startsWith('mixed') || groupOnly ? '@crew ' : '') +
        (groupOnly ? 'hello' : kind === 'defty' ? '<@a|Defty>' : '<@a|Alice>');
      const result = await humanSendMessage({space_id:'room',content},kind === 'guest' ? {...ctx,role:'guest'} : ctx);
      assert.equal(result.isError,false,result.content[0]!.text);
      console.log('TRACE',kind,prepared?'prepared':'empty',trace.length,trace.join(' '));
      assert.deepEqual(jobs,[...(kind === 'employee' || kind === 'mixed' ? ['ea'] : ['defty','restored'].includes(kind) ? ['defty'] : []),
        ...(prepared ? ['eb'] : [])]);
      assert.equal(trace.includes('employees'),kind.startsWith('mixed') || groupOnly);
      assert.equal(trace.length,totals[scenario][Number(prepared)]);
      assert.equal(trace.filter(s => s === 'T1').length,1);
    }
  }
});

test('group-only and overlapping mentions wake each eligible private employee once', async t => {
  let active = false;
  const queued: string[] = [];
  const candidates: string[][] = [];
  let scale = 0, statements = 0, direct = false, empty = false;
  const roster = () => Array.from({length:scale},(_,i) => ['employee-'+i,'user-'+i]);
  t.mock.method(db,'transaction',async (fn: (tx:typeof db) => Promise<unknown>) => {
    active = true;
    try { return await fn(db); } finally { active = false; }
  });
  t.mock.method(pg.Pool.prototype,'query',async (q:{text:string}, values:unknown[]) => {
    const s = q.text.trim();
    statements++;
    if (s.includes("set_config('lock_timeout'")) return {rows:[]};
    if (s.includes('join "mcp_tokens"')) return {rows:[[ctx.scopes]]};
    if (!active) {
      if (s.includes('from "agent_employees"') && s.includes('join "users"')) {
        return {rows:scale ? roster().map(([name,id]) => [id,name,name]) : [['a','Alice','alice'],['b','Bob','bob']]};
      }
      if (scale && s.includes('from "user_groups"')) return {rows:roster().map(([,id]) => [id])};
      if (scale && s.includes('from "space_members"') && !s.includes('join "spaces"')) return {rows:roster().map(([,id]) => [id])};
      if (scale && s.includes('from "agent_employees"') && !s.includes('join "users"')) return {rows:roster()};
      if (s.includes('from "spaces"') && s.includes('app_private_defty_seals')) return {rows:[[false,direct?'dm':'private',false,'author',direct?'a':null,false]]};
      if ((direct || empty) && s.includes('from "agent_employees"')) return {rows:[]};
      if (s.includes('from "space_members"')) return {rows:s.includes('join "spaces"') ? [[false,'private',false]] : [['a'],['b']]};
      if (s.includes('from "spaces"')) return {rows:[['private']]};
      if (s.includes('from "user_groups"')) return {rows:[['a'],['b'],['outsider']]};
      if (s.includes('from "agent_employees"') && !s.includes('join "users"')) return {rows:[['ea','a'],['eb','b'],['ex','outsider']]};
      return {rows:[]};
    }
    if (s.includes('from "users"') || s.includes('from "org_members"')) return {rows:scale ? roster().map(([,id])=>[id]) : [['a'],['b']]};
    if (s.includes('from "agent_employees"')) {
      assert.ok(s.includes('for share'));
      if (direct) return {rows:[['ea']]};
      if (empty) {
        assert.ok(values.includes('a'));
        assert.ok(!values.includes('eb'));
        return {rows:[['ea','a']]};
      }
      if (scale) return {rows:roster().filter(([id]) => values.includes(id))};
      candidates.push(values.filter((v): v is string => typeof v === 'string' && ['ea','eb','ex'].includes(v)));
      return {rows:[['ea','a'],['eb','b']]};
    }
    if (s.includes('from "space_members"')) {
      assert.match(s,/for key share.*nowait/i);
      return {rows:scale ? roster().map(([,id])=>[id]) : [['a']]};
    }
    if (s.includes('from "spaces"') && s.includes('for update')) return {rows:[['room',direct?'dm':'private']]};
    if (s.includes('from "spaces"') && s.includes('for share')) {
      if (direct) {
        assert.match(s,/disabled_tools/);
        assert.match(s,/runtime_kind/);
        assert.ok(values.includes('a'));
        return {rows:[['room',['ea'],[],null]]};
      }
      return {rows:[['room',[],scale ? roster().map(([,id]) => id) : ['a','b'],null]]};
    }
    if (s.startsWith('insert into "messages"') || s.includes('from "messages"')) return {rows:[['posted']]};
    if (s.startsWith('SELECT om.role')) return {rows:[]};
    if (s.includes('INSERT INTO job_queue')) {
      const payload = values.find((v): v is string => typeof v === 'string' && v.includes('"employeeId"'));
      queued.push(JSON.parse(payload!).employeeId);
      return {rows:[]};
    }
    assert.fail('Unexpected publication statement');
  });
  for (const content of ['@crew hello','@crew <@a|Alice> hello']) {
    const result = await humanSendMessage({space_id:'room',content},ctx);
    assert.equal(result.isError,false,result.content[0]!.text);
    assert.deepEqual(queued.splice(0),['ea']);
    assert.deepEqual(candidates.shift(),['ea','eb']);
  }
  for (scale of [1,20,50]) {
    statements = 0;
    const result = await humanSendMessage({space_id:'room',content:'@crew hello'},ctx);
    assert.equal(result.isError,false);
    assert.deepEqual(queued.splice(0),roster().map(([id]) => id));
    console.log('private group recipients',scale,'statements',statements);
    assert.equal(statements,18+scale);
  }
  scale = 0;
  empty = true;
  for (const content of ['@crew hello','@crew <@a|Alice> hello','<@a|Alice> hello']) {
    const restored = await humanSendMessage({space_id:'room',content},ctx);
    assert.equal(restored.isError,false);
    assert.deepEqual(queued.splice(0),content.includes('<@a|') ? ['ea'] : []);
  }
  direct = true;
  statements = 0;
  const result = await humanSendMessage({space_id:'room',content:'hello'},ctx);
  assert.equal(result.isError,false,result.content[0]!.text);
  assert.deepEqual(queued,['ea']);
  console.log('direct locked wake statements',statements);
});

function assertMembershipRead(text:string, values:unknown[], caller:HumanToolContext) {
  assert.equal(text, 'select "id", "role" from "org_members" where ("org_members"."org_id" = $1 and ' +
    '"org_members"."user_id" = $2 and "org_members"."is_active" = $3) limit $4');
  assert.deepEqual(values,[caller.org_id,caller.user_id,true,1]);
}

// Exercise Drizzle's transaction boundaries, receipt host and live projection.
// The pool is separate from the simulated client, even while a transaction runs.
function fixture(t: TestContext, tool: string, viewer = ctx, request: Record<string,unknown> & {idempotency_key:string} = args) {
  const {idempotency_key, ...payload} = request;
  const intent = mcpIntent(secret, writeScope(tool, idempotency_key, viewer), payload);
  const events:string[] = [];
  const outside:{text:string;values:unknown[]}[] = [];
  let expectedCaller:HumanToolContext | undefined;
  let active = true;
  const state = {busy:false, revoked:false, hidden:false, statements:[] as string[], projections:0, params:[] as unknown[],
    async check<T>(count:number, outcome:'success'|'rollback'|'hidden'|'lost', send:()=>Promise<T>, caller = viewer) {
      const start = state.statements.length;
      active = outcome !== 'lost';
      const recheck = outcome !== 'success';
      expectedCaller = recheck ? caller : undefined;
      const result = await send();
      expectedCaller = undefined;
      // Check outside the error mapper so a rejected mock cannot masquerade as UNKNOWN_COMPLETION.
      const steps = Array<string>(count).fill('tx');
      if (state.setupFailure || state.lockError) steps[count-1] = 'interrupted';
      assert.deepEqual(events,['begin',...steps,
        outcome === 'rollback' || outcome === 'lost' ? 'rollback' : 'commit','release',...(recheck ? ['pool'] : [])]);
      assert.equal(outside.length,Number(recheck));
      if (recheck) assertMembershipRead(outside[0]!.text,outside[0]!.values,caller);
      const transaction = state.statements.slice(start);
      assert.equal(transaction.length,count);
      const total = transaction.length + outside.length;
      assert.equal(total,count+Number(recheck));
      console.log('RECEIPT',tool,viewer.principal_kind,outcome,'tx',transaction.length,'pool',outside.length,'total',total);
      assertTimeoutSetup(transaction[0]!);
      for (const statement of transaction) {
        assert.match(statement,/^select\b/i);
        assert.doesNotMatch(statement,/\b(insert|delete|merge|truncate)\b|\bupdate\s+(?!of\b)/i);
      }
      events.length = outside.length = 0;
      active = true;
      return result;
    },
    setupFailure:false,lockError:'',expired:false,expiredAtAuthorization:false,roomType:'user_id' in request ? 'dm' : 'public'};
  t.mock.method(pg.Pool.prototype,'query',async (q:{text:string},values:unknown[]) => {
    const previous = events.at(-1);
    events.push('pool');
    outside.push({text:q.text,values});
    assert.ok(expectedCaller);
    assert.equal(previous,'release');
    assertMembershipRead(q.text,values,expectedCaller);
    return {rows:active ? [['membership',viewer.role]] : []};
  });
  function interrupt(code:string): never {
    events[events.length-1] = 'interrupted';
    throw Object.assign(new Error('interrupted'),{code});
  }
  async function query(q: {text:string}, values: unknown[] = []) {
    const sql = q.text.trim();
    if (['begin','rollback','commit'].includes(sql)) {
      events.push(sql);
      return {rows:[]};
    }
    events.push('tx');
    state.statements.push(sql);
    if (sql.includes("set_config('lock_timeout'")) {
      assertTimeoutSetup(sql);
      if (state.setupFailure) interrupt('57014');
      return {rows:[]};
    }
    if (sql.includes('clock_timestamp()')) {
      assert.match(sql,/clock_timestamp\(\) AT TIME ZONE 'UTC'/);
      const locked = state.statements.findLastIndex(s => s.includes('for update')) >
        state.statements.findLastIndex(s => s.includes("set_config('lock_timeout'"));
      return {rows:(locked ? state.expired : state.expiredAtAuthorization) ? [] : [{live:true}]};
    }
    if (sql.includes('from "users"') || sql.includes('from "agent_employees"')) return {rows:[['peer']]};
    if (sql.includes('for update') && sql.includes('from "spaces"')) return {rows:[['room',state.roomType]]};
    if (sql.includes('pg_try_advisory_xact_lock')) return {rows:[{acquired:!state.busy}]};
    if (sql.includes('from "org_members"')) return {rows:[[viewer.role]]};
    if (sql.includes('from "mcp_tokens"')) return {rows:state.revoked ? [] : [[viewer.scopes]]};
    if (sql.includes('from "oauth_access_tokens"')) {
      return {rows:state.revoked ? [] : [[viewer.scopes, viewer.scopes, new Date(Date.now()+60000)]]};
    }
    if (sql.includes('from "native_create_requests"')) {
      return {rows:values.includes(intent.id) ? [[intent.id, intent.org_id, intent.user_id, intent.operation,
        intent.request_hash, 'posted', new Date().toISOString()]] : []};
    }
    if (sql.includes('from "messages"')) {
      if (state.lockError) interrupt(state.lockError);
      state.params = values;
      state.projections++;
      return {rows:state.hidden ? [] : [['posted']]};
    }
    events.push('unexpected');
    assert.fail('Unexpected statement');
  }
  const client = {query,release(){events.push('release');}};
  Object.defineProperty(db.$client,'connect',{configurable:true,value:async()=>client});
  t.after(() => {
    Reflect.deleteProperty(db.$client,'connect');
    assert.deepEqual(outside,[]);
  });
  return state;
}

for (const [tool, call] of operations) {
  test(tool + ' stops at failed receipt setup or at unknown compatibility after authorized lookup',async t => {
    const state = fixture(t,tool);
    state.setupFailure = true;
    assert.match((await state.check(1,'rollback',()=>call(args,ctx))).content[0]!.text,/UNKNOWN_COMPLETION/);
    assert.equal(state.statements.length,1);
    assertTimeoutSetup(state.statements[0]!);
    state.statements.length = 0;
    state.setupFailure = false;
    const missing = () => call({...args,idempotency_key:'missing'},ctx);
    assert.match((await state.check(5,'rollback',missing)).content[0]!.text,/UNKNOWN_COMPLETION/);
    assert.equal(state.statements.length,5);
    assertTimeoutSetup(state.statements[0]!);
    assert.match(state.statements[1]!,/pg_try_advisory_xact_lock/);
    assert.match(state.statements[2]!,/from "org_members"/);
    assert.match(state.statements[3]!,/from "mcp_tokens"/);
    assert.match(state.statements[4]!,/from "native_create_requests"/);
    const lost = await state.check(5,'lost',missing);
    assert.equal(lost.content[0]!.text,'Workspace membership required');
    assert.equal(wasReplayed(lost),false);
    assert.equal(state.projections,0);
  });

  test(tool + ' withholds replay on projection contention and rechecks the thread', async t => {
    const request = {...args,parent_id:'anchor'};
    const state = fixture(t,tool,ctx,request);
    const replay = () => call(request,ctx);
    for (const code of ['55P03','40P01','40001','57014']) {
      state.lockError = code;
      const refused = await state.check(7,'rollback',replay);
      assert.match(refused.content[0]!.text,/UNKNOWN_COMPLETION/);
      assert.equal(state.statements.at(-1)?.includes('from "messages"'),true);
      assert.equal(wasReplayed(refused),false);
    }
    state.lockError = 'XX000';
    assert.match((await state.check(7,'rollback',replay)).content[0]!.text,/UNKNOWN_COMPLETION/);
    state.lockError = '';
    assert.ok(wasReplayed(await state.check(7,'success',replay)));
    const projection = state.statements.at(-1)!;
    assert.match(projection,/anchor\.parent_id|WITH RECURSIVE/i);
    assert.match(projection,/FOR KEY SHARE/i);
    assert.match(projection,/for share of "messages" nowait/i);
    for (const type of ['dm','agent_conversation']) {
      state.roomType = type;
      state.lockError = '55P03';
      assert.match((await state.check(7,'rollback',replay)).content[0]!.text,/UNKNOWN_COMPLETION/);
      state.lockError = '';
      assert.match((await state.check(7,'rollback',replay)).content[0]!.text,/UNKNOWN_COMPLETION/);
      state.hidden = true;
      assert.doesNotMatch((await state.check(7,'hidden',replay)).content[0]!.text,/UNKNOWN_COMPLETION|posted/);
      state.hidden = false;
    }
  });

  test(tool + ' rejects a reply whose root was deleted before Defty setup', async t => {
    const seen: string[] = [];
    t.mock.method(pg.Pool.prototype,'query',async (q:{text:string}) => {
      const s = q.text.trim();
      seen.push(s);
      if (s.includes('join "mcp_tokens"')) return {rows:[[ctx.scopes]]};
      if (s.includes('from "spaces"')) return {rows:[[false,'private',false,'author',null,false]]};
      if (s.includes('WITH RECURSIVE')) return {rows:s.includes('is_deleted') ? [] : [{id:'gone'}]};
      if (s.includes('from "messages"')) return {rows:[['anchor','room']]};
      return {rows:[]};
    });
    const result = await call({space_id:'room',parent_id:'anchor',content:'@defty help'},ctx);
    assert.equal(result.isError,true);
    assert.ok(seen.some(s => s.includes('WITH RECURSIVE') && s.includes('is_deleted')));
    assert.ok(!seen.some(s => /^(insert|update|delete)|from "users" where/i.test(s)));
  });

  test(tool + ' returns a live write-only reference and preserves replay accounting', async t => {
    const state = fixture(t, tool);
    const result = await state.check(7,'success',()=>call(args,ctx));
    assert.equal(result.isError, false, result.content[0]!.text);
    assert.equal(wasReplayed(result), true);
    assert.deepEqual(JSON.parse(result.content[0]!.text), {id:'posted'});
    const projection = state.statements.at(-1)!;
    assert.doesNotMatch(projection, /"content"/);
    for (const check of ['"messages"."user_id"', 'space_members', 'is_deleted', 'is_archived', 'app_private_defty_seals']) {
      assert.ok(projection.includes(check), check);
    }
    console.log(tool, 'write-only replay statements', state.statements.length);
    assert.equal(state.statements.length,7);
    assertTimeoutSetup(state.statements[0]!);
    state.hidden = true;
    const hidden = await state.check(7,'hidden',()=>call(args,ctx));
    assert.equal(hidden.isError, true);
    assert.doesNotMatch(hidden.content[0]!.text, /posted|Hello/);
    assert.equal(state.projections, 2);
  });

  test(tool + ' checks live authority on contention and never guesses historical absence', async t => {
    const state = fixture(t, tool);
    state.busy = true;
    assert.match((await state.check(4,'rollback',()=>call(args,ctx))).content[0]!.text, /INTENT_BUSY/);
    const lost = await state.check(4,'lost',()=>call(args,ctx));
    assert.equal(lost.content[0]!.text,'Workspace membership required');
    state.revoked = true;
    assert.match((await state.check(4,'rollback',()=>call(args,ctx))).content[0]!.text, /FORBIDDEN/);
    state.busy = state.revoked = false;
    for (const change of [{content:'hello'}, {space_id:'other'}, {parent_id:'reply'}]) {
      assert.match((await state.check(5,'rollback',()=>call({...args,...change},ctx))).content[0]!.text, /IDEMPOTENCY_CONFLICT/);
    }
    for (const change of [{token_id:'new'}, {user_id:'new'}, {org_id:'new'}]) {
      const caller = {...ctx,...change};
      assert.match((await state.check(5,'rollback',()=>call(args,caller),caller)).content[0]!.text, /UNKNOWN_COMPLETION/);
    }
    assert.equal(state.projections, 0);
    assertTimeoutSetup(state.statements[0]!);
    assert.ok(state.statements.every(s => !/^(insert|update|delete)|oauth_audit_events/i.test(s)));
  });

  for (const active of [true,false]) test(tool + ' requires a credential even without a retry key, active=' + active, async t => {
    const transaction = t.mock.method(db,'transaction',async () => assert.fail('unexpected transaction'));
    const queries = t.mock.method(pg.Pool.prototype, 'query', async (q:{text:string},values:unknown[]) => {
      assertMembershipRead(q.text,values,ctx);
      return {rows:active ? [['membership',ctx.role]] : []};
    });
    const result = await call({space_id:'room',content:'hello'}, {...ctx,token_id:undefined});
    assert.equal(result.isError,true);
    assert.equal(result.content[0]!.text,active ? 'FORBIDDEN: Invalid connection' : 'Workspace membership required');
    assert.equal(wasReplayed(result),false);
    assert.equal(queries.mock.callCount(),1);
    assert.equal(transaction.mock.callCount(),0);
  });
}

test('only an access refresh on the same grant retains the receipt', async t => {
  const oauth: HumanToolContext = {...ctx,principal_kind:'oauth',client_id:'client',grant_id:'grant'};
  const state = fixture(t, 'send_message', oauth);
  const result = await state.check(9,'success',()=>humanSendMessage(args, {...oauth,token_id:'refreshed'}));
  assert.equal(wasReplayed(result), true);
  const setup = state.statements.filter(s => s.includes('set_config'));
  assert.equal(setup.length,1);
  assert.equal(setup[0],state.statements[0]);
  assert.doesNotMatch(setup[0]!,/oauth|clock_timestamp/);
  assert.equal(state.statements.filter(s => s.includes('clock_timestamp()')).length,2);
  console.log('OAuth replay statements',state.statements.length);
  assert.equal(state.statements.length,9);
  for (const change of [{client_id:'other'}, {grant_id:'other'}]) {
    assert.match((await state.check(6,'rollback',()=>humanSendMessage(args, {...oauth,...change}))).content[0]!.text, /UNKNOWN_COMPLETION/);
  }
  state.revoked = true;
  assert.match((await state.check(4,'rollback',()=>humanSendMessage(args,oauth))).content[0]!.text, /FORBIDDEN/);
  assert.equal(state.projections, 1);
});

test('OAuth expiry after platform authorization suppresses even a busy key',async t => {
  const oauth:HumanToolContext = {...ctx,principal_kind:'oauth',client_id:'client',grant_id:'grant'};
  const state = fixture(t,'send_message',oauth);
  state.busy = state.expiredAtAuthorization = true;
  assert.match((await state.check(5,'rollback',()=>humanSendMessage(args,oauth))).content[0]!.text,/FORBIDDEN/);
  assert.match(state.statements.at(-1)!,/clock_timestamp\(\)/);
  assert.equal(state.projections,0);
});

test('an OAuth credential expiring during a room wait cannot disclose a receipt',async t => {
  const oauth: HumanToolContext = {...ctx,principal_kind:'oauth',client_id:'client',grant_id:'grant'};
  const state = fixture(t,'send_message',oauth);
  state.expired = true;
  const result = await state.check(9,'rollback',()=>humanSendMessage(args,oauth));
  assert.match(result.content[0]!.text,/FORBIDDEN/);
  assert.doesNotMatch(result.content[0]!.text,/posted/);
  assert.ok(state.statements.findLastIndex(s => s.includes('clock_timestamp()')) >
    state.statements.findIndex(s => s.includes('for update')));
  for (const room of ['private','dm','agent_conversation']) {
    state.roomType = room;
    state.lockError = '55P03';
    const failed = await state.check(8,'rollback',()=>humanSendMessage(args,oauth));
    assert.match(failed.content[0]!.text,/UNKNOWN_COMPLETION/);
    assert.doesNotMatch(failed.content[0]!.text,/INTENT_BUSY|posted/);
    assert.ok(state.statements.at(-1)?.includes('from "messages"'));
  }
});

test('named direct destinations and wider agent rooms require explicit audience confirmation before setup',async t => {
  let type = 'dm', wide = false;
  const seen:string[] = [];
  t.mock.method(pg.Pool.prototype,'query',async(q:{text:string}) => {
    seen.push(q.text);
    if (q.text.includes('join "mcp_tokens"')) return {rows:[[ctx.scopes]]};
    if (q.text.includes('FROM spaces s')) return {rows:[{id:'room',name:'Robin',type,description:null}]};
    if (q.text.includes('from "spaces"')) return {rows:[[false,'agent_conversation',false,'author','replacement',wide]]};
    assert.fail('setup attempted');
  });
  for (type of ['dm','agent_conversation','private']) {
    const result = await humanSendMessage({space_name:'Robin',content:'@defty hi'},ctx);
    assert.match(result.content[0]!.text,/user_id/);
    assert.doesNotMatch(result.content[0]!.text,/replacement/);
  }
  wide = true;
  const result = await humanMessagePost({space_id:'room',content:'@defty hi'},ctx);
  assert.match(result.content[0]!.text,/Web/);
  assert.ok(!seen.some(s => /^insert/i.test(s)));
});

test('a roster label cannot authorize a named group DM even if the type changed',async t => {
  let selected = 'group_dm', current = 'private';
  t.mock.method(pg.Pool.prototype,'query',async(q:{text:string}) => {
    if (q.text.includes('join "mcp_tokens"')) return {rows:[[ctx.scopes]]};
    if (q.text.includes('FROM spaces s')) return {rows:[{id:'room',type:selected,name:'Alice and Bob',description:null}]};
    if (q.text.includes('from "spaces"')) return {rows:[[false,current,false,'author',null,false]]};
    assert.fail('unexpected preparation');
  });
  for ([selected,current] of [['group_dm','private'],['private','group_dm'],['group_dm','group_dm']]) {
    const result = await humanSendMessage({space_name:'Alice and Bob',content:'@defty hello'},ctx);
    assert.match(result.content[0]!.text,/space_id/);
    assert.doesNotMatch(result.content[0]!.text,/Alice|Bob/);
  }
});

test('send rejects contradictory or malformed destinations before setup',async t => {
  const seen:string[] = [];
  t.mock.method(pg.Pool.prototype,'query',async(q:{text:string}) => {
    seen.push(q.text);
    if (q.text.includes('join "mcp_tokens"')) return {rows:[[ctx.scopes]]};
    if (q.text.includes('from "messages"')) return {rows:[['anchor','other']]};
    return {rows:[]};
  });
  for (const fields of [{target:'bad'}, {target:{name:1}}, {target:{email:1}}, {space_name:42}, {person_name:[]},
    {space_id:'room',target:{space_name:'other'}},{user_id:'peer',email:'other@example.invalid'},
    {user_id:'peer',target:{name:'Other'}},{email:'other@example.invalid',person_name:'Peer'},
    {space_id:'room',target:{space_id:'other'}},{space_id:'room',user_id:'peer'}, {thread_id:'a',parent_id:'b'}]) {
    const result = await humanSendMessage({...fields,content:'@defty help'} as Parameters<typeof humanSendMessage>[0],ctx);
    assert.match(result.content[0]!.text,/VALIDATION_ERROR/);
  }
  assert.deepEqual(seen,[]);
  const mismatch = await humanSendMessage({space_id:'room',thread_id:'anchor',content:'@defty help'},ctx);
  assert.equal(mismatch.isError,true);
  assert.ok(!seen.some(s => /^(insert|update|delete)|from "users" where/i.test(s)));
});

test('person retries use the original payload hash and a trimmed nested recipient', async t => {
  const request = {user_id:'  ',target:{user_id:' peer '},content:'Hello',idempotency_key:'once'};
  const state = fixture(t,'send_message',ctx,request);
  const replay = await state.check(10,'success',()=>humanSendMessage(request,ctx));
  assert.equal(wasReplayed(replay),true);
  assert.ok(state.params.includes('peer'));
  assert.ok(state.statements.at(-2)?.includes('for update'));
  const order = ['from "users"','from "org_members"','from "agent_employees"','for update'];
  let previous = -1;
  for (const fragment of order) {
    previous = state.statements.findIndex((s,i) => i > previous && s.includes(fragment));
    assert.ok(previous >= 0,fragment);
  }
  assert.match((await state.check(5,'rollback',()=>humanSendMessage({...request,user_id:'peer'},ctx))).content[0]!.text,/IDEMPOTENCY_CONFLICT/);
});

test('unknown roles never get more than a guest receipt', async t => {
  const viewer = {...ctx,role:'future' as HumanToolContext['role']};
  fixture(t,'send_message',viewer);
  assert.equal(JSON.parse((await humanSendMessage(args,viewer)).content[0]!.text).status,'already_completed');
});

test('invalid destinations and excess references cause no membership or message writes', async t => {
  const seen: string[] = [];
  t.mock.method(pg.Pool.prototype,'query',async (q:{text:string}) => {
    seen.push(q.text);
    if (q.text.includes('join "mcp_tokens"')) return {rows:[[ctx.scopes]]};
    return {rows:[]};
  });
  for (const target of [{space_id:'hidden'}, {thread_id:'gone'}, {user_id:'gone'}, {space_id:42,user_id:'peer'}]) {
    assert.equal((await humanSendMessage({target,content:'@defty hello'},ctx)).isError,true);
  }
  assert.ok(!seen.some(s => /^(insert|update|delete)|from "users" where "users"\."email" = /i.test(s.trim())));
  const prior = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  try {
    const content = Array.from({length:101},(_,i) => '[[deft:person:person-'+i+']]').join(' ');
    for (const [,call] of operations) {
      const refusal = await call({space_id:'room',content},ctx);
      assert.match(refusal.content[0]!.text,/VALIDATION_ERROR: Too many native references/);
    }
  } finally {
    if (prior === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
    else process.env.DEFT_NATIVE_MENTIONS_ENABLED = prior;
  }
});

test('a guest sees only confirmed completion and still sees an input conflict', async t => {
  const guest: HumanToolContext = {...ctx,role:'guest',scopes:['read:messages','write:messages']};
  const state = fixture(t,'send_message',guest);
  const replay = await state.check(7,'success',()=>humanSendMessage(args,guest));
  assert.equal(wasReplayed(replay),true);
  assert.equal(JSON.parse(replay.content[0]!.text).status,'already_completed');
  assert.doesNotMatch(replay.content[0]!.text,/posted|Hello|room/);
  const conflict = await state.check(5,'rollback',()=>humanSendMessage({...args,content:'different'},guest));
  assert.match(conflict.content[0]!.text,/IDEMPOTENCY_CONFLICT/);
  assert.equal(wasReplayed(conflict),false);
  const lost = await state.check(5,'lost',()=>humanSendMessage({...args,content:'different'},guest));
  assert.equal(lost.content[0]!.text,'Workspace membership required');
  assert.equal(wasReplayed(lost),false);
  assert.equal(state.projections,1);
});

for (const [name, call] of operations) {
  test(name + ' commits independent sends and rechecks authority after preparation', async t => {
    let active = false, revoked = false, left = false, loseAck = false, changed = false, sealed = false;
    const statements: string[] = [];
    const committed: string[] = [];
    let next: string | undefined, lockError = '', interrupt = '';
    t.mock.method(db,'transaction',async (fn: (tx:typeof db) => Promise<unknown>) => {
      assert.equal(active,false);
      active = true;
      next = undefined;
      try {
        const result = await fn(db);
        if (next) committed.push(next);
        if (loseAck) throw new Error('lost commit response');
        return result;
      } finally { active = false; }
    });
    t.mock.method(pg.Pool.prototype,'query',async (q:{text:string}) => {
      const sql = q.text.trim();
      statements.push(sql);
      if (active && interrupt && sql.includes(interrupt)) throw Object.assign(new Error('blocked'),{code:'55P03'});
      if (sql.includes("set_config('lock_timeout'")) return {rows:[]};
      if (sql.includes('from "users"') && sql.includes('for share')) return {rows:[['author']]};
      if (sql.includes('join "oauth_access_tokens"')) {
        assert.match(sql,/clock_timestamp\(\) AT TIME ZONE 'UTC'/);
        return {rows:[[ctx.scopes,ctx.scopes]]};
      }
      if (sql.includes('FROM oauth_access_tokens')) {
        assert.match(sql,/clock_timestamp\(\) AT TIME ZONE 'UTC'/);
        return {rows:[]};
      }
      if (sql.includes('join "mcp_tokens"')) {
        assert.equal(sql.includes('for share'),active);
        return {rows:active && revoked ? [] : [[ctx.scopes]]};
      }
      if (!active) {
        if (sql.includes('from "space_members"')) return {rows:[[false,'public',false]]};
        if (sql.includes('from "spaces"') && sql.includes('app_private_defty_seals')) return {rows:[[false,'public',false,'author',null,false]]};
        if (sql.includes('from "spaces"')) return {rows:[['public']]};
        if (sql.includes('app_private_defty_seals') || sql.includes('from "agent_employees"')) return {rows:[]};
      }
      if (active && sql.includes('from "spaces"') && sql.includes('for update')) return {rows:[['room',changed ? 'private' : 'public']]};
      if (active && sql.includes('from "spaces"') && sql.includes('for share')) {
        if (lockError) throw Object.assign(new Error('interrupted'),{code:lockError});
        return {rows:left || (sealed && sql.includes('app_private_defty_seals')) ? [] : [name === 'message_post' ? ['room',[],[],null,true] : ['room',[],[],null]]};
      }
      if (active && sql.startsWith('insert into "messages"')) {
        next = 'message-' + (committed.length+1);
        return {rows:[[next]]};
      }
      if (active && sql.startsWith('SELECT om.role')) return {rows:[]};
      if (active && sql.includes('from "messages"')) return {rows:[[next]]};
      assert.fail('Unexpected statement');
    });
    const send = () => call({space_id:'room',content:'Hello'},ctx);
    const first = await send();
    assert.deepEqual(JSON.parse(first.content[0]!.text),{id:'message-1'});
    console.log(name,'plain unkeyed statements',statements.length);
    assert.equal(statements.length,8);
    const setup = statements.filter(s => s.includes('set_config'));
    assert.equal(setup.length,1);
    assertTimeoutSetup(setup[0]!);
    assert.equal(statements.indexOf(setup[0]!),2);
    for (interrupt of ['set_config','join "mcp_tokens"']) {
      const failed = await send();
      assert.match(failed.content[0]!.text,/CANCELLED: .*No message was posted/);
      assert.ok(statements.at(-1)!.includes(interrupt));
    }
    interrupt = '';
    const lock = statements.findIndex(s => s.includes('for update'));
    assert.ok(lock >= 0);
    assert.ok(statements.slice(lock+1).some(s => s.includes('app_private_defty_seals') && s.includes('for share')));
    assert.deepEqual(JSON.parse((await send()).content[0]!.text),{id:'message-2'});
    revoked = true;
    assert.match((await send()).content[0]!.text,/FORBIDDEN/);
    revoked = false;
    left = true;
    assert.match((await send()).content[0]!.text,/FORBIDDEN/);
    left = false;
    changed = true;
    assert.match((await send()).content[0]!.text,/FORBIDDEN/);
    changed = false;
    sealed = true;
    assert.match((await send()).content[0]!.text,/FORBIDDEN/);
    sealed = false;
    for (lockError of ['55P03','40P01','40001','57014']) {
      const failed = await send();
      assert.match(failed.content[0]!.text,lockError === '57014' ? /cancel/i : /contention/i);
      assert.doesNotMatch(failed.content[0]!.text,/destination changed|retry shortly|INTENT_BUSY/i);
    }
    lockError = '';
    loseAck = true;
    assert.match((await send()).content[0]!.text,/UNKNOWN_COMPLETION: .*Do not retry automatically/);
    assert.deepEqual(committed,['message-1','message-2','message-3']);
    loseAck = false;
    statements.length = 0;
    const expired = await call({space_id:'room',content:'Hello'},
      {...ctx,principal_kind:'oauth',client_id:'client',grant_id:'grant'});
    assert.match(expired.content[0]!.text,/FORBIDDEN/);
    assert.ok(statements.some(s => s.includes('for update')));
    assert.ok(!statements.some(s => s.startsWith('insert into "messages"')));
  });
}

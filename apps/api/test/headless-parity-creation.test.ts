import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { createHmac } from 'node:crypto';
import { env } from '../src/lib/env.js';
import { mcpIntent } from '../src/lib/mcp-intent.js';
import { writeScope, wasReplayed } from '../src/lib/mcp-tools/human/idempotency.js';
import { getTableColumns } from 'drizzle-orm';
import { messages, notifications, tasks } from '@deft/db/schema';
import { db } from '../src/lib/db.js';
import { humanTaskCreate, humanTaskSavedViewCreate, humanCommentOnTask, withActiveReplay } from '../src/lib/mcp-tools/human/domains/tasks.js';
import { humanSendMessage } from '../src/lib/mcp-tools/human/domains/chat.js';
import { docsTools, humanNoteCreate, humanNoteUpdate } from '../src/lib/mcp-tools/human/domains/docs.js';
import { humanInboxMarkAllRead, humanInboxMarkRead } from '../src/lib/mcp-tools/human/domains/triage.js';
import { textResult } from '../src/lib/mcp-tools/types.js';

const writer = {org_id: 'org', user_id: 'writer', role: 'member' as const, scopes: ['write:tasks']};
const input = {title: 'Parent', project_id: 'project', assignee_id: 'person', subtasks: [{title: 'Child'}], idempotency_key: 'bundle'};

const personal = {...writer, principal_kind:'human' as const, token_id:'personal-test'};
const secret = createHmac('sha256', env.JWT_SECRET).update('workspace-receipts-v1').digest();

function reference(t: import('node:test').TestContext, name:string, args:Record<string,unknown>, id:string) {
  const {idempotency_key, ...payload} = args;
  assert.ok(typeof idempotency_key === 'string');
  const proof = {...mcpIntent(secret, writeScope(name,idempotency_key,personal),payload), resource_id:id};
  const state = {proof, present:false, revoked:false, poison:false, hidden:false, reads:0, lookups:0};
  const unexpected:string[] = [];
  const query = async ({text}: {text:string}, values:unknown[] = []) => {
    const sql = text.trim();
    if (/^(begin|commit|rollback)$/i.test(sql) || sql.includes("set_config('lock_timeout'")) return {rows:[]};
    if (sql.includes('pg_try_advisory_xact_lock')) return {rows:[{acquired:true}]};
    if (sql.includes('from "org_members"') && sql.includes('for share')) {
      assert.match(sql,/is_active/);
      return {rows:[['member']]};
    }
    if (sql.includes('from "mcp_tokens"')) {
      assert.match(sql,/revoked_at" is null.*for share/s);
      assert.ok(values.includes(personal.token_id) && values.includes(personal.org_id) && values.includes(personal.user_id));
      return {rows:state.revoked ? [] : [[['write:tasks','read:tasks','write:workspace']]]};
    }
    if (sql.includes('from "native_create_requests"')) {
      state.lookups++;
      assert.deepEqual(values.slice(0,4),[proof.id,proof.org_id,proof.user_id,proof.operation]);
      return {rows:state.present ? [[proof.id,proof.org_id,proof.user_id,proof.operation,
        state.poison ? 'not JSON' : proof.request_hash,proof.resource_id,'2026-01-01 00:00:00']] : []};
    }
    if (name === 'task_create' && sql.startsWith('SELECT t.id FROM tasks')) {
      assert.match(sql,/JOIN projects.*FOR SHARE/s);
      assert.ok(values.includes(id));
      state.reads++;
      return {rows:state.hidden ? [] : [{id}]};
    }
    unexpected.push(sql);
    throw Error('Unexpected statement');
  };
  t.mock.method(db.$client,'connect',async()=>({query,release(){}}));
  t.after(()=>assert.deepEqual(unexpected,[]));
  return state;
}

test('task references require a verified intent, active token and current project visibility', async t => {
  const state = reference(t,'task_create',input,'parent');
  const send = () => humanTaskCreate(input,personal);
  assert.match((await humanTaskCreate(input,writer)).content[0]!.text,/^FORBIDDEN:/);
  assert.match((await send()).content[0]!.text,/^UNKNOWN_COMPLETION:/);
  state.present = state.poison = true;
  assert.match((await send()).content[0]!.text,/^UNKNOWN_COMPLETION:/);
  assert.equal(state.reads,0);
  state.poison = false;
  const current = await send();
  assert.ok(wasReplayed(current));
  assert.deepEqual(current,textResult({id:'parent'}));
  state.hidden = true;
  assert.match((await send()).content[0]!.text,/^NOT_FOUND:/);
  state.revoked = true;
  assert.match((await send()).content[0]!.text,/^FORBIDDEN:/);
  assert.equal(state.lookups,4);
  assert.equal(state.reads,2);
});

test('a private note reference cannot turn absent, poisoned or revoked proof into completion', async t => {
  const args = {note_id:'doc',idempotency_key:'noop'};
  const state = reference(t,'note_update',args,'doc');
  const send = () => humanNoteUpdate(args,{...personal,scopes:['write:workspace']});
  const refuse = async (code:string) => {
    const answer = await send();
    assert.equal(answer.isError,true);
    assert.equal(JSON.parse(answer.content[0]!.text).code,code);
    assert.doesNotMatch(answer.content[0]!.text,/Private|not JSON|updated|document_id/);
  };
  await refuse('UNKNOWN_COMPLETION');
  state.present = state.poison = true;
  await refuse('UNKNOWN_COMPLETION');
  state.poison = false;
  assert.deepEqual(await send(),textResult({updated:false}));
  state.revoked = true;
  await refuse('FORBIDDEN');
  assert.equal(state.lookups,3);
});

for (const canRead of [false, true]) {
  test('task creation and retry with task read access ' + canRead, async t => {
    let inserts = 0, activities = 0, dispatches = 0;
    const state = reference(t,'task_create',input,'parent');
    const transaction = t.mock.method(db, 'transaction', async (fn: (tx: typeof db) => Promise<unknown>) => fn(db));
    t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
      const sql = q.text.trim();

      if (sql.startsWith('select "id" from "users"')) {
        assert.match(sql,/is_active.*FOR SHARE/s);
        return {rows:[['person']]};
      }
      if (sql.startsWith('select "role" from "org_members"')) return {rows:[['member']]};
      if (sql.startsWith('select "id", "prefix", "name" from "projects"')) return {rows:[['project','PRJ','Project name']]};
      if (sql.startsWith('UPDATE projects')) return {rows: [{task_counter: 2}]};
      if (sql.startsWith('insert into "tasks"')) {
        const parent = ++inserts === 1;
        const row: Record<string, unknown> = {id: parent ? 'parent' : 'child', number: inserts,
          title: parent ? 'Parent' : 'Child', project_id: 'project', assignee_id: parent ? 'person' : null};
        return {rows: [Object.keys(getTableColumns(tasks)).map(key => row[key] ?? null)]};
      }
      if (sql.startsWith('insert into "task_activity"')) activities++;
      if (sql.startsWith('select "is_agent"')) dispatches++;
      if (sql.includes('from "users" left join "org_members"')) return {rows: [['member', 'human', false]]};
      if (sql.includes('FROM org_members om')) return {rows: [{id: 'person', name: 'Assignee', email: 'person@example.test'}]};
      if (sql.includes('from "org_members"')) return {rows: [['membership', 'member']]};
      if (sql.includes('from "projects"')) return {rows: [['project', 'Project name', 'PRJ']]};
      return {rows: []};
    });
    const ctx = canRead ? {...personal, scopes: ['write:tasks', 'read:tasks']} : personal;
    const {idempotency_key, ...fresh} = input;
    assert.equal(idempotency_key,'bundle');
    const first = await humanTaskCreate(fresh, ctx);
    transaction.mock.restore();
    assert.match((await humanTaskCreate(input,ctx)).content[0]!.text,/^UNKNOWN_COMPLETION:/);
    state.present = true;
    const again = await humanTaskCreate(input, ctx);
    assert.ok(wasReplayed(again));
    assert.equal(first.isError, false, first.content[0]!.text);
    assert.equal(transaction.mock.callCount(), 1);
    assert.deepEqual({inserts, activities, dispatches}, {inserts: 2, activities: 1, dispatches: 1});
    assert.deepEqual(JSON.parse(again.content[0]!.text), {id: 'parent'});
    const result = JSON.parse(first.content[0]!.text);
    if (!canRead) return assert.deepEqual(result, {id: 'parent'});
    assert.equal(result.project_name, 'Project name');
    assert.equal(result.assignee_email, 'person@example.test');
    assert.equal(result.assignee_name, 'Assignee');
    assert.equal(result.subtasks[0].title, 'Child');
  });
}

test('source refusals do not read message content or start a task write', async t => {
  const queries: string[] = [];
  const transaction = t.mock.method(db, 'transaction', async () => assert.fail('Unexpected mutation'));
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    queries.push(q.text);
    if (q.text.includes('from "projects"')) return {rows: [['project', 'Project', 'PRJ']]};
    if (q.text.includes('from "users" left join "org_members"')) return {rows: [['member', 'human', false]]};
    return {rows: []};
  });
  const args = {title: 'Task', project_id: 'project', assignee_name: 'Ambiguous', source_message_id: 'hidden'};
  const denied = await humanTaskCreate(args, writer);
  assert.equal(denied.isError, true);
  assert.match(denied.content[0]!.text, /read:messages/);
  assert.equal(queries.length, 0);
  for (const source_message_id of ['hidden', 'absent', 'inactive']) {
    queries.length = 0;
    const response = await humanTaskCreate({...args, source_message_id}, {...writer, scopes: ['write:tasks', 'read:messages']});
    assert.equal(response.isError, true);
    assert.equal(response.content[0]!.text, 'Source message not found or not visible');
    assert.ok(!queries.some(q => q.includes('from "projects"') || q.includes('from "users"') || q.includes('FROM org_members om')));
    const lookups = queries.filter(q => q.includes('from "messages"'));
    assert.equal(lookups.length, 1);
    assert.match(lookups[0]!, /live_reader\.is_active = true/);
    assert.match(lookups[0]!, /space_members/);
    assert.doesNotMatch(lookups[0]!, /"content"/);
    assert.ok(!queries.some(q => /^\s*(insert|update)/i.test(q)));
  }
  assert.equal(transaction.mock.callCount(), 0);
});

test('malformed stored text is refused without repeating the write', async t => {
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) =>
    ({rows: q.text.includes('client_id') ? [[{result: textResult('not JSON')}]] : [['member', 'human', false]]}));
  const result = await withActiveReplay('example', input, writer, async () => assert.fail('Unexpected mutation'));
  assert.equal(result.isError, true);
  assert.doesNotMatch(result.content[0]!.text, /not JSON/);
});

function delivery(t: import('node:test').TestContext, target:Record<string,string>, room='dm') {
  const viewer = {...writer,principal_kind:'oauth' as const,token_id:'access',client_id:'client',grant_id:'grant',
    scopes:['read:messages','write:messages']};
  const payload = {...target,content:'Hi'};
  const proof = mcpIntent(secret,writeScope('send_message','send',viewer),payload);
  const trace:string[] = [], unexpected:string[] = [];
  const state = {trace,legacy:{} as Record<string,unknown>,peer:true,expired:false,missing:false,malformed:false,archived:false,
    send:(change:Record<string,string>={})=>humanSendMessage({...payload,...change,idempotency_key:'send'},viewer)};
  const query = async ({text}: {text:string},values:unknown[]=[]) => {
    const sql = text.trim();
    trace.push(sql);
    if (/^(begin|commit|rollback)$/i.test(sql) || sql.includes("set_config('lock_timeout'")) return {rows:[]};
    if (sql.includes('pg_try_advisory_xact_lock')) return {rows:[{acquired:true}]};
    if (sql.startsWith('SELECT 1 FROM oauth_access_tokens')) {
      assert.match(sql,/clock_timestamp/);
      assert.ok(values.includes(viewer.token_id));
      return {rows:state.expired ? [] : [{ok:1}]};
    }
    if (sql.includes('from "oauth_access_tokens"')) {
      assert.match(sql,/inner join "oauth_grants".*revoked_at.*for share/s);
      assert.ok([viewer.token_id,viewer.client_id,viewer.grant_id].every(id=>values.includes(id)));
      return {rows:[[viewer.scopes,viewer.scopes,'2099-01-01 00:00:00']]};
    }
    if (sql.includes('from "native_create_requests"')) {
      assert.deepEqual(values.slice(0,4),[proof.id,proof.org_id,proof.user_id,proof.operation]);
      return {rows:state.missing ? [] : [[proof.id,proof.org_id,proof.user_id,proof.operation,
        state.malformed ? 'bad' : proof.request_hash,'sent','2026-01-01 00:00:00']]};
    }
    if (sql.includes('from "oauth_audit_events"')) return {rows:[[{result:textResult({
      id:'sent',target_kind:'dm',target_user_id:'person',target_user_name:'Old',target_user_email:'old@example.test',
      content:'Old',url:'/old',...state.legacy})}]]};
    if (sql.includes('from "spaces"') && sql.includes('for update')) {
      assert.match(sql,/is_archived.*FROM messages.*user_id.*NOT is_deleted/s);
      assert.ok(values.includes('sent') && values.includes('writer'));
      return {rows:state.archived ? [] : [['direct',room]]};
    }
    if (sql.includes('from "messages"')) {
      assert.match(sql,/"messages"."user_id" = /);
      assert.match(sql,/FROM space_members sm.*FOR KEY SHARE NOWAIT/s);
      if (target.user_id) {
        assert.match(sql,/count\(\*\).* = 2.*om.is_active.*agent_employees.*FOR SHARE OF u, om NOWAIT/s);
        assert.ok(values.includes(target.user_id));
        if (!state.peer || target.user_id !== 'person') return {rows:[]};
      } else if (room==='dm') {
        assert.doesNotMatch(sql,/"content"|json_build_object/);
        return {rows:[['sent']]};
      }
      const row:Record<string,unknown> = {id:'sent',user_id:'writer',space_id:'direct',content:'Current',metadata:{}};
      return {rows:[[...Object.keys(getTableColumns(messages)).map(key=>row[key]??null),'Direct',
        target.user_id ? {id:'person',name:'Renamed',email:'now@example.test'} : null]]};
    }
    if (/from "(users|org_members|agent_employees)".*order by.*for share/s.test(sql)) {
      assert.ok(values.includes(target.user_id));
      return {rows:sql.includes('from "agent_employees"') ? [] : [[target.user_id]]};
    }
    if (sql.includes('from "org_members"') && sql.includes('is_active')) {
      return {rows:sql.includes('for share') ? [['member']] : [['membership','member']]};
    }
    unexpected.push(sql);
    throw Error('Unexpected statement');
  };
  t.mock.method(pg.Pool.prototype,'query',query);
  t.mock.method(db.$client,'connect',async()=>({query,release(){}}));
  t.after(()=>{
    assert.deepEqual(unexpected,[]);
    assert.ok(trace.every(sql=>/^(select\s|begin$|commit$|rollback$)/i.test(sql)));
  });
  return state;
}

const unknownDelivery = textResult('UNKNOWN_COMPLETION: Check the original receipt before trying again.',true);
const hiddenDelivery = textResult('NOT_FOUND: The item is no longer available.',true);

test('verified person delivery reads the renamed peer and current authored message',async t=>{
  const state = delivery(t,{user_id:'person'});
  const reply = await state.send();
  assert.ok(wasReplayed(reply),reply.content[0]!.text);
  const value = JSON.parse(reply.content[0]!.text);
  assert.equal(value.content,'Current');
  assert.equal(value.target_kind,'dm');
  assert.equal(value.target_user_id,'person');
  assert.equal(value.target_user_name,'Renamed');
  assert.equal(value.target_user_email,'now@example.test');
  assert.equal(value.url,'/chat?space=direct&message=sent');
  assert.doesNotMatch(reply.content[0]!.text,/old/i);
  assert.equal(state.trace.filter(q=>q.includes('from "messages"')).length,1);
  assert.equal(state.trace.filter(q=>q.includes('order by') && q.includes('for share')).length,3);
});

test('direct room without a bound peer checks expiry before reporting uncertainty',async t=>{
  const state = delivery(t,{space_id:'direct'});
  assert.deepEqual(await state.send(),unknownDelivery);
  const read = state.trace.findIndex(q=>q.includes('from "messages"'));
  assert.ok(read>0);
  assert.match(state.trace[read+1]!,/^SELECT 1 FROM oauth_access_tokens/);
  state.expired = true;
  assert.deepEqual(await state.send(),textResult('FORBIDDEN: This connection cannot perform the requested action.',true));
});

test('departed peer withholds the entire message and every identity field',async t=>{
  const state = delivery(t,{user_id:'person'});
  state.peer=false;
  assert.deepEqual(await state.send(),hiddenDelivery);
  assert.equal(state.trace.filter(q=>q.includes('from "messages"')).length,1);
});

test('malformed delivery proof cannot trigger a room or content read',async t=>{
  const state=delivery(t,{user_id:'person'});
  state.malformed=true;
  assert.deepEqual(await state.send(),unknownDelivery);
  assert.ok(!state.trace.some(q=>q.includes('from "spaces"') || q.includes('from "messages"')));
});

test('a different bound peer and a changed destination cannot recover an old message',async t=>{
  const state=delivery(t,{user_id:'wrong'});
  assert.deepEqual(await state.send(),hiddenDelivery);
  assert.deepEqual(await state.send({user_id:'person'}),
    textResult('IDEMPOTENCY_CONFLICT: This key belongs to different input. Use a new key for a new request.',true));
  assert.equal(state.trace.filter(q=>q.includes('from "messages"')).length,1);
});

test('legacy delivery text alone cannot bind a peer or authorize delivery',async t=>{
  const state=delivery(t,{user_id:'person'});
  state.missing=true;
  assert.deepEqual(await state.send(),unknownDelivery);
  assert.ok(!state.trace.some(q=>q.includes('from "messages"') || q.includes('oauth_audit_events')));
});

test('verified public room replay preserves space addressing and honors archival',async t=>{
  const state=delivery(t,{space_id:'direct'},'public');
  const reply=await state.send();
  assert.ok(wasReplayed(reply));
  const value=JSON.parse(reply.content[0]!.text);
  assert.equal(value.content,'Current');
  assert.equal(value.target_kind,'space');
  for (const key of ['target_user_id','target_user_name','target_user_email']) assert.equal(value[key],null);
  assert.equal(value.url,'/chat?space=direct&message=sent');
  state.archived=true;
  assert.deepEqual(await state.send(),hiddenDelivery);
  assert.equal(state.trace.filter(q=>q.includes('from "messages"')).length,1);
});

test('malformed legacy destinations cannot substitute for native intent proof',async t=>{
  const state=delivery(t,{space_id:'direct'});
  state.missing=true;
  for (const malformed of [{target_kind:'invalid'}, {target_kind:'dm',target_user_id:' '},
    {target_kind:'dm',target_user_id:null}, {target_kind:'space',target_user_id:'person'},
    {target_kind:'dm',target_user_id:'wrong'}, {space_id:'direct'}]) {
    state.legacy=malformed;
    assert.deepEqual(await state.send(),unknownDelivery);
  }
  assert.equal(state.trace.filter(q=>q.includes('from "native_create_requests"')).length,6);
  assert.ok(!state.trace.some(q=>q.includes('from "messages"') || q.includes('oauth_audit_events')));
});

test('inactive document and inbox retries never report completion', async t => {
  const ctx = {...writer, scopes: ['write:workspace']};
  const args = {idempotency_key: 'retry', notification_id: 'notice'};
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    if (q.text.includes('client_id')) return {rows: [[{result: textResult({created: true, document_id: 'doc', marked_read: true})}]]};
    if (q.text.includes('from "users" left join "org_members"')) return {rows: [[null, 'human', false]]};
    return {rows: []};
  });
  for (const call of [humanNoteCreate, docsTools.find(tool => tool.name === 'document_create')!.handler, humanInboxMarkAllRead, humanInboxMarkRead]) {
    const result = await call(args, ctx);
    assert.equal(result.isError, true);
    assert.doesNotMatch(result.content[0]!.text, /already_completed/);
  }
});

test('a personal view checks membership in the insert and an inactive caller creates nothing', async t => {
  const queries: string[] = [];
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    queries.push(q.text);
    return {rows: []};
  });
  const response = await humanTaskSavedViewCreate({name: 'Mine', config: {}}, writer);
  assert.equal(response.isError, true);
  const writes = queries.filter(q => !q.includes('client_id'));
  assert.equal(writes.length, 1);
  assert.match(writes[0]!, /insert into "saved_views".*select.*live_reader\.is_active = true/is);
});

test('comment mutation requires a live project in its transaction', async t => {
  t.mock.method(db, 'transaction', async (fn: (tx: typeof db) => Promise<unknown>) => fn(db));
  let condition = '';
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) => {
    if (q.text.includes('from "tasks"')) condition = q.text;
    return {rows: []};
  });
  assert.equal((await humanCommentOnTask({task_id: 'task', content: 'Hi'}, writer)).isError, true);
  assert.match(condition, /"projects"\."is_deleted"/);
});

test('a write-only no-op note update and retry report false and retain a private reference', async t => {
  const args = {note_id:'doc',idempotency_key:'noop'};
  const state = reference(t,'note_update',args,'doc');
  state.present = true;
  const prior = state.proof;
  for (let attempt = 0; attempt < 2; attempt++) {
    const answer = await humanNoteUpdate(args, {...personal, scopes: ['write:workspace']});
    assert.ok(wasReplayed(answer));
    assert.deepEqual(JSON.parse(answer.content[0]!.text), {updated: false});
    assert.equal(prior.resource_id,args.note_id);
    assert.doesNotMatch(answer.content[0]!.text,/document_id|Private/);
    assert.doesNotMatch(JSON.stringify(prior), /Private/);
  }
});

test('marking a notification read without workspace read scope returns only the outcome', async t => {
  const row: Record<string, unknown> = {id: 'notice', title: 'Private', is_read: true, type: 'system'};
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text: string}) =>
    ({rows: q.text.includes('"notifications"') ? [Object.keys(getTableColumns(notifications)).map(key => row[key] ?? null)] : []}));
  const answer = await humanInboxMarkRead({notification_id: 'notice'}, {...writer, scopes: ['write:workspace']});
  assert.deepEqual(answer, textResult({marked_read: true}));
});

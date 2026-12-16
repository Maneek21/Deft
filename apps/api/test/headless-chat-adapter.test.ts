import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import pg from 'pg';
import { db } from '../src/lib/db.js';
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

// Run the platform lock, credential, receipt comparison and domain projection.
// Only the database responses are simulated. A second pool read is a failure.
function fixture(t: TestContext, tool: string, viewer = ctx) {
  const {idempotency_key, ...payload} = args;
  const intent = mcpIntent(secret, writeScope(tool, idempotency_key, viewer), payload);
  const state = {busy:false, revoked:false, hidden:false, statements:[] as string[], projections:0};
  let inside = false;
  t.mock.method(db, 'transaction', async (fn: (tx: typeof db) => Promise<unknown>) => {
    assert.equal(inside, false);
    inside = true;
    try { return await fn(db); } finally { inside = false; }
  });
  t.mock.method(pg.Pool.prototype, 'query', async (q: {text:string}, values: unknown[]) => {
    const sql = q.text.trim();
    state.statements.push(sql);
    assert.ok(inside);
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
      state.projections++;
      return {rows:state.hidden ? [] : [['posted']]};
    }
    assert.fail('Unexpected statement');
  });
  return state;
}

for (const [tool, call] of operations) {
  test(tool + ' returns a live write-only reference and preserves replay accounting', async t => {
    const state = fixture(t, tool);
    const result = await call(args, ctx);
    assert.equal(result.isError, false, result.content[0]!.text);
    assert.equal(wasReplayed(result), true);
    assert.deepEqual(JSON.parse(result.content[0]!.text), {id:'posted'});
    const projection = state.statements.at(-1)!;
    assert.doesNotMatch(projection, /"content"/);
    for (const check of ['"messages"."user_id"', 'space_members', 'is_deleted', 'is_archived', 'app_private_defty_seals']) {
      assert.ok(projection.includes(check), check);
    }
    console.log(tool, 'write-only replay statements', state.statements.length);
    state.hidden = true;
    const hidden = await call(args, ctx);
    assert.equal(hidden.isError, true);
    assert.doesNotMatch(hidden.content[0]!.text, /posted|Hello/);
    assert.equal(state.projections, 2);
  });

  test(tool + ' checks live authority on contention and never guesses historical absence', async t => {
    const state = fixture(t, tool);
    state.busy = true;
    assert.match((await call(args, ctx)).content[0]!.text, /INTENT_BUSY/);
    state.revoked = true;
    assert.match((await call(args, ctx)).content[0]!.text, /FORBIDDEN/);
    state.busy = state.revoked = false;
    for (const change of [{content:'hello'}, {space_id:'other'}, {parent_id:'reply'}]) {
      assert.match((await call({...args,...change}, ctx)).content[0]!.text, /IDEMPOTENCY_CONFLICT/);
    }
    for (const change of [{token_id:'new'}, {user_id:'new'}, {org_id:'new'}]) {
      assert.match((await call(args, {...ctx,...change})).content[0]!.text, /UNKNOWN_COMPLETION/);
    }
    assert.equal(state.projections, 0);
    assert.ok(state.statements.every(s => !/^(insert|update|delete)|oauth_audit_events/i.test(s)));
  });

  test(tool + ' requires a credential even without a retry key', async t => {
    const queries = t.mock.method(pg.Pool.prototype, 'query', async () => ({rows:[]}));
    const result = await call({space_id:'room',content:'hello'}, {...ctx,token_id:undefined});
    assert.match(result.content[0]!.text, /FORBIDDEN/);
    assert.equal(queries.mock.callCount(), 0);
  });
}

test('only an access refresh on the same grant retains the receipt', async t => {
  const oauth: HumanToolContext = {...ctx,principal_kind:'oauth',client_id:'client',grant_id:'grant'};
  const state = fixture(t, 'send_message', oauth);
  const result = await humanSendMessage(args, {...oauth,token_id:'refreshed'});
  assert.equal(wasReplayed(result), true);
  for (const change of [{client_id:'other'}, {grant_id:'other'}]) {
    assert.match((await humanSendMessage(args, {...oauth,...change})).content[0]!.text, /UNKNOWN_COMPLETION/);
  }
  state.revoked = true;
  assert.match((await humanSendMessage(args, oauth)).content[0]!.text, /FORBIDDEN/);
  assert.equal(state.projections, 1);
});

test('a guest sees only confirmed completion and still sees an input conflict', async t => {
  const guest: HumanToolContext = {...ctx,role:'guest',scopes:['read:messages','write:messages']};
  const state = fixture(t,'send_message',guest);
  const replay = await humanSendMessage(args,guest);
  assert.equal(wasReplayed(replay),true);
  assert.equal(JSON.parse(replay.content[0]!.text).status,'already_completed');
  assert.doesNotMatch(replay.content[0]!.text,/posted|Hello|room/);
  const conflict = await humanSendMessage({...args,content:'different'},guest);
  assert.match(conflict.content[0]!.text,/IDEMPOTENCY_CONFLICT/);
  assert.equal(wasReplayed(conflict),false);
  assert.equal(state.projections,1);
});

for (const [name, call] of operations) {
  test(name + ' commits independent sends and rechecks authority after preparation', async t => {
    let active = false, revoked = false, left = false, loseAck = false;
    const statements: string[] = [];
    const committed: string[] = [];
    let next: string | undefined;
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
      if (sql.includes('join "mcp_tokens"')) {
        assert.equal(sql.includes('for share'),active);
        return {rows:active && revoked ? [] : [[ctx.scopes]]};
      }
      if (!active) {
        if (sql.includes('from "space_members"')) return {rows:[[false]]};
        if (sql.includes('from "spaces"')) return {rows:[['public']]};
        if (sql.includes('app_private_defty_seals') || sql.includes('from "agent_employees"')) return {rows:[]};
      }
      if (active && sql.includes('from "spaces"') && sql.includes('for share')) {
        return {rows:left ? [] : [[ctx.user_id]]};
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
    assert.deepEqual(JSON.parse((await send()).content[0]!.text),{id:'message-2'});
    revoked = true;
    assert.match((await send()).content[0]!.text,/FORBIDDEN/);
    revoked = false;
    left = true;
    assert.match((await send()).content[0]!.text,/FORBIDDEN/);
    left = false;
    loseAck = true;
    assert.match((await send()).content[0]!.text,/UNKNOWN_COMPLETION: .*Do not retry automatically/);
    assert.deepEqual(committed,['message-1','message-2','message-3']);
  });
}

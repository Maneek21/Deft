// Keyless calls require a principal resolved on this request. See knowledge.ts:530–551
// (no keyless token revocation/expiry read) and human/idempotency.ts:132–134
// (immediate execution) at 5c375e8f2. Never reuse a prior request's context.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import pg from 'pg';
import { db } from '../src/lib/db.js';
import { registerHooks } from 'node:module';
import { mcpResourceUrl } from '../src/lib/public-url.js';
import { resolveMcpPrincipal } from '../src/lib/mcp-token.js';
import { callOutcome } from '../src/lib/headless-platform-policy.js';


const id = randomUUID();
const event = { event_id: id };
const project = { project_id: id };
const attention = { attention_id: id };
const cases: Record<string, Record<string, unknown>> = {
  agent_employee_update_state: { employee_id: id, state: 'paused' },
  calendar_event_create: { title: 'event', start: '2030-01-01T00:00Z', end: '2030-01-01T01:00Z' },
  calendar_event_update: { ...event, title: 'new' }, calendar_event_cancel: event,
  wiki_upsert: { title: 'title', content: 'body' },
  project_create: { name: 'project', prefix: 'NEW' }, project_update: { ...project, name: 'new' }, project_archive: project,
  attention_acknowledge: attention, attention_snooze: { ...attention, until: '2099-01-01T00:00Z' }, attention_resolve: attention,
  inbox_mark_read: { notification_id: id }, inbox_mark_all_read: {},
  approval_approve: { action_id: id }, approval_reject: { action_id: id, reason: 'no' },
  memory_write: { title: 'title', body: 'body' },
  native_mentions_publish: { source: { kind: 'message', id }, content_hash: 'a'.repeat(64) },
  app_action_batch_cancel: { batch_id: id },
};
const expected = {
  isError: true, structuredContent: { code: 'VALIDATION_ERROR' },
  content: [{ type: 'text', text: 'VALIDATION_ERROR: idempotency_key is not accepted for this tool.' }],
};

test('personal handlers and authenticated transports reject supplied keys before effects or history', async t => {
  // Instrument only the effect ports. Authentication and the direct workflow
  // entry use their real implementations, including the OAuth grant checks.
  const dispatch: string[] = [];
  Object.assign(globalThis, { unkeyedDispatch: dispatch });
  const hooks = registerHooks({ resolve(specifier, context, next) {
    const port = context.parentURL?.endsWith('/app-runtime-workflow-tools.ts') && specifier === './app-action-batch-service.js'
      ? 'getAppActionBatchService' : context.parentURL?.endsWith('/domains/people.ts') && specifier === '../../../native-mentions.js'
        ? 'publishNativeMentions' : undefined;
    if (!port) return next(specifier, context);
    const real = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href;
    const source = 'export * from ' + JSON.stringify(real) + ';export async function ' + port +
      '(){globalThis.unkeyedDispatch.push("' + port + '");throw Error("unexpected dispatch")}';
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
  } });
  t.after(() => { hooks.deregister(); Reflect.deleteProperty(globalThis, 'unkeyedDispatch'); });
  const { HUMAN_TOOLS } = await import('../src/lib/mcp-tools/human.js');
  const { humanRuntimeWorkflowTool } = await import('../src/lib/app-runtime-workflow-tools.js');
  const { mcpServerV1Routes } = await import('../src/routes/mcp-server-v1.js');
  const scopes = ['read:workspace','write:workspace','write:messages','write:tasks','write:wiki','write:calendar','read:app-runs','invoke:apps'];
  let bearer = 'deft_mcp_' + randomUUID();
  let hash = await bcrypt.hash(bearer, 4);
  const identity = [randomUUID(),randomUUID(),randomUUID(),null,'human',hash];
  const trace: string[] = [];
  const unexpected: string[] = [];
  let stale = '';
  const audit: unknown[][] = [];
  const oauthBearer = 'deft_oat_' + id;
  const pgTime = (delta: number) => new Date(Date.now() + delta).toISOString().slice(0, -1);
  const query = async ({ text }: { text: string }, values: unknown[] = []) => {
    trace.push(text);
    if (/native_create_requests|mcp_idempotency_result/i.test(text) || values.includes('mcp_idempotency_result')) {
      unexpected.push(text);
      throw Error('Unexpected history access');
    }
    if (/^(begin|begin isolation level repeatable read read only|commit|rollback)$/i.test(text)) return { rows: [] };
    if (text.includes("set_config('lock_timeout'")) {
      assert.match(text, /1500[\s\S]*statement_timeout[\s\S]*10000/);
      return { rows: [] };
    }
    if (text.startsWith('update "mcp_tokens" set "last_used_at"')) return { rows: [] };
    if (/^insert into "oauth_audit_events"/i.test(text)) {
      if (values[4] !== 'mcp_tool_call' || values.length !== 6 || !text.endsWith('on conflict ("id") do nothing')) {
        unexpected.push(text);
        throw Error('Unexpected audit write');
      }
      audit.push(values);
      return { rows: [] };
    }
    if (/^select/i.test(text.trim()) && !/native_create_requests|oauth_audit_events/.test(text)) {
      if (text.includes('full join') && text.includes('oauth_access_tokens')) {
        return { rows: [[id,id,identity[1],identity[2],id,scopes,mcpResourceUrl(),null,pgTime(stale === 'expired' ? -60000 : 60000),
          pgTime(0),'default',true,'owner',null,null,null,null,null,null,null]] };
      }
      if (text.includes('from "oauth_access_tokens"') && text.includes('for share')) {
        assert.match(text, /inner join "oauth_grants".*"expires_at" > /s);
        assert.ok(values.includes(mcpResourceUrl()) && values.includes(identity[1]) && values.includes(identity[2]));
        return { rows: [[scopes,scopes,pgTime(stale === 'expired' ? -60000 : 60000)]] };
      }
      if (text.includes('from "mcp_tokens"')) {
        if (text.includes('for share')) return { rows: stale === 'revoked' ? [] : [[stale === 'scope' ? [] : scopes]] };
        if (text.includes('left join')) return { rows: [[...identity,1,stale === 'lost' ? [] : scopes,null,new Date().toISOString().slice(0,-1),
          stale === 'demoted' ? 'member' : 'owner',stale !== 'inactive',1]] };
        return { rows: [[...identity,stale === 'revoked' ? new Date().toISOString() : null]] };
      }
      if (text.includes('from "agent_actions"')) return { rows: [[id]] };
      if (text.includes('from "attention_items"')) {
        assert.match(text, /live_reader\.is_active/);
        return { rows: stale === 'inactive' ? [] : text.includes('distinct') ? [['notification']] : [[id]] };
      }
      if (text.includes('from "org_members"')) return { rows: stale === 'inactive' ? [] :
        [/^select "id"/.test(text) ? [id,'owner'] : [stale === 'role' ? 'member' : 'owner']] };
    }
    unexpected.push(text);
    throw Error('Unexpected statement');
  };
  // Prove that the SQL recorder distinguishes history and other writes from accounting.
  for (const [text, values] of [
    ['select * from "native_create_requests"', []],
    ['select * from "oauth_audit_events" where event=$1', ['mcp_idempotency_result']],
    ['insert into "oauth_audit_events" values ($1)', ['mcp_idempotency_result']],
    ['insert into "oauth_audit_events" values ($1)', ['other']],
    ['update "notifications" set is_read=true', []],
  ] as const) {
    await assert.rejects(query({ text }, [...values]), /Unexpected/);
    assert.deepEqual(unexpected.splice(0), [text]);
  }
  t.mock.method(pg.Pool.prototype, 'query', query);
  t.mock.method(db.$client, 'connect', async () => ({ query, release() {} }));
  for (const [name, input] of Object.entries(cases)) {
    const principal = await resolveMcpPrincipal(bearer);
    assert.ok(principal.kind === 'human');
    const ctx = { ...principal, principal_kind: 'human' as const };
    const keyedInput = { ...input, idempotency_key: 'retry' };
    const forbidden = 'FORBIDDEN: This connection cannot perform the requested action.';
    stale = 'inactive';
    trace.length = 0;
    const inactive = await HUMAN_TOOLS[name]!(keyedInput, ctx);
    const earlier = name.startsWith('attention_') ? 'Attention item not found'
      : name.startsWith('approval_') ? 'Approval not found'
      : /^(calendar_event_|project_|inbox_|wiki_upsert)/.test(name) ? 'Workspace membership required' : forbidden;
    assert.deepEqual(inactive, { isError: true, content: [{ type: 'text', text: earlier }] }, name);
    assert.ok(trace.some(sql => /is_active/.test(sql)));
    assert.ok(!trace.some(sql => sql.includes('from "mcp_tokens"')));
    // These handlers check item visibility or reviewer membership before branching on the key.
    if (name.startsWith('attention_') || name.startsWith('approval_')) {
      const keyedReads = trace.splice(0);
      const keyless = await HUMAN_TOOLS[name]!(input, ctx);
      assert.equal(JSON.stringify(keyless), JSON.stringify(inactive), name);
      assert.deepEqual(trace, keyedReads, name);
      assert.equal(trace.length, name.startsWith('attention_') ? 4 : 1, name);
      assert.ok(trace.every(sql => /^(select |begin isolation level repeatable read read only$|commit$)/i.test(sql)), name);
      assert.deepEqual([unexpected, dispatch], [[], []], name);
    }
    stale = '';
    const oauth = await resolveMcpPrincipal(oauthBearer);
    assert.ok(oauth.kind === 'oauth');
    const oauthCtx = { ...oauth, principal_kind: 'oauth' as const };
    for (const fault of ['', 'expired']) {
      stale = fault;
      trace.length = 0;
      const answer = await HUMAN_TOOLS[name]!(keyedInput, oauthCtx);
      assert.deepEqual(answer, fault ? { isError:true, content:[{ type:'text', text:forbidden }] } : expected, name);
      assert.equal(trace.filter(sql => sql.includes('from "oauth_access_tokens"') && sql.includes('for share')).length, 1);
      assert.equal(callOutcome(name, answer), 'refused');
    }
    stale = '';
    assert.deepEqual(dispatch, []);
    assert.deepEqual(audit, []);
    for (const key of ['retry', null, '', ' ', false, 42, {}, [], undefined]) {
      const args = { ...input, idempotency_key: key };
      trace.length = 0;
      const result = await HUMAN_TOOLS[name]!(args, ctx);
      assert.deepEqual(result, expected, name + ' ' + JSON.stringify(result));
      assert.equal(callOutcome(name, result), 'refused');
      assert.equal(trace.filter(sql => sql.includes('for share') && /from "(org_members|mcp_tokens)"/.test(sql)).length, 2);
      assert.equal(trace.filter(sql => sql.includes('set_config')).length, 1);
      assert.deepEqual(unexpected, []);
    }
    if (name === 'native_mentions_publish') {
      const doc = { ...input, source: { kind: 'document', id }, idempotency_key: null };
      for (const restricted of [['write:workspace'],['write:wiki']]) {
        const result = await HUMAN_TOOLS[name]!(doc, { ...ctx, scopes: restricted });
        assert.match(result.content[0]!.text, /^Missing MCP scope:/);
      }
    }
    for (const fault of ['revoked','scope','role']) {
      stale = fault;
      trace.length = 0;
      const answer = await HUMAN_TOOLS[name]!({ ...input, idempotency_key: 'key' }, ctx);
      assert.equal(answer.isError, true);
      assert.equal(answer.content[0]!.text, 'FORBIDDEN: This connection cannot perform the requested action.', name);
      if (fault === 'role') {
        assert.ok(trace.some(sql => sql.includes('from "org_members"') && sql.includes('for share')));
        assert.ok(!trace.some(sql => sql.includes('from "mcp_tokens"')));
        assert.deepEqual(dispatch, []);
        assert.deepEqual(unexpected, []);
      }
      stale = '';
    }
    // Distinct active principals keep this matrix below each caller's admission limit.
    bearer = 'deft_mcp_' + randomUUID();
    hash = await bcrypt.hash(bearer, 4);
    identity.splice(0, 6, randomUUID(), randomUUID(), randomUUID(), null, 'human', hash);
    const call = async (rpc: boolean, args: Record<string, unknown>) => {
      assert.deepEqual(audit, []);
      const params = { name, arguments: args };
      const response = await mcpServerV1Routes.request(rpc ? '/' : '/tools/call', {
        method: 'POST', headers: { authorization: 'Bearer ' + (stale === 'expired' ? 'deft_oat_' + id : bearer), 'content-type': 'application/json' },
        body: JSON.stringify(rpc ? { jsonrpc: '2.0', id: 1, method: 'tools/call', params } : params),
      });
      assert.equal(audit.length, response.status === 200 ? 1 : 0, name + ' ' + stale);
      if (audit.length) {
        const [record,org,user,client,event,metadata] = audit.shift()!;
        assert.deepEqual([org,user,client,event], [identity[1],identity[2],'personal-token:' + identity[0],'mcp_tool_call']);
        assert.match(String(record), /^[0-9a-f-]{36}$/);
        const data = JSON.parse(String(metadata));
        const digest = typeof args.idempotency_key === 'string' ? data.idempotency_digest : null;
        if (typeof args.idempotency_key === 'string') assert.match(digest, /^sha256:[0-9a-f]{64}$/);
        assert.deepEqual(data, { tool_name:name, idempotency_key:null, idempotency_digest:digest,
          success:false, outcome:'refused', surface:rpc?'jsonrpc':'legacy', request_id:record,
          principal_kind:'human', token_id:identity[0], grant_id:null });
      }
      assert.deepEqual(dispatch, []);
      assert.deepEqual(unexpected, []);
      return { status: response.status, challenge: response.headers.get('www-authenticate'), body: await response.text() };
    };
    if (name === 'app_action_batch_cancel') {
      const direct = async (args: Record<string, unknown>) => {
        const actor = await resolveMcpPrincipal(stale === 'expired' ? oauthBearer : bearer);
        assert.ok(actor.kind === 'human' || actor.kind === 'oauth');
        return humanRuntimeWorkflowTool('app_action_batch_cancel', args, { ...actor, principal_kind: actor.kind });
      };
      assert.deepEqual(await direct(keyedInput), expected);
      for (const fault of ['inactive','revoked','expired','lost']) {
        stale = fault;
        if (fault === 'lost') {
          const denied = await direct(input);
          assert.equal(denied.isError, true);
          assert.equal(JSON.parse(denied.content[0]!.text).code, 'APP_RUN_ACCESS_DENIED');
          assert.deepEqual(await direct(keyedInput), denied);
        } else {
          const denial = { name:'McpAuthError', status:fault === 'inactive' ? 403 : 401 };
          await assert.rejects(direct(input), denial);
          await assert.rejects(direct(keyedInput), denial);
        }
        assert.deepEqual(dispatch, []);
      }
      stale = '';
    }
    for (const rpc of [true,false]) {
      for (const key of ['retry', null, '', ' ', false, 42, {}, []]) {
        trace.length = 0;
        const response = await call(rpc, { ...input, idempotency_key: key });
        assert.equal(response.status, 200, name + ' ' + response.body);
        if (key === 'retry') console.info('cost', name, rpc ? 'rpc' : 'legacy', trace.length,
          trace.filter(sql => /^select/i.test(sql.trim())).length, trace.map(sql => sql.trim().split(/\s+/)[0]).join(','));
        const wire = JSON.parse(response.body);
        assert.equal(callOutcome(name, rpc ? wire.result : wire), 'refused');
        assert.deepEqual(rpc ? wire.result : wire, expected, name + ' ' + response.body);
      }
      for (const fault of ['revoked','inactive','expired','lost', ...(name === 'agent_employee_update_state' ? ['demoted'] : [])]) {
        stale = fault;
        const plain = await call(rpc, input);
        const keyed = await call(rpc, { ...input, idempotency_key: 'retry' });
        if (fault === 'expired' || fault === 'revoked') assert.equal(plain.status, 401, fault + ' ' + plain.body);
        if (fault === 'inactive') assert.equal(plain.status, 403);
        assert.deepEqual(keyed, plain, name + ' ' + fault);
        if (fault === 'demoted') {
          const body = JSON.parse(plain.body);
          assert.equal((rpc ? body.result : body).content[0].text, 'This role cannot use the requested tool.');
        }
        assert.ok(plain.status === 401 || plain.status === 403 || plain.body.includes('"isError":true'), fault + ' ' + plain.body);
        stale = '';
      }
    }
    assert.deepEqual(unexpected, []);
    assert.deepEqual(dispatch, []);
  }
  // Positive controls for both probes, using the real keyless entry up to the inert port.
  const live = await resolveMcpPrincipal(bearer);
  assert.ok(live.kind === 'human');
  const resolved = { ...live, principal_kind: 'human' as const };
  await humanRuntimeWorkflowTool('app_action_batch_cancel', cases.app_action_batch_cancel!, resolved);
  await assert.rejects(HUMAN_TOOLS.native_mentions_publish!(cases.native_mentions_publish!, resolved), /unexpected dispatch/);
  assert.deepEqual(dispatch, ['getAppActionBatchService', 'publishNativeMentions']);
  assert.deepEqual(unexpected, []);
});

// Keyless calls require a principal resolved on this request. See knowledge.ts:530–551
// (no keyless token revocation/expiry read) and human/idempotency.ts:132–134
// (immediate execution) at 5c375e8f2. Never reuse a prior request's context.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import pg from 'pg';
import { db } from '../src/lib/db.js';
import { HUMAN_TOOLS } from '../src/lib/mcp-tools/human.js';
import { resolveMcpPrincipal } from '../src/lib/mcp-token.js';
import { callOutcome } from '../src/lib/headless-platform-policy.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';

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
  const scopes = ['read:workspace','write:workspace','write:messages','write:tasks','write:wiki','write:calendar','read:app-runs','invoke:apps'];
  let bearer = 'deft_mcp_' + randomUUID();
  let hash = await bcrypt.hash(bearer, 4);
  const identity = [randomUUID(),randomUUID(),randomUUID(),null,'human',hash];
  const trace: string[] = [];
  const unexpected: string[] = [];
  let stale = '';
  const query = async ({ text }: { text: string }) => {
    trace.push(text);
    if (/^(begin|begin isolation level repeatable read read only|commit|rollback)$/i.test(text)) return { rows: [] };
    if (text.includes("set_config('lock_timeout'")) {
      assert.match(text, /1500[\s\S]*statement_timeout[\s\S]*10000/);
      return { rows: [] };
    }
    if (text.startsWith('update "mcp_tokens" set "last_used_at"')) return { rows: [] };
    if (/^insert into "oauth_audit_events"/i.test(text)) return { rows: [] };
    if (/^select/i.test(text.trim()) && !/native_create_requests|oauth_audit_events/.test(text)) {
      if (text.includes('full join') && text.includes('oauth_access_tokens')) {
        return { rows: [[id,id,identity[1],identity[2],id,scopes,'expired',null,'1970-01-01 00:00:00',
          null,'default',true,'owner',null,null,null,null,null,null,null]] };
      }
      if (text.includes('from "mcp_tokens"')) {
        if (text.includes('for share')) return { rows: stale === 'revoked' ? [] : [[stale === 'scope' ? [] : scopes]] };
        if (text.includes('left join')) return { rows: [[...identity,1,stale === 'lost' ? [] : scopes,null,new Date().toISOString().slice(0,-1),
          stale === 'demoted' ? 'member' : 'owner',stale !== 'inactive',1]] };
        return { rows: [[...identity,stale === 'revoked' ? new Date().toISOString() : null]] };
      }
      if (text.includes('from "agent_actions"')) return { rows: [[id]] };
      if (text.includes('from "attention_items"')) return { rows: text.includes('distinct') ? [] : [[id]] };
      if (text.includes('from "org_members"')) return { rows: stale === 'inactive' ? [] :
        [/^select "id"/.test(text) ? [id,'owner'] : [stale === 'role' ? 'member' : 'owner']] };
    }
    unexpected.push(text);
    throw Error('Unexpected statement');
  };
  t.mock.method(pg.Pool.prototype, 'query', query);
  t.mock.method(db.$client, 'connect', async () => ({ query, release() {} }));
  for (const [name, input] of Object.entries(cases)) {
    const principal = await resolveMcpPrincipal(bearer);
    assert.ok(principal.kind === 'human');
    const ctx = { ...principal, principal_kind: 'human' as const };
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
      const answer = await HUMAN_TOOLS[name]!({ ...input, idempotency_key: 'key' }, ctx);
      assert.equal(answer.isError, true);
      assert.equal(answer.content[0]!.text, 'FORBIDDEN: This connection cannot perform the requested action.', name);
      stale = '';
    }
    // Distinct active principals keep this matrix below each caller's admission limit.
    bearer = 'deft_mcp_' + randomUUID();
    hash = await bcrypt.hash(bearer, 4);
    identity.splice(0, 6, randomUUID(), randomUUID(), randomUUID(), null, 'human', hash);
    const call = async (rpc: boolean, args: Record<string, unknown>) => {
      const params = { name, arguments: args };
      const response = await mcpServerV1Routes.request(rpc ? '/' : '/tools/call', {
        method: 'POST', headers: { authorization: 'Bearer ' + (stale === 'expired' ? 'deft_oat_' + id : bearer), 'content-type': 'application/json' },
        body: JSON.stringify(rpc ? { jsonrpc: '2.0', id: 1, method: 'tools/call', params } : params),
      });
      return { status: response.status, challenge: response.headers.get('www-authenticate'), body: await response.text() };
    };
    for (const rpc of [true,false]) {
      for (const key of ['retry', null, '', ' ', false, 42, {}, []]) {
        trace.length = 0;
        const response = await call(rpc, { ...input, idempotency_key: key });
        assert.equal(response.status, 200, name + ' ' + response.body);
        if (key === 'retry') console.info('cost', name, rpc ? 'rpc' : 'legacy', trace.length,
          trace.filter(sql => /^select/i.test(sql.trim())).length, trace.map(sql => sql.trim().split(/\s+/)[0]).join(','));
        const wire = JSON.parse(response.body);
        assert.deepEqual(rpc ? wire.result : wire, expected, name + ' ' + response.body);
      }
      for (const fault of ['revoked','inactive','expired','lost', ...(name === 'agent_employee_update_state' ? ['demoted'] : [])]) {
        stale = fault;
        const plain = await call(rpc, input);
        const keyed = await call(rpc, { ...input, idempotency_key: 'retry' });
        if (fault === 'expired' || fault === 'revoked') assert.equal(plain.status, 401, fault + ' ' + plain.body);
        if (fault === 'inactive') assert.equal(plain.status, 403);
        assert.deepEqual(keyed, plain, name + ' ' + fault);
        assert.ok(plain.status === 401 || plain.status === 403 || plain.body.includes('"isError":true'), fault + ' ' + plain.body);
        stale = '';
      }
    }
    assert.deepEqual(unexpected, []);
  }
});

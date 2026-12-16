import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
import { ActorLimits, canonicalName, finalHints, permittedRole } from '../src/lib/headless-platform-policy.js';

test('aliases and final hints cannot inherit authority', () => {
  for (const key of ['constructor', 'toString', '__proto__']) assert.equal(canonicalName(key, {}), '');
  assert.equal(canonicalName('old', { old: 'new' }), 'new');
  for (const [name, write, destructive] of [
    ['task_get', false, false], ['send_message', true, false], ['project_archive', true, true],
    ['approval_approve', true, true], ['document_edit', true, true], ['inbox_mark_all_read', true, true],
  ] as const) {
    const hints = finalHints(name, write);
    assert.equal(hints.readOnlyHint, !write);
    assert.equal(hints.destructiveHint, destructive);
    assert.equal(hints.idempotentHint, !write);
  }
  assert.ok(permittedRole('guest', 'task_get'));
  assert.ok(!permittedRole('unknown', 'task_get'));
  assert.ok(!permittedRole('member', 'agent_employee_update_state'));
});

test('two transports and credentials share a work budget, with separate status capacity', () => {
  const limits = new ActorLimits();
  for (let i = 0; i < 12; i++) assert.equal(limits.take('actor', 'task_bulk_update', 50, 0), 0);
  assert.equal(limits.take('actor', 'task_get', 1, 10), 59990);
  assert.equal(limits.take('other', 'task_get', 1, 10), 0);
  for (let i = 0; i < 10; i++) assert.equal(limits.take('actor', 'job_get', 1, 10), 0);
  assert.ok(limits.take('actor', 'job_cancel', 1, 10) > 0);
  for (let i = 0; i < 40; i++) assert.equal(limits.take('actor', 'task_bulk_update', 0, 60000), 0);
  for (let i = 0; i < 40; i++) assert.equal(limits.take('actor', 'task_get', 1, 60000), 0);
  assert.ok(limits.take('actor', 'task_get', 1, 60000) > 0);
});

test('same authority matrix on legacy and JSON-RPC calls', async t => {
  const records: any[] = [];
  const actor = { kind: 'oauth', org_id: 'o', user_id: 'u', role: 'guest', scopes: ['read:tasks'], client_id: 'c', grant_id: 'g', token_id: 't' };
  Object.assign(globalThis, { platformActor: actor, platformRecords: records });
  const hook = registerHooks({ resolve(specifier, ctx, next) {
    if (!ctx.parentURL?.endsWith('/routes/mcp-server-v1.ts')) return next(specifier, ctx);
    const stub = specifier === '../lib/mcp-token.js' ? 'export const resolveMcpPrincipal = async () => globalThis.platformActor;'
      : specifier === '../lib/oauth-mcp.js' ? 'export const auditOAuth = async entry => globalThis.platformRecords.push(entry);' : '';
    if (!stub) return next(specifier, ctx);
    const real = new URL(specifier.replace(/\.js$/, '.ts'), ctx.parentURL).href;
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent('export * from ' + JSON.stringify(real) + ';' + stub) };
  } });
  t.after(() => { hook.deregister(); for (const k of ['platformActor','platformRecords']) Reflect.deleteProperty(globalThis, k); });
  const { mcpServerV1Routes } = await import('../src/routes/mcp-server-v1.js');
  for (const path of ['/', '/tools/call']) {
    for (const [name, status] of [['calendar_list',403], ['constructor',200], ['task_get',200]] as const) {
      const params = { name, arguments: { idempotency_key: 'should-never-appear' } };
      const start = performance.now();
      const response = await mcpServerV1Routes.request(path, { method: 'POST',
        headers: { 'content-type':'application/json', authorization:'Bearer fixture' },
        body: JSON.stringify(path === '/' ? { jsonrpc:'2.0', id:1, method:'tools/call', params } : params) });
      const text = await response.text();
      t.diagnostic(JSON.stringify({ path, name, status: response.status, bytes: Buffer.byteLength(text), ms: performance.now()-start, text }));
      assert.equal(response.status, status);
      if (status === 200) assert.ok((JSON.parse(text).result ?? JSON.parse(text)).isError);
      assert.equal(records.length, 1);
      assert.ok(!JSON.stringify(records.pop()).includes('should-never-appear'));
    }
  }
  const { REMOTE_MCP_READ_SCOPES: read, REMOTE_MCP_WRITE_SCOPES: write } = await import('../src/lib/oauth-mcp.js');
  const broad = [...read, ...write];
  for (const [profile, scopes] of Object.entries({ historical: broad.filter(s => !s.endsWith(':modules')),
    member: broad, admin: broad, guest: [...read], tasks:['read:tasks','write:tasks'] })) {
    actor.role = profile === 'admin' || profile === 'guest' ? profile : 'member';
    actor.scopes = scopes;
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const start = performance.now();
      const res = await mcpServerV1Routes.request('/', { method:'POST',
        headers:{ 'content-type':'application/json', authorization:'Bearer fixture' },
        body:JSON.stringify({ jsonrpc:'2.0', id:1, method:'tools/list', params:{cursor} }) });
      const wire = await res.text();
      const elapsed = performance.now()-start;
      const result = JSON.parse(wire).result;
      assert.ok(result?.tools);
      for (const tool of result.tools) {
        assert.ok(!seen.has(tool.name));
        seen.add(tool.name);
        assert.equal(tool.annotations.idempotentHint, tool.annotations.readOnlyHint);
        if (tool.name === 'project_archive') assert.ok(tool.annotations.destructiveHint);
      }
      t.diagnostic(JSON.stringify({profile, bytes:Buffer.byteLength(wire), ms:elapsed, count:result.tools.length,
        ...(process.env.PLATFORM_CATALOG_FIXTURE === '1' ? {wire} : {}) }));
      cursor = result.nextCursor;
    } while (cursor);
    assert.equal(seen.has('agent_employee_update_state'), profile === 'admin');
    assert.ok(seen.has('list_my_tasks'));
  }
});

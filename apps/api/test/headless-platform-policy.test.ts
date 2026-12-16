import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import pg from 'pg';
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
  const apps = { resolutions:0, calls:0, loseReply:true };
  Object.assign(globalThis, { platformActor: actor, platformRecords: records, platformApps: apps });
  const hook = registerHooks({ resolve(specifier, ctx, next) {
    if (!ctx.parentURL?.endsWith('/routes/mcp-server-v1.ts')) return next(specifier, ctx);
    const stub = specifier === '../lib/mcp-token.js' ? 'export const resolveMcpPrincipal = async () => globalThis.platformActor;'
      : specifier === '../lib/app-installed-tool-discovery.js' ? `
        export const resolveInstalledTool = async name => {
          globalThis.platformApps.resolutions++;
          if (name !== 'parcel_read') return;
          return async () => ({ count:++globalThis.platformApps.calls });
        };`
      : specifier === '../lib/oauth-mcp.js' ? 'export const auditOAuth = async entry => globalThis.platformRecords.push(entry);'
      : specifier === '../lib/db.js' ? `
        export const db = { execute: async () => {}, insert: () => ({ values: entry => ({ onConflictDoNothing: async () => {
          if (!globalThis.platformRecords.some(r => r.id === entry.id)) globalThis.platformRecords.push(entry);
          if (globalThis.platformApps.loseReply) {
            globalThis.platformApps.loseReply = false;
            throw Error('lost reply');
          }
        } }) }) };` : '';
    if (!stub) return next(specifier, ctx);
    const real = new URL(specifier.replace(/\.js$/, '.ts'), ctx.parentURL).href;
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent('export * from ' + JSON.stringify(real) + ';' + stub) };
  } });
  t.after(() => { hook.deregister(); for (const k of ['platformActor','platformRecords','platformApps']) Reflect.deleteProperty(globalThis, k); });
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
  assert.equal(apps.loseReply,false);
  actor.kind = 'agent';
  Object.assign(actor, {gateway_employees:[{employee_id:'employee',slug:'helper',disabled_tools:['task_create'],trust_level:'standard'}]});
  for (const path of ['/','/tools/call']) for (const name of ['app_run_get','task_create','native_mentions_search']) {
    const params = {name, arguments:{}};
    const response = await mcpServerV1Routes.request(path, {method:'POST',
      headers:{'content-type':'application/json',authorization:'Bearer fixture'},
      body:JSON.stringify(path === '/' ? {jsonrpc:'2.0',id:1,method:'tools/call',params} : params)});
    assert.equal(response.status,403,name + ' ' + await response.text());
    assert.equal(records.length,1);
    assert.equal(records.pop().metadata.outcome,'refused');
  }
  actor.kind = 'human';
  actor.scopes = ['read:workspace','read:tasks'];
  for (const name of ['workspace_capabilities','task_get','tool_describe','parcel_read']) {
    const response = await mcpServerV1Routes.request('/', { method:'POST', headers:{
      'content-type':'application/json', authorization:'Bearer fixture',
      'MCP-Protocol-Version':'2026-07-28', 'Mcp-Method':'tools/call', 'Mcp-Name':name,
    }, body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{},_meta:{
      'io.modelcontextprotocol/protocolVersion':'2026-07-28','io.modelcontextprotocol/clientCapabilities':{},
    }}}) });
    const wire = await response.text();
    const {result} = JSON.parse(wire);
    assert.ok(result,wire);
    if (name === 'tool_describe') assert.deepEqual(JSON.parse(result.content[0].text),result.structuredContent);
    if (name === 'parcel_read') assert.deepEqual(JSON.parse(result.content[0].text),{count:1});
    assert.equal(apps.resolutions,name === 'parcel_read' ? 1 : 0);
    assert.equal(apps.calls,apps.resolutions);
  }
  actor.kind = 'oauth';
  actor.role = 'member';
  let count = 0, statements = 0;
  const id = (key:string) => createHash('sha256').update(key).digest('hex').slice(0,32);
  t.mock.method(pg.Pool.prototype, 'query', async ({text}: {text:string}) => {
    statements++;
    assert.match(text,/from "?tasks"?/i);
    const fields = text.split(/ from /i)[0]!.split(',').map(x => x.split('"').at(-2)!);
    return {rows:Array.from({length:count},(_,i) => {
      const row:Record<string,unknown> = {id:id('task'+i),org_id:'o',project_id:id('project'),number:i+1,
        title:'Parcel '+i,description:'',status:'todo',priority:'p1',assignee_id:'u',created_by:'u',
        is_deleted:false,metadata:{},created_at:'2026-01-01T00:00:00.000Z',updated_at:'2026-01-01T00:00:00.000Z'};
      return text.includes('FROM tasks t JOIN') ? row : fields.map(field => row[field] ?? null);
    })};
  });
  for (count of [1,20,50]) {
    statements = 0;
    const start = performance.now();
    const res = await mcpServerV1Routes.request('/', { method:'POST',
      headers:{'content-type':'application/json',authorization:'Bearer fixture'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'list_my_tasks',arguments:{limit:count}}}) });
    const wire = await res.text();
    const result = JSON.parse(wire).result;
    assert.ok(!result.isError,wire);
    assert.equal(JSON.parse(result.content[0].text).length,count);
    assert.equal(statements,1);
    t.diagnostic(JSON.stringify({profile:'list_my_tasks',count,statements,bytes:Buffer.byteLength(wire),ms:performance.now()-start,
      ...(process.env.PLATFORM_CATALOG_FIXTURE === '1' ? {wire} : {})}));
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

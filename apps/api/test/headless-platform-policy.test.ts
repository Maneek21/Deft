import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import pg from 'pg';
import test from 'node:test';
import { registerHooks } from 'node:module';
import { ActorLimits, guestReceiptIsSafe, callOutcome, canonicalName, finalHints, permittedRole } from '../src/lib/headless-platform-policy.js';

test('aliases and final hints cannot inherit authority', () => {
  for (const key of ['constructor', 'toString', '__proto__']) assert.equal(canonicalName(key, {}), '');
  assert.equal(canonicalName('old', { old: 'new' }), 'new');
  for (const [name, write, destructive] of [
    ['module_record_task_unlink',true,true], ['task_get', false, false], ['send_message', true, false], ['project_archive', true, true],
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

test('guest completion envelopes cannot carry an old projection',()=>{
  const text=JSON.stringify({status:'already_completed',replayed:true});
  const result={content:[{type:'text' as const,text}]};
  assert.ok(guestReceiptIsSafe(result,true));
  assert.ok(!guestReceiptIsSafe(result,false));
  assert.ok(!guestReceiptIsSafe({...result,isError:true},true));
  assert.ok(!guestReceiptIsSafe({content:[{type:'image' as 'text',text}]},true));
  assert.ok(!guestReceiptIsSafe({...result,structuredContent:{id:'old'}},true));
  assert.ok(!guestReceiptIsSafe({content:[...result.content,...result.content]},true));
  assert.ok(!guestReceiptIsSafe({content:[{type:'text',text:JSON.stringify({...JSON.parse(text),id:'old'})}]},true));
});

test('records separate refusal, pending approval, replay and uncertain writes',()=>{
  const answer=(text:string,isError=false)=>({content:[{type:'text' as const,text}],isError});
  assert.equal(callOutcome('task_create',answer('UNKNOWN_COMPLETION: check first',true)),'uncertain');
  assert.equal(callOutcome('task_bulk_update',{...answer('This attempt made no change.',true),
    structuredContent:{code:'ATTEMPT_NOT_APPLIED',retryable:true}}),'refused');
  assert.equal(callOutcome('task_create',answer('FORBIDDEN: private',true)),'refused');
  assert.equal(callOutcome('module_record_bulk_create',answer('{"status":"pending_retry_approval"}')),'pending');
  assert.equal(callOutcome('task_get',answer('{"status":"pending_retry_approval","replayed":true}')),'ok');
  assert.equal(callOutcome('task_create',answer('{}'),true),'replayed');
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
      const record = records.pop();
      assert.ok(!JSON.stringify(record).includes('should-never-appear'));
      assert.equal(record.metadata.idempotency_key,null);
      assert.match(record.metadata.idempotency_digest,/^sha256:[a-f0-9]{64}$/);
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
    const responseBody = await response.json() as any;
    if (name === 'native_mentions_search') {
      assert.equal(response.status,200);
      const refusal = responseBody.result ?? responseBody;
      assert.equal(refusal.isError,true);
      assert.match(refusal.content[0].text,/read:workspace/);
    } else assert.equal(response.status,403,name);
    assert.equal(records.length,1);
    assert.equal(records.pop().metadata.outcome,'refused');
  }
  for(const name of ['future_tool','mcp__deft__send_message','native_mentions_search']){
    Object.assign(actor,{gateway_employees:[{employee_id:'employee',slug:'helper',disabled_tools:['deft:post-messages-only']}]});
    const res=await mcpServerV1Routes.request('/tools/call',{method:'POST',
      headers:{'content-type':'application/json',authorization:'Bearer fixture'},body:JSON.stringify({name,arguments:{}})});
    assert.equal(res.status,403);
    assert.match(await res.text(),/disabled for this agent employee/);
    assert.equal(records.pop().metadata.outcome,'refused');
  }
  Object.assign(actor,{gateway_employees:[{employee_id:'employee',slug:'helper',disabled_tools:['task_create'],trust_level:'standard'}]});
  async function catalog(path:string, profile:string, cursor?:string) {
    const params = {cursor, _meta:{'deft/catalog':profile}};
    const res = await mcpServerV1Routes.request(path,{method:'POST',
      headers:{'content-type':'application/json',authorization:'Bearer fixture'},
      body:JSON.stringify(path === '/' ? {jsonrpc:'2.0',id:1,method:'tools/list',params} : params)});
    const wire = await res.text();
    const body = JSON.parse(wire);
    const result = body.result ?? body;
    assert.ok(Array.isArray(result.tools),wire);
    t.diagnostic(JSON.stringify({profile:actor.kind+'-'+profile,path,bytes:Buffer.byteLength(wire),count:result.tools.length,
      ...(process.env.PLATFORM_CATALOG_FIXTURE === '1' ? {wire} : {})}));
    return { ...result, bytes:Buffer.byteLength(wire) };
  }
  const {REMOTE_MCP_SCOPES} = await import('../src/lib/oauth-mcp.js');
  actor.scopes = [...REMOTE_MCP_SCOPES];
  for (const path of ['/','/tools/list']) {
    const names = new Set<string>();
    let cursor:string|undefined;
    do {
      const page = await catalog(path,'legacy',cursor);
      assert.ok(page.bytes <= 65536);
      for (const tool of page.tools) {
        assert.ok(!names.has(tool.name));
        assert.notEqual(tool.name,'task_create');
        assert.ok(!tool.inputSchema.properties?.caller_employee_slug);
        names.add(tool.name);
      }
      cursor = page.nextCursor;
    } while (cursor);
    assert.ok(names.has('send_message'));
  }
  for(const path of ['/','/tools/list']){
    const params={_meta:{'deft/static':true}};
    const response=await mcpServerV1Routes.request(path,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer fixture'},
      body:JSON.stringify(path==='/'?{jsonrpc:'2.0',id:1,method:'tools/list',params}:params)});
    const body=await response.json() as any;
    assert.ok(body.error && !body.tools && !body.result);
  }
  Object.assign(actor,{token_id:undefined,scopes:[],gateway_employees:[{employee_id:'employee',slug:'helper',disabled_tools:[]}]});
  const legacy=await catalog('/','legacy');
  assert.ok(legacy.bytes<=65536&&!legacy.nextCursor);
  actor.token_id='t';
  actor.kind = 'oauth';
  actor.role = 'member';
  for(const [scope,name] of [['write:tasks','task_create'],['write:messages','send_message']] as const){
    actor.scopes=[scope];
    const page=await catalog('/','legacy');
    const write=page.tools.find((tool:{name:string})=>tool.name===name);
    assert.match(write.description,/exact IDs.*never guess/i);
    assert.doesNotMatch(JSON.stringify(write.inputSchema),/resolve_(targets|project|space|member)/);
  }
  actor.scopes=[...REMOTE_MCP_SCOPES];
  const cancel=await mcpServerV1Routes.request('/',{method:'POST',
    headers:{'content-type':'application/json',authorization:'Bearer fixture'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'calendar_event_cancel',arguments:{event_id:'bad\0id'}}})});
  const answer=await cancel.text();
  assert.match(answer,/server error/i);
  assert.doesNotMatch(answer,/delete from|params:|bad/i);
  assert.equal(records.pop().metadata.outcome,'refused');
  for (const path of ['/','/tools/list']) {
    const group=await catalog(path,'group:tasks');
    assert.ok(group.bytes<=49152 && !group.nextCursor);
    assert.ok(group.tools.some((tool:any)=>tool.name==='task_create'));
    assert.ok(group.tools.every((tool:any)=>!['send_message','calendar_list'].includes(tool.name)));
    const reads = new Set<string>();
    let cursor:string|undefined;
    do {
      const read = await catalog(path,'read',cursor);
      assert.ok(read.bytes<=28672);
      for (const tool of read.tools) {
        assert.equal(tool.annotations.readOnlyHint,true);
        assert.ok(!reads.has(tool.name));
        reads.add(tool.name);
      }
      cursor=read.nextCursor;
    } while(cursor);
    const page = await catalog(path,'starter');
    assert.ok(page.tools.every((x:any)=>reads.has(x.name)));
    assert.ok(page.tools.length >= 10 && page.tools.length <= 15);
    assert.ok(page.bytes <= 24576 && !page.nextCursor);
    assert.ok(page.tools.every((x:any) => x.annotations.readOnlyHint));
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

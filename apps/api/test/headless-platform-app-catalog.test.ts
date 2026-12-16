import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

function fixture(i:number) {
  const tools = [{ key:'parcel_catalog_'+i, description:'Read a granted record', operation:'read', mode:'data',
    store_key:'records',resource_key:'customers',runtime_requirement_key:'provider',
    input_schema:{type:'object',additionalProperties:false,properties:{account:{type:'string'}}},
    account_input_key:'account',data_operations:['record_read'],input_pins:[],visibility:'delegated_tools' }];
  return { id:'g'+i,revision:1,installation_id:String(i),account_ref:'a',resource_binding_id:'r',
    store_key:'records',operations:['read'],active_version_id:'v',active_grant_snapshot_id:'s',
    sessions:[['session'+i,1,'a','r','connected']],binding_revision:1,availability:1,
    membership_revision:1,role:'member',tools,approved:tools };
}

test('live account and installation changes on both catalogs, including during a fill', async t => {
  let rows:ReturnType<typeof fixture>[] = [];
  let checks=0, reads=0, deny=false, change=false, missingGrant=false, fault="", reverse=false;
  const actor = { kind:'human',org_id:'o',user_id:'u',token_id:'personal',role:'member',scopes:['read:tasks'] };
  const db = {
    select:() => ({from:() => ({where:async () => {
      reads++;
      return [{id:actor.token_id,org_id:'o',user_id:actor.user_id,app_run_authorization_version:1}];
    }})}),
    execute:async () => { reads++; return {rows:structuredClone(rows)}; },
  };
  const gateway = {
    async toolAccounts(actor:unknown,targets:{installation_id:string}[]) {
      const results=await Promise.all(targets.map(target=>this.toolAccount(actor,target).catch(error=>{
        if(fault==='timeout')throw error;
        return undefined;
      })));
      if(fault==='revoke') rows[0]!.sessions[0]![1]=2;
      if(fault==='short') results.pop();
      return reverse?results.reverse():results;
    },
    async toolAccount(_actor:unknown,target:{ installation_id:string }) {
      checks++;
      if (deny) throw Error('unavailable');
      if (change) { change=false; rows[0]!.membership_revision++; }
      const id=target.installation_id;
      if(fault==='timeout'&&id==='1')throw Error('connection timeout');
      const row=rows[Number(id)]!;
      return { identity:'account-'+id,connection:{account_ref:'a',session_id:'session'+id,session_revision:1},expires_at:fault==='expired'&&id==='1'?Date.now()-1:Date.now()+10000,scope:{org_id:'o',installation_id:id,app_version_id:row.active_version_id,
        grant_snapshot_id:'s',resource_binding_id:'r'},delegated_grant:missingGrant ? undefined : {id:'g'+id,revision:row.revision} };
    },
  };
  Object.assign(globalThis,{platformFixture:{actor,db,gateway}});
  const hook = registerHooks({resolve(specifier,ctx,next) {
    const route = ctx.parentURL?.endsWith('/routes/mcp-server-v1.ts');
    const discovery = ctx.parentURL?.endsWith('/lib/app-installed-tool-discovery.ts');
    const fixture = route && specifier === '../lib/mcp-token.js'
      ? 'export const resolveMcpPrincipal = async () => globalThis.platformFixture.actor;'
      : discovery && specifier === './db.js' ? 'export const db = globalThis.platformFixture.db;'
      : discovery && specifier === './app-integration-runtime-gateway.js'
        ? 'export const getAppIntegrationDataGateway = () => globalThis.platformFixture.gateway;' : '';
    if (!fixture) return next(specifier,ctx);
    const real = new URL(specifier.replace(/\.js$/,'.ts'),ctx.parentURL).href;
    return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent((route ? 'export * from '+JSON.stringify(real)+';' : '')+fixture)};
  }});
  t.after(() => { hook.deregister(); Reflect.deleteProperty(globalThis,'platformFixture'); });
  const {mcpServerV1Routes} = await import('../src/routes/mcp-server-v1.js');
  async function list(path:string) {
    const response = await mcpServerV1Routes.request(path,{method:'POST',
      headers:{'content-type':'application/json',authorization:'Bearer fixture'},
      body:JSON.stringify(path === '/' ? {jsonrpc:'2.0',id:1,method:'tools/list'} : {})});
    const body=await response.json() as any;
    if (body.error) {assert.notEqual(response.status,429);return undefined;}
    const tools=(body.result ?? body).tools as { name:string }[];
    return tools.filter(t => t.name.startsWith('parcel_catalog_')).map(t => t.name).sort();
  }
  for (const path of ['/','/tools/list']) for (const size of [0,10,50]) for (const concurrency of [1,4]) {
    // Each transport exercises 75 admissions. Use separate authenticated owners
    // so this cold/warm matrix stays within the per-owner minute limit.
    actor.user_id=path==='/'?'rpc-owner':'legacy-owner';
    actor.token_id=actor.user_id+'-token';
    rows=Array.from({length:size},(_,i)=>fixture(i));
    for (const phase of ['cold','warm','changed','lost permission','uninstalled']) {
      if (phase === 'changed') for (const row of rows) { row.revision++; row.active_version_id='v2'; }
      deny=phase === 'lost permission';
      if (phase === 'uninstalled') rows=[];
      checks=reads=0;
      const catalogs=await Promise.all(Array.from({length:concurrency},()=>list(path)));
      for (const names of catalogs) assert.deepEqual(names,deny ? [] : rows.map(row=>row.tools[0]!.key).sort());
      assert.equal(checks,rows.length*concurrency);
      assert.equal(reads,(rows.length ? 3 : 2)*concurrency);
      t.diagnostic(JSON.stringify({path,size,concurrency,phase,outerReads:reads,liveGatewayCalls:checks}));
    }
  }
  rows=[fixture(0)];
  missingGrant=true;
  for(const path of ['/','/tools/list']) assert.deepEqual(await list(path),[]);
  missingGrant=false;
  change=true;
  assert.equal(await list('/'),undefined);
  const {resolveInstalledTool}=await import('../src/lib/app-installed-tool-discovery.js');
  const caller={...actor,kind:'personal_mcp' as const};
  for(const path of ['/','/tools/list']){
    rows=[fixture(0),fixture(1)];
    fault='short';
    assert.equal(await list(path),undefined);
    fault='';
    reverse=true;
    assert.equal(await list(path),undefined);
    reverse=false;
    fault='revoke';
    assert.equal(await list(path),undefined);
    rows=[fixture(0),fixture(1)];
    rows[1]!.tools[0]!.key='parcel_catalog_0';
    fault='expired';
    assert.equal(await list(path),undefined);
    await assert.rejects(resolveInstalledTool('parcel_catalog_0',caller,[]));
    fault='timeout';
    assert.equal(await list(path),undefined);
    await assert.rejects(resolveInstalledTool('parcel_catalog_0',caller,[]));
    fault='';
    assert.deepEqual(await list(path),[]);
    assert.equal(await resolveInstalledTool('parcel_catalog_0',caller,[]),undefined);
    await assert.rejects(resolveInstalledTool('parcel_catalog_0',{...caller,user_id:''},[]));
  }
});

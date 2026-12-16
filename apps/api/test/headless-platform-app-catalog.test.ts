import {appDataDenied} from '../src/lib/app-data-authority.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import {DirectDeploymentError} from '../src/lib/headless-platform-deployment.js';

function fixture(i:number) {
  const tools = [{ key:'parcel_catalog_'+i, description:'Read a granted record', operation:'read', mode:'data',
    store_key:'records',resource_key:'customers',runtime_requirement_key:'provider',
    input_schema:{type:'object',additionalProperties:false,properties:{account:{type:'string'}}},
    account_input_key:'account',data_operations:['record_read'],input_pins:[],visibility:'delegated_tools' }];
  return { id:'g'+i,revision:1,installation_id:String(i),account_ref:'a',resource_binding_id:'r',
    store_key:'records',operations:['read'],active_version_id:'v',active_grant_snapshot_id:'s',
    registration_id:'reg',runtime_epoch:1,reviewed_profile:'profile',reviewed_transport:'transport',
    sessions:[['session'+i,1,'a','r','connected']],evidence_present:true,binding_revision:1,availability:1,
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
      const results=await Promise.all(targets.map(target=>this.toolAccount(actor,target)));
      if(fault==='revoke') rows[0]!.sessions[0]![1]=2;
      if(fault==='short') results.pop();
      if(fault==='sparse')delete results[0];
      if(fault==='competing')rows[0]!.binding_revision++;
      return reverse?results.reverse():results;
    },
    async toolAccount(_actor:unknown,target:{ installation_id:string;account_ref?:string }) {
      checks++;
      if(['principal','overflow','ambiguous','drift'].includes(fault)&&target.installation_id==='1')throw appDataDenied();
      if (deny || (fault==='missing scalar' && target.installation_id==='1')) return undefined;
      if (change) { change=false; rows[0]!.membership_revision++; }
      const id=target.installation_id;
      if(fault==='timeout'&&id==='1')throw Error('connection timeout');
      const n=target.account_ref==='b'?1:Number(id);
      const row=rows[n]!;
      return { identity:'account-'+n,connection:{account_ref:row.account_ref,session_id:'session'+n,session_revision:1},expires_at:fault==='expired'&&id==='1'?Date.now()-1:Date.now()+10000,scope:{org_id:'o',installation_id:id,app_version_id:row.active_version_id,
        grant_snapshot_id:'s',resource_binding_id:'r',runtime_registration_id:'reg',runtime_epoch:1,profile_digest:'profile'},
        delegated_grant:missingGrant ? undefined : {id:'g'+n,revision:row.revision} };
    },
  };
  let deployments=0,unsupported='';
  Object.assign(globalThis,{platformFixture:{actor,db,gateway,directDeployment:async()=>{
    deployments++;
    if(fault==='invalid'||fault==='temporary')throw new DirectDeploymentError(fault);
    return {verify(){},supports:(scope:any,transport:string)=>scope.installation_id!==unsupported&&transport==='transport'};
  }}});
  const hook = registerHooks({resolve(specifier,ctx,next) {
    const route = ctx.parentURL?.endsWith('/routes/mcp-server-v1.ts');
    const discovery = ctx.parentURL?.endsWith('/lib/app-installed-tool-discovery.ts');
    const fixture = route && specifier === '../lib/mcp-token.js'
      ? 'export const resolveMcpPrincipal = async () => globalThis.platformFixture.actor;'
      : route && specifier==='../lib/db.js' ? 'export const db={insert:()=>({values:()=>({onConflictDoNothing:async()=>{}})})};'
      : discovery && specifier === './db.js' ? 'export const db = globalThis.platformFixture.db;'
      : discovery && specifier === './headless-platform-deployment.js' ? 'export const directDeployment = globalThis.platformFixture.directDeployment;'
      : discovery && specifier === './app-integration-runtime-gateway.js'
        ? 'export const getAppIntegrationDataGateway = () => globalThis.platformFixture.gateway;' : '';
    if (!fixture) return next(specifier,ctx);
    const real = new URL(specifier.replace(/\.js$/,'.ts'),ctx.parentURL).href;
    return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent((route||specifier==='./headless-platform-deployment.js' ? 'export * from '+JSON.stringify(real)+';' : '')+fixture)};
  }});
  t.after(() => { hook.deregister(); Reflect.deleteProperty(globalThis,'platformFixture'); });
  const {mcpServerV1Routes} = await import('../src/routes/mcp-server-v1.js');
  async function list(path:string) {
    const response = await mcpServerV1Routes.request(path,{method:'POST',
      headers:{'content-type':'application/json',authorization:'Bearer fixture'},
      body:JSON.stringify(path === '/' ? {jsonrpc:'2.0',id:1,method:'tools/list'} : {})});
    const body=await response.json() as any;
    if (body.error) {
      assert.notEqual(response.status,429);
      assert.equal(body.error.message,'Refresh the tool list and try again.');
        assert.equal(body.error.data?.code??body.error.code,'CATALOG_CHANGED');
      return undefined;
    }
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
      checks=reads=deployments=0;
      const catalogs=await Promise.all(Array.from({length:concurrency},()=>list(path)));
      for (const names of catalogs) assert.deepEqual(names,deny && size ? undefined : rows.map(row=>row.tools[0]!.key).sort());
      assert.equal(checks,rows.length*concurrency);
      // Keep the original fill count and charge one additional snapshot
      // after recording only when an installed catalog can be disclosed.
      const disclosureReads=rows.length&&!deny?concurrency:0;
      assert.equal(reads,(rows.length ? 3 : 2)*concurrency+disclosureReads);
      if(!deny)assert.equal(deployments,rows.length?concurrency:0);
      t.diagnostic(JSON.stringify({path,size,concurrency,phase,outerReads:reads,liveGatewayCalls:checks}));
    }
  }
  rows=[fixture(0)];
  // Keep the original quota matrix intact. The extra eligibility checks
  // belong to an independent personal credential.
  const previous={user_id:actor.user_id,token_id:actor.token_id};
  actor.user_id='deployment-owner';
  actor.token_id='deployment-token';
  unsupported='0';
  for(const path of ['/','/tools/list'])assert.deepEqual(await list(path),[]);
  rows=[fixture(0),fixture(1)];
  for(const path of ['/','/tools/list'])assert.deepEqual(await list(path),['parcel_catalog_1']);
  for(const path of ['/','/tools/list']){
    fault='invalid';
    assert.deepEqual(await list(path),[]);
    fault='temporary';
    const res=await mcpServerV1Routes.request(path,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer fixture'},
      body:JSON.stringify(path==='/'?{jsonrpc:'2.0',id:'retry',method:'tools/list'}:{})});
    assert.equal(res.status,503);
    assert.equal(res.headers.get('retry-after'),'1');
    const body=await res.json() as any;
    assert.equal(body.error.data?.code??body.error.code,'APP_REGISTRY_UNAVAILABLE');
    assert.doesNotMatch(JSON.stringify(body),/parcel_catalog|installation_id|account_ref/);
  }
  fault='';
  unsupported='';
  for(const patch of [{registration_id:'changed'},{runtime_epoch:2},{reviewed_profile:'changed'},{reviewed_transport:'changed'}]){
    rows=[{...fixture(0),...patch}];
    for(const path of ['/','/tools/list'])assert.deepEqual(await list(path),[]);
  }
  rows=[fixture(0)];
  Object.assign(actor,previous);
  missingGrant=true;
  for(const path of ['/','/tools/list']) assert.equal(await list(path),undefined);
  missingGrant=false;
  change=true;
  assert.equal(await list('/'),undefined);
  const {resolveInstalledTool}=await import('../src/lib/app-installed-tool-discovery.js');
  const caller={...actor,kind:'personal_mcp' as const};
  const collisionRefusals:unknown[]=[];
  for(const path of ['/','/tools/list']){
    rows=[fixture(0),fixture(1)];
    rows[1]!.evidence_present=false;
    assert.equal(await list(path),undefined);
    rows[1]!.evidence_present=true;
    for(fault of ['short','sparse','competing'])assert.equal(await list(path),undefined);
    fault='';
    reverse=true;
    assert.equal(await list(path),undefined);
    reverse=false;
    fault='revoke';
    assert.equal(await list(path),undefined);
    rows=[fixture(0),fixture(1)];
    rows[1]!.tools[0]!.key='parcel_catalog_0';
    for(fault of ['principal','overflow','ambiguous','drift']){
      assert.equal(await list(path),undefined);
      await assert.rejects(resolveInstalledTool('parcel_catalog_0',caller,[]));
    }
    fault='';
    const checksBefore=checks;
    rows[1]!.sessions[0]![2]='unrelated';
    assert.equal(await list(path),undefined);
    await assert.rejects(resolveInstalledTool('parcel_catalog_0',caller,[]));
    assert.equal(checks,checksBefore);
    rows[1]!.sessions[0]![2]='a';
    fault='expired';
    assert.equal(await list(path),undefined);
    await assert.rejects(resolveInstalledTool('parcel_catalog_0',caller,[]));
    async function refusal(){
      const params={name:'parcel_catalog_0',arguments:{}};
      const res=await mcpServerV1Routes.request(path==='/'?'/':'/tools/call',{method:'POST',
        headers:{'content-type':'application/json',authorization:'Bearer fixture'},
        body:JSON.stringify(path==='/'?{jsonrpc:'2.0',id:1,method:'tools/call',params}:params)});
      const body=await res.json() as any;
      const result=body.result??body;
      assert.equal(result.isError,true);
      assert.match(result.content[0].text,/No action was attempted/);
      if(!fault)collisionRefusals.push(result);
    }
    await refusal();
    fault='missing scalar';
    await assert.rejects(resolveInstalledTool('parcel_catalog_0',caller,[]));
    fault='timeout';
    assert.equal(await list(path),undefined);
    await assert.rejects(resolveInstalledTool('parcel_catalog_0',caller,[]));
    fault='';
    assert.deepEqual(await list(path),[]);
    await assert.rejects(resolveInstalledTool('parcel_catalog_0',caller,[]),{message:'APP_INSTALLED_TOOL_UNAVAILABLE'});
    await assert.rejects(resolveInstalledTool('parcel_catalog_0',{...caller,user_id:''},[]));
    await refusal();
    rows[1]!.installation_id='0';
    rows[1]!.account_ref='b';
    rows[1]!.sessions[0]![2]='b';
    assert.deepEqual(await list(path),['parcel_catalog_0']);
    const execute=await resolveInstalledTool('parcel_catalog_0',caller,[]);
    assert.ok(execute);
    await assert.rejects(execute({}),/VALIDATION_ERROR/);
    rows[1]!.tools[0]!.description='other signed schema';
    assert.deepEqual(await list(path),[]);
    await assert.rejects(resolveInstalledTool('parcel_catalog_0',caller,[]),{message:'APP_INSTALLED_TOOL_UNAVAILABLE'});
    await refusal();
  }
  assert.deepEqual(collisionRefusals,Array.from({length:4},()=>({
    content:[{type:'text',text:'Tool access could not be verified. Refresh tools/list. No action was attempted.'}],isError:true,
  })));
});

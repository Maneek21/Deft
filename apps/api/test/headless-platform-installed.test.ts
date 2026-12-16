import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID as uuid} from 'node:crypto';
import {registerHooks} from 'node:module';

test('installed execution keeps the verified target through the last wait on both transports',async t=>{
  const actor={kind:'human',org_id:uuid(),user_id:uuid(),token_id:uuid(),role:'member',scopes:['read:tasks']};
  const installation=uuid(),version=uuid(),snapshot=uuid(),digest='sha256:'+'a'.repeat(64);
  const tool={key:'parcel_read',description:'Read an approved parcel',operation:'read',mode:'data',store_key:'records',
    resource_key:'inbox',runtime_requirement_key:'provider',account_input_key:'account',
    input_schema:{type:'object',additionalProperties:false,properties:{account:{type:'string'},record_id:{type:'string'}}},
    data_operations:['record_read'],input_pins:[{operation:'record_read',outer_key:'record_id',inner_field:'record_id',required:false}],visibility:'delegated_tools'};
  const catalog={...tool,key:'parcel_accounts',mode:'catalog',data_operations:[],input_pins:[],input_schema:{type:'object',additionalProperties:false,properties:{}}};
  Reflect.deleteProperty(catalog,'account_input_key');
  const tools=[tool,catalog];
  const accounts=['alpha','beta'].map(account_ref=>{
    const id=uuid(),binding=uuid(),session=uuid();
    return {identity:uuid(),expires_at:Date.now()+120000,delegated_grant:{id,revision:1,digest},
      authority:{consent_id:id,consent_digest:digest,data_policy_digest:digest},
      connection:{session_id:session,session_revision:1,runtime_session_ref:'runtime_ref',account_ref},
      scope:{org_id:actor.org_id,owner_user_id:actor.user_id,installation_id:installation,app_version_id:version,grant_snapshot_id:snapshot,
        package_digest:digest,grant_snapshot_digest:digest,lifecycle_epoch:1,grant_epoch:1,target_key:'primary',resource_key:'inbox',
        resource_binding_id:binding,runtime_registration_id:uuid(),operator_user_id:uuid(),runtime_epoch:1,profile_digest:digest,
        consent_expires_at:new Date(Date.now()+86400000).toISOString()}};
  });
  const base=accounts.map(({scope,delegated_grant,connection})=>({
    id:delegated_grant.id,revision:1,installation_id:installation,account_ref:connection.account_ref,
    resource_binding_id:scope.resource_binding_id,store_key:'records',operations:['read'],active_version_id:version,
    active_grant_snapshot_id:snapshot,sessions:[[connection.session_id,1,connection.account_ref,scope.resource_binding_id,'connected']],
    evidence_present:true,tools,approved:tools,
  }));
  let rows=structuredClone(base),fault='',effects=0,begins=0,metadata:any;
  const records:any[]=[];
  const gateway={
    async toolAccount(_:unknown,target:any){
      if(fault==='registry-sibling'&&target.account_ref==='alpha')throw Error('registry unavailable');
      const a=structuredClone(accounts.find(a=>a.connection.account_ref===target.account_ref)!);
      if(target.resource_binding_id){
        assert.equal(target.resource_binding_id,a.scope.resource_binding_id);
        if(fault==='grant')a.delegated_grant.id=uuid();
        if(fault==='session')a.connection.session_id=uuid();
        if(fault==='binding')a.scope.resource_binding_id=uuid();
        if(fault==='version')a.scope.app_version_id=uuid();
        if(fault==='identity')a.identity=uuid();
      }
      return a;
    },
    async toolAccounts(actor:unknown,targets:any[]){return Promise.all(targets.map(target=>this.toolAccount(actor,target)));},
  };
  const db={execute:async()=>({rows:structuredClone(rows)}),
    select:()=>({from:()=>({where:async()=>[{...actor,id:actor.token_id,app_run_authorization_version:1,
      manifest:{integration_tools:tools},canonical_snapshot:{integration_tools:tools}}]})}),
    insert:()=>({values:(row:any)=>({onConflictDoNothing:async()=>records.push(row)})})};
  const f={actor,db,gateway,begin(m:any){
      begins++;metadata=m;
      if(fault==='late-collision')rows.push({...base[0]!,installation_id:uuid()});
      if(fault==='late-revoke')rows.pop();
      if(fault==='registry-after-journal')fault='registry-unavailable';
      return fault!=='review';
    },
    read:()=>{
      if(fault==='callback-removal')fault='registry-unavailable';
      return {metadata,state:fault==='review'?'completed':'inflight',prepared:{},run_id:null};
    },
    registry(){
      if(fault==='registry-unavailable')throw Error('registry unavailable');
      if(fault==='revoke')rows.pop();
      if(fault==='collision')rows.push({...base[0]!,installation_id:uuid()});
      if(fault==='declaration')rows[0]!.tools[0]!.description='changed';
      return {authenticate:()=>{},integrationToolRuntime:()=>({request:async(outer:any)=>{
        effects++;
        assert.equal(outer.connection.account_ref,'beta');
        assert.equal(outer.scope.resource_binding_id,accounts[1]!.scope.resource_binding_id);
        return {schema_version:'deft.app_integration_tool_result.v1',request_id:outer.request_id,tool_key:tool.key,
          tool_operation:'read',store_key:'records',input_digest:metadata.input_digest,
          outcome:fault==='indeterminate'?'indeterminate':'completed',value:{review_required:true,state:'indeterminate'}};
      }})};
    }};
  Object.assign(globalThis,{installedFixture:f});
  const hook=registerHooks({resolve(s,c,next){
    if(!/\/(mcp-server-v1|app-installed-tool-discovery|app-integration-tool-runtime)\.ts$/.test(c.parentURL??''))return next(s,c);
    const stub=s.endsWith('/db.js')?'export const db=f.db;':s.endsWith('/mcp-token.js')?'export const resolveMcpPrincipal=async()=>f.actor;':
      s==='./app-integration-runtime-gateway.js'?'export const getAppIntegrationDataGateway=()=>f.gateway;':
      s==='./app-integration-tool-store.js'?'export const beginIntegrationTool=f.begin,readIntegrationTool=f.read,finishIntegrationTool=async()=>{};':
      s==='./app-connection-session-registry.js'?'export const getAppConnectionSessionRegistry=async()=>f.registry();':'';
    if(!stub)return next(s,c);
    const real=new URL(s.replace(/\.js$/,'.ts'),c.parentURL).href;
    return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent('export * from '+JSON.stringify(real)+';const f=globalThis.installedFixture;'+stub)};
  }});
  t.after(()=>{hook.deregister();Reflect.deleteProperty(globalThis,'installedFixture');});
  const {mcpServerV1Routes}=await import('../src/routes/mcp-server-v1.js');
  const {installedJournalOutcome}=await import('../src/lib/app-integration-tool-runtime.js');
  for(const state of ['indeterminate','inflight'] as const){
    assert.equal(installedJournalOutcome({state,prepared:null,run_id:null}),'indeterminate');
  }
  assert.equal(installedJournalOutcome({state:'completed',prepared:null,run_id:null}),'replayed');
  for(const account of accounts)account.expires_at=Date.now()+120000;
  for(const path of ['/','/tools/call']){
    const call=async(args:unknown,name=tool.key)=>{
      const params={name,arguments:args};
      const before=records.length;
      const response=await mcpServerV1Routes.request(path,{method:'POST',headers:{authorization:'Bearer fixture','content-type':'application/json'},
        body:JSON.stringify(path==='/'?{jsonrpc:'2.0',id:1,method:'tools/call',params}:params)});
      const body=await response.json() as any;
      assert.equal(records.length,before+1);
      return {result:body.result??body,record:records.at(-1).metadata};
    };
    fault='';rows=structuredClone(base);
    const start=effects,initial=begins;
    for(const args of [{},{account:'foreign'}]){
      const {result,record}=await call(args);
      assert.match(result.content[0].text,/alpha.*beta/);
      assert.doesNotMatch(result.content[0].text,/foreign/);
      assert.equal(record.outcome,'refused');
    }
    const invalid=await call({account:'alpha',unknown:true});
    assert.match(invalid.result.content[0].text,/VALIDATION_ERROR/);
    assert.equal(invalid.record.outcome,'refused');
    assert.equal(begins,initial);
    const listing=await call({},catalog.key);
    assert.deepEqual(JSON.parse(listing.result.content[0].text).accounts.map((a:any)=>a.account_ref),['alpha','beta']);
    assert.doesNotMatch(listing.result.content[0].text,/resource_binding_id|session_id|delegated_grant/);
    for(fault of ['grant','session','binding','version','identity','collision','declaration','revoke','registry-sibling','registry-unavailable']){
      rows=structuredClone(base);
      const {result,record}=await call({account:'beta'});
      assert.equal(result.isError,true,fault);
      assert.equal(record.outcome,'refused',fault);
      assert.equal(effects,start);
    }
    assert.equal(begins,initial,'preflight drift cannot write the invocation journal');
    for(fault of ['late-collision','late-revoke','registry-after-journal']){
      rows=structuredClone(base);
      const {result,record}=await call({account:'beta'});
      assert.equal(result.isError,true);
      assert.equal(record.outcome,'refused');
      assert.equal(effects,start);
    }
    rows=structuredClone(base);
    for(fault of ['review','indeterminate','completed']){
      const {record}=await call({account:'beta'});
      assert.equal(record.outcome,fault==='review'?'review_required':fault==='completed'?'ok':fault);
      assert.equal(record.phase,fault==='review'?'replay':'dispatch');
      assert.equal(record.success,fault==='completed');
    }
    assert.equal(effects,start+2);
    const {assertInstalledContinuation}=await import('../src/lib/app-installed-tool-discovery.js');
    await assertInstalledContinuation(metadata);
    const {integrationToolAuthority}=await import('../src/lib/app-integration-tool-runtime.js');
    const {integrationDigest}=await import('../src/lib/app-integration-tool-journal.js');
    const inner={operation:'record_read',input:{store_key:'records',record_id:metadata.envelope.request_id}};
    const callback={...metadata.envelope,schema_version:'deft.app_integration_tool_authority.v1',input_digest:metadata.input_digest,
      inner:{...inner,store_key:'records',input_digest:integrationDigest(inner)}};
    assert.equal((await integrationToolAuthority(callback,undefined)).allowed,true);
    fault='callback-removal';
    await assert.rejects(integrationToolAuthority(callback,undefined),/registry unavailable/);
    fault='';
    rows.push({...base[0]!,installation_id:uuid()});
    await assert.rejects(assertInstalledContinuation(metadata));
    rows=structuredClone(base);
    await assert.rejects(assertInstalledContinuation({...metadata,target:{...metadata.target,account_ref:'alpha'}}));
    fault='registry-sibling';
    const {installedToolSchemas,resolveInstalledTool,executeInstalledTool}=await import('../src/lib/app-installed-tool-discovery.js');
    const caller={...actor,kind:'personal_mcp' as const};
    await assert.rejects(installedToolSchemas(caller),/registry unavailable/);
    await assert.rejects(resolveInstalledTool(tool.key,caller,[]),/registry unavailable/);
    await assert.rejects(executeInstalledTool(tool.key,{account:'beta'},caller),/registry unavailable/);
    await assert.rejects(assertInstalledContinuation(metadata),/registry unavailable/);
    assert.equal(effects,start+2);
  }
});

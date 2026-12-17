import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID as uuid} from 'node:crypto';
import {registerHooks} from 'node:module';
import {PgDialect} from 'drizzle-orm/pg-core';
import {AppError} from '../src/lib/app-errors.js';

test('installed execution keeps the verified target through the last wait on both transports',async t=>{
  const actor={kind:'human',org_id:uuid(),user_id:uuid(),token_id:uuid(),role:'member',scopes:['read:tasks']};
  const installation=uuid(),version=uuid(),snapshot=uuid(),digest='sha256:'+'a'.repeat(64);
  const tool={key:'parcel_read',description:'Read an approved parcel',operation:'read',mode:'data',store_key:'records',
    resource_key:'inbox',runtime_requirement_key:'provider',account_input_key:'account',
    input_schema:{type:'object',additionalProperties:false,properties:{account:{type:'string'},record_id:{type:'string'}}},
    data_operations:['record_read'],input_pins:[{operation:'record_read',outer_key:'record_id',inner_field:'record_id',required:false}],visibility:'delegated_tools'};
  const catalog={...tool,key:'parcel_accounts',mode:'catalog',data_operations:[],input_pins:[],input_schema:{type:'object',additionalProperties:false,properties:{}}};
  Reflect.deleteProperty(catalog,'account_input_key');
  const write={...tool,key:'parcel_draft',operation:'draft',data_operations:['record_create'],input_pins:[]};
  const source={...tool,key:'parcel_source',source_input_key:'record_id'};
  const mirror={...write,key:'parcel_mirror',mode:'review',action_key:'parcel_action',data_operations:['prepare_record_mirror'],
    input_pins:[{operation:'prepare_record_mirror',outer_key:'record_id',inner_field:'record_id',required:true}]};
  const status={...write,key:'parcel_status',mode:'status',data_operations:[],status_tool_key:mirror.key,status_input_pins:{record_id:'record_id'}};
  const review={...mirror,key:'parcel_review',data_operations:['prepare_action'],
    input_pins:[{operation:'prepare_action',outer_key:'record_id',inner_field:'record_id',required:true}]};
  const signedStatus={...status,key:'parcel_review_status',status_tool_key:review.key};
  const tools=[tool,catalog,write,source,mirror,status,review,signedStatus];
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
    resource_binding_id:scope.resource_binding_id,store_key:'records',operations:['read','draft'],active_version_id:version,
    active_grant_snapshot_id:snapshot,sessions:[[connection.session_id,1,connection.account_ref,scope.resource_binding_id,'connected']],
    evidence_present:true,tools,approved:tools,registration_id:scope.runtime_registration_id,
    runtime_epoch:scope.runtime_epoch,reviewed_profile:digest,reviewed_transport:'original',
  }));
  let rows=structuredClone(base),fault='',effects=0,begins=0,metadata:any;
  const records:any[]=[];
  const dialect=new PgDialect();
  let locked=false,transactions=0,updates=0,violation=false,listed=0;
  const persisted=new Map<string,any>();
  let file='active',lookup='',statusReads=0,original:any,replaceOnSnapshot=false;
  const run=uuid(),recordId=uuid();
  const secondId=uuid(),secondRun=uuid();
  let drift='',controller=new AbortController();
  let dispatched=false,afterInsert=false;
  let clockJump=false,shareLocks=0;
  const now=Date.now;
  t.after(()=>{Date.now=now;});
  const external=()=>{if(locked){violation=true;throw Error('external work in transaction');}};
  const gateway={
    async toolAccount(_:unknown,target:any){
      external();
      if(fault==='typed-registry'&&target.account_ref==='alpha')throw new AppError('secret','APP_CONNECTION_PROFILE_UNAVAILABLE',503);
      if(fault==='database'&&target.account_ref==='alpha')throw Object.assign(Error('secret'),{severity:'ERROR',code:'57014'});
      if(fault==='ordinary-denial'&&target.account_ref==='alpha')throw new AppError('secret','APP_ACCESS_DENIED',403);
      if(fault==='registry-sibling'&&target.account_ref==='alpha')throw Error('registry unavailable');
      const a=structuredClone(accounts.find(a=>a.connection.account_ref===target.account_ref)!);
      if(target.resource_binding_id){
        assert.equal(target.resource_binding_id,a.scope.resource_binding_id);
        if(fault==='grant')a.delegated_grant.id=uuid();
        if(fault==='session')a.connection.session_id=uuid();
        if(fault==='binding')a.scope.resource_binding_id=uuid();
        if(fault==='version')a.scope.app_version_id=uuid();
        if(fault==='identity')a.identity=uuid();
        if(fault==='dispatch-expired'&&afterInsert||fault==='completion-expired'&&dispatched)a.expires_at=now()-1;
      }
      return a;
    },
    async toolAccounts(actor:unknown,targets:any[]){listed+=targets.length;return Promise.all(targets.map(target=>this.toolAccount(actor,target)));},
  };
  const db={execute:async(query:any)=>{
      if(fault==='visibility')throw Error('visibility unavailable');
      if(clockJump)Date.now=()=>now()+31000;
      const {sql,params}=dialect.sqlToQuery(query);
      if(replaceOnSnapshot&&sql.includes('WITH custody')){
        replaceOnSnapshot=false;
        file='changed';
      }
      if(lookup&&sql.startsWith('SELECT j.request_id')){
        statusReads++;
        assert.ok(params.includes(review.key));
        assert.ok(params.includes(original.metadata.field_digests.record_id));
        if(lookup.startsWith('late'))file='changed';
        if(lookup==='late-empty')return {rows:[]};
        const row={request_id:original.metadata.envelope.request_id,accepted_run_id:run,state:'completed',safe_outcome:'approved'};
        return {rows:lookup.endsWith('many')?[row,{...row,request_id:secondId,accepted_run_id:secondRun}]:[row]};
      }
      if(sql.includes('SELECT DISTINCT g.account_ref'))return {rows:rows.map(row=>({...row,manifest:{integration_tools:tools}}))};
      if(sql.startsWith('SELECT * FROM app_integration_data_invocations')){
        const saved=persisted.get(params[0] as string);
        if(!saved)return {rows:[]};
        const {context}=saved;
        return {rows:[{...saved,org_id:context.caller.org_id,owner_user_id:context.caller.user_id,
          request_id:context.envelope.request_id,input_digest:context.input_digest,authority_identity:context.authority_identity,
          prepared_locator:null,accepted_run_id:null}]};
      }
      if(sql.startsWith('INSERT INTO app_integration_data_invocations')){
        assert.match(sql,/ON CONFLICT\(request_id\) DO NOTHING/);
        const context=JSON.parse(params.find(p=>typeof p==='string'&&p.startsWith('{')) as string);
        const id=context.envelope.request_id;
        if(persisted.has(id))return {rows:[]};
        persisted.set(id,{context,state:'inflight',revision:1});
        if(fault==='store-ack')throw Error('insert acknowledgement lost');
        return {rows:[{request_id:id}]};
      }
      if(/UPDATE app_integration_data_invocations/.test(sql)){
        assert.equal(metadata.caller.kind,'defty','personal terminal updates require a bounded transaction');
        assert.equal(params[0],'completed');
        return {rows:[{request_id:metadata.envelope.request_id}]};
      }
      return {rows:structuredClone(rows)};
    },
    transaction:async(work:Function)=>{
      transactions++;
      assert.equal(locked,false);
      locked=true;
      const commands:string[]=[];
      try{
        const result=await work({execute:async(query:any)=>{
          const {sql,params}=dialect.sqlToQuery(query);
          commands.push(sql);
          if(sql.startsWith('SELECT set_config')){
            assert.equal(commands.length,1);
            assert.equal(sql.match(/set_config\(/g)?.length,2);
            assert.equal(sql.match(/,\s*true\)/g)?.length,2);
            assert.match(sql,/least\(nullif\(setting::int,0\),100\)/);
            assert.match(sql,/least\(nullif\(setting::int,0\),750\)/);
            return {rows:[]};
          }
          if(!commands.some(s=>s.includes('lock_timeout'))||!commands.some(s=>s.includes('statement_timeout')))violation=true;
          if(sql.includes('FOR SHARE')){
            assert.ok(commands.at(-2)?.includes('FOR UPDATE'));
            assert.match(sql,/FOR SHARE OF .* NOWAIT/);
            for(const table of ['mcp_tokens','org_members','app_integration_principal_grants','app_installations','app_resource_bindings',
              'app_runtime_registrations','app_owner_connection_admissions','app_connection_sessions','app_connection_forms',
              'app_connection_consent_continuations','capability_provider_snapshots'])assert.ok(sql.includes(table),table);
            shareLocks++;
            return {rows:rows.map(row=>({id:row.id}))};
          }
          if(sql.includes('FOR UPDATE')){
            if(!sql.includes('revision=1')||!sql.includes("state='inflight'")||!sql.includes('NOWAIT'))violation=true;
            for(const key of ['org_id','owner_user_id','principal_kind','principal_id','installation_id','authority_identity','input_digest','context=']){
              if(!sql.includes(key))violation=true;
            }
            if(!params.includes(JSON.stringify(metadata)))violation=true;
            if(fault==='remove-on-lock')fault='registry-unavailable';
            if(fault==='replace-on-lock')fault='replaced';
            if(fault==='protocol-on-lock')fault='protocol-changed';
            if(fault==='revoke-on-lock')rows.pop();
            if(['lost','callback-end','revision'].includes(fault))return {rows:[]};
            const saved=persisted.get(params[0] as string);
            if(saved&&(saved.revision!==1||saved.state!=='inflight'))return {rows:[]};
            const context=JSON.parse(JSON.stringify(saved?.context??metadata));
            if(fault==='metadata')context.authority_identity='other';
            return {rows:[{context,org_id:context.caller.org_id,owner_user_id:fault==='owner'?uuid():context.caller.user_id,
              request_id:context.envelope.request_id,input_digest:context.input_digest,authority_identity:context.authority_identity,
              state:'inflight',revision:1,prepared_locator:null,accepted_run_id:null}]};
          }
          if(sql.startsWith('UPDATE')){
            updates++;
            if(!sql.includes('revision=1')||!sql.includes('context=')||!sql.includes('owner_user_id=')||
              !params.includes(JSON.stringify(metadata)))violation=true;
            const saved=persisted.get(metadata.envelope.request_id);
            if(saved&&fault!=='cas-loss'){
              assert.equal(saved.revision,1);
              assert.equal(saved.state,'inflight');
              assert.ok(params.includes(JSON.stringify(saved.context)));
              saved.state=params[0];saved.revision++;
            }
            return {rows:fault==='cas-loss'?[]:[{request_id:metadata.envelope.request_id}]};
          }
          return {rows:structuredClone(rows)};
        }});
        if(fault==='stateful-ack'&&commands.some(s=>s.startsWith('UPDATE')))throw Error('lost commit acknowledgement');
        if(fault==='stateful-terminal-drift'&&commands.some(s=>s.startsWith('UPDATE')))fault='replaced';
        if(fault==='stateful-delay'&&!dispatched){
          await new Promise(resolve=>setImmediate(resolve));
          fault='registry-unavailable';
        }
        return result;
      }finally{locked=false;}
    },
    select:()=>({from:()=>({where:()=>Object.assign(Promise.resolve([{...actor,id:actor.token_id,app_run_authorization_version:1,
      manifest:{integration_tools:tools},canonical_snapshot:{integration_tools:tools}}]),{limit:()=>({for:async()=>[{id:installation}]})})})}),
    insert:()=>({values:(row:any)=>({onConflictDoNothing:async()=>{
      if(drift){
        await new Promise(resolve=>setImmediate(resolve));
        if(drift==='grant')rows[1]!.revision++;
        if(drift==='changed'||drift==='removed')file=drift;
        if(drift==='abort')controller.abort();
        if(drift==='expiry')Date.now=()=>now()+130000;
        if(drift==='verify-expiry')drift='advance-at-verify';
      }
      return records.push(row);
    }})})};
  const f={actor,db,gateway,stateful:()=>fault.startsWith('stateful'),remember(m:any){metadata=m;},async direct(){
      external();
      const opened=file;
      if(lookup==='wait-choices'||lookup==='wait-catalog')replaceOnSnapshot=true;
      if(['successor-only','template-only','wrong-profile'].includes(fault))throw Error('unreviewed');
      const registry=f.registry();
      const digest=registry.transportDigest(),protocol=registry.reviewedProtocol();
      if(fault==='expire-preflight')clockJump=true;
      if(fault==='reload-revoke'||fault==='reload-terminal'){
        await new Promise(resolve=>setImmediate(resolve));
        if(fault==='reload-revoke')rows.pop();
        else fault='lost';
      }
      if(fault==='stateful-competing'&&dispatched){
        await new Promise(resolve=>setImmediate(resolve));
        const saved=persisted.get(metadata.envelope.request_id);
        assert.equal(saved.revision,1);
        Object.assign(saved,{state:'indeterminate',revision:2});
      }
      if(fault==='completion-revoke'&&dispatched)rows.pop();
      if(fault==='completion-lost'&&dispatched)fault='lost';
      return {registry,supports:()=>opened==='active',verify(){
        external();
        if(opened!==file)throw Error('changed');
        if(drift==='advance-at-verify')Date.now=()=>now()+130000;
        if(fault==='registry-unavailable'||digest!==registry.transportDigest()||protocol!==registry.reviewedProtocol())throw Error('changed');
      }};
    },begin(m:any){
      begins++;
      afterInsert=true;
      if(fault==='conflict-remove'||fault==='conflict-replace'){
        assert.equal(metadata.envelope.request_id,m.envelope.request_id);
        fault=fault==='conflict-remove'?'registry-unavailable':'replaced';
        return false;
      }
      if(fault==='retry'){
        assert.equal(metadata.envelope.request_id,m.envelope.request_id);
        return false;
      }
      metadata=m;
      if(fault==='lost-insert')throw Error('lost insert acknowledgement');
      if(fault==='late-collision')rows.push({...base[0]!,installation_id:uuid()});
      if(fault==='late-revoke')rows.pop();
      if(fault==='registry-after-journal')fault='registry-unavailable';
      if(fault==='registry-during-lock')fault='remove-on-lock';
      return fault!=='review';
    },
    read:(_id:string,_tx:unknown,lock:boolean)=>{
      if(lookup==='both-stale-many'||lookup==='first-stale-many'&&_id!==secondId||lookup==='second-stale-many'&&_id===secondId)
        return {...original,metadata:{...original.metadata,authority_expires_at:now()-1}};
      if(lookup&&_id===secondId)return {...original,run_id:secondRun,metadata:{...original.metadata,
        envelope:{...original.metadata.envelope,request_id:secondId}}};
      if(lookup==='wrong-input')return {...original,metadata:{...original.metadata,field_digests:{record_id:digest}}};
      if(lookup==='wrong-owner')return {...original,metadata:{...original.metadata,caller:{...original.metadata.caller,principal_id:uuid()}}};
      if(lookup==='wrong-run')return {...original,run_id:uuid()};
      if(lookup)return original;
      if(fault==='remove-on-lock'&&lock)fault='registry-unavailable';
      if(fault==='retry'||fault==='lost'||fault==='callback-end'&&lock)return {metadata,state:'indeterminate',prepared:null,run_id:null};
      if(fault==='callback-removal')fault='registry-unavailable';
      return {metadata,state:fault==='review'?'completed':'inflight',prepared:fault==='review'?{}:null,run_id:null};
    },
    registry(){
      external();
      if(fault==='registry-unavailable')throw Error('registry unavailable');
      if(fault==='revoke')rows.pop();
      if(fault==='collision')rows.push({...base[0]!,installation_id:uuid()});
      if(fault==='declaration')rows[0]!.tools[0]!.description='changed';
      return {transportDigest:()=>fault==='replaced'||file==='changed'?'new':'original',reviewedProtocol:()=>fault==='protocol-changed'?'v1':'v2',authenticate:()=>{
        if(fault==='callback-final')fault='callback-authenticated';
        else if(fault==='callback-authenticated')fault='callback-end';
      },integrationToolRuntime:()=>({request:async(outer:any)=>{
        external();
        effects++;
        if(fault==='lost-reply')throw Error('private connection error');
        dispatched=true;
        assert.equal(outer.connection.account_ref,'beta');
        assert.equal(outer.scope.resource_binding_id,accounts[1]!.scope.resource_binding_id);
        return {schema_version:'deft.app_integration_tool_result.v1',request_id:outer.request_id,tool_key:fault.startsWith('stateful')?outer.tool_key:tool.key,
          tool_operation:outer.tool_operation,store_key:'records',input_digest:metadata.input_digest,
          outcome:fault==='indeterminate'?'indeterminate':'completed',value:{review_required:true,state:'indeterminate'}};
      }})};
    }};
  Object.assign(globalThis,{installedFixture:f});
  const hook=registerHooks({resolve(s,c,next){
    if(!/\/(mcp-server-v1|app-installed-tool-discovery|app-integration-tool-runtime|app-integration-tool-store)\.ts$/.test(c.parentURL??''))return next(s,c);
    const stub=s.endsWith('/db.js')?'export const db=f.db;':s.endsWith('/mcp-token.js')?'export const resolveMcpPrincipal=async()=>f.actor;':
      s==='./headless-platform-deployment.js'?'export const directDeployment=f.direct;':
      s==='./app-integration-runtime-gateway.js'?'export const getAppIntegrationDataGateway=()=>f.gateway;':
      s==='./app-integration-tool-store.js'?`
        import * as store from "${new URL('./app-integration-tool-store.ts',c.parentURL).href}";
        export const beginIntegrationTool=m=>{
          if(!f.stateful())return f.begin(m);
          f.remember(m);
          return store.beginIntegrationTool(m);
        },readIntegrationTool=(...args)=>f.stateful()?store.readIntegrationTool(...args):f.read(...args);`:
      s==='./app-connection-session-registry.js'?'export const getAppConnectionSessionRegistry=async()=>f.registry(),loadAppConnectionSessionRegistry=async()=>f.registry();':'';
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
  // A signed review and status pair, independent of MCP mirror refusal.
  const {toolMetadata}=await import('../src/lib/app-integration-tool-journal.js');
  const beta=accounts[1]!;
  const requestId=uuid();
  original={state:'completed',run_id:run,prepared:null,metadata:toolMetadata({
    schema_version:'deft.app_integration_tool_runtime.v1',request_id:requestId,scope:beta.scope,connection:beta.connection,
    authority:beta.authority,tool_key:review.key,tool_operation:'draft',store_key:'records',source_refs:[],
    input:{account:'beta',record_id:recordId},expires_at:new Date(Date.now()+20000).toISOString(),
    prepare_expires_at:new Date(Date.now()+60000).toISOString()},review,{
    caller:{kind:'personal_mcp',org_id:actor.org_id,user_id:actor.user_id,principal_id:actor.token_id,authorization_version:1,access_expires_at:beta.expires_at},
    target:{installation_id:installation,account_ref:'beta',store_key:'records',resource_binding_id:beta.scope.resource_binding_id},
    grant:beta.delegated_grant,authority_identity:beta.identity,authority_expires_at:beta.expires_at})};
  const failures:string[]=[];
  for(const rpc of [true,false])for(const mode of ['listing','choices','catalog','one','many','late-one','late-many']){
    for(const phase of ['removed','changed','restored']){
      file=phase==='restored'?'active':phase;
      lookup=mode;
      statusReads=0;
      const listing=mode==='listing';
      const params=listing?{}:mode==='choices'?{name:tool.key,arguments:{}}:mode==='catalog'?{name:catalog.key,arguments:{}}:
        {name:signedStatus.key,arguments:{account:'beta',record_id:recordId}};
      const response=await mcpServerV1Routes.request(rpc?'/':listing?'/tools/list':'/tools/call',{method:'POST',
        headers:{authorization:'Bearer fixture','content-type':'application/json'},
        body:JSON.stringify(rpc?{jsonrpc:'2.0',id:7,method:listing?'tools/list':'tools/call',params}:params)});
      const body=await response.json() as any;
      const result=body.result??body;
      const wire=JSON.stringify(result);
      const disclosed=listing?result.tools?.some((d:any)=>d.name===signedStatus.key)===true
        :mode.endsWith('many')?wire.includes('More than one request'):mode.endsWith('one')?wire.includes(run):wire.includes('beta');
      const allowed=phase==='restored'&&!mode.startsWith('late');
      const expectedReads=phase==='restored'&&(mode.endsWith('one')||mode.endsWith('many'))?1:0;
      const ok=disclosed===allowed&&statusReads===expectedReads&&(listing||allowed||!new RegExp('alpha|beta|approved|More than one request|'+requestId+'|'+run).test(wire));
      const label=[rpc?'rpc':'legacy',mode,phase].join('/');
      t.diagnostic(JSON.stringify({label,disclosed,statusReads,ok}));
      if(!ok)failures.push(label);
    }
  }
  assert.deepEqual({effects,begins,failures},{effects:0,begins:0,failures:[]});
  for(const rpc of [true,false])for(lookup of ['wait-choices','wait-catalog','late-empty','wrong-input','wrong-owner','wrong-run']){
    file='active';statusReads=0;
    const params=lookup==='wait-choices'?{name:tool.key,arguments:{}}:lookup==='wait-catalog'?{name:catalog.key,arguments:{}}:
      {name:signedStatus.key,arguments:{account:'beta',record_id:recordId}};
    const response=await mcpServerV1Routes.request(rpc?'/':'/tools/call',{method:'POST',
      headers:{authorization:'Bearer fixture','content-type':'application/json'},
      body:JSON.stringify(rpc?{jsonrpc:'2.0',id:8,method:'tools/call',params}:params)});
    const body=await response.json() as any;
    const result=body.result??body;
    assert.equal(result.isError,true,lookup);
    assert.equal(records.at(-1).metadata.outcome,'refused',lookup);
    assert.doesNotMatch(JSON.stringify(result),new RegExp('alpha|beta|approved|not_found|'+requestId+'|'+run));
    assert.equal(statusReads,lookup.startsWith('wait-')?0:1);
    if(lookup.startsWith('wait-'))assert.equal(file,'changed');
    assert.equal(effects,0);
    assert.equal(begins,0);
  }
  const leaks:string[]=[];
  for(const rpc of [true,false]){
    actor.user_id=uuid();
    for(const account of accounts)account.scope.owner_user_id=actor.user_id;
    original.metadata.caller.user_id=actor.user_id;
    original.metadata.envelope.scope.owner_user_id=actor.user_id;
    for(const mode of ['listing','choices','catalog','one','many','invalid','malformed','mirror','first-stale-many','second-stale-many','both-stale-many']){
      const cases=mode.includes('stale')?['active']:['grant','removed','changed','abort','expiry',
        'verify-expiry',
        ...(['invalid','malformed','mirror','choices'].includes(mode)?['pre-removed','pre-changed']:[])];
      for(const change of cases){
        lookup=mode;
        controller=new AbortController();
        rows=structuredClone(base);
        file=change.startsWith('pre-')?change.slice(4):'active';
        drift=change;
        const listing=mode==='listing';
        const params=listing?{}:mode==='choices'?{name:tool.key,arguments:{}}:mode==='catalog'?{name:catalog.key,arguments:{}}:
          mode==='invalid'?{name:tool.key,arguments:{account:'foreign',unknown:true}}:
          mode==='malformed'?{name:tool.key,arguments:{account:'beta',unknown:true}}:
          mode==='mirror'?{name:mirror.key,arguments:{account:'beta',record_id:recordId}}:
          {name:signedStatus.key,arguments:{account:'beta',record_id:recordId}};
        const before=records.length;
        const response=await mcpServerV1Routes.request(rpc?'/':listing?'/tools/list':'/tools/call',{method:'POST',
          signal:controller.signal,headers:{authorization:'Bearer fixture','content-type':'application/json'},
          body:JSON.stringify(rpc?{jsonrpc:'2.0',id:9,method:listing?'tools/list':'tools/call',params}:params)});
        Date.now=now;
        const body=await response.json() as any;
        const result=body.result??body;
        const audit=records.at(-1).metadata;
        assert.equal(records.length,before+1);
        assert.doesNotMatch(JSON.stringify(audit),new RegExp('alpha|beta|foreign|'+recordId+'|'+run+'|'+secondId));
        const ok=listing?response.status===500&&!JSON.stringify(result).includes(tool.key):
          JSON.stringify(result)===JSON.stringify({content:[{type:'text',text:'Tool access could not be verified. No action was attempted.'}],isError:true});
        const label=[rpc?'rpc':'legacy',mode,change].join('/');
        t.diagnostic(JSON.stringify({label,ok,outcome:audit.outcome}));
        if(!ok||mode.includes('stale')&&audit.outcome!=='refused')leaks.push(label);
      }
    }
  }
  assert.deepEqual({leaks,effects,begins},{leaks:[],effects:0,begins:0});
  drift='';lookup='';file='active';
  for(const path of ['/','/tools/call']){
    fault='';rows=structuredClone(base);
    // Independent owners for two full matrices exceeding 120 combined calls.
    actor.user_id=uuid();
    for(const account of accounts)account.scope.owner_user_id=actor.user_id;
    const rpc=path==='/';
    listed=0;
    const res=await mcpServerV1Routes.request(rpc?'/':'/tools/list',{method:'POST',headers:{authorization:'Bearer fixture','content-type':'application/json'},
      body:JSON.stringify(rpc?{jsonrpc:'2.0',id:1,method:'tools/list'}:{})});
    const list=await res.json() as any;
    assert.ok(Array.isArray((list.result??list).tools),path);
    const names=(list.result??list).tools.map((item:any)=>item.name);
    assert.ok(names.includes(tool.key));
    assert.ok(!names.includes(mirror.key));
    assert.equal(listed,(tools.length-1)*accounts.length);
    const call=async(args:unknown,name=tool.key)=>{
      const params={name,arguments:args};
      const before=records.length;
      const response=await mcpServerV1Routes.request(path,{method:'POST',headers:{authorization:'Bearer fixture','content-type':'application/json'},
        body:JSON.stringify(path==='/'?{jsonrpc:'2.0',id:1,method:'tools/call',params}:params)});
      const body=await response.json() as any;
      assert.equal(records.length,before+1);
      return {result:body.result??body,record:records.at(-1).metadata,status:response.status,retry:response.headers.get('retry-after')};
    };
    fault='';rows=structuredClone(base);
    const start=effects,initial=begins;
    fault='expire-preflight';
    try{
      const expired=await call({account:'beta'});
      assert.equal(expired.record.outcome,'refused');
      assert.equal(begins,initial);
      assert.equal(effects,start);
    }finally{clockJump=false;Date.now=now;fault='';}
    for(const args of [{},{account:'foreign'}]){
      const {result,record}=await call(args);
      assert.match(result.content[0].text,/alpha.*beta/);
      assert.doesNotMatch(result.content[0].text,/foreign/);
      assert.equal(record.outcome,'refused');
    }
    const invalid=await call({account:'alpha',unknown:true});
    assert.match(invalid.result.content[0].text,/VALIDATION_ERROR/);
    assert.equal(invalid.record.outcome,'refused');
    const blocked=await call({account:'beta',record_id:uuid()},mirror.key);
    const omitted=await call({},mirror.key);
    assert.match(omitted.result.content[0].text,/mirror nomination is not available over MCP/i);
    assert.doesNotMatch(omitted.result.content[0].text,/alpha|beta/);
    assert.equal(blocked.result.isError,true);
    assert.match(blocked.result.content[0].text,/mirror nomination is not available over MCP/i);
    assert.equal(blocked.record.outcome,'refused');
    original.metadata.caller.user_id=actor.user_id;
    original.metadata.envelope.scope.owner_user_id=actor.user_id;
    lookup='many';
    const ambiguous=await call({account:'beta',record_id:recordId},signedStatus.key);
    lookup='';
    assert.equal(ambiguous.result.isError,true);
    assert.match(ambiguous.result.content[0].text,/exact original status selectors/);
    assert.equal(ambiguous.record.phase,'status');
    assert.equal(ambiguous.record.outcome,'refused');
    for(const [name,args] of [[source.key,{account:'beta'}],[status.key,{account:'beta'}],[tool.key,{account:'beta',record_id:'x'.repeat(524289)}]] as const){
      const {result,record}=await call(args,name);
      assert.match(result.content[0].text,/VALIDATION_ERROR/);
      assert.equal(record.phase,'validation');
    }
    assert.equal(begins,initial);
    const listing=await call({},catalog.key);
    assert.deepEqual(JSON.parse(listing.result.content[0].text).accounts.map((a:any)=>a.account_ref),['alpha','beta']);
    assert.doesNotMatch(listing.result.content[0].text,/resource_binding_id|session_id|delegated_grant/);
    for(fault of ['successor-only','template-only','wrong-profile','grant','session','binding','version','identity','collision','declaration','revoke','registry-sibling','registry-unavailable']){
      rows=structuredClone(base);
      const {result,record}=await call({account:'beta'});
      assert.equal(result.isError,true,fault);
      assert.equal(record.outcome,'refused',fault);
      assert.equal(effects,start);
    }
    assert.equal(begins,initial,'preflight drift cannot write the invocation journal');
    for(const declaration of [tool,write])for(fault of ['late-collision','late-revoke','registry-after-journal','registry-during-lock','lost','owner','metadata','revision','lost-insert','replace-on-lock','protocol-on-lock','revoke-on-lock']){
      rows=structuredClone(base);
      const beforeUpdates=updates;
      const args={account:'beta',record_id:uuid()};
      const {result,record}=await call(args,declaration.key);
      if(['lost','owner','metadata','revision','lost-insert'].includes(fault))assert.equal(updates,beforeUpdates);
      assert.equal(result.isError,true);
      assert.match(result.content[0].text,/UNKNOWN_COMPLETION/);
      assert.match(result.content[0].text,/do not (retry|resubmit)/i);
      assert.equal(record.outcome,'indeterminate');
      rows=structuredClone(base);
      fault='retry';
      if(declaration===tool){
        // Reads normally mint a new ID. Exercise replay of the exact original
        // read at the runtime boundary without changing ID generation.
        const {executeIntegrationTool}=await import('../src/lib/app-integration-tool-runtime.js');
        const m=metadata;
        const events:any[]=[];
        const answer=await executeIntegrationTool(m.caller,{schema_version:'deft.app_integration_tool.v1',
          installation_id:installation,tool_key:tool.key,request_id:m.envelope.request_id,input:args},undefined,
          {target:m.target,declaration:tools[0] as any,grant:m.grant,identity:m.authority_identity,
           connection:m.envelope.connection,scope:m.envelope.scope,recheck:async()=>{},report:event=>events.push(event)});
        assert.equal((answer as any).state,'indeterminate');
        assert.equal(events.at(-1).phase,'replay');
        assert.equal(effects,start);
        continue;
      }
      const replay=await call(args,declaration.key);
      assert.equal(replay.record.outcome,'indeterminate');
      assert.equal(replay.record.phase,'replay');
      assert.equal(replay.result.isError,true);
      assert.match(replay.result.content[0].text,/UNKNOWN_COMPLETION/);
      assert.equal(replay.result.structuredContent.request_id,metadata.envelope.request_id);
      assert.equal(effects,start);
    }
    rows=structuredClone(base);
    const lost={account:'beta',record_id:uuid()};
    fault='lost-reply';
    const lostDispatch=await call(lost,write.key);
    assert.equal(lostDispatch.record.outcome,'indeterminate');
    assert.equal(lostDispatch.result.isError,true);
    assert.equal(lostDispatch.result.structuredContent.request_id,metadata.envelope.request_id);
    for(fault of ['conflict-remove','conflict-replace']){
      const blocked=await call(lost,write.key);
      assert.equal(blocked.record.outcome,'indeterminate');
      assert.notEqual(blocked.record.phase,'replay');
      assert.equal(effects,start+1);
    }
    fault='retry';
    const repeated=await call(lost,write.key);
    assert.equal(repeated.record.outcome,'indeterminate');
    assert.equal(repeated.result.isError,true);
    assert.equal(effects,start+1);
    const changed={...lost,record_id:uuid()};
    const originalId=metadata.envelope.request_id;
    fault='lost';
    const changedCall=await call(changed,write.key);
    assert.notEqual(metadata.envelope.request_id,originalId);
    assert.equal(changedCall.record.outcome,'indeterminate');
    assert.equal(effects,start+1);
    for(fault of ['review','lost-reply','indeterminate','completed']){
      const {record,result}=await call({account:'beta'});
      assert.equal(record.outcome,fault==='review'?'review_required':fault==='completed'?'ok':'indeterminate');
      assert.equal(!!result.isError,record.outcome==='indeterminate');
      if(result.isError)assert.match(result.content[0].text,/UNKNOWN_COMPLETION/);
      if(fault==='review')assert.equal(JSON.parse(result.content[0].text).review_required,true);
      assert.equal(record.phase,fault==='review'?'replay':'dispatch');
      assert.equal(record.success,fault==='completed');
    }
    assert.equal(effects,start+4);
    const {assertInstalledContinuation}=await import('../src/lib/app-installed-tool-discovery.js');
    await assertInstalledContinuation(metadata);
    const {integrationToolAuthority}=await import('../src/lib/app-integration-tool-runtime.js');
    const {integrationDigest}=await import('../src/lib/app-integration-tool-journal.js');
    const inner={operation:'record_read',input:{store_key:'records',record_id:metadata.envelope.request_id}};
    const callback={...metadata.envelope,schema_version:'deft.app_integration_tool_authority.v1',input_digest:metadata.input_digest,
      inner:{...inner,store_key:'records',input_digest:integrationDigest(inner)}};
    assert.equal((await integrationToolAuthority(callback,undefined)).allowed,true);
    fault='callback-end';
    await assert.rejects(integrationToolAuthority(callback,undefined));
    fault='callback-final';
    await assert.rejects(integrationToolAuthority(callback,undefined));
    assert.equal(fault,'callback-end');
    for(fault of ['reload-revoke','reload-terminal','replace-on-lock','protocol-on-lock','remove-on-lock','revoke-on-lock']){
      rows=structuredClone(base);
      await assert.rejects(integrationToolAuthority(callback,undefined));
    }
    rows=structuredClone(base);
    assert.ok(transactions>0&&updates>0);
    assert.equal(violation,false);
    assert.equal(locked,false);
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
    assert.equal(effects,start+4);
    const personalMetadata=metadata;
    const defty={kind:'defty' as const,org_id:actor.org_id,user_id:actor.user_id,employee_id:uuid(),conversation_id:uuid()};
    assert.deepEqual((await installedToolSchemas(defty)).map(t=>t.name),tools.map(t=>t.key).sort());
    let beforeUnavailable=effects;
    await assert.rejects(executeInstalledTool(tool.key,{account:'alpha'},defty));
    assert.equal(effects,beforeUnavailable);
    const {discoverInstalledTools}=await import('../src/lib/app-installed-tool-discovery.js');
    for(fault of ['typed-registry','database','ordinary-denial']){
      for(const reverse of [false,true]){
        rows=structuredClone(base);
        if(reverse)rows.reverse();
        const found=await discoverInstalledTools(defty);
        assert.deepEqual(found.tools.map(item=>item.name),tools.map(item=>item.key).sort());
        assert.deepEqual(found.unavailable,fault==='ordinary-denial'?[]:[{installation,reason:'registry_unavailable'}]);
        const invoke=await resolveInstalledTool(tool.key,defty,[]);
        assert.ok(invoke);
        await assert.rejects(invoke({account:'alpha'}));
        assert.equal(effects,beforeUnavailable);
        const sibling=rows.find(row=>row.account_ref==='alpha')!;
        sibling.installation_id=uuid();
        if(fault==='ordinary-denial'){
          assert.deepEqual(await discoverInstalledTools(defty),found);
          await executeInstalledTool(tool.key,{account:'beta'},defty);
          assert.equal(metadata.target.installation_id,installation);
          assert.equal(effects,++beforeUnavailable);
          continue;
        }
        assert.deepEqual(await installedToolSchemas(defty),[]);
        await assert.rejects(executeInstalledTool(tool.key,{account:'beta'},defty));
        assert.equal(effects,beforeUnavailable);
        sibling.evidence_present=false;
        const invisible=await discoverInstalledTools(defty);
        rows=rows.filter(row=>row!==sibling);
        assert.deepEqual(invisible,await discoverInstalledTools(defty));
        assert.deepEqual(invisible.unavailable,[]);
        assert.deepEqual(invisible.tools,found.tools);
        await executeInstalledTool(tool.key,{account:'beta'},defty);
        assert.equal(effects,++beforeUnavailable);
      }
    }
    fault='typed-registry';
    rows=structuredClone(base);
    assert.deepEqual(await discoverInstalledTools(caller),{tools:[],unavailable:[{installation,reason:'registry_unavailable'}]});
    const typed=await mcpServerV1Routes.request(rpc?'/':'/tools/list',{method:'POST',headers:{authorization:'Bearer fixture','content-type':'application/json'},
      body:JSON.stringify(rpc?{jsonrpc:'2.0',id:2,method:'tools/list'}:{})});
    const refusal=await typed.json() as any;
    assert.equal(typed.status,503);
    assert.equal(typed.headers.get('retry-after'),'1');
    assert.match(refusal.error.message,/retry/i);
    assert.equal(refusal.error.data?.code??refusal.error.code,'APP_REGISTRY_UNAVAILABLE');
    assert.doesNotMatch(JSON.stringify(refusal),new RegExp('secret|alpha|'+installation));
    const outage=await call({account:'beta'});
    assert.equal(outage.result.structuredContent.code,'APP_REGISTRY_UNAVAILABLE');
    assert.equal(outage.status,503);
    assert.equal(outage.retry,'1');
    assert.equal(outage.result.structuredContent.retry_after_ms,1000);
    rows[0]!.evidence_present=false;
    const hidden=await discoverInstalledTools(defty);
    rows.shift();
    assert.deepEqual(hidden,await discoverInstalledTools(defty));
    fault='visibility';
    await assert.rejects(discoverInstalledTools(defty),/visibility unavailable/);
    await assert.rejects(executeInstalledTool(tool.key,{account:'beta'},defty));
    assert.equal(effects,beforeUnavailable);
    fault='typed-registry';
    rows=structuredClone(base);
    const other={...tool,key:'other_read'};
    Object.assign(rows[0]!,{installation_id:uuid(),tools:[other],approved:[other]});
    const partial=await discoverInstalledTools(defty);
    assert.deepEqual(partial.tools.map(t=>t.name),tools.map(t=>t.key).sort());
    assert.deepEqual(partial.unavailable,[{installation:rows[0]!.installation_id,reason:'registry_unavailable'}]);
    assert.equal(await resolveInstalledTool(other.key,defty,[]),undefined);
    await assert.rejects(executeInstalledTool(other.key,{account:'alpha'},defty));
    assert.equal(effects,beforeUnavailable);
    rows=structuredClone(base);
    fault='';
    const shared=await installedToolSchemas(defty);
    assert.equal(shared.filter(d=>d.name===tool.key).length,1);
    assert.ok(shared.some(d=>d.name===mirror.key));
    await assert.rejects(executeInstalledTool(tool.key,{},defty),/ACCESS_DENIED/);
    const granted=await executeInstalledTool(catalog.key,{},defty) as any;
    assert.deepEqual(granted.accounts.map((a:any)=>a.account_ref),['alpha','beta']);
    rows.shift();
    assert.equal((await installedToolSchemas(defty)).filter(d=>d.name===tool.key).length,1);
    await assert.rejects(executeInstalledTool(tool.key,{account:'alpha'},defty),/ACCESS_DENIED/);
    rows=structuredClone(base);
    const store=await import('../src/lib/app-integration-tool-store.js');
    metadata=personalMetadata;
    fault='store-ack';
    await assert.rejects(store.beginIntegrationTool(metadata),/acknowledgement lost/);
    assert.equal(await store.beginIntegrationTool(metadata),false);
    const previous=updates;
    fault='cas-loss';
    await assert.rejects(store.finishIntegrationTool(metadata.envelope.request_id,'indeterminate',null,metadata),/JOURNAL_STALE/);
    fault='';
    await store.finishIntegrationTool(metadata.envelope.request_id,'indeterminate',null,{...metadata,caller:{...metadata.caller,employee_id:undefined}});
    assert.equal(persisted.get(metadata.envelope.request_id).state,'indeterminate');
    await assert.rejects(store.finishIntegrationTool(metadata.envelope.request_id,'completed',null,metadata),/JOURNAL_STALE/);
    assert.equal(updates,previous+2);
    for(fault of ['completion-revoke','completion-lost','dispatch-expired','completion-expired']){
      afterInsert=false;
      dispatched=false;
      rows=structuredClone(base);
      const before=effects;
      const response=await call({account:'beta'});
      assert.equal(response.record.outcome,'indeterminate');
      assert.equal(effects,before+(fault==='dispatch-expired'?0:1));
    }
    assert.ok(shareLocks>0);
    for(const scenario of ['stateful-ack','stateful-delay','stateful-competing','stateful-terminal-drift']){
      rows=structuredClone(base);
      dispatched=false;
      fault=scenario;
      const before=effects,args={account:'beta',record_id:uuid()};
      const first=await call(args,write.key);
      assert.equal(first.record.outcome,scenario==='stateful-terminal-drift'?'ok':'indeterminate');
      const id=metadata.envelope.request_id;
      const saved=persisted.get(id);
      const completed=scenario==='stateful-ack'||scenario==='stateful-terminal-drift';
      assert.equal(saved.state,completed?'completed':'indeterminate');
      assert.equal(saved.revision,2);
      if(scenario==='stateful-terminal-drift'){
        assert.equal(fault,'replaced');
        const withheld=await call(args,write.key);
        assert.equal(withheld.record.outcome,'refused');
        assert.equal(saved.state,'completed');
        assert.equal(effects,before+1);
      }
      fault='stateful-replay';
      const replay=await call(args,write.key);
      assert.equal(replay.record.phase,'replay');
      assert.equal(replay.record.outcome,completed?'replayed':'indeterminate');
      assert.equal(metadata.envelope.request_id,id);
      assert.equal(effects,before+(scenario==='stateful-delay'?0:1));
    }
    for(fault of ['ordinary-denial','typed-registry']){
      const before=effects;
      const answer=await executeInstalledTool(tool.key,{account:'beta'},defty) as any;
      assert.equal(answer.outcome,'completed');
      assert.equal(metadata.caller.kind,'defty');
      assert.equal(metadata.target.account_ref,'beta');
      assert.equal(effects,before+1);
    }
    assert.equal(violation,false);
  }
});

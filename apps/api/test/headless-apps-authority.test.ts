import {AppError} from '../src/lib/app-errors.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {PgDialect} from 'drizzle-orm/pg-core';
import {registerHooks} from 'node:module';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('cross-installation catalog preserves scalar identities, scope and sorted admission',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'catalog-deployment-'));
  const path=join(directory,'config.json'),priorConfig=process.env.DEFT_APP_CONNECTION_HTTP_CONFIG;
  delete process.env.DEFT_APP_CONNECTION_HTTP_CONFIG;
  t.after(async()=>{if(priorConfig!==undefined)process.env.DEFT_APP_CONNECTION_HTTP_CONFIG=priorConfig;
    else delete process.env.DEFT_APP_CONNECTION_HTTP_CONFIG;await rm(directory,{recursive:true,force:true});});
  const config=JSON.stringify({schema_version:'deft.app_connection_http_registrations.v1',entries:[]});
  const actor={kind:'personal_mcp' as const,org_id:'org',user_id:'owner',principal_id:'p',authorization_version:1,access_expires_at:Date.now()+90000};
  const expiry=new Date(actor.access_expires_at);
  let state='installed',reads=0,locatorReads=0,grantReads=0,fences=0;
  let setup=0,afterGrant=false,callerOwned=false;
  const order:string[]=[];
  const sessionsRead:string[]=[];
  const started=Date.now();
  const realNow=Date.now;
  let clock=started;
  t.after(()=>{Date.now=realNow;});
  const rows=Array.from({length:10},(_,i)=>({store_key:'store_'+i,id:'g'+i,revision:1,
    operations:['read'],resource_binding_id:'binding',expires_at:expiry}));
  const profile={key:'provider',runtime_requirement_key:'runtime'};
  const scope=(id:string)=>({runtime_registration_id:'reg-'+id,runtime_epoch:1,profile_digest:'profile-'+id,operator_user_id:'operator',
    org_id:state.startsWith('alias ')?uuid(900):'org',installation_id:id,app_version_id:'v',grant_snapshot_id:'s',resource_binding_id:'binding',resource_key:'resource',
    consent_expires_at:expiry,target_key:'key'});
  const seen=new Map<string,number>();
  const installations=new Map<string,string>();
  const uuid=(i:number)=>'00000000-0000-4000-8000-'+String(i).padStart(12,'0');
  const digest='sha256:'+'a'.repeat(64);
  const aliasRows=Array.from({length:257},(_,i)=>({kind:'alias',id:uuid(2000+i),version:JSON.stringify(['1',{
    schema_version:'deft.app_upgrade_registration.v1',org_id:uuid(900),installation_id:uuid(901),
    registration_id:uuid(i),binding_id:uuid(i),runtime_epoch:2,source_registration_id:uuid(902),
    source_runtime_epoch:1,profile_digest:digest,transport_digest:digest,proof_id:uuid(903),
  },uuid(900),uuid(i)])}));
  const failure=Object.assign(Error('timeout'),{code:'55P03'});
  type Session=import('../src/lib/app-connection-session-service.js').AppConnectionSessionRecord;
  let repaired:Session|undefined;
  const predecessors:Session[]=[];
  const action={action_key:'send',action_binding_id:uuid(222)};
  const consent={...action,consent_id:action.action_binding_id,authority_epoch:1,consent_digest:digest,
    expires_at:new Date(started+30000).toISOString()};
  const tx={select:(fields?:unknown)=>({from:()=>({where:()=>state.startsWith('repair')&&!!fields&&'repairRecord' in (fields as object)?{for:async()=>{
    if(repaired)return [{repairRecord:predecessors.shift()}];
    if(state==='repair timeout')throw failure;
    return state==='repair missing'?[]:[{repairRecord:{}}];
  }}:fields?[{kind:'human'}]:{for:async()=>[{
    record:{state:'connected',account:{account_ref:'a'},scope:{installation_id:'app1',resource_binding_id:'binding'}},
    is_active:state!=='role change',role:state==='guest'?'guest':'member',id:state==='retained'&&sessionsRead.at(-1)?.endsWith('01')?'retained':'p',app_run_authorization_version:state==='rotated'?2:1,
  }]}})})};
  const fixture={
    db:{transaction:async(fn:Function):Promise<unknown>=>(callerOwned?assert.fail('second connection'):fn({...tx,execute:fixture.db.execute})),execute:async(query:any)=>{
      if(query.queryChunks.some((c:any)=>c.value?.[0]?.includes('WITH catalog_bindings'))){
        if(!fences){
          const rendered=new PgDialect().sqlToQuery(query);
          assert.match(rendered.sql,/LIMIT 257/);
          assert.match(rendered.sql,/active_version_id=b.app_version_id/);
          assert.match(rendered.sql,/source_actions/);
          assert.match(rendered.sql,/LEFT JOIN app_runtime_bindings/);
          assert.match(rendered.sql,/source_session_id IN \(SELECT session_id FROM sources\)/);
          assert.match(rendered.sql,/record->'restore'->'source'->>'session_id'/);
          assert.match(rendered.sql,/jsonb_to_recordset/);
          assert.ok(!rendered.sql.includes('app0'));
          console.log({fenceBytes:rendered.sql.length,parameters:rendered.params.length});
        }
        if(state==='file wait'&&fences===1)await writeFile(path,config+' ');
        if(state==='closing expiry'&&fences===1)clock=started+90001;
        if(state==='action drift')assert.match(new PgDialect().sqlToQuery(query).sql,/action_binding/);
        fences++;
        const sessions=Array.from({length:5},(_,i)=>[0,1].map(n=>({
          kind:'connected',id:'00000000-0000-4000-8000-000000000'+i+'0'+n,version:1,
        }))).flat();
        const grants=Array.from({length:5},(_,i)=>['a','b'].flatMap(a=>rows.map(row=>({
          kind:'grant',id:'app'+i+a+row.id,version:'1',
        })))).flat();
        const gate=state.startsWith('alias ')?aliasRows.slice(0,state==='alias overflow'&&afterGrant?257:256):[];
        if(state==='alias duplicate'&&afterGrant)gate[1]={...gate[1]!,version:gate[0]!.version};
        if(state==='alias changed'&&afterGrant)gate.pop();
        if(state==='alias entity'&&afterGrant)gate[0]={...gate[0]!,version:JSON.stringify([...JSON.parse(gate[0]!.version).slice(0,3),uuid(850)])};
        if(state.startsWith('foreign bad')&&afterGrant)gate.push({...aliasRows[0]!,kind:'foreign_alias',version:'[1,null]'});
        if(state==='alias invalid'&&afterGrant)gate[1]={...gate[1]!,version:'[1,null]'};
        return {rows:[...gate,...(state.startsWith('foreign ')?[{kind:'eligibility',id:afterGrant?(state==='foreign overflow'?'257':'2'):'1'}]:[]),
          {kind:'action_binding',id:action.action_binding_id,version:'1'},
          {kind:'action_registration',id:'reg',version:state==='action drift'&&afterGrant?'2':'1'},
          {kind:'action_provider',id:'prov',version:'1'},...grants,{kind:'active_binding',id:'binding',version:state==='revocation'&&order.includes('app1')?2:1},
          ...(!state.startsWith('drift ')||!afterGrant?[]:[{kind:state.slice(6),id:'pin',version:'2'}]),
          ...(state==='absent'?[]:sessions)]};
      }
      if(query.queryChunks.some((c:any)=>c.value?.[0]?.includes("set_config('lock_timeout'"))){setup++;return {rows:[{isolation:state==='fixed snapshot'?'repeatable read':'read committed'}]};}
      if(state==='late grant')clock=started+5000;
      grantReads++;afterGrant=true;
      const requested=query.queryChunks.find((value:any)=>typeof value==='string'&&value.startsWith('[{'));
      if(requested){
        const keys=JSON.parse(requested);
        assert.equal(new Set(keys.map((k:any)=>JSON.stringify([k.installation_id,k.account_ref,k.store_key]))).size,keys.length);
      }
      const scalar=query.queryChunks.find((value:any)=>typeof value==='string' && value.startsWith('store_'));
      const installation=query.queryChunks.find((value:any)=>typeof value==='string' && value.startsWith('app'));
      const account=query.queryChunks.find((value:any)=>value==='a'||value==='b');
      if(scalar){
        const statement=new PgDialect().sqlToQuery(query).sql;
        if(callerOwned){assert.match(statement,/FOR SHARE/);assert.doesNotMatch(statement,/NOWAIT/);}
        else assert.match(statement,/FOR SHARE NOWAIT/);
      }
      const accounts=state==='accounts'?['a','b']:['a'];
      const ids=installation?[installation]:['app0','app1','app2','app3','app4'];
      if(state==='registry lock')throw Object.defineProperty(new AppError('unavailable','APP_CONNECTION_PROFILE_UNAVAILABLE',503),'cause',{value:failure});
      if(state.startsWith('sql '))throw Object.assign(Error('sensitive'),{code:state.slice(4)});
      if(state==='timeout')throw Object.assign(Error('lock timeout'),{code:'55P03'});
      if(state==='duplicate'&&(!installation||installation==='app1'))ids.push('app1');
      return {rows:accounts.filter(a=>!account||account===a).flatMap(account_ref=>ids.flatMap(installation_id=>rows.filter(row=>(!scalar||row.store_key===scalar)&&state!=='revoked grant')
        .map(row=>({...row,expires_at:state==='invalid deadline'&&installation_id==='app1'?new Date(NaN):state==='expired grant'?new Date(0):state==='late grant'&&installation_id==='app1'?new Date(started+1000):expiry,id:installation_id+account_ref+row.id,version:'1',installation_id,account_ref,operations:state==='closing expiry'||state==='disabled tool'||(state!=='capacity'&&row.store_key==='store_7')?[]:row.operations}))))};
    }},
    locators:(_:unknown,owner:typeof actor,id:string)=>({limit:(n:number)=>{
      assert.equal(n,17);
      const ids=[id];
      return {
        ids,
        unionAll(other:{ids:string[]}){ids.push(...other.ids);return this;},
        then(resolve:Function){
          locatorReads++;
          if(state==='expiry during locator')clock=started+5000;
          resolve((owner.org_id!=='org'&&owner.org_id!==uuid(900))||state==='uninstalled'?[]:ids.flatMap(installation_id=>
            Array.from({length:state==='overflow'&&installation_id==='app0'?17:state==='ambiguous'||state==='accounts'||state==='retained'?2:1},(_,i)=>{
              const session_id='00000000-0000-4000-8000-000000000'+installation_id.slice(-1)+String(i).padStart(2,'0');
              installations.set(session_id,installation_id);
              return {session:{session_id,revision:1,record:{state:'connected',account:{account_ref:state==='accounts'&&i===1?'b':'a'},scope:{installation_id,resource_binding_id:'binding'}}}};
            })));
        },
      };
    }}),
    session:async({session_id}:{session_id:string},_strict:unknown,_access:unknown,_started:unknown,reader:unknown)=>{
      if(callerOwned)assert.equal(reader,outer);
      if(repaired)return repaired;
      sessionsRead.push(session_id);
      const count=(seen.get(session_id)??0)+1;
      seen.set(session_id,count);
      if(state==='late session'&&count===2&&installations.get(session_id)==='app1')clock=started+5000;
      return {
      ...(state.startsWith('repair')&&installations.get(session_id)==='app1'?{credential_repair:{source:{session_id:state==='repair cycle'?session_id:actor.user_id}}}:{}),
      state:state==='revoked connection'?'revoked':'connected',revision:state==='changed during read'?count:1,session_id,profile,
      runtime_session_ref:'runtime',account:{account_ref:state==='accounts'&&session_id.endsWith('01')?'b':'a'},scope:scope(installations.get(session_id)!),
    };},
    async authority(_:unknown,{installation_id}:{installation_id:string},guard:Function,_action:unknown,_tx:unknown,review?:Function,live?:Function){
      if(callerOwned)assert.equal(_tx,outer);
      reads++;order.push(installation_id);
      await guard(tx);
      if(state==='retained'&&sessionsRead.at(-1)?.endsWith('01'))throw new AppError('obsolete','APP_ACCESS_DENIED',403);
      if(state==='private'||(state==='mixed'&&installation_id==='app0'))throw new AppError('denied','APP_ACCESS_DENIED',403);
      if(state==='fault'&&installation_id==='app1')throw Error('unavailable');
      const current=repaired?.scope??scope(installation_id);
      const stores=rows.filter(r=>state==='capacity'||r.store_key!=='store_8').map(r=>({key:r.store_key,resource_key:'resource',runtime_requirement_key:'runtime'}));
      if(state==='store failure'&&installation_id==='app1'){
        Object.defineProperty(stores[1]!,'key',{get(){throw new AppError('unavailable','APP_RUNTIME_UNAVAILABLE',503);}});
      }
      live?.({binding:{owner_user_id:actor.user_id},version:{id:'v'},grant:{id:'s'},installation:{}});
      review?.({scope:current,grant_record_stores:stores,manifest:{record_stores:stores,
        owner_connections:[{resource_key:'resource',provider_profile_key:'provider',runtime_requirement_key:'runtime'}]}});
      return {scope:current,action_consents:state==='no action'?[]:state==='two actions'?[consent,consent]:
        state==='action expired'?[{...consent,expires_at:new Date(0).toISOString()}]:
        callerOwned||state.startsWith('action ')?[consent]:[],profile:repaired?.profile??profile,connection_protocol:state.startsWith('form')&&installation_id==='app1'?'credential_form.v1':'v2',
        expires_at:(state==='late session'||state==='expiry during locator')&&installation_id==='app1'?started+1000:state==='expired session'?0:actor.access_expires_at};
    },
  };
  Object.assign(fixture,{
    available:async(_:unknown,q:{session_id:string})=>!(state==='pending'&&installations.get(q.session_id)==='app1'),
    form:async()=>{if(state==='form timeout')throw failure;if(state==='form split')throw Error('APP_CONNECTION_FORM_SPLIT_STATE');return null;},
    continuation:async()=>{throw new AppError('missing continuation','APP_ACCESS_DENIED',403);},
  });
  const old=process.env.DEFT_APPS_ENABLED;
  process.env.DEFT_APPS_ENABLED='true';
  t.after(()=>{if(old===undefined)delete process.env.DEFT_APPS_ENABLED;else process.env.DEFT_APPS_ENABLED=old;});
  Object.assign(globalThis,{accountFixture:fixture});
  const hook=registerHooks({resolve(specifier,ctx,next){
    if(ctx.parentURL?.endsWith('/app-installed-tool-discovery.ts')&&specifier==='./headless-platform-deployment.js'){
      const deployment="export class DirectDeploymentError extends Error{};export const directDeployment=async()=>({verify(){},supports(s,t){return s.org_id==='org'&&s.runtime_registration_id==='reg-'+s.installation_id&&s.runtime_epoch===1&&s.profile_digest==='profile-'+s.installation_id&&s.operator_user_id==='operator'&&t==='transport-'+s.installation_id}})";
      return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(deployment)};
    }
    if(ctx.parentURL?.includes('/src/lib/')&&specifier==='./db.js'&&!ctx.parentURL.endsWith('/app-installed-tool-discovery.ts')){
      return {shortCircuit:true,url:'data:text/javascript,export const db=globalThis.accountFixture.db;'};
    }
    if(ctx.parentURL?.endsWith('/app-installed-tool-discovery.ts')){
      const body=specifier==='./db.js'?'export const db=globalThis.accountFixture.discovery;':
        specifier==='./app-integration-runtime-gateway.js'?'export const getAppIntegrationDataGateway=()=>globalThis.accountFixture.gateway;':'';
      if(body)return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(body)};
    }
    if(!ctx.parentURL?.endsWith('/app-integration-data-postgres.ts')&&!ctx.parentURL?.endsWith('/app-data-authority.ts'))return next(specifier,ctx);
    const body=({
      './db.js':'export const db=f.db;',
      './app-connection-current-locators.js':'export const currentConnectionSessionLocators=f.locators;',
      './env.js':'export const isAppOwnerConnectionsEnabled=()=>true;',
      './app-data-connection-read.js':'export const readSavedAppDataConnection=f.session;',
      './app-connection-upgrade-fence.js':'export const appConnectionUpgradeSourceIsAvailable=f.available;',
      './app-connection-form-fence.js':'export const validateStoredFormConnection=f.form;',
      './app-connection-consent-continuation-fence.js':'export const validateContinuationCarrier=f.continuation;',
      './app-connection-session-authority.js':'export const currentAppConnectionReadAuthority=f.authority;',
    } as Record<string,string>)[specifier];
    return body?{shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent('const f=globalThis.accountFixture;'+body)}:next(specifier,ctx);
  }});
  t.after(()=>{hook.deregister();Reflect.deleteProperty(globalThis,'accountFixture');});
  const {createPostgresAppIntegrationDataGateway,isAppIntegrationAccountDenied}=await import('../src/lib/app-integration-data-postgres.js');
  const gateway=createPostgresAppIntegrationDataGateway({policyAuthority:async()=>{throw Error('unexpected policy');}});
  function decision(error:unknown){
    if(!isAppIntegrationAccountDenied(error))throw error;
    assert.ok(error instanceof AppError&&error.status===403&&error.code==='APP_ACCESS_DENIED');
    return undefined;
  }
  function entry(row:Awaited<ReturnType<typeof gateway.toolAccount>>|undefined){
    if(!row)return undefined;
    const {identity,scope,delegated_grant,expires_at}=row;
    const {session_id,session_revision}=row.connection;
    return {identity,scope,delegated_grant,expires_at,connection:{session_id,session_revision}};
  }
  for(state of ['installed','uninstalled','revoked connection','revoked grant','expired grant','rotated','expired session','role change','guest','private','disabled tool','other org','mixed']){
    const caller=state==='other org'?{...actor,org_id:'other'}:actor;
    for(const size of [0,10,50]){
      const targets=Array.from({length:size},(_,i)=>({installation_id:'app'+Math.floor(i/10),account_ref:'a',store_key:'store_'+(i%10),operation:'read' as const})).reverse();
      seen.clear();
      const single=await Promise.all(targets.map(({operation,...target})=>gateway.toolAccount(caller,target,operation).catch(decision)));
      assert.equal(single.filter(Boolean).length,state==='installed'?size*0.8:state==='mixed'?Math.max(0,size-10)*0.8:0,state);
      reads=locatorReads=grantReads=order.length=setup=0;
      seen.clear();
      const batch=await gateway.toolAccounts(caller,targets);
      assert.deepEqual(batch,single.map(entry),state);
      if(state==='uninstalled')assert.equal(setup,size?1:0,'closing transaction bounded even without grants');
      if(state==='installed'){
        assert.equal(reads,size/10);
        assert.deepEqual(order,[...order].sort());
        assert.equal(locatorReads,size?1:0);
        assert.equal(grantReads,size?1:0);
      }
    }
  }
  state='installed';
  const target={installation_id:'app1',account_ref:'a',store_key:'store_1'};
  const operations=[{...target,operation:'read' as const},{...target,operation:'send' as const}];
  await assert.rejects(gateway.toolAccount(actor,target,'read',undefined,{...action,action_key:''}),{code:'APP_STALE'});
  const actionRead=()=>gateway.toolAccount(actor,target,'read',undefined,action);
  Date.now=()=>clock;
  state='closing expiry';fences=0;
  await assert.rejects(gateway.toolAccounts(actor,operations),/APP_INTEGRATION_CATALOG_UNAVAILABLE/);
  clock=started;
  const count=fences;
  await assert.rejects(gateway.toolAccount({...actor,kind:'human'},target,'read'),isAppIntegrationAccountDenied);
  assert.equal(fences,count);
  for(state of ['no action','two actions']){
    await assert.rejects(actionRead(),{code:'APP_STALE',status:409},state);
  }
  state='action expired';
  await assert.rejects(actionRead(),isAppIntegrationAccountDenied);
  state='action valid';
  assert.equal((await actionRead()).expires_at,Date.parse(consent.expires_at));
  state='action drift';afterGrant=false;
  await assert.rejects(actionRead(),{code:'APP_STALE',status:409});
  callerOwned=true;
  let outer={...tx,execute:fixture.db.execute};
  const release=()=>gateway.toolAccount(actor,target,'read',outer as never,action);
  setup=0;
  state='action valid';
  assert.equal((await release()).expires_at,Date.parse(consent.expires_at));
  await release();
  assert.equal(setup,1,'one T1 statement per supplied transaction');
  for(state of ['fixed snapshot','action drift','drift successor','drift continuation','drift registry_proof','drift registry_trust']){
    outer={...tx,execute:fixture.db.execute};
    afterGrant=false;
    await assert.rejects(release(),{code:'APP_STALE',status:409},state);
    assert.equal(afterGrant,state!=='fixed snapshot');
  }
  outer={...tx,execute:fixture.db.execute};
  state='file wait';
  process.env.DEFT_APP_CONNECTION_HTTP_CONFIG=path;
  for(const testRead of [release,()=>gateway.toolAccount(actor,target,'read')]){
    fences=0;
    await writeFile(path,config,{mode:0o600});
    await assert.rejects(testRead(),{code:'APP_STALE',status:409});
    assert.equal(fences,2);
    callerOwned=false;
  }
  fences=0;
  await writeFile(path,config);
  await assert.rejects(gateway.toolAccounts(actor,operations),/APP_INTEGRATION_CATALOG_UNAVAILABLE/);
  assert.equal(fences,2);
  delete process.env.DEFT_APP_CONNECTION_HTTP_CONFIG;
  state='installed';Date.now=realNow;
  state='registry lock';
  await assert.rejects(gateway.toolAccount(actor,target,'read'),{code:'APP_CONNECTION_PROFILE_UNAVAILABLE',status:503});
  await assert.rejects(gateway.toolAccounts(actor,operations),error=>error instanceof Error&&error.cause instanceof Error&&error.cause.message==='lock_timeout');
  for(const code of ['55P03','57014','40001','40P01']){
    state='sql '+code;
    await assert.rejects(gateway.toolAccount(actor,target,'read'),error=>error instanceof AppError&&error.status===503
      &&error.code==='APP_RUNTIME_UNAVAILABLE'&&error.cause instanceof Error&&!error.message.includes('sensitive'));
  }
  state='installed';
  const decisions=await gateway.toolAccounts(actor,operations);
  assert.deepEqual(decisions,[entry(await gateway.toolAccount(actor,target,'read')),undefined]);
  await assert.rejects(gateway.toolAccounts({...actor,kind:'human'},operations),isAppIntegrationAccountDenied);
  const collisions=['app1','app0'].map(installation_id=>({installation_id,account_ref:'a',store_key:'store_1',operation:'read' as const}));
  const expired={...actor,access_expires_at:0};
  const missing={...actor,access_expires_at:undefined} as unknown as typeof actor;
  state='overflow';
  const preReads=locatorReads;
  const {operation:read,...first}=collisions[1]!;
  await assert.rejects(gateway.toolAccount(expired,first,read),{code:'APP_ACCESS_DENIED',status:403});
  assert.deepEqual(await gateway.toolAccounts(expired,collisions),[undefined,undefined]);
  await assert.rejects(gateway.toolAccount(missing,first,read),{code:'APP_STALE',status:409});
  await assert.rejects(gateway.toolAccounts(missing,collisions),/APP_INTEGRATION_CATALOG_UNAVAILABLE/);
  assert.equal(locatorReads,preReads);
  for(state of ['drift source_action','drift successor','drift active_binding','drift credential','drift grant']){
    afterGrant=false;
    await assert.rejects(gateway.toolAccount(actor,target,'read'),{code:'APP_STALE',status:409},state);
    afterGrant=false;
    await assert.rejects(gateway.toolAccounts(actor,collisions),/APP_INTEGRATION_CATALOG_UNAVAILABLE/,state);
  }
  state='installed';
  const aliasActor={...actor,org_id:uuid(900)};
  state='alias valid';
  assert.ok((await gateway.toolAccount(aliasActor,target,read)).identity);
  assert.ok((await gateway.toolAccounts(aliasActor,collisions)).every(Boolean));
  state='alias changed';afterGrant=false;
  await assert.rejects(gateway.toolAccount(aliasActor,target,read),{code:'APP_STALE',status:409});
  afterGrant=false;
  await assert.rejects(gateway.toolAccounts(aliasActor,collisions),/APP_INTEGRATION_CATALOG_UNAVAILABLE/);
  state='foreign churn';afterGrant=false;
  assert.ok((await gateway.toolAccount(actor,target,read)).identity);
  afterGrant=false;
  assert.ok((await gateway.toolAccounts(actor,collisions)).every(Boolean));
  for(state of ['foreign bad','foreign overflow']){
    afterGrant=false;
    await assert.rejects(gateway.toolAccounts(actor,collisions),/APP_INTEGRATION_CATALOG_UNAVAILABLE/);
    afterGrant=false;
    await assert.rejects(gateway.toolAccount(actor,target,read),{code:'APP_CONNECTION_PROFILE_UNAVAILABLE',status:503});
  }
  for(state of ['alias entity','alias overflow','alias duplicate','alias invalid']){
    afterGrant=false;
    await assert.rejects(gateway.toolAccount(aliasActor,target,read),{code:'APP_CONNECTION_PROFILE_UNAVAILABLE',status:503},state);
    afterGrant=false;
    await assert.rejects(gateway.toolAccounts(aliasActor,collisions),/APP_INTEGRATION_CATALOG_UNAVAILABLE/,state);
  }
  state='installed';
  const before=entry(await gateway.toolAccount(actor,target,'read'));
  state='retained';
  assert.deepEqual(entry(await gateway.toolAccount(actor,target,'read')),before);
  assert.deepEqual(await gateway.toolAccounts(actor,[operations[0]!]),[before]);
  state='accounts';
  const accounts=collisions.flatMap(target=>['b','a','missing'].map(account_ref=>({...target,account_ref})));
  const scalar=await Promise.all(accounts.map(({operation,...target})=>gateway.toolAccount(actor,target,operation).catch(decision)));
  assert.equal(scalar.filter(Boolean).length,4);
  assert.deepEqual(await gateway.toolAccounts(actor,accounts),scalar.map(entry));
  assert.notEqual(scalar[0]?.identity,scalar[1]?.identity);
  const tools=[{key:'parcel_lookup',description:'Read a granted record',operation:'read',mode:'data',
    store_key:'store_1',resource_key:'resource',runtime_requirement_key:'runtime',
    input_schema:{type:'object',additionalProperties:false,properties:{account:{type:'string'}}},
    account_input_key:'account',data_operations:['record_read'],input_pins:[],visibility:'delegated_tools'}];
  Object.assign(fixture,{gateway,discovery:{
    select:()=>({from:()=>({where:async()=>[{id:'p',org_id:'org',user_id:'owner',app_run_authorization_version:1}]})}),
    execute:async()=>({rows:collisions.map(target=>({...target,evidence_present:true,grant_revision:'1',
      sessions:[['00000000-0000-4000-8000-000000000'+target.installation_id.slice(-1)+'00',1,'a','binding','connected']],
      registration_id:'reg-'+target.installation_id,runtime_epoch:1,reviewed_profile:'profile-'+target.installation_id,
      reviewed_transport:'transport-'+target.installation_id,operations:['read'],tools,approved:tools,revision:1,
      id:target.installation_id+'ag1',resource_binding_id:'binding',active_version_id:'v',active_grant_snapshot_id:'s'}))}),
  }});
  const {installedToolSchemas}=await import('../src/lib/app-installed-tool-discovery.js');
  const discover=()=>installedToolSchemas({kind:'personal_mcp',org_id:'org',user_id:'owner',token_id:'p'});
  state='installed';
  assert.deepEqual(await discover(),[]);
  state='mixed';
  assert.deepEqual((await discover()).map(t=>t.name),['parcel_lookup']);
  Date.now=()=>clock;
  for(state of ['form timeout','repair timeout']){
    const {operation,...candidate}=collisions[0]!;
    await assert.rejects(gateway.toolAccount(actor,candidate,operation),error=>error instanceof AppError&&error.status===503&&error.cause===failure);
    await assert.rejects(gateway.toolAccounts(actor,collisions),error=>error instanceof Error&&error.cause instanceof Error&&error.cause.message==='lock_timeout');
  }
  for(state of ['repair missing','repair cycle','repair invalid','form missing','form split','pending','invalid deadline','expiry during locator','late session','late grant']){
    clock=started;
    seen.clear();
    const {operation,...target}=collisions[0]!;
    await assert.rejects(gateway.toolAccount(actor,target,operation),{code:'APP_STALE',status:409},state);
    clock=started;
    seen.clear();
    await assert.rejects(discover(),/APP_INTEGRATION_CATALOG_UNAVAILABLE/,state);
  }
  state='expiry during locator';clock=started;seen.clear();
  const priorSessions=sessionsRead.length,shortActor={...actor,access_expires_at:started+1000};
  await assert.rejects(gateway.toolAccount(shortActor,target,'read'),{code:'APP_STALE'});
  assert.equal(sessionsRead.length,priorSessions,'no session command after a delayed locator');
  clock=started;
  await assert.rejects(gateway.toolAccounts(shortActor,collisions),/APP_INTEGRATION_CATALOG_UNAVAILABLE/);
  assert.equal(sessionsRead.length,priorSessions);
  Date.now=realNow;
  state='installed';
  await assert.rejects(gateway.toolAccounts(actor,[{...collisions[0]!,unexpected:true} as typeof collisions[number]]),/APP_INTEGRATION_CATALOG_UNAVAILABLE/);
  await assert.rejects(gateway.toolAccount(actor,{...target,extra:'no'} as typeof target,'read'),{code:'APP_STALE',status:409});
  const locatorsBefore=locatorReads;
  await assert.rejects(gateway.toolAccounts(actor,Array.from({length:257},(_,i)=>({...collisions[0]!,installation_id:String(i)}))),/APP_INTEGRATION_CATALOG_UNAVAILABLE/);
  assert.equal(locatorReads,locatorsBefore);
  state='accounts';
  sessionsRead.length=0;
  await gateway.toolAccounts(actor,accounts);
  assert.deepEqual(sessionsRead,[...sessionsRead].sort());
  for(state of ['duplicate','timeout','fault','revocation','absent','store failure','ambiguous','overflow','changed during read']){
    order.length=0;
    await assert.rejects(gateway.toolAccounts(actor,collisions),/APP_INTEGRATION_CATALOG_UNAVAILABLE/,state);
    order.length=0;
    await assert.rejects(discover(),/APP_INTEGRATION_CATALOG_UNAVAILABLE/,state);
    if(state==='duplicate'||state==='ambiguous'||state==='overflow'){
      const {operation,...candidate}=collisions[state==='overflow'?1:0]!;
      await assert.rejects(gateway.toolAccount(actor,candidate,operation),{code:'APP_STALE',status:409});
    }
    if(state==='fault'||state==='store failure'){
      const {operation,...target}=collisions[0]!;
      await assert.rejects(gateway.toolAccount(actor,target,operation),/unavailable/);
    }
  }
  state='capacity';
  for(const size of [0,10,50])for(const concurrency of [1,4]){
    const targets=Array.from({length:size},(_,i)=>({...collisions[0]!,installation_id:'app'+Math.floor(i/10),store_key:'store_'+(i%10)}));
    reads=grantReads=locatorReads=fences=setup=0;
    const results=await Promise.all(Array.from({length:concurrency},()=>gateway.toolAccounts(actor,targets)));
    for(const result of results)assert.equal(result.filter(Boolean).length,size);
    assert.equal(reads,concurrency*size/10);
    assert.equal(grantReads,size?concurrency:0);
    assert.equal(locatorReads,size?concurrency:0);
    assert.equal(fences,size?2*concurrency:0);
    assert.equal(setup,size?concurrency*(1+size/10):0);
    console.log({size,concurrency,reads,grantReads,locatorReads,fences,setup});
  }
  // Feed the real record decoder and shared predecessor validator two
  // successive repairs. The authoritative policy and store are unchanged.
  state='repair valid';
  const {AppConnectionSessionRecordSchema}=await import('../src/lib/app-connection-session-service.js');
  const at=new Date().toISOString();
  const root=AppConnectionSessionRecordSchema.parse({
    session_id:uuid(1001),revision:1,state:'connected',callback_consumed:true,callback_state_hash:'b'.repeat(64),
    callback_expires_at:expiry.toISOString(),created_at:at,updated_at:at,action_consents:[],
    runtime_session_ref:'initial',account:{account_ref:'a',label:'Fixture'},
    scope:{...scope(uuid(1002)),org_id:uuid(900),owner_user_id:uuid(904),operator_user_id:uuid(904),
      runtime_registration_id:uuid(905),resource_binding_id:uuid(906),app_version_id:uuid(907),grant_snapshot_id:uuid(908),
      runtime_epoch:1,lifecycle_epoch:1,grant_epoch:1,profile_digest:digest,package_digest:digest,
      grant_snapshot_digest:digest,consent_expires_at:expiry.toISOString()},
    profile:{...profile,schema_version:'deft.app_connection_profile.v1',provider_id:'provider',resource_key:'resource',
      operator_user_id:uuid(904),action_keys:[],authorization_origin:'https://runtime.example.test',credential_custody:'runtime',executable:false},
  });
  function repair(source:typeof root,generation:number){
    const session_id=uuid(1100+generation);
    return AppConnectionSessionRecordSchema.parse({...root,session_id,runtime_session_ref:'repair'+generation,
      credential_repair:{schema_version:'deft.app_connection_credential_repair.v1',reservation_closed:true,begin_consumed:true,
        source:{session_id:source.session_id,session_revision:source.revision,scope:source.scope,runtime_session_ref:source.runtime_session_ref,account_ref:'a'},
        transport_digest:digest,review_expires_at:expiry.toISOString(),historical_attempts:[],publication_continuity_digest:null,
        review:{account:root.account,custody_generation:generation,custody_digest:digest,digest,
          fence:{reservation_id:uuid(1200+generation),repair_session_id:session_id,source_session_id:source.session_id,source_revision:source.revision,
            account_ref:'a',resource_binding_id:source.scope.resource_binding_id,old_custody_generation:generation,
            planned_custody_generation:generation+1,identity_digest:digest,fence_digest:digest,historical_attempts:[],publication_continuity_digest:digest}},
        receipt:{custody_generation:generation+1,receipt_digest:digest}}});
  }
  const prior=repair(root,1);
  repaired=repair(prior,2);
  const {currentCatalogStores,currentAppDataAuthority}=await import('../src/lib/app-data-authority.js');
  const owner={...actor,org_id:root.scope.org_id,user_id:root.scope.owner_user_id};
  const guard=Object.assign(async()=>{},{current_web_session_expires_at:()=>expiry});
  setup=0;
  predecessors.push(prior,root);
  const web=()=>currentAppDataAuthority(owner,repaired!.session_id,'store_1',guard,false,undefined,'none',false,started,outer as never);
  assert.deepEqual((await web()).consent_connection_ids,[repaired.session_id,prior.session_id,root.session_id]);
  predecessors.push(prior,{...root,revision:2});
  await assert.rejects(web(),{code:'APP_ACCESS_DENIED',status:403});
  predecessors.push(prior,{...root,state:'disconnected'});
  await assert.rejects(web(),{code:'APP_ACCESS_DENIED',status:403});
  assert.equal(setup,0,'no tool settings on Web transaction');
  predecessors.push(prior,root,prior,root);
  const scalarStore=await currentAppDataAuthority(owner,repaired.session_id,'store_1',guard,false,undefined,'none',true);
  const listing=await currentCatalogStores(owner,repaired.session_id,['store_1'],guard);
  assert.deepEqual(listing.get('store_1'),scalarStore);
  assert.deepEqual(scalarStore.consent_connection_ids,[repaired.session_id,prior.session_id,root.session_id]);
  assert.equal(predecessors.length,0);
  predecessors.push(prior,{...root,revision:2});
  await assert.rejects(currentCatalogStores(owner,repaired.session_id,['store_1'],guard),{code:'APP_STALE',status:409});
});

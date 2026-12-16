import {registerHooks} from 'node:module';
import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {AppError} from '../src/lib/app-errors.js';

test('released record and resource authority sample expiry after the final saved read and preserve outages',async t=>{
 const prior=process.env.DEFT_APPS_ENABLED;
 process.env.DEFT_APPS_ENABLED='true';
 const start=Date.now(),end=start+1000;
 let now=start,reads=0,late=false,fault:Error|undefined;
 t.mock.method(Date,'now',()=>now);
 const scope={installation_id:'i',app_version_id:'v',grant_snapshot_id:'g',resource_key:'r',consent_expires_at:new Date(end+5000).toISOString()};
 const profile={key:'p',runtime_requirement_key:'req'};
 const store={key:'store',resource_key:'r',runtime_requirement_key:'req'};
 const session={session_id:randomUUID(),state:'connected',revision:1,account:{account_ref:'a'},runtime_session_ref:'runtime',scope,profile};
 const action={action_key:'send',action_binding_id:'b'};
 const snapshot={scope,store,connection:{session_id:session.session_id,session_revision:1,runtime_session_ref:'runtime',account_ref:'a'},data_policy_digest:''};
 const consent={snapshot,consent_id:'data',consent_digest:'',created_at:new Date(start),expires_at:new Date(end+2000)};
 const plan={snapshot_id:'id',account_ref:'a'};
 const prepared={snapshot_id:'id',snapshot_digest:'digest',input:plan,action_key:'send',resource_key:'r',
   schema_version:'deft.app_prepared_resource_action.v1',expires_at:new Date(end).toISOString()};
 const row={result:{prepared,prepared_resource:prepared},access_expires_at:new Date(end+3000),web_session_id:'sid'};
 const query={from:()=>query,where:()=>query,orderBy:()=>query,limit:()=>[row]};
 let probes=0;
 let expectedTx:unknown;
 const fixture={consent,checkTx:(tx:unknown)=>{if(expectedTx)assert.equal(tx,expectedTx);},db:{execute:async()=>{probes++;if(fault)throw fault;return {rows:[]};},select:()=>query,
  transaction:(fn:Function)=>fn({execute:async()=>({rows:[]})})},
  read(){if(++reads===2&&late)now=end;return session;},
  authority(...args:unknown[]){
   if(expectedTx){assert.equal(args[4],expectedTx);assert.equal(args[7],true);}
   (args[5] as Function)({scope,grant_record_stores:[store],manifest:{record_stores:[store],owner_connections:[
    {resource_key:'r',provider_profile_key:'p',runtime_requirement_key:'req',max_consent_seconds:60}]}});
   return {scope,profile,connection_protocol:'v2',action_consents:[action],expires_at:end+3000};
  }};
 Object.assign(globalThis,{releaseFixture:fixture});
 const hook=registerHooks({resolve(name,ctx,next){
  if(ctx.parentURL?.endsWith('/app-run-attempt-runner.ts')){
   const stub=({
    './app-runtime-authority.js':'export const loadLiveRuntimeAuthority=async()=>({pin:{runtime_binding_id:"b",runtime_epoch:1,session_epoch:1}}),runtimeRunMatchesAuthority=async()=>({input_schema:{properties:{resource_action_version:{}}}});',
    './db.js':'export const db={select:()=>({from:()=>({where:()=>({limit:()=>[{run_id:"run"}]})})})};',
    './env.js':'export const isAppRuntimeChannelEnabled=()=>true,isAppV5RuntimeActionsEnabled=()=>true,isAppNativeCalendarEnabled=()=>false,isAppResourceSyncChannelEnabled=()=>false,isAppAttachmentBrokerEnabled=()=>false;',
    '@deft/app-kit/core':'export * from '+JSON.stringify(import.meta.resolve('@deft/app-kit/core'))+';export const parseRuntimeObjectInput=(_,v)=>v;',
   } as Record<string,string>)[name];
   if(stub)return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(stub)};
  }
  if(!ctx.parentURL?.endsWith('/app-data-authority.ts')&&!(ctx.parentURL?.endsWith('/app-integration-tool-prepared.ts')&&name==='./db.js'))return next(name,ctx);
  const body=({
   './db.js':'export const db=f.db;',
   './env.js':'export const isAppOwnerConnectionsEnabled=()=>true;',
   './app-data-prepared-effect.js':'export const verifiedRetainedPreparedRecordAction=v=>v;',
   './app-data-connection-read.js':'export const readSavedAppDataConnection=f.read;',
   './app-connection-upgrade-fence.js':'export const appConnectionUpgradeSourceIsAvailable=()=>true;',
   './app-connection-session-authority.js':'export const currentAppConnectionReadAuthority=f.authority;',
   './app-data-store.js':'export class PostgresAppDataStore {constructor(_,tx){f.checkTx(tx)} activeConsent(){return [f.consent]} activeConsents(){return []}}',
  } as Record<string,string>)[name];
  return body?{shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent('const f=globalThis.releaseFixture;'+body)}:next(name,ctx);
 }});
 t.after(()=>{hook.deregister();Reflect.deleteProperty(globalThis,'releaseFixture');
  if(prior===undefined)delete process.env.DEFT_APPS_ENABLED;else process.env.DEFT_APPS_ENABLED=prior;});
 const kit=await import('@deft/app-kit/core');
 for(const schema of [kit.AppDataConsentSnapshotSchema,kit.AppResourceActionReleasedInputSchema]){
  const original=Object.getOwnPropertyDescriptor(schema,'parse');
  Object.defineProperty(schema,'parse',{configurable:true,value:(value:unknown)=>value});
  t.after(()=>{if(original)Object.defineProperty(schema,'parse',original);else Reflect.deleteProperty(schema,'parse');});
 }
 const {authorizeReleasedAppDataAction,appDataDigest,currentAppDataContext}=await import('../src/lib/app-data-authority.js');
 snapshot.data_policy_digest=appDataDigest(store);
 consent.consent_digest=appDataDigest(snapshot);
 await t.test('optional identity probes preserve outages and resolve skips metadata',async()=>{
  const caller={org_id:'o',user_id:'owner',access_expires_at:end};
  let probes=0;
  const metadata=async()=>{probes++;throw new AppError('provider unavailable','APP_PROVIDER_UNAVAILABLE',503);};
  await assert.rejects(currentAppDataContext(caller,session.session_id,undefined as never,{},metadata),{status:503,code:'APP_PROVIDER_UNAVAILABLE'});
  assert.equal(probes,1);
  const result=await currentAppDataContext(caller,session.session_id,undefined as never,{includeIdentities:false},metadata);
  assert.deepEqual(result.identities,[]);assert.equal(probes,1);
 });
 for(const kind of ['record','resource']){
  const supplied={execute:async()=>({rows:[]}),select:()=>query};
  const release=(tx?:typeof supplied)=>authorizeReleasedAppDataAction({...scope,org_id:'o',owner_id:'owner',runtime_registration_id:'reg',
   runtime_binding_id:'b',operation_name:'send',input:{...plan,[kind+'_action_version']:'deft.app_prepared_'+kind+'_action.v1',
    [kind+'_store_key']:'store',connection_session_id:session.session_id,connection_revision:1,data_consent_id:'data',
    data_consent_digest:consent.consent_digest,prepared_digest:'digest'}},tx as never);
  await t.test(kind+' on caller transaction performs no standalone release probe',async()=>{
   const before=probes;
   fault=undefined;now=start;late=false;prepared.expires_at=new Date(end).toISOString();
   expectedTx=supplied;
   try{assert.equal(await release(supplied),true);}finally{expectedTx=undefined;}
   assert.equal(probes,before);
  });
  for(const mode of ['valid','late','invalid','invalid-day','timeout','pool','connection']){
   await t.test(kind+' '+mode,async()=>{
    reads=0;now=start;late=mode==='late';
    prepared.expires_at=mode==='invalid'?'invalid':mode==='invalid-day'?'2099-02-30T00:00:00.000Z':new Date(end).toISOString();
    fault=mode==='pool'?Error('timeout exceeded when trying to connect'):mode==='connection'?Error('wrapped',{cause:Object.assign(Error('lost'),{code:'08006'})}):mode==='timeout'?new AppError('timeout','APP_RUNTIME_UNAVAILABLE',503):undefined;
    if(fault)await assert.rejects(release(),{status:503});
    else {assert.equal(await release(),mode==='valid');if(!mode.startsWith('invalid'))assert.equal(reads,2);}
   });
  }
 }
 await t.test('real attempt runner paths reach the release check and withhold on a wrapped timeout',async()=>{
  const {AppRunAttemptRunner}=await import('../src/lib/app-run-attempt-runner.js');
  const input={org_id:'o',attempt_id:'attempt',run_id:'run',session_id:'session',claim_token:'token',token_hash:'hash',sequence:1};
  const run={id:'run',org_id:'o',provider_kind:'app_runtime',state:'running',execution_released_at:new Date(start),
   input_expires_at:new Date(end+5000),result_expires_at:new Date(end+5000),initiating_actor_type:'human',execution_actor_type:'human',
   initiating_actor_id:'owner',execution_actor_id:'owner'};
  const attempt={id:'attempt',claim_token:'token',runtime_binding_id:'b',runtime_epoch:1,runtime_session_epoch:1,
   runtime_session_id:'session',runtime_sequence:1,state:'provider_call_started',lease_expires_at:new Date(end+4000)};
  const rows=Object.assign([attempt],{for:()=>[attempt]});
  const tx={execute:async(query:{queryChunks:{value?:string[]}[]})=>{
   if(!query.queryChunks.some(chunk=>chunk?.value?.[0]?.includes('FROM app_integration_data_invocations')))return {rows:[]};
   probes++;if(fault)throw fault;return {rows:[]};},select:(fields?:unknown)=>({from:()=>({where:()=>({limit:()=>fields?[]:rows})})})};
  const runner=new AppRunAttemptRunner({transaction:(work:Function)=>work(tx),lockRun:async()=>run} as never,
   {readInput:async()=>({resource_action_version:'deft.app_prepared_resource_action.v1'})} as never,
   {fingerprintText:()=>({fingerprint:'h'}),fingerprintTextCandidates:()=>[]} as never,{} as never,undefined,()=>new Date(start));
  const unavailable=new AppError('timeout','APP_RUNTIME_UNAVAILABLE',503);
  fault=Object.assign(Error('wrapped'),{cause:unavailable});
  probes=0;
  fixture.db.execute=async()=>{assert.fail('second checkout');};
  await assert.rejects(runner.startRuntimeAttempt(input),unavailable);
  assert.equal(probes,1);
  await assert.rejects(runner.authorizeRuntimeAttempt(input),unavailable);
  assert.equal(probes,2);
  await assert.rejects(runner.completeRuntimeAttempt({org_id:'o',token_hash:'hash',result:input as never}),unavailable);
  assert.equal(probes,3);
  await assert.rejects(runner.renewLease('o','attempt','token',input),unavailable);
  assert.equal(probes,4);
  fault=new AppError('Denied','APP_ACCESS_DENIED',403);
  assert.equal(await runner.authorizeRuntimeAttempt(input),null);
  assert.equal(probes,5);
 });
});
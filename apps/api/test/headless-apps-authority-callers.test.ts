import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {registerHooks} from 'node:module';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {drizzle} from 'drizzle-orm/node-postgres';

// Exercise actual consumer functions and the real registry query builder.
// Only upstream request decoding, unrelated admission and SQL replies are fixtures.
test('registry failure and global overflow reach authority consumers',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'registry-callers-')),path=join(dir,'deployment.json');
 const prior={...process.env};
 const key=(current:string)=>({current,keys:{[current]:Buffer.from(randomUUID().replaceAll('-','')).toString('base64')}});
 Object.assign(process.env,{DEFT_APP_RUN_KEYRINGS:JSON.stringify({schema_version:'deft.app_run_keyring.v1',
   run_encryption:key('enc-v1'),receipt_signing:key('sig-v1'),fingerprint:key('fp-v1')}),DEFT_APP_CONNECTION_HTTP_CONFIG:path,DEFT_APPS_ENABLED:'true',DEFT_APP_OWNER_CONNECTIONS_ENABLED:'true',
  DEFT_APP_RUNTIME_CHANNEL_ENABLED:'true',DEFT_APP_RESOURCE_SYNC_CHANNEL_ENABLED:'true',DEFT_APP_PRIVATE_STATE_ENABLED:'true',DEFT_APP_EXPERIENCE_RESOURCE_EXPOSURE_ENABLED:'true',DEFT_APP_RUNS_ENABLED:'true',DEFT_APP_RUN_APP_ORIGIN_ENABLED:'true',DEFT_APP_ATTACHMENT_BROKER_ENABLED:'true',DEFT_APP_V5_RUNTIME_ACTIONS_ENABLED:'true'});
 t.after(async()=>{for(const name in process.env)if(!(name in prior))delete process.env[name];Object.assign(process.env,prior);await rm(dir,{recursive:true,force:true});});
 const digest='sha256:'+'a'.repeat(64);
 const profile={schema_version:'deft.app_connection_profile.v1',key:'mail',provider_id:'mail',operator_user_id:randomUUID(),
  runtime_requirement_key:'mail',resource_key:'messages',action_keys:['send'],authorization_origin:'https://auth.example.test',
  credential_custody:'runtime',executable:false};
 const root={org_id:randomUUID(),installation_id:randomUUID(),runtime_registration_id:randomUUID(),runtime_epoch:1,profile,
  endpoint:'https://runtime.example.test/v1/connections',runtime_auth_token:'b'.repeat(43),authority_token_sha256:digest};
 await writeFile(path,JSON.stringify({schema_version:'deft.app_connection_http_registrations.v1',entries:[root]}),{mode:0o600});
 const scope={org_id:root.org_id,installation_id:root.installation_id,runtime_registration_id:root.runtime_registration_id,
  owner_user_id:randomUUID(),operator_user_id:profile.operator_user_id,app_version_id:randomUUID(),grant_snapshot_id:randomUUID(),
  resource_binding_id:randomUUID(),resource_key:'messages',target_key:'mail',runtime_epoch:1,grant_epoch:1,lifecycle_epoch:1,
  profile_digest:digest,package_digest:digest,grant_snapshot_digest:digest,consent_expires_at:new Date(Date.now()+60000).toISOString()};
 const at=new Date().toISOString();
 const source={session_id:randomUUID(),scope,profile,revision:1,state:'connected',callback_state_hash:'a'.repeat(64),
  callback_consumed:true,callback_expires_at:scope.consent_expires_at,account:{account_ref:'a',label:'A'},
  runtime_session_ref:'runtime',created_at:at,updated_at:at};
 let mode='failure',reads=0,inspection='';
 const driver=drizzle({query:async(query:{text:string})=>{
  assert.match(query.text,/registry_alias_limit/);reads++;
  if(mode==='valid')return {rows:[]};
  if(mode==='failure')throw Object.assign(Error('private fault'),{code:'55P03'});
  return {rows:[[1,257,root.org_id,null,null,digest,digest]]};
 }} as never);
 const fixture={source,db:{transaction:(work:Function)=>work(driver)},finish:(...args:unknown[])=>{inspection=String(args[2]);},
  admission:{scope,connection:{account_ref:'a'},expires_at:Date.now()+60000,store:{supplemental_effects:[{action_key:'send',key:'effect',version:'v'}]}}};
 Object.assign(globalThis,{callerFixture:fixture});
 const hooks=registerHooks({resolve(name,ctx,next){
  const parent=ctx.parentURL?.split('/').at(-1);
  let body='';
  if(parent==='app-upgrade-trust-registry.ts'&&name==='./db.js')body='export const db=f.db;';
  if(parent==='app-upgrade-trust-continuity.ts')body=({
   './app-connection-current-locators.js':'export const currentConsentContinuationSourceLocators=()=>({limit:()=>[{record:f.source}]});',
   './app-connection-session-service.js':'export const AppConnectionSessionRecordSchema={parse:v=>v};',
   './app-connection-session-authority.js':'export const currentAppConnectionReadAuthority=async()=>f.source;',
   './app-connection-upgrade-fence.js':'export const appConnectionUpgradeSourceIsAvailable=async()=>true;',
  } as Record<string,string>)[name]??'';
  if(parent==='app-resource-observation-authority.ts'&&name==='./app-connection-upgrade-fence.js')
   body='export const appConnectionUpgradeSourceIsAvailable=async()=>true;';
  if(parent==='app-data-authority.ts'&&name==='./app-integration-runtime-gateway.js')
   body='export const maybeAppIntegrationDataRuntimeAuthority=async()=>null;';
  if(parent==='app-data-service.ts'&&name==='./app-connection-current-locators.js')
   body='export const currentConnectionSessionLocators=()=>({limit:()=>[{session:{record:f.source}}]});';
  if(parent==='app-data-service.ts'&&name==='./app-data-authority.js')
   body='export const appDataDenied=()=>Error("denied"),appDataDigest=()=>null,appDataRequiresConsent=()=>true,currentAppDataAuthority=()=>null,currentAppDataContext=async()=>f.lookup();';
  if(parent==='app-resource-sync-historical-closure-authority.ts'&&name==='./app-attachment-sync-authority.js')
   body='export const loadLiveAttachmentSyncBindingAuthority=async tx=>f.lookup(tx);';
  if(parent==='app-run-inspection-service.ts')body=({
   './app-run-inspection-lease.js':'export const beginRunInspection=async()=>true,finishRunInspection=f.finish,readRunInspectionLease=()=>null;',
   './app-data-authority.js':'export const appDataDigest=()=>"d",currentAppDataAuthority=async()=>f.admission,appDataRetainedGuard=()=>null,appDataDenied=()=>Error("unexpected denial");',
  } as Record<string,string>)[name]??'';
  if(parent==='app-runtime-authority-service.ts'&&name==='./db.js')body='export const db={select:()=>({from:()=>({where:()=>({limit:()=>[{app_installation_id:f.source.scope.installation_id}]})})})};';
  if(parent==='app-connection-consent-continuation-service.ts'&&name==='./app-connection-session-authority.js')
   body='export const currentConsentContinuationAuthority=async()=>f.source,currentAppConnectionReadAuthority=async()=>f.source,retainedWebGuard=()=>null;';
  return body?{shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent('const f=globalThis.callerFixture;'+body)}:next(name,ctx);
 }});
 t.after(()=>{hooks.deregister();Reflect.deleteProperty(globalThis,'callerFixture');});
 const kit=await import('@deft/app-kit/core'),jobs=await import('../../../packages/app-kit/src/local-job.js');
 const form=await import('../../../packages/app-kit/src/connection-form.js');
 for(const schema of [kit.AppConnectionRuntimeAuthorityRequestSchema,kit.AppConnectionCredentialRepairAuthorityRequestSchema,
  kit.AppConnectionConsentContinuationAuthorityRequestSchema,kit.AppConnectionReattachAnyRuntimeRequestSchema,
  kit.AppConnectionUpgradeAuthorityRequestSchema,kit.AppConnectionRuntimeV2AuthorityRequestSchema,form.AppConnectionFormAuthorityRequestSchema,
  jobs.AppLocalJobInteractiveAuthorityRequestSchema,jobs.AppLocalJobClaimRequestSchema,jobs.AppLocalJobAuthorityRequestSchema,
  jobs.AppLocalJobCompleteRequestSchema,jobs.AppLocalJobVisibilityRequestSchema,kit.AppRunInspectionRuntimeRequestSchema,kit.AppDataRuntimeAuthorityRequestSchema]){
  const descriptor=Object.getOwnPropertyDescriptor(schema,'parse');
  Object.defineProperty(schema,'parse',{configurable:true,value:(v:unknown)=>v});
  t.after(()=>{if(descriptor)Object.defineProperty(schema,'parse',descriptor);else Reflect.deleteProperty(schema,'parse');});
 }
 const sessions=await import('../src/lib/app-connection-session-authority.js');
 const forms=await import('../src/lib/app-connection-form-authority.js');
 const repairs=await import('../src/lib/app-connection-credential-repair-authority.js');
 const upgrades=await import('../src/lib/app-connection-upgrade-authority.js');
 const reattach=await import('../src/lib/app-connection-reattachment-authority.js');
 const continuation=await import('../src/lib/app-connection-consent-continuation-authority.js');
 const {assertFreshContinuation}=await import('../src/lib/app-connection-consent-continuation-service.js');
 const local=await import('../src/lib/app-local-job-service.js');
 const {productionBackgroundAccessPorts}=await import('../src/lib/app-runtime-background-access.js');
 const {runtimeBackgroundAccessAuthority}=await import('../src/lib/app-runtime-authority-service.js');
 const {appRecordMirrorRuntime}=await import('../src/lib/app-record-mirror-runtime.js');
 const {AppRunInspectionService}=await import('../src/lib/app-run-inspection-service.js');
 const {captureUpgradeApprovals}=await import('../src/lib/app-upgrade-trust-continuity.js');
 const caller={org_id:scope.org_id,user_id:scope.owner_user_id,sid:'sid',access_expires_at:Date.now()+60000};
 const inspect=new AppRunInspectionService(caller,async()=>({...scope,action_key:'send',retained_expires_at:scope.consent_expires_at,
  original_input:{connection_session_id:'s',account_ref:'a',record_action_version:'deft.app_prepared_record_action.v1',
   record_store_key:'mail',effect_version:'v',effect_key:'effect',effect_custody_generation:1}} as never),'s');
 const {org_id,runtime_registration_id,operator_user_id,runtime_epoch,profile_digest,target_key,resource_key}=scope;
 const registration={org_id,runtime_registration_id,operator_user_id,runtime_epoch,profile_digest,target_key,resource_key};
 const {getAppConnectionSessionRegistry}=await import('../src/lib/app-connection-session-registry.js');
 Object.assign(fixture,{lookup:getAppConnectionSessionRegistry});
 const {appConnectionSessionRoutes}=await import('../src/routes/app-connection-sessions.js');
 const {loadObservationConnection}=await import('../src/lib/app-resource-observation-authority.js');
 const {loadHistoricalSyncClosureAuthority}=await import('../src/lib/app-resource-sync-historical-closure-authority.js');
 const {appDataRuntimeAuthority}=await import('../src/lib/app-data-authority.js');
 const {AppDataService}=await import('../src/lib/app-data-service.js');
 const context=new AppDataService(caller,undefined as never);
 const authority={binding:{id:scope.resource_binding_id,org_id,owner_user_id:caller.user_id,target_key,resource_key,consent_expires_at:new Date(scope.consent_expires_at)},
  registration:{id:runtime_registration_id,runtime_epoch,operator_user_id},installation:{id:scope.installation_id,lifecycle_epoch:1,grant_epoch:1},
  version:{id:scope.app_version_id,package_digest:digest},grant:{id:scope.grant_snapshot_id,snapshot_digest:digest}};
 function fixtureTx(rows:unknown[][]){
  const chain={from:()=>chain,where:()=>chain,limit:()=>chain,for:()=>rows.shift()};
  return new Proxy(driver,{get:(target,key)=>key==='select'&&rows.length?()=>chain:Reflect.get(target,key)}) as never;
 }
 const {loadOwnerConnectionAdmission}=await import('../src/lib/app-owner-connection-authority.js');
 const {installation_id,app_version_id,grant_snapshot_id}=scope;
 const policy={key:'personal_mailbox',resource_key:scope.resource_key,action_keys:['send'],max_consent_seconds:86400,
  provider_profile_key:profile.key,runtime_requirement_key:profile.runtime_requirement_key};
 const locked={manifest:{owner_connections:[policy]},
  installation:{org_id,id:installation_id,state:'active',active_version_id:app_version_id,active_grant_snapshot_id:grant_snapshot_id},
  version:{org_id,id:app_version_id,state:'active',installation_id,protocol_version:'7'},
  grant:{id:grant_snapshot_id,app_installation_id:installation_id,org_id,app_version_id,snapshot_kind:'effective'}};
 const admission={state:'active',app_installation_id:installation_id,policy_key:policy.key,operator_user_id,
  snapshot:{schema_version:'deft.owner_connection_admission.v1',org_id,installation_id,app_version_id,grant_snapshot_id,
   operator_user_id,policy,lifecycle_epoch:1,grant_epoch:1,package_digest:digest,grant_snapshot_digest:digest,
   policy_digest:digest,resource_descriptor_digest:digest,actions:[{action_key:'send',contract_digest:digest}],
   limits:{max_records_per_page:50,max_page_bytes:100000,max_retained_records:1000,max_retained_bytes:1000000,min_interval_seconds:300},
   connection_profile:profile,connection_profile_digest:digest,connection_transport_digest:digest}};
 const calls:Record<string,()=>Promise<unknown>>={
  'owner admission':()=>loadOwnerConnectionAdmission(fixtureTx([[admission]]),org_id,
   {admission_id:randomUUID(),admission_digest:digest},locked as never),
  'data authority':()=>appDataRuntimeAuthority({operation:'run_inspect'},undefined),
  'observation':()=>loadObservationConnection(fixtureTx([[{record:source}]]),authority as never,source.session_id),
  'historical admission':()=>loadHistoricalSyncClosureAuthority(fixtureTx([[{runtime_registration_id,id:'old'}],
   [{owner_connection_admission_id:'a',owner_connection_admission_digest:digest}]]),{run:{org_id},current_resource_binding_id:'new'} as never),
  'session':()=>sessions.appConnectionRuntimeAuthority({},undefined),
  'form':()=>forms.appConnectionFormRuntimeAuthority({},undefined),
  'repair':()=>repairs.appConnectionCredentialRepairRuntimeAuthority({},undefined),
  'reattachment':()=>reattach.appConnectionReattachmentRuntimeAuthority({},undefined),
  'upgrade':()=>upgrades.appConnectionUpgradeRuntimeAuthority({},undefined),
  'session v2':()=>upgrades.appConnectionRuntimeV2Authority({},undefined),
  'continuation':()=>continuation.appConnectionConsentContinuationRuntimeAuthority({},undefined),
  'continuation service':()=>assertFreshContinuation(driver as never,caller,undefined as never,source as never),
  'worker claim':()=>local.localJobClaim({},undefined),'worker complete':()=>local.localJobComplete({},undefined),
  'worker authority':()=>local.localJobAuthority({},undefined),'worker visibility':()=>local.localJobVisibility({},undefined),
  'interactive job':()=>local.localJobInteractiveAuthority({},undefined),
  'background access':()=>productionBackgroundAccessPorts().install(scope,profile as never,{} as never,new AbortController().signal),
  'background authority':()=>runtimeBackgroundAccessAuthority({registration},undefined),
  'mirror':()=>appRecordMirrorRuntime({scope,operation:'poll',store_key:'mail',mirror_key:'mail'},undefined),
  'inspection':()=>inspect.invoke('run_inspect'),
 };
 const {withRegistryGeneration}=await import('../src/lib/app-integration-tool-authority.js');
 const {withAuthorityRegistryScope}=await import('../src/lib/app-authority-registry-scope.js');
 await withAuthorityRegistryScope(async()=>{
  mode='valid';
  await getAppConnectionSessionRegistry();
  mode='failure';
  await assert.rejects(withRegistryGeneration(()=>getAppConnectionSessionRegistry()),{code:'APP_CONNECTION_PROFILE_UNAVAILABLE',status:503});
 });
 for(mode of ['failure','overflow']){
  for(const [label,call] of Object.entries(calls)){
   const before=reads;
   await assert.rejects(call(),{code:'APP_CONNECTION_PROFILE_UNAVAILABLE',status:503},label);
   assert.equal(reads,before+1,label);
   console.log(mode,label,'503');
  }
  const response=await appConnectionSessionRoutes.request('/runtime/authority',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
  assert.equal(response.status,503);
  const message=await response.text();
  assert.match(message,/APP_CONNECTION_PROFILE_UNAVAILABLE/);
  assert.doesNotMatch(message,/private fault|55P03|alias_total/);
  console.log(mode,'HTTP session authority 503');
  await t.test(mode+' must not become an empty data context',{todo:'AppDataService.contextOwned catches all AppErrors, service owner required'},async()=>{
   const beforeContext=reads;
   const result=context.context(scope.installation_id);
   await assert.rejects(result,{code:'APP_CONNECTION_PROFILE_UNAVAILABLE',status:503});
   assert.equal(reads,beforeContext+1);
  });
  assert.equal(inspection,'indeterminate');
  console.log(mode,'inspection indeterminate');
  const replies=[[{owner_user_id:caller.user_id,consent_expires_at:new Date(Date.now()+60000)}],
   [{owner_connection_admission_id:'a',operator_user_id:caller.user_id}],[{snapshot:{connection_transport_digest:digest}}],
   [{id:caller.user_id,role:'owner'}],[],[]];
  const query={from:()=>query,where:()=>query,orderBy:()=>query,limit:()=>query,then:(done:Function)=>done(replies.shift())};
  const tx=new Proxy(driver,{get:(target,key)=>key==='select'&&replies.length?()=>query:Reflect.get(target,key)});
  await assert.rejects(captureUpgradeApprovals(tx as never,org_id,scope.installation_id,scope.app_version_id,[caller.user_id],undefined as never),
   {code:'APP_CONNECTION_PROFILE_UNAVAILABLE',status:503,details:{retryable:true,outcome:'not_nominated',reason:'registry_unavailable'}});
  assert.equal(replies.length,0);
  console.log(mode,'upgrade not nominated, retryable');
 }
});

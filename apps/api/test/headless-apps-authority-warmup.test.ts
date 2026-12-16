import {registerHooks} from 'node:module';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import {AppError} from '../src/lib/app-errors.js';

test('cold action authority warms before transactional callers can write',async t=>{
 const installation_id=randomUUID(),session_id=randomUUID(),digest='sha256:'+'a'.repeat(64);
 const actor={org_id:randomUUID(),actor_id:randomUUID(),role:'admin',kind:'human'};
 const expiry=new Date(Date.now()+600000).toISOString();
 let record:unknown,ready=false,fail=false;
 const trace:string[]=[];
 const reached=Error('ready transaction reached');
 const fixture={
  disable:()=>{},
  runtime:()=>ready?{liveAuthorization:{}}:undefined,
  async warm(){trace.push('warm');if(fail)throw Error('custody unavailable');ready=true;},
  metadata:()=>record?{record,authority_operation:"prepare",authority_expires_at:new Date(expiry),access_expires_at:new Date(expiry)}:null,
  db:{transaction:async()=>{
   trace.push('transaction');
   if(!ready)throw new AppError('cold','APP_RUNTIME_UNAVAILABLE',503);
   throw reached;
  }},
 };
 Object.assign(globalThis,{warmFixture:fixture});
 const hooks=registerHooks({resolve(name,ctx,next){
  const parent=ctx.parentURL?.split('/').pop();
  let body='';
  if(parent==='app-connection-consent-continuation-authority.ts'){
   body=({
    '@deft/app-kit/core':'export const appConsentDeadline=()=>Infinity,AppConnectionConsentContinuationAuthorityRequestSchema={parse:v=>v},AppConnectionConsentContinuationAuthorityResultSchema={},appConnectionConsentContinuationPins=()=>({});',
    './app-connection-session-registry.js':'export const getAppConnectionSessionRegistry=async()=>({authenticate(){}}),connectionProfileDigest=()=>"";',
    './app-connection-consent-continuation-service.js':'export const assertFreshContinuation=()=>{},assertContinuationClosureIdentity=()=>{},continuationRequest=()=>({}),continuationReviewView=()=>{};',
   } as Record<string,string>)[name]??'';
  }
  if(parent==='app-connection-session-authority.ts'&&name==='./app-run-runtime.js')
   body='export const getAppRunRuntime=f.warm,readyAppRunRuntime=f.runtime;';
  if(parent==='app-connection-session-authority.ts'&&name==='./env.js')
   body='export let APP_RUNS_ENABLED=true; export const APP_AUTOMATIONS_ENABLED=false; f.disable=()=>{APP_RUNS_ENABLED=false};';
  if(['app-runtime-upgrade.ts','app-connection-consent-continuation-service.ts','app-connection-consent-continuation-authority.ts'].includes(parent??'')){
   body=({
    './db.js':'export const db=f.db;',
    './app-upgrade-trust-continuity.js':'export const upgradeContinuityParticipants=async()=>["manager"],captureUpgradeApprovals=()=>[],continuityProof=()=>{},UPGRADE_PROOF_ACTION="proof";',
    './app-connection-current-locators.js':'export const currentConnectionBindingLocators=()=>({limit:()=>[{target_key:"primary"}]}),currentConsentContinuationSourceLocators=()=>[];',
    './app-connection-consent-continuation-store.js':'export class PostgresConsentContinuationStore{metadata=f.metadata};export const ConsentContinuationRecordSchema={},continuationDenied=()=>Error("denied"),assertContinuationSource=()=>{},lockContinuationTarget=()=>{};',
   } as Record<string,string>)[name]??body;
  }
  return body?{shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent('const f=globalThis.warmFixture;'+body)}:next(name,ctx);
 }});
 t.after(()=>{hooks.deregister();Reflect.deleteProperty(globalThis,'warmFixture');});
 const {activateAttachmentUpgrade}=await import('../src/lib/app-runtime-upgrade.js');
 const {AppConnectionConsentContinuationService}=await import('../src/lib/app-connection-consent-continuation-service.js');
 const {appConnectionConsentContinuationContext,appConnectionConsentContinuationRuntimeAuthority}=await import('../src/lib/app-connection-consent-continuation-authority.js');
 const service=new AppConnectionConsentContinuationService({org_id:actor.org_id,user_id:actor.actor_id} as never,undefined as never);
 const reviewed={session_id,state:'reviewed',review:{digest},review_expires_at:expiry};
 const cases={
  upgrade:()=>activateAttachmentUpgrade(actor as never,installation_id,{schema_version:'deft.app_attachment_upgrade_review_request.v1',
   pending_work_policy:'drain_before_activation',prior_app_version_id:'v1',app_version_id:'v2',expected_prior_package_digest:digest,
   expected_prior_grant_snapshot_digest:digest,expected_package_digest:digest,expected_requested_snapshot_digest:digest,
   expected_lifecycle_epoch:1,expected_grant_epoch:1,expected_review_digest:digest,accept_host_policy:true},{} as never),
  review:()=>{record=null;return service.review({installation_id,request_id:session_id,target_key:'primary',source_session_id:randomUUID(),consent_expires_at:expiry});},
  activate:()=>{record=reviewed;return service.activate({session_id,review_digest:digest});},
  status:()=>{record={...reviewed,state:'activating',activation_started:true};return service.status({session_id});},
  callback:()=>{record={state:'preparing',review_expires_at:expiry};return appConnectionConsentContinuationRuntimeAuthority({scope:{org_id:actor.org_id,owner_user_id:actor.actor_id},session_id,operation:'prepare',expires_at:expiry},undefined);},
  context:()=>appConnectionConsentContinuationContext({} as never,installation_id,undefined as never),
 };
 for(const [name,call] of Object.entries(cases))await t.test(name,async()=>{
  ready=false;fail=false;trace.length=0;
  await assert.rejects(call(),error=>error===reached);
  assert.deepEqual(trace,['warm','transaction']);
  trace.length=0;
  await assert.rejects(call(),error=>error===reached);
  assert.deepEqual(trace,['transaction'],'ready calls never repeat inventory');
  trace.length=0;ready=false;fail=true;
  await assert.rejects(call(),{status:503,code:'APP_RUNTIME_UNAVAILABLE'});
  assert.deepEqual(trace,['warm']);
 });
 fixture.disable();
 ready=false;trace.length=0;
 await (await import('../src/lib/app-connection-session-authority.js')).warmConnectionActionRuntime();
 assert.deepEqual(trace,[],'disabled runtime keeps the prior caller behavior');
});

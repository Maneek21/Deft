import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {randomUUID} from 'node:crypto';
import type {AppRunTransaction} from '../src/lib/app-run-repository.js';

test('explicit capture requires one live consent through the last participant check',async t=>{
 const started=Date.now(),end=started+60000,owner=randomUUID(),binding=randomUUID();
 const action={action_key:'send',action_binding_id:binding};
 const profile={action_keys:['send']},policy={key:'p',resource_key:'items',provider_profile_key:'p',runtime_requirement_key:'r',action_keys:['send']};
 const current={binding:{id:'b',target_key:'t',resource_key:'items',owner_user_id:owner,consent_expires_at:new Date(end)},
  version:{id:'v'},grant:{id:'g'},installation:{id:'i'},registration:{owner_connection_admission_id:'admit',operator_user_id:owner},
  manifest:{owner_connections:[policy]},descriptor:{runtime_requirement_key:'r'},
  owner_connection_admission:{policy,snapshot:{connection_profile:profile,connection_profile_digest:'d',connection_transport_digest:'t'}}};
 let mode='valid',captures=0,now=started;
 const original=Date.now;
 Date.now=()=>now;
 let ready=true,inside=false,bootstraps=0;
 const fixture={runtime:()=>ready?verified:undefined,
  bootstrap(){assert.equal(inside,false);bootstraps++;if(!ready)throw Error('missing referenced key');return fixture.runtime();},
  async transaction(fn:Function){assert.equal(inside,false);inside=true;try{return await fn(tx);}finally{inside=false;}},
  current,registry:{profile:()=>profile,transportDigest:()=>'t',reviewedProtocol:()=>'v2',protocol:()=>'v2',assertReady:()=>{}},
  final(){if(mode==='late')now=started+2000;return true;},
  capture(){
   captures++;
   if(mode==='stale')throw Error('APP_RUN_AUTHORIZATION_STALE');
   if(mode==='failure')throw Error('operational');
   return {protocol_version:'7',operator_user_id:mode==='operator'?'other':owner,registration:{runtime_epoch:1},
    owner_target_consent_expires_at:new Date(mode==='expired'?started:started+1000),authorization_snapshot:{}};
  }};
 const verified={liveAuthorization:{captureFreshConsentInTransaction:fixture.capture}};
 Object.assign(globalThis,{captureFixture:fixture});
 const hook=registerHooks({resolve(specifier,context,next){
  if(context.parentURL?.endsWith('/app-upgrade-trust-continuity.ts')){
   const body=({
    './app-connection-current-locators.js':'export const currentConsentContinuationSourceLocators=()=>({limit:()=>[{record:{scope:{app_version_id:"v"}}}]});',
    './app-connection-session-service.js':'export const AppConnectionSessionRecordSchema={parse:v=>v};',
    './app-connection-upgrade-fence.js':'export const appConnectionUpgradeSourceIsAvailable=async()=>true;',
   } as Record<string,string>)[specifier];
   if(body)return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(body)};
  }
  if(!context.parentURL?.endsWith('/app-connection-session-authority.ts'))return next(specifier,context);
  const body=({
   './app-connection-current-locators.js':'export const currentConnectionBindingLocators=()=>({limit:()=>[{id:"b"}]});',
   './app-attachment-sync-authority.js':'export const loadLiveAttachmentSyncBindingAuthority=()=>f.current,loadConsentContinuationBindingIdentity=()=>null;',
   './app-attachment-authority.js':'export const attachmentFinalAuthorityIsCurrent=f.final;',
   './app-connection-session-registry.js':'export const connectionProfileDigest=()=>"d",getAppConnectionSessionRegistry=async()=>f.registry;',
   './app-run-runtime.js':'export const getAppRunRuntime=f.bootstrap,readyAppRunRuntime=f.runtime;',
   './db.js':'export const db={transaction:f.transaction};',
   './app-run-live-authorization.js':'export class PostgresAppRunLiveAuthorization {captureReviewedRuntimeInTransaction=f.capture}',
   './env.js':'export const APP_RUNS_ENABLED=true,APP_AUTOMATIONS_ENABLED=false;',
   './app-grant-service.js':'export const digestAppGrantValue=()=>"sha256:"+"b".repeat(64);',
  } as Record<string,string>)[specifier];
  return body?{shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent('const f=globalThis.captureFixture;'+body)}:next(specifier,context);
 }});
 t.after(()=>{hook.deregister();Date.now=original;Reflect.deleteProperty(globalThis,'captureFixture');});
 const {currentAppConnectionReadAuthority}=await import('../src/lib/app-connection-session-authority.js');
 const tx={select:()=>({from:()=>({where:()=>({limit:()=>Array.from({length:mode==='removed'?0:mode==='duplicate'?2:1},()=>({id:mode==='rotated'?randomUUID():binding,action_key:'send'}))})})})} as unknown as AppRunTransaction;
 const guard=Object.assign(async()=>{},{current_web_session_expires_at:()=>new Date(end)});
 const read=(requested:typeof action|'none'=action)=>currentAppConnectionReadAuthority({org_id:'o',user_id:owner,access_expires_at:end},
  {installation_id:'i',target_key:'t'},guard,requested,tx,undefined,undefined,true,started);
 assert.equal((await read('none')).expires_at,end);
 assert.equal(captures,0);
 ready=false;
 await assert.rejects(read(),{code:'APP_RUNTIME_UNAVAILABLE',status:503});
 assert.equal(bootstraps,0);
 const standalone=()=>currentAppConnectionReadAuthority({org_id:'o',user_id:owner,access_expires_at:end},
  {installation_id:'i',target_key:'t'},guard,action);
 await assert.rejects(standalone(),{code:'APP_RUNTIME_UNAVAILABLE',status:503});
 ready=true;
 assert.equal((await standalone()).action_consents?.length,1);
 assert.equal(bootstraps,2);
 const allowed=await read();
 assert.equal(allowed.expires_at,started+1000);
 assert.equal(allowed.action_consents?.length,1);
 const {captureUpgradeApprovals}=await import('../src/lib/app-upgrade-trust-continuity.js');
 const upgradeTx={select:()=>({from:()=>({where:()=>({orderBy:()=>({limit:()=>[current.binding]})})})})};
 for(const fault of ['transport','profile','operational']){
  fixture.registry.transportDigest=()=>{if(fault==='operational')throw Error('connection lost');return fault==='transport'?'other':'t';};
  fixture.registry.profile=()=>fault==='profile'?{action_keys:['other']}:profile;
  if(fault!=='operational')await assert.rejects(standalone(),{code:'APP_ACCESS_DENIED',status:403});
  await assert.rejects(captureUpgradeApprovals(upgradeTx as never,'o','i','v',[owner],guard),{status:503,code:'APP_CONNECTION_PROFILE_UNAVAILABLE'},fault);
 }
 fixture.registry.transportDigest=()=>'t';fixture.registry.profile=()=>profile;
 mode='removed';
 await assert.rejects(read(),{code:'APP_ACCESS_DENIED',status:403});
 for(mode of ['stale','operator','duplicate','rotated','late'])await assert.rejects(read(),{code:'APP_STALE',status:409},mode);
 mode='expired';now=started;
 await assert.rejects(read(),{code:'APP_ACCESS_DENIED',status:403});
 mode='failure';
 await assert.rejects(read(),/operational/);
});

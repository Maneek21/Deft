import {randomBytes} from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import type {AppRunTransaction} from '../src/lib/app-run-repository.js';

test('fresh consent retains every prepared scope constraint through the final wait',async t=>{
 const prior={...process.env};
 const key=(current:string)=>({current,keys:{[current]:randomBytes(32).toString('base64')}});
 Object.assign(process.env,{DEFT_APP_RUNS_ENABLED:'true',DEFT_APP_RUN_APP_ORIGIN_ENABLED:'true',DEFT_APP_RESOURCE_SYNC_CHANNEL_ENABLED:'true',
  DEFT_APP_RUN_KEYRINGS:JSON.stringify({schema_version:'deft.app_run_keyring.v1',run_encryption:key('enc-v1'),receipt_signing:key('sig-v1'),fingerprint:key('fp-v1')}),
  DEFT_APPS_ENABLED:'true',DEFT_APP_RUNTIME_CHANNEL_ENABLED:'true',
  DEFT_APP_ATTACHMENT_BROKER_ENABLED:'true',DEFT_APP_V5_RUNTIME_ACTIONS_ENABLED:'true'});
 t.after(()=>{for(const name in process.env)if(!(name in prior))delete process.env[name];Object.assign(process.env,prior);});
 const {PostgresAppRunLiveAuthorization}=await import('../src/lib/app-run-live-authorization.js');
 const auth=new PostgresAppRunLiveAuthorization();
 const tx={execute:async()=>({rows:['owner','operator'].map(id=>({id,kind:'human',is_agent:false}))})} as unknown as AppRunTransaction;
 const input={org_id:'org',user_id:'owner',runtime_binding_id:'binding'};
 let now=Date.now(),captures=0;
 t.mock.method(Date,'now',()=>now);
 for(const fault of ['participant','binding','deadline','cancel','valid']){
  const controller=new AbortController();
  const expires_at=now+1000;
  Object.assign(auth,{captureReviewedRuntimeFreshInTransaction:async()=>{
   captures++;
   if(fault==='deadline')now=expires_at;
   if(fault==='cancel')controller.abort(Error('cancelled'));
   return {operator_user_id:fault==='participant'?'outsider':'operator',registration:{}};
  }});
  await auth.withPreparedResourceBatchCapture(tx,{...input,expires_at},async()=>{
   const run=()=>auth.captureFreshConsentInTransaction(tx,{...input,runtime_binding_id:fault==='binding'?'other':'binding'});
   if(fault==='valid'){
    const before=captures;
    await auth.captureReviewedRuntimeInTransaction(tx,input);
    await run();await run();
    assert.equal(captures,before+3);
   }else await assert.rejects(run(),fault==='cancel'?/cancelled/:/APP_RUN_AUTHORIZATION_STALE/,fault);
  },controller.signal);
 }
});
import {registerHooks} from 'node:module';
import {randomBytes} from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';

test('ready accessor never initializes, awaits or publishes an unverified key inventory',async t=>{
 const prior={...process.env};
 const key=(current:string)=>({current,keys:{[current]:randomBytes(32).toString('base64')}});
 Object.assign(process.env,{DEFT_APP_RUNS_ENABLED:'true',DEFT_APP_RUN_KEYRINGS:JSON.stringify({
  schema_version:'deft.app_run_keyring.v1',run_encryption:key('enc-v1'),receipt_signing:key('sig-v1'),fingerprint:key('fp-v1')})});
 let missing=true,inventories=0,finish!:()=>void;
 const wait=new Promise<void>(resolve=>{finish=resolve;});
 const fixture={async inventory(){inventories++;await wait;},
  references(){return missing?[{purpose:'run_encryption',key_id:'missing-version'}]:[];}};
 Object.assign(globalThis,{readinessFixture:fixture});
 const hook=registerHooks({resolve(name,ctx,next){
  if(!ctx.parentURL?.endsWith('/app-run-runtime.ts'))return next(name,ctx);
  const body=({
   './app-run-service.js':'export class AppRunService {assertReferencedKeysAvailable=f.inventory}',
   './app-resource-sync-key-references.js':'export const listAppResourceSyncKeyReferences=async()=>[];',
   './app-private-state-key-references.js':'export const listAppPrivateStateKeyReferences=async()=>[];',
   './app-resource-private-search-db.js':'export const privateSearchDatabase=()=>({transaction:async()=>f.references()});',
   './app-attachment-runtime.js':'export const shutdownAppAttachmentRuntime=async()=>{};',
   './app-native-execution-db.js':'export const closeNativeExecutionDatabase=async()=>{};',
   './app-resource-sync-claim-db.js':'export const closeResourceSyncClaimDatabase=async()=>{};',
  } as Record<string,string>)[name];
  return body?{shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent('const f=globalThis.readinessFixture;'+body)}:next(name,ctx);
 }});
 t.after(()=>{hook.deregister();Reflect.deleteProperty(globalThis,'readinessFixture');
  for(const name in process.env)if(!(name in prior))delete process.env[name];Object.assign(process.env,prior);});
 const {readyAppRunRuntime,getAppRunRuntime,shutdownAppRunRuntime}=await import('../src/lib/app-run-runtime.js');
 assert.equal(readyAppRunRuntime(),undefined);
 assert.equal(inventories,0);
 const starting=getAppRunRuntime();
 assert.equal(readyAppRunRuntime(),undefined);
 finish();
 await assert.rejects(starting,/referenced App Run key version is unavailable/);
 assert.equal(readyAppRunRuntime(),undefined);
 assert.equal(inventories,1);
 missing=false;
 const verified=await getAppRunRuntime();
 assert.equal(readyAppRunRuntime(),verified);
 assert.equal(await getAppRunRuntime(),verified);
 assert.equal(inventories,2);
 await shutdownAppRunRuntime();
 assert.equal(readyAppRunRuntime(),undefined);
});
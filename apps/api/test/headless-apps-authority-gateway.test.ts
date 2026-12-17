import {registerHooks} from 'node:module';
import {randomUUID} from 'node:crypto';
import {mkdtemp,writeFile,rm,utimes,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import type {AppIntegrationDataGatewayPorts} from '../src/lib/app-integration-data-gateway.js';

test('transport revalidates aliases and deployment after a request memo was primed',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'authority-transport-')),path=join(dir,'deployment.json');
 const previous=process.env.DEFT_APP_CONNECTION_HTTP_CONFIG;
 process.env.DEFT_APP_CONNECTION_HTTP_CONFIG=path;
 const profile={schema_version:'deft.app_connection_profile.v1' as const,key:'mail',provider_id:'mail',operator_user_id:randomUUID(),
   runtime_requirement_key:'mail',resource_key:'messages',action_keys:['send'],authorization_origin:'https://auth.example.test',
   credential_custody:'runtime' as const,executable:false as const};
 const root={org_id:randomUUID(),installation_id:randomUUID(),runtime_registration_id:randomUUID(),runtime_epoch:1,profile,
   endpoint:'https://runtime.example.test/v1/connections',runtime_auth_token:'b'.repeat(43),authority_token_sha256:'sha256:'+'a'.repeat(64)};
 const write=(entries:typeof root[])=>writeFile(path,JSON.stringify({schema_version:'deft.app_connection_http_registrations.v1',entries}),{mode:0o600});
 const successor={...root,runtime_epoch:2,runtime_registration_id:randomUUID()};
 let revoked=false,reads=0,ports:AppIntegrationDataGatewayPorts<unknown>;
 Object.assign(globalThis,{transportFixture:{bind(value:typeof ports){ports=value;return {};},
   proof(entries:typeof root[]){reads++;return revoked||!entries.length?[]:[{...entries[0]!,runtime_epoch:2,runtime_registration_id:successor.runtime_registration_id}];}}});
 const hook=registerHooks({resolve(name,ctx,next){
  const body=ctx.parentURL?.endsWith('/app-integration-data-postgres.ts')&&name==='./db.js'?
    'export const db={transaction:async work=>work({execute:async()=>({rows:[]})})};':
    ctx.parentURL?.endsWith('/app-connection-session-registry.ts')&&name==='./app-upgrade-trust-registry.js'?
    'export const trustedUpgradeRegistryEntries=globalThis.transportFixture.proof;':
    ctx.parentURL?.endsWith('/app-integration-data-postgres.ts')&&name==='./app-integration-data-gateway.js'?
    'export const createAppIntegrationDataGateway=globalThis.transportFixture.bind;':'';
  return body?{shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(body)}:next(name,ctx);
 }});
 t.after(async()=>{hook.deregister();Reflect.deleteProperty(globalThis,'transportFixture');
  if(previous===undefined)delete process.env.DEFT_APP_CONNECTION_HTTP_CONFIG;else process.env.DEFT_APP_CONNECTION_HTTP_CONFIG=previous;
  await rm(dir,{recursive:true,force:true});});
 const {createPostgresAppIntegrationDataGateway}=await import('../src/lib/app-integration-data-postgres.js');
 const {AppConnectionSessionRegistry,connectionTransportEntryDigest,connectionProfileDigest,getAppConnectionSessionRegistry}=await import('../src/lib/app-connection-session-registry.js');
 const {withAuthorityRegistryScope}=await import('../src/lib/app-authority-registry-scope.js');
 createPostgresAppIntegrationDataGateway({policyAuthority:async()=>{throw Error('unexpected policy');}});
 const scope={...successor,operator_user_id:profile.operator_user_id,profile_digest:connectionProfileDigest(profile)};
 const select=AppConnectionSessionRegistry.prototype.dataRuntime;
 const send=t.mock.fn(async()=>({}));
 let now=Date.now(),expireDuringSelection=false;
 t.mock.method(Date,'now',()=>now);
 t.mock.method(AppConnectionSessionRegistry.prototype,'dataRuntime',function(this:InstanceType<typeof AppConnectionSessionRegistry>,...args:Parameters<typeof select>){
  select.apply(this,args);
  if(expireDuringSelection)now+=20000;
  return {request:send} as never;
 });
 const fixed=new Date('2025-01-01T00:00:00Z');
 await write([root]);await utimes(path,fixed,fixed);
 await withAuthorityRegistryScope(async()=>{
  const before=await stat(path),cached=await getAppConnectionSessionRegistry();
  await new Promise(resolve=>setTimeout(resolve,20));
  await write([{...root,runtime_auth_token:'c'.repeat(43)}]);await utimes(path,fixed,fixed);
  const after=await stat(path);
  assert.equal(before.mtimeMs,after.mtimeMs);assert.equal(before.size,after.size);assert.equal(before.ino,after.ino);
  assert.notEqual(before.ctimeMs,after.ctimeMs);
  assert.notEqual((await getAppConnectionSessionRegistry())===cached,true);
 });
 for(const replacement of [{...root,endpoint:'https://different.example.test/v1/connections'},{...root,runtime_auth_token:'d'.repeat(43)}]){
  await write([replacement]);
  const pin=await ports.reviewTransport!({scope,profile,transport_digest:connectionTransportEntryDigest(replacement)} as never);
  const invoke=(entry:typeof root,expires_at=Date.now()+20000)=>ports.transport(async()=>({scope,profile,expires_at,transport_digest:connectionTransportEntryDigest(entry)} as never),
    {expires_at:new Date(Date.now()+20000).toISOString()} as never,new AbortController().signal,{verify:(_,actual)=>assert.equal(actual,pin),check:async()=>{},sending:()=>{}});
  const count=send.mock.callCount();
  await assert.rejects(invoke(root),{status:409,code:'APP_STALE'});
  await assert.rejects(invoke(replacement,Date.now()),{status:409,code:'APP_STALE'});
  expireDuringSelection=true;
  await assert.rejects(invoke(replacement),{status:409,code:'APP_STALE'});
  expireDuringSelection=false;
  assert.equal(send.mock.callCount(),count);
  await invoke(replacement);
  assert.equal(send.mock.callCount(),count+1);
 }
 for(const fault of ['revocation','replacement']){
  await write([root]);revoked=false;
  await withAuthorityRegistryScope(async()=>{
   const cached=await getAppConnectionSessionRegistry();
   cached.dataRuntime(scope as never,profile);
   const before=reads;
   if(fault==='revocation')revoked=true;else await write([]);
   await assert.rejects(ports.transport(async()=>({scope,profile,transport_digest:connectionTransportEntryDigest(root),expires_at:now+10000} as never),
     {expires_at:new Date(now+10000).toISOString()} as never,new AbortController().signal,
     {check:async()=>{},verify:()=>assert.fail('revoked selection'),sending:()=>assert.fail('revoked send')}),
     {code:'APP_CONNECTION_PROFILE_UNAVAILABLE',status:503},fault);
   assert.equal(reads,before+1);
  });
 }
});

test('callback checks deadline and account identity after final authentication',async t=>{
 const kit=await import('@deft/app-kit/core');
 for(const schema of [kit.AppDataRuntimeAuthorityRequestSchema,kit.AppDataRuntimeAuthorityResultSchema]){
  const original=Object.getOwnPropertyDescriptor(schema,'parse');
  Object.defineProperty(schema,'parse',{configurable:true,value:(value:unknown)=>value});
  t.after(()=>{if(original)Object.defineProperty(schema,'parse',original);else Reflect.deleteProperty(schema,'parse');});
 }
 const {createAppIntegrationDataGateway}=await import('../src/lib/app-integration-data-gateway.js');
 const context={request_id:'id',expires_at:new Date(100).toISOString(),scope:{org_id:'o',owner_user_id:'u',installation_id:'i'},
  connection:{account_ref:'a'},authority:{}};
 const row={caller:{org_id:'o',user_id:'u'},target:{installation_id:'i',account_ref:'a'},identity:'initial',context,
  state:'inflight',authority_expires_at:100};
 for(const fault of ['valid','expiry','changed','journal','invalid']){
  let now=1,closed=false;
  const live={...context,identity:'initial',expires_at:100};
  const gateway=createAppIntegrationDataGateway({
   clock:()=>now,preauthenticate:async()=>{},authenticate:async()=>{if(fault==='journal')closed=true;if(fault==='changed')live.identity='changed';if(fault==='expiry')now=100;},
   account:async()=>structuredClone(live),
   journal:{read:async()=>({...structuredClone(row),state:closed?'completed':'inflight',
    authority_expires_at:fault==='invalid'?NaN:100})},
  } as never);
  const result=gateway.callback(context,undefined);
  if(fault==='valid')assert.equal((await result).allowed,true);
  else await assert.rejects(result,/APP_INTEGRATION_DATA_ACCESS_DENIED/,fault);
 }
});

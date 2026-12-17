import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {registerHooks} from 'node:module';
import {PgDialect} from 'drizzle-orm/pg-core';
import {drizzle} from 'drizzle-orm/node-postgres';
import type {PgTransactionConfig} from 'drizzle-orm/pg-core';
import type {SQL} from 'drizzle-orm';
import {AppConnectionSessionRegistry,connectionProfileDigest,connectionTransportEntryDigest} from '../src/lib/app-connection-session-registry.js';
import {createAppIntegrationDataGateway,type AppIntegrationDataGatewayPorts,type AppIntegrationInvocation} from '../src/lib/app-integration-data-gateway.js';
import {AppError} from '../src/lib/app-errors.js';

test('integration data admission through serialized transport and conditional journal completion',async t=>{
 const owner=randomUUID(),token='a'.repeat(43),digest='sha256:'+createHash('sha256').update(token).digest('hex');
 const template={profile:{schema_version:'deft.app_connection_profile.v1' as const,key:'server_account',provider_id:'example_provider',
  runtime_requirement_key:'sync_provider',resource_key:'records',action_keys:['publish_record'],authorization_origin:'https://setup.example.test',
  credential_custody:'runtime' as const,executable:false as const},connection_protocol:'credential_form.v1',
  endpoint:'https://setup.example.test/v1/connections',runtime_auth_token:'b'.repeat(43),authority_token_sha256:digest};
 const profile={...template.profile,operator_user_id:owner};
 const registration={org_id:randomUUID(),installation_id:randomUUID(),runtime_registration_id:randomUUID(),runtime_epoch:1};
 const direct={...template,...registration,profile,connection_protocol:'credential_form.v1' as const};
 const root={...direct,runtime_registration_id:randomUUID()};
 let successor=false,revoked=false,locks=0,lockedAccounts=0,lockedRegistries=0;
 const lockedTransactions=new Set<unknown>();
 const isolation:unknown[]=[];
 let revokedPermission='',registryLoads=0;
 let delayRead:(()=>Promise<void>)|undefined;
 const start=Date.now(),expires=start+60000;
 let now=start;
 t.mock.method(Date,'now',()=>now);
 const scope={...registration,owner_user_id:owner,app_version_id:randomUUID(),grant_snapshot_id:randomUUID(),
  package_digest:digest,grant_snapshot_digest:digest,lifecycle_epoch:1,grant_epoch:1,target_key:'primary',resource_key:'records',resource_binding_id:randomUUID(),
  operator_user_id:owner,profile_digest:connectionProfileDigest(profile),consent_expires_at:new Date(expires).toISOString()};
 const caller={org_id:scope.org_id,user_id:owner,kind:'human' as const,principal_id:owner,access_expires_at:expires};
 const ref={resource_key:'records',record_id:randomUUID(),content_digest:digest};
 const target={installation_id:scope.installation_id,account_ref:'account',store_key:'records',ref,resource_binding_id:scope.resource_binding_id,projection_id:randomUUID()};
 const connection={session_id:randomUUID(),session_revision:1,runtime_session_ref:'runtime',account_ref:'account'};
 const authority={consent_id:null,consent_digest:null,data_policy_digest:digest};
 const replacement={...direct,runtime_auth_token:'c'.repeat(43)};
 let entry:typeof direct|undefined=direct,fault='',identity='principal',reads=0;
 type Row={request_id:string;context:{authority:AppIntegrationInvocation['context']};state:string;revision:number;authority_identity:string;expires_at:Date};
 const rows=new Map<string,Row>(),dialect=new PgDialect(),sends:string[]=[];
 const db={async transaction<T>(work:(tx:unknown)=>Promise<T>,config?:unknown){
  isolation.push(config);
  const tx={execute:async(query:SQL)=>{
   assert.match(dialect.sqlToQuery(query).sql,/FOR SHARE/);
   lockedTransactions.add(tx);
   locks++;
   return db.execute(query);
  }};
  try{return await work(tx);}finally{lockedTransactions.delete(tx);}
 },async execute(query:SQL){
  const {sql,params:p}=dialect.sqlToQuery(query);
  if(sql.startsWith('INSERT')){
   const request_id=String(p[0]);
   rows.set(request_id,{request_id,context:JSON.parse(String(p[11])),state:'inflight',revision:1,authority_identity:String(p[7]),
    ...{purpose:p[6],authority_expires_at:p[8]},expires_at:p[12] as Date});
   return {rows:[{request_id}],rowCount:1};
  }
  const row=rows.get(String(p.find(value=>rows.has(String(value)))))!;
  if(sql.startsWith('SELECT')){
   if(delayRead){const wait=delayRead;delayRead=undefined;const snapshot=structuredClone(row);await wait();return {rows:[snapshot]};}
   if(++reads===2){
    if(fault==='token'||fault==='grant')revokedPermission=fault;
    if(fault==='successor')revoked=true;
    if(fault==='wait')now+=5000;
    if(fault==='closed')row.state='completed';
    if(fault==='swapped')row.authority_identity='other';
    if(fault==='deployment')entry=replacement;
   }
   if(reads===3){
    if(fault==='callback-replace')entry=replacement;
    if(fault==='callback-revoke')revoked=true;
    if(fault==='callback-principal')identity='revoked';
   }
   return {rows:[structuredClone(row)]};
  }
  assert.match(sql,/UPDATE app_integration_data_invocations/);
  assert.match(sql,/WITH locked AS MATERIALIZED[\s\S]*state='inflight' AND revision=1[\s\S]*authority_identity=[\s\S]*context=[\s\S]*FOR UPDATE/);
  assert.match(sql,/RETURNING invocation.request_id/);
  if(p.includes('completed')){
   assert.match(sql,/SELECT request_id,expires_at,authority_expires_at[\s\S]*FOR UPDATE[\s\S]*clock_timestamp\(\)<LEAST\(locked\.expires_at,locked\.authority_expires_at,/);
   assert.ok(p.includes(row.authority_identity));
  }
  if(fault==='zero'||row.state!=='inflight')return {rows:[],rowCount:0};
  if(fault==='ack')throw Error('completion unknown');
  if(fault==='terminal')now+=5000;
  row.state=p.includes('completed')?'completed':'indeterminate';
  row.revision++;
  return {rows:[{request_id:fault==='wrong-id'?randomUUID():row.request_id}],rowCount:fault==='count'?0:1};
 }};
 const fetcher:typeof fetch=async(url,init)=>{
  assert.equal(lockedTransactions.size,0,'no journal lock during provider I/O');
  sends.push(String(url)+' '+new Headers(init?.headers).get('authorization'));
  const request=JSON.parse(String(init?.body)),context=rows.get(request.request_id)!.context.authority;
  assert.deepEqual(request.input,{...ref,store_key:'records'});
  if(fault==='callback')entry=replacement;
  if(fault==='lost')rows.get(request.request_id)!.state='completed';
  if(fault==='network')throw Error('lost response');
  assert.equal((await gateway.callback(context,'Bearer '+token)).allowed,true);
  if(fault==='post-callback')revoked=true;
  if(fault==='owner')identity='other';
  return Response.json({schema_version:'deft.app_data_result.v1',request_id:request.request_id,operation:request.operation,
   input_digest:context.input_digest,outcome:'completed',resource:{record_id:ref.record_id,content_digest:digest,revision:'opaque',label:'Message',
    data:{},tombstone:false,membership_generation:1,checkpoint_generation:1}});
 };
 const registry=async(tx?:unknown)=>{
  registryLoads++;
  if(tx){assert.ok(lockedTransactions.has(tx));lockedRegistries++;}
  if(fault==='outage')throw new AppError('Unavailable','APP_CONNECTION_PROFILE_UNAVAILABLE',503);
  return new AppConnectionSessionRegistry({schema_version:'deft.app_connection_http_registrations.v1',entries:successor?[root]:entry?[entry]:[],hosted_templates:[template]},fetcher,successor&&!revoked?[direct]:[],true);
 };
 const bind=(ports:AppIntegrationDataGatewayPorts<unknown>)=>createAppIntegrationDataGateway({...ports,account:async(_caller,_target,_purpose,tx)=>{
  if(tx){assert.ok(lockedTransactions.has(tx));lockedAccounts++;}
  if(revokedPermission==='token')throw new AppError('Token revoked','APP_ACCESS_DENIED',403);
  if(revokedPermission==='grant')identity='new independent grant revision';
  if(fault==='deny')throw new AppError('Denied','APP_ACCESS_DENIED',403);
  return {scope,profile,connection,authority,identity,expires_at:expires,resource_binding_id:scope.resource_binding_id,resource_key:'records',
   transport_digest:connectionTransportEntryDigest(entry??direct)};
 }});
 const fence=async()=>{if(fault==='deployment'&&entry===replacement)throw new AppError('Changed','APP_STALE',409);};
 Object.assign(globalThis,{dataFixture:{db,registry,bind,fence}});
 const hook=registerHooks({resolve(name,ctx,next){
  if(!ctx.parentURL?.endsWith('/app-integration-data-postgres.ts'))return next(name,ctx);
  const body=name==='./db.js'?'export const db=globalThis.dataFixture.db;':
   name==='./app-integration-data-gateway.js'?'export const createAppIntegrationDataGateway=globalThis.dataFixture.bind;':
   name==='./app-connection-session-registry.js'?`export const getAppConnectionSessionRegistry=globalThis.dataFixture.registry,
    connectionRegistryFence=globalThis.dataFixture.fence,preauthenticateAppConnectionTransport=async(s,a)=>(await getAppConnectionSessionRegistry()).preauthenticateTransport(s,a);`:'';
  return body?{shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(body)}:next(name,ctx);
 }});
 t.after(()=>{hook.deregister();Reflect.deleteProperty(globalThis,'dataFixture');});
 const {createPostgresAppIntegrationDataGateway}=await import('../src/lib/app-integration-data-postgres.js');
 const gateway=createPostgresAppIntegrationDataGateway({policyAuthority:async()=>{throw Error('unexpected policy');}});
 const mint=()=>gateway.mint(caller,target,'read','resource_read_metadata',{...ref,store_key:'records'});
 const reset=()=>{entry=direct;fault=revokedPermission='';identity='principal';now=start;reads=0;sends.length=isolation.length=registryLoads=0;successor=revoked=false;locks=lockedAccounts=lockedRegistries=0;};
 const uncertain={status:503,details:{outcome:'indeterminate',retryable:false}};
 for(const [name,next] of Object.entries({hosted:undefined,endpoint:{...direct,endpoint:'https://other.example.test/v1/connections'},credential:replacement})){
  await t.test(name+' cannot inherit direct admission',async()=>{
   reset();const request=await mint();entry=next;
   await assert.rejects(gateway.dispatch(request),{code:'APP_STALE'});
   assert.equal(sends.length,0);
   const fresh=await mint();
   assert.equal((await gateway.dispatch(fresh)).result?.outcome,'completed');
   assert.equal(rows.get(fresh.request_id)!.state,'completed');
   assert.equal(JSON.stringify(fresh).includes('transport_digest'),false);
   assert.equal(JSON.stringify(rows.get(fresh.request_id)).includes((next??direct).runtime_auth_token),false);
   assert.deepEqual(sends,[new URL('/v1/data',(next??direct).endpoint)+' Bearer '+(next??direct).runtime_auth_token]);
  });
 }
 await t.test('two independent requests serialize, only the still-live one sends',async sub=>{
  reset();const first=await mint(),second=await gateway.mint(caller,target,'read','resource_read_metadata',{...ref,store_key:'records'},10000);
  const stringify=JSON.stringify;
  sub.mock.method(JSON,'stringify',(value:unknown,...args:[])=>{
   const encoded=stringify(value,...args);
   if((value as typeof first)?.schema_version===first.schema_version&&(value as typeof first).request_id===first.request_id)now=start+5000;
   return encoded;
  });
  const results=await Promise.allSettled([gateway.dispatch(first),gateway.dispatch(second)]);
  assert.equal(sends.length,1);
  assert.equal(results[0]!.status,'rejected');assert.equal(results[1]!.status,'fulfilled');
  assert.equal((results[0] as PromiseRejectedResult).reason.code,'APP_STALE');
  assert.equal(rows.get(first.request_id)!.state,'indeterminate');
  assert.equal(rows.get(second.request_id)!.state,'completed');
 });
 await t.test('simultaneous duplicate dispatch retains a single sender and completion owner',async()=>{
  reset();const request=await mint();
  const results=await Promise.allSettled([gateway.dispatch(request),gateway.dispatch(request)]);
  assert.equal(sends.length,1);
  assert.equal(results.filter(result=>result.status==='fulfilled').length,1);
  const loser=results.find(result=>result.status==='rejected') as PromiseRejectedResult;
  assert.equal(loser.reason.details.outcome,'indeterminate');
  assert.equal(loser.reason.details.retryable,false);
  assert.equal(rows.get(request.request_id)!.state,'completed');
 });
 for(const [reason,code] of [['wait','APP_STALE'],['swapped','APP_STALE'],['closed','APP_STALE'],['deployment','APP_STALE'],
  ['outage','APP_CONNECTION_PROFILE_UNAVAILABLE'],['deny','APP_ACCESS_DENIED']] as const){
  await t.test(reason+' before send',async()=>{reset();const request=await mint();fault=reason;
   await assert.rejects(gateway.dispatch(request),{code});assert.equal(sends.length,0);});
 }
 for(const reason of ['zero','count','wrong-id','ack','terminal','network','lost','owner','callback']){
  await t.test(reason+' after send stays indeterminate',async()=>{reset();const request=await mint();fault=reason;
   await assert.rejects(gateway.dispatch(request),uncertain);assert.equal(sends.length,1);});
 }
 await t.test('callback refuses changed transport or journal identity',async()=>{
  reset();const request=await mint(),row=rows.get(request.request_id)!;
  entry=replacement;await assert.rejects(gateway.callback(row.context.authority,'Bearer '+token));
  entry=direct;row.authority_identity='other';await assert.rejects(gateway.callback(row.context.authority,'Bearer '+token));
 });
 await t.test('database successor disappears during send journal read with unchanged deployment',async()=>{
  reset();successor=true;const request=await mint();fault='successor';
  await assert.rejects(gateway.dispatch(request),{code:'APP_CONNECTION_PROFILE_UNAVAILABLE'});
  assert.equal(sends.length,0);assert.equal(rows.get(request.request_id)!.state,'indeterminate');
 });
 for(const reason of ['callback-replace','callback-revoke','callback-principal']){
  await t.test(reason+' during terminal journal read',async()=>{
   reset();successor=reason==='callback-revoke';const request=await mint();fault=reason;
   await assert.rejects(gateway.callback(rows.get(request.request_id)!.context.authority,'Bearer '+token),
    {code:successor?'APP_CONNECTION_PROFILE_UNAVAILABLE':'APP_STALE'});
   assert.equal(reads,3);assert.equal(sends.length,0);
  });
 }
 await t.test('journal stays locked through final live proof on the same transaction',async()=>{
  reset();const request=await mint();
  assert.equal((await gateway.dispatch(request)).result?.outcome,'completed');
  assert.equal(locks,2);assert.equal(lockedAccounts,2);assert.equal(lockedRegistries,2);
 });
 await t.test('send and callback override session defaults inside BEGIN',async()=>{
  reset();await gateway.dispatch(await mint());
  assert.deepEqual(isolation,[{isolationLevel:'read committed'},{isolationLevel:'read committed'}]);
  const commands:string[]=[];
  const recording=drizzle({client:{query:async({text}:{text:string})=>{
   commands.push(text);return {rows:[],rowCount:0};
  }} as never});
  for(const config of isolation)await recording.transaction(async()=>{},config as PgTransactionConfig);
  assert.deepEqual(commands,['begin isolation level read committed','commit','begin isolation level read committed','commit']);
 });
 for(const reason of ['token','grant']){
  await t.test(reason+' change while the unchanged invocation waits prevents fetch',async()=>{
   reset();const request=await mint();fault=reason;
   await assert.rejects(gateway.dispatch(request),{code:reason==='token'?'APP_ACCESS_DENIED':'APP_STALE'});
   assert.equal(sends.length,0);assert.equal(lockedAccounts,1);
   assert.equal(rows.get(request.request_id)!.state,'indeterminate');
  });
 }
 await t.test('the locked send selection also verifies the mint commitment',async()=>{
  reset();const request=await mint();fault='network';registryLoads=0;
  await assert.rejects(gateway.dispatch(request),uncertain);
  assert.equal(sends.length,1);assert.equal(registryLoads,1);assert.equal(lockedRegistries,1);
 });
 await t.test('folding a pre-send snapshot across callback misses unchanged-file successor revocation',async()=>{
  reset();successor=true;
  const admitted=await registry(),request=await mint();fault='post-callback';
  await assert.rejects(gateway.dispatch(request),uncertain);
  assert.equal(revoked,true);assert.equal(sends.length,1);
  assert.equal(admitted.dataTransportIdentity(scope,profile).source,'successor');
  const fresh=await registry();
  assert.throws(()=>fresh.dataTransportIdentity(scope,profile),{code:'APP_CONNECTION_PROFILE_UNAVAILABLE'});
  assert.equal(rows.get(request.request_id)!.state,'indeterminate');
 });
 for(const reason of ['zero','ack']){
  await t.test('stale concurrent reader and later retry cannot resend after '+reason,async()=>{
   reset();const request=await mint();fault=reason;
   let resume!:()=>void;
   delayRead=()=>new Promise<void>(resolve=>{resume=resolve;});
   const stale=gateway.dispatch(request);
   await assert.rejects(gateway.dispatch(request),uncertain);
   assert.equal(rows.get(request.request_id)!.state,'inflight');
   resume();await assert.rejects(stale,uncertain);
   now=start+4999;await assert.rejects(gateway.dispatch(request),uncertain);
   assert.equal(sends.length,1);
  });
 }
 await t.test('capacity refuses without evicting live sends and expires at the original deadline',async()=>{
  reset();const seed=await mint(),stored=rows.get(seed.request_id)!;
  const active=new Map<string,AppIntegrationInvocation>();
  const local=createAppIntegrationDataGateway({
   account:async()=>({scope,profile,connection,authority,identity,expires_at:expires,resource_binding_id:scope.resource_binding_id,resource_key:'records'}),
   journal:{begin:async()=>false,read:async id=>active.get(id)??null,finish:async()=>false},
   authenticate:async()=>{},transport:async()=>{sends.push('sent');throw Error('unknown');}
  });
  function add(){
   const request_id=randomUUID();
   active.set(request_id,{caller,target,purpose:'read',identity,authority_expires_at:expires,state:'inflight',
    context:{...stored.context.authority,request_id}});
   return {...seed,request_id};
  }
  const first=add();
  for(let i=0;i<1024;i++)await assert.rejects(local.dispatch(i?add():first),uncertain);
  await assert.rejects(local.dispatch(add()),{code:'APP_RUNTIME_UNAVAILABLE',status:503,details:{reason:'dispatch_capacity',retryable:true}});
  await assert.rejects(local.dispatch(first),uncertain);
  assert.equal(sends.length,1024);
  now+=5000;
  const next=add();next.expires_at=new Date(now+5000).toISOString();active.get(next.request_id)!.context.expires_at=next.expires_at;
  await assert.rejects(local.dispatch(next),uncertain);assert.equal(sends.length,1025);
 });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {randomUUID} from 'node:crypto';
import {appConnectionSessions,orgMembers,mcpTokens,users} from '@deft/db/schema';
import type {AppIntegrationDataGatewayPorts,AppIntegrationInvocation,AppIntegrationCurrentAccount} from '../src/lib/app-integration-data-gateway.js';
import type {WebAuthorityGuard} from '../src/lib/app-resource-sync-web-authority.js';
import {AppError} from '../src/lib/app-errors.js';

test('journal proof retains member and token share locks while checking mutable human kind after each wait',async t=>{
 const broker=registerHooks({resolve(name,ctx,next){
  if(ctx.parentURL?.endsWith('/app-attachment-authority.ts')&&name==='./env.js')
   return {shortCircuit:true,url:'data:text/javascript,export const isAppAttachmentBrokerEnabled=()=>true,isAppV5RuntimeActionsEnabled=()=>false;'};
  return next(name,ctx);
 }});
 t.after(()=>broker.deregister());
 const trace:string[]=[];
 let fault='',fold=false,fetches=0;
 let denyAt=0,checks=0,revoked=false;
 const digest='sha256:'+'a'.repeat(64);
 const caller={org_id:randomUUID(),user_id:randomUUID(),principal_id:'token',kind:'personal_mcp' as const,authorization_version:1,access_expires_at:Date.now()+60000};
 const target={installation_id:randomUUID(),store_key:'records',account_ref:'account'};
 const scope={org_id:caller.org_id,installation_id:target.installation_id,resource_binding_id:randomUUID(),resource_key:'records',app_version_id:randomUUID(),
  grant_snapshot_id:randomUUID(),lifecycle_epoch:1,grant_epoch:1,owner_user_id:caller.user_id,operator_user_id:randomUUID(),target_key:'primary',
  runtime_registration_id:randomUUID(),runtime_epoch:1,package_digest:digest,grant_snapshot_digest:digest,profile_digest:digest,
  consent_expires_at:new Date(caller.access_expires_at).toISOString()};
 const id=randomUUID();
 const session={session_id:id,record:{session_id:id,revision:1,runtime_session_ref:'runtime',account:{account_ref:'account'},scope}};
 const current={scope,connection:{session_id:id,session_revision:1,runtime_session_ref:'runtime',account_ref:'account'},
  data_policy_digest:digest,expires_at:caller.access_expires_at,action_consents:[]};
 const tx={
  select:(fields?:{is_agent?:unknown})=>({from:(table:unknown)=>({where:()=>{
   if(table===users&&fields?.is_agent){
    trace.push('participants');
    return ['owner','operator'].map(role=>({id:role==='owner'?caller.user_id:scope.operator_user_id,kind:fault===role?'agent':'human',is_agent:fault===role+'-agent'}));
   }
   if(table===users){trace.push('human');return [{kind:++checks===denyAt||checks===2&&fault==='owner'?'agent':'human'}];}
   return {for:(mode:string)=>{
    assert.equal(mode,'share');
    if(table===appConnectionSessions){trace.push('session');return [session];}
    if(table===orgMembers){trace.push('member');return [{is_active:true,role:'member'}];}
    assert.equal(table,mcpTokens);trace.push('token');return revoked?[]:[{id:'token',app_run_authorization_version:1}];
   }};
  }})}),
  execute:async()=>{trace.push('grant');return {rows:[{id:'grant',revision:1,expires_at:new Date(caller.access_expires_at),operations:['read']} ]};}
 };
 let ports!:AppIntegrationDataGatewayPorts<typeof tx>;
 const fixture={
  bind:(p:typeof ports)=>{ports=p;return {};},
  locators:()=>({limit:async()=>[{session}]}),
  current:async(_:unknown,_id:unknown,_store:unknown,guard:(value:typeof tx)=>Promise<void>)=>{
   await guard(tx);
   if(fault==='replace')session.session_id=session.record.session_id=current.connection.session_id=randomUUID();
   if(fault==='revision')current.connection.session_revision=++session.record.revision;
   if(fault==='operator-change')scope.operator_user_id=randomUUID();
   return current;
  },
  authority:async(owner:typeof caller,_target:unknown,guard:WebAuthorityGuard,_action:unknown,connection:unknown,_review:unknown,live:(value:unknown)=>void)=>{
   assert.equal(connection,tx);
   if(fault==='before')t.mock.method(Date,'now',()=>caller.access_expires_at);
   const expires=guard.current_web_session_expires_at;
   assert.equal(expires().getTime(),caller.access_expires_at);
   const clock=()=>new Date(fault==='during'?caller.access_expires_at:Date.now());
   // Counterfactual for the proposed fold. Only omit the retained kind query.
   const deadlineOnly=Object.assign(async()=>{if(!(expires().getTime()>Date.now()))throw new AppIntegrationToolDenied();},
    {current_web_session_expires_at:expires});
   if(!await attachmentFinalAuthorityIsCurrent((fault==='other-tx'?{...tx}:tx) as unknown as Parameters<WebAuthorityGuard>[0],
    [owner.user_id,scope.operator_user_id],{guard:fold?deadlineOnly:guard,clock}))throw new AppError('Account connection access ended','APP_ACCESS_DENIED',403);
   live({binding:{owner_user_id:caller.user_id},version:{id:scope.app_version_id},grant:{id:scope.grant_snapshot_id},installation:scope});
   return current;
  }
 };
 Object.assign(globalThis,{principalFixture:fixture});
 const hook=registerHooks({resolve(name,ctx,next){
  if(!ctx.parentURL?.endsWith('/app-integration-data-postgres.ts'))return next(name,ctx);
  const body=({
   './app-integration-data-gateway.js':'export const createAppIntegrationDataGateway=f.bind;',
   './app-connection-current-locators.js':'export const currentConnectionSessionLocators=f.locators;',
   './app-connection-session-authority.js':'export const currentAppConnectionReadAuthority=f.authority;',
   './app-connection-upgrade-fence.js':'export const appConnectionUpgradeSourceIsAvailable=async()=>true;',
   './app-data-authority.js':'export const currentAppDataAuthority=f.current,currentCatalogStores=()=>{},appDataDigest=()=>"",appDataDenied=()=>Error("denied");',
  } as Record<string,string>)[name];
  return body?{shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent('const f=globalThis.principalFixture;'+body)}:next(name,ctx);
 }});
 t.after(()=>{hook.deregister();Reflect.deleteProperty(globalThis,'principalFixture');});
 const {createPostgresAppIntegrationDataGateway}=await import('../src/lib/app-integration-data-postgres.js');
 const {attachmentFinalAuthorityIsCurrent}=await import('../src/lib/app-attachment-authority.js');
 const {AppIntegrationToolDenied}=await import('../src/lib/app-integration-tool-authority.js');
 createPostgresAppIntegrationDataGateway({policyAuthority:async()=>{throw Error('unexpected');}});
 const review=()=>ports.account(caller,target,'read',tx,'journal');
 const ordinary=await ports.account(caller,target,'read',tx);
 assert.deepEqual(trace,['member','human','token','member','human','token','participants','session','member','human','token','grant']);
 trace.length=checks=0;
 assert.deepEqual(await review(),ordinary);
 const retained=['member','human','token','human','participants','session','human','grant'];
 assert.deepEqual(trace,retained);
 const {createAppIntegrationDataGateway}=await import('../src/lib/app-integration-data-gateway.js');
 let row!:AppIntegrationInvocation;
 const journal={
  begin:async(value:AppIntegrationInvocation)=>{row=value;return true;},read:async()=>row,finish:async()=>true,
  withProof:<T>(_:string,work:(connection:typeof tx,value:AppIntegrationInvocation,review:(a:AppIntegrationCurrentAccount)=>Promise<string>)=>Promise<T>)=>
   work(tx,row,async()=>digest)
 };
 const gateway=createAppIntegrationDataGateway<typeof tx>({
  journal,authenticate:async()=>{},reviewTransport:async()=>digest,
  account:async(actor,account,purpose,connection,phase)=>connection?ports.account(actor,account,purpose,connection,phase):ordinary,
  transport:async(resolve,request,_signal,boundary)=>{
   if(typeof resolve!=='function'||!boundary)throw Error('missing journal proof');
   const account=await resolve(tx);
   boundary.verify(account,digest);await boundary.check(row);boundary.sending();fetches++;
   return {result:{request_id:request.request_id,operation:request.operation,input_digest:row.context.input_digest,outcome:'completed'}};
  }
 });
 const ref={resource_key:'records',record_id:randomUUID(),content_digest:digest};
 for(const proof of ['send','callback']){
  await t.test(proof+' participant comparison',async()=>{
   async function invoke(){
    const request=await gateway.mint(caller,{...target,resource_binding_id:scope.resource_binding_id,projection_id:randomUUID(),ref},'read','resource_read_metadata',{...ref,store_key:'records'});
    if(proof==='send')return (await gateway.dispatch(request)).result?.outcome;
    return (await gateway.callback(row.context,'fixture')).allowed;
   }
   for(fold of [false,true]){
    trace.length=checks=denyAt=0;fault='';
    assert.equal(await invoke(),proof==='send'?'completed':true);
    assert.equal(fetches,proof==='send'?1:0);fetches=0;
    assert.deepEqual(trace,fold?retained.filter((_,i)=>i!==3):retained);
    for(fault of ['owner','operator','owner-agent','operator-agent','during','before','custody']){
     trace.length=checks=0;
     denyAt=fault==='custody'?(fold?2:3):0;
     try{
      const principal=fault==='before'||fault==='custody'||fault==='owner'&&!fold;
      await assert.rejects(invoke(),{code:'APP_ACCESS_DENIED',status:403,
       message:principal?'APP_INTEGRATION_TOOL_ACCESS_DENIED':'Account connection access ended'});
      assert.equal(trace.includes('grant'),false);assert.equal(fetches,0);
     }finally{t.mock.restoreAll();}
    }
   }
   fault='';fold=false;denyAt=0;
  });
 }
 for(fault of ['other-tx','replace','revision','operator-change']){
  trace.length=checks=0;
  await review();
  assert.deepEqual(trace,['member','human','token','member','human','token','participants','session','member','human','token','grant'],fault);
 }
 fault='';
 for(denyAt of [2,3]){
  trace.length=checks=0;
  await assert.rejects(review(),{code:'APP_ACCESS_DENIED'});
  assert.equal(trace.includes('grant'),false);
 }
 denyAt=0;revoked=true;trace.length=checks=0;
 await assert.rejects(review(),{code:'APP_ACCESS_DENIED'});
 assert.deepEqual(trace,['member','human','token']);
});

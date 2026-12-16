import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {appConnectionSessions,orgMembers,mcpTokens,users} from '@deft/db/schema';
import type {AppIntegrationDataGatewayPorts} from '../src/lib/app-integration-data-gateway.js';

test('journal proof retains member and token share locks while checking mutable human kind after each wait',async t=>{
 const trace:string[]=[];
 let denyAt=0,checks=0,revoked=false;
 const caller={org_id:'org',user_id:'owner',principal_id:'token',kind:'personal_mcp' as const,authorization_version:1,access_expires_at:Date.now()+60000};
 const target={installation_id:'app',store_key:'records',account_ref:'account'};
 const scope={org_id:'org',installation_id:'app',resource_binding_id:'binding',resource_key:'records',app_version_id:'version',
  grant_snapshot_id:'grant',lifecycle_epoch:1,grant_epoch:1};
 const session={session_id:'session',record:{account:{account_ref:'account'},scope}};
 const current={scope,connection:{session_id:'session',account_ref:'account'},expires_at:caller.access_expires_at,action_consents:[]};
 const tx={
  select:()=>({from:(table:unknown)=>({where:()=>{
   if(table===users){trace.push('human');return [{kind:++checks===denyAt?'agent':'human'}];}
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
  current:async(_:unknown,_id:unknown,_store:unknown,guard:(value:typeof tx)=>Promise<void>)=>{await guard(tx);return current;},
  authority:async(_:unknown,_target:unknown,guard:(value:typeof tx)=>Promise<void>,_action:unknown,connection:unknown,_review:unknown,live:(value:unknown)=>void)=>{
   assert.equal(connection,tx);await guard(tx);
   live({binding:{owner_user_id:'owner'},version:{id:'version'},grant:{id:'grant'},installation:scope});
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
 createPostgresAppIntegrationDataGateway({policyAuthority:async()=>{throw Error('unexpected');}});
 const review=()=>ports.account(caller,target,'read',tx,'journal');
 const ordinary=await ports.account(caller,target,'read',tx);
 assert.deepEqual(trace,['member','human','token','member','human','token','session','member','human','token','grant']);
 trace.length=checks=0;
 assert.deepEqual(await review(),ordinary);
 assert.deepEqual(trace,['member','human','token','human','session','human','grant']);
 for(denyAt of [2,3]){
  trace.length=checks=0;
  await assert.rejects(review(),{code:'APP_ACCESS_DENIED'});
  assert.equal(trace.includes('grant'),false);
 }
 denyAt=0;revoked=true;trace.length=checks=0;
 await assert.rejects(review(),{code:'APP_ACCESS_DENIED'});
 assert.deepEqual(trace,['member','human','token']);
});

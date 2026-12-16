import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';

test('catalog and single account decisions and identities agree for the same live fixtures',async t=>{
  const actor={kind:'personal_mcp' as const,org_id:'org',user_id:'owner',principal_id:'p',authorization_version:1,access_expires_at:Date.now()+90000};
  const expiry=new Date(actor.access_expires_at);
  let state='installed',reads=0;
  const rows=Array.from({length:10},(_,i)=>({store_key:'store_'+i,id:'g'+i,revision:1,
    operations:['read'],resource_binding_id:'binding',expires_at:expiry}));
  const profile={key:'provider',runtime_requirement_key:'runtime'};
  const scope=(id:string)=>({org_id:'org',installation_id:id,resource_binding_id:'binding',resource_key:'resource',
    consent_expires_at:expiry,target_key:'key'});
  const seen=new Map<string,number>();
  const installations=new Map<string,string>();
  const tx={select:(fields?:unknown)=>({from:()=>({where:()=>fields?[{kind:'human'}]:{for:async()=>[{
    is_active:state!=='role change',role:state==='guest'?'guest':'member',id:'p',app_run_authorization_version:1,
  }]}})})};
  const fixture={
    db:{transaction:async(fn:Function)=>fn(tx),execute:async(query:any)=>{
      const scalar=query.queryChunks.find((value:any)=>typeof value==='string' && value.startsWith('store_'));
      return {rows:rows.filter(row=>(!scalar||row.store_key===scalar)&&state!=='revoked grant')
        .map(row=>({...row,operations:state==='disabled tool'||row.store_key==='store_7'?[]:row.operations}))};
    }},
    locators:(_:unknown,owner:typeof actor,id:string)=>({limit:async()=>owner.org_id!=='org'||state==='uninstalled'?[]:
      Array.from({length:state==='ambiguous'?2:1},(_,n)=>{
        const session_id='00000000-0000-4000-8000-0000000000'+id.slice(-1)+n;
        installations.set(session_id,id);
        return {session:{session_id,record:{account:{account_ref:'a'},scope:{resource_binding_id:'binding'}}}};
      })}),
    session:async({session_id}:{session_id:string})=>{
      const count=(seen.get(session_id)??0)+1;
      seen.set(session_id,count);
      return {
      state:state==='revoked connection'?'revoked':'connected',revision:state==='changed during read'?count:1,session_id,profile,
      runtime_session_ref:'runtime',account:{account_ref:'a'},scope:scope(installations.get(session_id)!),
    };},
    async authority(_:unknown,{installation_id}:{installation_id:string},guard:Function,_action:unknown,_tx:unknown,review:Function){
      reads++;
      await guard(tx);
      if(state==='private'||(state==='mixed'&&installation_id==='app0'))throw Error('denied');
      const current=scope(installation_id);
      const stores=rows.filter(r=>r.store_key!=='store_8').map(r=>({key:r.store_key,resource_key:'resource',runtime_requirement_key:'runtime'}));
      review({scope:current,grant_record_stores:stores,manifest:{record_stores:stores,
        owner_connections:[{resource_key:'resource',provider_profile_key:'provider',runtime_requirement_key:'runtime'}]}});
      return {scope:current,profile,connection_protocol:'v2',expires_at:state==='expired session'?0:actor.access_expires_at};
    },
  };
  const old=process.env.DEFT_APPS_ENABLED;
  process.env.DEFT_APPS_ENABLED='true';
  t.after(()=>{if(old===undefined)delete process.env.DEFT_APPS_ENABLED;else process.env.DEFT_APPS_ENABLED=old;});
  Object.assign(globalThis,{accountFixture:fixture});
  const hook=registerHooks({resolve(specifier,ctx,next){
    if(!ctx.parentURL?.endsWith('/app-integration-data-postgres.ts')&&!ctx.parentURL?.endsWith('/app-data-authority.ts'))return next(specifier,ctx);
    const body=({
      './db.js':'export const db=f.db;',
      './app-connection-current-locators.js':'export const currentConnectionSessionLocators=f.locators;',
      './env.js':'export const isAppOwnerConnectionsEnabled=()=>true;',
      './app-data-connection-read.js':'export const readSavedAppDataConnection=f.session;',
      './app-connection-upgrade-fence.js':'export const appConnectionUpgradeSourceIsAvailable=async()=>true;',
      './app-connection-session-authority.js':'export const currentAppConnectionReadAuthority=f.authority;',
      './app-data-consent-repair.js':'export const appDataConsentConnections=async session=>[session];',
    } as Record<string,string>)[specifier];
    return body?{shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent('const f=globalThis.accountFixture;'+body)}:next(specifier,ctx);
  }});
  t.after(()=>{hook.deregister();Reflect.deleteProperty(globalThis,'accountFixture');});
  const {createPostgresAppIntegrationDataGateway}=await import('../src/lib/app-integration-data-postgres.js');
  const gateway=createPostgresAppIntegrationDataGateway({policyAuthority:async()=>{throw Error('unexpected policy');}});
  for(state of ['installed','uninstalled','revoked connection','revoked grant','expired session','role change','guest','private','disabled tool','ambiguous','other org','changed during read','mixed']){
    const caller=state==='other org'?{...actor,org_id:'other'}:actor;
    for(const size of [0,10,50]){
      const targets=Array.from({length:size},(_,i)=>({installation_id:'app'+Math.floor(i/10),account_ref:'a',store_key:'store_'+(i%10),operation:'read' as const}));
      seen.clear();
      const single=await Promise.all(targets.map(({operation,...target})=>gateway.toolAccount(caller,target,operation).catch(()=>undefined)));
      assert.equal(single.filter(Boolean).length,state==='installed'?size*0.8:state==='mixed'?Math.max(0,size-10)*0.8:0,state);
      reads=0;
      seen.clear();
      const batch=await gateway.toolAccounts(caller,targets);
      assert.deepEqual(batch,single,state);
      if(state==='installed')assert.equal(reads,size/10);
    }
  }
});

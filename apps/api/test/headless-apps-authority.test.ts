import {AppError} from '../src/lib/app-errors.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {PgDialect} from 'drizzle-orm/pg-core';
import {registerHooks} from 'node:module';

test('cross-installation catalog preserves scalar identities, scope and sorted admission',async t=>{
  const actor={kind:'personal_mcp' as const,org_id:'org',user_id:'owner',principal_id:'p',authorization_version:1,access_expires_at:Date.now()+90000};
  const expiry=new Date(actor.access_expires_at);
  let state='installed',reads=0,locatorReads=0,grantReads=0,fences=0;
  let setup=0;
  const order:string[]=[];
  const sessionsRead:string[]=[];
  const started=Date.now();
  const realNow=Date.now;
  let clock=started;
  t.after(()=>{Date.now=realNow;});
  const rows=Array.from({length:10},(_,i)=>({store_key:'store_'+i,id:'g'+i,revision:1,
    operations:['read'],resource_binding_id:'binding',expires_at:expiry}));
  const profile={key:'provider',runtime_requirement_key:'runtime'};
  const scope=(id:string)=>({org_id:'org',installation_id:id,app_version_id:'v',grant_snapshot_id:'s',resource_binding_id:'binding',resource_key:'resource',
    consent_expires_at:expiry,target_key:'key'});
  const seen=new Map<string,number>();
  const installations=new Map<string,string>();
  const failure=Object.assign(Error('timeout'),{code:'55P03'});
  const tx={select:(fields?:unknown)=>({from:()=>({where:()=>state.startsWith('repair')&&!!fields&&'repairRecord' in (fields as object)?{for:async()=>{
    if(state==='repair timeout')throw failure;
    return state==='repair missing'?[]:[{repairRecord:{}}];
  }}:fields?[{kind:'human'}]:{for:async()=>[{
    is_active:state!=='role change',role:state==='guest'?'guest':'member',id:state==='retained'&&sessionsRead.at(-1)?.endsWith('01')?'retained':'p',app_run_authorization_version:state==='rotated'?2:1,
  }]}})})};
  const fixture={
    db:{transaction:async(fn:Function):Promise<unknown>=>fn({...tx,execute:fixture.db.execute}),execute:async(query:any)=>{
      if(query.queryChunks.some((c:any)=>c.value?.[0]?.includes('WITH catalog_bindings'))){
        if(!fences){
          const rendered=new PgDialect().sqlToQuery(query);
          assert.match(rendered.sql,/entity_id IN \(SELECT runtime_registration_id FROM catalog_bindings\)/);
          assert.match(rendered.sql,/source_session_id IN \(SELECT session_id FROM sources\)/);
          assert.match(rendered.sql,/record->'restore'->'source'->>'session_id'/);
          assert.match(rendered.sql,/jsonb_to_recordset/);
          assert.ok(!rendered.sql.includes('app0'));
          console.log({fenceBytes:rendered.sql.length,parameters:rendered.params.length});
        }
        fences++;
        const sessions=Array.from({length:5},(_,i)=>[0,1].map(n=>({
          kind:'connected',id:'00000000-0000-4000-8000-000000000'+i+'0'+n,version:1,
        }))).flat();
        return {rows:[{kind:'active_binding',id:'binding',version:state==='revocation'&&order.includes('app1')?2:1},
          ...(state==='absent'?[]:sessions)]};
      }
      if(query.queryChunks.some((c:any)=>c.value?.[0]?.includes("set_config('lock_timeout'"))){setup++;return {rows:[]};}
      if(state==='late grant')clock=started+5000;
      grantReads++;
      const requested=query.queryChunks.find((value:any)=>typeof value==='string'&&value.startsWith('[{'));
      if(requested){
        const keys=JSON.parse(requested);
        assert.equal(new Set(keys.map((k:any)=>JSON.stringify([k.installation_id,k.account_ref,k.store_key]))).size,keys.length);
      }
      const scalar=query.queryChunks.find((value:any)=>typeof value==='string' && value.startsWith('store_'));
      const installation=query.queryChunks.find((value:any)=>typeof value==='string' && value.startsWith('app'));
      const account=query.queryChunks.find((value:any)=>value==='a'||value==='b');
      const accounts=state==='accounts'?['a','b']:['a'];
      const ids=installation?[installation]:['app0','app1','app2','app3','app4'];
      if(state==='timeout')throw Object.assign(Error('lock timeout'),{code:'55P03'});
      if(state==='duplicate'&&(!installation||installation==='app1'))ids.push('app1');
      return {rows:accounts.filter(a=>!account||account===a).flatMap(account_ref=>ids.flatMap(installation_id=>rows.filter(row=>(!scalar||row.store_key===scalar)&&state!=='revoked grant')
        .map(row=>({...row,expires_at:state==='invalid deadline'&&installation_id==='app1'?new Date(NaN):state==='expired grant'?new Date(0):state==='late grant'&&installation_id==='app1'?new Date(started+1000):expiry,id:installation_id+account_ref+row.id,installation_id,account_ref,operations:state==='disabled tool'||(state!=='capacity'&&row.store_key==='store_7')?[]:row.operations}))))};
    }},
    locators:(_:unknown,owner:typeof actor,id:string)=>({limit:(n:number)=>{
      assert.equal(n,17);
      const ids=[id];
      return {
        ids,
        unionAll(other:{ids:string[]}){ids.push(...other.ids);return this;},
        then(resolve:Function){
          locatorReads++;
          if(state==='expiry during locator')clock=started+5000;
          resolve(owner.org_id!=='org'||state==='uninstalled'?[]:ids.flatMap(installation_id=>
            Array.from({length:state==='overflow'&&installation_id==='app0'?17:state==='ambiguous'||state==='accounts'||state==='retained'?2:1},(_,i)=>{
              const session_id='00000000-0000-4000-8000-000000000'+installation_id.slice(-1)+String(i).padStart(2,'0');
              installations.set(session_id,installation_id);
              return {session:{session_id,record:{account:{account_ref:state==='accounts'&&i===1?'b':'a'},scope:{installation_id,resource_binding_id:'binding'}}}};
            })));
        },
      };
    }}),
    session:async({session_id}:{session_id:string})=>{
      sessionsRead.push(session_id);
      const count=(seen.get(session_id)??0)+1;
      seen.set(session_id,count);
      if(state==='late session'&&count===2&&installations.get(session_id)==='app1')clock=started+5000;
      return {
      ...(state.startsWith('repair')&&installations.get(session_id)==='app1'?{credential_repair:{source:{session_id:state==='repair cycle'?session_id:actor.user_id}}}:{}),
      state:state==='revoked connection'?'revoked':'connected',revision:state==='changed during read'?count:1,session_id,profile,
      runtime_session_ref:'runtime',account:{account_ref:state==='accounts'&&session_id.endsWith('01')?'b':'a'},scope:scope(installations.get(session_id)!),
    };},
    async authority(_:unknown,{installation_id}:{installation_id:string},guard:Function,_action:unknown,_tx:unknown,review:Function){
      reads++;order.push(installation_id);
      await guard(tx);
      if(state==='retained'&&sessionsRead.at(-1)?.endsWith('01'))throw new AppError('obsolete','APP_ACCESS_DENIED',403);
      if(state==='private'||(state==='mixed'&&installation_id==='app0'))throw new AppError('denied','APP_ACCESS_DENIED',403);
      if(state==='fault'&&installation_id==='app1')throw Error('unavailable');
      const current=scope(installation_id);
      const stores=rows.filter(r=>state==='capacity'||r.store_key!=='store_8').map(r=>({key:r.store_key,resource_key:'resource',runtime_requirement_key:'runtime'}));
      if(state==='store failure'&&installation_id==='app1'){
        Object.defineProperty(stores[1]!,'key',{get(){throw new AppError('unavailable','APP_RUNTIME_UNAVAILABLE',503);}});
      }
      review({scope:current,grant_record_stores:stores,manifest:{record_stores:stores,
        owner_connections:[{resource_key:'resource',provider_profile_key:'provider',runtime_requirement_key:'runtime'}]}});
      return {scope:current,profile,connection_protocol:state.startsWith('form')&&installation_id==='app1'?'credential_form.v1':'v2',
        expires_at:(state==='late session'||state==='expiry during locator')&&installation_id==='app1'?started+1000:state==='expired session'?0:actor.access_expires_at};
    },
  };
  Object.assign(fixture,{
    available:async(_:unknown,q:{session_id:string})=>!(state==='pending'&&installations.get(q.session_id)==='app1'),
    form:async()=>{if(state==='form timeout')throw failure;if(state==='form split')throw Error('APP_CONNECTION_FORM_SPLIT_STATE');return null;},
    continuation:async()=>{throw new AppError('missing continuation','APP_ACCESS_DENIED',403);},
  });
  const old=process.env.DEFT_APPS_ENABLED;
  process.env.DEFT_APPS_ENABLED='true';
  t.after(()=>{if(old===undefined)delete process.env.DEFT_APPS_ENABLED;else process.env.DEFT_APPS_ENABLED=old;});
  Object.assign(globalThis,{accountFixture:fixture});
  const hook=registerHooks({resolve(specifier,ctx,next){
    if(ctx.parentURL?.endsWith('/app-data-consent-repair.ts')&&specifier==='./db.js'){
      return {shortCircuit:true,url:'data:text/javascript,export const db=globalThis.accountFixture.db;'};
    }
    if(ctx.parentURL?.endsWith('/app-installed-tool-discovery.ts')){
      const body=specifier==='./db.js'?'export const db=globalThis.accountFixture.discovery;':
        specifier==='./app-integration-runtime-gateway.js'?'export const getAppIntegrationDataGateway=()=>globalThis.accountFixture.gateway;':'';
      if(body)return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(body)};
    }
    if(!ctx.parentURL?.endsWith('/app-integration-data-postgres.ts')&&!ctx.parentURL?.endsWith('/app-data-authority.ts'))return next(specifier,ctx);
    const body=({
      './db.js':'export const db=f.db;',
      './app-connection-current-locators.js':'export const currentConnectionSessionLocators=f.locators;',
      './env.js':'export const isAppOwnerConnectionsEnabled=()=>true;',
      './app-data-connection-read.js':'export const readSavedAppDataConnection=f.session;',
      './app-connection-upgrade-fence.js':'export const appConnectionUpgradeSourceIsAvailable=f.available;',
      './app-connection-form-fence.js':'export const validateStoredFormConnection=f.form;',
      './app-connection-consent-continuation-fence.js':'export const validateContinuationCarrier=f.continuation;',
      './app-connection-session-authority.js':'export const currentAppConnectionReadAuthority=f.authority;',
    } as Record<string,string>)[specifier];
    return body?{shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent('const f=globalThis.accountFixture;'+body)}:next(specifier,ctx);
  }});
  t.after(()=>{hook.deregister();Reflect.deleteProperty(globalThis,'accountFixture');});
  const {createPostgresAppIntegrationDataGateway,isAppIntegrationAccountDenied}=await import('../src/lib/app-integration-data-postgres.js');
  const gateway=createPostgresAppIntegrationDataGateway({policyAuthority:async()=>{throw Error('unexpected policy');}});
  function decision(error:unknown){
    if(!isAppIntegrationAccountDenied(error))throw error;
    assert.ok(error instanceof AppError&&error.status===403&&error.code==='APP_ACCESS_DENIED');
    return undefined;
  }
  function entry(row:Awaited<ReturnType<typeof gateway.toolAccount>>|undefined){
    if(!row)return undefined;
    const {identity,scope,delegated_grant,expires_at}=row;
    const {session_id,session_revision}=row.connection;
    return {identity,scope,delegated_grant,expires_at,connection:{session_id,session_revision}};
  }
  for(state of ['installed','uninstalled','revoked connection','revoked grant','expired grant','rotated','expired session','role change','guest','private','disabled tool','other org','mixed']){
    const caller=state==='other org'?{...actor,org_id:'other'}:actor;
    for(const size of [0,10,50]){
      const targets=Array.from({length:size},(_,i)=>({installation_id:'app'+Math.floor(i/10),account_ref:'a',store_key:'store_'+(i%10),operation:'read' as const})).reverse();
      seen.clear();
      const single=await Promise.all(targets.map(({operation,...target})=>gateway.toolAccount(caller,target,operation).catch(decision)));
      assert.equal(single.filter(Boolean).length,state==='installed'?size*0.8:state==='mixed'?Math.max(0,size-10)*0.8:0,state);
      reads=locatorReads=grantReads=order.length=setup=0;
      seen.clear();
      const batch=await gateway.toolAccounts(caller,targets);
      assert.deepEqual(batch,single.map(entry),state);
      if(state==='uninstalled')assert.equal(setup,size?1:0,'closing transaction bounded even without grants');
      if(state==='installed'){
        assert.equal(reads,size/10);
        assert.deepEqual(order,[...order].sort());
        assert.equal(locatorReads,size?1:0);
        assert.equal(grantReads,size?1:0);
      }
    }
  }
  state='installed';
  const target={installation_id:'app1',account_ref:'a',store_key:'store_1'};
  const operations=[{...target,operation:'read' as const},{...target,operation:'send' as const}];
  const decisions=await gateway.toolAccounts(actor,operations);
  assert.deepEqual(decisions,[entry(await gateway.toolAccount(actor,target,'read')),undefined]);
  await assert.rejects(gateway.toolAccounts({...actor,kind:'human'},operations),isAppIntegrationAccountDenied);
  const collisions=['app1','app0'].map(installation_id=>({installation_id,account_ref:'a',store_key:'store_1',operation:'read' as const}));
  const before=entry(await gateway.toolAccount(actor,target,'read'));
  state='retained';
  assert.deepEqual(entry(await gateway.toolAccount(actor,target,'read')),before);
  assert.deepEqual(await gateway.toolAccounts(actor,[operations[0]!]),[before]);
  state='accounts';
  const accounts=collisions.flatMap(target=>['b','a','missing'].map(account_ref=>({...target,account_ref})));
  const scalar=await Promise.all(accounts.map(({operation,...target})=>gateway.toolAccount(actor,target,operation).catch(decision)));
  assert.equal(scalar.filter(Boolean).length,4);
  assert.deepEqual(await gateway.toolAccounts(actor,accounts),scalar.map(entry));
  assert.notEqual(scalar[0]?.identity,scalar[1]?.identity);
  const tools=[{key:'parcel_lookup',description:'Read a granted record',operation:'read',mode:'data',
    store_key:'store_1',resource_key:'resource',runtime_requirement_key:'runtime',
    input_schema:{type:'object',additionalProperties:false,properties:{account:{type:'string'}}},
    account_input_key:'account',data_operations:['record_read'],input_pins:[],visibility:'delegated_tools'}];
  Object.assign(fixture,{gateway,discovery:{
    select:()=>({from:()=>({where:async()=>[{id:'p',org_id:'org',user_id:'owner',app_run_authorization_version:1}]})}),
    execute:async()=>({rows:collisions.map(target=>({...target,operations:['read'],tools,approved:tools,revision:1,
      id:target.installation_id+'ag1',resource_binding_id:'binding',active_version_id:'v',active_grant_snapshot_id:'s'}))}),
  }});
  const {installedToolSchemas}=await import('../src/lib/app-installed-tool-discovery.js');
  const discover=()=>installedToolSchemas({kind:'personal_mcp',org_id:'org',user_id:'owner',token_id:'p'});
  state='installed';
  assert.deepEqual(await discover(),[]);
  state='mixed';
  assert.deepEqual((await discover()).map(t=>t.name),['parcel_lookup']);
  Date.now=()=>clock;
  for(state of ['form timeout','repair timeout']){
    const {operation,...candidate}=collisions[0]!;
    await assert.rejects(gateway.toolAccount(actor,candidate,operation),error=>error===failure);
    await assert.rejects(gateway.toolAccounts(actor,collisions),error=>error instanceof Error&&error.cause instanceof Error&&error.cause.message==='lock_timeout');
  }
  for(state of ['repair missing','repair cycle','repair invalid','form missing','form split','pending','invalid deadline','expiry during locator','late session','late grant']){
    clock=started;
    seen.clear();
    const {operation,...target}=collisions[0]!;
    await assert.rejects(gateway.toolAccount(actor,target,operation),{code:'APP_STALE',status:409},state);
    clock=started;
    seen.clear();
    await assert.rejects(discover(),/APP_INTEGRATION_CATALOG_UNAVAILABLE/,state);
  }
  Date.now=realNow;
  state='installed';
  await assert.rejects(gateway.toolAccounts(actor,[{...collisions[0]!,unexpected:true} as typeof collisions[number]]),/APP_INTEGRATION_CATALOG_UNAVAILABLE/);
  await assert.rejects(gateway.toolAccount(actor,{...target,extra:'no'} as typeof target,'read'),{code:'APP_STALE',status:409});
  const locatorsBefore=locatorReads;
  await assert.rejects(gateway.toolAccounts(actor,Array.from({length:257},(_,i)=>({...collisions[0]!,installation_id:String(i)}))),/APP_INTEGRATION_CATALOG_UNAVAILABLE/);
  assert.equal(locatorReads,locatorsBefore);
  state='accounts';
  sessionsRead.length=0;
  await gateway.toolAccounts(actor,accounts);
  assert.deepEqual(sessionsRead,[...sessionsRead].sort());
  for(state of ['duplicate','timeout','fault','revocation','absent','store failure','ambiguous','overflow','changed during read']){
    order.length=0;
    await assert.rejects(gateway.toolAccounts(actor,collisions),/APP_INTEGRATION_CATALOG_UNAVAILABLE/,state);
    order.length=0;
    await assert.rejects(discover(),/APP_INTEGRATION_CATALOG_UNAVAILABLE/,state);
    if(state==='duplicate'||state==='ambiguous'||state==='overflow'){
      const {operation,...candidate}=collisions[state==='overflow'?1:0]!;
      await assert.rejects(gateway.toolAccount(actor,candidate,operation),{code:'APP_STALE',status:409});
    }
    if(state==='fault'||state==='store failure'){
      const {operation,...target}=collisions[0]!;
      await assert.rejects(gateway.toolAccount(actor,target,operation),/unavailable/);
    }
  }
  state='capacity';
  for(const size of [0,10,50])for(const concurrency of [1,4]){
    const targets=Array.from({length:size},(_,i)=>({...collisions[0]!,installation_id:'app'+Math.floor(i/10),store_key:'store_'+(i%10)}));
    reads=grantReads=locatorReads=fences=setup=0;
    const results=await Promise.all(Array.from({length:concurrency},()=>gateway.toolAccounts(actor,targets)));
    for(const result of results)assert.equal(result.filter(Boolean).length,size);
    assert.equal(reads,concurrency*size/10);
    assert.equal(grantReads,size?concurrency:0);
    assert.equal(locatorReads,size?concurrency:0);
    assert.equal(fences,size?2*concurrency:0);
    assert.equal(setup,size?concurrency*(1+size/10):0);
    console.log({size,concurrency,reads,grantReads,locatorReads,fences,setup});
  }
});

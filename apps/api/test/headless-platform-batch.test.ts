import {AppError} from '../src/lib/app-errors.js';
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
  const scope=(id:string)=>({runtime_registration_id:'reg-'+id,runtime_epoch:1,profile_digest:'profile-'+id,operator_user_id:'operator',
    org_id:'org',installation_id:id,app_version_id:'v',grant_snapshot_id:'s',resource_binding_id:'binding',resource_key:'resource',
    consent_expires_at:expiry,target_key:'key'});
  const seen=new Map<string,number>();
  const installations=new Map<string,string>();
  const tx={select:(fields?:unknown)=>({from:()=>({where:()=>fields?[{kind:'human'}]:{for:async()=>[{
    is_active:state!=='role change',role:state==='guest'?'guest':'member',id:'p',app_run_authorization_version:1,
  }]}})})};
  const fixture={
    db:{transaction:async(fn:Function):Promise<unknown>=>fn({...tx,execute:fixture.db.execute}),execute:async(query:any)=>{
      if(query.queryChunks.some((c:any)=>c.value?.[0]?.includes('WITH catalog_bindings'))){
        const sessions=Array.from({length:5},(_,i)=>[0,1].map(n=>({
          kind:'connected',id:'00000000-0000-4000-8000-000000000'+i+'0'+n,version:1,
        }))).flat();
        const grants=Array.from({length:5},(_,i)=>['a','b'].flatMap(a=>rows.map(row=>({
          kind:'grant',id:'app'+i+a+row.id,version:'1',
        })))).flat();
        return {rows:[...grants,{kind:'active_binding',id:'binding',version:1},
          ...(state==='absent'?[]:sessions)]};
      }

      if(query.queryChunks.some((c:any)=>c.value?.[0]?.includes("set_config('lock_timeout'")))return {rows:[{isolation:'read committed'}]};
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
      return {rows:accounts.filter(a=>!account||account===a).flatMap(account_ref=>ids.flatMap(installation_id=>rows.filter(row=>(!scalar||row.store_key===scalar)&&state!=='revoked grant')
        .map(row=>({...row,version:'1',expires_at:state==='expired grant'?new Date(0):expiry,id:installation_id+account_ref+row.id,installation_id,account_ref,operations:state==='disabled tool'||(state!=='capacity'&&row.store_key==='store_7')?[]:row.operations}))))};
    }},
    locators:(_:unknown,owner:typeof actor,id:string)=>({limit:(n:number)=>{
      assert.equal(n,17);
      const ids=[id];
      return {
        ids,
        unionAll(other:{ids:string[]}){ids.push(...other.ids);return this;},
        then(resolve:Function){
          resolve(owner.org_id!=='org'||state==='uninstalled'?[]:ids.flatMap(installation_id=>
            Array.from({length:state==='overflow'&&installation_id==='app0'?17:state==='ambiguous'||state==='accounts'?2:1},(_,i)=>{
              const session_id='00000000-0000-4000-8000-000000000'+installation_id.slice(-1)+String(i).padStart(2,'0');
              installations.set(session_id,installation_id);
              return {session:{session_id,revision:1,record:{state:'connected',account:{account_ref:state==='accounts'&&i===1?'b':'a'},scope:{installation_id,resource_binding_id:'binding'}}}};
            })));
        },
      };
    }}),
    session:async({session_id}:{session_id:string})=>{
      const count=(seen.get(session_id)??0)+1;
      seen.set(session_id,count);
      return {
      state:state==='revoked connection'?'revoked':'connected',revision:state==='changed during read'?count:1,session_id,profile,
      runtime_session_ref:'runtime',account:{account_ref:state==='accounts'&&session_id.endsWith('01')?'b':'a'},scope:scope(installations.get(session_id)!),
    };},
    async authority(_:unknown,{installation_id}:{installation_id:string},guard:Function,_action:unknown,_tx:unknown,review:Function){
      reads++;
      await guard(tx);
      if(state==='private'||(state==='mixed'&&installation_id==='app0'))throw new AppError('denied','APP_ACCESS_DENIED',403);
      const current=scope(installation_id);
      const stores=rows.filter(r=>state==='capacity'||r.store_key!=='store_8').map(r=>({key:r.store_key,resource_key:'resource',runtime_requirement_key:'runtime'}));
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
    if(ctx.parentURL?.endsWith('/app-installed-tool-discovery.ts')&&specifier==='./headless-platform-deployment.js'){
      const deployment="export class DirectDeploymentError extends Error{};export const directDeployment=async()=>({verify(){},supports(s,t){return s.org_id==='org'&&s.runtime_registration_id==='reg-'+s.installation_id&&s.runtime_epoch===1&&s.profile_digest==='profile-'+s.installation_id&&s.operator_user_id==='operator'&&t==='transport-'+s.installation_id}})";
      return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(deployment)};
    }
    const discovery=ctx.parentURL?.endsWith('/app-installed-tool-discovery.ts');
    const stub=ctx.parentURL?.endsWith('/routes/mcp-server-v1.ts')&&specifier==='../lib/mcp-token.js'
      ? 'export const resolveMcpPrincipal=async()=>({kind:"human",role:"member",org_id:"org",user_id:"owner",token_id:"p",scopes:["read:tasks"]});'
      :ctx.parentURL?.endsWith('/routes/mcp-server-v1.ts')&&specifier==='../lib/db.js'?
        'export const db={insert:()=>({values:()=>({onConflictDoNothing:async()=>{}})})};'
      :discovery&&specifier==='./db.js'?'export const db=globalThis.accountFixture.discovery;'
      :discovery&&specifier==='./app-integration-runtime-gateway.js'?'export const getAppIntegrationDataGateway=()=>globalThis.accountFixture.gateway;':'';
    if(stub){
      const real=new URL(specifier.replace(/\.js$/,'.ts'),ctx.parentURL).href;
      return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent((discovery?'':'export * from '+JSON.stringify(real)+';')+stub)};
    }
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
  const postgres=await import('../src/lib/app-integration-data-postgres.js');
  const strict='isAppIntegrationAccountDenied' in postgres;
  const gateway=postgres.createPostgresAppIntegrationDataGateway({policyAuthority:async()=>{throw Error('unexpected policy');}});
  for(state of ['installed','uninstalled','revoked connection','revoked grant','expired session','role change','guest','private','disabled tool','ambiguous','other org','changed during read','mixed']){
    const caller=state==='other org'?{...actor,org_id:'other'}:actor;
    for(const size of [0,10,50]){
      const targets=Array.from({length:size},(_,i)=>({installation_id:'app'+Math.floor(i/10),account_ref:'a',store_key:'store_'+(i%10),operation:'read' as const}));
      seen.clear();
      const single=await Promise.all(targets.map(({operation,...target})=>gateway.toolAccount(caller,target,operation).catch(()=>undefined)));
      assert.equal(single.filter(Boolean).length,state==='installed'?size*0.8:state==='mixed'?Math.max(0,size-10)*0.8:0,state);
      reads=0;
      seen.clear();
      if(strict && size && ['ambiguous','changed during read'].includes(state)){
        await assert.rejects(gateway.toolAccounts(caller,targets),/APP_INTEGRATION_CATALOG_UNAVAILABLE/);
        continue;
      }
      const batch=await gateway.toolAccounts(caller,targets);
      const expected=single.map(row=>{
        if(!strict||!row)return row;
        const {identity,scope,delegated_grant,expires_at,connection:{session_id,session_revision}}=row;
        return {identity,scope,delegated_grant,expires_at,connection:{session_id,session_revision}};
      });
      assert.deepEqual(batch,expected,state);
      if(state==='installed')assert.equal(reads,size/10);
    }
  }
  state='accounts';
  const accounts=['a','b'].map(account_ref=>({installation_id:'app0',account_ref,store_key:'store_1',operation:'read' as const}));
  const pair=await gateway.toolAccounts(actor,accounts);
  assert.equal(pair.length,2);
  for(const [index,{operation,...target}] of accounts.entries()){
    const scalar=await gateway.toolAccount(actor,target,operation);
    assert.equal(pair[index]?.identity,scalar.identity);
    assert.deepEqual(pair[index]?.delegated_grant,scalar.delegated_grant);
    assert.equal(pair[index]?.connection.session_id,scalar.connection.session_id);
  }
  assert.notEqual(pair[0]?.identity,pair[1]?.identity);
  const discovery={
    select:()=>({from:()=>({where:async()=>[{id:'p',org_id:'org',user_id:'owner',app_run_authorization_version:1}]})}),
    execute:async()=>({rows:state==='uninstalled'?[]:Array.from({length:50},(_,position)=>{
      const i=Math.floor(position/10);
      const tools=rows.map((store,j)=>({key:'parcel_catalog_'+(i*10+j),description:'Read a granted record',operation:'read',mode:'data',
        store_key:store.store_key,resource_key:'resource',runtime_requirement_key:'runtime',
        input_schema:{type:'object',additionalProperties:false,properties:{account:{type:'string'}}},
        account_input_key:'account',data_operations:['record_read'],input_pins:[],visibility:'delegated_tools'}));
      return {registration_id:'reg-app'+i,runtime_epoch:1,reviewed_profile:'profile-app'+i,reviewed_transport:'transport-app'+i,grant_revision:'1',
        tools,approved:tools,evidence_present:true,installation_id:'app'+i,account_ref:'a',store_key:'store_'+position%10,operations:['read'],
        active_version_id:'v',active_grant_snapshot_id:'s',resource_binding_id:'binding',id:'app'+i+'ag'+position%10,revision:1,
        sessions:[['00000000-0000-4000-8000-000000000'+i+'00',1,'a','binding','connected']]};
    })}),
  };
  Object.assign(fixture,{gateway,discovery});
  const {mcpServerV1Routes}=await import('../src/routes/mcp-server-v1.js');
  // Start the transport fixture's live lease after loading the server graph.
  // Keep the same lifetime and the explicit expired-session case above.
  actor.access_expires_at=Date.now()+90000;
  expiry.setTime(actor.access_expires_at);
  for(state of ['capacity','installed','mixed','uninstalled'])for(const path of ['/','/tools/list'])await t.test(state+' '+path,async()=>{
    reads=0;
    const response=await mcpServerV1Routes.request(path,{method:'POST',headers:{authorization:'Bearer fixture','content-type':'application/json'},
      body:JSON.stringify(path==='/'?{jsonrpc:'2.0',id:1,method:'tools/list'}:{})});
    const wire=await response.text();
    const json=JSON.parse(wire);
    assert.ok(Array.isArray((json.result??json).tools),'authorized catalog required even with denied siblings');
    const names=(json.result??json).tools.map((tool:any)=>tool.name).filter((name:string)=>name.startsWith('parcel_catalog_'));
    const expected=Array.from({length:50},(_,i)=>i).filter(i=>state==='capacity'||
      (state!=='uninstalled'&&(state!=='mixed'||i>=10)&&![7,8].includes(i%10)));
    assert.deepEqual(names,expected.map(i=>'parcel_catalog_'+i).sort());
    assert.equal(reads,state==='uninstalled'?0:5);
    assert.doesNotMatch(wire,/session_revision|resource_binding_id|delegated_grant/);
  });
  await t.test('strict positional reader is required for integrated acceptance',async()=>{
    assert.equal(strict,true,'requires the reviewed Apps reader');
    for(state of ['absent','timeout','overflow']){
      await assert.rejects(gateway.toolAccounts(actor,accounts),/APP_INTEGRATION_CATALOG_UNAVAILABLE/);
    }
  });
  // Exercise the real gateway, including the identity of its returned array.
  const {installedToolSchemas}=await import('../src/lib/app-installed-tool-discovery.js');
  const caller={kind:'personal_mcp' as const,org_id:'org',user_id:'owner',token_id:'p'};
  const list=()=>installedToolSchemas(caller);
  const route=async(path:string)=>mcpServerV1Routes.request(path,{method:'POST',
    headers:{authorization:'Bearer fixture','content-type':'application/json'},
    body:JSON.stringify(path==='/'?{jsonrpc:'2.0',id:1,method:'tools/list'}:{})});
  for(const path of ['/','/tools/list']){
    await t.test('multi-installation timeout stays private '+path,async()=>{
      state='timeout';
      const response=await route(path);
      const message='Refresh the tool list and try again.',code='CATALOG_CHANGED';
      const body=await response.json();
      t.diagnostic(JSON.stringify({path,status:response.status,body}));
      assert.equal(response.status,500);
      assert.deepEqual(body,path==='/'?{jsonrpc:'2.0',id:1,error:{code:-32603,message,data:{code}}}:{error:{code,message}});
    });
    await t.test('only app1 survives a proven mixed collision '+path,async()=>{
      state='mixed';
      const original=discovery.execute;
      const colliding=async()=>{
        const {rows}=await original();
        return {rows:[rows[11]!,rows[1]!].map(row=>{
          const tools=[{...row.tools[1]!,key:'parcel_lookup'}];
          return {...row,tools,approved:tools};
        })};
      };
      Object.assign(discovery,{execute:colliding});
      try{
        const response=await route(path);
        assert.equal(response.status,200);
        const wire=await response.text(),json=JSON.parse(wire);
        const names=(json.result??json).tools.map((item:{name:string})=>item.name).filter((name:string)=>name.startsWith('parcel_'));
        assert.deepEqual(names,['parcel_lookup']);
        assert.doesNotMatch(wire,/session_revision|resource_binding_id|delegated_grant|app0|app1|registry_unavailable/);
      }finally{Object.assign(discovery,{execute:original});}
    });
  }
  await t.test('catalog errors require gateway identity, scalar denials stay typed',async()=>{
    state='timeout';
    await assert.rejects(list(),error=>error instanceof Error&&error.message==='APP_INTEGRATION_CATALOG_UNAVAILABLE'
      &&error.cause instanceof Error&&error.cause.message==='lock_timeout');
    const fake=new Error('APP_INTEGRATION_CATALOG_UNAVAILABLE',{cause:new Error('lock_timeout')});
    Object.assign(fixture,{gateway:{...gateway,toolAccounts:async()=>{throw fake;}}});
    try{await assert.rejects(list(),{message:'APP_INSTALLED_TOOL_UNAVAILABLE'});}
    finally{Object.assign(fixture,{gateway});}
    state='installed';
    const {operation,...target}=accounts[0]!;
    await assert.rejects(gateway.toolAccount(actor,{...target,store_key:'store_7'},operation),postgres.isAppIntegrationAccountDenied);
    assert.ok((await gateway.toolAccount(actor,target,operation)).identity);
  });
  for(const fault of ['plain','copy','hole','wrong index','wrong target','other request','other actor','expired','principal','missing grant','missing custody']){
    await t.test('a denial cannot be reused or fabricated: '+fault,async sub=>{
      state=fault==='principal'?'role change':fault==='missing grant'?'revoked grant':fault==='missing custody'?'revoked connection':'installed';
      let exercised=false;
      const intercepted:typeof gateway.toolAccounts=async(who,input)=>{
        const a=input[7]!,b=input[8]!;
        const saved={...a};
        if(fault==='wrong index'){
          Object.assign(a,b);
          Object.assign(b,saved);
        }
        if(fault==='wrong target')Object.assign(a,{operation:'send'});
        const out=await gateway.toolAccounts(fault==='other actor'?{...who}:who,fault==='other request'?[...input]:input);
        if(fault==='wrong index')Object.assign(b,a);
        Object.assign(a,saved);
        assert.equal(out[7],undefined);
        exercised=true;
        if(fault==='expired')sub.mock.method(Date,'now',()=>who.access_expires_at+1);
        if(fault==='hole')delete out[7];
        if(fault==='plain')Object.assign(out,{7:{kind:'denied',index:7,...input[7]}});
        return fault==='copy'?[...out]:out;
      };
      Object.assign(fixture,{gateway:{...gateway,toolAccounts:intercepted}});
      try{
        await assert.rejects(list(),{message:'APP_INSTALLED_TOOL_UNAVAILABLE'});
        assert.equal(exercised,true);
      }finally{Object.assign(fixture,{gateway});}
    });
  }
  for(const fault of ['absent grant fence','wrong grant version','wrong session','wrong session revision','duplicate session']){
    await t.test('discovery cannot corroborate a denial: '+fault,async sub=>{
      state='installed';
      const original=discovery.execute;
      sub.mock.method(discovery,'execute',async()=>{
        const result=await original();
        const denied=result.rows[8]!;
        if(fault==='absent grant fence')denied.id='missing';
        if(fault==='wrong grant version')denied.grant_revision='2';
        if(fault==='wrong session')denied.sessions[0]![0]='wrong';
        if(fault==='wrong session revision')denied.sessions[0]![1]=2;
        if(fault==='duplicate session')denied.sessions.push([...denied.sessions[0]!]);
        return result;
      });
      await assert.rejects(list(),{message:'APP_INSTALLED_TOOL_UNAVAILABLE'});
    });
  }

  // Start from the gateway's own grant fixture, including operations at the same xmin.
  state='installed';
  const grants:unknown[]=(await fixture.db.execute({queryChunks:[]})).rows;
  const coherent=(await discovery.execute()).rows.map(row=>{
    const grant=grants.find(g=>g&&typeof g==='object'&&'id' in g&&g.id===row.id);
    assert.ok(grant&&typeof grant==='object'&&'operations' in grant&&Array.isArray(grant.operations));
    assert.ok('version' in grant&&'revision' in grant&&'store_key' in grant&&'installation_id' in grant&&'account_ref' in grant);
    assert.equal(grant.version,row.grant_revision);
    assert.equal(grant.revision,row.revision);
    assert.equal(grant.store_key,row.store_key);
    assert.equal(grant.installation_id,row.installation_id);
    assert.equal(grant.account_ref,row.account_ref);
    assert.deepEqual(grant.operations,row.store_key==='store_7'?[]:['read']);
    const operations:string[]=grant.operations;
    return {...row,operations:[...operations]};
  });
  type Reader=typeof gateway.toolAccounts;
  type Input=Parameters<Reader>[1];
  type Result=Awaited<ReturnType<Reader>>;
  const targetFor=(installation_id:string,store_key='store_8')=>({installation_id,account_ref:'a',store_key,operation:'read' as const});
  const locate=(input:Input,target:Input[number])=>input.findIndex(item=>
    item.installation_id===target.installation_id&&item.account_ref===target.account_ref&&
    item.store_key===target.store_key&&item.operation===target.operation);
  const rowFor=(target:Input[number])=>{
    const row=coherent.find(r=>r.installation_id===target.installation_id&&r.account_ref===target.account_ref&&r.store_key===target.store_key);
    assert.ok(row);
    return row;
  };
  const observe=async(snapshot:typeof coherent,exercise:()=>Promise<void>,alter?:(out:Result,input:Input,who:Parameters<Reader>[0])=>Result)=>{
    const original=discovery.execute;
    const calls:{who:Parameters<Reader>[0];input:Input;originalInput:Input;out:Result}[]=[];
    const intercept:Reader=async(who,input)=>{
      const out=await gateway.toolAccounts(who,input);
      calls.push({who,input,originalInput:structuredClone(input),out});
      return alter?alter(out,input,who):out;
    };
    Object.assign(discovery,{execute:async()=>({rows:structuredClone(snapshot)})});
    Object.assign(fixture,{gateway:{...gateway,toolAccounts:intercept}});
    try{await exercise();}
    finally{Object.assign(fixture,{gateway});Object.assign(discovery,{execute:original});}
    assert.equal(calls.length,1);
    const call=calls[0]!;
    assert.deepEqual(call.originalInput,snapshot.filter(r=>r.operations.includes('read')).map(r=>targetFor(r.installation_id,r.store_key)));
    assert.equal(call.input.some(item=>item.store_key==='store_7'),false);
    assert.equal(call.out.length,call.input.length);
    return call;
  };
  const parcels=(wire:string)=>{
    const body=JSON.parse(wire);
    return (body.result??body).tools.filter((item:{name:string})=>item.name.startsWith('parcel_')) as {name:string;description:string}[];
  };
  const {PgDialect}=await import('drizzle-orm/pg-core');
  const dialect=new PgDialect();
  for(const path of ['/','/tools/list']){
    await t.test('uninstalled without declarations returns an empty App catalog '+path,async()=>{
      state='uninstalled';
      const response=await route(path);
      assert.equal(response.status,200);
      assert.deepEqual(parcels(await response.text()),[]);
    });
    await t.test('remaining declarations with vanished locators fail privately '+path,async sub=>{
      state='uninstalled';
      const {who,input,out}=await observe(coherent,async()=>{
        const response=await route(path);
        const body=await response.json();
        sub.diagnostic(JSON.stringify({path,status:response.status,body}));
        const message='Refresh the tool list and try again.',code='CATALOG_CHANGED';
        assert.equal(response.status,500);
        assert.deepEqual(body,path==='/'?{jsonrpc:'2.0',id:1,error:{code:-32603,message,data:{code}}}:{error:{code,message}});
      });
      assert.ok(out.every(slot=>slot===undefined));
      for(const [i,target] of input.entries()){
        assert.ok(Object.hasOwn(out,i));
        assert.equal(postgres.catalogDenialDeadline(out,i,who,input,target,rowFor(target)),undefined);
      }
    });
    for(const mode of ['installed','mixed']){
      await t.test('transparent gateway preserves '+(mode==='installed'?40:32)+' authorized tools and bounded transaction setup '+path,async sub=>{
        state=mode;
        const execute=fixture.db.execute;
        const setup:{sql:string;params:unknown[]}[]=[];
        sub.mock.method(fixture.db,'execute',async(query:Parameters<typeof execute>[0])=>{
          const rendered=dialect.sqlToQuery(query);
          if(rendered.sql.includes('set_config('))setup.push(rendered);
          return execute(query);
        });
        const {who,input,out}=await observe(coherent,async()=>{
          const response=await route(path);
          assert.equal(response.status,200);
          const expected=coherent.filter(r=>r.store_key!=='store_7'&&r.store_key!=='store_8'&&(mode==='installed'||r.installation_id!=='app0'));
          assert.equal(expected.length,mode==='installed'?40:32);
          assert.deepEqual(parcels(await response.text()).map(p=>p.name),expected.map(r=>r.tools.find(tool=>tool.store_key===r.store_key)!.key).sort());
        });
        assert.equal(input.length,45);
        for(const [i,target] of input.entries()){
          const row=rowFor(target);
          if(target.store_key==='store_8'||(mode==='mixed'&&target.installation_id==='app0')){
            assert.equal(out[i],undefined);
            assert.ok((postgres.catalogDenialDeadline(out,i,who,input,target,row)??0)>Date.now());
          }else{
            assert.equal(out[i]?.scope.installation_id,target.installation_id);
            assert.equal(out[i]?.delegated_grant?.id,row.id);
          }
        }
        sub.diagnostic(JSON.stringify({mode,path,transactions:setup.length,first:setup[0]}));
        assert.equal(setup.length,6);
        for(const {sql,params} of setup){
          assert.match(sql,/set_config\('lock_timeout',[^]*?\$1::int\)::text,true\)/);
          assert.match(sql,/set_config\('statement_timeout',[^]*?\$2::int\)::text,true\)/);
          assert.match(sql,/current_setting\('transaction_isolation'\) AS isolation/);
          assert.deepEqual(params,[1000,5000]);
        }
      });
    }
    for(const order of [['app0','app1'],['app1','app0']]){
      await t.test('only the allowed orchard description survives collision with '+order[0]+' first '+path,async sub=>{
        state='mixed';
        const pair=order.map(id=>{
          const row=rowFor(targetFor(id,'store_1'));
          const tool={...row.tools[1]!,key:'parcel_lookup',description:id==='app0'?'Read the meadow parcel.':'Read the orchard parcel.'};
          return {...row,tools:[tool],approved:[structuredClone(tool)]};
        });
        const {who,input,out}=await observe(pair,async()=>{
          const response=await route(path);
          assert.equal(response.status,200);
          const wire=await response.text();
          assert.deepEqual(parcels(wire).map(p=>[p.name,p.description]),[['parcel_lookup','Read the orchard parcel.']]);
          assert.doesNotMatch(wire,/meadow|app0|app1|session_revision|resource_binding_id|delegated_grant|installation_id|00000000-0000-4000-8000-000000000[01]00/i);
        });
        const i=locate(input,targetFor('app0','store_1')),j=locate(input,targetFor('app1','store_1'));
        assert.equal(out[i],undefined);
        assert.ok((postgres.catalogDenialDeadline(out,i,who,input,input[i]!,pair[i]!)??0)>Date.now());
        assert.equal(out[j]?.scope.installation_id,'app1');
        assert.equal(out[j]?.delegated_grant?.id,pair[j]!.id);
      });
    }
  }

  const denied=targetFor('app0'),otherDenied=targetFor('app1'),sibling=targetFor('app1','store_1');
  const trio=[denied,otherDenied,sibling].map(rowFor);
  await t.test('two genuine denials reject changing only index or only target',async sub=>{
    state='installed';
    const {who,input,out}=await observe(trio,async()=>{assert.deepEqual((await list()).map(tool=>tool.name),['parcel_catalog_11']);});
    const i=locate(input,denied),j=locate(input,otherDenied);
    assert.notEqual(i,j);
    for(const k of [i,j]){
      assert.equal(out[k],undefined);
      assert.ok((postgres.catalogDenialDeadline(out,k,who,input,input[k]!,trio[k]!)??0)>Date.now());
    }
    assert.equal(postgres.catalogDenialDeadline(out,j,who,input,denied,trio[i]!),undefined);
    assert.equal(postgres.catalogDenialDeadline(out,i,who,input,otherDenied,trio[i]!),undefined);
    assert.equal(out[locate(input,sibling)]?.delegated_grant?.id,rowFor(sibling).id);
  });
  for(const fault of ['plain denial','copied array','swapped denial positions','changed operation','missing grant fence','missing connected custody','expired caller','inactive principal']){
    await t.test('coherent catalog fails closed on '+fault,async sub=>{
      state=fault==='inactive principal'?'role change':'installed';
      const removed:string[]=[];
      const missing=fault==='missing grant fence'?trio[0]!.id:fault==='missing connected custody'?trio[0]!.sessions[0]![0]:undefined;
      if(missing){
        const execute=fixture.db.execute;
        sub.mock.method(fixture.db,'execute',async(query:Parameters<typeof execute>[0])=>{
          const result=await execute(query);
          if(!dialect.sqlToQuery(query).sql.includes('WITH catalog_bindings'))return result;
          return {rows:result.rows.filter(row=>{
            if(!row||typeof row!=='object'||!('id' in row)||typeof row.id!=='string'||row.id!==missing)return true;
            removed.push(row.id);
            return false;
          })};
        });
      }
      const verifiedBefore:boolean[]=[];
      let returned:Result|undefined;
      const {who,input,originalInput,out}=await observe(trio,async()=>{
        await assert.rejects(list(),{message:'APP_INSTALLED_TOOL_UNAVAILABLE'});
      },(result,targets,caller)=>{
        const i=locate(targets,denied),j=locate(targets,otherDenied);
        verifiedBefore.push(...[i,j].map(k=>(postgres.catalogDenialDeadline(result,k,caller,targets,targets[k]!,trio[k]!)??0)>Date.now()));
        returned=fault==='copied array'?[...result]:result;
        if(fault==='plain denial')Object.assign(result,{[i]:{kind:'denied',index:i,...denied}});
        if(fault==='swapped denial positions'){
          Object.assign(targets[i]!,otherDenied);
          Object.assign(targets[j]!,denied);
        }
        if(fault==='changed operation')Object.assign(targets[i]!,{operation:'send'});
        if(fault==='expired caller')sub.mock.method(Date,'now',()=>caller.access_expires_at+1);
        return returned;
      });
      assert.ok(returned);
      assert.deepEqual(verifiedBefore,[!missing&&fault!=='inactive principal',fault!=='inactive principal']);
      assert.equal(postgres.catalogDenialDeadline(returned,locate(originalInput,denied),who,input,denied,trio[0]!),undefined);
      assert.equal(!!postgres.catalogDenialDeadline(returned,locate(originalInput,otherDenied),who,input,otherDenied,trio[1]!),
        !['inactive principal','expired caller','swapped denial positions','copied array'].includes(fault));
      assert.deepEqual(removed,missing?[missing,missing]:[]);
      if(fault==='inactive principal')assert.ok(out.every(slot=>slot===undefined));
      else assert.equal(out[locate(input,sibling)]?.delegated_grant?.id,rowFor(sibling).id);
      if(fault==='expired caller')assert.ok(Date.now()>=who.access_expires_at);
    });
  }
});

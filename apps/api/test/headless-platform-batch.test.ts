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

test('schema-valid grants exclude draft-only stores before current account review',async t=>{
  const {readFileSync}=await import('node:fs');
  const {PgDialect}=await import('drizzle-orm/pg-core');
  const {AttachmentAuthoringSchema,AttachmentAuthoringShape}=await import('../../../packages/app-kit/src/attachment-authoring.js');
  const {AppIntegrationToolGrantInputSchema}=await import('../../../packages/app-kit/src/app-integration-tools.js');
  const base=JSON.parse(readFileSync(new URL('./fixtures/runtime-security-manifest.json',import.meta.url),'utf8'));
  const shape=Object.fromEntries(Object.keys(AttachmentAuthoringShape).map(key=>[key,base[key]]));
  const uuid=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
  const org_id=uuid(1),user_id=uuid(2),principal_id=uuid(3),account_ref='parcel_owner';
  const expires_at=new Date(Date.now()+300000);
  const {AppConnectionSessionRecordSchema}=await import('../src/lib/app-connection-session-service.js');
  const {AppConnectionProfileSchema}=await import('../../../packages/app-kit/src/connection-session.js');
  const {connectionProfileDigest}=await import('../src/lib/app-connection-session-registry.js');
  const profile=AppConnectionProfileSchema.parse({schema_version:'deft.app_connection_profile.v1',key:'test_provider',
    provider_id:'test_provider',operator_user_id:user_id,runtime_requirement_key:'sync_provider',resource_key:'inbox',
    action_keys:['send_message'],authorization_origin:'https://provider.example',credential_custody:'runtime',executable:false});
  const created=new Date().toISOString();
  const stores=Array.from({length:10},(_,j)=>({schema_version:'deft.app_record_store.v1',key:'store_'+j,
    resource_key:'inbox',runtime_requirement_key:'sync_provider',max_record_bytes:1024,max_files:0,max_file_bytes:1024,max_total_file_bytes:1024}));
  const apps=Array.from({length:5},(_,i)=>{
    const installation_id=uuid(10+i),resource_binding_id=uuid(20+i),session_id=uuid(30+i);
    const manifest=AttachmentAuthoringSchema.parse({...shape,record_stores:stores,
      owner_connections:[{key:'account',resource_key:'inbox',action_keys:['send_message'],max_consent_seconds:86400*90,
        allow_until_revoked:true,provider_profile_key:profile.key,runtime_requirement_key:profile.runtime_requirement_key}],
      integration_tools:stores.map((store,j)=>({key:'parcel_live_'+(10*i+j),description:'List available parcel accounts.',
        operation:'read',mode:'catalog',store_key:store.key,resource_key:store.resource_key,runtime_requirement_key:store.runtime_requirement_key,
        input_schema:{type:'object',properties:{},additionalProperties:false},data_operations:[],input_pins:[],visibility:'delegated_tools'}))});
    const scope={org_id,installation_id,resource_binding_id,resource_key:'inbox',app_version_id:uuid(40+i),grant_snapshot_id:uuid(50+i),
      runtime_registration_id:uuid(60+i),runtime_epoch:1,operator_user_id:user_id,owner_user_id:user_id,profile_digest:connectionProfileDigest(profile),
      lifecycle_epoch:1,grant_epoch:1,package_digest:'sha256:'+String(i).repeat(64),grant_snapshot_digest:'sha256:'+String(i+5).repeat(64),
      target_key:'account',consent_expires_at:expires_at.toISOString()};
    assert.equal(manifest.record_stores?.length,10);
    assert.equal(manifest.integration_tools?.length,10);
    assert.equal(AttachmentAuthoringSchema.safeParse({...manifest,record_stores:stores.filter(s=>s.key!=='store_8')}).success,false);
    const grants=stores.map(({key},j)=>{
      const input=AppIntegrationToolGrantInputSchema.parse({installation_id,resource_binding_id,account_ref,store_key:key,
        principal_id,principal_kind:'personal_mcp',operations:[j===7||j===8?'draft':'read'],expires_at:expires_at.toISOString(),expected_revision:0});
      assert.equal(AppIntegrationToolGrantInputSchema.safeParse({...input,operations:[]}).success,false);
      return {...input,id:uuid(100+10*i+j),revision:input.expected_revision+1,version:String(1000+10*i+j),expires_at};
    });
    return {scope,manifest,grants,transport:'sha256:'+String(i+5).repeat(64),session:AppConnectionSessionRecordSchema.parse({
      session_id,scope,revision:1,profile,callback_state_hash:'1'.repeat(64),callback_consumed:true,callback_expires_at:expires_at.toISOString(),
      created_at:created,updated_at:created,state:'connected',account:{account_ref,label:'Shipping'},runtime_session_ref:uuid(80+i)})};
  });
  const all=apps.flatMap(app=>app.grants);
  assert.equal(new Set(all.map(row=>row.id)).size,50);
  assert.equal(new Set(apps.map(app=>app.scope.resource_binding_id)).size,5);
  const rows=apps.flatMap(({scope,manifest,grants,transport,session})=>grants.map(grant=>({
    ...grant,org_id,lifecycle_epoch:scope.lifecycle_epoch,grant_epoch:scope.grant_epoch,grant_revision:grant.version,registration_id:scope.runtime_registration_id,runtime_epoch:scope.runtime_epoch,
    reviewed_profile:scope.profile_digest,reviewed_transport:transport,active_version_id:scope.app_version_id,
    active_grant_snapshot_id:scope.grant_snapshot_id,evidence_present:true,tools:manifest.integration_tools!,
    approved:structuredClone(manifest.integration_tools!),sessions:[[session.session_id,session.revision,account_ref,scope.resource_binding_id,'connected','101']]})));
  const token={id:principal_id,org_id,user_id,app_run_authorization_version:1,principal_kind:'human'};
  const principal={kind:'human',role:'member',org_id,user_id,token_id:principal_id,scopes:['read:tasks']};
  const dialect=new PgDialect();
  const guarded:string[]=[],drifted:string[]=[];
  let denyCount=0;
  const denied=(id:string)=>apps.slice(0,denyCount).some(a=>a.scope.installation_id===id);
  type Target={installation_id:string;account_ref:string;store_key:string};
  const matches=(a:Target,b:Target)=>a.installation_id===b.installation_id&&a.account_ref===b.account_ref&&a.store_key===b.store_key;
  const closing:typeof all[]=[];
  const execute=async(query:Parameters<typeof dialect.sqlToQuery>[0])=>{
    const {sql,params}=dialect.sqlToQuery(query);
    if(sql.includes("set_config('lock_timeout'"))return {rows:[{isolation:'read committed'}]};
    const json=params.find(value=>typeof value==='string'&&value.startsWith('[{'));
    assert.equal(typeof json,'string');
    const requested:Target[]=JSON.parse(String(json));
    const selected=all.filter(grant=>requested.some(key=>matches(key,grant)));
    if(sql.includes('WITH catalog_bindings'))return {rows:[
      ...selected.map(g=>({kind:'grant',id:g.id,version:g.version})),
      ...apps.flatMap(a=>[{kind:'connected',id:a.session.session_id,version:'101'},{kind:'active_binding',id:a.scope.resource_binding_id,version:'102'}])]};
    assert.match(sql,/SELECT g\.id,g\.revision,g\.operations/);
    closing.push(structuredClone(selected));
    return {rows:selected.map(({id,revision,operations,expires_at,resource_binding_id,store_key,installation_id,account_ref})=>
      ({id,revision,operations:[...operations],expires_at,resource_binding_id,store_key,installation_id,account_ref}))};
  };
  const tx={execute,select:(fields?:unknown)=>({from:()=>({where:()=>fields?[{kind:'human'}]:{for:async()=>[{...token,is_active:true,role:'member'}]}})})};
  // A saved connected session may still nominate the same active version, snapshot and binding
  // while its recorded consent deadline no longer matches current connection authority.
  const saved=(app:typeof apps[number])=>denied(app.scope.installation_id)?AppConnectionSessionRecordSchema.parse({
    ...app.session,scope:{...app.scope,consent_expires_at:new Date(expires_at.getTime()-60000).toISOString()},
  }):app.session;
  const ports={
    principal,db:{execute,transaction:(fn:(transaction:typeof tx)=>Promise<unknown>)=>fn(tx)},
    audit:{insert:()=>({values:()=>({onConflictDoNothing:async()=>{}})})},
    discovery:{select:()=>({from:()=>({where:async()=>[token]})}),execute:async()=>({rows:structuredClone(rows)})},
    supports:(scope:typeof apps[number]['scope'],transport:string)=>apps.some(a=>a.scope.runtime_registration_id===scope.runtime_registration_id&&
      a.scope.resource_binding_id===scope.resource_binding_id&&a.scope.installation_id===scope.installation_id&&a.transport===transport),
    locators:(_:unknown,owner:{org_id:string;user_id:string},id:string)=>({limit:(limit:number)=>{
      assert.equal(limit,17);
      assert.equal(owner.org_id,org_id);
      assert.equal(owner.user_id,user_id);
      const ids=[id];
      return {ids,unionAll(other:{ids:string[]}){ids.push(...other.ids);return this;},
        then(resolve:(value:unknown)=>void){resolve(apps.filter(a=>ids.includes(a.scope.installation_id)).map(saved).map(session=>({
          session:{session_id:session.session_id,revision:session.revision,record:session}})));}};
    }}),
    session:async({session_id}:{session_id:string})=>saved(apps.find(a=>a.session.session_id===session_id)!),
    authority:async(_:unknown,{installation_id}:{installation_id:string},guard:(transaction:typeof tx)=>Promise<void>,
      _action:unknown,_tx:unknown,review:(value:unknown)=>void)=>{
      const app=apps.find(a=>a.scope.installation_id===installation_id);
      assert.ok(app);
      await guard(tx);
      guarded.push(installation_id);
      if(saved(app).scope.consent_expires_at!==app.scope.consent_expires_at)drifted.push(installation_id);
      review({scope:app.scope,manifest:app.manifest,grant_record_stores:structuredClone(app.manifest.record_stores),transport_digest:app.transport});
      return {scope:app.scope,profile,connection_protocol:'v2',expires_at:expires_at.getTime()};
    },
  };
  // Isolate the new ports from the existing defensive fixtures and their cached ESM imports.
  const old=process.env.DEFT_APPS_ENABLED;
  process.env.DEFT_APPS_ENABLED='true';
  Object.assign(globalThis,{parcelGrantPorts:ports});
  const hook=registerHooks({resolve(specifier,ctx,next){
    if(ctx.parentURL===import.meta.url&&(specifier==='../src/lib/app-integration-data-postgres.js'||
      specifier==='../src/routes/mcp-server-v1.js')){
      return {shortCircuit:true,url:new URL(specifier.replace(/\.js$/,'.ts?parcel-grants'),ctx.parentURL).href};
    }
    if(!ctx.parentURL?.endsWith('?parcel-grants'))return next(specifier,ctx);
    if(/\/(app-installed-tool-discovery|app-integration-data-postgres|app-data-authority)\.js$/.test(specifier)){
      return {shortCircuit:true,url:new URL(specifier.replace(/\.js$/,'.ts?parcel-grants'),ctx.parentURL).href};
    }
    const route=ctx.parentURL.endsWith('/mcp-server-v1.ts?parcel-grants');
    const discovery=ctx.parentURL.endsWith('/app-installed-tool-discovery.ts?parcel-grants');
    const stub=route&&specifier==='../lib/mcp-token.js'?'export const resolveMcpPrincipal=async()=>f.principal;'
      :route&&specifier==='../lib/db.js'?'export const db=f.audit;'
      :discovery&&specifier==='./db.js'?'export const db=f.discovery;'
      :discovery&&specifier==='./app-integration-runtime-gateway.js'?'export const getAppIntegrationDataGateway=()=>f.gateway;'
      :discovery&&specifier==='./headless-platform-deployment.js'?
        'export class DirectDeploymentError extends Error{};export const directDeployment=async()=>({verify(){},supports:f.supports});'
      :route||discovery?undefined:new Map([
        ['./db.js','export const db=f.db;'],
        ['./app-connection-current-locators.js','export const currentConnectionSessionLocators=f.locators;'],
        ['./env.js','export const isAppOwnerConnectionsEnabled=()=>true;'],
        ['./app-data-connection-read.js','export const readSavedAppDataConnection=f.session;'],
        ['./app-connection-upgrade-fence.js','export const appConnectionUpgradeSourceIsAvailable=async()=>true;'],
        ['./app-connection-session-authority.js','export const currentAppConnectionReadAuthority=f.authority;'],
        ['./app-data-consent-repair.js','export const appDataConsentConnections=async session=>[session];'],
      ]).get(specifier);
    if(!stub)return next(specifier,ctx);
    const real=new URL(specifier.replace(/\.js$/,'.ts'),ctx.parentURL).href;
    return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent((route?'export * from '+JSON.stringify(real)+';':'')+
      'const f=globalThis.parcelGrantPorts;'+stub)};
  }});
  t.after(()=>{
    hook.deregister();
    Reflect.deleteProperty(globalThis,'parcelGrantPorts');
    if(old===undefined)delete process.env.DEFT_APPS_ENABLED;else process.env.DEFT_APPS_ENABLED=old;
  });
  const postgres:typeof import('../src/lib/app-integration-data-postgres.js')=
    await import('../src/lib/app-integration-data-postgres.js');
  const gateway=postgres.createPostgresAppIntegrationDataGateway({policyAuthority:async()=>{throw Error('unexpected policy');}});
  type Reader=typeof gateway.toolAccounts;
  const calls:{who:Parameters<Reader>[0];input:Parameters<Reader>[1];out:Awaited<ReturnType<Reader>>}[]=[];
  const observe:Reader=async(who,input)=>{
    const out=await gateway.toolAccounts(who,input);
    calls.push({who,input,out});
    return out;
  };
  Object.assign(ports,{gateway:{...gateway,toolAccounts:observe}});
  const {mcpServerV1Routes}:typeof import('../src/routes/mcp-server-v1.js')=
    await import('../src/routes/mcp-server-v1.js');
  const readable=rows.filter(row=>row.operations.includes('read'));
  const caller={org_id,user_id,kind:'personal_mcp' as const,principal_id,authorization_version:1,access_expires_at:expires_at.getTime()};
  await t.test('direct grant read sees the same version and draft operation for every excluded store',async()=>{
    const input=rows.map(({installation_id,store_key})=>({installation_id,account_ref,store_key,operation:'read' as const}));
    const out=await gateway.toolAccounts(caller,input);
    assert.deepEqual(guarded,apps.map(a=>a.scope.installation_id));
    assert.equal(closing.length,1);
    assert.deepEqual(closing[0]!.map(g=>[g.id,g.version,g.revision,g.operations]),rows.map(g=>[g.id,g.grant_revision,g.revision,g.operations]));
    for(const [i,row] of rows.entries()){
      if(['store_7','store_8'].includes(row.store_key)){
        assert.deepEqual(row.operations,['draft']);
        assert.equal(out[i],undefined);
        assert.ok((postgres.catalogDenialDeadline(out,i,caller,input,input[i]!,row)??0)>Date.now());
      }else assert.equal(out[i]?.delegated_grant?.id,row.id);
    }
  });
  await t.test('stale account scope produces a scalar 403 only after current principal guard',async()=>{
    guarded.length=0;
    denyCount=1;
    const installation_id=apps[0]!.scope.installation_id;
    await assert.rejects(gateway.toolAccount(caller,{installation_id,store_key:'store_0',account_ref},'read'),
      error=>error instanceof AppError&&error.status===403&&error.code==='APP_ACCESS_DENIED'&&postgres.isAppIntegrationAccountDenied(error));
    assert.deepEqual(guarded,[installation_id]);
    assert.deepEqual(drifted,[installation_id]);
  });
  for(denyCount of [0,1,2])for(const path of ['/','/tools/list']){
    await t.test('draft-only grants stay hidden with '+denyCount+' denied accounts '+path,async sub=>{
      guarded.length=drifted.length=calls.length=closing.length=0;
      const response=await mcpServerV1Routes.request(path,{method:'POST',headers:{authorization:'Bearer fixture','content-type':'application/json'},
        body:JSON.stringify(path==='/'?{jsonrpc:'2.0',id:1,method:'tools/list'}:{})});
      const wire=await response.text(),body=JSON.parse(wire);
      assert.equal(response.status,200);
      const names=(body.result??body).tools.map((tool:{name:string})=>tool.name).filter((name:string)=>name.startsWith('parcel_live_'));
      const authorized=readable.filter(row=>!denied(row.installation_id));
      sub.diagnostic(JSON.stringify({path,denyCount,status:response.status,guarded:guarded.length,drifted:drifted.length,
        batches:calls.length,pending:calls[0]?.input.length,tools:names.length}));
      assert.equal(names.length,[40,32,24][denyCount]);
      assert.deepEqual(names,authorized.map(row=>row.tools.find(tool=>tool.store_key===row.store_key)!.key).sort());
      assert.doesNotMatch(wire,/00000000-0000-4000-8000-|session_revision|resource_binding_id|delegated_grant|APP_ACCESS_DENIED/);
      assert.deepEqual(guarded,apps.map(a=>a.scope.installation_id));
      assert.deepEqual(drifted,guarded.slice(0,denyCount));
      assert.equal(calls.length,1);
      assert.equal(closing.length,1);
      const {who,input,out}=calls[0]!;
      assert.equal(who.principal_id,principal_id);
      assert.deepEqual(input,readable.map(({installation_id,store_key})=>({installation_id,account_ref,store_key,operation:'read'})));
      assert.equal(input.length,40);
      assert.ok(input.every(target=>target.store_key!=='store_7'&&target.store_key!=='store_8'));
      assert.equal(out.length,40);
      assert.deepEqual(closing[0]!.map(g=>[g.id,g.version,g.revision,g.operations]),authorized.map(g=>[g.id,g.grant_revision,g.revision,g.operations]));
      const proof=(i:number,target=input[i]!,row=readable[i]!)=>postgres.catalogDenialDeadline(out,i,who,input,target,row);
      for(const [i,row] of readable.entries()){
        assert.ok(Object.hasOwn(out,i));
        if(denied(row.installation_id)){
          assert.equal(out[i],undefined);
          assert.ok((proof(i)??0)>Date.now());
        }else{
          assert.equal(out[i]?.scope.installation_id,row.installation_id);
          assert.equal(out[i]?.scope.resource_binding_id,row.resource_binding_id);
          assert.equal(out[i]?.delegated_grant?.id,row.id);
          assert.equal(out[i]?.delegated_grant?.revision,row.revision);
          assert.equal(proof(i),undefined);
        }
      }
      if(denyCount){
        const index=(app:number,store_key:string)=>input.findIndex(t=>matches(t,{installation_id:apps[app]!.scope.installation_id,account_ref,store_key}));
        const a=index(0,'store_0'),b=index(0,'store_1'),c=index(1,'store_0');
        assert.ok((proof(a)??0)>Date.now()&&(proof(b)??0)>Date.now());
        assert.equal(proof(b,input[a]!,readable[a]!),undefined);
        assert.equal(proof(a,input[b]!),undefined);
        assert.equal(proof(a,input[a]!,readable[c]!),undefined);
        assert.equal(proof(a,input[c]!),undefined);
        if(denyCount===2){
          assert.ok((proof(c)??0)>Date.now());
          assert.equal(proof(c,input[a]!,readable[a]!),undefined);
        }
        assert.equal(out[index(2,'store_0')]?.scope.installation_id,apps[2]!.scope.installation_id);
      }
    });
  }
});

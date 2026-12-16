import {Readable} from 'node:stream';
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { REMOTE_MCP_DEFAULT_READ_SCOPES } from '../src/lib/oauth-mcp.js';

test('private and employee catalogs, admission and refusal records on both transports',async t=>{
  const records=new Map<string,any>();
  const state={
    actor:{kind:'human',role:'owner',org_id:'org',user_id:'owner',token_id:'stable',
      scopes:[...REMOTE_MCP_DEFAULT_READ_SCOPES,'read:app-private-resources'] as string[],
      gateway_employees:[{employee_id:'helper',slug:'helper',disabled_tools:[] as string[],unhealthy:false,trust_level:'standard'}]},
    failures:0,privateCalls:0,
    save(entry:any){
      if(state.failures-->0)throw Error('offline');
      for(const row of Array.isArray(entry)?entry:[entry])records.set(row.id,row);
    },
  };
  Object.assign(globalThis,{transportFixture:state});
  const hooks=registerHooks({resolve(specifier,ctx,next){
    const route=ctx.parentURL?.endsWith('/routes/mcp-server-v1.ts');
    const dispatch=ctx.parentURL?.endsWith('/lib/app-private-mcp-dispatch.ts');
    if(route&&specifier==='../lib/headless-platform-records.js'){
      const real=new URL('../lib/headless-platform-records.ts',ctx.parentURL).href;
      const source='import {RecordRecovery as Queue} from '+JSON.stringify(real)+';'+
        'export class RecordRecovery extends Queue { constructor(save){super(save,undefined,1);} }';
      return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(source)};
    }
    const body=route&&specifier==='../lib/db.js'?`export const db={execute:async()=>({rows:[]}),
      insert:()=>({values:entry=>({onConflictDoNothing:async()=>f.save(entry)})})};`:
      (route||dispatch)&&specifier.endsWith('/mcp-token.js')?`
        export const resolveMcpPrincipal=async()=>f.actor;
        export const firstClassMcpAuthentication=p=>p.kind==='oauth'?null:p;
        export const createPrivateMcpInvocation=()=>({});`:
      (ctx.parentURL?.endsWith('/mcp-tools/installed-apps.ts')&&specifier==='../app-installed-tool-discovery.js'
        ||route&&specifier==='../lib/app-installed-tool-discovery.js')?
        'export const installedToolSchemas=async()=>[];':
      dispatch&&specifier==='./app-private-mcp-authority.js'?'export const privateMcpEnabled=()=>true;':
      dispatch&&specifier==='./app-run-runtime.js'?'export const getAppRunRuntime=async()=>({keys:{}});':
      dispatch&&specifier==='./app-private-mcp-service.js'?`export class AppPrivateMcpService {
        async read(){f.privateCalls++;return {content:[{type:'text',text:'approved'}]};}
      }`:'';
    if(!body)return next(specifier,ctx);
    const real=new URL(specifier.replace(/\.js$/,'.ts'),ctx.parentURL).href;
    return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent('export * from '+JSON.stringify(real)+';const f=globalThis.transportFixture;'+body)};
  }});
  t.after(()=>{hooks.deregister();Reflect.deleteProperty(globalThis,'transportFixture');});
  const {mcpServerV1Routes:routes}=await import('../src/routes/mcp-server-v1.js');
  const headers={authorization:'Bearer fixture','content-type':'application/json'};
  const request=(path:string,params:unknown,method='tools/call')=>routes.request(path,{method:'POST',headers,
    body:JSON.stringify(path==='/'?{jsonrpc:'2.0',id:1,method,params}:params)});
  const inventory=JSON.parse(readFileSync(new URL('../../../scripts/headless-bench/catalog.json',import.meta.url),'utf8'));
  const priv=['app_private_resource_cite','app_private_resource_read','app_private_resource_search'];
  const name='app_private_resource_read';
  const input={name,arguments:{schema_version:'deft.app_private_mcp_read.v1',grant_id:'11111111-1111-4111-8111-111111111111'}};
  for(const type of [true,false]){
    const stream=Readable.toWeb(Readable.from([]));
    const req=new Request('http://localhost/tools/list',{method:'POST',headers:type?headers:{authorization:headers.authorization},
      body:stream,duplex:'half'} as RequestInit);
    assert.equal((await routes.fetch(req)).status,200);
  }
  records.clear();
  for(let i=0;i<3;i++)for(const path of ['/','/tools/call','/tools/list']){
    const response=await routes.request(path,{method:'POST',headers:{...headers,'content-length':'33554433'},body:'{}'});
    assert.equal(response.status,413,path);
  }
  for(let i=0;i<30&&records.size<9;i++)await new Promise(resolve=>setTimeout(resolve,100));
  assert.equal(records.size,9);
  for(const row of records.values()){
    assert.equal(row.metadata.outcome,'refused');
    assert.equal(row.metadata.request_id,row.id);
  }
  assert.equal([...records.values()].filter(row=>row.metadata.surface==='jsonrpc').length,3);
  for(const rpc of [true,false]){
    const call=rpc?'/':'/tools/call',list=rpc?'/':'/tools/list';
    const names=async()=>{
      const all:string[]=[];
      let cursor:string|undefined;
      do{
        const res=await request(list,{cursor},'tools/list');
        const json=await res.json() as any;
        const page=json.result??json;
        all.push(...page.tools.map((tool:any)=>tool.name));
        cursor=page.nextCursor;
      }while(cursor);
      return all;
    };
    for(const kind of ['human','agent','oauth']){
      state.actor.kind=kind;
      records.clear();
      const invalid=await request(list,{cursor:'invalid'},'tools/list');
      assert.equal(invalid.status,rpc?200:400);
      assert.equal(records.size,1);
      assert.equal([...records.values()][0].metadata.outcome,'refused');
      records.clear();
      await names();
      assert.ok(records.size>0);
      assert.ok([...records.values()].every(r=>r.metadata.outcome==='ok'));
    }
    state.actor.kind='human';
    const expected=[...inventory.read,...priv].sort();
    const actual=await names();
    t.diagnostic(JSON.stringify({rpc,expected:expected.length,actual:actual.length,extra:actual.filter(x=>!expected.includes(x)),missing:expected.filter(x=>!actual.includes(x))}));
    assert.deepEqual(actual,[...expected,'tool_describe'].sort());
    records.clear();
    assert.match(await (await request(call,input)).text(),/approved/);
    assert.equal(records.size,0,'private service owns its final record');
    state.actor.role='guest';
    state.actor.scopes=['read:workspace','read:messages','read:tasks'];
    const guest=inventory.read.filter((tool:string)=>!/^(module_|calendar_|events_|memory_|wiki_)/.test(tool));
    for(const kind of ['human','oauth']){
      state.actor.kind=kind;
      const guestNames=await names();
      assert.deepEqual(guestNames,[...guest,'tool_describe'].sort());
      assert.ok(!guestNames.includes(name));
    }
    state.actor.role='owner';
    state.actor.scopes=[...REMOTE_MCP_DEFAULT_READ_SCOPES,'read:app-private-resources'];
    state.actor.kind='agent';
    assert.ok((await names()).includes(name));
    records.clear();
    assert.match(await (await request(call,input)).text(),/approved/);
    assert.equal(records.size,0);
    state.actor.gateway_employees[0]!.disabled_tools=[name];
    assert.ok(!(await names()).includes(name));
    records.clear();
    assert.match(await (await request(call,input)).text(),/disabled/);
    assert.equal(records.size,1);
    state.actor.gateway_employees[0]!.disabled_tools=[];
    state.actor.kind='human';
    records.clear();
    for(const invalid of [{},{name,arguments:null},{name,arguments:[]},{name,arguments:{bad:'private-data'}}]){
      const before=records.size;
      await request(call,invalid);
      assert.equal(records.size,before+1);
    }
    assert.ok(!JSON.stringify([...records.values()]).includes('private-data'));
    state.actor.kind='oauth';
    state.actor.scopes=['read:workspace'];
    assert.ok(!(await names()).includes(name));
    const response=await request(call,{name:'search',arguments:{query:'pear'}});
    const body=await response.json() as any;
    assert.equal((body.result??body).content[0].text,'[]');
    state.actor.kind='human';
    state.actor.scopes=[...REMOTE_MCP_DEFAULT_READ_SCOPES,'read:app-private-resources'];
  }
  assert.equal(state.privateCalls,4);
  for(const type of [true,false])for(const body of [undefined,new Uint8Array(0),new TextEncoder().encode('{')]){
    const res=await routes.request('/tools/list',{method:'POST',headers:type?headers:{authorization:headers.authorization},body});
    assert.equal(res.status,body?.length?400:200);
  }
  state.actor.kind='oauth';
  state.actor.scopes=['read:tasks'];
  state.actor.user_id='budget';
  for(let i=0;i<120;i++)assert.equal((await request(i%2?'/':'/tools/list',{},'tools/list')).status,200);
  for(const path of ['/','/tools/list']){
    const res=await request(path,{},'tools/list');
    assert.equal(res.status,429);
    assert.ok(res.headers.get('retry-after'));
  }
  records.clear();
  assert.equal((await request('/',input)).status,429);
  assert.equal([...records.values()][0]?.metadata.outcome,'throttled');
  for(const envelope of [{id:'missing',jsonrpc:'2.0'},{id:0,jsonrpc:'2.0',method:'no_such_method'}]){
    const res=await routes.request('/',{method:'POST',headers,body:JSON.stringify(envelope)});
    assert.equal(res.status,429);
    const wire=await res.json() as any;
    assert.equal(wire.id,envelope.id);
    assert.equal(wire.error.code,-32000);
    assert.equal(wire.error.data.status,429);
    assert.equal(wire.error.data.code,'RATE_LIMITED');
  }
  for(const path of ['/','/tools/call']){
    const malformed=await request(path,{arguments:null});
    assert.equal(malformed.status,429);
    assert.ok(malformed.headers.has('retry-after'));
  }
  for(const [path,body] of [['/','{'],['/','{}'],['/','[]'],['/','{"jsonrpc":"2.0","id":1,"method":"no_such_method"}'],['/tools/call','{']] as const){
    const rejected=await routes.request(path,{method:'POST',headers,body});
    assert.equal(rejected.status,429,body);
    assert.ok(rejected.headers.has('retry-after'));
  }
  assert.equal((await routes.request('/',{method:'POST',headers:{...headers,'content-type':'text/plain'},body:'{}'})).status,429);
  // Stay in the throttled window. Allow the bounded queue to deliver deferred entries.
  const chunk=new Uint8Array(1024*1024);
  for(const path of ['/','/tools/call','/tools/list']){
    const stream=new ReadableStream({start(controller){
      for(let i=0;i<33;i++)controller.enqueue(chunk);
      controller.close();
    }});
    records.clear();
    const response=await routes.request(path,{method:'POST',headers:{...headers,'content-length':'1'},body:stream,duplex:'half'} as RequestInit);
    assert.equal(response.status,413,path);
    for(let i=0;i<30&&![...records.values()].some(row=>row.metadata.outcome==='refused');i++)await new Promise(resolve=>setTimeout(resolve,100));
    assert.equal([...records.values()].filter(row=>row.metadata.outcome==='refused').length,1);
    const exact=[...records.values()].filter(row=>row.metadata.outcome!=='throttled');
    assert.equal(exact.length,1);
    assert.equal(exact[0].metadata.surface,path==='/'?'jsonrpc':'legacy');
    assert.equal(exact[0].metadata.request_id,exact[0].id);
    assert.equal(exact[0].metadata.tool_name,path==='/tools/list'?'tools/list':'unknown');
  }
  state.actor.kind='agent';
  state.actor.gateway_employees.push({...state.actor.gateway_employees[0]!,employee_id:'second'});
  for(const path of ['/','/tools/list','/tools/call']){
    records.clear();
    const response=await request(path,path==='/tools/call'?input:{},path==='/tools/call'?'tools/call':'tools/list');
    assert.equal(response.status,403);
    assert.equal(records.size,2);
    assert.ok([...records.values()].every(record=>record.metadata.outcome==='refused'));
  }
  for(const path of ['/','/tools/call'])for(const params of [input,{name:'send_message',arguments:{}}]){
    records.clear();
    assert.equal((await request(path,params)).status,403);
    assert.equal(records.size,2);
    assert.ok([...records.values()].every(entry=>entry.tool_name===params.name&&entry.metadata.outcome==='refused'));
  }
  const pair=state.actor.gateway_employees;
  state.actor.gateway_employees=Array.from({length:33},(_,i)=>({...pair[0]!,employee_id:'employee-'+i}));
  records.clear();
  for(const path of ['/','/tools/call']){
    assert.equal((await request(path,input)).status,403);
    assert.equal(records.size,0,'an excessive credential never expands into partial records');
  }
  for(let i=0;i<20;i++){
    const reply=await request(i%2?'/':'/tools/call',input);
    if(reply.status===429){assert.ok(reply.headers.has('retry-after'));break;}
    assert.equal(reply.status,403);
    assert.ok(i<19,'ambiguous credential work must consume the shared item budget');
  }
  state.actor.gateway_employees=pair;
  state.actor.gateway_employees.pop();
  state.actor.gateway_employees=[];
  state.actor.token_id='empty';
  for(let i=0;i<120;i++)assert.equal((await request(i%2?'/':'/tools/call',input)).status,403);
  for(const path of ['/','/tools/call']){
    const reply=await request(path,input);
    assert.equal(reply.status,429);
    assert.ok(reply.headers.has('retry-after'));
  }
  state.actor.gateway_employees=pair;
  state.actor.token_id='stable';
  state.actor.kind='oauth';
  state.actor.user_id='recovery';
  records.clear();
  state.failures=2;
  await request('/tools/call',{name:'task_get',arguments:{}});
  await request('/tools/call',{name:'task_get',arguments:{}});
  assert.equal(records.size,1,'a request never drains the retry queue');
  await new Promise(resolve=>setTimeout(resolve,1300));
  assert.equal(records.size,2);
  records.clear();
  state.actor.kind='agent';
  state.failures=3;
  const invalid=await request('/tools/call',{arguments:null});
  assert.equal(invalid.status,400);
  assert.equal(records.size,0);
  await new Promise(resolve=>setTimeout(resolve,3400));
  assert.equal(records.size,1,'recovery continues without another request');
  state.actor.kind='oauth';
  state.actor.scopes=['write:calendar'];
  for(const path of ['/','/tools/call'])for(const key of [undefined,'retry']){
    const answer=await request(path,{name:'calendar_event_cancel',arguments:{event_id:'bad\0id',idempotency_key:key}});
    const wire=await answer.text();
    assert.match(wire,/No cancellation was attempted/);
    assert.doesNotMatch(wire,/bad|UNKNOWN_COMPLETION/);
  }
  // One offline record fills the test queue. Further failures cannot mask responses.
  state.failures=100;
  state.actor.user_id='saturation';
  for(let i=0;i<2;i++)assert.equal((await request('/tools/call',{arguments:null})).status,400);
  state.actor.user_id='budget';
  for(const path of ['/','/tools/call']){
    const saturated=await request(path,{arguments:null});
    assert.equal(saturated.status,429);
    assert.ok(saturated.headers.has('retry-after'));
  }
});

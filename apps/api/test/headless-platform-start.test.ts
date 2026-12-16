import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Hono } from 'hono';
import { EventEmitter } from 'node:events';

test('registered delivery survives error or close alone and waits for the handler',async()=>{
  const {observeMcpResponse,responseHook,drainResponseWork}=await import('../src/lib/headless-platform-request.js');
  for(const event of ['error','close'])for(const early of [true,false]){
    const app=new Hono(),outgoing=new EventEmitter();
    let count=0,release!:()=>void,registered!:()=>void;
    const barrier=new Promise<void>(resolve=>{release=resolve;});
    const ready=new Promise<void>(resolve=>{registered=resolve;});
    app.use('*',observeMcpResponse);
    app.post('/',async c=>{
      responseHook(c)!(async()=>{count++;});
      registered();
      await barrier;
      return c.text('done');
    });
    const response=app.request('/',{method:'POST'},{outgoing});
    await ready;
    if(!early){release();await response;}
    outgoing.emit(event,Error('disconnected'));
    await delay(0);
    assert.equal(count,early?0:1);
    release();
    await response;
    await drainResponseWork();
    assert.equal(count,1);
    assert.deepEqual(outgoing.eventNames(),[]);
  }
});

test('bounded response ownership includes registration waits and disconnected handlers',async()=>{
  const {observeMcpResponse,responseHook,drainResponseWork}=await import('../src/lib/headless-platform-request.js');
  const app=new Hono();
  app.use('*',observeMcpResponse);
  let release!:()=>void;
  const barrier=new Promise<void>(resolve=>{release=resolve;});
  let registered=0,finished=0,drained=false;
  app.post('/',async c=>{
    const hook=responseHook(c);
    if(!hook)return c.text('inline');
    registered++;
    await barrier;
    hook(async()=>{finished++;});
    return c.text('done');
  });
  assert.equal(await (await app.request('/',{method:'POST'})).text(),'inline');
  const responses=Array.from({length:128},()=>app.request('/',{method:'POST'},{outgoing:Object.assign(new EventEmitter(),{destroyed:true})}));
  assert.equal(registered,128);
  const draining=drainResponseWork().then(()=>{drained=true;});
  assert.equal(await (await app.request('/',{method:'POST'},{outgoing:new EventEmitter()})).text(),'inline');
  assert.equal(drained,false);
  assert.equal(finished,0);
  release();
  await Promise.all(responses);
  await draining;
  assert.equal(finished,128);
});

test('both transports include work before authentication and ignore spoofed request times', async t => {
  const hook = registerHooks({resolve(specifier,ctx,next) {
    if (!ctx.parentURL?.endsWith('/routes/mcp-server-v1.ts')) return next(specifier,ctx);
    const stub = specifier === '../lib/mcp-token.js' ? `
      export async function resolveMcpPrincipal() {
        await new Promise(resolve => setTimeout(resolve, 20));
        return {kind:'human',org_id:'o',user_id:'u',role:'member',scopes:['read:tasks'],token_id:'t',requestStartedAtMs:-1,afterResponse:()=>{throw Error('spoof')}};
      }` : specifier === '../lib/db.js' ? `
      export const db = {execute:async()=>{},insert:()=>({values:()=>({onConflictDoNothing:async()=>{}})})};` : '';
    if (!stub) return next(specifier,ctx);
    const real = new URL(specifier.replace(/\.js$/,'.ts'),ctx.parentURL).href;
    return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent('export * from '+JSON.stringify(real)+';'+stub)};
  }});
  t.after(()=>hook.deregister());
  const { captureRequestStart, timeRequestGate, drainResponseWork } = await import('../src/lib/headless-platform-request.js');
  const { installRequestGate } = await import('../src/middleware/request-gate.js');
  const { mcpServerV1Routes } = await import('../src/routes/mcp-server-v1.js');
  const { HUMAN_TOOLS } = await import('../src/lib/mcp-tools/human.js');
  const original = HUMAN_TOOLS.task_get!;
  t.after(()=>{ HUMAN_TOOLS.task_get = original; });
  let start = -1, checkpoint = -1, handler = -1, deliveries = 0, completed = 0;
  HUMAN_TOOLS.task_get = async (_,ctx) => {
    handler = performance.now();
    start = ctx.requestStartedAtMs ?? -1;
    assert.ok(ctx.afterResponse);
    const count=deliveries;
    ctx.afterResponse(async()=>{
      deliveries++;
      await delay(5);
      completed++;
      throw Error('private callback failure');
    });
    assert.throws(()=>ctx.afterResponse!(async()=>{}));
    await delay(5);
    assert.equal(deliveries,count,'early close cannot deliver inside the handler');
    return {isError:true,content:[{type:'text',text:'This attempt made no change. Retry with the same input and reuse the key if supplied.'}],
      structuredContent:{code:'ATTEMPT_NOT_APPLIED',retryable:true}};
  };
  const source = readFileSync(new URL('../src/index.ts',import.meta.url),'utf8');
  assert.match(source,/const app = new Hono\(\);\s*app\.use\('\*', captureRequestStart\);/);
  assert.ok(source.indexOf('timeRequestGate(app);') > source.indexOf('installRequestGate(app,'));
  const app = new Hono();
  app.use('*', captureRequestStart);
  const other=new Hono();
  other.use('*',captureRequestStart);
  other.get('/ordinary',c=>c.text('ok'));
  timeRequestGate(other);
  const ordinary=new EventEmitter();
  assert.equal((await other.request('/ordinary',{}, {outgoing:ordinary})).status,200);
  assert.equal(ordinary.eventNames().length,0);
  app.use('*', async (c,next) => {
    await delay(20);
    await c.req.raw.clone().text();
    await next();
  });
  app.route('/api/mcp/v1',mcpServerV1Routes);
  installRequestGate(app,{isPublic:()=>false,authenticate:async()=>{
    checkpoint = performance.now();
    await delay(20);
    return {ok:true};
  }});
  timeRequestGate(app);
  for (const path of ['/','/tools/call']) {
    const params = {name:'task_get',arguments:{requestStartedAtMs:-2,afterResponse:'spoof'}};
    const outgoing=new EventEmitter();
    const count=deliveries;
    const before = performance.now();
    const pending = app.request('/api/mcp/v1'+(path==='/'?'':path),{method:'POST',
      headers:{authorization:'Bearer fixture','content-type':'application/json','requestStartedAtMs':'-3'},
      body:JSON.stringify({requestStartedAtMs:-4,...(path==='/'?{jsonrpc:'2.0',id:1,method:'tools/call',params}:params)})},{outgoing});
    if(path!=='/'){
      Object.assign(outgoing,{destroyed:true});
      outgoing.emit('close');
    }
    const response=await pending;
    const wire=await response.text();
    assert.ok(Buffer.byteLength(wire)<=1500);
    const body=JSON.parse(wire);
    assert.deepEqual((body.result??body).structuredContent,{code:'ATTEMPT_NOT_APPLIED',retryable:true});
    if(path==='/')assert.equal(deliveries,count);
    outgoing.emit('finish');
    outgoing.emit('close');
    await drainResponseWork();
    assert.equal(deliveries,count+1);
    assert.equal(completed,count+1);
    assert.equal(outgoing.listenerCount('close')+outgoing.listenerCount('finish'),0);
    assert.equal(response.status,200);
    assert.ok(start>=before && start<=checkpoint, path);
    assert.ok(handler-start>=55, path);
    const bare=new Hono();
    const dispatch=mcpServerV1Routes.routes.find(route=>route.path===path&&route.method==='POST');
    assert.ok(dispatch);
    bare.post(path,dispatch.handler);
    const previous=handler;
    const refused=await bare.request(path,{method:'POST',
      headers:{authorization:'Bearer fixture','content-type':'application/json'},
      body:JSON.stringify(path==='/'?{jsonrpc:'2.0',id:1,method:'tools/call',params}:params)});
    const rejected=await refused.json() as any;
    assert.equal((rejected.result??rejected).structuredContent.code,'ATTEMPT_NOT_APPLIED');
    assert.equal(handler,previous);
  }
});

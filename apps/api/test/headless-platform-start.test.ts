import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Hono } from 'hono';

test('both transports include work before authentication and ignore spoofed request times', async t => {
  const hook = registerHooks({resolve(specifier,ctx,next) {
    if (!ctx.parentURL?.endsWith('/routes/mcp-server-v1.ts')) return next(specifier,ctx);
    const stub = specifier === '../lib/mcp-token.js' ? `
      export async function resolveMcpPrincipal() {
        await new Promise(resolve => setTimeout(resolve, 20));
        return {kind:'human',org_id:'o',user_id:'u',role:'member',scopes:['read:tasks'],token_id:'t',requestStartedAtMs:-1};
      }` : specifier === '../lib/db.js' ? `
      export const db = {execute:async()=>{},insert:()=>({values:()=>({onConflictDoNothing:async()=>{}})})};` : '';
    if (!stub) return next(specifier,ctx);
    const real = new URL(specifier.replace(/\.js$/,'.ts'),ctx.parentURL).href;
    return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent('export * from '+JSON.stringify(real)+';'+stub)};
  }});
  t.after(()=>hook.deregister());
  const { captureRequestStart, timeRequestGate } = await import('../src/lib/headless-platform-request.js');
  const { installRequestGate } = await import('../src/middleware/request-gate.js');
  const { mcpServerV1Routes } = await import('../src/routes/mcp-server-v1.js');
  const { HUMAN_TOOLS } = await import('../src/lib/mcp-tools/human.js');
  const original = HUMAN_TOOLS.task_get!;
  t.after(()=>{ HUMAN_TOOLS.task_get = original; });
  let start = -1, checkpoint = -1, handler = -1;
  HUMAN_TOOLS.task_get = async (_,ctx) => {
    handler = performance.now();
    start = ctx.requestStartedAtMs ?? -1;
    return {content:[{type:'text',text:'ok'}]};
  };
  const source = readFileSync(new URL('../src/index.ts',import.meta.url),'utf8');
  assert.match(source,/const app = new Hono\(\);\s*app\.use\('\*', captureRequestStart\);/);
  assert.ok(source.indexOf('timeRequestGate(app);') > source.indexOf('installRequestGate(app,'));
  const app = new Hono();
  app.use('*', captureRequestStart);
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
    const params = {name:'task_get',arguments:{requestStartedAtMs:-2}};
    const before = performance.now();
    const response = await app.request('/api/mcp/v1'+(path==='/'?'':path),{method:'POST',
      headers:{authorization:'Bearer fixture','content-type':'application/json','requestStartedAtMs':'-3'},
      body:JSON.stringify({requestStartedAtMs:-4,...(path==='/'?{jsonrpc:'2.0',id:1,method:'tools/call',params}:params)})});
    assert.equal(response.status,200);
    assert.ok(start>=before && start<=checkpoint, path);
    assert.ok(handler-start>=55, path);
  }
});

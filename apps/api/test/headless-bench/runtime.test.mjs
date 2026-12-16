import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// Exercise the actual fixture and permission functions without a database.
import { rows } from './runtime-stubs.mjs';
const url = new URL('./runtime-stubs.mjs',import.meta.url).href;
const hooks = registerHooks({resolve(name,ctx,next){
  if (ctx.parentURL?.match(/headless-bench\/(fixture|access)\.mjs$/) &&
      (name.startsWith('@deft/db/') || name.endsWith('.ts'))) return {shortCircuit:true,url};
  return next(name,ctx);
}});
const {employee,historical} = await import('./fixture.mjs');
const {verifyAccess} = await import('./access.mjs');
hooks.deregister();
const ids = {org_id:'org',user_id:'viewer',role:'member'};
test('first class and historical employees retain the fixture creator',async()=>{
  assert.equal(await employee(ids),'issued');
  const tokens = await historical(ids);
  assert.deepEqual(Object.keys(tokens),['gateway','gatewayOAuth']);
  const employees = rows.filter(r=>r.table==='employees');
  assert.equal(employees.length,3);
  assert.ok(employees.every(r=>r.data.created_by===ids.user_id && r.data.org_id===ids.org_id));
  assert.deepEqual(employees.map(r=>!!r.data.mcp_token_hash),[false,true,true]);
});

test('record hidden, write and module results for every role',async()=>{
  for (const role of ['member','guest','admin']) {
    const fetch = async req=>{
      const {params:{name}} = await req.json();
      const rpc={jsonrpc:'2.0',id:1};
      if(name==='task_create') return Response.json({...rpc,error:{code:-32002,
        message:'Missing MCP scope: write:tasks',data:{status:403,code:'insufficient_scope'}}},{status:403});
      const text=name==='task_get'?'task_get: task not found':role==='guest'?
        JSON.stringify({error:'App not found',code:'MODULE_NOT_FOUND'}):
        JSON.stringify({id:'id',resource_id:'module_record:id',data:{name:'Sample vendor'}});
      return Response.json({...rpc,result:{content:[{type:'text',text}],isError:name==='task_get'||role==='guest'}});
    };
    const app={fetch,request:(url,init)=>fetch(new Request(url,init))};
    const saved=[],calls=[];
    await verifyAccess(app,{...ids,role},{legacy:'a',read:'b',moduleViewer:'c'},p=>saved.push(p),(name,work)=>{calls.push(name);return work()});
    assert.deepEqual(calls,['hidden','write','module']);
    assert.deepEqual(saved.map(p=>p.probe),['hidden','write','module']);
  }
});

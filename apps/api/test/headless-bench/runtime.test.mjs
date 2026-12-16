import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// Exercise the actual fixture and permission functions without a database.
const stub = `
  export const rows = [];
  export const db = {
    insert:table=>({values:data=>rows.push({table,data})}),
    select:()=>({from:()=>({where:async()=>[]})}),
  };
  export const users='users', orgMembers='members', agentEmployees='employees';
  export const projects={},tasks={},documents={},drives={},driveMembers={},appResourceProjections={};
  export const issueEmployeeToken=()=> 'issued', randomToken=prefix=>prefix+'_fixture';
  export const humanModuleActor=value=>value, installModuleFromManifest=()=>({}), updateModuleInstallation=()=>{};
  const record={id:'id',resource_id:'module_record:id',data:{name:'Sample vendor'}};
  export const createModuleRecord=()=>({record});
  export async function getModuleRecord(actor){
    if(actor.role==='guest') throw Object.assign(Error(),{code:'MODULE_NOT_FOUND',status:404});
    return record;
  }
  export const getAppRunRuntime=0,shutdownAppRunRuntime=0,createWebSession=0,issuePersonalMcpToken=0,
    appPrivateMcpRoutes=0,createReviewedResourceSyncFixture=0,REMOTE_MCP_DEFAULT_READ_SCOPES=[],visibleTaskCondition=0;
`;
const url = 'data:text/javascript,'+encodeURIComponent(stub);
const hooks = registerHooks({resolve(name,ctx,next){
  if (ctx.parentURL?.match(/headless-bench\/(fixture|access)\.mjs$/) &&
      (name.startsWith('@deft/db/') || name.endsWith('.ts'))) return {shortCircuit:true,url};
  return next(name,ctx);
}});
const {employee,historical} = await import('./fixture.mjs');
const {verifyAccess} = await import('./access.mjs');
const {rows} = await import(url);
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
    const saved=[];
    await verifyAccess(app,{...ids,role},{legacy:'a',read:'b',moduleViewer:'c'},p=>saved.push(p));
    assert.deepEqual(saved.map(p=>p.probe),['hidden','write','module']);
  }
});

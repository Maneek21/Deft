import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import test from 'node:test';
import {Hono} from 'hono';
import {textResult} from '../src/lib/mcp-tools/types.js';

test('personal catalog, descriptions and Hermes agree without changing employee tools',async t=>{
  const actor={kind:'oauth',role:'member',user_id:'user',org_id:'org',token_id:'token',client_id:'client',
    grant_id:'grant',scopes:['read:workspace','write:workspace','read:tasks','write:tasks']};
  Object.assign(globalThis,{guidanceActor:actor});
  const hook=registerHooks({resolve(s,c,next){
    if(!c.parentURL?.endsWith('/routes/mcp-server-v1.ts'))return next(s,c);
    const stub=s==='../lib/db.js'?'export const db={insert:()=>({values:()=>({onConflictDoNothing:async()=>{}})})}':
      s==='../lib/mcp-token.js'?'export const resolveMcpPrincipal=async()=>globalThis.guidanceActor':'';
    if(!stub)return next(s,c);
    const real=new URL(s.replace(/\.js$/,'.ts'),c.parentURL).href;
    return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent('export * from '+JSON.stringify(real)+';'+stub)};
  }});
  t.after(()=>{hook.deregister();Reflect.deleteProperty(globalThis,'guidanceActor');});
  const {mcpServerV1Routes:routes,presentMcpToolResult,HERMES_MCP_ENDPOINT_PATH:hermes}=await import('../src/routes/mcp-server-v1.js');
  const {HUMAN_TOOLS,buildHumanToolSchemas}=await import('../src/lib/mcp-tools/human.js');
  const {toolSchemas}=await import('../src/lib/mcp-tools/index.js');
  const original=JSON.stringify(toolSchemas);
  const personal=buildHumanToolSchemas(toolSchemas as unknown as Record<string,unknown>[]);
  const {compactSchema}=await import('../src/lib/headless-platform-catalog.js');
  const independent = [
    'agent_employee_update_state', 'calendar_event_create', 'calendar_event_update', 'calendar_event_cancel',
    'wiki_upsert', 'project_create', 'project_update', 'project_archive', 'attention_acknowledge', 'attention_snooze',
    'attention_resolve', 'inbox_mark_read', 'inbox_mark_all_read', 'approval_approve', 'approval_reject', 'memory_write',
  ];
  for (const name of [...independent, 'native_mentions_publish', 'app_action_batch_cancel']) {
    const raw = personal.find(tool => tool.name === name)!;
    assert.ok(raw, name);
    for (const schema of [raw, compactSchema(raw, false), compactSchema(raw, false, true)]) {
      const input = schema.inputSchema as { properties: Record<string,unknown>; required?: string[] };
      assert.equal(Object.hasOwn(input.properties, 'idempotency_key'), false, name);
      assert.ok(!input.required?.includes('idempotency_key'), name);
      assert.doesNotMatch(String(schema.description), /idempotency_key|keeps better receipts/, name);
    }
    if (independent.includes(name)) {
      assert.ok(String(raw.description).includes('Unkeyed calls run independently. Check state before retrying.'), name);
    } else {
      assert.ok(String(raw.description).includes(name === 'native_mentions_publish'
        ? 'Repeat publication is idempotent.' : 'Repeating cancellation is safe'), name);
    }
  }
  const names=['document_edit','sheet_write_cells','document_comment'];
  const copy='This tool is not available yet.';
  const unavailable=textResult({code:'TOOL_UNAVAILABLE',error:copy},true);
  const unrelated=textResult({code:'OTHER',error:'unrelated'},true);
  const failures:string[]=[];
  function expect(ok:boolean,label:string){if(!ok)failures.push(label);}
  const aligned = {
    document_create:'Create a private document from Markdown or a spreadsheet with columns and initial_rows. Placement must be visible only to you, including My drive by default. Review sharing in Deft. Use 1 to 128 letters, digits or ._:- for idempotency_key. Unverified keys return UNKNOWN_COMPLETION. Check the original result before retrying.',
    note_create:'Deprecated: use document_create. Create a private Drive document. Review sharing in Deft.',
    note_update:'Deprecated: use the Deft app. Change a Drive document title, icon or pin. Edit content and sharing in Deft.',
    note_archive:'Deprecated: use the Deft app (move the document to the trash). Review and move the document to trash in Deft. This call cannot authorize deletion.',
  };
  const note=personal.find(tool=>tool.name==='note_create')!;
  expect((note.inputSchema as any).properties.visibility.description===
    'Defaults to private. org and space require review in Deft.','raw/visibility');
  for(const name of names){
    const raw=personal.find(item=>item.name===name)!;
    expect(raw.description===copy,'raw/'+name);
    expect(!/retry|reuse|work_item_id|force a review|shown in|applied in order/i.test(JSON.stringify(raw.inputSchema)),'fields/'+name);
    const input=raw.inputSchema as any;
    assert.ok(input.required.includes('idempotency_key'));
    assert.equal(input.properties.idempotency_key.type,'string');
    assert.equal(input.properties.idempotency_key.maxLength,name==='document_comment'?300:undefined);
    if(name==='sheet_write_cells'){
      const source=JSON.parse(original).find((row:any)=>row.name===name).inputSchema.properties.ops;
      assert.deepEqual(input.properties.ops.examples,source.examples);
      assert.deepEqual(input.properties.ops.items,source.items);
      assert.match(JSON.stringify(input.properties.ops.items),/spaces around it are ignored/);
    }
    const previous=HUMAN_TOOLS[name]!;
    if(process.env.PLATFORM_DOCS_OVERLAY!=='1')HUMAN_TOOLS[name]=async()=>unavailable;
    t.after(()=>{HUMAN_TOOLS[name]=previous;});
  }
  const previous=HUMAN_TOOLS.task_create!;
  HUMAN_TOOLS.task_create=async()=>unrelated;
  t.after(()=>{HUMAN_TOOLS.task_create=previous;});
  const app=new Hono().route(hermes,routes);
  for(const rpc of [false,true]){
    const send=async(method:string,params:unknown)=>{
      const res=await app.request(hermes+(rpc?'':'/'+method),{method:'POST',headers:{
        authorization:'Bearer fixture','content-type':'application/json'},
        body:JSON.stringify(rpc?{jsonrpc:'2.0',id:1,method,params}:params)});
      assert.equal(res.status,200);
      const body=await res.json() as any;
      return rpc?body.result:body;
    };
    const label=rpc?'rpc':'legacy';
    const {tools}=await send('tools/list',{});
    for(const name of names){
      expect(tools.find((row:any)=>row.name===name)?.description===copy,label+'/list/'+name);
      const answer=await send('tools/call',{name:'tool_describe',arguments:{query:name}});
      expect(answer.structuredContent?.data.matches[0]?.description===copy,label+'/describe/'+name);
      assert.deepEqual(await send('tools/call',{name,arguments:{}}),unavailable);
    }
    assert.deepEqual(await send('tools/call',{name:'task_create',arguments:{}}),unrelated);
    expect(tools.find((row:any)=>row.name==='task_bulk_update')?.description===
      'Update up to 50 tasks together. Clear due_date with null. Unkeyed calls run independently. Check state before retrying.',label+'/bulk');
    for(const [name,description] of Object.entries(aligned)){
      expect(tools.find((row:any)=>row.name===name)?.description===description,label+'/'+name);
    }
    const group=await send('tools/list',{_meta:{'deft/catalog':'group:tasks'}});
    expect(group.tools.find((row:any)=>row.name==='task_bulk_update')?.description===
      '50 tasks. null clears due_date. Unkeyed calls repeat. Check before retrying.',label+'/group');
    const previousScopes=actor.scopes;
    actor.scopes=['read:tasks','write:tasks'];
    const tasks=await send('tools/list',{});
    actor.scopes=previousScopes;
    expect(tasks.tools.find((row:any)=>row.name==='task_bulk_update')?.description===
      '50 tasks. null clears due_date. Unkeyed calls repeat. Check before retrying.',label+'/short');
  }
  for(const result of [unavailable,unrelated]){
    assert.equal(presentMcpToolResult(result,'canonical'),result);
    assert.equal(presentMcpToolResult(result,'hermes').structuredContent?.code,'DEFT_TOOL_FAILED');
  }
  assert.equal(JSON.stringify(toolSchemas),original);
  assert.deepEqual(failures,[]);
});

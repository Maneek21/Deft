import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import test from 'node:test';
import {callOutcome} from '../src/lib/headless-platform-policy.js';
import {textResult,type ToolResult} from '../src/lib/mcp-tools/types.js';

test('only exact personal Docs errors and explicit unkeyed uncertainty change recording on both transports',async t=>{
  const actor={kind:'human',org_id:'org',user_id:'u',token_id:'t',role:'member',scopes:['write:workspace','write:tasks']};
  const records:any[]=[];
  Object.assign(globalThis,{docsOutcomeFixture:{actor,records}});
  const hook=registerHooks({resolve(s,c,next){
    if(!c.parentURL?.endsWith('/routes/mcp-server-v1.ts'))return next(s,c);
    const stub=s==='../lib/db.js'?'export const db={insert:()=>({values:row=>({onConflictDoNothing:async()=>f.records.push(row.metadata)})})}':
      s==='../lib/mcp-token.js'?'export const resolveMcpPrincipal=async()=>f.actor':'';
    if(!stub)return next(s,c);
    const real=new URL(s.replace(/\.js$/,'.ts'),c.parentURL).href;
    return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent('export * from '+JSON.stringify(real)+';const f=globalThis.docsOutcomeFixture;'+stub)};
  }});
  t.after(()=>{hook.deregister();Reflect.deleteProperty(globalThis,'docsOutcomeFixture');});
  const {mcpServerV1Routes}=await import('../src/routes/mcp-server-v1.js');
  const {HUMAN_TOOLS}=await import('../src/lib/mcp-tools/human.js');
  const docs=['document_create','note_create','note_update','note_archive','document_edit','sheet_write_cells','document_comment'];
  const busy={code:'BUSY',error:'This attempt made no change. Retry with the same input and reuse the key if supplied.',retryable:true};
  const unknown={code:'UNKEYED_COMPLETION_UNKNOWN',error:'Verify the current state manually. Do not retry automatically.'};
  const errors=[busy,{code:'FORBIDDEN',error:'This connection cannot perform the requested action.'},
    {code:'VALIDATION_ERROR',error:'Check the request and retry key.'},
    {code:'UNKNOWN_COMPLETION',error:'Check the original receipt before trying again.'},unknown];
  const failures:string[]=[];
  for(const name of ['document_create','document_edit','document_comment','sheet_write_cells']){
    // The default employee path must ignore even byte-identical personal errors.
    const result=textResult({error:'title is required',code:'VALIDATION_ERROR'},true);
    assert.equal(callOutcome(name,result),'failed',name);
    for(const payload of errors)if(callOutcome(name,textResult(payload,true))!=='failed')failures.push('employee/'+name+'/'+payload.code);
  }
  for(const path of ['/','/tools/call']){
    actor.user_id=actor.token_id=path==='/'?'rpc':'legacy';
    const check=async(name:string,answer:ToolResult,expected:string)=>{
      const handler=HUMAN_TOOLS[name]!;
      assert.equal(typeof handler,'function');
      const before=records.length;
      HUMAN_TOOLS[name]=async()=>answer;
      try{
        const params={name,arguments:{}};
        const response=await mcpServerV1Routes.request(path,{method:'POST',headers:{authorization:'Bearer stub','content-type':'application/json'},
          body:JSON.stringify(path==='/'?{jsonrpc:'2.0',id:1,method:'tools/call',params}:params)});
        const body=await response.json() as any;
        assert.equal(response.status,200);
        assert.equal(JSON.stringify(body.result??body),JSON.stringify(answer));
        assert.equal(records.length,before+1);
        const actual=records.at(-1);
        assert.equal(actual.tool_name,name);
        assert.equal(actual.success,expected==='ok');
        if(actual.outcome!==expected)failures.push([actor.user_id,name,expected,actual.outcome].join('/'));
      }finally{HUMAN_TOOLS[name]=handler;}
    };
    for(const name of docs)for(const error of errors){
      await check(name,textResult(error,true),error.code.includes('UNKNOWN')?'uncertain':'refused');
    }
    await check('document_create',textResult({error:'title is required',code:'VALIDATION_ERROR'},true),'refused');
    for(const error of [{...busy,retryable:false},{...busy,extra:true},{code:'BUSY',error:busy.error},
      {...unknown,error:42},{...unknown,error:''},{...unknown,extra:true},{code:'UNKNOWN',error:'message'},[unknown],
      '{"code":"OTHER","code":"FORBIDDEN","error":"x"}','{broken']){
      await check('document_create',textResult(error,true),'failed');
    }
    await check('document_create',textResult(unknown),'ok');
    await check('task_create',textResult(unknown,true),'failed');
    await check('task_create',textResult(unknown.error,true),'failed');
    await check('task_create',textResult(unknown.code+': '+unknown.error,true),'failed');
    const structuredContent={code:unknown.code};
    await check('task_create',{...textResult(unknown.error,true),structuredContent},'uncertain');
    await check('task_create',{...textResult(unknown.error),structuredContent},'ok');
    await check('task_create',{...textResult(unknown.error,true),structuredContent:{...structuredContent,extra:true}},'failed');
  }
  for(const name of ['parcel_read','document_get','sheet_read_range','document_create_other']){
    for(const error of errors)assert.equal(callOutcome(name,textResult(error,true)),'failed');
  }
  assert.deepEqual(failures,[]);
});

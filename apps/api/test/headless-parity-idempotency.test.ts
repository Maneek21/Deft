import assert from 'node:assert/strict';
import {createHmac,randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import pg from 'pg';
import {db} from '../src/lib/db.js';
import {env} from '../src/lib/env.js';
import {guestReceiptIsSafe} from '../src/lib/headless-platform-policy.js';
import {mcpIntent} from '../src/lib/mcp-intent.js';
import type {LegacyResult} from '../src/lib/mcp-receipts-core.js';
import {wasReplayed,withIdempotency,writeScope} from '../src/lib/mcp-tools/human/idempotency.js';
import {errorResult,textResult,type ToolResult} from '../src/lib/mcp-tools/types.js';

const unknown = errorResult('UNKNOWN_COMPLETION: Check the original receipt before trying again.');
const payload = {task_id:'task',status:'done'};
const operation = 'task_transition';

// Use the production transaction, credential queries and receipt decoder. Only the driver is a double.
function fixture(t:TestContext,role:'member'|'guest') {
  const ctx={org_id:'org',user_id:'actor',role,scopes:['write:tasks'],principal_kind:'human' as const,token_id:randomUUID()};
  const trace:string[]=[];
  const outside=t.mock.method(pg.Pool.prototype,'query',async()=>{throw Error('Unexpected nontransactional query');});
  t.after(()=>{assert.equal(outside.mock.callCount(),0);});
  const client={
    release(){},
    async query({text}:{text:string},values:unknown[]=[]){
      if(text.includes('pg_try_advisory')) {trace.push('lock');return {rows:[{acquired:true}]};}
      if(text.includes('from "org_members"') && text.includes('is_active') && text.includes('for share')
          && values.includes(ctx.user_id) && values.includes(ctx.org_id)){
        trace.push('member');return {rows:[[role]]};
      }
      if(text.includes('from "mcp_tokens"') && text.includes('revoked_at" is null') && text.includes('for share')
          && values.includes(ctx.token_id) && values.includes(ctx.user_id) && values.includes(ctx.org_id)){
        trace.push('token');return {rows:[[ctx.scopes]]};
      }
      if(text.includes('from "native_create_requests"')) {trace.push('lookup');return {rows:[]};}
      if(text.startsWith('insert into "native_create_requests"')) {trace.push('save');return {rows:[]};}
      trace.push(text);
      if(!['begin','commit','rollback'].includes(text)) throw Error('Unexpected SQL');
      return {rows:[]};
    },
  };
  Object.defineProperty(db.$client,'connect',{configurable:true,value:async()=>client});
  t.after(()=>{Reflect.deleteProperty(db.$client,'connect');});
  return {ctx,trace};
}

const reads=['begin','lock','member','token','lookup'];
for(const role of ['member','guest'] as const){
  test('missing adapter or undecodable history cannot execute or project for '+role,async t=>{
    const {ctx,trace}=fixture(t,role);
    const execute=t.mock.fn(async()=>textResult({success:true}));
    const replay=t.mock.fn(async()=>textResult({success:true}));
    const args={...payload,idempotency_key:'retry'};
    assert.deepEqual(await withIdempotency(operation,args,ctx,execute,{replay}),unknown);
    assert.deepEqual(trace.splice(0),[...reads,'rollback']);
    const cases=[null,{}, {result:null},{result:'Unreadable'},{result:{content:{}}},
      {result:{content:[null]}},{result:{content:[{type:'text',text:42}]}}];
    for(const metadata of cases){
      const result=await withIdempotency(operation,args,ctx,execute,{replay,transaction:{
        authorize:async()=>true,
        compatibility:async()=>{trace.push('proof');return metadata as unknown as LegacyResult;},
        effect:async()=>{await execute();return 'unexpected';},project:replay,
      }});
      assert.deepEqual(result,unknown);
      assert.equal(wasReplayed(result),false);
      assert.deepEqual(trace.splice(0),[...reads,'proof','rollback']);
    }
    assert.equal(execute.mock.callCount(),0);
    assert.equal(replay.mock.callCount(),0);
    // Omitting a key deliberately bypasses prior history, including malformed rows.
    for(let n=0;n<cases.length;n++){
      assert.deepEqual(await withIdempotency(operation,{...payload,idempotency_key:undefined},ctx,execute,{replay}),
        textResult({success:true}));
    }
    assert.equal(execute.mock.callCount(),cases.length);
    assert.equal(replay.mock.callCount(),0);
    assert.deepEqual(trace,[]);
  });

  test('only verified compatibility proof permits live projection for '+role,async t=>{
    const {ctx,trace}=fixture(t,role);
    const block={type:'text' as const,text:'Stored text'};
    const invalid=[
      {content:[block]}, ...[undefined,null,0,1,'false','true',{},[]].map(isError=>({content:[block],isError})),
      {content:[],isError:false}, {content:[],isError:true}, {isError:true},
      {content:[null],isError:false}, {content:[block,{type:'text',text:12}],isError:true},
      {content:[{type:'image',text:'x'}],isError:false}, {content:new Array(1),isError:false},
      Object.assign(Object.create({isError:false}),{content:[block]}),
      {content:[Object.create(block)],isError:false},
    ];
    const execute=t.mock.fn(async()=>textResult({unexpected:true}));
    const replay=t.mock.fn(async()=>textResult('unexpected historical text'));
    let live:ToolResult;
    const project=t.mock.fn(async (id:string)=>{trace.push('project');assert.equal(id,'task');return live;});
    const call=(key:string,proof:unknown)=>withIdempotency(operation,{...payload,idempotency_key:key},ctx,execute,{
      replay,transaction:{
        authorize:async()=>true,compatibility:async()=>{trace.push('proof');return proof as LegacyResult;},
        effect:async()=>{await execute();return 'unexpected';},project:async(_tx,id)=>project(id),
      },
    });
    const reject=async(proof:unknown)=>{
      assert.deepEqual(await call('test',proof),unknown);
      assert.deepEqual(trace.splice(0),[...reads,'proof','rollback']);
    };
    for(const result of invalid) await reject({result});
    const receipt=(key:string)=>({...mcpIntent(
      createHmac('sha256',env.JWT_SECRET).update('workspace-receipts-v1').digest(),
      writeScope(operation,key,ctx),payload),resource_id:'task'});
    const valid=receipt('test');
    for(const change of [{org_id:'other'},{user_id:'other'},{operation:'other'},{id:'0'.repeat(64)},
      {resource_id:''},{request_hash:'invalid'},{result:{content:[block],isError:false}}]){
      await reject({status:'found',receipt:{...valid,...change}});
    }
    assert.equal(project.mock.callCount(),0);
    for(const isError of [false,true]){
      const key='verified-'+isError;
      const stored={content:[block,{type:'text' as const,text:''}],isError};
      await reject({result:stored});
      live=role==='guest'?textResult({status:'already_completed',replayed:true})
        :{content:[{type:'text',text:'Current view'},{type:'text',text:''}],isError};
      const reply=await call(key,{status:'found',receipt:receipt(key)});
      assert.deepEqual(trace.splice(0),[...reads,'proof','save','project','commit']);
      assert.deepEqual(reply,live);
      assert.equal(wasReplayed(reply),true);
      assert.doesNotMatch(JSON.stringify(reply),/Stored text/);
      if(role==='guest'){
        assert.equal(guestReceiptIsSafe(reply,wasReplayed(reply)),true);
        assert.equal(guestReceiptIsSafe({...reply},false),false);
        assert.equal(guestReceiptIsSafe({...reply,content:[...reply.content,block]},true),false);
      }
    }
    assert.equal(project.mock.callCount(),2);
    assert.equal(replay.mock.callCount(),0);
    assert.equal(execute.mock.callCount(),0);
  });
}

test('credentialless keyed task_transition cannot enter receipt handling',async t=>{
  const {ctx,trace}=fixture(t,'member');
  const execute=t.mock.fn(async()=>textResult('unexpected'));
  const reply=await withIdempotency(operation,{...payload,idempotency_key:'retry'},
    {...ctx,token_id:undefined},execute,{replay:execute});
  assert.deepEqual(reply,errorResult('FORBIDDEN: This connection cannot perform the requested action.'));
  assert.deepEqual(trace,[]);
  assert.equal(execute.mock.callCount(),0);
});

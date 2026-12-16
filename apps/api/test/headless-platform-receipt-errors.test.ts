import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {z} from 'zod';
import {McpAuthError} from '../src/lib/mcp-token.js';
import {McpWriteError} from '../src/lib/mcp-intent.js';
import {textResult} from '../src/lib/mcp-tools/types.js';

test('credential challenges, validated refusal and indeterminate completion stay distinct',async t=>{
  const fixture={fault:undefined as unknown, payload:undefined as unknown};
  Object.assign(globalThis,{receiptFixture:fixture});
  const hook=registerHooks({resolve(specifier,ctx,next){
    if(!ctx.parentURL?.endsWith('/human/idempotency.ts')||specifier!=='../../mcp-receipts.js')return next(specifier,ctx);
    return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(`
      export async function runMcpWrite(options){
        const f=globalThis.receiptFixture;
        f.payload=options.payload;
        throw f.fault;
      }`)};
  }});
  t.after(()=>{hook.deregister();Reflect.deleteProperty(globalThis,'receiptFixture');});
  const {withIdempotency}=await import('../src/lib/mcp-tools/human/idempotency.js');
  const ctx={org_id:'org',user_id:'user',role:'member' as const,principal_kind:'human' as const,token_id:'p',scopes:['write:tasks']};
  const run=()=>withIdempotency('task_update',{idempotency_key:'same',task_id:'a'},ctx,async()=>textResult('wrong'),{bind:'decision-a'});
  fixture.fault=new McpAuthError(403,'insufficient_scope','Missing scope','write:tasks');
  await assert.rejects(run,error=>error===fixture.fault);
  assert.deepEqual(fixture.payload,{target:'decision-a',input:{task_id:'a'}});
  for(const [error,code] of [[z.string().safeParse(42).error,'VALIDATION_ERROR'],
    [new McpWriteError('FORBIDDEN'),'FORBIDDEN'],[new Error('SELECT private_data'),'UNKNOWN_COMPLETION'],
    [new McpWriteError('UNKNOWN_COMPLETION'),'UNKNOWN_COMPLETION']] as const){
    fixture.fault=error;
    const result=await run();
    assert.equal(result.isError,true);
    assert.ok(result.content[0]?.text.startsWith(code+':'));
    assert.doesNotMatch(JSON.stringify(result),/SELECT|private_data/);
  }
});

import assert from 'node:assert/strict';
import {test} from 'node:test';
import pg from 'pg';
import {withIdempotency} from '../src/lib/mcp-tools/human/idempotency.js';
import {errorResult, textResult} from '../src/lib/mcp-tools/types.js';

for (const role of ['member', 'guest'] as const) {
  test('undecodable matching receipt never executes or becomes guest success for ' + role, async t => {
    const ctx = {org_id:'org', user_id:'actor', token_id:'token', role, scopes:['write:tasks']};
    let metadata: unknown;
    let lookups = 0, executions = 0, inserts = 0, projections = 0;
    t.mock.method(pg.Pool.prototype, 'query', async (q: {text:string}) => {
      if (q.text.startsWith('insert')) { inserts++; return {rows:[]}; }
      if (q.text.includes('client_id')) { lookups++; return {rows:[[metadata]]}; }
      if (q.text.includes('from "users"')) return {rows:[[role,'human',false]]};
      assert.fail('Unexpected query');
    });
    const execute = async () => { executions++; return textResult({success:true}); };
    const replay = async () => { projections++; return textResult({success:true}); };
    const cases = [null, {}, {result:null}, {result:'Unreadable'}, {result:{content:{}}},
      {result:{content:[null]}}, {result:{content:[{type:'text',text:42}]}}];
    for (metadata of cases) {
      for (const idempotency_key of ['retry', undefined]) {
        const reply = await withIdempotency('task_transition', {task_id:'task',status:'done',idempotency_key},
          ctx, execute, {replay});
        assert.deepEqual(reply, errorResult('Check the original receipt before trying again.'));
      }
    }
    assert.deepEqual([lookups,executions,inserts,projections], [cases.length * 2,0,0,0]);
  });
}

for (const role of ['member','guest'] as const) {
  test('only boolean flags and a nonempty list of text blocks decode for ' + role, async t => {
    const ctx = {org_id:'org',user_id:'actor',role,scopes:['write:tasks']};
    const block = {type:'text',text:'Stored text'};
    let result: unknown;
    t.mock.method(pg.Pool.prototype,'query',async (q:{text:string}) => {
      if (q.text.startsWith('select') && q.text.includes('client_id')) return {rows:[[{result}]]};
      if (q.text.includes('from "users"')) return {rows:[[role,'human',false]]};
      assert.fail('Unexpected write');
    });
    const execute = t.mock.fn(async () => textResult({unexpected:true}));
    const replay = t.mock.fn(async (stored: ReturnType<typeof textResult>) => stored);
    const call = () => withIdempotency('task_transition',{idempotency_key:'test'},ctx,execute,{replay});
    const invalid = [
      {content:[block]}, ...[undefined,null,0,1,'false','true',{},[]].map(isError => ({content:[block],isError})),
      {content:[],isError:false}, {content:[],isError:true}, {isError:true},
      {content:[null],isError:false}, {content:[block,{type:'text',text:12}],isError:true},
      {content:[{type:'image',text:'x'}],isError:false}, {content:new Array(1),isError:false},
      Object.assign(Object.create({isError:false}),{content:[block]}),
      {content:[Object.create(block)],isError:false},
    ];
    for (result of invalid) assert.deepEqual(await call(),errorResult('Check the original receipt before trying again.'));
    assert.equal(replay.mock.callCount(),0);
    for (const isError of [false,true]) {
      result = {content:[block,{type:'text',text:''}],isError};
      const reply = await call();
      assert.deepEqual(replay.mock.calls.at(-1)!.arguments[0],result);
      if (role === 'member') assert.deepEqual(reply,result);
      else assert.equal(JSON.parse(reply.content[0]!.text).status,'already_completed');
    }
    assert.equal(replay.mock.callCount(),2);
    assert.equal(execute.mock.callCount(),0);
  });
}

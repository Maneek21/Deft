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

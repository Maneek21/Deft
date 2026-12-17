import test from 'node:test';
import assert from 'node:assert/strict';
import { withIdempotency, writeScope } from '../src/lib/mcp-tools/human/idempotency.js';
import { textResult } from '../src/lib/mcp-tools/types.js';

const ctx = { org_id:'org', user_id:'actor', role:'member' as const, scopes:['write:tasks'],
  principal_kind:'oauth' as const, client_id:'client', grant_id:'grant', token_id:'access' };

test('intent follows stable grants and rejects missing identities before execution', () => {
  const scope = writeScope('task_create','once',ctx);
  assert.deepEqual(scope,writeScope('task_create','once',{...ctx,token_id:'refreshed'}));
  assert.notDeepEqual(scope,writeScope('task_create','once',{...ctx,grant_id:'new'}));
  assert.throws(() => writeScope('task_create','once',{...ctx,grant_id:undefined}));
});

test('intentional sends repeat and invalid retry keys never fall through to an unkeyed effect', async () => {
  let effects=0;
  const send = async () => textResult(++effects);
  for (let i=0; i<2; i++) await withIdempotency('send_message',{content:'hello'},ctx,send);
  assert.equal(effects,2);
  for (const key of ['', 'x '.repeat(90), null, 42, 'a'.repeat(129)]) {
    const result = await withIdempotency('send_message',{idempotency_key:key},ctx,send);
    assert.ok(result.isError);
  }
  assert.equal(effects,2);
});

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { mcpIntent } from '../src/lib/mcp-intent.js';
import { resolveMcpWrite, type McpReceipt } from '../src/lib/mcp-receipts-core.js';

const secret = randomBytes(32);
const scope = {
  orgId: 'org', userId: 'user', credential: { family: 'personal' as const, tokenId: 'connection' },
  operation: 'message_post', key: 'one',
};
const payload = { target: 'a', version: 1 };
const intent = mcpIntent(secret, scope, payload);
const prior = { ...intent, resource_id: 'message' };

function fixture(initial?: McpReceipt) {
  let saved = initial;
  const events: string[] = [];
  const adapter = {
    authorize: async () => { events.push('authorize'); return true; },
    effect: async () => { events.push('effect'); return 'message'; },
    project: async (id: string) => { events.push('project'); return id; },
    lookup: async () => { events.push('lookup'); return saved; },
    save: async (row: McpReceipt) => { events.push('save'); saved = row; },
  };
  return { adapter, events };
}

test('compare input before target lookup and never repeat an acknowledged write', async () => {
  const { adapter, events } = fixture();
  await resolveMcpWrite(intent, 'new', adapter);
  const changed = mcpIntent(secret, scope, { ...payload, target: 'b' });
  await assert.rejects(resolveMcpWrite(changed, 'new', adapter), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.deepEqual(await resolveMcpWrite(intent, 'new', adapter), { replayed: true, value: 'message' });
  assert.deepEqual(events, ['authorize', 'lookup', 'effect', 'save', 'project',
    'authorize', 'lookup', 'authorize', 'lookup', 'project']);
});

test('unkeyed A, B, A and identical sends always express separate writes', async () => {
  const { adapter, events } = fixture(prior);
  for (const target of ['a', 'b', 'a', 'a']) {
    await resolveMcpWrite(undefined, 'new', { ...adapter, effect: async () => target });
  }
  assert.deepEqual(events, Array(4).fill(['authorize', 'project']).flat());
});

test('legacy proof must bind both identity and payload, a miss cannot prove a new intent', async () => {
  const { adapter, events } = fixture();
  for (const proof of [undefined, { ...prior, id: 'other' }]) {
    await assert.rejects(resolveMcpWrite(intent, async () => proof, adapter), { code: 'UNKNOWN_COMPLETION' });
  }
  await assert.rejects(resolveMcpWrite(intent, async () => ({ ...prior, request_hash: 'other' }), adapter),
    { code: 'IDEMPOTENCY_CONFLICT' });
  assert.equal((await resolveMcpWrite(intent, async () => prior, adapter)).replayed, true);
  assert.equal((await resolveMcpWrite(intent, async () => assert.fail(), adapter)).value, 'message');
  assert.equal(events.includes('effect'), false);
  assert.equal(events.filter(e => e === 'save').length, 1);
});

test('revoked access stops replay and invalid effect IDs cannot become receipts', async () => {
  const { adapter, events } = fixture(prior);
  await assert.rejects(resolveMcpWrite(intent, 'new', { ...adapter, authorize: async () => false }), { code: 'NOT_FOUND' });
  assert.deepEqual(events, []);
  await assert.rejects(resolveMcpWrite(intent, 'new', { ...fixture().adapter, effect: async () => 'some raw text' }));
});

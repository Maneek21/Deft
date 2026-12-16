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
    tryLock: async () => true,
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


test('only authoritative absence allows a new legacy write', async () => {
  const { adapter, events } = fixture();
  for (const proof of [undefined, {}, { status: 'unknown' }, { status: 'absent' },
    { status: 'absent', serialized: true, receipt: prior }, { status: 'found' },
    ...[{ id: 'other' }, { org_id: 'other' }, { user_id: 'other' }, { operation: 'other' },
      { request_hash: 'short' }, { resource_id: 'raw text' }, { resource_id: null }]
      .map(change => ({ status: 'found', receipt: { ...prior, ...change } }))]) {
    await assert.rejects(resolveMcpWrite(intent, async () => proof as never, adapter), { code: 'UNKNOWN_COMPLETION' });
  }
  const changed = mcpIntent(secret, scope, { ...payload, version: 2 });
  await assert.rejects(resolveMcpWrite(intent, async () => ({
    status: 'found', receipt: { ...changed, resource_id: 'message' },
  }), adapter), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.equal(events.includes('effect'), false);
  assert.equal((await resolveMcpWrite(intent, async () => ({ status: 'absent', serialized: true }), adapter)).replayed, false);
  assert.equal(events.filter(e => e === 'effect').length, 1);
});

test('promote matching proof once and only return a live view', async () => {
  const { adapter, events } = fixture();
  assert.equal((await resolveMcpWrite(intent, async () => ({ status: 'found', receipt: prior }), adapter)).replayed, true);
  assert.equal((await resolveMcpWrite(intent, async () => assert.fail(), adapter)).value, 'message');
  assert.equal(events.includes('effect'), false);
  assert.equal(events.filter(e => e === 'save').length, 1);
  assert.deepEqual(await resolveMcpWrite(intent, 'new', { ...adapter, project: async () => undefined }),
    { replayed: true, value: undefined });
});

test('only a currently authorized caller can see contention, without reading the receipt', async () => {
  const { adapter, events } = fixture(prior);
  const busy = { ...adapter, tryLock: async () => { events.push('lock'); return false; } };
  await assert.rejects(resolveMcpWrite(intent, 'new', busy), { code: 'INTENT_BUSY' });
  await assert.rejects(resolveMcpWrite(intent, 'new', {
    ...busy, authorize: async () => { events.push('denied'); return false; },
  }), { code: 'FORBIDDEN' });
  assert.deepEqual(events, ['lock', 'authorize', 'lock', 'denied']);
});

test('caller denial precedes receipt and target resolution', async () => {
  const { adapter, events } = fixture(prior);
  await assert.rejects(resolveMcpWrite(intent, 'new', { ...adapter, authorize: async () => false }), { code: 'FORBIDDEN' });
  const challenge = Object.assign(new Error('Reconnect'), { code: 'SCOPE_MISSING' });
  await assert.rejects(resolveMcpWrite(intent, 'new', {
    ...adapter, authorize: async () => { throw challenge; },
  }), error => error === challenge);
  assert.deepEqual(events, []);
});

test('invalid new results roll back while incomplete stored proof is uncertain', async () => {
  for (const id of ['', 'bad id', 'a'.repeat(257), null as unknown as string]) {
    const { adapter, events } = fixture();
    await assert.rejects(resolveMcpWrite(intent, 'new', { ...adapter, effect: async () => id }), { code: 'INVALID_EFFECT_RESULT' });
    assert.deepEqual(events, ['authorize', 'lookup']);
    await assert.rejects(resolveMcpWrite(intent, 'new', fixture({ ...prior, resource_id: id }).adapter),
      { code: 'UNKNOWN_COMPLETION' });
  }
});

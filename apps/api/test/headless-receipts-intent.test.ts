import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { mcpIntent } from '../src/lib/mcp-intent.js';

const secret = randomBytes(32);
const scope = {
  orgId: 'org', userId: 'actor', operation: 'message_post', key: 'private-key',
  credential: { family: 'oauth' as const, clientId: 'client', grantId: 'grant' },
};
const payload = { target: 'room', version: 1, input: { text: 'private body', ids: ['a', 'b'] } };
const original = mcpIntent(secret, scope, payload);

test('v1 connection IDs retain the same canonical identity across refreshes', () => {
  const expected = createHmac('sha256', secret)
    .update('["mcp-intent-v1","org","actor",{"clientId":"client","family":"oauth","grantId":"grant"},"message_post","private-key"]')
    .digest('hex');
  assert.equal(original.id, expected);
  const refreshed = { ...scope.credential, accessId: randomBytes(16).toString('hex'), expiresAt: 12345 };
  assert.deepEqual(mcpIntent(secret, { ...scope, credential: refreshed }, payload), original);
});

test('a refreshed credential keeps its grant, independent connections get separate intents', () => {
  const refreshed = { ...scope.credential, accessId: 'rotated' };
  assert.deepEqual(mcpIntent(secret, { ...scope, credential: refreshed }, payload), original);
  for (const change of [
    { orgId: 'other' }, { userId: 'other' }, { key: 'second' }, { operation: 'memory_write' },
    { credential: { ...scope.credential, clientId: 'other' } },
    { credential: { ...scope.credential, grantId: 'other' } },
    { credential: { family: 'personal' as const, tokenId: 'grant' } },
    { credential: { family: 'employee' as const, tokenId: 'grant' } },
  ]) assert.notEqual(mcpIntent(secret, { ...scope, ...change }, payload).id, original.id);
  assert.doesNotMatch(JSON.stringify(original), /private-key|private body|room|grant|client/);
});

test('target and version are part of the request, independent of object order', () => {
  assert.deepEqual(mcpIntent(secret, scope, { input: { ids: ['a', 'b'], text: 'private body' }, version: 1, target: 'room' }), original);
  for (const change of [{ target: 'other' }, { version: 2 }, { input: { ...payload.input, ids: ['b', 'a'] } }, { extra: null }]) {
    const next = mcpIntent(secret, scope, { ...payload, ...change });
    assert.equal(next.id, original.id);
    assert.notEqual(next.request_hash, original.request_hash);
  }
});

test('reject ambiguous identity and non-JSON inputs before touching storage', () => {
  for (const key of ['', 'a'.repeat(129), ' a', 'a/', 'a\n', 'é']) {
    assert.throws(() => mcpIntent(secret, { ...scope, key }, payload), { code: 'VALIDATION_ERROR' });
  }
  mcpIntent(secret, { ...scope, key: 'A9._:-'.padEnd(128, 'a') }, payload);
  assert.throws(() => mcpIntent(secret, { ...scope, credential: { ...scope.credential, grantId: '' } }, payload));
  for (const value of [NaN, Infinity, new Date(), undefined, Array(2)]) {
    assert.throws(() => mcpIntent(secret, scope, { value }));
  }
});

test('bound plain JSON, reject cycles, sparse arrays, unsupported fields and malformed credentials', () => {
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  const deep = Array.from({ length: 70 }).reduce<object>(child => ({ child }), {});
  const invalid = { name: 'McpWriteError', code: 'VALIDATION_ERROR' };
  for (const value of [cycle, deep, null, 1, [], 'text', new Date(), { a: undefined },
    { huge: '🍏'.repeat(300_000) }, { huge: Array(1e8) }, { entries: Array(70_000).fill(0) },
    { get fail() { throw new Error('getter ran'); } }, { [Symbol()]: true }]) {
    assert.throws(() => mcpIntent(secret, scope, value as Record<string, unknown>), invalid);
  }
  for (const key of [null, 'a'.repeat(64), new Uint8Array(31), { byteLength: 32 }]) {
    assert.throws(() => mcpIntent(key as Uint8Array, scope, payload), invalid);
  }
  for (const change of [{ operation: 'Bad Tool' }, { operation: 'x'.repeat(129) },
    { userId: 'a b' }, { orgId: 'x'.repeat(257) }, { credential: { ...scope.credential, clientId: ' ' } }]) {
    assert.throws(() => mcpIntent(secret, { ...scope, ...change }, payload), invalid);
  }
  const shared = { item: 'one' };
  assert.deepEqual(mcpIntent(secret, scope, { a: shared, b: shared }),
    mcpIntent(secret, scope, { b: { ...shared }, a: { ...shared } }));
});

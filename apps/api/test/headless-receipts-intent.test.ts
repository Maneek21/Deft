import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { mcpIntent } from '../src/lib/mcp-intent.js';

const secret = randomBytes(32);
const scope = {
  orgId: 'org', userId: 'actor', operation: 'message_post', key: 'private-key',
  credential: { family: 'oauth' as const, clientId: 'client', grantId: 'grant' },
};
const payload = { target: 'room', version: 1, input: { text: 'private body', ids: ['a', 'b'] } };
const original = mcpIntent(secret, scope, payload);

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

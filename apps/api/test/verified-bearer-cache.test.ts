/**
 * The verified-bearer cache on its own: the size cap, the TTL (with an
 * injected clock, no sleeps), kind separation and the stored-hash rule.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  VERIFIED_BEARER_CACHE_MAX_ENTRIES,
  VERIFIED_BEARER_CACHE_TTL_MS,
  VerifiedBearerCache,
  sameStoredHash,
  verifiedBearerKey,
} from '../src/lib/verified-bearer-cache.js';

const HASH_A = '$2b$10$abcdefghijklmnopqrstuvABCDEFGHIJKLMNOPQRSTUVWXYZ01234';
const HASH_B = '$2b$10$abcdefghijklmnopqrstuvABCDEFGHIJKLMNOPQRSTUVWXYZ01235';

test('defaults: a cap of 1,000 entries and a TTL of at most five minutes', () => {
  assert.equal(VERIFIED_BEARER_CACHE_MAX_ENTRIES, 1000);
  assert.ok(VERIFIED_BEARER_CACHE_TTL_MS > 0 && VERIFIED_BEARER_CACHE_TTL_MS <= 5 * 60 * 1000);
});

test('the key is sha256 of the bearer, never the bearer itself', () => {
  const key = verifiedBearerKey('a-bearer-that-is-long-enough');
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.ok(!key.includes('a-bearer'));
});

test('a hit needs the same kind, the same row and a byte-identical stored hash', () => {
  const cache = new VerifiedBearerCache();
  const key = verifiedBearerKey('bearer-one-long-enough');
  cache.remember(key, 'mcp_token', 'row-1', HASH_A);
  assert.equal(cache.candidate(key, 'mcp_token'), 'row-1');
  assert.equal(cache.confirm(key, 'mcp_token', 'row-1', HASH_A), true);
  assert.deepEqual(cache.stats(), { size: 1, hits: 1, misses: 0 });

  // A different stored hash (regenerated) drops the entry.
  assert.equal(cache.confirm(key, 'mcp_token', 'row-1', HASH_B), false);
  assert.equal(cache.stats().size, 0);

  // A different row id drops the entry.
  cache.remember(key, 'mcp_token', 'row-1', HASH_A);
  assert.equal(cache.confirm(key, 'mcp_token', 'row-2', HASH_A), false);
  assert.equal(cache.stats().size, 0);

  // A missing hash (row gone or hash cleared) drops the entry.
  cache.remember(key, 'mcp_token', 'row-1', HASH_A);
  assert.equal(cache.confirm(key, 'mcp_token', 'row-1', null), false);
  assert.equal(cache.stats().size, 0);

  // A prefix or extension of the stored hash is not identical.
  cache.remember(key, 'mcp_token', 'row-1', HASH_A);
  assert.equal(cache.confirm(key, 'mcp_token', 'row-1', HASH_A.slice(0, 29)), false);
  cache.remember(key, 'mcp_token', 'row-1', HASH_A);
  assert.equal(cache.confirm(key, 'mcp_token', 'row-1', `${HASH_A}x`), false);

  // An entry of one kind never satisfies the other kind, and a lookup of
  // the other kind leaves it in place for its own path.
  cache.remember(key, 'agent_employee', 'row-1', HASH_A);
  assert.equal(cache.candidate(key, 'mcp_token'), null);
  assert.equal(cache.confirm(key, 'mcp_token', 'row-1', HASH_A), false);
  assert.equal(cache.candidate(key, 'agent_employee'), 'row-1');
  assert.equal(cache.confirm(key, 'agent_employee', 'row-1', HASH_A), true);
});

test('sameStoredHash checks length first and compares bytes', () => {
  assert.equal(sameStoredHash(Buffer.from(HASH_A), HASH_A), true);
  assert.equal(sameStoredHash(Buffer.from(HASH_A), HASH_B), false);
  assert.equal(sameStoredHash(Buffer.from(HASH_A), HASH_A.slice(0, -1)), false);
  assert.equal(sameStoredHash(Buffer.from(HASH_A), ''), false);
});

test('eviction at the cap removes the least recently used entry', () => {
  const cache = new VerifiedBearerCache({ maxEntries: 3 });
  const keys = ['k1', 'k2', 'k3', 'k4'].map((k) => verifiedBearerKey(`bearer-${k}-long-enough`));
  cache.remember(keys[0]!, 'mcp_token', 'r1', HASH_A);
  cache.remember(keys[1]!, 'mcp_token', 'r2', HASH_A);
  cache.remember(keys[2]!, 'mcp_token', 'r3', HASH_A);
  // Using k1 makes k2 the least recently used.
  assert.equal(cache.confirm(keys[0]!, 'mcp_token', 'r1', HASH_A), true);
  cache.remember(keys[3]!, 'mcp_token', 'r4', HASH_A);
  assert.equal(cache.stats().size, 3);
  assert.equal(cache.candidate(keys[1]!, 'mcp_token'), null, 'k2 was evicted');
  assert.equal(cache.candidate(keys[0]!, 'mcp_token'), 'r1');
  assert.equal(cache.candidate(keys[2]!, 'mcp_token'), 'r3');
  assert.equal(cache.candidate(keys[3]!, 'mcp_token'), 'r4');
});

test('the default cap holds at 1,000 entries', () => {
  const cache = new VerifiedBearerCache();
  for (let i = 0; i < 1005; i += 1) cache.remember(verifiedBearerKey(`bearer-${i}-long-enough`), 'mcp_token', `r${i}`, HASH_A);
  assert.equal(cache.stats().size, 1000);
  assert.equal(cache.candidate(verifiedBearerKey('bearer-0-long-enough'), 'mcp_token'), null);
  assert.equal(cache.candidate(verifiedBearerKey('bearer-1004-long-enough'), 'mcp_token'), 'r1004');
});

test('an entry expires after the TTL and a hit does not extend it', () => {
  let now = 1_000_000;
  const cache = new VerifiedBearerCache({ ttlMs: 1000, now: () => now });
  const key = verifiedBearerKey('bearer-ttl-long-enough');
  cache.remember(key, 'agent_employee', 'emp-1', HASH_A);
  now += 999;
  assert.equal(cache.confirm(key, 'agent_employee', 'emp-1', HASH_A), true);
  now += 1; // exactly the TTL after the write
  assert.equal(cache.candidate(key, 'agent_employee'), null);
  assert.equal(cache.stats().size, 0);

  cache.remember(key, 'agent_employee', 'emp-1', HASH_A);
  now += 1000;
  assert.equal(cache.confirm(key, 'agent_employee', 'emp-1', HASH_A), false, 'confirm also refuses an expired entry');
});

test('clear empties the cache and its counters', () => {
  const cache = new VerifiedBearerCache();
  const key = verifiedBearerKey('bearer-clear-long-enough');
  cache.remember(key, 'mcp_token', 'r1', HASH_A);
  cache.confirm(key, 'mcp_token', 'r1', HASH_A);
  cache.recordMiss();
  cache.clear();
  assert.deepEqual(cache.stats(), { size: 0, hits: 0, misses: 0 });
});

/**
 * The verified-bearer cache on its own: the size cap, the TTL (with an
 * injected clock, no sleeps), kind separation and the stored-hash rule.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { tsImport } from 'tsx/esm/api';
import {
  VERIFIED_BEARER_CACHE_MAX_ENTRIES,
  VERIFIED_BEARER_CACHE_SWEEP_MS,
  VERIFIED_BEARER_CACHE_TTL_MS,
  VerifiedBearerCache,
  firstMatchInOrder,
  sameStoredHash,
  verifiedBearerKey,
  type VerifiedBearerCacheTimers,
} from '../src/lib/verified-bearer-cache.js';

/** A timer the test fires by hand; records what is pending. */
function fakeTimers() {
  const pending = new Map<number, { callback: () => void; ms: number }>();
  let next = 1;
  const timers: VerifiedBearerCacheTimers = {
    set(callback, ms) { const id = next++; pending.set(id, { callback, ms }); return id; },
    clear(handle) { pending.delete(handle as number); },
  };
  return {
    timers,
    pending,
    fireAll() {
      const due = [...pending.entries()];
      pending.clear();
      for (const [, t] of due) t.callback();
    },
  };
}

const HASH_A = '$2b$10$abcdefghijklmnopqrstuvABCDEFGHIJKLMNOPQRSTUVWXYZ01234';
const HASH_B = '$2b$10$abcdefghijklmnopqrstuvABCDEFGHIJKLMNOPQRSTUVWXYZ01235';

test('defaults: a cap of 1,000 entries and a TTL of at most five minutes', () => {
  assert.equal(VERIFIED_BEARER_CACHE_MAX_ENTRIES, 1000);
  assert.ok(VERIFIED_BEARER_CACHE_TTL_MS > 0 && VERIFIED_BEARER_CACHE_TTL_MS <= 5 * 60 * 1000);
});

test('cache keys are stable within one instance and independent across fresh instances', async () => {
  const bearer = randomBytes(32).toString('base64url');
  const key = verifiedBearerKey(bearer);
  assert.ok(/^[0-9a-f]{64}$/.test(key));
  assert.ok(!key.includes(bearer));
  assert.ok(key === verifiedBearerKey(bearer));
  assert.ok(key !== verifiedBearerKey(bearer + 'x'));
  // tsImport loads the same module in a fresh namespace, keeping all values in memory.
  const fresh: typeof import('../src/lib/verified-bearer-cache.js') =
    await tsImport('../src/lib/verified-bearer-cache.js', import.meta.url);
  const other = fresh.verifiedBearerKey(bearer);
  assert.ok(other === fresh.verifiedBearerKey(bearer));
  assert.ok(key !== other, 'fresh instances must derive independent cache keys');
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

test('forget only drops an entry of the given kind', () => {
  const cache = new VerifiedBearerCache({ timers: fakeTimers().timers });
  const key = verifiedBearerKey('bearer-forget-long-enough');
  cache.remember(key, 'agent_employee', 'emp-1', HASH_A);
  cache.forget(key, 'mcp_token');
  assert.equal(cache.candidate(key, 'agent_employee'), 'emp-1', 'the other path keeps its entry');
  cache.forget(key, 'agent_employee');
  assert.equal(cache.stats().size, 0);
});

test('an idle expired entry is removed by the sweep timer without any lookup', () => {
  let now = 5_000_000;
  const fake = fakeTimers();
  const cache = new VerifiedBearerCache({ ttlMs: 1000, sweepMs: 250, now: () => now, timers: fake.timers });
  assert.equal(fake.pending.size, 0, 'no timer while the cache is empty');
  cache.remember(verifiedBearerKey('bearer-idle-long-enough'), 'mcp_token', 'r1', HASH_A);
  assert.equal(fake.pending.size, 1, 'one sweep timer once an entry exists');
  assert.equal([...fake.pending.values()][0]!.ms, 250);

  now += 999;
  fake.fireAll();
  assert.equal(cache.stats().size, 1, 'not yet expired');
  assert.equal(fake.pending.size, 1, 're-armed while entries remain');

  now += 1; // expiry reached; no candidate() or confirm() is called from here on
  fake.fireAll();
  assert.equal(cache.stats().size, 0, 'removed by the sweep alone');
  assert.equal(fake.pending.size, 0, 'no timer left once empty');
});

test('the sweep keeps entries for at most one sweep interval past the TTL by default', () => {
  assert.ok(VERIFIED_BEARER_CACHE_SWEEP_MS > 0 && VERIFIED_BEARER_CACHE_SWEEP_MS <= VERIFIED_BEARER_CACHE_TTL_MS);
});

test('the real sweep timer does not keep the process alive, and clear cancels it', () => {
  const cache = new VerifiedBearerCache();
  cache.remember(verifiedBearerKey('bearer-unref-long-enough'), 'mcp_token', 'r1', HASH_A);
  const handle = (cache as unknown as { sweepTimer: { hasRef(): boolean } }).sweepTimer;
  assert.equal(handle.hasRef(), false, 'unref() was called');
  cache.clear();
  assert.equal((cache as unknown as { sweepTimer: unknown }).sweepTimer, null);
});

test('a write drops expired entries before evicting a live one', () => {
  let now = 9_000_000;
  const cache = new VerifiedBearerCache({ maxEntries: 2, ttlMs: 1000, now: () => now, timers: fakeTimers().timers });
  const live = verifiedBearerKey('bearer-live-long-enough');
  const old = verifiedBearerKey('bearer-old-long-enough');
  cache.remember(old, 'mcp_token', 'old', HASH_A);
  now += 600;
  cache.remember(live, 'mcp_token', 'live', HASH_A);
  now += 500; // old has expired, live has not
  cache.remember(verifiedBearerKey('bearer-new-long-enough'), 'mcp_token', 'new', HASH_A);
  assert.equal(cache.stats().size, 2);
  assert.equal(cache.candidate(live, 'mcp_token'), 'live', 'the live entry was kept');
});

test('firstMatchInOrder: a cached row matches only at its own position; an earlier match wins', async () => {
  type Row = { id: string; matches: boolean };
  const revokedA: Row = { id: 'A', matches: true };
  const liveB: Row = { id: 'B', matches: true };
  const other: Row = { id: 'C', matches: false };
  const run = async (order: Row[], cachedId: string | null) => {
    const compared: string[] = [];
    const found = await firstMatchInOrder(order, (row) => row.id === cachedId, async (row) => { compared.push(row.id); return row.matches; });
    return { found: found && { id: found.row.id, compared: found.compared }, compared };
  };
  // Returned order [A, B] with B cached: A is compared first and wins, as without the cache.
  assert.deepEqual(await run([revokedA, liveB], 'B'), { found: { id: 'A', compared: true }, compared: ['A'] });
  assert.deepEqual(await run([revokedA, liveB], null), { found: { id: 'A', compared: true }, compared: ['A'] });
  // Returned order [B, A] with B cached: B is matched at its position with no compare.
  assert.deepEqual(await run([liveB, revokedA], 'B'), { found: { id: 'B', compared: false }, compared: [] });
  assert.deepEqual(await run([liveB, revokedA], null), { found: { id: 'B', compared: true }, compared: ['B'] });
  // Non-matching rows before the cached row are still compared.
  assert.deepEqual(await run([other, liveB], 'B'), { found: { id: 'B', compared: false }, compared: ['C'] });
  assert.deepEqual(await run([other], 'B'), { found: null, compared: ['C'] });
});

/**
 * Run: pnpm exec tsx --test apps/web/src/lib/api-refresh-backoff.test.ts
 *
 * A 429 from POST /api/auth/refresh means "wait", not "can't reach Deft": the
 * client honours Retry-After with jittered exponential back-off (capped at
 * about 30 s), keeps one refresh in flight, keeps the login, and the identity
 * check retries quietly instead of showing the full-page reconnect screen.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  api,
  parseRetryAfterMs,
  refreshAccessToken,
  refreshBackoffDelayMs,
  REFRESH_BACKOFF_CAP_MS,
  SessionRefreshRateLimitedError,
  SessionRefreshUnavailableError,
} from './api';
import { identityCheckFailure } from './auth-context';

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();
  get length() { return this.values.size; }
  clear() { this.values.clear(); }
  getItem(key: string) { return this.values.get(key) ?? null; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  removeItem(key: string) { this.values.delete(key); }
  setItem(key: string, value: string) { this.values.set(key, value); }
}

function installBrowserGlobals(t: test.TestContext, pathname: string) {
  const names = ['window', 'localStorage', 'sessionStorage'] as const;
  const originals = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  const local = new MemoryStorage();
  const session = new MemoryStorage();
  const location = { pathname, href: pathname };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location } });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: local });
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: session });
  t.after(() => {
    names.forEach((name, index) => {
      const descriptor = originals[index];
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    });
  });
  return { local, session, location };
}

const token = (jti: string) => `header.${btoa(JSON.stringify({ id: 'user', org_id: 'org', sid: 'session', jti }))}.signature`;

/** Lets pending promise callbacks run, then moves the mocked clock forward. */
async function advance(t: test.TestContext, ms: number) {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  t.mock.timers.tick(ms);
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

async function settle() {
  for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => queueMicrotask(resolve));
}

test('Retry-After is read as seconds or as an HTTP date', () => {
  const now = Date.parse('2026-12-11T09:00:00Z');
  assert.equal(parseRetryAfterMs('7', now), 7000);
  assert.equal(parseRetryAfterMs(' 0 ', now), 0);
  assert.equal(parseRetryAfterMs('Fri, 11 Dec 2026 09:00:12 GMT', now), 12_000);
  assert.equal(parseRetryAfterMs('Fri, 11 Dec 2026 08:59:00 GMT', now), 0);
  assert.equal(parseRetryAfterMs(null, now), 0);
  assert.equal(parseRetryAfterMs('soon', now), 0);
  assert.equal(parseRetryAfterMs('-5', now), 0);
});

test('back-off grows exponentially with jitter, honours Retry-After and stops at about 30 s', () => {
  assert.equal(REFRESH_BACKOFF_CAP_MS, 30_000);
  // Without Retry-After: half to all of 1 s, 2 s, 4 s, ... per attempt.
  assert.deepEqual([0, 1, 2, 3, 4].map((attempt) => refreshBackoffDelayMs(attempt, 0, () => 0)), [500, 1000, 2000, 4000, 8000]);
  assert.deepEqual([0, 1, 2, 3, 4].map((attempt) => refreshBackoffDelayMs(attempt, 0, () => 1)), [1000, 2000, 4000, 8000, 16000]);
  // Jitter spreads clients that were limited together.
  assert.notEqual(refreshBackoffDelayMs(2, 0, () => 0.1), refreshBackoffDelayMs(2, 0, () => 0.9));
  // Retry-After is a floor, with up to a second of spread on top.
  assert.equal(refreshBackoffDelayMs(0, 7000, () => 0), 7000);
  assert.equal(refreshBackoffDelayMs(0, 7000, () => 1), 8000);
  assert.ok(refreshBackoffDelayMs(0, 7000, () => 0.5) >= 7000);
  // Back-off alone never waits longer than 30 s.
  assert.equal(refreshBackoffDelayMs(12, 0, () => 1), 30_000);
  for (let attempt = 0; attempt < 20; attempt++) assert.ok(refreshBackoffDelayMs(attempt, 0, Math.random) <= 30_000);
  // A Retry-After past 30 s (a limit window is a minute) is still honoured, so the next try is not a sure 429,
  // up to the one-minute window (plus spread).
  assert.equal(refreshBackoffDelayMs(0, 45_000, () => 0), 45_000);
  assert.equal(refreshBackoffDelayMs(0, 120_000, () => 0), 60_000);
  assert.equal(refreshBackoffDelayMs(0, 120_000, () => 1), 61_000);
  // Browsers refused in the same second still spread out, whatever the Retry-After.
  for (const retryAfter of [30_000, 45_000, 60_000, 120_000]) {
    const delays = new Set([0, 0.3, 0.7, 1].map((r) => refreshBackoffDelayMs(0, retryAfter, () => r)));
    assert.equal(delays.size, 4, `jittered at Retry-After ${retryAfter}`);
  }
});

test('a 429 from refresh waits for Retry-After, then succeeds with one refresh in flight', async (t) => {
  const browser = installBrowserGlobals(t, '/tasks');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  t.mock.method(Math, 'random', () => 0);
  const originalFetch = globalThis.fetch;
  const refreshCalls: number[] = [];
  globalThis.fetch = (async (input) => {
    assert.ok(String(input).endsWith('/api/auth/refresh'));
    refreshCalls.push(Date.now());
    if (refreshCalls.length === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '5' } });
    return new Response(JSON.stringify({ accessToken: token('access-2'), refreshToken: token('refresh-2') }));
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  api.setTokens(token('access-1'), token('refresh-1'));

  const first = refreshAccessToken();
  const second = refreshAccessToken();
  await advance(t, 4_999);
  assert.equal(refreshCalls.length, 1, 'no second request before Retry-After');
  await advance(t, 1);
  assert.equal(await first, token('access-2'));
  assert.equal(await second, token('access-2'));
  assert.deepEqual(refreshCalls, [1_000_000, 1_005_000]);
  assert.equal(browser.local.getItem('deft-refresh-token'), token('refresh-2'));
  assert.equal(browser.location.href, '/tasks');
});

test('repeated 429s back off, then report rate limiting without ending the login', async (t) => {
  const browser = installBrowserGlobals(t, '/tasks');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000 });
  t.mock.method(Math, 'random', () => 0);
  const originalFetch = globalThis.fetch;
  let limited = true;
  const refreshCalls: number[] = [];
  globalThis.fetch = (async () => {
    refreshCalls.push(Date.now());
    if (limited) return new Response(null, { status: 429 });
    return new Response(JSON.stringify({ accessToken: token('access-b'), refreshToken: token('refresh-b') }));
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  api.setTokens(token('access-a'), token('refresh-a'));

  const outcome = refreshAccessToken().then(() => null, (error: unknown) => error);
  // Four tries, with 0.5 s, 1 s and 2 s between them.
  for (const step of [500, 1000, 2000]) await advance(t, step);
  const error = await outcome;
  assert.ok(error instanceof SessionRefreshRateLimitedError);
  assert.ok(error instanceof SessionRefreshUnavailableError, 'existing "try again later" handling still applies');
  assert.equal(error.retryAfterMs, 4000);
  assert.deepEqual(refreshCalls, [2_000_000, 2_000_500, 2_001_500, 2_003_500]);
  assert.equal(browser.local.getItem('deft-refresh-token'), token('refresh-a'), 'the login is kept');
  assert.equal(browser.location.href, '/tasks', 'no redirect to sign-in');

  // A caller that asks again at once does not hit the server before the back-off ends.
  limited = false;
  const next = refreshAccessToken();
  await advance(t, 3_999);
  assert.equal(refreshCalls.length, 4);
  await advance(t, 1);
  assert.equal(await next, token('access-b'));
  assert.equal(refreshCalls.length, 5);
});

test('a sign-out while waiting out a 429 sends no further refresh', async (t) => {
  const browser = installBrowserGlobals(t, '/tasks');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 3_000_000 });
  t.mock.method(Math, 'random', () => 0);
  const originalFetch = globalThis.fetch;
  let refreshes = 0;
  globalThis.fetch = (async () => {
    refreshes++;
    return new Response(null, { status: 429, headers: { 'Retry-After': '10' } });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  api.setTokens(token('access-x'), token('refresh-x'));

  const pending = refreshAccessToken();
  await settle();
  api.clearTokens();
  await advance(t, 10_000);
  assert.equal(await pending, null);
  assert.equal(refreshes, 1);
  assert.equal(browser.local.getItem('deft-refresh-token'), null);
});

test('every network request gets its own timeout, so a long wait for refresh cannot time out the retried request', async (t) => {
  installBrowserGlobals(t, '/tasks');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 4_000_000 });
  t.mock.method(Math, 'random', () => 0);
  const originalFetch = globalThis.fetch;
  const meSignals: (AbortSignal | null | undefined)[] = [];
  let refreshes = 0;
  globalThis.fetch = (async (input, init) => {
    if (String(input).endsWith('/api/auth/refresh')) {
      refreshes++;
      if (refreshes === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '15' } });
      return new Response(JSON.stringify({ accessToken: token('access-m2'), refreshToken: token('refresh-m2') }));
    }
    meSignals.push(init?.signal);
    if (meSignals.length === 1) return new Response(null, { status: 401 });
    if (init?.signal?.aborted) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  api.setTokens(token('access-m1'), token('refresh-m1'));

  const pending = api.fetch('/api/auth/me', { requestTimeoutMs: 10_000 });
  await settle();
  await advance(t, 15_000);
  const response = await pending;
  assert.equal(response.status, 200);
  assert.equal(meSignals.length, 2);
  assert.ok(meSignals[0] && meSignals[1], 'each request carries a timeout');
  assert.notEqual(meSignals[0], meSignals[1], 'the retried request gets a fresh timeout');
  assert.equal(meSignals[1]!.aborted, false);
});

test('the back-off is shared with other tabs through storage', async (t) => {
  const browser = installBrowserGlobals(t, '/tasks');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 5_000_000 });
  t.mock.method(Math, 'random', () => 0);
  const originalFetch = globalThis.fetch;
  const calls: number[] = [];
  globalThis.fetch = (async () => {
    calls.push(Date.now());
    return new Response(JSON.stringify({ accessToken: token('access-t2'), refreshToken: token('refresh-t2') }));
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  api.setTokens(token('access-t1'), token('refresh-t1'));
  // Another tab was answered 429 and must not be followed by an immediate refresh from this one.
  browser.local.setItem('deft-refresh-not-before', String(5_000_000 + 8_000));
  const pending = refreshAccessToken();
  await advance(t, 7_999);
  assert.equal(calls.length, 0);
  await advance(t, 1);
  assert.equal(await pending, token('access-t2'));
  assert.deepEqual(calls, [5_008_000]);
  assert.equal(browser.local.getItem('deft-refresh-not-before'), null, 'a successful refresh clears the shared wait');
});

test('a 429 records the wait where other tabs can see it', async (t) => {
  const browser = installBrowserGlobals(t, '/tasks');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 6_000_000 });
  t.mock.method(Math, 'random', () => 0);
  const originalFetch = globalThis.fetch;
  let refreshes = 0;
  globalThis.fetch = (async () => {
    refreshes++;
    if (refreshes === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '3' } });
    return new Response(JSON.stringify({ accessToken: token('access-s2'), refreshToken: token('refresh-s2') }));
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  api.setTokens(token('access-s1'), token('refresh-s1'));
  const pending = refreshAccessToken();
  await settle();
  assert.equal(browser.local.getItem('deft-refresh-not-before'), String(6_003_000));
  await advance(t, 3_000);
  assert.equal(await pending, token('access-s2'));
});

test('a rate-limited identity check retries quietly; other failures still show the reconnect screen', () => {
  assert.deepEqual(identityCheckFailure(new SessionRefreshRateLimitedError(4000)), { kind: 'retry-quietly', afterMs: 4000 });
  assert.deepEqual(identityCheckFailure(new SessionRefreshUnavailableError()), { kind: 'interrupted' });
  assert.deepEqual(identityCheckFailure(new TypeError('Failed to fetch')), { kind: 'interrupted' });
});

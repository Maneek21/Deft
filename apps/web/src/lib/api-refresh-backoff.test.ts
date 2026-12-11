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
  // The cap wins over a long Retry-After and over many attempts.
  assert.equal(refreshBackoffDelayMs(0, 120_000, () => 1), 30_000);
  assert.equal(refreshBackoffDelayMs(12, 0, () => 1), 30_000);
  for (let attempt = 0; attempt < 20; attempt++) assert.ok(refreshBackoffDelayMs(attempt, 0, Math.random) <= 30_000);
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

test('a rate-limited identity check retries quietly; other failures still show the reconnect screen', () => {
  assert.deepEqual(identityCheckFailure(new SessionRefreshRateLimitedError(4000)), { kind: 'retry-quietly', afterMs: 4000 });
  assert.deepEqual(identityCheckFailure(new SessionRefreshUnavailableError()), { kind: 'interrupted' });
  assert.deepEqual(identityCheckFailure(new TypeError('Failed to fetch')), { kind: 'interrupted' });
});

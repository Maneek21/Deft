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
import { getEventListeners } from 'node:events';
import {
  api,
  parseRetryAfterMs,
  refreshAccessToken,
  refreshBackoffDelayMs,
  REFRESH_BACKOFF_CAP_MS,
  SessionRefreshRateLimitedError,
  SessionRefreshUnavailableError,
  subscribeRefreshWaiting,
} from './api';
import { identityCheckFailure } from './auth-context';
import { onUncaughtUnsentWrite } from './unsent-write';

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

test('a post with a limit gives up when the server does not answer, and is not sent again by itself', async (t) => {
  installBrowserGlobals(t, '/chat');
  const originalFetch = globalThis.fetch;
  let posts = 0;
  globalThis.fetch = ((_input, init) => new Promise((_, refuse) => {
    posts += 1;
    init?.signal?.addEventListener('abort', () => refuse(init.signal!.reason), { once: true });
  })) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  api.setTokens(token('access-p1'), token('refresh-p1'));
  // Keeps the process up: the timer of a signal does not.
  const up = setTimeout(() => {}, 5_000);
  t.after(() => clearTimeout(up));
  await assert.rejects(api.post('/api/messages/s1', { content: 'x' }, { requestTimeoutMs: 20 }), { name: 'TimeoutError' });
  assert.equal(posts, 1);
});

test('a read and a change that wait for the same refresh fail apart: only the change is one that was not sent', async (t) => {
  installBrowserGlobals(t, '/tasks');
  const originalFetch = globalThis.fetch;
  let refreshes = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (!String(input).endsWith('/api/auth/refresh')) return new Response(null, { status: 401 });
    refreshes += 1;
    throw new TypeError('Failed to fetch');
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  api.setTokens(token('access-n1'), token('refresh-n1'));
  const page = new EventTarget();
  let told = 0;
  t.after(onUncaughtUnsentWrite(page as unknown as Window, () => { told += 1; }));
  const uncaught = (reason: unknown) => page.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason }));

  const [change, read] = await Promise.all([api.patch('/api/auth/me', { timezone: 'UTC' }), api.get('/api/spaces')]
    .map((request) => request.then(() => assert.fail('it does not answer'), (error: unknown) => error)));
  assert.equal(refreshes, 1, 'one refresh for both');
  assert.ok(read instanceof SessionRefreshUnavailableError && change instanceof SessionRefreshUnavailableError);
  uncaught(read);
  assert.equal(told, 0, 'the change was caught where it was made');
  uncaught(change);
  assert.equal(told, 1);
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

test('a stored wait far in the future (a clock that moved back) never holds refresh for more than about a minute', async (t) => {
  const browser = installBrowserGlobals(t, '/tasks');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 7_000_000 });
  t.mock.method(Math, 'random', () => 0);
  const originalFetch = globalThis.fetch;
  const calls: number[] = [];
  globalThis.fetch = (async () => {
    calls.push(Date.now());
    return new Response(JSON.stringify({ accessToken: token('access-c2'), refreshToken: token('refresh-c2') }));
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  api.setTokens(token('access-c1'), token('refresh-c1'));
  browser.local.setItem('deft-refresh-not-before', String(7_000_000 + 2 * 60 * 60 * 1000));
  const pending = refreshAccessToken();
  await settle();
  assert.ok(Number(browser.local.getItem('deft-refresh-not-before')) <= 7_000_000 + 61_000, 'the stored time is brought back within a minute');
  await advance(t, 61_000);
  assert.equal(calls.length, 1, 'refresh is sent within a minute and a second');
  assert.equal(await pending, token('access-c2'));
  assert.equal(browser.local.getItem('deft-refresh-not-before'), null);
});

test('listeners hear when a refresh starts waiting out a 429 and when the wait is over', async (t) => {
  installBrowserGlobals(t, '/tasks');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 8_000_000 });
  t.mock.method(Math, 'random', () => 0);
  const originalFetch = globalThis.fetch;
  let refreshes = 0;
  globalThis.fetch = (async () => {
    refreshes++;
    if (refreshes % 2 === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '20' } });
    return new Response(JSON.stringify({ accessToken: token(`access-w${refreshes}`), refreshToken: token(`refresh-w${refreshes}`) }));
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  api.setTokens(token('access-w1'), token('refresh-w1'));
  const heard: boolean[] = [];
  const unsubscribe = subscribeRefreshWaiting((waiting) => heard.push(waiting));
  t.after(unsubscribe);
  const pending = refreshAccessToken();
  await settle();
  assert.deepEqual(heard, [true], 'heard at the first 429, before any retry');
  await advance(t, 20_000);
  assert.equal(await pending, token('access-w2'));
  assert.deepEqual(heard, [true, false]);
  unsubscribe();
  const again = refreshAccessToken();
  await settle();
  await advance(t, 20_000);
  assert.equal(await again, token('access-w4'));
  assert.deepEqual(heard, [true, false], 'an unsubscribed listener hears nothing more');
});

test("a refresh that must first wait out another tab's 429 announces the wait at once", async (t) => {
  const browser = installBrowserGlobals(t, '/tasks');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 9_000_000 });
  t.mock.method(Math, 'random', () => 0);
  const originalFetch = globalThis.fetch;
  let refreshes = 0;
  globalThis.fetch = (async () => {
    refreshes++;
    return new Response(JSON.stringify({ accessToken: token('access-p2'), refreshToken: token('refresh-p2') }));
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  api.setTokens(token('access-p1'), token('refresh-p1'));
  browser.local.setItem('deft-refresh-not-before', String(9_000_000 + 30_000));
  const heard: boolean[] = [];
  const unsubscribe = subscribeRefreshWaiting((waiting) => heard.push(waiting));
  t.after(unsubscribe);
  const pending = refreshAccessToken();
  await settle();
  assert.deepEqual(heard, [true], 'heard before the wait, with no request sent');
  assert.equal(refreshes, 0);
  await advance(t, 30_000);
  assert.equal(await pending, token('access-p2'));
  assert.deepEqual(heard, [true, false]);
});

test('a tab queued behind another tab that is waiting out a 429 announces the wait while it queues', async (t) => {
  const browser = installBrowserGlobals(t, '/tasks');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10_000_000 });
  t.mock.method(Math, 'random', () => 0);
  let releaseOtherTab: () => void = () => {};
  const otherTabHolds = new Promise<void>((resolve) => { releaseOtherTab = resolve; });
  (globalThis.window as unknown as Record<string, unknown>).navigator = {
    locks: { request: (_name: string, callback: () => Promise<unknown>) => otherTabHolds.then(callback) },
  };
  const originalFetch = globalThis.fetch;
  let refreshes = 0;
  globalThis.fetch = (async () => {
    refreshes++;
    return new Response(JSON.stringify({ accessToken: token('access-q2'), refreshToken: token('refresh-q2') }));
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  api.setTokens(token('access-q1'), token('refresh-q1'));
  browser.local.setItem('deft-refresh-not-before', String(10_000_000 + 30_000));
  const heard: boolean[] = [];
  const unsubscribe = subscribeRefreshWaiting((waiting) => heard.push(waiting));
  t.after(unsubscribe);
  const pending = refreshAccessToken();
  await settle();
  assert.deepEqual(heard, [true], 'heard while queued for the lock');
  releaseOtherTab();
  await settle();
  await advance(t, 30_000);
  assert.equal(await pending, token('access-q2'));
  assert.equal(refreshes, 1);
  assert.deepEqual(heard, [true, false]);
});

test("this tab's own far-ahead wait (clock moved back) is not copied over another tab's shorter one", async (t) => {
  const browser = installBrowserGlobals(t, '/tasks');
  const start = 11_000_000_000;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: start });
  t.mock.method(Math, 'random', () => 0);
  const originalFetch = globalThis.fetch;
  let refreshes = 0;
  globalThis.fetch = (async () => {
    refreshes++;
    if (refreshes === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
    return new Response(JSON.stringify({ accessToken: token('access-k2'), refreshToken: token('refresh-k2') }));
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  api.setTokens(token('access-k1'), token('refresh-k1'));
  // This tab is answered 429 and signed out while it waits, keeping its own wait in memory.
  const first = refreshAccessToken();
  await settle();
  api.clearTokens();
  await advance(t, 60_000);
  assert.equal(await first, null);
  // The clock moves back two hours; another tab then records a correct 5 s wait.
  const now = start + 60_000 - 2 * 60 * 60 * 1000;
  t.mock.timers.setTime(now);
  api.setTokens(token('access-k1'), token('refresh-k1'));
  browser.local.setItem('deft-refresh-not-before', String(now + 5_000));
  const second = refreshAccessToken();
  await settle();
  assert.equal(browser.local.getItem('deft-refresh-not-before'), String(now + 5_000), "the other tab's wait is left as it is");
  await advance(t, 61_000);
  assert.equal(await second, token('access-k2'));
});

for (const outcome of ['success', 'failure', 'caller', 'timeout'] as const) {
  test(`without AbortSignal.any the request releases both listeners on ${outcome}`, async (t) => {
    const any = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
    Object.defineProperty(AbortSignal, 'any', { configurable: true, value: undefined });
    t.after(() => { if (any) Object.defineProperty(AbortSignal, 'any', any); });
    const caller = new AbortController();
    const timeout = new AbortController();
    t.mock.method(AbortSignal, 'timeout', () => timeout.signal);
    t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) => {
      const signal = init.signal!;
      assert.equal(getEventListeners(caller.signal, 'abort').length, 1);
      assert.equal(getEventListeners(timeout.signal, 'abort').length, 1);
      if (outcome === 'success') return Promise.resolve(new Response('{}'));
      if (outcome === 'failure') return Promise.reject(new Error('offline'));
      return new Promise<Response>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });

    const request = api.fetch('/api/one', { signal: caller.signal, requestTimeoutMs: 1000 });
    if (outcome === 'caller') caller.abort(new Error('caller'));
    if (outcome === 'timeout') timeout.abort(new Error('timeout'));
    if (outcome === 'success') assert.equal((await request).ok, true);
    else await assert.rejects(request, { message: outcome === 'failure' ? 'offline' : outcome });
    assert.equal(getEventListeners(caller.signal, 'abort').length, 0);
    assert.equal(getEventListeners(timeout.signal, 'abort').length, 0);
  });
}

test('a rate-limited identity check retries quietly; other failures still show the reconnect screen', () => {
  assert.deepEqual(identityCheckFailure(new SessionRefreshRateLimitedError(4000)), { kind: 'retry-quietly', afterMs: 4000 });
  assert.deepEqual(identityCheckFailure(new SessionRefreshUnavailableError()), { kind: 'interrupted' });
  assert.deepEqual(identityCheckFailure(new TypeError('Failed to fetch')), { kind: 'interrupted' });
});

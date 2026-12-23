/**
 * Run: pnpm --filter @deft/api exec tsx --test test/auth-refresh-rate-limit.test.ts
 *
 * POST /api/auth/refresh is limited per signed-in session, with a broad
 * per-address ceiling, so a whole office behind one address can refresh at
 * once. Signup, logout, reset-password and app-developer keep
 * the shared per-address auth limiter.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Hono, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import jwt from 'jsonwebtoken';

process.env.DEFT_AUTH_RATE_LIMIT_PER_MINUTE = '3';

const { env } = await import('../src/lib/env.js');
const rateLimit = await import('../src/middleware/rate-limit.js');

type FixedWindowBucket = { windowStart: number; count: number };

function refreshToken(sid = randomUUID(), secret = env.JWT_REFRESH_SECRET): string {
  return jwt.sign(
    { id: `user-${sid}`, email: 'person@example.test', org_id: 'org-1', sid, jti: randomUUID(), purpose: 'web-refresh' },
    secret,
    { algorithm: 'HS256', expiresIn: 3600 },
  );
}

function appWith(limiter: MiddlewareHandler) {
  const app = new Hono();
  app.use('/api/auth/refresh', limiter);
  // The route reads the same JSON body after the limiter has looked at it.
  app.post('/api/auth/refresh', async (c) => {
    const body = await c.req.json().catch(() => null) as { refreshToken?: unknown } | null;
    return c.json({ ok: true, sawToken: typeof body?.refreshToken === 'string' });
  });
  return app;
}

function refresh(app: Hono, token: string | null, address = '203.0.113.10') {
  return app.fetch(new Request('http://api.test/api/auth/refresh', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: token === null ? 'not json' : JSON.stringify({ refreshToken: token }),
  }), { incoming: { socket: { remoteAddress: address } } });
}

function limiter(overrides: Parameters<typeof rateLimit.createAuthRefreshRateLimiter>[0] = {}) {
  let nowMs = 1_000_000;
  const stores = { session: new Map<string, FixedWindowBucket>(), ip: new Map<string, FixedWindowBucket>() };
  const middleware = rateLimit.createAuthRefreshRateLimiter({
    sessionLimit: 10,
    ipLimit: 300,
    now: () => nowMs,
    stores,
    ...overrides,
  });
  return { middleware, stores, advance: (ms: number) => { nowMs += ms; } };
}

test('production defaults: 10 per session and 300 per address each minute', () => {
  assert.deepEqual(rateLimit.resolveAuthRefreshRateLimits({ NODE_ENV: 'production' }), { sessionPerMinute: 10, ipPerMinute: 300 });
  assert.deepEqual(
    rateLimit.resolveAuthRefreshRateLimits({
      NODE_ENV: 'production',
      DEFT_AUTH_REFRESH_SESSION_RATE_LIMIT_PER_MINUTE: '20',
      DEFT_AUTH_REFRESH_IP_RATE_LIMIT_PER_MINUTE: '600',
    }),
    { sessionPerMinute: 20, ipPerMinute: 600 },
  );
});

test('12 sessions from one address refreshing in the same second all succeed', async () => {
  const { middleware } = limiter();
  const app = appWith(middleware);
  const responses = await Promise.all(Array.from({ length: 12 }, () => refresh(app, refreshToken())));
  assert.deepEqual(responses.map((r) => r.status), Array(12).fill(200));
  for (const response of responses) assert.deepEqual(await response.json(), { ok: true, sawToken: true });
});

test('one session hammering refresh is limited for that session only, with Retry-After', async () => {
  const { middleware, advance } = limiter();
  const app = appWith(middleware);
  const sid = randomUUID();
  // Each successful refresh rotates the token; every rotation of one session shares its budget.
  for (let i = 0; i < 10; i++) assert.equal((await refresh(app, refreshToken(sid))).status, 200, `refresh ${i + 1}`);
  advance(15_000);
  const limited = await refresh(app, refreshToken(sid));
  assert.equal(limited.status, 429);
  assert.deepEqual(await limited.json(), { error: 'Too many requests. Try again shortly.', code: 'RATE_LIMITED' });
  assert.equal(limited.headers.get('Retry-After'), '45');
  // Another person on the same address is unaffected.
  assert.equal((await refresh(app, refreshToken())).status, 200);
  // The session recovers once its window has passed.
  advance(45_000);
  assert.equal((await refresh(app, refreshToken(sid))).status, 200);
});

test('the per-address ceiling limits every refresh from one address, valid or not', async () => {
  const { middleware, advance } = limiter({ ipLimit: 5 });
  const app = appWith(middleware);
  assert.equal((await refresh(app, refreshToken())).status, 200);
  assert.equal((await refresh(app, 'forged.token.value')).status, 200, 'an unverifiable token reaches the route, which refuses it');
  assert.equal((await refresh(app, refreshToken(randomUUID(), 'wrong-secret'))).status, 200);
  assert.equal((await refresh(app, null)).status, 200);
  assert.equal((await refresh(app, refreshToken())).status, 200);
  advance(1_000);
  const limited = await refresh(app, refreshToken());
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('Retry-After'), '59');
  assert.equal((await refresh(app, refreshToken(), '198.51.100.20')).status, 200, 'another address has its own ceiling');
});

test("refreshes refused at one session's limit do not use up the address ceiling for everyone else", async () => {
  const { middleware } = limiter({ ipLimit: 15 });
  const app = appWith(middleware);
  const hammer = randomUUID();
  const statuses = [];
  for (let i = 0; i < 300; i++) statuses.push((await refresh(app, refreshToken(hammer))).status);
  assert.equal(statuses.filter((status) => status === 200).length, 10);
  // The 290 refused requests counted nothing towards the ceiling: five more people still get in.
  for (let i = 0; i < 5; i++) assert.equal((await refresh(app, refreshToken())).status, 200, `person ${i + 1}`);
  assert.equal((await refresh(app, refreshToken())).status, 429, 'the ceiling still holds at 15');
});

test('once the address ceiling is reached, further requests are refused before their token is checked', async () => {
  const { middleware, stores } = limiter({ ipLimit: 2 });
  const app = appWith(middleware);
  assert.equal((await refresh(app, refreshToken())).status, 200);
  assert.equal((await refresh(app, refreshToken())).status, 200);
  assert.equal(stores.session.size, 2);
  assert.equal((await refresh(app, refreshToken())).status, 429);
  assert.equal(stores.session.size, 2, 'a refused request makes no session bucket');
});

function streamedRefresh(app: Hono, text: string, address = '203.0.113.10') {
  // A streamed body has no Content-Length, so body-limit middleware reads the stream itself.
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } });
  return app.fetch(new Request('http://api.test/api/auth/refresh', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    duplex: 'half',
  } as RequestInit), { incoming: { socket: { remoteAddress: address } } });
}

test('the limiter leaves the request body readable by a later body limit and the route', async () => {
  const { middleware, stores } = limiter();
  const app = new Hono();
  app.use('/api/auth/refresh', middleware);
  app.use('*', bodyLimit({ maxSize: 64 * 1024 }));
  app.post('/api/auth/refresh', async (c) => {
    const body = await c.req.json().catch(() => null) as { refreshToken?: unknown } | null;
    return c.json({ sawToken: typeof body?.refreshToken === 'string' });
  });
  const response = await streamedRefresh(app, JSON.stringify({ refreshToken: refreshToken() }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { sawToken: true });
  assert.equal(stores.session.size, 1, 'the session was still counted');
});

test('a refresh body padded past 16 KB is refused, so padding cannot get around the session limit', async () => {
  const { middleware, stores } = limiter();
  const app = appWith(middleware);
  const padded = JSON.stringify({ refreshToken: refreshToken(), padding: 'x'.repeat(20 * 1024) });
  for (const send of [streamedRefresh, (target: Hono, text: string) => target.fetch(new Request('http://api.test/api/auth/refresh', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: text,
  }), { incoming: { socket: { remoteAddress: '203.0.113.10' } } })]) {
    const response = await send(app, padded);
    assert.equal(response.status, 413);
    const body = await response.json() as { error?: unknown; code?: unknown };
    assert.equal(typeof body.error, 'string');
    assert.equal(body.code, 'VALIDATION_ERROR');
  }
  assert.equal(stores.session.size, 0);
  assert.equal([...stores.ip.values()].reduce((sum, bucket) => sum + bucket.count, 0), 2, 'refused bodies still count towards the address ceiling');
  // A declared Content-Length over the cap is refused before any of the body is read.
  const declared = await app.fetch(new Request('http://api.test/api/auth/refresh', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': '20000' },
    body: JSON.stringify({ refreshToken: refreshToken() }),
  }), { incoming: { socket: { remoteAddress: '203.0.113.10' } } });
  assert.equal(declared.status, 413);
  assert.equal(stores.session.size, 0);
  // A real refresh body (the longest token allowed is 8192 characters) is well under the cap.
  const longest = JSON.stringify({ refreshToken: 'a'.repeat(8192) });
  assert.equal((await streamedRefresh(app, longest)).status, 200);
});

test('a token with a forged session id never gets a session budget of its own', async () => {
  const { middleware, stores } = limiter();
  const app = appWith(middleware);
  for (let i = 0; i < 20; i++) await refresh(app, refreshToken(randomUUID(), 'attacker-secret'));
  assert.equal(stores.session.size, 0);
});

test('limiter keys never contain a refresh token, its signature or its session id', async () => {
  const { middleware, stores } = limiter();
  const app = appWith(middleware);
  const sid = randomUUID();
  const token = refreshToken(sid);
  const logged: string[] = [];
  const capture = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
  const originals = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
  Object.assign(console, { log: capture, info: capture, warn: capture, error: capture, debug: capture });
  try {
    for (let i = 0; i < 12; i++) await refresh(app, token);
  } finally {
    Object.assign(console, originals);
  }
  const keys = [...stores.session.keys(), ...stores.ip.keys()];
  assert.equal(stores.session.size, 1);
  const secrets = [token, token.split('.')[2]!, sid];
  for (const text of [...keys, ...logged]) {
    for (const secret of secrets) assert.ok(!text.includes(secret), `"${text}" must not include a token or session id`);
  }
});

test('signup and reset-password keep the shared per-address auth limit; refresh and forgot-password do not spend it', async () => {
  const app = new Hono();
  app.use('/api/auth/signup', rateLimit.authLimiter);
  app.use('/api/auth/reset-password', rateLimit.authLimiter);
  app.use('/api/auth/forgot-password', rateLimit.forgotPasswordLimiter);
  app.use('/api/auth/refresh', rateLimit.authRefreshLimiter);
  app.post('/api/auth/*', (c) => c.json({ ok: true }));
  const send = (path: string, body: unknown) => app.fetch(new Request(`http://api.test${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }), { incoming: { socket: { remoteAddress: '192.0.2.44' } } });

  for (let i = 0; i < 12; i++) assert.equal((await send('/api/auth/refresh', { refreshToken: refreshToken() })).status, 200);
  for (let i = 0; i < 12; i++) assert.equal((await send('/api/auth/forgot-password', {})).status, 200);
  assert.equal((await send('/api/auth/signup', {})).status, 200);
  assert.equal((await send('/api/auth/reset-password', {})).status, 200);
  assert.equal((await send('/api/auth/signup', {})).status, 200);
  const limited = await send('/api/auth/reset-password', {});
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('Retry-After')) >= 1);
});

test('the API mounts the session limiter on refresh and keeps the auth limiter on the other routes', async () => {
  const source = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8');
  assert.match(source, /app\.use\('\/api\/auth\/refresh', authRefreshLimiter\);/);
  assert.doesNotMatch(source, /app\.use\('\/api\/auth\/refresh', authLimiter\);/);
  for (const path of ['/api/auth/signup', '/api/auth/logout', '/api/auth/reset-password', '/api/app-developer/*']) {
    assert.ok(source.includes(`app.use('${path}', authLimiter);`), `${path} keeps authLimiter`);
  }
});

test('the web app, on another origin, can read Retry-After on a 429', async () => {
  // Retry-After is not a CORS-safelisted response header: unless it is
  // exposed, the browser hides it and the web client cannot wait as asked.
  const source = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8');
  const exposed = source.match(/exposeHeaders:\s*\[([^\]]*)\]/);
  assert.ok(exposed, 'the CORS policy lists exposed headers');
  assert.match(exposed[1], /'Retry-After'/);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { Hono } from 'hono';

process.env.DEFT_INVITE_TRUSTED_PROXIES = '10.0.0.2';
process.env.DEFT_OAUTH_REGISTER_IP_RATE_LIMIT_PER_MINUTE = '2';
process.env.DEFT_OAUTH_REGISTER_GLOBAL_RATE_LIMIT_PER_MINUTE = '4';
process.env.DEFT_OAUTH_TOKEN_IP_RATE_LIMIT_PER_MINUTE = '3';
process.env.DEFT_OAUTH_TOKEN_GLOBAL_RATE_LIMIT_PER_MINUTE = '6';

const { oauthPublicRoutes } = await import('../src/routes/oauth-mcp.js');
const rateLimitMod = await import('../src/middleware/rate-limit.js');

const app = new Hono();
app.route('/oauth', oauthPublicRoutes);

async function postFrom(path: string, body: unknown, clientIp: string) {
  return app.fetch(
    new Request(`http://test${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': clientIp,
      },
      body: JSON.stringify(body),
    }),
    { incoming: { socket: { remoteAddress: '10.0.0.2' } } },
  );
}

test('resolveOAuthPublicRateLimits sets separate production defaults and honors env overrides', () => {
  const resolveLimits = (rateLimitMod as any).resolveOAuthPublicRateLimits as (
    env: Record<string, string | undefined>,
    prod: boolean,
  ) => { registerIp: number; registerGlobal: number; tokenIp: number; tokenGlobal: number };
  assert.equal(typeof resolveLimits, 'function', 'resolveOAuthPublicRateLimits must be exported');

  assert.deepEqual(resolveLimits({}, true), {
    registerIp: 10,
    registerGlobal: 300,
    tokenIp: 120,
    tokenGlobal: 1200,
  });

  assert.deepEqual(resolveLimits({ DEFT_OAUTH_PUBLIC_RATE_LIMIT_PER_MINUTE: '45' }, true), {
    registerIp: 45,
    registerGlobal: 45,
    tokenIp: 45,
    tokenGlobal: 45,
  });

  assert.deepEqual(
    resolveLimits(
      {
        DEFT_OAUTH_PUBLIC_RATE_LIMIT_PER_MINUTE: '45',
        DEFT_OAUTH_REGISTER_IP_RATE_LIMIT_PER_MINUTE: '8',
        DEFT_OAUTH_REGISTER_GLOBAL_RATE_LIMIT_PER_MINUTE: '200',
        DEFT_OAUTH_TOKEN_GLOBAL_RATE_LIMIT_PER_MINUTE: '900',
      },
      true,
    ),
    {
      registerIp: 8,
      registerGlobal: 200,
      tokenIp: 45,
      tokenGlobal: 900,
    },
  );
});

test('exhausting /register per-IP and global limits returns 429 on /register while /token and /revoke still answer normally', async () => {
  // Noisy IP uses its 2/min /register per-IP quota (validation 400 proves request passed limiter).
  for (let i = 0; i < 2; i++) {
    const res = await postFrom('/oauth/register', {}, '198.51.100.10');
    assert.equal(res.status, 400, `register attempt ${i + 1} from noisy IP should pass limiter`);
  }

  // 3rd /register request from noisy IP hits /register per-IP 429.
  const noisyBlocked = await postFrom('/oauth/register', {}, '198.51.100.10');
  assert.equal(noisyBlocked.status, 429, 'noisy IP should get 429 on /register');
  assert.equal((await noisyBlocked.json() as any).error, 'temporarily_unavailable');

  // Even for that same IP, /token is on its own bucket and answers normally.
  const tokenFromNoisy = await postFrom('/oauth/token', {}, '198.51.100.10');
  assert.equal(tokenFromNoisy.status, 400, '/token must not share the /register per-IP bucket');

  // A second IP still has /register global capacity (rejected noisy requests must not burn global budget).
  for (let i = 0; i < 2; i++) {
    const res = await postFrom('/oauth/register', {}, '198.51.100.20');
    assert.equal(res.status, 400, `register attempt ${i + 1} from second IP should pass limiter`);
  }

  // Now /register global budget (4) is exhausted: a fresh 3rd IP gets 429 on /register.
  const registerGlobalBlocked = await postFrom('/oauth/register', {}, '198.51.100.30');
  assert.equal(registerGlobalBlocked.status, 429, '/register at global limit must return 429');
  assert.equal((await registerGlobalBlocked.json() as any).error, 'temporarily_unavailable');

  // With /register at its global limit, /token and /revoke still answer normally.
  const tokenHealthy = await postFrom('/oauth/token', {}, '198.51.100.30');
  assert.equal(tokenHealthy.status, 400, '/token must answer normally while /register is at its global limit');

  const revokeHealthy = await postFrom('/oauth/revoke', {}, '198.51.100.30');
  assert.equal(revokeHealthy.status, 200, '/revoke must answer normally while /register is at its global limit');
  assert.deepEqual(await revokeHealthy.json(), { ok: true });
});

test('/token and /revoke enforce their own per-IP and global budgets independently of /register', async () => {
  // 198.51.100.30 already used 2 of its 3/min /token+/revoke per-IP budget above; 3rd passes, 4th is 429.
  const third = await postFrom('/oauth/revoke', {}, '198.51.100.30');
  assert.equal(third.status, 200);

  const fourthSameIp = await postFrom('/oauth/token', {}, '198.51.100.30');
  assert.equal(fourthSameIp.status, 429, 'noisy IP on /token+/revoke should hit its own per-IP limit');

  // Global /token+/revoke budget so far: 1 (from .10) + 3 (from .30) = 4 of 6.
  // Two requests from a fresh IP pass; the 7th global request from another IP hits global 429.
  for (let i = 0; i < 2; i++) {
    const res = await postFrom('/oauth/revoke', {}, '198.51.100.40');
    assert.equal(res.status, 200);
  }
  const tokenGlobalBlocked = await postFrom('/oauth/token', {}, '198.51.100.50');
  assert.equal(tokenGlobalBlocked.status, 429, '/token+/revoke global budget should cap across distinct IPs');
});

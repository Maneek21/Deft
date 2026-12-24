/**
 * Asking for a password reset has a limit of its own, with the API's real
 * middleware (src/index.ts): it uses up nothing that signing up, signing out or
 * setting a new password needs.
 *
 * Run: pnpm --filter @deft/api test test/forgot-password-limit-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.DEFT_AUTH_RATE_LIMIT_PER_MINUTE = '3';
delete process.env.DEFT_INVITE_TRUSTED_PROXIES;

test('thirty requests a minute from one address, and the other pages stay usable', async () => {
  const { app } = await import('../src/index.js');
  const post = (path: string, peer: string) => app.fetch(new Request(`http://api.test/api/auth/${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  }), { incoming: { socket: { remoteAddress: peer } } });
  for (let i = 0; i < 30; i += 1) assert.equal((await post('forgot-password', '192.0.2.51')).status, 200, `request ${i + 1}`);
  const limited = await post('forgot-password', '192.0.2.51');
  assert.equal(limited.status, 429);
  assert.equal((await limited.json() as { code: string }).code, 'RATE_LIMITED');
  assert.ok(Number(limited.headers.get('Retry-After')) >= 1);
  assert.equal((await post('forgot-password', '192.0.2.52')).status, 200, 'another address has its own');

  // The three requests these pages share are all still there.
  assert.equal((await post('signup', '192.0.2.51')).status, 400);
  assert.equal((await post('logout', '192.0.2.51')).status, 200);
  assert.equal((await post('reset-password', '192.0.2.51')).status, 400);
  assert.equal((await post('signup', '192.0.2.51')).status, 429);
});

/**
 * What the routes answer while too many passwords wait to be checked
 * (lib/password-hashing.ts): 429 in the form of the other limits, with nothing
 * changed, and the usual answers again afterwards.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/password-line-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import jwt from 'jsonwebtoken';
import { closeDb } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { _setPasswordWorkerForTest, comparePassword, MAX_WAITING_PASSWORDS, PASSWORDS_BUSY, stopPasswordHashing } from '../src/lib/password-hashing.js';
import { accountMailWorld, PASSWORD } from './fixtures/account-mail.js';

let world: Awaited<ReturnType<typeof accountMailWorld>>;
before(async () => { world = await accountMailWorld(); world.fresh({}); });
after(async () => { await stopPasswordHashing(); await world?.close(); await closeDb(); });

test('sign-in, reset, change and invitation say try again while the line is full', async () => {
  const { inviteRoutes } = await import('../src/routes/invites.js');
  const invites = new Hono().route('/api/invites', inviteRoutes);
  const as = await world.session('member');
  const login = (email: string, password = PASSWORD) => world.call('POST', '/api/auth/login', { body: { email, password } });
  const signed = (claims: object) => jwt.sign(claims, env.JWT_SECRET, { algorithm: 'HS256', expiresIn: 60 });
  const reset = signed({ id: world.id.member, org_id: world.orgId, purpose: 'password-reset', password_version: 0 });
  const invite = signed({ user_id: world.id.member, org_id: world.orgId, purpose: 'invite-accept' });
  const change = () => world.call('PATCH', '/api/auth/password', { as, body: { current_password: 'wrong-password', new_password: 'Another-made-up-1' } });

  _setPasswordWorkerForTest(new URL("data:text/javascript,import { parentPort } from 'node:worker_threads'; parentPort.on('message', () => {});"));
  const held = Array.from({ length: MAX_WAITING_PASSWORDS + 1 }, () => comparePassword('x', 'x').catch(() => null));
  const busy = { status: 429, body: PASSWORDS_BUSY };
  assert.deepEqual(await login(world.address('member')), busy);
  assert.deepEqual(await world.call('POST', '/api/auth/reset-password', { body: { token: reset, password: 'Another-made-up-1' } }), busy);
  assert.deepEqual(await change(), busy);
  const accepted = await invites.request('/api/invites/accept', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: invite, password: 'Another-made-up-1' }),
  });
  assert.deepEqual({ status: accepted.status, body: await accepted.json() }, busy);
  const nobody = () => login(`nobody-${world.s}@test.local`);
  assert.deepEqual(await nobody(), busy, 'an unknown address, like any other');

  await stopPasswordHashing();
  await Promise.all(held);
  _setPasswordWorkerForTest();
  const refused = { status: 401, body: { error: 'Invalid credentials', code: 'INVALID_CREDENTIALS' } };
  assert.equal((await login(world.address('member'))).status, 200, 'the old password still works');
  assert.deepEqual(await nobody(), refused);
  assert.deepEqual(await login(world.address('member'), 'wrong-password'), refused);
  assert.equal((await change()).body.code, 'INVALID_PASSWORD');
});

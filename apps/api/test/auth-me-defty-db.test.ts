/**
 * M9 fix round 1 (I2): the web names Defty "Defty" for every viewer (the M4
 * ruling: Defty is the workspace's assistant, not a person). GET
 * /api/auth/me, which every signed-in viewer loads at startup, tells the web
 * Defty's user id as `org.defty_user_id`, resolved by Defty's system email
 * plus agent kind. A guest who shares no chat with Defty gets it too, while
 * the people list still hides Defty from them, as it hides anyone else.
 *
 *   pnpm --filter @deft/api test test/auth-me-defty-db.test.ts
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = !url;

const { authRoutes } = await import('../src/routes/auth.js');
const { memberRoutes } = await import('../src/routes/members.js');
const { createWebSession } = await import('../src/lib/web-sessions.js');
const { ensureDeftyMembership } = await import('../src/lib/ensure-defty-membership.js');
const { closeDb } = await import('../src/lib/db.js');

let fx: DrivesFixture;
let deftyId: string;
const app = new Hono();
app.route('/api/auth', authRoutes);

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('m9me', { routes: [{ path: '/api/members', app: memberRoutes }] });
  deftyId = await ensureDeftyMembership(fx.orgId);
});

after(async () => {
  if (skip) return;
  if (fx) {
    await fx.client.query('DELETE FROM web_sessions WHERE org_id = $1', [fx.orgId]);
    await fx.teardown();
  }
  await closeDb();
});

async function me(userId: string): Promise<{ status: number; body: any }> {
  const { rows: [person] } = await fx.client.query('SELECT email FROM users WHERE id = $1', [userId]);
  const session = await createWebSession({ id: userId, org_id: fx.orgId, email: person.email });
  const res = await app.request('/api/auth/me', { headers: { Authorization: `Bearer ${session.accessToken}` } });
  return { status: res.status, body: await res.json() };
}

test('GET /api/auth/me gives every signed-in viewer Defty\'s user id, a guest who shares no chat with Defty included', { skip }, async () => {
  const { guest, member } = fx.people;
  // The guest shares no chat with Defty, so the people list hides Defty from them.
  const members = await (await fx.request(guest, 'GET', '/api/members')).json() as Array<{ id: string }>;
  assert.equal(members.some((person) => person.id === deftyId), false, 'the people rule hides Defty from the guest');

  for (const viewer of [guest, member]) {
    const { status, body } = await me(viewer);
    assert.equal(status, 200);
    assert.equal(body.org.defty_user_id, deftyId, 'Defty is named by id at startup');
    assert.equal(body.org.id, fx.orgId);
  }
});

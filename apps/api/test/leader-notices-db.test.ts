// The team pulse, a strain alert and the weekly team digest are written for
// the owners and admins of a workspace. Somebody who no longer is one doesn't
// see the old ones either: not in the notifications, not in the Inbox, not in
// a count, and one that was just written does not reach them live.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { notifications } from '@deft/db/schema';
import { syncNotificationToAttention } from '../src/lib/attention.js';
import { closeDb, db } from '../src/lib/db.js';
import { emitVisibleNotifications } from '../src/lib/notification-delivery.js';
import { attentionRoutes } from '../src/routes/attention.js';
import { inboxRoutes } from '../src/routes/inbox.js';
import { notificationRoutes } from '../src/routes/notifications.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const c = new pg.Client({ connectionString: url ?? undefined });
const org = randomUUID(), otherOrg = randomUUID(), person = randomUUID();
const notices = { pulse: randomUUID(), strain: randomUUID(), digest: randomUUID(), plain: randomUUID() };

before(async () => {
  if (skip) return;
  await c.connect();
  for (const one of [org, otherOrg]) await c.query('INSERT INTO orgs (id, name, slug) VALUES ($1, $1, $1)', [one]);
  await c.query("INSERT INTO users (id, email, name) VALUES ($1, $2, 'Lee Leader')", [person, `leader-${person}@test.local`]);
  // An owner elsewhere, all the time.
  for (const [where, role] of [[org, 'admin'], [otherOrg, 'owner']]) {
    await c.query('INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, true)', [where, person, role]);
  }
  for (const [id, title, metadata] of [
    [notices.pulse, 'Your daily team pulse is ready', { type: 'manager_pulse', redCount: 1 }],
    [notices.strain, 'Signs of strain detected for Sam', { type: 'burnout_alert', confidence: 4 }],
    [notices.digest, 'Weekly Team Digest', { digest_full: 'What everyone did' }],
    [notices.plain, 'Something else', { type: 'other' }],
  ] as const) {
    await c.query("INSERT INTO notifications (id, org_id, user_id, type, title, body, link, metadata) VALUES ($1, $2, $3, 'system', $4, 'Words', '/dashboard', $5)",
      [id, org, person, title, JSON.stringify(metadata)]);
    const [row] = await db.select().from(notifications).where(eq(notifications.id, id));
    await syncNotificationToAttention(row!, { deliver: false });
  }
});

after(async () => {
  if (!skip) {
    for (const table of ['attention_items', 'notifications', 'org_members']) await c.query(`DELETE FROM ${table} WHERE org_id = ANY($1)`, [[org, otherOrg]]);
    await c.query('DELETE FROM users WHERE id = $1', [person]);
    await c.query('DELETE FROM orgs WHERE id = ANY($1)', [[org, otherOrg]]);
    await c.end();
  }
  await closeDb();
});

async function read(path: string) {
  const app = new Hono();
  app.use('*', async (ctx, next) => {
    // The session still says what they were: the membership counts.
    ctx.set('user', { id: person, org_id: org, email: `leader-${person}@test.local`, sid: 's', role: 'admin' } as never);
    await next();
  });
  app.route('/api/notifications', notificationRoutes);
  app.route('/api/inbox', inboxRoutes);
  app.route('/api/attention', attentionRoutes);
  const answer = await app.request(path);
  const text = await answer.text();
  assert.equal(answer.status, 200, `${path}: ${text}`);
  return { body: JSON.parse(text), text };
}

test('the notices for leaders are shown while the reader is an owner or an admin', { skip }, async () => {
  for (const [role, leads] of [['admin', true], ['guest', false], ['member', false], ['owner', true], ['guest', false]] as const) {
    await c.query('UPDATE org_members SET role = $3 WHERE org_id = $1 AND user_id = $2', [org, person, role]);
    const expected = leads ? Object.values(notices) : [notices.plain];
    const list = await read('/api/notifications');
    assert.deepEqual(list.body.notifications.map((row: { id: string }) => row.id).sort(), [...expected].sort(), role);
    assert.equal(list.body.unread_count, expected.length, `${role}, unread`);
    assert.equal((await read('/api/inbox?kind=system&count_only=1')).body.unread_count, expected.length, `${role}, Inbox count`);
    for (const { text } of [list, await read('/api/inbox?kind=system'), await read('/api/attention')]) {
      assert.deepEqual(['Something else', 'team pulse', 'Signs of strain', 'Weekly Team Digest'].map((words) => text.includes(words)), [true, leads, leads, leads], role);
      if (!leads) assert.equal(text.includes('What everyone did'), false, role);
    }
    const live = await emitVisibleNotifications(Object.values(notices).map((id) => ({ id, org_id: org, user_id: person })));
    assert.equal(live, expected.length, `${role}, live`);
    for (const id of Object.values(notices)) {
      const shown = await emitVisibleNotifications([{ id, org_id: org, user_id: person }]);
      assert.equal(shown, expected.includes(id) ? 1 : 0, `${role}, live, one alone`);
    }
  }
});

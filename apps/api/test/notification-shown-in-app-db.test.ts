/**
 * A notification shown as an in-app pop-up in a focused tab is not also sent as a browser alert (169), through the
 * real notifications route, attention projection and push delivery:
 *
 * - POST /api/notifications/:id/shown marks only the caller's own notification, and is safe to repeat.
 * - POST /api/notifications/shown does so for up to 100 at once, and answers the same whatever the ids are.
 * - Just before a browser alert leaves, one whose notification was shown in the app is held ("shown_in_app"); the
 *   Inbox item stays, still unseen.
 * - One that was not shown is sent as before, including a later notification merged into the same Inbox item.
 *
 * Made-up people only.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import webpush from 'web-push';
import { closeDb } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const org = randomUUID();
const people: string[] = [];
let client: pg.Client;
let routes: Hono;
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const sends: unknown[] = [];
const originalSend = webpush.sendNotification;
const originalSettings = {
  VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY,
  VAPID_PRIVATE_KEY: env.VAPID_PRIVATE_KEY,
  VAPID_SUBJECT: env.VAPID_SUBJECT,
};
const q = (text: string, values: unknown[] = []) => client.query(text, values);

async function person(name: string) {
  const id = randomUUID(); people.push(id);
  await q(`INSERT INTO users(id,email,name,kind,is_agent,notification_preferences) VALUES($1,$2,$3,'human',false,$4)`,
    [id, `${id}@example.test`, name, { push: { enabled: true, chat: true, tasks: true } }]);
  await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), org, id]);
  return id;
}

const shown = (actor: string, id: string) => post(actor, `/${id}/shown`);
const shownTogether = (actor: string, ids: unknown) => post(actor, '/shown', { ids });

async function post(actor: string, path: string, body?: unknown) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: actor, org_id: org, email: `${actor}@example.test`, sid: `shown-${actor}`, role: 'member' } as never);
    await next();
  });
  app.route('/api/notifications', routes);
  return app.request(`/api/notifications${path}`, {
    method: 'POST', ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }),
  });
}

async function notice(user: string, patch: { id?: string; type?: string; title?: string; metadata?: Record<string, unknown> } = {}) {
  const id = patch.id ?? randomUUID();
  await q(`INSERT INTO notifications(id,org_id,user_id,type,title,body,link,metadata) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [id, org, user, patch.type ?? 'task_assigned', patch.title ?? 'Ana Example assigned you YRD-4', 'Fix the gate', '/tasks?task=YRD-4',
      patch.metadata ?? { task_id: randomUUID() }]);
  return id;
}

/** Projects the notification into the Inbox and queues its browser alert, as the attention sync job does. */
async function queueAlert(notificationId: string) {
  const { db } = await import('../src/lib/db.js');
  const { notifications, attentionItems } = await import('@deft/db/schema');
  const { eq, sql } = await import('drizzle-orm');
  const { syncNotificationsToAttention } = await import('../src/lib/attention.js');
  const { scheduleAttentionDelivery } = await import('../src/lib/web-push.js');
  const rows = await db.select().from(notifications).where(eq(notifications.id, notificationId));
  await syncNotificationsToAttention(rows, { deliver: false });
  const [item] = await db.select().from(attentionItems)
    .where(sql`${attentionItems.org_id} = ${org} AND ${attentionItems.metadata}->>'legacy_notification_id' = ${notificationId}`);
  assert(item, 'the notification is in the Inbox');
  const delivery = await scheduleAttentionDelivery(item);
  assert(delivery, 'a browser alert is queued for it');
  return { item, delivery };
}

let lee = '', max = '';

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (error) { unavailable = String(error); return; }
  const keys = webpush.generateVAPIDKeys();
  Object.assign(env, { VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: 'mailto:push-test@example.test' });
  (webpush as { sendNotification: unknown }).sendNotification = async (_subscription: unknown, body: unknown) => {
    sends.push(body);
    return { statusCode: 201, body: '', headers: {} };
  };
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [org, 'Shown in app', `shown-in-app-${org}`]);
  lee = await person('Lee Example');
  max = await person('Max Example');
  const { protectPushSubscription } = await import('../src/lib/push-subscription.js');
  const subscription = protectPushSubscription({ endpoint: `https://fcm.googleapis.com/fcm/send/shown-in-app-${org}`, p256dh: keys.publicKey, auth: 'abcdefghijklmnop' });
  await q(`INSERT INTO web_push_subscriptions(id,org_id,user_id,endpoint,endpoint_hash,p256dh,auth) VALUES($1,$2,$3,$4,$5,$6,$7)`,
    [randomUUID(), org, lee, subscription.endpoint, subscription.endpoint_hash, subscription.p256dh, subscription.auth]);
  routes = (await import('../src/routes/notifications.js')).notificationRoutes;
});

after(async () => {
  Object.assign(env, originalSettings);
  (webpush as { sendNotification: unknown }).sendNotification = originalSend;
  if (client && !unavailable) {
    for (const table of ['job_queue', 'attention_deliveries', 'attention_events', 'attention_items', 'notifications', 'web_push_subscriptions']) {
      await q(`DELETE FROM ${table} WHERE org_id=$1`, [org]).catch(() => undefined);
    }
    await q('DELETE FROM org_members WHERE org_id=$1', [org]);
    await q('DELETE FROM orgs WHERE id=$1', [org]);
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [people]);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});

test('only your own notification can be marked shown, and marking it again is harmless', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await notice(lee);
  assert.equal((await shown(max, id)).status, 404, 'someone else\'s notification is not found');
  assert.equal((await q("SELECT metadata ? 'shown_in_app_at' AS shown FROM notifications WHERE id=$1", [id])).rows[0].shown, false);
  const unknown = await shown(max, randomUUID());
  assert.equal(unknown.status, 404, 'an unknown one is not found');
  assert.deepEqual(await unknown.json(), { error: 'Notification not found', code: 'NOT_FOUND' });
  const done = await shown(lee, id);
  assert.equal(done.status, 204);
  assert.equal(await done.text(), '', 'the answer carries no data');
  const first = (await q("SELECT metadata->>'shown_in_app_at' AS at, metadata->>'task_id' AS task, is_read FROM notifications WHERE id=$1", [id])).rows[0];
  assert(first.at, 'marked shown');
  assert(first.task, 'the rest of its metadata is kept');
  assert.equal(first.is_read, false, 'shown is not read');
  assert.equal((await shown(lee, id)).status, 204, 'again');
  const second = (await q("SELECT metadata->>'shown_in_app_at' AS at FROM notifications WHERE id=$1", [id])).rows[0];
  assert.equal(second.at, first.at, 'the first time is kept');
});

const shownAt = async (id: string) => (await q("SELECT metadata->>'shown_in_app_at' AS at FROM notifications WHERE id=$1", [id])).rows[0].at as string | null;

test('several are marked at once: only your own that you may see, the first time is kept, and the answer is always the same', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const [first, second, theirs] = [await notice(lee), await notice(lee), await notice(max)];
  // It names a chat Lee is not in, so Lee may not see it.
  const hidden = await notice(lee, { type: 'mention', metadata: { space_id: randomUUID() } });
  assert.equal((await shown(lee, first)).status, 204);
  assert.equal((await shown(lee, hidden)).status, 404);
  const at = await shownAt(first);
  const done = await shownTogether(lee, [second, first, theirs, hidden, second, randomUUID()]);
  assert.equal(done.status, 204);
  assert.equal(await done.text(), '');
  assert(await shownAt(second), 'marked');
  assert.equal(await shownAt(first), at, 'the first time is kept');
  assert.equal(await shownAt(theirs), null, 'someone else\'s is left alone');
  assert.equal(await shownAt(hidden), null, 'and so is one Lee may not see');
  assert((await q("SELECT metadata->>'task_id' AS task FROM notifications WHERE id=$1", [second])).rows[0].task, 'the rest of its metadata is kept');
  const none = await shownTogether(lee, [theirs, hidden, randomUUID()]);
  assert.deepEqual([none.status, await none.text()], [204, '']);
});

test('several take 1 to 100 ids', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await notice(lee);
  for (const ids of [undefined, null, id, [], [''], [7], ['x'.repeat(129)], Array.from({ length: 101 }, () => randomUUID())]) {
    const refused = await shownTogether(lee, ids);
    assert.equal(refused.status, 400);
    assert.deepEqual(await refused.json(), { error: 'Invalid input', code: 'VALIDATION_ERROR' });
  }
  assert.equal(await shownAt(id), null);
  assert.equal((await shownTogether(lee, [id, ...Array.from({ length: 99 }, () => randomUUID())])).status, 204);
  assert(await shownAt(id));
});

test('requests that name the same notifications in different orders all finish', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const ids = await Promise.all(Array.from({ length: 40 }, () => notice(lee)));
  const answers = await Promise.all(Array.from({ length: 12 }, (_, i) => shownTogether(lee, i % 2 ? ids : [...ids].reverse())));
  assert.deepEqual([...new Set(answers.map((answer) => answer.status))], [204]);
});

test('a browser alert for a notification already shown in the app is held; the Inbox item stays unseen', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { sendAttentionDelivery } = await import('../src/lib/web-push.js');
  const id = await notice(lee);
  const { item, delivery } = await queueAlert(id);
  assert.equal((await shown(lee, id)).status, 204);
  const before = sends.length;
  assert.deepEqual(await sendAttentionDelivery(delivery.id), { skipped: true, reason: 'shown_in_app' });
  assert.equal(sends.length, before, 'nothing was sent');
  const row = (await q('SELECT state FROM attention_items WHERE id=$1', [item.id])).rows[0];
  assert.equal(row.state, 'open_unseen', 'the Inbox item stays, unseen');
  assert.equal((await q('SELECT status FROM attention_deliveries WHERE id=$1', [delivery.id])).rows[0].status, 'suppressed');
});

test('a browser alert for a notification not shown in the app is sent as before, even after someone else tried to mark it', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { sendAttentionDelivery } = await import('../src/lib/web-push.js');
  const id = await notice(lee);
  const { delivery } = await queueAlert(id);
  const refused = await shown(max, id);
  assert.equal(refused.status, 404, 'Max cannot mark Lee\'s notification');
  assert.deepEqual(await refused.json(), { error: 'Notification not found', code: 'NOT_FOUND' }, 'the same plain 404 as an unknown id');
  const before = sends.length;
  const result = await sendAttentionDelivery(delivery.id) as { skipped?: boolean };
  assert.notEqual(result.skipped, true, JSON.stringify(result));
  assert.equal(sends.length, before + 1, 'sent');
});

test('a native mention\'s Inbox item finds its notice by the delivery id it is stored under', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { shownInApp } = await import('../src/lib/web-push.js');
  // lib/native-mentions.ts stores the notice under the delivery's id, and the item's source is that id; neither
  // carries legacy_notification_id.
  const delivery = randomUUID();
  await notice(lee, { id: delivery, type: 'mention', title: 'Ana Example mentioned you in #yard',
    metadata: { native_mention_delivery_id: delivery, native_mention_source: { kind: 'message', id: randomUUID() } } });
  const item = { org_id: org, user_id: lee, source_type: 'native_mention' as const, source_id: delivery,
    metadata: { native_mention_delivery_id: delivery, passive: true } };
  assert.equal(await shownInApp(item), false, 'not shown yet');
  // Marked as the route marks it (the route also checks the reader may still see a native notice's source, and
  // this made-up delivery has none).
  await q(`UPDATE notifications SET metadata = metadata || jsonb_build_object('shown_in_app_at', now()) WHERE id=$1`, [delivery]);
  assert.equal(await shownInApp(item), true, 'shown: its alert is held');
  assert.equal(await shownInApp({ ...item, user_id: max }), false, 'never for someone else');
});

test('a later notification merged into an Inbox item whose first one was shown is still sent', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { sendAttentionDelivery } = await import('../src/lib/web-push.js');
  // Two assignments of the same task are one Inbox item (task-assigned:<task>).
  const task = randomUUID();
  const first = await notice(lee, { metadata: { task_id: task } });
  const one = await queueAlert(first);
  assert.equal((await shown(lee, first)).status, 204);
  assert.deepEqual(await sendAttentionDelivery(one.delivery.id), { skipped: true, reason: 'shown_in_app' });
  const second = await notice(lee, { title: 'Max Example assigned you YRD-4', metadata: { task_id: task } });
  const two = await queueAlert(second);
  assert.equal(two.item.id, one.item.id, 'the same Inbox item');
  const before = sends.length;
  const result = await sendAttentionDelivery(two.delivery.id) as { skipped?: boolean };
  assert.notEqual(result.skipped, true, JSON.stringify(result));
  assert.equal(sends.length, before + 1, 'the new assignment, not shown, alerts');
});

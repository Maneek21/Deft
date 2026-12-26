/**
 * Each person chooses whether their phone and browser alerts show the text of
 * a chat message ("Show message text in alerts", on unless they turn it off).
 * Off, an alert still says who wrote and where, never what. The workspace
 * switch (PUSH_MESSAGE_PREVIEWS_ENABLED) still decides for everyone first.
 *
 * Made-up people: Ana writes, Ben receives the alerts.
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
const orgId = randomUUID();
const ids = { ana: randomUUID(), ben: randomUUID(), olive: randomUUID() };
const rooms = { design: randomUUID(), secret: randomUUID(), dm: randomUUID() };
const TEXT = 'The launch numbers are in: 42 signups.';
const GENERIC = 'Open Deft to review.';
let client: pg.Client | undefined;
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let seeded = false;
const sends: Array<{ title: string; body: string }> = [];
const originalSettings = {
  VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY,
  VAPID_PRIVATE_KEY: env.VAPID_PRIVATE_KEY,
  VAPID_SUBJECT: env.VAPID_SUBJECT,
  PUSH_MESSAGE_PREVIEWS_ENABLED: env.PUSH_MESSAGE_PREVIEWS_ENABLED,
};
const originalHosted = process.env.DEFT_HOSTED;
const originalSend = webpush.sendNotification;
let restoreLookup = () => {};
let duringLookup: (() => Promise<void>) | null = null;

const q = (text: string, values: unknown[] = []) => client!.query(text, values);

async function message(space: string, content = TEXT) {
  const id = randomUUID();
  await q('INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,$5)', [id, orgId, space, ids.ana, content]);
  return id;
}

async function item(recipient: string, messageId: string, kind = 'mention') {
  const id = randomUUID();
  await q(`INSERT INTO attention_items(id,org_id,user_id,kind,lane,dedupe_key,source_type,source_id,title,link)
    VALUES($1,$2,$3,$4,'needs_you',$5,'message',$6,'Ana Example mentioned you','/chat')`,
  [id, orgId, recipient, kind, `test:${id}`, messageId]);
  const { db } = await import('../src/lib/db.js');
  const { attentionItems } = await import('@deft/db/schema');
  const { eq } = await import('drizzle-orm');
  const [row] = await db.select().from(attentionItems).where(eq(attentionItems.id, id));
  return row!;
}

async function payload(recipient: string, messageId: string, messageText: boolean, kind?: string) {
  const { attentionPushPayload } = await import('../src/lib/web-push.js');
  return JSON.parse(await attentionPushPayload(await item(recipient, messageId, kind), { messageText })) as { title: string; body: string };
}

async function setBenText(value: boolean | null) {
  const push = value === null ? { enabled: true, chat: true } : { enabled: true, chat: true, message_previews: value };
  await q('UPDATE users SET notification_preferences=$1 WHERE id=$2', [{ push }, ids.ben]);
}

async function sendToBen(messageId: string) {
  const { sendAttentionDelivery } = await import('../src/lib/web-push.js');
  const attention = await item(ids.ben, messageId);
  const delivery = randomUUID();
  await q("INSERT INTO attention_deliveries(id,org_id,attention_item_id,user_id,channel) VALUES($1,$2,$3,$4,'web_push')",
    [delivery, orgId, attention.id, ids.ben]);
  assert.deepEqual(await sendAttentionDelivery(delivery), { sent: 1, failed: 0 });
  await q("UPDATE attention_deliveries SET sent_at = sent_at - interval '2 hours' WHERE org_id=$1 AND sent_at IS NOT NULL", [orgId]);
  return sends.at(-1)!;
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (error) { unavailable = String(error); return; }
  process.env.DEFT_HOSTED = 'true';
  const keys = webpush.generateVAPIDKeys();
  Object.assign(env, {
    VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey,
    VAPID_SUBJECT: 'mailto:push-test@example.test', PUSH_MESSAGE_PREVIEWS_ENABLED: true,
  });
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Alert text', `alert-text-${orgId}`]);
  const names = { [ids.ana]: 'Ana Example', [ids.ben]: 'Ben Example', [ids.olive]: 'Olive Example' };
  for (const id of Object.values(ids)) {
    await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)", [id, `${id}@example.test`, names[id]]);
    await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), orgId, id]);
  }
  const room = async (id: string, name: string, type: string, members: string[]) => {
    await q('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)', [id, orgId, name, type, ids.ana]);
    for (const user of members) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), id, user]);
  };
  await room(rooms.design, 'design', 'private', [ids.ana, ids.ben]);
  await room(rooms.secret, 'secret', 'private', [ids.ana]);
  await room(rooms.dm, 'ana-ben', 'dm', [ids.ana, ids.ben]);
  const { protectPushSubscription } = await import('../src/lib/push-subscription.js');
  const subscription = protectPushSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/alert-text', p256dh: keys.publicKey, auth: 'abcdefghijklmnop' });
  await q('INSERT INTO web_push_subscriptions(id,org_id,user_id,endpoint,endpoint_hash,p256dh,auth) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [randomUUID(), orgId, ids.ben, subscription.endpoint, subscription.endpoint_hash, subscription.p256dh, subscription.auth]);
  const { publicFetchDeps } = await import('../src/lib/public-http-fetch.js');
  const originalLookup = publicFetchDeps.lookup;
  restoreLookup = () => { publicFetchDeps.lookup = originalLookup; };
  publicFetchDeps.lookup = (async () => {
    // Something done "while the device's address is checked", once.
    const meanwhile = duringLookup;
    duringLookup = null;
    if (meanwhile) await meanwhile();
    return [{ address: '142.250.1.1', family: 4 }];
  }) as typeof publicFetchDeps.lookup;
  (webpush as { sendNotification: unknown }).sendNotification = async (_subscription: unknown, body: unknown) => {
    sends.push(JSON.parse(String(body)));
    return { statusCode: 201, body: '', headers: {} };
  };
  seeded = true;
});

after(async () => {
  Object.assign(env, originalSettings);
  (webpush as { sendNotification: unknown }).sendNotification = originalSend;
  restoreLookup();
  if (originalHosted === undefined) delete process.env.DEFT_HOSTED;
  else process.env.DEFT_HOSTED = originalHosted;
  if (seeded && client) {
    await q(`DELETE FROM job_queue WHERE name='attention-delivery' AND data->>'delivery_id' IN
      (SELECT id FROM attention_deliveries WHERE org_id=$1)`, [orgId]);
    await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [orgId]);
    for (const table of ['job_queue', 'notifications', 'web_push_subscriptions', 'attention_deliveries', 'attention_events', 'attention_items', 'messages', 'spaces', 'org_members']) {
      await q(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
    }
    await q('DELETE FROM orgs WHERE id=$1', [orgId]);
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [Object.values(ids)]);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});

test('with message text off, a channel alert says who and where, and none of the text', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await message(rooms.design);
  const shown = await payload(ids.ben, id, false);
  assert.equal(shown.title, 'Ana Example in #design');
  assert.equal(shown.body, 'New message');
  assert.equal(JSON.stringify(shown).includes('42 signups'), false);
  assert.equal((await payload(ids.ben, id, true)).body, TEXT, 'on, the same alert shows the text');
});

test('with message text off, a direct message alert names the sender only', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const shown = await payload(ids.ben, await message(rooms.dm), false, 'message');
  assert.equal(shown.title, 'Ana Example');
  assert.equal(shown.body, 'New message');
});

test('with message text off, an alert the person may not read still names nobody', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const shown = await payload(ids.olive, await message(rooms.secret), false);
  assert.equal(shown.title, 'Ana Example mentioned you');
  assert.equal(shown.body, GENERIC);
});

test('the workspace switch still comes first: off there, the person\'s choice changes nothing', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await message(rooms.design);
  env.PUSH_MESSAGE_PREVIEWS_ENABLED = false;
  try {
    for (const messageText of [true, false]) assert.equal((await payload(ids.ben, id, messageText)).body, GENERIC);
  } finally { env.PUSH_MESSAGE_PREVIEWS_ENABLED = true; }
});

test('a sent alert follows Ben\'s own setting: on by default, off when he turns it off', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await setBenText(null);
  assert.equal((await sendToBen(await message(rooms.design))).body, TEXT, 'never chosen: on');
  await setBenText(false);
  const off = await sendToBen(await message(rooms.design));
  assert.equal(off.title, 'Ana Example in #design');
  assert.equal(off.body, 'New message');
  await setBenText(true);
  assert.equal((await sendToBen(await message(rooms.design))).body, TEXT);
});

test('the push status tells the settings screen whether this workspace shows message text at all', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { pushRoutes } = await import('../src/routes/push.js');
  const hono = new Hono();
  hono.use('*', async (c, next) => { c.set('user', { id: ids.ben, org_id: orgId, role: 'member' } as any); await next(); });
  hono.route('/api/push', pushRoutes);
  for (const enabled of [true, false]) {
    env.PUSH_MESSAGE_PREVIEWS_ENABLED = enabled;
    const response = await hono.request('/api/push/status');
    assert.equal(response.status, 200);
    assert.equal((await response.json() as { message_previews: boolean }).message_previews, enabled);
  }
  env.PUSH_MESSAGE_PREVIEWS_ENABLED = true;
});

test('the push status says whether new mail can alert this person: only where an app may tell them', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { pushRoutes } = await import('../src/routes/push.js');
  const mailAlerts = async (user: string, org = orgId) => {
    const hono = new Hono();
    hono.use('*', async (c, next) => { c.set('user', { id: user, org_id: org, role: 'member' } as any); await next(); });
    hono.route('/api/push', pushRoutes);
    return (await (await hono.request('/api/push/status')).json() as { mail_alerts: boolean }).mail_alerts;
  };
  assert.equal(await mailAlerts(ids.ben), false);
  const { db } = await import('../src/lib/db.js');
  const { eq } = await import('drizzle-orm');
  const { appIntegrationNotificationPolicies: policies } = await import('@deft/db/schema');
  const [policy] = await db.insert(policies).values({
    id: randomUUID(), org_id: orgId, owner_user_id: ids.ben, installation_id: 'app', account_ref: 'inbox', store_key: 'mail', enabled: false,
  }).returning();
  try {
    assert.equal(await mailAlerts(ids.ben), false, 'turned off');
    await db.update(policies).set({ enabled: true }).where(eq(policies.id, policy!.id));
    assert.equal(await mailAlerts(ids.ben), true);
    assert.equal(await mailAlerts(ids.ana), false, 'another person');
    assert.equal(await mailAlerts(ids.ben, randomUUID()), false, 'another workspace');
  } finally {
    await db.delete(policies).where(eq(policies.id, policy!.id));
  }
});

test('message text turned off while the alert is on its way is honoured: the alert leaves without the text', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await setBenText(null);
  duringLookup = () => setBenText(false);
  const off = await sendToBen(await message(rooms.design));
  assert.equal(duringLookup, null, 'Ben turned it off while his phone\'s address was being checked');
  assert.equal(off.body, 'New message');
  assert.equal(JSON.stringify(off).includes('42 signups'), false, 'no part of the alert carries the text');
  await setBenText(null);
});

test('the payload reads the person\'s own setting with the message itself, at the moment it is built', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await message(rooms.design);
  await setBenText(false);
  const off = await payload(ids.ben, id, true);
  assert.equal(off.body, 'New message', 'off in the database: hidden even when the caller did not say so');
  await setBenText(null);
  assert.equal((await payload(ids.ben, id, true)).body, TEXT);
  assert.equal((await payload(ids.ben, id, false)).body, 'New message', 'a caller can only hide, never show');
});

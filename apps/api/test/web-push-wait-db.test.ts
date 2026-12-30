/**
 * A browser alert waits about 10 seconds before it leaves, whatever the kind
 * (a mention, an approval, an assigned task, anything else that used to wait
 * 2 to 15 minutes). The immediate kinds stay immediate, quiet hours still hold
 * an alert, and a message read on a computer within those seconds sends nothing.
 *
 * Made-up people: Ana writes, Ben receives the alerts.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import pg from 'pg';
import webpush from 'web-push';
import { closeDb } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const orgId = randomUUID();
const ids = { ana: randomUUID(), ben: randomUUID() };
const room = randomUUID();
let client: pg.Client | undefined;
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let seeded = false;
const sends: unknown[] = [];
const originalSettings = {
  VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY,
  VAPID_PRIVATE_KEY: env.VAPID_PRIVATE_KEY,
  VAPID_SUBJECT: env.VAPID_SUBJECT,
};
const originalHosted = process.env.DEFT_HOSTED;
const originalSend = webpush.sendNotification;
let restoreLookup = () => {};

const q = (text: string, values: unknown[] = []) => client!.query(text, values);

async function message(content = 'Can you look at the rota?') {
  const id = randomUUID();
  await q('INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,$5)', [id, orgId, room, ids.ana, content]);
  return id;
}

async function item(fields: { kind: string; priority?: string; source_type?: string; source_id?: string }) {
  const id = randomUUID();
  await q(`INSERT INTO attention_items(id,org_id,user_id,kind,lane,priority,dedupe_key,source_type,source_id,title,link)
    VALUES($1,$2,$3,$4,'needs_you',$5,$6,$7,$8,'Something for Ben','/inbox')`,
  [id, orgId, ids.ben, fields.kind, fields.priority ?? 'normal', `test:${id}`, fields.source_type ?? 'notification', fields.source_id ?? id]);
  const { db } = await import('../src/lib/db.js');
  const { attentionItems } = await import('@deft/db/schema');
  const { eq } = await import('drizzle-orm');
  const [row] = await db.select().from(attentionItems).where(eq(attentionItems.id, id));
  return row!;
}

/** Schedules Ben's alert for the item and answers how long it waits, in ms. */
async function waitFor(fields: Parameters<typeof item>[0]) {
  const { scheduleAttentionDelivery } = await import('../src/lib/web-push.js');
  const before = Date.now();
  const delivery = await scheduleAttentionDelivery(await item(fields));
  assert(delivery, `an alert is queued for ${fields.kind}`);
  return { wait: delivery.next_attempt_at!.getTime() - before, delivery };
}

async function setBen(push: Record<string, unknown>) {
  await q('UPDATE users SET notification_preferences=$1, timezone=$2 WHERE id=$3',
    [{ push: { enabled: true, chat: true, approvals: true, tasks: true, agents: true, calendar: true, ...push } }, 'UTC', ids.ben]);
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (error) { unavailable = String(error); return; }
  process.env.DEFT_HOSTED = 'true';
  const keys = webpush.generateVAPIDKeys();
  Object.assign(env, { VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: 'mailto:push-test@example.test' });
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Alert wait', `alert-wait-${orgId}`]);
  for (const [id, name] of [[ids.ana, 'Ana Example'], [ids.ben, 'Ben Example']]) {
    await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)", [id, `${id}@example.test`, name]);
    await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), orgId, id]);
  }
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'rota','private',$3)", [room, orgId, ids.ana]);
  for (const user of [ids.ana, ids.ben]) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, user]);
  await setBen({});
  const { protectPushSubscription } = await import('../src/lib/push-subscription.js');
  const subscription = protectPushSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/alert-wait', p256dh: keys.publicKey, auth: 'abcdefghijklmnop' });
  await q('INSERT INTO web_push_subscriptions(id,org_id,user_id,endpoint,endpoint_hash,p256dh,auth) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [randomUUID(), orgId, ids.ben, subscription.endpoint, subscription.endpoint_hash, subscription.p256dh, subscription.auth]);
  const { publicFetchDeps } = await import('../src/lib/public-http-fetch.js');
  const originalLookup = publicFetchDeps.lookup;
  restoreLookup = () => { publicFetchDeps.lookup = originalLookup; };
  publicFetchDeps.lookup = (async () => [{ address: '142.250.1.1', family: 4 }]) as typeof publicFetchDeps.lookup;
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

/** About 10 seconds: never less, and the time the call itself took is all the slack there is. */
function aboutTenSeconds(wait: number, what: string) {
  assert(wait >= 10_000 && wait <= 12_000, `${what} waits about 10 s, not ${wait} ms`);
}

test('a mention\'s alert waits about 10 seconds', async (t) => {
  if (unavailable) return t.skip(unavailable);
  aboutTenSeconds((await waitFor({ kind: 'mention', source_type: 'message', source_id: await message() })).wait, 'a mention');
});

test('an approval\'s alert waits about 10 seconds', async (t) => {
  if (unavailable) return t.skip(unavailable);
  aboutTenSeconds((await waitFor({ kind: 'approval', source_type: 'notification' })).wait, 'an approval');
});

test('an assigned task\'s alert waits about 10 seconds', async (t) => {
  if (unavailable) return t.skip(unavailable);
  aboutTenSeconds((await waitFor({ kind: 'task_assigned', source_type: 'notification' })).wait, 'an assigned task');
});

test('a high-priority alert, and any other kind that waited, waits about 10 seconds', async (t) => {
  if (unavailable) return t.skip(unavailable);
  aboutTenSeconds((await waitFor({ kind: 'blocked', priority: 'high' })).wait, 'a high-priority item');
  aboutTenSeconds((await waitFor({ kind: 'agent_failure', source_type: 'agent' })).wait, 'an agent failure');
});

test('a critical alert, a reminder and a huddle still leave at once', async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const fields of [{ kind: 'mention', priority: 'critical' }, { kind: 'reminder', source_type: 'calendar' }, { kind: 'huddle_started', source_type: 'space' }]) {
    const { wait } = await waitFor(fields);
    assert(wait <= 2_000, `${fields.kind}/${fields.priority ?? 'normal'} leaves at once, not after ${wait} ms`);
  }
});

test('quiet hours still hold an alert past the 10 seconds', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const now = new Date();
  const hhmm = (date: Date) => `${String(date.getUTCHours()).padStart(2, '0')}:${String(date.getUTCMinutes()).padStart(2, '0')}`;
  await setBen({ quiet_hours: { enabled: true, start: hhmm(new Date(now.getTime() - 60 * 60_000)), end: hhmm(new Date(now.getTime() + 60 * 60_000)) } });
  try {
    const { wait } = await waitFor({ kind: 'mention', source_type: 'message', source_id: await message() });
    assert(wait >= 45 * 60_000, `held by quiet hours, not sent after ${wait} ms`);
  } finally { await setBen({}); }
});

test('an alert can leave for an hour after it is due, including after quiet hours', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { sendAttentionDelivery } = await import('../src/lib/web-push.js');
  for (const minutes of [0, 59, 61, null]) {
    const { delivery } = await waitFor({ kind: 'task_assigned' });
    await q(`UPDATE attention_deliveries SET created_at = now() - interval '8 hours',
      next_attempt_at = now() - $2::int * interval '1 minute' WHERE id=$1`, [delivery.id, minutes]);
    const inbox = () => q('SELECT * FROM attention_items WHERE id=$1', [delivery.attention_item_id]);
    const before = await inbox();
    const count = sends.length;
    const result = await sendAttentionDelivery(delivery.id);
    if (minutes === null || minutes > 60) {
      assert.deepEqual(result, { skipped: true, reason: 'too_old' });
      assert.equal(sends.length, count);
      assert.equal((await q('SELECT status FROM attention_deliveries WHERE id=$1', [delivery.id])).rows[0].status, 'suppressed');
      assert.deepEqual((await inbox()).rows, before.rows);
    } else {
      assert.deepEqual(result, { sent: 1, failed: 0 });
      assert.equal(sends.length, count + 1);
    }
  }
});

test('an old message keeps its unread entry but only a push queued on time can leave after quiet hours', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { sendAttentionDelivery } = await import('../src/lib/web-push.js');
  const id = await message();
  await q("UPDATE messages SET created_at = now() - interval '26 hours' WHERE id=$1", [id]);
  const queue = async () => (await waitFor({ kind: 'mention', source_type: 'message', source_id: id })).delivery;
  const late = await queue();
  const before = sends.length;
  assert.deepEqual(await sendAttentionDelivery(late.id), { skipped: true, reason: 'too_old' });
  assert.equal(sends.length, before);
  const entry = await q('SELECT state FROM attention_items WHERE id=$1', [late.attention_item_id]);
  assert.equal(entry.rows[0].state, 'open_unseen');

  const held = await queue();
  await q("UPDATE attention_deliveries SET created_at = now() - interval '26 hours', next_attempt_at = now() WHERE id=$1", [held.id]);
  assert.deepEqual(await sendAttentionDelivery(held.id), { sent: 1, failed: 0 });
});

test('a name added to an old message by an edit still sends its push', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { sendAttentionDelivery } = await import('../src/lib/web-push.js');
  const id = await message();
  await q("UPDATE messages SET created_at = now() - interval '26 hours', edited_at = now() WHERE id=$1", [id]);
  const { delivery } = await waitFor({ kind: 'mention', source_type: 'message', source_id: id });
  assert.deepEqual(await sendAttentionDelivery(delivery.id), { sent: 1, failed: 0 });
});

test('a slow alert job and a late push share the same hour', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { sendAttentionDelivery } = await import('../src/lib/web-push.js');
  const id = await message();
  await q("UPDATE messages SET created_at = now() - interval '70 minutes' WHERE id=$1", [id]);
  const { delivery } = await waitFor({ kind: 'mention', source_type: 'message', source_id: id });
  await q(`UPDATE attention_deliveries SET created_at = now() - interval '30 minutes',
    next_attempt_at = now() - interval '30 minutes' WHERE id=$1`, [delivery.id]);
  assert.deepEqual(await sendAttentionDelivery(delivery.id), { skipped: true, reason: 'too_old' });
});

test('an old room alert uses its own message even when the Inbox shows a newer one', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { sendAttentionDelivery, scheduleAttentionDeliveries } = await import('../src/lib/web-push.js');
  const { roomAlertId, roomEntryKey, roomNoticeId } = await import('../src/lib/room-notice-ids.js');
  const earlier = await message();
  await q("UPDATE messages SET created_at = now() - interval '5 days' WHERE id=$1", [earlier]);
  const latest = await message('And Friday?');
  const entry = await item({ kind: 'message', source_type: 'message', source_id: latest });
  const notice = roomNoticeId(room, ids.ben);
  entry.dedupe_key = roomEntryKey(room);
  entry.metadata = { legacy_notification_id: notice, space_id: room, unseen_from: entry.version };
  await q('UPDATE attention_items SET dedupe_key=$2, metadata=$3 WHERE id=$1', [entry.id, entry.dedupe_key, entry.metadata]);
  await scheduleAttentionDeliveries([entry], { roomMessageId: earlier });
  const before = sends.length;
  assert.deepEqual(await sendAttentionDelivery(roomAlertId(notice, earlier)), { skipped: true, reason: 'too_old' });
  assert.equal(sends.length, before);
});

test('a mention read before its alert leaves sends nothing', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { sendAttentionDelivery } = await import('../src/lib/web-push.js');
  const { wait, delivery } = await waitFor({ kind: 'mention', source_type: 'message', source_id: await message() });
  aboutTenSeconds(wait, 'the mention');
  await q('UPDATE space_members SET last_read_at = now() WHERE space_id=$1 AND user_id=$2', [room, ids.ben]);
  const before = sends.length;
  assert.deepEqual(await sendAttentionDelivery(delivery.id), { skipped: true, reason: 'read_in_chat' });
  assert.equal(sends.length, before, 'no alert left');
  // Unread, the same wait ends in an alert.
  const unread = await waitFor({ kind: 'mention', source_type: 'message', source_id: await message('And Friday?') });
  await q("UPDATE messages SET created_at = now() + interval '1 second' WHERE id = (SELECT source_id FROM attention_items WHERE id=$1)", [unread.delivery.attention_item_id]);
  assert.deepEqual(await sendAttentionDelivery(unread.delivery.id), { sent: 1, failed: 0 });
  assert.equal(sends.length, before + 1);
});

test('past 8 alerts in an hour, a high-priority or approval alert still leaves; any other is dropped', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { sendAttentionDelivery } = await import('../src/lib/web-push.js');
  // Only this test's alerts count in Ben's hour.
  const clearHour = () => q("UPDATE attention_deliveries SET sent_at = sent_at - interval '2 hours' WHERE org_id=$1 AND sent_at IS NOT NULL", [orgId]);
  await clearHour();
  try {
    const send = async (fields: Parameters<typeof item>[0]) => sendAttentionDelivery((await waitFor(fields)).delivery.id);
    for (let n = 1; n <= 8; n++) assert.deepEqual(await send({ kind: 'task_assigned' }), { sent: 1, failed: 0 }, `alert ${n} of 8 leaves`);
    const before = sends.length;
    assert.deepEqual(await send({ kind: 'task_assigned' }), { skipped: true, reason: 'rate_limited' }, 'a 9th ordinary alert is dropped');
    assert.deepEqual(await send({ kind: 'blocked', priority: 'high' }), { sent: 1, failed: 0 }, 'a 9th high-priority alert leaves');
    assert.deepEqual(await send({ kind: 'approval' }), { sent: 1, failed: 0 }, 'a 9th approval leaves');
    assert.deepEqual(await send({ kind: 'mention', priority: 'critical' }), { sent: 1, failed: 0 }, 'a critical alert leaves, as before');
    assert.equal(sends.length, before + 3);
  } finally { await clearHour(); }
});

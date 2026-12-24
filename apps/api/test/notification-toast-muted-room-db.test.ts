/**
 * In a muted room the in-app pop-up (169) follows the browser alert exactly, through the real message route,
 * native-mention delivery, socket emit and push delivery. A pop-up is made only from `notification:new`, and that
 * event is sent only for a notification the server made, so what it makes in a muted room decides both:
 *
 * - A direct native @tag of the person still tells them (notification-policy.ts `directTag`, #855): the
 *   `notification:new` that makes the pop-up goes out, and the browser alert is sent.
 * - @all, @here and @channel tell a muted room nothing (#776): no `notification:new`, so no pop-up, and nothing to
 *   alert. Nor does a legacy <@id|name> marker, which is no direct tag for the alert either.
 *
 * Made-up people only.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import webpush from 'web-push';
import { closeDb } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { setupSocket } from '../src/socket.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { settleMessageAlerts } from './fixtures/message-alerts.js';

const url = safeTestDatabaseUrl();
const org = randomUUID();
const people: string[] = [];
let client: pg.Client;
let routes: Hono;
let io: ReturnType<typeof setupSocket>;
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const sends: unknown[] = [];
const originalSend = webpush.sendNotification;
const originalSettings = {
  VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY,
  VAPID_PRIVATE_KEY: env.VAPID_PRIVATE_KEY,
  VAPID_SUBJECT: env.VAPID_SUBJECT,
};
/** Every socket event sent to one room: the room, the event and the id it carried. */
const emitted: Array<{ room: string; event: string; id: unknown }> = [];
const q = (text: string, values: unknown[] = []) => client.query(text, values);

async function person(name: string) {
  const id = randomUUID(); people.push(id);
  await q(`INSERT INTO users(id,email,name,kind,is_agent,notification_preferences) VALUES($1,$2,$3,'human',false,$4)`,
    [id, `${id}@example.test`, name, { keywords: [], push: { enabled: true, chat: true } }]);
  await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), org, id]);
  return id;
}

async function post(actor: string, space: string, content: string) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: actor, org_id: org, email: `${actor}@example.test`, sid: `toast-muted-${actor}`, role: 'member' } as never);
    await next();
  });
  app.route('/api/messages', routes);
  const res = await app.request(`/api/messages/${space}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content }),
  });
  const data = await res.json() as { id: string };
  assert.equal(res.status, 201, JSON.stringify(data));
  await settleMessageAlerts(org);
  return data.id;
}

/** The notifications about message `id` for `user`, a native mention's included. */
async function noticesFor(id: string, user: string) {
  return (await q(`SELECT id, type FROM notifications WHERE org_id=$1 AND user_id=$2
    AND (metadata->>'message_id'=$3 OR metadata->'native_mention_source'->>'id'=$3 OR link LIKE '%' || $3 || '%')`,
  [org, user, id])).rows as Array<{ id: string; type: string }>;
}

/** The `notification:new` events sent to `user`'s own sockets: each one is a pop-up there. */
const popUpsFor = (user: string) => emitted
  .filter((sent) => sent.room === `org-user:${org}:${user}` && sent.event === 'notification:new')
  .map((sent) => sent.id);

const handled = new Set<string>();
/** Runs the native-mention jobs the message route queued, once each, as the worker does. */
async function deliverNativeMentions() {
  const { handleNativeMentionPublication, deliverNativeMention } = await import('../src/lib/native-mentions.js');
  const jobs = async (name: string) => (await q(
    `SELECT id, data FROM job_queue WHERE org_id=$1 AND name=$2 ORDER BY created_at, id`, [org, name])).rows
    .filter((job) => !handled.has(job.id));
  for (const job of await jobs('native-mention-publish')) {
    handled.add(job.id);
    await handleNativeMentionPublication(job.data);
  }
  for (const job of await jobs('native-mention-deliver')) {
    handled.add(job.id);
    await deliverNativeMention(job.data.orgId, job.data.deliveryId);
  }
}

let ana = '', mo = '', sam = '';
let room = '';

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
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [org, 'Toast muted room', `toast-muted-${org}`]);
  ana = await person('Ana Example');
  mo = await person('Mo Example'); // has the room muted
  sam = await person('Sam Example'); // has it on All messages: shows each post really went out
  room = randomUUID();
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'yard','public',$3)", [room, org, ana]);
  for (const user of [ana, mo, sam]) {
    await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, user]);
  }
  await q('UPDATE space_members SET is_muted=true WHERE space_id=$1 AND user_id=$2', [room, mo]);
  const { protectPushSubscription } = await import('../src/lib/push-subscription.js');
  const subscription = protectPushSubscription({ endpoint: `https://fcm.googleapis.com/fcm/send/toast-muted-${org}`, p256dh: keys.publicKey, auth: 'abcdefghijklmnop' });
  await q(`INSERT INTO web_push_subscriptions(id,org_id,user_id,endpoint,endpoint_hash,p256dh,auth) VALUES($1,$2,$3,$4,$5,$6,$7)`,
    [randomUUID(), org, mo, subscription.endpoint, subscription.endpoint_hash, subscription.p256dh, subscription.auth]);
  routes = (await import('../src/routes/messages.js')).messageRoutes;
  io = setupSocket(createServer());
  // Records what each room is sent; emitToUser (socket.ts) sends through this same server.
  const to = io.to.bind(io);
  (io as unknown as { to: unknown }).to = (target: string | string[]) => {
    const operator = to(target);
    const emit = operator.emit.bind(operator) as unknown as (event: string, ...args: unknown[]) => boolean;
    (operator as unknown as { emit: unknown }).emit = (event: string, ...args: unknown[]) => {
      emitted.push({ room: String(target), event, id: (args[0] as { id?: unknown } | undefined)?.id });
      return emit(event, ...args);
    };
    return operator;
  };
});

after(async () => {
  Object.assign(env, originalSettings);
  (webpush as { sendNotification: unknown }).sendNotification = originalSend;
  if (client && !unavailable) {
    await q('DELETE FROM message_versions WHERE message_id IN (SELECT id FROM messages WHERE org_id=$1)', [org]).catch(() => undefined);
    for (const table of ['job_queue', 'attention_deliveries', 'attention_events', 'attention_items', 'notifications',
      'native_mention_deliveries', 'native_reference_states', 'web_push_subscriptions']) {
      await q(`DELETE FROM ${table} WHERE org_id=$1`, [org]).catch(() => undefined);
    }
    await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [org]);
    await q('DELETE FROM messages WHERE org_id=$1', [org]);
    await q('DELETE FROM spaces WHERE org_id=$1', [org]);
    await q('DELETE FROM org_members WHERE org_id=$1', [org]);
    await q('DELETE FROM orgs WHERE id=$1', [org]);
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [people]);
  }
  io?.close();
  await client?.end().catch(() => undefined);
  await closeDb();
});

test('a direct @tag in a muted room pops up, and its browser alert is sent: the same directTag rule', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const flag = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  try {
    // The live composer writes a person tag as a native token.
    const id = await post(ana, room, `[[deft:person:${mo}]] the gate code changed`);
    await deliverNativeMentions();
    const notices = await noticesFor(id, mo);
    assert.equal(notices.length, 1, 'Mo, with the room muted, is told of the tag');
    assert.equal(notices[0]!.type, 'mention');
    assert.deepEqual(popUpsFor(mo), [notices[0]!.id], 'its notification:new went to Mo: a pop-up');

    const { db } = await import('../src/lib/db.js');
    const { attentionItems } = await import('@deft/db/schema');
    const { sql } = await import('drizzle-orm');
    const { scheduleAttentionDelivery, sendAttentionDelivery } = await import('../src/lib/web-push.js');
    const [item] = await db.select().from(attentionItems).where(sql`${attentionItems.org_id} = ${org}
      AND ${attentionItems.user_id} = ${mo} AND ${attentionItems.source_type} = 'native_mention'
      AND ${attentionItems.source_id} = ${notices[0]!.id}`);
    assert(item, 'the tag is in Mo\'s Inbox');
    const queued = (await q('SELECT id FROM attention_deliveries WHERE attention_item_id=$1', [item.id])).rows[0] as { id: string } | undefined;
    const deliveryId = queued?.id ?? (await scheduleAttentionDelivery(item))?.id;
    assert(deliveryId, 'a browser alert is queued for it');
    const before = sends.length;
    const result = await sendAttentionDelivery(deliveryId) as { skipped?: boolean };
    assert.notEqual(result.skipped, true, JSON.stringify(result));
    assert.equal(sends.length, before + 1, 'and sent: the pop-up and the alert agree');
  } finally {
    if (flag === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED; else process.env.DEFT_NATIVE_MENTIONS_ENABLED = flag;
  }
});

test('@all, @here and @channel in a muted room make no pop-up and no alert, as push does', async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const text of ['@all the yard closes early', '@here crates at noon', '@channel fire drill at 3', `<@${mo}|Mo> please confirm`]) {
    const popUps = popUpsFor(mo).length;
    const alerts = sends.length;
    const id = await post(ana, room, text);
    assert.equal((await noticesFor(id, sam)).length, 1, `${text}: the post went out (Sam, on All messages, is told)`);
    assert.equal((await noticesFor(id, mo)).length, 0, `${text}: Mo, with the room muted, gets no notification`);
    assert.equal(popUpsFor(mo).length, popUps, `${text}: no notification:new to Mo, so no pop-up`);
    const items = (await q(`SELECT 1 FROM attention_items WHERE org_id=$1 AND user_id=$2 AND (source_id=$3 OR link LIKE '%' || $3 || '%')`,
      [org, mo, id])).rowCount;
    assert.equal(items, 0, `${text}: nothing in Mo's Inbox, so nothing to alert`);
    assert.equal(sends.length, alerts, `${text}: no browser alert`);
  }
});

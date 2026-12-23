/**
 * @all / @here / @channel follow the tag rule for Do Not Disturb
 * (do-not-disturb.ts), through the real message route and database:
 *
 * - A broadcast that reaches someone on Do Not Disturb still makes their
 *   notification and Inbox item (needs you); only the browser alert is held,
 *   and an alert held that way is not sent later.
 * - A muted room, or one set to "nothing", still hears no broadcast (#776).
 * - An ordinary post to someone on Do Not Disturb is still dropped.
 * - A thread reply's @all is no broadcast.
 * - A keyword watcher the broadcast matches gets the keyword alert, not the
 *   broadcast notice too: nobody gets two.
 *
 * Made-up people only.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test, { after, before, mock } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import webpush from 'web-push';
import { closeDb } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import * as socket from '../src/socket.js';
import { settleMessageAlerts } from './fixtures/message-alerts.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const org = randomUUID();
const people: string[] = [];
let client: pg.Client;
let routes: Hono;
let io: ReturnType<typeof socket.setupSocket>;
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const sends: unknown[] = [];
const originalSend = webpush.sendNotification;
const originalSettings = {
  VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY,
  VAPID_PRIVATE_KEY: env.VAPID_PRIVATE_KEY,
  VAPID_SUBJECT: env.VAPID_SUBJECT,
};
const q = (text: string, values: unknown[] = []) => client.query(text, values);

async function person(name: string, options: { dnd?: boolean; keywords?: string[] } = {}) {
  const id = randomUUID(); people.push(id);
  await q(`INSERT INTO users(id,email,name,kind,is_agent,status_text,notification_preferences)
    VALUES($1,$2,$3,'human',false,$4,$5)`,
  [id, `${id}@example.test`, name, options.dnd ? 'Do Not Disturb' : null,
    { keywords: options.keywords ?? [], push: { enabled: true, chat: true } }]);
  await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), org, id]);
  return id;
}
async function post(actor: string, space: string, content: string, parent?: string) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: actor, org_id: org, email: `${actor}@example.test`, sid: `broadcast-dnd-${actor}`, role: 'member' } as never);
    await next();
  });
  app.route('/api/messages', routes);
  const res = await app.request(`/api/messages/${space}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content, ...(parent ? { parent_id: parent } : {}) }),
  });
  const data = await res.json() as { id: string };
  assert.equal(res.status, 201, JSON.stringify(data));
  await settleMessageAlerts(org);
  return data.id;
}
/** The notifications about message `id` for `user`. */
async function noticesFor(id: string, user: string) {
  return (await q(`SELECT id, type, metadata FROM notifications
    WHERE org_id=$1 AND user_id=$2 AND (metadata->>'message_id'=$3 OR link LIKE '%' || $3 || '%')`, [org, user, id])).rows as
    Array<{ id: string; type: string; metadata: Record<string, unknown> }>;
}

let ana = '', dot = '', ray = '', mo = '', nia = '', kay = '', sam = '';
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
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [org, 'Broadcast DND', `broadcast-dnd-${org}`]);
  ana = await person('Ana Example');
  dot = await person('Dot Example', { dnd: true }); // Mentions only, on Do Not Disturb
  ray = await person('Ray Example', { dnd: true }); // All messages, on Do Not Disturb
  mo = await person('Mo Example', { dnd: true }); // muted, on Do Not Disturb
  nia = await person('Nia Example', { dnd: true }); // level "nothing", on Do Not Disturb
  kay = await person('Kay Example', { dnd: true, keywords: ['invoice'] }); // a keyword watcher on Do Not Disturb
  sam = await person('Sam Example'); // Mentions only, not on Do Not Disturb
  room = randomUUID();
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'yard','public',$3)", [room, org, ana]);
  for (const user of [ana, dot, ray, mo, nia, kay, sam]) {
    await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, user]);
  }
  for (const user of [dot, kay, sam]) {
    await q("UPDATE space_members SET notification_level='mentions' WHERE space_id=$1 AND user_id=$2", [room, user]);
  }
  await q('UPDATE space_members SET is_muted=true WHERE space_id=$1 AND user_id=$2', [room, mo]);
  await q("UPDATE space_members SET notification_level='nothing' WHERE space_id=$1 AND user_id=$2", [room, nia]);
  const { protectPushSubscription } = await import('../src/lib/push-subscription.js');
  const subscription = protectPushSubscription({ endpoint: `https://fcm.googleapis.com/fcm/send/broadcast-dnd-${org}`, p256dh: keys.publicKey, auth: 'abcdefghijklmnop' });
  await q(`INSERT INTO web_push_subscriptions(id,org_id,user_id,endpoint,endpoint_hash,p256dh,auth)
    VALUES($1,$2,$3,$4,$5,$6,$7)`, [randomUUID(), org, dot, subscription.endpoint, subscription.endpoint_hash, subscription.p256dh, subscription.auth]);
  // The route still chooses recipients. Only Dot is online in this workspace.
  mock.module(new URL('../src/socket.ts', import.meta.url).href, { namedExports: {
    ...socket,
    getOnlineUserIds: (orgId: string) => orgId === org ? [dot] : [],
    getUserStatus: (orgId: string, userId: string) => orgId === org && userId === dot ? 'online' : 'offline',
  } });
  routes = (await import('../src/routes/messages.js')).messageRoutes;
  io = socket.setupSocket(createServer());
});

after(async () => {
  Object.assign(env, originalSettings);
  (webpush as { sendNotification: unknown }).sendNotification = originalSend;
  if (client && !unavailable) {
    await q('DELETE FROM message_versions WHERE message_id IN (SELECT id FROM messages WHERE org_id=$1)', [org]).catch(() => undefined);
    for (const table of ['job_queue', 'attention_deliveries', 'attention_events', 'attention_items', 'notifications', 'native_reference_states', 'web_push_subscriptions']) {
      await q(`DELETE FROM ${table} WHERE org_id=$1`, [org]).catch(() => undefined);
    }
    await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [org]);
    await q('UPDATE messages SET parent_id=NULL WHERE org_id=$1', [org]);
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

test('@all reaches someone on Do Not Disturb: a needs-you Inbox item, and only the browser alert is held', async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const text of ['@all the yard gate is fixed', '@channel: crates at noon', '<@all|all> fire drill at 3']) {
    const id = await post(ana, room, text);
    const notices = await noticesFor(id, dot);
    assert.equal(notices.length, 1, `${text}: Dot, on Mentions only and Do Not Disturb, is told once`);
    assert.equal(notices[0]!.type, 'mention', `${text}: a broadcast notice is a mention`);
    assert.equal((await noticesFor(id, sam)).length, 1, `${text}: as is Sam, not on Do Not Disturb`);
    assert.equal((await noticesFor(id, ray)).length, 1, `${text}: Ray, on All messages and Do Not Disturb, is told once`);
  }

  const id = await post(ana, room, '@all the yard closes early today');
  const { db } = await import('../src/lib/db.js');
  const { notifications } = await import('@deft/db/schema');
  const { eq } = await import('drizzle-orm');
  const { syncNotificationsToAttention } = await import('../src/lib/attention.js');
  const { scheduleAttentionDelivery, sendAttentionDelivery } = await import('../src/lib/web-push.js');
  const [notice] = await noticesFor(id, dot);
  const rows = await db.select().from(notifications).where(eq(notifications.id, notice!.id));
  await syncNotificationsToAttention(rows, { deliver: false });
  const [item] = (await q(`SELECT * FROM attention_items WHERE org_id=$1 AND user_id=$2 AND source_type='message' AND source_id=$3`,
    [org, dot, id])).rows;
  assert(item, 'the broadcast is in Dot\'s Inbox');
  assert.equal(item.lane, 'needs_you');
  const { attentionItems } = await import('@deft/db/schema');
  const [row] = await db.select().from(attentionItems).where(eq(attentionItems.id, item.id));
  const delivery = await scheduleAttentionDelivery(row!);
  assert(delivery, 'a browser alert is queued for it');
  const result = await sendAttentionDelivery(delivery.id);
  assert.deepEqual(result, { skipped: true, reason: 'do_not_disturb' }, 'held while Dot is on Do Not Disturb');
  assert.equal(sends.length, 0, 'nothing was sent');
  await q('UPDATE users SET status_text=NULL WHERE id=$1', [dot]);
  try {
    assert.deepEqual(await sendAttentionDelivery(delivery.id), { skipped: true, reason: 'suppressed' }, 'a held alert is not sent after Do Not Disturb ends');
    assert.equal(sends.length, 0);
    assert.equal((await q('SELECT 1 FROM attention_items WHERE id=$1', [item.id])).rowCount, 1, 'the Inbox item stays');
  } finally {
    await q("UPDATE users SET status_text='Do Not Disturb' WHERE id=$1", [dot]);
  }
});

test('@here reaches only online members on Do Not Disturb through the message route', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await post(ana, room, '@here the yard opens at noon');
  assert.deepEqual((await noticesFor(id, dot)).map(row => row.type), ['mention']);
  assert.deepEqual(await noticesFor(id, kay), [], 'offline with the same Mentions only setting');
});

test('a muted room, or one set to "nothing", still hears no broadcast on Do Not Disturb', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await post(ana, room, '@all @here @channel everyone to the yard');
  assert.equal((await noticesFor(id, mo)).length, 0, 'muted: nothing');
  assert.equal((await noticesFor(id, nia)).length, 0, '"nothing": nothing');
});

test('an ordinary post, or a thread reply\'s @all, still tells nobody on Do Not Disturb', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const plain = await post(ana, room, 'the yard gate is fixed');
  assert.equal((await noticesFor(plain, ray)).length, 0, 'All messages on Do Not Disturb: an ordinary post is dropped, as before');
  assert.equal((await noticesFor(plain, dot)).length, 0);
  const reply = await post(ana, room, '@all see above', plain);
  assert.equal((await noticesFor(reply, dot)).length, 0, 'a thread reply never broadcasts');
  assert.equal((await noticesFor(reply, ray)).length, 0);
});

test('a keyword watcher the broadcast matches gets the keyword alert alone, even on Do Not Disturb', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await post(ana, room, '@all the invoice is due Friday');
  const notices = await noticesFor(id, kay);
  assert.equal(notices.length, 1, 'one notice, not two');
  assert.equal(notices[0]!.metadata.keyword_alert, true, 'and it is the keyword alert');
});

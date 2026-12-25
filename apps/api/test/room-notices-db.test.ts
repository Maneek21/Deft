/**
 * A person has one Inbox entry per room for its plain messages
 * (lib/room-notices.ts): it shows the newest, counts the others they have not
 * read, and closes when they read the room. Real database, the real routes,
 * jobs and browser-alert worker; only the push service is a stand-in.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/room-notices-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test, { after, before, beforeEach } from 'node:test';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import pg from 'pg';
import webpush from 'web-push';
import { closeDb, db } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { settleMessageAlerts } from './fixtures/message-alerts.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const org = randomUUID();
const [ada, ben, cara] = [randomUUID(), randomUUID(), randomUUID()] as const;
const crowd = Array.from({ length: 22 }, () => randomUUID());
const everyone = [ada, ben, cara, ...crowd];
const settings = { VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY: env.VAPID_PRIVATE_KEY, VAPID_SUBJECT: env.VAPID_SUBJECT, PUSH_MESSAGE_PREVIEWS_ENABLED: env.PUSH_MESSAGE_PREVIEWS_ENABLED };
const originalSend = webpush.sendNotification;
const pushes: any[] = [];
const emitted: Array<{ user: string; event: string; payload: any }> = [];
const app = new Hono();
let pool: pg.Pool;
let io: any;
let room = '';
let direct = '';
let restoreLookup = () => {};
const q = (text: string, values: unknown[] = []) => pool.query(text, values);

async function call(user: string, method: string, path: string, body?: unknown, expected = 200) {
  const response = await app.request(path, { method, headers: { 'content-type': 'application/json', 'x-user': user }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  assert.equal(response.status, expected, `${method} ${path}: ${text}`);
  return text ? JSON.parse(text) : null;
}
const post = async (user: string, content: string, where = room, parent_id?: string): Promise<string> =>
  (await call(user, 'POST', `/api/messages/${where}`, { content, ...(parent_id ? { parent_id } : {}) }, 201)).id;
const read = (user: string, through?: string, where = room) => call(user, 'POST', `/api/spaces/${where}/read`, through ? { through } : {});
const entries = async (user: string, where = room) => (await q('SELECT * FROM attention_items WHERE org_id=$1 AND user_id=$2 AND dedupe_key=$3', [org, user, `room:${where}`])).rows;
const entry = async (user: string, where = room) => {
  const rows = await entries(user, where);
  assert.equal(rows.length, 1, 'one entry for the room');
  return rows[0];
};
const notice = async (user: string, where = room) => (await q("SELECT * FROM notifications WHERE org_id=$1 AND user_id=$2 AND type='message' AND metadata->>'space_id'=$3", [org, user, where])).rows;
const shows = async (user: string, where = room) => { const row = await entry(user, where); return [row.source_id, row.event_count, row.state]; };
const shape = (count: number, state = 'open_unseen') => (id: string) => [id, count, state];
const counts = async () => (await q(`SELECT (SELECT count(*)::int FROM notifications WHERE org_id=$1) AS notifications,
  (SELECT count(*)::int FROM attention_items WHERE org_id=$1) AS items, (SELECT count(*)::int FROM attention_events WHERE org_id=$1) AS events`, [org])).rows[0];
const jobData = async (messageId: string) => (await q("SELECT data FROM job_queue WHERE name='message-alerts' AND data->>'messageId'=$1", [messageId])).rows[0].data;
async function runAlerts(messageId: string, retry = false) {
  const { sendMessageAlerts } = await import('../src/lib/message-alerts.js');
  await sendMessageAlerts(await jobData(messageId), { retry });
}
/** The follow-up jobs, as the worker runs them; answers their rows. */
async function followUps() {
  const { handleNotificationAttentionSync } = await import('../src/workers/handlers/notification-attention-sync.js');
  const { rows } = await q("SELECT id, data FROM job_queue WHERE org_id=$1 AND name='notification-attention-sync' AND status='pending' ORDER BY created_at", [org]);
  for (const row of rows) {
    await handleNotificationAttentionSync({ id: row.id, name: 'notification-attention-sync', data: row.data, attempts: 1 } as never);
    await q("UPDATE job_queue SET status='completed', completed_at=now() WHERE id=$1", [row.id]);
  }
  return rows;
}
async function settle() { await settleMessageAlerts(org); await followUps(); }
const tell = async (user: string, content: string, where = room) => { const id = await post(user, content, where); await settle(); return id; };
const deliveries = async (user = ben) => (await q('SELECT id, status FROM attention_deliveries WHERE org_id=$1 AND user_id=$2 ORDER BY created_at, delivery_version', [org, user])).rows;
async function sendAlerts(user = ben) {
  const { sendAttentionDelivery } = await import('../src/lib/web-push.js');
  const results = [];
  for (const row of await deliveries(user)) if (row.status === 'queued') results.push(await sendAttentionDelivery(row.id));
  return results;
}
const heard = (event: string, user: string) => emitted.filter((one) => one.event === event && one.user === user).map((one) => one.payload);
async function addRoom(type: string, people: string[], name = 'yard') {
  const id = randomUUID();
  await q('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)', [id, org, name, type, ada]);
  await q('INSERT INTO space_members(id,space_id,user_id) SELECT gen_random_uuid()::text, $1, unnest($2::text[])', [id, people]);
  return id;
}

before(async () => {
  if (skip) return;
  pool = new pg.Pool({ connectionString: url, max: 6 });
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [org, 'Rooms', `rooms-${org}`]);
  const names = new Map([[ada, 'Ada'], [ben, 'Ben'], [cara, 'Cara']]);
  for (const id of everyone) {
    await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)", [id, `${id}@example.test`, names.get(id) ?? 'Person']);
    await q("INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,'member')", [randomUUID(), org, id]);
  }
  const keys = webpush.generateVAPIDKeys();
  Object.assign(env, { VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: 'mailto:push-test@example.test', PUSH_MESSAGE_PREVIEWS_ENABLED: true });
  const { protectPushSubscription } = await import('../src/lib/push-subscription.js');
  const device = protectPushSubscription({ endpoint: `https://fcm.googleapis.com/fcm/send/${org}`, p256dh: keys.publicKey, auth: 'abcdefghijklmnop' });
  await q('INSERT INTO web_push_subscriptions(id,org_id,user_id,endpoint,endpoint_hash,p256dh,auth) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [randomUUID(), org, ben, device.endpoint, device.endpoint_hash, device.p256dh, device.auth]);
  const { publicFetchDeps } = await import('../src/lib/public-http-fetch.js');
  const lookup = publicFetchDeps.lookup;
  restoreLookup = () => { publicFetchDeps.lookup = lookup; };
  publicFetchDeps.lookup = (async () => [{ address: '142.250.1.1', family: 4 }]) as typeof lookup;
  (webpush as { sendNotification: unknown }).sendNotification = async (_device: unknown, payload: unknown) => { pushes.push(JSON.parse(String(payload))); return { statusCode: 201, body: '', headers: {} }; };
  app.use('*', async (c, next) => {
    const id = c.req.header('x-user')!;
    const { rows: [member] } = await q('SELECT role FROM org_members WHERE org_id=$1 AND user_id=$2', [org, id]);
    c.set('user', { id, org_id: org, email: `${id}@example.test`, sid: id, role: member?.role ?? 'member' } as never);
    await next();
  });
  app.route('/api/messages', (await import('../src/routes/messages.js')).messageRoutes);
  app.route('/api/spaces', (await import('../src/routes/spaces.js')).spaceRoutes);
  app.route('/api/attention', (await import('../src/routes/attention.js')).attentionRoutes);
  app.route('/api/notifications', (await import('../src/routes/notifications.js')).notificationRoutes);
  app.route('/api/inbox', (await import('../src/routes/inbox.js')).inboxRoutes);
  io = (await import('../src/socket.js')).setupSocket(createServer());
  const to = io.to.bind(io);
  io.to = (target: string) => {
    const operator = to(target);
    const emit = operator.emit.bind(operator);
    operator.emit = (event: string, ...args: unknown[]) => { emitted.push({ user: String(target).split(':').at(-1)!, event, payload: args[0] }); return emit(event, ...args); };
    return operator;
  };
});

beforeEach(async () => {
  if (skip) return;
  for (const table of ['attention_deliveries', 'attention_events', 'attention_items', 'notifications']) await q(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
  await q("DELETE FROM job_queue WHERE org_id=$1 OR name='attention-delivery'", [org]);
  await q("UPDATE org_members SET is_active=true, role='member' WHERE org_id=$1", [org]);
  await q('UPDATE users SET notification_preferences=$2, status_text=NULL WHERE id=ANY($1::text[])', [everyone, JSON.stringify({ push: { enabled: true, chat: true } })]);
  room = await addRoom('private', [ada, ben, cara]);
  direct = await addRoom('dm', [ada, ben], 'ada-ben');
  emitted.length = pushes.length = 0;
});

after(async () => {
  if (!skip) {
    Object.assign(env, settings);
    (webpush as { sendNotification: unknown }).sendNotification = originalSend;
    restoreLookup();
    await q("DELETE FROM job_queue WHERE org_id=$1 OR name='attention-delivery'", [org]);
    await q('DELETE FROM message_versions WHERE message_id IN (SELECT id FROM messages WHERE org_id=$1)', [org]);
    await q('DELETE FROM thread_reads WHERE user_id=ANY($1::text[])', [everyone]);
    for (const table of ['web_push_subscriptions', 'message_observations', 'attention_deliveries', 'attention_events', 'attention_items', 'notifications', 'messages']) await q(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
    await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [org]);
    for (const table of ['spaces', 'org_members']) await q(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
    await q('DELETE FROM orgs WHERE id=$1', [org]);
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [everyone]);
    await pool.end();
    await io?.close();
  }
  await closeDb();
});

test('a room has one entry: the newest message, and how many more are unread', { skip }, async () => {
  await tell(ada, 'one');
  await tell(cara, 'two');
  const last = await tell(ada, 'three');
  assert.deepEqual(await shows(ben), shape(3)(last));
  const row = await entry(ben);
  assert.deepEqual([row.title, row.body, row.link, row.lane, row.priority, row.kind, row.source_type],
    ['Ada in #yard', 'three', `/chat?space=${room}&message=${last}`, 'updates', 'normal', 'message', 'message']);
  assert.ok(Math.abs(Date.now() - (await call(ben, 'GET', '/api/attention?lane=updates')).items.map((item: any) => Date.parse(item.last_event_at))[0]) < 60_000);
  // Cara wrote the second one herself.
  assert.deepEqual(await shows(cara), shape(2)(last));
  const listed = await call(ben, 'GET', '/api/attention?lane=updates');
  assert.deepEqual(listed.items.map((item: any) => [item.source_id, item.event_count]), [[last, 3]]);
  assert.deepEqual(listed.counts.updates, { count: 1, unseen: 1 });
  // The live entry, and the notices' other readers.
  assert.deepEqual(heard('attention:new', ben).map((item) => [item.body, item.event_count]), [['one', 1], ['two', 2], ['three', 3]]);
  assert.equal((await call(ben, 'GET', '/api/notifications')).unread_count, 1);
  assert.equal((await call(ben, 'GET', '/api/inbox')).unread_count, 1);
});

test('direct and group chats keep their place in Needs you', { skip }, async () => {
  const group = await addRoom('group_dm', [ada, ben, cara], 'three of us');
  await tell(ada, 'hello', direct);
  const last = await tell(ada, 'are you there', direct);
  await tell(ada, 'lunch?', group);
  const row = await entry(ben, direct);
  assert.deepEqual([row.title, row.body, row.lane, row.event_count, row.source_id], ['Ada sent you a message', 'are you there', 'needs_you', 2, last]);
  assert.deepEqual((await call(ben, 'GET', '/api/attention?lane=needs_you&count_only=1')).counts.needs_you, { count: 2, unseen: 2 });
  await read(ben, undefined, direct);
  assert.deepEqual((await call(ben, 'GET', '/api/attention?lane=needs_you&count_only=1')).counts.needs_you, { count: 1, unseen: 1 });
});

test('200 messages to 25 people: no row is added for whoever has the entry', { skip }, async (t) => {
  room = await addRoom('private', everyone);
  await tell(ada, 'first');
  const before = await counts();
  assert.deepEqual(before, { notifications: 24, items: 24, events: 24 });
  const ids: string[] = [];
  await q("INSERT INTO messages(id,org_id,space_id,user_id,content,created_at) SELECT gen_random_uuid()::text,$1,$2,$3,'n '||n, clock_timestamp() FROM generate_series(1,199) n", [org, room, ada]);
  for (const row of (await q("SELECT id FROM messages WHERE space_id=$1 AND content LIKE 'n %' ORDER BY created_at, id", [room])).rows) ids.push(row.id);
  const { sendMessageAlerts } = await import('../src/lib/message-alerts.js');
  const started = performance.now();
  for (const messageId of ids) await sendMessageAlerts({ orgId: org, spaceId: room, messageId, mentionedUserIds: [], nativeRecipientIds: [] });
  t.diagnostic(`alert job: ${((performance.now() - started) / ids.length).toFixed(1)} ms a message`);
  assert.deepEqual(await counts(), before);
  assert.deepEqual(await shows(ben), shape(200)(ids.at(-1)!));
  await read(ben);
  await read(cara);
  const { events } = await counts();
  await tell(ada, 'again');
  await read(ben);
  assert.equal((await counts()).events, events, 'closing again adds nothing either');
});

test('jobs in any order never bring back an earlier message, and each still tells', { skip }, async () => {
  const [one, two, three] = [await post(ada, 'one'), await post(ada, 'two'), await post(ada, 'three')];
  await runAlerts(two);
  assert.deepEqual(await shows(ben), shape(1)(two));
  await runAlerts(three);
  assert.deepEqual(await shows(ben), shape(2)(three));
  await runAlerts(one);
  assert.deepEqual(await shows(ben), shape(3)(three));
  assert.equal((await entry(ben)).body, 'three');
  assert.deepEqual(heard('notification:new', ben).map((row) => row.body), ['two', 'three', 'one']);
});

test('a job that runs twice counts once and alerts once', { skip }, async () => {
  const one = await post(ada, 'one');
  await Promise.all([runAlerts(one), runAlerts(one)]);
  const two = await post(ada, 'two');
  await runAlerts(two);
  const [job] = await followUps();
  await runAlerts(one, true);
  await runAlerts(two, true);
  const { handleNotificationAttentionSync } = await import('../src/workers/handlers/notification-attention-sync.js');
  await handleNotificationAttentionSync({ id: 'again', name: 'notification-attention-sync', data: job.data, attempts: 2 } as never);
  assert.deepEqual(await shows(ben), shape(2)(two));
  assert.equal(heard('notification:new', ben).length, 2);
  assert.equal((await deliveries()).length, 2);
});

test('messages put on the entry by two servers at once are both counted', { skip }, async () => {
  const { putOnRoomEntries } = await import('../src/lib/room-notices.js');
  const { roomNoticeText } = await import('../src/lib/room-notice-text.js');
  const { messageAlertId } = await import('../src/lib/message-alerts.js');
  for (let round = 0; round < 15; round += 1) {
    const ids = [await post(ada, `a${round}`), await post(ada, `b${round}`)];
    // Past the order one server keeps among a room's jobs.
    await Promise.all(ids.map((messageId) => putOnRoomEntries({ orgId: org, spaceId: room, messageId,
      notices: [ben, cara].map((user_id) => ({ id: messageAlertId(messageId, user_id), org_id: org, user_id, type: 'message' as const,
        ...roomNoticeText({ spaceId: room, space: { type: 'private', name: 'yard' }, messageId, senderName: 'Ada', body: messageId }) })) })));
    for (const user of [ben, cara]) assert.deepEqual(await shows(user), shape((round + 1) * 2)(ids[1]!));
  }
});

test('reading the room closes the entry, and the next message opens it as new', { skip }, async () => {
  await tell(ada, 'one');
  const two = await tell(ada, 'two');
  emitted.length = 0;
  await read(ben);
  const closed = await entry(ben);
  assert.deepEqual([closed.state, closed.source_id, closed.resolved_at !== null, closed.seen_at !== null], ['resolved', two, true, true]);
  assert.equal((await notice(ben))[0].is_read, true);
  assert.deepEqual(heard('attention:updated', ben).map((item) => [item.id, item.state]), [[closed.id, 'resolved']]);
  const open = await call(ben, 'GET', '/api/attention?lane=updates');
  assert.deepEqual([open.items, open.counts.updates], [[], { count: 0, unseen: 0 }], 'the back-fill leaves it closed');
  assert.deepEqual((await call(ben, 'GET', '/api/attention?state=resolved')).items.map((item: any) => item.id), [closed.id]);
  assert.equal((await entry(cara)).state, 'open_unseen', 'only for who read it');
  const three = await tell(ada, 'three');
  const again = await entry(ben);
  assert.deepEqual([again.id, again.source_id, again.event_count, again.state, again.seen_at, again.resolved_at], [closed.id, three, 1, 'open_unseen', null, null]);
  assert.equal((await notice(ben))[0].is_read, false);
});

test('reading up to an earlier message leaves it open, counting what is left', { skip }, async () => {
  const ids = [];
  for (const words of ['one', 'two', 'three', 'four']) ids.push(await tell(ada, words));
  emitted.length = 0;
  await read(ben, ids[1]);
  assert.deepEqual(await shows(ben), shape(2)(ids[3]!));
  assert.equal(heard('attention:updated', ben).length, 1);
  await read(ben, ids[0]);
  assert.equal(heard('attention:updated', ben).length, 1, 'nothing changed');
  await read(ben, ids[3]);
  assert.equal((await entry(ben)).state, 'resolved');
});

test('"Own this" and "Later" stay when the room is read', { skip }, async () => {
  await tell(ada, 'one');
  for (const [user, action, body, state] of [[ben, 'acknowledge', {}, 'acknowledged'], [cara, 'snooze', { until: new Date(Date.now() + 3_600_000).toISOString() }, 'snoozed']] as const) {
    const { id } = await entry(user);
    await call(user, 'POST', `/api/attention/${id}/${action}`, body);
    const kept = await entry(user);
    await read(user);
    assert.deepEqual(await entry(user), kept);
    assert.equal(kept.state, state);
  }
  const two = await tell(ada, 'two');
  for (const user of [ben, cara]) assert.deepEqual(await shows(user), shape(1)(two));
});

test('cleared in the Inbox: its notice is read, and it opens again only for a later message', { skip }, async () => {
  const late = await post(ada, 'late');
  await q("UPDATE job_queue SET run_at=now()+interval '1 hour' WHERE data->>'messageId'=$1", [late]);
  await tell(ada, 'one');
  await call(ben, 'POST', `/api/attention/${(await entry(ben)).id}/resolve`, {});
  assert.equal((await notice(ben))[0].is_read, true);
  await runAlerts(late);
  await call(ben, 'GET', '/api/attention');
  assert.equal((await entry(ben)).state, 'resolved');
  const two = await tell(ada, 'two');
  assert.deepEqual(await shows(ben), shape(1)(two));
});

test('whoever read the message before the entry is made gets none', { skip }, async () => {
  const one = await post(ada, 'one');
  await read(ben, one);
  await settle();
  assert.deepEqual(await entries(ben), []);
  assert.equal((await entry(cara)).state, 'open_unseen');
  assert.equal(heard('notification:new', ben).length, 1, 'the page decides about its pop-up, as before');
  assert.deepEqual(await sendAlerts(), []);
});

test('a message and a read at the same moment never leave a read room open', { skip }, async () => {
  for (let round = 0; round < 40; round += 1) {
    const id = await post(ada, `round ${round}`);
    await Promise.all([runAlerts(id), (async () => { await new Promise((resolve) => setTimeout(resolve, round % 14)); await read(ben, round % 2 ? id : undefined); })(), read(cara)]);
    for (const user of [ben, cara]) for (const row of await entries(user)) assert.equal(row.state, 'resolved', `round ${round}`);
  }
  const last = await post(ada, 'last');
  await runAlerts(last);
  assert.deepEqual(await shows(ben), shape(1)(last));
});

test('a read during a message still being saved to the entries closes it', { skip }, async () => {
  const one = await tell(ada, 'one');
  const { settleAfterMessage } = await import('../src/lib/room-notices.js');
  // The read committed, and found nothing to close: the entry was not there yet.
  await q('UPDATE space_members SET last_read_at=clock_timestamp() WHERE space_id=$1 AND user_id=$2', [room, ben]);
  assert.deepEqual(await shows(ben), shape(1)(one));
  await settleAfterMessage({ orgId: org, spaceId: room, userIds: [ben, cara] });
  assert.equal((await entry(ben)).state, 'resolved');
  assert.equal((await entry(cara)).state, 'open_unseen');
});

test('messages in two rooms, reads, edits, deletes and clears at once all finish, and the entries agree with what is left', { skip }, async () => {
  const rooms = [room, await addRoom('private', [cara, ben, ada], 'other')];
  const { sendMessageAlerts } = await import('../src/lib/message-alerts.js');
  for (let round = 0; round < 12; round += 1) {
    const ids = await Promise.all(rooms.flatMap((where) => [post(ada, `a${round}`, where), post(ada, `b${round}`, where)]));
    await Promise.all([
      ...ids.map((messageId, at) => sendMessageAlerts({ orgId: org, spaceId: rooms[at >> 1]!, messageId, mentionedUserIds: [], nativeRecipientIds: [] })),
      call(ada, 'PATCH', `/api/messages/${ids[0]}`, { content: `edited ${round}` }), call(ada, 'DELETE', `/api/messages/${ids[1]}`),
      call(ada, 'DELETE', `/api/messages/${ids[2]}`), read(ben, undefined, rooms[1]), read(cara, undefined, rooms[0]), call(ben, 'POST', '/api/attention/mark-all-seen', {}),
    ]);
  }
  await followUps();
  const { rows } = await q(`SELECT ai.user_id, ai.state, shown.is_deleted, shown.content, ai.body, sm.last_read_at >= shown.created_at AS read FROM attention_items ai
    JOIN messages shown ON shown.id=ai.source_id JOIN space_members sm ON sm.space_id=shown.space_id AND sm.user_id=ai.user_id
    WHERE ai.org_id=$1 AND ai.state IN ('open_unseen','open_seen')`, [org]);
  assert.ok(rows.length > 0);
  for (const row of rows) assert.deepEqual([row.is_deleted, row.body, row.read ?? false], [false, row.content, false]);
  const [left] = (await q('SELECT count(*)::int AS n FROM messages WHERE space_id=$1 AND NOT is_deleted', [room])).rows;
  assert.equal((await entry(ben)).event_count, left.n);
});

test('reading a thread is not reading the room', { skip }, async () => {
  const one = await tell(ada, 'one');
  await post(cara, 'a reply', room, one);
  await settle();
  await call(ben, 'POST', `/api/messages/${one}/thread-read`);
  assert.deepEqual(await shows(ben), shape(1)(one));
});

test('a read never fails because of the entry, and asks one query when there is none', { skip }, async () => {
  const one = await tell(ada, 'one');
  await q(`CREATE FUNCTION refuse_close() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'not now'; END $$`);
  await q('CREATE TRIGGER refuse_close BEFORE UPDATE ON attention_items FOR EACH ROW EXECUTE FUNCTION refuse_close()');
  try { await read(ben); } finally {
    await q('DROP TRIGGER refuse_close ON attention_items');
    await q('DROP FUNCTION refuse_close');
  }
  assert.deepEqual(await shows(ben), shape(1)(one));
  await read(ben);
  assert.equal((await entry(ben)).state, 'resolved');

  const asked: string[] = [];
  const query = pg.Client.prototype.query;
  (pg.Client.prototype as any).query = function (this: unknown, first: any, ...rest: any[]) { asked.push(typeof first === 'string' ? first : first.text); return (query as any).call(this, first, ...rest); };
  const { roomRead } = await import('../src/lib/room-notices.js');
  try { await roomRead({ orgId: org, userId: ben, spaceId: room }); } finally { pg.Client.prototype.query = query; }
  assert.equal(asked.length, 1, asked.join('\n'));
});

test('the newest message deleted: the newest one still unread shows, or the entry closes', { skip }, async () => {
  const [one, two, three] = [await tell(ada, 'one'), await tell(cara, 'two'), await tell(ada, 'three')];
  emitted.length = 0;
  await call(ada, 'DELETE', `/api/messages/${three}`);
  const row = await entry(ben);
  assert.deepEqual([row.source_id, row.title, row.body, row.link, row.event_count, row.state], [two, 'Cara in #yard', 'two', `/chat?space=${room}&message=${two}`, 2, 'open_unseen']);
  assert.deepEqual([(await notice(ben))[0].title, (await notice(ben))[0].body], ['Cara in #yard', 'two']);
  assert.deepEqual(await shows(cara), shape(1)(one), 'never their own');
  assert.equal(heard('notification:new', ben).length, 0);
  assert.equal((await call(ben, 'GET', '/api/attention?lane=updates')).items[0].body, 'two');
  await call(ada, 'DELETE', `/api/messages/${one}`);
  assert.deepEqual(await shows(ben), shape(1)(two), 'an earlier one is no longer counted');
  assert.equal((await entry(cara)).state, 'resolved');
  await read(ben, two);
  const four = await tell(ada, 'four');
  await call(ada, 'DELETE', `/api/messages/${four}`);
  assert.equal((await entry(ben)).state, 'resolved', 'nothing unread is left');
  assert.equal((await notice(ben))[0].is_read, true);
});

test('an edit reaches the entry that shows the message, and tells nobody again', { skip }, async () => {
  const one = await tell(ada, 'one');
  const two = await tell(ada, 'two');
  emitted.length = 0;
  await call(ada, 'PATCH', `/api/messages/${two}`, { content: 'two, corrected' });
  await call(ada, 'PATCH', `/api/messages/${one}`, { content: 'one, corrected' });
  await settle();
  assert.deepEqual([(await entry(ben)).body, (await notice(ben))[0].body], ['two, corrected', 'two, corrected']);
  assert.deepEqual(await shows(ben), shape(2)(two));
  assert.equal(heard('notification:new', ben).length, 0);
  await call(ada, 'DELETE', `/api/messages/${two}`);
  assert.equal((await entry(ben)).body, 'one, corrected');
  // Whoever left the room gets no new words.
  await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [room, ben]);
  await call(ada, 'PATCH', `/api/messages/${one}`, { content: 'after they left' });
  assert.equal((await entry(ben)).body, 'one, corrected');
});

test('mentions, @all, keywords and threads keep entries of their own, and are not counted', { skip }, async () => {
  await q('UPDATE users SET notification_preferences=$2 WHERE id=$1', [ben, JSON.stringify({ keywords: ['crates'], push: { enabled: true, chat: true } })]);
  const one = await tell(ada, 'one');
  const named = await tell(ada, `<@${ben}|Ben> look`);
  const all = await tell(ada, '@all look');
  const word = await tell(ada, 'the crates are here');
  await post(cara, 'a reply', room, one);
  await settle();
  const last = await tell(ada, 'last');
  const own = (await q("SELECT dedupe_key, state FROM attention_items WHERE org_id=$1 AND user_id=$2 AND dedupe_key NOT LIKE 'room:%' ORDER BY dedupe_key", [org, ben])).rows;
  assert.deepEqual(own.map((row) => row.dedupe_key), [`mention:${named}`, `mention:${all}`, `mention:${word}`].sort());
  assert.deepEqual(await shows(ben), shape(2)(last));
  // Cara: every message but the @all is plain to her.
  assert.deepEqual(await shows(cara), shape(4)(last));
  // Counted from the messages themselves, the answer is the same.
  await read(ben, one);
  assert.deepEqual(await shows(ben), shape(1)(last));
  await read(ben);
  assert.deepEqual((await q("SELECT DISTINCT state FROM attention_items WHERE org_id=$1 AND user_id=$2 AND dedupe_key LIKE 'mention:%'", [org, ben])).rows, [{ state: 'open_unseen' }]);
});

test('muted, "Mentions only", Do Not Disturb and inactive people get no entry; one they have stays as it is', { skip }, async () => {
  const one = await tell(ada, 'one');
  const change = async (off: string, on: string) => {
    await q(off, [room, ben]);
    emitted.length = 0;
    await tell(ada, 'quiet');
    assert.deepEqual(await shows(ben), shape(1)(one));
    assert.equal(emitted.filter((one) => one.user === ben && /^(notification|attention):/.test(one.event)).length, 0);
    await q(on, [room, ben]);
  };
  await change('UPDATE space_members SET is_muted=true WHERE space_id=$1 AND user_id=$2', 'UPDATE space_members SET is_muted=false WHERE space_id=$1 AND user_id=$2');
  await change("UPDATE space_members SET notification_level='mentions' WHERE space_id=$1 AND user_id=$2", "UPDATE space_members SET notification_level='all' WHERE space_id=$1 AND user_id=$2");
  await change("UPDATE users SET status_text='Do Not Disturb' WHERE $1<>'' AND id=$2", "UPDATE users SET status_text=NULL WHERE $1<>'' AND id=$2");
  await change("UPDATE org_members SET is_active=false WHERE $1<>'' AND user_id=$2", "UPDATE org_members SET is_active=true WHERE $1<>'' AND user_id=$2");
});

test('a guest is told in their room; someone removed sees nothing of it, and starts anew when back', { skip }, async () => {
  await q("UPDATE org_members SET role='guest' WHERE org_id=$1 AND user_id=$2", [org, ben]);
  const one = await tell(ada, 'one');
  assert.deepEqual((await call(ben, 'GET', '/api/attention')).items.map((item: any) => item.source_id), [one]);
  await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [room, ben]);
  emitted.length = 0;
  await tell(ada, 'two');
  const seen = await call(ben, 'GET', '/api/attention');
  assert.deepEqual([seen.items, seen.counts.updates.count], [[], 0]);
  assert.equal(emitted.filter((row) => row.user === ben).length, 0);
  assert.equal((await entry(ben)).source_id, one);
  assert.deepEqual((await sendAlerts()).map((result: any) => result.reason), ['source_access_revoked']);
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, ben]);
  const three = await tell(ada, 'three');
  assert.deepEqual(await shows(ben), shape(1)(three), 'nothing from before they came back is counted');
});

test('each message alerts once, with its own words, tag and link', { skip }, async () => {
  const one = await tell(ada, 'first words');
  const two = await tell(cara, 'second words');
  assert.deepEqual(await sendAlerts(), [{ sent: 1, failed: 0 }, { sent: 1, failed: 0 }]);
  assert.deepEqual(pushes.map((push) => [push.title, push.body, push.url]), [
    ['Ada in #yard', 'first words', `/chat?space=${room}&message=${one}`], ['Cara in #yard', 'second words', `/chat?space=${room}&message=${two}`]]);
  assert.notEqual(pushes[0].tag, pushes[1].tag);
  assert.deepEqual(await sendAlerts(), []);
  env.PUSH_MESSAGE_PREVIEWS_ENABLED = false;
  try {
    await tell(ada, 'third');
    await tell(cara, 'fourth');
    await sendAlerts();
  } finally { env.PUSH_MESSAGE_PREVIEWS_ENABLED = true; }
  assert.deepEqual(pushes.slice(2).map((push) => push.title), ['Ada in #yard', 'Cara in #yard'], 'without previews, still its own sender');
});

test('an alert that waits is held once its message is read, seen, deleted or popped up, the others leave', { skip }, async () => {
  const reasons = async () => (await sendAlerts()).map((result: any) => result.reason ?? 'sent');
  const one = await tell(ada, 'one');
  const two = await tell(ada, 'two');
  await read(ben, one);
  assert.deepEqual(await reasons(), ['read_in_chat', 'sent']);

  const three = await tell(ada, 'three');
  await tell(ada, 'four');
  await call(ada, 'DELETE', `/api/messages/${three}`);
  assert.deepEqual(await reasons(), ['source_access_revoked', 'sent']);

  await tell(ada, 'five');
  await call(ben, 'POST', `/api/attention/${(await entry(ben)).id}/seen`);
  await tell(ada, 'six');
  assert.deepEqual(await reasons(), ['superseded', 'sent']);

  emitted.length = 0;
  for (const words of ['seven', 'eight', 'nine']) await tell(ada, words);
  const ids = heard('notification:new', ben).map((row) => row.id);
  assert.equal(new Set(ids).size, 3);
  await call(ben, 'POST', '/api/notifications/shown', { ids: [ids[0]] }, 204);
  await call(ben, 'POST', `/api/notifications/${encodeURIComponent(ids[2])}/shown`, undefined, 204);
  await call(cara, 'POST', '/api/notifications/shown', { ids: [ids[1]] }, 204);
  assert.deepEqual(await reasons(), ['shown_in_app', 'sent', 'shown_in_app']);
  assert.ok((await notice(ben))[0].metadata.shown_in_app_at);
  await call(cara, 'POST', `/api/notifications/${encodeURIComponent(ids[1])}/shown`, undefined, 404);
  assert.ok(two);
});

test('the live notice keeps its shape, with an id of its own for each message', { skip }, async () => {
  const one = await tell(ada, 'one');
  await tell(ada, 'two');
  const [first, second] = heard('notification:new', ben);
  assert.deepEqual(Object.keys(first).sort(), ['body', 'created_at', 'id', 'is_read', 'link', 'metadata', 'org_id', 'title', 'type', 'updated_at', 'user_id']);
  assert.deepEqual([first.type, first.title, first.body, first.is_read, first.metadata.message_id, first.metadata.space_id, first.metadata.is_direct_message],
    ['message', 'Ada in #yard', 'one', false, one, room, false]);
  assert.notEqual(first.id, second.id);
  await call(ben, 'PATCH', `/api/notifications/${encodeURIComponent(first.id)}/read`, undefined, 404);
  await call(ben, 'PATCH', `/api/notifications/${encodeURIComponent(second.id)}/read`);
  assert.equal((await notice(ben))[0].is_read, true);
});

/** Entries as every message made them before a room had one. */
async function earlierEntries(user: string, ids: string[]) {
  const { syncNotificationsToAttention } = await import('../src/lib/attention.js');
  const { notifications } = await import('@deft/db/schema');
  const rows = await db.insert(notifications).values(ids.map((id) => ({ org_id: org, user_id: user, type: 'message' as const, title: 'Ada in #yard', body: 'words',
    link: `/chat?space=${room}&message=${id}`, metadata: { message_id: id, space_id: room, is_direct_message: false } }))).returning();
  await syncNotificationsToAttention(rows, { deliver: false });
}

test('entries from before the update show until the room is read, then close in pages; none is deleted', { skip }, async () => {
  await q("INSERT INTO messages(id,org_id,space_id,user_id,content,created_at) SELECT gen_random_uuid()::text,$1,$2,$3,'old', now()-interval '1 hour'+n*interval '1 second' FROM generate_series(1,250) n", [org, room, ada]);
  const ids = (await q('SELECT id FROM messages WHERE space_id=$1 ORDER BY created_at', [room])).rows.map((row) => row.id as string);
  await earlierEntries(ben, ids);
  await earlierEntries(cara, ids.slice(0, 3));
  const keep = (await q("SELECT id FROM attention_items WHERE user_id=$1 AND dedupe_key=$2", [ben, `message:${ids[0]}`])).rows[0].id;
  await call(ben, 'POST', `/api/attention/${keep}/acknowledge`);
  assert.equal((await call(ben, 'GET', '/api/attention?lane=updates&count_only=1')).counts.updates.count, 250);
  const newest = await tell(ada, 'new');
  assert.deepEqual(await shows(ben), shape(1)(newest));
  const states = async () => Object.fromEntries((await q("SELECT state, count(*)::int AS n FROM attention_items WHERE user_id=$1 AND dedupe_key LIKE 'message:%' GROUP BY state", [ben])).rows.map((row) => [row.state, row.n]));
  emitted.length = 0;
  await read(ben, ids[99]);
  assert.deepEqual(await states(), { acknowledged: 1, open_unseen: 150, resolved: 99 });
  assert.equal(heard('attention:updated', ben).length, 1);
  await read(ben);
  assert.deepEqual(await states(), { acknowledged: 1, resolved: 249 });
  assert.equal((await q("SELECT count(*)::int AS n FROM notifications WHERE user_id=$1 AND is_read=false", [ben])).rows[0].n, 1, 'only the kept one is unread');
  assert.equal((await q("SELECT count(*)::int AS n FROM attention_items WHERE user_id=$1 AND state='open_unseen'", [cara])).rows[0].n, 4, 'nobody else\'s');
  await call(ben, 'GET', '/api/attention');
  assert.deepEqual(await states(), { acknowledged: 1, resolved: 249 });
});

test('what the previous version does with a notice of a room leaves its entry as it is', { skip }, async () => {
  const one = await tell(ada, 'one');
  await tell(ada, 'two');
  const kept = await entry(ben);
  const { syncNotificationsToAttention, notificationToAttentionDraft } = await import('../src/lib/attention.js');
  const { notifications } = await import('@deft/db/schema');
  const rows = await db.select().from(notifications).where(sql`${notifications.org_id} = ${org} AND ${notifications.type} = 'message'`);
  // It finds the notices its job names, each already on its entry.
  for (const row of rows) assert.equal(notificationToAttentionDraft(row).dedupeKey, `room:${room}`);
  await syncNotificationsToAttention(rows, { deliver: false });
  assert.deepEqual(await entry(ben), kept);
  assert.ok(one);
});

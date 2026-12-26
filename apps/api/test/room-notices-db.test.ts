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

/** The words of every statement sent while `run` runs. */
async function asking(run: () => Promise<unknown>, before?: (text: string) => Promise<unknown> | undefined): Promise<string[]> {
  const asked: string[] = [];
  const query = pg.Client.prototype.query;
  (pg.Client.prototype as any).query = function (this: unknown, first: any, ...rest: any[]) {
    const text = String(typeof first === 'string' ? first : first.text).replace(/\s+/g, ' ').trim();
    asked.push(text);
    const wait = before?.(text);
    return wait ? wait.then(() => (query as any).call(this, first, ...rest)) : (query as any).call(this, first, ...rest);
  };
  try { await run(); } finally { pg.Client.prototype.query = query; }
  return asked;
}
/** The statements that count messages of a room. */
const counting = (asked: string[]) => asked.filter((text) => /count\(\*\).* FROM messages m/i.test(text));
/** What the entry should say, from the messages themselves: those not read and not their own, from the one it opened with. */
const unread = async (user: string, where = room) => (await q(`SELECT count(*)::int AS n FROM messages m JOIN space_members sm ON sm.space_id=m.space_id AND sm.user_id=$2
  JOIN attention_items ai ON ai.user_id=$2 AND ai.dedupe_key='room:'||m.space_id JOIN messages first ON first.id=ai.metadata->>'room_since'
  WHERE m.space_id=$1 AND NOT m.is_deleted AND m.parent_id IS NULL AND m.user_id<>$2 AND m.created_at>COALESCE(sm.last_read_at,'-infinity') AND m.created_at>=first.created_at`, [where, user])).rows[0].n;
/** An entry that counts `many` messages: the first and the last told, the others only stored. */
async function longEntry(many: number) {
  const first = await tell(ada, 'first');
  await q("INSERT INTO messages(id,org_id,space_id,user_id,content,created_at) SELECT gen_random_uuid()::text,$1,$2,$3,'n '||n, clock_timestamp() FROM generate_series(1,$4::int) n", [org, room, ada, many - 2]);
  const between = (await q("SELECT id FROM messages WHERE space_id=$1 AND content LIKE 'n %' ORDER BY created_at, id", [room])).rows.map((row) => row.id as string);
  const last = await tell(ada, 'last');
  for (const user of [ben, cara]) assert.deepEqual(await shows(user), shape(many)(last));
  return { first, between, last };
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
  // The worker runs here for real. Daily jobs of the whole installation, left due by other test files, wait: they would write about these people too.
  await q("UPDATE job_queue SET run_at=now() + interval '1 day' WHERE queue='scheduled-jobs' AND status='pending' AND org_id IS DISTINCT FROM $1 AND run_at<=now() + interval '1 hour'", [org]);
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
  emitted.length = 0;
  assert.equal((await followUps()).length, 199);
  assert.deepEqual(await counts(), before);
  assert.deepEqual(await shows(ben), shape(200)(ids.at(-1)!));
  assert.deepEqual(heard('attention:new', ben).map((item) => item.event_count), [200], 'only the last one still is what the entry shows');
  assert.equal((await deliveries()).length, 200, 'each message has its browser alert');
  for (const user of everyone) await read(user);
  for (const user of everyone.slice(1)) assert.equal((await entry(user)).state, 'resolved');
  assert.equal((await q('SELECT count(*)::int AS n FROM notifications WHERE org_id=$1 AND NOT is_read', [org])).rows[0].n, 0);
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

test('above 100, a deleted message takes one from the number of whoever counted it, without counting', { skip }, async () => {
  const before = await tell(ada, 'before');
  for (const user of [ben, cara]) await read(user);
  // Ada has no entry: hers would be a short one, which is counted anew.
  await q('UPDATE space_members SET is_muted=true WHERE space_id=$1 AND user_id=$2', [room, ada]);
  const { between, last } = await longEntry(130);
  const own = await post(cara, 'from Cara');
  const all = await post(ada, '@all look');
  await settle();
  const end = await tell(ada, 'end');
  assert.deepEqual([(await entry(ben)).event_count, (await entry(cara)).event_count], [132, 131]);
  const gone = async (user: string, id: string, numbers: [number, number]) => {
    assert.deepEqual(counting(await asking(() => call(user, 'DELETE', `/api/messages/${id}`))), []);
    assert.deepEqual([await shows(ben), await shows(cara)], [shape(numbers[0])(end), shape(numbers[1])(end)]);
  };
  await gone(ada, between[5]!, [131, 130]);
  await gone(cara, own, [130, 130]);
  await gone(ada, all, [130, 130]);
  await gone(ada, before, [130, 130]);
  await gone(ada, last, [129, 129]);
  assert.deepEqual([await unread(ben), await unread(cara)], [129, 129]);
  // Deleted twice at once, it is taken once.
  await Promise.all([1, 2].map(() => app.request(`/api/messages/${between[6]}`, { method: 'DELETE', headers: { 'x-user': ada } })));
  assert.deepEqual(await shows(ben), shape(128)(end));
  // One already read is not counted: read up to an earlier message counts anew, whatever the number.
  await read(ben, between[19]);
  assert.deepEqual(await shows(ben), shape(await unread(ben))(end));
  const left = (await entry(ben)).event_count;
  assert.ok(left > 100);
  await call(ada, 'DELETE', `/api/messages/${between[10]}`);
  assert.deepEqual(await shows(ben), shape(left)(end));
  assert.deepEqual(await shows(cara), shape(127)(end));
});

test('above 100, the newest message deleted: the one before shows, one less, without counting', { skip }, async () => {
  const { between, last } = await longEntry(120);
  emitted.length = 0;
  assert.deepEqual(counting(await asking(() => call(ada, 'DELETE', `/api/messages/${last}`))), []);
  for (const user of [ben, cara]) {
    assert.deepEqual(await shows(user), shape(119)(between.at(-1)!));
    assert.equal(await unread(user), 119);
    assert.deepEqual([(await notice(user))[0].body, (await notice(user))[0].metadata.message_id], ['n 118', between.at(-1)]);
    assert.deepEqual(heard('attention:updated', user).map((item) => [item.body, item.event_count]), [['n 118', 119]]);
  }
});

test('"Own this" and "Later" count one less for a deleted message, never below one', { skip }, async () => {
  const one = await tell(ada, 'one');
  const two = await tell(ada, 'two');
  const three = await tell(ada, 'three');
  await call(ben, 'POST', `/api/attention/${(await entry(ben)).id}/acknowledge`, {});
  await call(cara, 'POST', `/api/attention/${(await entry(cara)).id}/snooze`, { until: new Date(Date.now() + 3_600_000).toISOString() });
  await read(cara, one);
  await call(ada, 'DELETE', `/api/messages/${one}`);
  assert.deepEqual([await shows(ben), await shows(cara)], [shape(2, 'acknowledged')(three), shape(3, 'snoozed')(three)], 'Cara had read it');
  await call(ada, 'DELETE', `/api/messages/${two}`);
  assert.deepEqual([await shows(ben), await shows(cara)], [shape(1, 'acknowledged')(three), shape(2, 'snoozed')(three)]);
  await q('UPDATE attention_items SET event_count=1 WHERE user_id=$1', [cara]);
  const four = await tell(cara, 'four');
  await q("UPDATE attention_items SET state='acknowledged', event_count=1 WHERE user_id=$1", [ben]);
  await call(ada, 'DELETE', `/api/messages/${three}`);
  assert.deepEqual(await shows(ben), shape(1, 'acknowledged')(four));
});

test('above 100, a late message is counted once, without counting the others', { skip }, async () => {
  const late = await post(ada, 'late');
  await q("UPDATE job_queue SET run_at=now()+interval '1 hour' WHERE data->>'messageId'=$1", [late]);
  const { first, last } = await longEntry(120);
  // Before the first one the entry counts.
  assert.deepEqual(counting(await asking(() => runAlerts(late))), []);
  assert.deepEqual(await shows(ben), shape(121)(last));
  assert.equal((await entry(ben)).metadata.room_since, late);
  assert.ok(first);

  // Counted with the one after it, before its own job ran.
  const early = await post(ada, 'early');
  await q("UPDATE job_queue SET run_at=now()+interval '1 hour' WHERE data->>'messageId'=$1", [early]);
  const next = await tell(ada, 'next');
  assert.deepEqual(await shows(ben), shape(123)(next));
  assert.deepEqual(counting(await asking(() => runAlerts(early))), []);
  assert.deepEqual(await shows(ben), shape(123)(next));
  assert.equal(await unread(ben), 123);

  // Saved only after the later one was on the entry.
  const saved = randomUUID();
  await q("INSERT INTO messages(id,org_id,space_id,user_id,content,created_at) SELECT $1,org_id,space_id,user_id,'slow',created_at - interval '1 microsecond' FROM messages WHERE id=$2", [saved, next]);
  const { sendMessageAlerts } = await import('../src/lib/message-alerts.js');
  await sendMessageAlerts({ orgId: org, spaceId: room, messageId: saved, mentionedUserIds: [], nativeRecipientIds: [] });
  for (const user of [ben, cara]) assert.deepEqual(await shows(user), shape(124)(next));
  assert.equal(await unread(ben), 124);
  assert.equal(heard('notification:new', ben).filter((row) => row.metadata.message_id === saved).length, 1);
});

test('the next message counts nothing for whoever is shown the one before it', { skip }, async () => {
  await tell(ada, 'one');
  await tell(ada, 'two');
  const three = await post(ada, 'three');
  assert.deepEqual(counting(await asking(() => runAlerts(three))), []);
  assert.deepEqual(await shows(ben), shape(3)(three));
  // Ben's own message lies between: his entry looks, and counts it not.
  await tell(ben, 'mine');
  const four = await tell(ada, 'four');
  assert.deepEqual([await shows(ben), await shows(cara)], [shape(4)(four), shape(5)(four)]);
});

test('a message shown because a newer one was deleted still tells and alerts once when its own job runs', { skip }, async () => {
  const one = await tell(ada, 'one');
  const [two, three] = [await post(ada, 'two'), await post(ada, 'three')];
  await runAlerts(three);
  await followUps();
  await call(ada, 'DELETE', `/api/messages/${three}`);
  assert.deepEqual(await shows(ben), shape(2)(two));
  await call(cara, 'POST', `/api/attention/${(await entry(cara)).id}/resolve`, {});
  await sendAlerts();
  emitted.length = pushes.length = 0;
  await runAlerts(two);
  await followUps();
  await runAlerts(two, true);
  await followUps();
  for (const user of [ben, cara]) assert.deepEqual(heard('notification:new', user).map((row) => row.body), ['two']);
  assert.deepEqual(await shows(ben), shape(2)(two));
  assert.equal((await entry(cara)).state, 'resolved');
  await sendAlerts();
  assert.deepEqual(pushes.map((push) => push.body), ['two']);
  const four = await tell(ada, 'four');
  assert.deepEqual(await shows(ben), shape(3)(four));
  assert.ok(one);
});

test('the follow-up of a message its only reader has read already shows and alerts nothing', { skip }, async () => {
  const one = await post(ada, 'one', direct);
  await read(ben, undefined, direct);
  await runAlerts(one);
  const [job] = await followUps();
  assert.deepEqual([job.data.roomMessage.versions, job.data.notificationIds], [{}, []]);
  assert.deepEqual(await entries(ben, direct), []);
  assert.deepEqual([heard('notification:new', ben).length, heard('attention:new', ben).length, (await deliveries()).length], [1, 0, 0]);
});

test('a newer message on the notice is not marked read with the one before it', { skip }, async () => {
  await tell(ada, 'one');
  const [first] = heard('notification:new', ben);
  let newer = false;
  await asking(() => call(ben, 'PATCH', `/api/notifications/${encodeURIComponent(first.id)}/read`, undefined, 404), (text) => {
    if (newer || !text.startsWith('update "notifications"')) return undefined;
    newer = true;
    return tell(ada, 'two');
  });
  assert.ok(newer);
  assert.deepEqual([(await notice(ben))[0].body, (await notice(ben))[0].is_read], ['two', false]);
});

test('an edit holds the people first, once, then their entries, then their notices', { skip }, async () => {
  const one = await tell(ada, `<@${cara}|Cara> one`);
  const asked = await asking(() => call(ada, 'PATCH', `/api/messages/${one}`, { content: `<@${cara}|Cara> two` }));
  const at = (words: RegExp) => asked.flatMap((text, index) => words.test(text) ? [index] : []);
  const [people, items, notices] = [at(/from "users".*for no key update/), at(/^update "attention_items"/), at(/^update "notifications"/)];
  assert.equal(people.length, 1);
  assert.match(asked[people[0]!]!, /order by "users"."id"/);
  assert.ok(items.length > 0 && notices.length > 0);
  assert.ok(people[0]! < Math.min(...items) && Math.max(...items) < Math.min(...notices), asked.join('\n'));
  assert.equal((await entry(ben)).body, '@Cara two');
  assert.deepEqual((await q("SELECT ai.body, n.body AS notice FROM attention_items ai JOIN notifications n ON 'notification:'||n.id=ai.source_event_id WHERE ai.user_id=$1 AND ai.dedupe_key=$2", [cara, `mention:${one}`])).rows,
    [{ body: '@Cara two', notice: '@Cara two' }]);
});

test('an edit reaches someone whose entry comes to show the message while it waits for them', { skip }, async () => {
  const one = await tell(ada, 'one');
  await tell(ada, 'two');
  const holder = await pool.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM users WHERE id=$1 FOR NO KEY UPDATE', [ben]);
    const edited = call(ada, 'PATCH', `/api/messages/${one}`, { content: 'one, corrected' });
    await Promise.race([edited, new Promise((resolve) => setTimeout(resolve, 400))]);
    await holder.query("UPDATE attention_items SET source_id=$2, body='one' WHERE user_id=$1", [ben, one]);
    await holder.query("UPDATE notifications SET body='one', metadata=metadata||jsonb_build_object('message_id',$2::text) WHERE user_id=$1", [ben, one]);
    await holder.query('COMMIT');
    await edited;
  } finally { holder.release(); }
  assert.deepEqual([(await entry(ben)).body, (await notice(ben))[0].body], ['one, corrected', 'one, corrected']);
  assert.equal((await entry(cara)).body, 'two');
});

test('an edit reaches the entry that shows the message, and tells nobody again', { skip }, async () => {
  const one = await tell(ada, 'one');
  const two = await tell(ada, 'two');
  emitted.length = 0;
  await call(ada, 'PATCH', `/api/messages/${two}`, { content: 'two, corrected' });
  await call(ada, 'PATCH', `/api/messages/${one}`, { content: 'one, corrected' });
  await settle();
  for (const user of [ben, cara]) assert.deepEqual(heard('attention:updated', user).map((item) => item.body), ['two, corrected'], 'open lists show the new words');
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

test('with many earlier entries of one room, a read of another still asks one query', { skip }, async () => {
  await q("INSERT INTO messages(id,org_id,space_id,user_id,content,created_at) SELECT gen_random_uuid()::text,$1,$2,$3,'old', now()-interval '1 hour'+n*interval '1 second' FROM generate_series(1,150) n", [org, room, ada]);
  await earlierEntries(ben, (await q('SELECT id FROM messages WHERE space_id=$1', [room])).rows.map((row) => row.id));
  const { roomRead } = await import('../src/lib/room-notices.js');
  await q('UPDATE space_members SET last_read_at=now() WHERE user_id=$1', [ben]);
  assert.equal((await asking(() => roomRead({ orgId: org, userId: ben, spaceId: direct }))).length, 1);
  const asked = await asking(() => roomRead({ orgId: org, userId: ben, spaceId: room }));
  assert.deepEqual(asked.filter((text) => /^SELECT ai\.id.*ORDER BY/i.test(text)), [], 'a page is taken without sorting them');
  assert.equal((await q("SELECT count(*)::int AS n FROM attention_items WHERE user_id=$1 AND state='resolved'", [ben])).rows[0].n, 150);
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

/** Runs what is queued as the worker claims it, browser alerts without their delay; every job must be done at its first try. */
async function work() {
  const { _pollQueueBatchForTest } = await import('../src/workers/index.js');
  for (;;) {
    await q("UPDATE job_queue SET run_at=now() WHERE name='attention-delivery' AND status='pending'");
    const { rows: [due] } = await q("SELECT count(*)::int AS n FROM job_queue WHERE (org_id=$1 OR name='attention-delivery') AND queue='scheduled-jobs' AND status='pending' AND run_at<=now()", [org]);
    if (due.n === 0) break;
    await _pollQueueBatchForTest('scheduled-jobs');
  }
  const { rows } = await q("SELECT name, status, attempts, error FROM job_queue WHERE (org_id=$1 OR name='attention-delivery') AND queue='scheduled-jobs' AND (status<>'completed' OR attempts<>1) AND run_at<=now()", [org]);
  assert.deepEqual(rows, []);
}
const live = (user: string) => heard('attention:new', user).map((item) => [item.source_id, item.event_count]);

test('the worker shows each message of a room live and sends its browser alert', { skip }, async () => {
  const ids: string[] = [];
  for (const words of ['one', 'two', 'three']) { ids.push(await post(ada, words)); await work(); }
  for (const user of [ben, cara]) assert.deepEqual(live(user), ids.map((id, at) => [id, at + 1]));
  assert.deepEqual(pushes.map((push) => push.body), ['one', 'two', 'three']);
});

test('several messages waiting for the worker at once: the last one is shown live, and each has its browser alert', { skip }, async () => {
  const ids: string[] = [];
  for (const words of ['one', 'two', 'three', 'four']) ids.push(await post(ada, words));
  for (const id of ids) await runAlerts(id);
  const { rows: [waiting] } = await q("SELECT count(*)::int AS n FROM job_queue WHERE org_id=$1 AND name='notification-attention-sync' AND status='pending'", [org]);
  assert.equal(waiting.n, 4);
  // The alert jobs find each message told already.
  await work();
  for (const user of [ben, cara]) assert.deepEqual(live(user), [[ids[3], 4]]);
  assert.deepEqual(pushes.map((push) => push.body).sort(), ['four', 'one', 'three', 'two']);
});

test('room messages and ordinary notices of one workspace in one batch: each is shown and alerted', { skip }, async () => {
  const { createNotificationsIfAllowed } = await import('../src/lib/notification-policy.js');
  const { _pollQueueBatchForTest } = await import('../src/workers/index.js');
  const noticeOf = (user_id: string, title: string) => createNotificationsIfAllowed([{ org_id: org, user_id, type: 'system', title, link: '/inbox' }], { channel: 'system' });
  const one = await post(ada, 'one');
  await runAlerts(one);
  await noticeOf(ben, 'first notice');
  const two = await post(cara, 'two');
  await runAlerts(two);
  await noticeOf(ben, 'second notice');
  const handled: Array<[boolean, number]> = [];
  await _pollQueueBatchForTest('scheduled-jobs', { resolveHandler: async (_queue: string, name: string) => {
    const handler = (await (await import('../src/workers/index.js'))._getScheduledJobHandlerForTest(name))!;
    return async (job: any) => { if (name === 'notification-attention-sync') handled.push([Boolean(job.data.roomMessage), job.data.notificationIds.length]); return handler(job); };
  } } as never);
  assert.deepEqual(handled.sort(), [[false, 2], [true, 2], [true, 2]], 'the ordinary notices stay one group');
  await work();
  const own = heard('attention:new', ben);
  assert.deepEqual(own.filter((item) => item.source_type === 'message').map((item) => item.source_id), [two]);
  assert.deepEqual(own.filter((item) => item.source_type !== 'message').map((item) => item.title).sort(), ['first notice', 'second notice']);
  assert.deepEqual(pushes.filter((push) => /yard/.test(push.title)).map((push) => push.body).sort(), ['one', 'two']);
});

test('the worker finishes the follow-up of a message everybody has read, and the room counts as told', { skip }, async () => {
  const one = await post(ada, 'one', direct);
  await read(ben, undefined, direct);
  await work();
  const { rows: [told] } = await q('SELECT status, attempts, data FROM job_queue WHERE org_id=$1 AND dedupe_key=$2', [org, `room-notices:${one}`]);
  assert.deepEqual([told.status, told.attempts, told.data.notificationIds], ['completed', 1, []]);
  await runAlerts(one, true);
  assert.equal(heard('notification:new', ben).length, 1);
  assert.deepEqual([await entries(ben, direct), pushes], [[], []]);
});

const until = (ms: number) => new Date(Date.now() + ms).toISOString();
const act = async (user: string, action: string, body: unknown = {}) => call(user, 'POST', `/api/attention/${(await entry(user)).id}/${action}`, body);

test('"Own this" and "Later" come back once the messages after them are read', { skip }, async () => {
  const one = await tell(ada, 'one');
  await act(ben, 'acknowledge');
  const later = until(3_600_000);
  await act(cara, 'snooze', { until: later });
  const before = [await entry(ben), await entry(cara)];
  emitted.length = 0;
  const two = await tell(ada, 'two');
  const three = await tell(ada, 'three');
  for (const user of [ben, cara]) {
    assert.deepEqual(await shows(user), shape(3)(three));
    assert.deepEqual(live(user).map(([id]) => id), [two, three], 'each comes as new');
  }
  assert.equal((await deliveries()).length, 3);
  // Read up to the second: one is left, and the entry stays new.
  await read(ben, two);
  assert.deepEqual(await shows(ben), shape(1)(three));
  emitted.length = 0;
  for (const user of [ben, cara]) await read(user);
  const after = [await entry(ben), await entry(cara)];
  assert.deepEqual(after.map((row) => [row.source_id, row.state, row.resolved_at, row.metadata.room_chosen]), [[one, 'acknowledged', null, undefined], [one, 'snoozed', null, undefined]]);
  const words = (row: any) => [row.event_count, row.title, row.body, row.link, row.metadata.message_id];
  assert.deepEqual(after.map(words), before.map(words), 'the message they chose, not the newest');
  assert.deepEqual(after.map((row) => [row.acknowledged_at, row.snoozed_until]), before.map((row) => [row.acknowledged_at, row.snoozed_until]));
  assert.ok(after.every((row) => row.seen_at !== null));
  assert.equal(before[1].snoozed_until !== null, true);
  for (const [user, state] of [[ben, 'acknowledged'], [cara, 'snoozed']] as const) {
    assert.deepEqual(heard('attention:updated', user).map((item) => [item.state, item.body]), [[state, 'one']]);
    assert.deepEqual([(await notice(user))[0].is_read, (await notice(user))[0].body], [true, 'one']);
  }
  // And again, after one more message; only what is unread is counted.
  const four = await tell(ada, 'four');
  for (const user of [ben, cara]) assert.deepEqual(await shows(user), shape(1)(four));
  for (const user of [ben, cara]) await read(user);
  assert.deepEqual([await shows(ben), await shows(cara)], [[one, 1, 'acknowledged'], [one, 1, 'snoozed']]);
});

test('"Later" whose time has passed closes when the room is read', { skip }, async () => {
  await tell(ada, 'one');
  await act(ben, 'snooze', { until: until(3_600_000) });
  await tell(ada, 'two');
  await q(`UPDATE attention_items SET metadata=jsonb_set(metadata,'{room_chosen,until}','"2020-01-01T00:00:00"') WHERE user_id=$1`, [ben]);
  await read(ben);
  assert.equal((await entry(ben)).state, 'resolved');
});

/** "Later" on Ben's entry for a moment, what happens `meanwhile`, and its return by the job of its own. */
async function putOff(meanwhile: () => Promise<unknown> = async () => {}) {
  await act(ben, 'snooze', { until: until(150) });
  const { rows: [job] } = await q("SELECT data FROM job_queue WHERE org_id=$1 AND name='attention-wake' ORDER BY created_at DESC LIMIT 1", [org]);
  await meanwhile();
  await new Promise((resolve) => setTimeout(resolve, 200));
  emitted.length = 0;
  const { handleAttentionWake } = await import('../src/workers/handlers/attention-wake.js');
  await handleAttentionWake({ name: 'attention-wake', data: job.data, attempts: 1 } as never);
}
const reasonsNow = async () => (await sendAlerts()).map((result: any) => result.reason ?? 'sent');

test('back from "Later" an entry is new again, also when its message was read meanwhile; no earlier alert leaves', { skip }, async () => {
  const one = await tell(ada, 'one');
  await putOff(() => read(ben));
  const back = await entry(ben);
  assert.deepEqual([back.source_id, back.state, back.seen_at, back.metadata.unseen_from], [one, 'open_unseen', null, back.version]);
  assert.deepEqual((await call(ben, 'GET', '/api/attention?lane=updates')).counts.updates, { count: 1, unseen: 1 });
  assert.equal(heard('attention:updated', ben).length, 1);
  assert.deepEqual(await reasonsNow(), ['superseded']);
  // The next message alerts as ever, and a read closes it.
  const two = await tell(ada, 'two');
  assert.deepEqual([(await entry(ben)).source_id, await reasonsNow()], [two, ['sent']]);
  await read(ben);
  assert.equal((await entry(ben)).state, 'resolved');
});

test('back from "Later" unread: its alert from before does not leave', { skip }, async () => {
  await tell(ada, 'one');
  await putOff();
  assert.deepEqual([(await entry(ben)).seen_at, await reasonsNow(), pushes], [null, ['superseded'], []]);
});

test('a newer message during "Later" has the entry already: the return changes nothing, and only that message alerts', { skip }, async () => {
  await tell(ada, 'one');
  let two = '', before: any;
  await putOff(async () => { two = await tell(ada, 'two'); before = await entry(ben); });
  assert.deepEqual(await entry(ben), before);
  assert.deepEqual([before.source_id, before.state], [two, 'open_unseen']);
  assert.equal(heard('attention:updated', ben).length, 0);
  assert.deepEqual([await reasonsNow(), pushes.map((push) => push.body)], [['superseded', 'sent'], ['two']]);
});

test('whoever left the room during "Later" hears nothing of its return', { skip }, async () => {
  await tell(ada, 'one');
  await putOff(() => q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [room, ben]));
  assert.deepEqual(emitted.filter((one) => one.user === ben), []);
  const listed = await call(ben, 'GET', '/api/attention?lane=updates');
  assert.deepEqual([listed.items, listed.counts.updates], [[], { count: 0, unseen: 0 }]);
  await reasonsNow();
  assert.deepEqual(pushes, []);
});

test('"Own this" or "Later" pressed again takes the place of the one before, and clearing closes for good', { skip }, async () => {
  await tell(ada, 'one');
  await act(ben, 'acknowledge');
  await act(cara, 'snooze', { until: until(3_600_000) });
  const two = await tell(ada, 'two');
  await act(ben, 'snooze', { until: until(7_200_000) });
  await act(cara, 'acknowledge');
  assert.deepEqual([(await entry(ben)).metadata.room_chosen, (await entry(cara)).metadata.room_chosen], [undefined, undefined]);
  await tell(ada, 'three');
  for (const user of [ben, cara]) await read(user);
  const [mine, hers] = [await entry(ben), await entry(cara)];
  assert.deepEqual([mine.state, hers.state, hers.snoozed_until], ['snoozed', 'acknowledged', null]);
  assert.deepEqual([mine, hers].map((row) => [row.source_id, row.event_count, row.body]), [[two, 2, 'two'], [two, 2, 'two']], 'with the number it had');
  assert.ok(mine.snoozed_until.getTime() > hers.updated_at.getTime() + 5_000_000);

  await tell(ada, 'four');
  await act(cara, 'resolve');
  await read(cara);
  assert.equal((await entry(cara)).state, 'resolved');
  const five = await tell(ada, 'five');
  assert.deepEqual(await shows(cara), [five, 1, 'open_unseen']);
  await read(cara);
  assert.equal((await entry(cara)).state, 'resolved', 'a plain entry again');
});

test('the messages after "Own this" deleted: what was owned shows again', { skip }, async () => {
  const one = await tell(ada, 'one');
  await act(ben, 'acknowledge');
  await read(ben);
  const two = await tell(ada, 'two');
  emitted.length = 0;
  await call(ada, 'DELETE', `/api/messages/${two}`);
  assert.deepEqual(await shows(ben), shape(1, 'acknowledged')(one));
  assert.deepEqual([(await entry(ben)).body, (await notice(ben))[0].body, (await notice(ben))[0].is_read], ['one', 'one', true]);
  assert.deepEqual(heard('attention:updated', ben).map((item) => [item.state, item.body]), [['acknowledged', 'one']]);
  await call(ada, 'DELETE', `/api/messages/${one}`);
  assert.equal((await entry(ben)).state, 'resolved');
});

test('the message of "Own this" deleted while a later one shows: the entry closes when the room is read', { skip }, async () => {
  const one = await tell(ada, 'one');
  await act(ben, 'acknowledge');
  const two = await tell(ada, 'two');
  await call(ada, 'DELETE', `/api/messages/${one}`);
  assert.deepEqual(await shows(ben), shape(1)(two));
  await read(ben);
  assert.deepEqual([(await entry(ben)).source_id, (await entry(ben)).state], [two, 'resolved']);
});

test('the messages after "Own this" and "Later" deleted, the room never opened: the entry goes back all the same', { skip }, async () => {
  await tell(ada, 'one');
  const two = await tell(ada, 'two');
  await act(ben, 'acknowledge');
  await act(cara, 'snooze', { until: until(3_600_000) });
  const before = [await entry(ben), await entry(cara)];
  const three = await tell(ada, 'three');
  const four = await tell(ada, 'four');
  await call(ada, 'DELETE', `/api/messages/${four}`);
  for (const user of [ben, cara]) assert.deepEqual(await shows(user), shape(3)(three), 'one after the chosen is left: still new');
  await call(ada, 'DELETE', `/api/messages/${three}`);
  assert.deepEqual([await shows(ben), await shows(cara)], [shape(2, 'acknowledged')(two), shape(2, 'snoozed')(two)]);
  const after = [await entry(ben), await entry(cara)];
  const kept = (row: any) => [row.acknowledged_at, row.snoozed_until, row.title, row.body, row.link];
  assert.deepEqual(after.map(kept), before.map(kept));
  assert.deepEqual(after.map((row) => row.metadata.room_chosen), [undefined, undefined]);
});

test('the message of "Own this" and all after it deleted: the one before it is owned, as it was with it', { skip }, async () => {
  const one = await tell(ada, 'one');
  const two = await tell(ada, 'two');
  await act(ben, 'acknowledge');
  await act(cara, 'snooze', { until: until(3_600_000) });
  const three = await tell(ada, 'three');
  await call(ada, 'DELETE', `/api/messages/${two}`);
  assert.deepEqual(await shows(ben), shape(2)(three));
  await call(ada, 'DELETE', `/api/messages/${three}`);
  assert.deepEqual([await shows(ben), await shows(cara)], [shape(1, 'acknowledged')(one), shape(1, 'snoozed')(one)]);
  assert.deepEqual([(await entry(ben)).body, (await notice(ben))[0].body], ['one', 'one']);
  await call(ada, 'DELETE', `/api/messages/${one}`);
  for (const user of [ben, cara]) assert.equal((await entry(user)).state, 'resolved');
});

test('the message of "Own this" comes back with its words now, also after everything was marked seen', { skip }, async () => {
  const one = await tell(ada, 'one');
  await act(ben, 'acknowledge');
  await tell(ada, 'two');
  await call(ada, 'PATCH', `/api/messages/${one}`, { content: 'one, corrected' });
  assert.equal((await entry(ben)).body, 'two');
  await call(ben, 'POST', '/api/attention/mark-all-seen');
  assert.equal((await entry(ben)).state, 'open_seen');
  await read(ben);
  assert.deepEqual(await shows(ben), shape(1, 'acknowledged')(one));
  assert.deepEqual([(await entry(ben)).body, (await notice(ben))[0].body], ['one, corrected', 'one, corrected']);
});

test('whoever has left the room gets no newer words from a follow-up that comes late', { skip }, async () => {
  const one = await tell(ada, 'one');
  await act(ben, 'acknowledge');
  const two = await post(ada, 'two');
  await settleMessageAlerts(org);
  for (const user of [ben, cara]) assert.deepEqual(await shows(user), shape(2)(two));
  await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [room, ben]);
  await q("UPDATE messages SET content='after they left', edited_at=now() WHERE id=$1", [one]);
  await q('UPDATE messages SET is_deleted=true WHERE id=$1', [two]);
  await followUps();
  assert.deepEqual([(await entry(ben)).state, (await entry(ben)).body, (await notice(ben))[0].body], ['resolved', 'two', 'two']);
  assert.deepEqual([(await entry(cara)).source_id, (await entry(cara)).body], [one, 'after they left']);
});

test('a late message from before the entry was cleared brings none of the cleared ones back', { skip }, async () => {
  const wait = async (words: string) => { const id = await post(ada, words); await q("UPDATE job_queue SET run_at=now()+interval '1 hour' WHERE data->>'messageId'=$1", [id]); return id; };
  const late = await wait('late');
  const two = await tell(ada, 'two');
  const between = await wait('between');
  for (const user of [ben, cara]) await act(user, 'resolve');
  await tell(ada, 'three');
  const four = await tell(ada, 'four');
  await runAlerts(late);
  assert.deepEqual(await shows(ben), shape(2)(four));
  assert.equal(heard('notification:new', ben).at(-1).body, 'late', 'they are told of it');
  await runAlerts(between);
  assert.deepEqual(await shows(ben), shape(3)(four), 'one from after the cleared one counts');
  await call(ada, 'DELETE', `/api/messages/${four}`);
  await call(ada, 'DELETE', `/api/messages/${(await entry(ben)).source_id}`);
  assert.deepEqual(await shows(ben), shape(1)(between));
  await call(ada, 'DELETE', `/api/messages/${between}`);
  assert.equal((await entry(ben)).state, 'resolved');
  assert.ok(two);
});

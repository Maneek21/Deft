/**
 * The Inbox row of a call: urgent while it runs; "Missed call" afterwards for
 * who was not in it, gone for who was. Real sockets, memberships and Inbox
 * route; only the push service is a stand-in.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/call-notices-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import webpush from 'web-push';
import { destroyRoom, getRoomBySpace } from '../src/huddle-rooms.js';
import { closeDb } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { evictActiveHuddleParticipants, setupSocket } from '../src/socket.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const { io: connect } = createRequire(new URL('../../web/package.json', import.meta.url))('socket.io-client');
const url = safeTestDatabaseUrl();
if (!url) throw new Error('This test needs a disposable DEFT_TEST_DATABASE_URL');
const pool = new pg.Pool({ connectionString: url, max: 4 });
const q = (text: string, values: unknown[] = []) => pool.query(text, values);

const org = randomUUID(), room = randomUUID();
const ids = { ada: randomUUID(), ben: randomUUID(), cara: randomUUID() };
type Who = keyof typeof ids;
const NAMES: Record<Who, string> = { ada: 'Ada Moss', ben: 'Ben Lund', cara: 'Cara Vale' };
const everyone = Object.values(ids);

const server = createServer();
const app = new Hono();
let sockets: ReturnType<typeof setupSocket>;
let address = '';
const open: any[] = [];
const settings = { VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY: env.VAPID_PRIVATE_KEY, VAPID_SUBJECT: env.VAPID_SUBJECT };

before(async () => {
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [org, 'Calls', `calls-${org}`]);
  for (const who of Object.keys(ids) as Who[]) {
    await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)", [ids[who], `${ids[who]}@example.test`, NAMES[who]]);
    await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), org, ids[who]]);
  }
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'yard','private',$3)", [room, org, ids.ada]);
  await q('INSERT INTO space_members(id,space_id,user_id) SELECT gen_random_uuid()::text, $1, unnest($2::text[])', [room, everyone]);
  app.use('*', async (c, next) => {
    const id = c.req.header('x-user')!;
    c.set('user', { id, org_id: org, email: `${id}@example.test`, sid: id, role: 'member' } as never);
    await next();
  });
  app.route('/api/attention', (await import('../src/routes/attention.js')).attentionRoutes);
  sockets = setupSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  for (const table of ['attention_deliveries', 'attention_events', 'attention_items', 'notifications']) await q(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
});

afterEach(async () => {
  for (const socket of open.splice(0)) socket.close();
  await evictActiveHuddleParticipants({ orgId: org, spaceId: room, reason: 'space_archived' });
  await until('everyone has gone', () => sockets.sockets.sockets.size === 0);
});

after(async () => {
  Object.assign(env, settings);
  await new Promise<void>((resolve) => sockets.close(() => resolve()));
  await q('DELETE FROM job_queue WHERE org_id=$1', [org]);
  for (const table of ['web_push_subscriptions', 'attention_deliveries', 'attention_events', 'attention_items', 'notifications']) await q(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
  await q('DELETE FROM space_members WHERE space_id=$1', [room]);
  await q('DELETE FROM spaces WHERE id=$1', [room]);
  await q('DELETE FROM org_members WHERE org_id=$1', [org]);
  await q('DELETE FROM web_sessions WHERE user_id=ANY($1::text[])', [everyone]).catch(() => {});
  await q('DELETE FROM users WHERE id=ANY($1::text[])', [everyone]).catch(() => {});
  await q('DELETE FROM orgs WHERE id=$1', [org]).catch(() => {});
  await pool.end();
  await closeDb();
});

async function until(what: string, done: () => boolean | Promise<boolean>, ms = 8_000) {
  const deadline = Date.now() + ms;
  while (!await done()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
async function page(who: Who) {
  const { accessToken } = await createWebSession({ id: ids[who], org_id: org, email: `${ids[who]}@example.test` });
  const socket = connect(address, { auth: { token: accessToken }, transports: ['websocket'], reconnection: false, forceNew: true });
  open.push(socket);
  const heard: Array<{ event: string; data: any }> = [];
  socket.onAny((event: string, data: any) => heard.push({ event, data }));
  await new Promise<void>((resolve, reject) => { socket.once('presence:init', () => resolve()); socket.once('connect_error', reject); });
  return { socket, heard };
}
type Page = Awaited<ReturnType<typeof page>>;
const row = async (who: Who) => (await q('SELECT * FROM attention_items WHERE org_id=$1 AND user_id=$2', [org, ids[who]])).rows[0];
const shows = async (who: Who) => { const it = await row(who); return it && [it.title, it.priority, it.state]; };
const list = async (who: Who) => (await (await app.request('/api/attention?lane=needs_you', { headers: { 'x-user': ids[who] } })).json()).items;
async function act(who: Who, action: string, body: unknown = {}) {
  const response = await app.request(`/api/attention/${(await row(who)).id}/${action}`, { method: 'POST', headers: { 'x-user': ids[who], 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal(response.status, 200);
}
/** Ada starts a call; everybody in the room has its row. */
async function start(ada: Page): Promise<string> {
  ada.socket.emit('huddle:create', { space_id: room });
  await until('the call is there', () => Boolean(getRoomBySpace(room, org)?.participants.size));
  const { id } = getRoomBySpace(room, org)!;
  for (const who of ['ben', 'cara'] as const) await until(`${who} has the row`, async () => (await row(who))?.metadata.huddle_id === id);
  return id;
}
async function join(one: Page, id: string) {
  const joined = new Promise((resolve) => one.socket.once('huddle:joined', resolve));
  one.socket.emit('huddle:join', { huddle_id: id });
  await joined;
}
const URGENT = ['Ada Moss started a huddle', 'critical', 'open_unseen'];
const MISSED = ['Missed call from Ada Moss', 'normal', 'open_unseen'];

test('the row is urgent during the call; then it is a missed call for who was not in it, and gone for who was', async () => {
  const [ada, ben, cara] = [await page('ada'), await page('ben'), await page('cara')];
  const id = await start(ada);
  assert.deepEqual([await shows('ben'), await shows('cara')], [URGENT, URGENT]);
  await join(ben, id);
  await until('it is gone for Ben, who is in the call', async () => (await row('ben')).state === 'resolved');
  assert.deepEqual(await list('ben'), []);
  assert.deepEqual(await shows('cara'), URGENT);
  ada.socket.emit('huddle:leave', { huddle_id: id });
  ben.socket.emit('huddle:leave', { huddle_id: id });
  await until('the call is over for Cara', async () => (await row('cara')).priority === 'normal');
  assert.deepEqual(await shows('cara'), MISSED);
  assert.deepEqual((await list('cara')).map((item: any) => [item.title, item.body]), [['Missed call from Ada Moss', '#yard']]);
  assert.deepEqual(await list('ben'), []);
  await until('open pages are told', () => cara.heard.some(({ event, data }) => event === 'attention:updated' && data.title === MISSED[0]));
  const { rows: [notice] } = await q("SELECT title FROM notifications WHERE org_id=$1 AND user_id=$2", [org, ids.cara]);
  assert.equal(notice.title, MISSED[0], 'the notice behind it says the same');
});

test('a call whose people all lose the connection, and one closed with its room, end the same way', async () => {
  const ada = await page('ada');
  await start(ada);
  ada.socket.close();
  await until('the first is over', async () => (await row('cara')).priority === 'normal');
  assert.deepEqual(await shows('cara'), MISSED);
  await start(await page('ada'));
  await until('the second rings', async () => (await row('cara')).priority === 'critical');
  await evictActiveHuddleParticipants({ orgId: org, spaceId: room, userId: ids.ada, reason: 'space_membership_revoked' });
  await until('the second is over', async () => (await row('cara')).priority === 'normal');
  assert.deepEqual([(await row('cara')).title, (await row('cara')).event_count], [MISSED[0], 2], 'two missed calls, one row');
});

test('calls the person was in are not counted on the next one', async () => {
  const [ada, ben] = [await page('ada'), await page('ben')];
  for (let n = 0; n < 2; n += 1) {
    const id = await start(ada);
    assert.equal((await row('ben')).event_count, 1);
    await join(ben, id);
    await until('it is gone', async () => (await row('ben')).state === 'resolved');
    await evictActiveHuddleParticipants({ orgId: org, spaceId: room, reason: 'space_archived' });
  }
});

test('"Own this" and "Later" stay on a call that ended', async () => {
  await start(await page('ada'));
  await act('ben', 'acknowledge');
  await act('cara', 'snooze', { until: new Date(Date.now() + 3_600_000).toISOString() });
  await evictActiveHuddleParticipants({ orgId: org, spaceId: room, reason: 'space_archived' });
  await until('both are missed calls', async () => (await row('ben')).priority === 'normal' && (await row('cara')).priority === 'normal');
  assert.deepEqual([await shows('ben'), await shows('cara')], [[MISSED[0], 'normal', 'acknowledged'], [MISSED[0], 'normal', 'snoozed']]);
  assert.ok((await row('cara')).snoozed_until);
});

test('calls that ended with the server, and older rows, are missed calls after a start; one that runs stays urgent', async () => {
  const { endForgottenCalls } = await import('../src/lib/call-notices.js');
  await start(await page('ada'));
  await q(`INSERT INTO attention_items(id,org_id,user_id,kind,lane,priority,state,dedupe_key,source_type,source_id,title,metadata,last_event_at)
    SELECT gen_random_uuid()::text,$1,$2,'huddle_started','needs_you','critical',state,'huddle:'||state,'space',$3,'Cara Vale started a huddle',jsonb_build_object('huddle_id',state),now()-interval '4 minutes'
    FROM unnest(ARRAY['open_seen','resolved']) AS state`, [org, ids.ada, room]);
  await endForgottenCalls();
  assert.deepEqual(await shows('ben'), URGENT);
  const { rows } = await q('SELECT title, priority, state FROM attention_items WHERE user_id=$1 ORDER BY state', [ids.ada]);
  assert.deepEqual(rows, [{ title: 'Missed call from Cara Vale', priority: 'normal', state: 'open_seen' }, { title: 'Cara Vale started a huddle', priority: 'critical', state: 'resolved' }]);
});

test('a call another server holds stays urgent while that server gives a sign, and is a missed call after three minutes without one', async () => {
  const { endForgottenCalls, signOfCalls } = await import('../src/lib/call-notices.js');
  const [ada, cara] = [await page('ada'), await page('cara')];
  const id = await start(ada);
  await q("UPDATE attention_items SET last_event_at=now()-interval '10 minutes' WHERE org_id=$1", [org]);
  const before = await row('cara');
  await signOfCalls();
  // The sign alone is new: no version, no event, nothing for open pages.
  const { metadata: { call_sign_at: sign, ...metadata }, ...signed } = await row('cara');
  assert.ok(sign);
  assert.deepEqual({ ...signed, metadata }, before);
  assert.equal((await q("SELECT count(*)::int AS n FROM attention_events WHERE org_id=$1 AND event_type<>'source_event'", [org])).rows[0].n, 0);
  // From here on this server is another one: it does not know the call.
  destroyRoom(id);
  await endForgottenCalls();
  assert.deepEqual([await shows('ben'), await shows('cara')], [URGENT, URGENT]);
  assert.equal(cara.heard.some(({ event }) => event === 'attention:updated'), false);
  await q(`UPDATE attention_items SET metadata=metadata||jsonb_build_object('call_sign_at', now()-interval '4 minutes') WHERE org_id=$1`, [org]);
  await endForgottenCalls();
  assert.deepEqual([await shows('ben'), await shows('cara')], [MISSED, MISSED]);
});

test('a row that names no call, or whose call never gave a sign, counts by its age', async () => {
  const { endForgottenCalls } = await import('../src/lib/call-notices.js');
  for (const [who, metadata, age] of [['ada', {}, '4 minutes'], ['ben', { huddle_id: 'gone' }, '4 minutes'], ['cara', {}, '1 minute']] as const) {
    await q(`INSERT INTO attention_items(id,org_id,user_id,kind,lane,priority,state,dedupe_key,source_type,source_id,title,metadata,last_event_at)
      VALUES(gen_random_uuid()::text,$1,$2,'huddle_started','needs_you','critical','open_unseen','huddle:'||$3,'space',$3,'Ada Moss started a huddle',$4,now()-$5::interval)`, [org, ids[who], room, JSON.stringify(metadata), age]);
  }
  await endForgottenCalls();
  assert.deepEqual([await shows('ada'), await shows('ben'), await shows('cara')], [MISSED, MISSED, URGENT]);
  await q("UPDATE attention_items SET last_event_at=now()-interval '4 minutes' WHERE org_id=$1", [org]);
  await endForgottenCalls();
  assert.deepEqual(await shows('cara'), MISSED);
});

test('who joined a call and left before its end has no missed call', async () => {
  const [ada, ben] = [await page('ada'), await page('ben'), await page('cara')];
  const id = await start(ada);
  await join(ben, id);
  await until('it is gone for Ben', async () => (await row('ben')).state === 'resolved');
  ben.socket.emit('huddle:leave', { huddle_id: id });
  await until('Ben has left', () => getRoomBySpace(room, org)!.participants.size === 1);
  await evictActiveHuddleParticipants({ orgId: org, spaceId: room, reason: 'space_archived' });
  await until('the call is over for Cara', async () => (await row('cara')).priority === 'normal');
  assert.deepEqual([await shows('cara'), await list('ben')], [MISSED, []]);
  assert.deepEqual([(await row('ben')).title, (await row('ben')).state], ['Ada Moss started a huddle', 'resolved']);
  assert.equal(ben.heard.some(({ data }) => String(data?.title).startsWith('Missed call')), false);
});

test('an alert of a call that has not left yet does not ring once the call is over', async () => {
  const keys = webpush.generateVAPIDKeys();
  Object.assign(env, { VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: 'mailto:push-test@example.test' });
  const { protectPushSubscription } = await import('../src/lib/push-subscription.js');
  const device = protectPushSubscription({ endpoint: `https://fcm.googleapis.com/fcm/send/${org}`, p256dh: keys.publicKey, auth: 'abcdefghijklmnop' });
  await q('INSERT INTO web_push_subscriptions(id,org_id,user_id,endpoint,endpoint_hash,p256dh,auth) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [randomUUID(), org, ids.cara, device.endpoint, device.endpoint_hash, device.p256dh, device.auth]);
  await q('UPDATE users SET notification_preferences=$2 WHERE id=$1', [ids.cara, JSON.stringify({ push: { enabled: true, chat: true } })]);
  await start(await page('ada'));
  const waiting = async () => (await q('SELECT id, next_attempt_at <= now() AS now FROM attention_deliveries WHERE org_id=$1 AND user_id=$2', [org, ids.cara])).rows;
  await until('its alert is queued', async () => (await waiting()).length === 1);
  await evictActiveHuddleParticipants({ orgId: org, spaceId: room, reason: 'space_archived' });
  await until('the call is over', async () => (await row('cara')).priority === 'normal');
  const { sendAttentionDelivery } = await import('../src/lib/web-push.js');
  assert.deepEqual(await sendAttentionDelivery((await waiting())[0].id), { skipped: true, reason: 'superseded' });
  assert.equal((await waiting()).length, 1, 'and a missed call sends none of its own');
});

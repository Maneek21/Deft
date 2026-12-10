/**
 * Blind tester, round 3 (PR #781): a delayed phone alert for a chat message is
 * not sent when, just before it leaves, the recipient has read past it in chat
 * (the room's marker for a top-level message or DM, the thread's marker for a
 * reply; native mentions follow their message). Live reads carry `through`,
 * the newest message on screen: read up to exactly it, never past it, never
 * back, and only a message of that room or thread.
 *
 * Focus: the send-time recheck against both markers (also after the device
 * address check), `through` edge cases (same millisecond, a reply id given to
 * the room read, a deleted message, wrong ids and types), and the routes as
 * mounted in Hono under /api/spaces and /api/messages.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before, type TestContext } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import webpush from 'web-push';
import { closeDb } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const orgId = randomUUID();
const alice = randomUUID(); // the author of every message
const people: string[] = [alice];
let client: pg.Client | undefined;
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let seeded = false;
let routes: { spaces?: Hono; messages?: Hono } = {};

const q = (text: string, values: unknown[] = []) => client!.query(text, values);

async function person(name: string) {
  const id = randomUUID();
  people.push(id);
  await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)", [id, `r3-${id}@example.test`, name]);
  await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), orgId, id]);
  return id;
}

async function room(members: string[], type = 'private') {
  const id = randomUUID();
  await q('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)', [id, orgId, `r3-${id.slice(0, 8)}`, type, alice]);
  for (const user of [alice, ...members]) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), id, user]);
  return id;
}

/** A message at an exact time (microseconds), optionally a reply or deleted. */
async function msg(space: string, at: string, { parent = null as string | null, deleted = false, author = alice } = {}) {
  const id = randomUUID();
  await q('INSERT INTO messages(id,org_id,space_id,user_id,content,parent_id,is_deleted,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8::timestamp)',
    [id, orgId, space, author, `r3 message ${id.slice(0, 6)}`, parent, deleted, at]);
  return id;
}

function app(viewer: string) {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    c.set('user', { id: viewer, org_id: orgId, email: `r3-${viewer}@example.test`, role: 'member' } as any);
    await next();
  });
  hono.route('/api/spaces', routes.spaces!);
  hono.route('/api/messages', routes.messages!);
  return hono;
}

async function call(viewer: string, method: string, path: string, body?: { json?: unknown; raw?: string }) {
  const init: RequestInit = { method };
  if (body && 'json' in body) { init.body = JSON.stringify(body.json); init.headers = { 'content-type': 'application/json' }; }
  else if (body?.raw !== undefined) { init.body = body.raw; init.headers = { 'content-type': 'application/json' }; }
  const response = await app(viewer).request(path, init);
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, json };
}

const readRoom = (viewer: string, space: string, through?: unknown) =>
  call(viewer, 'POST', `/api/spaces/${space}/read`, through === undefined ? undefined : { json: { through } });
const readThread = (viewer: string, parent: string, through?: unknown) =>
  call(viewer, 'POST', `/api/messages/${parent}/thread-read`, through === undefined ? undefined : { json: { through } });

async function roomMarker(space: string, user: string) {
  const { rows } = await q(`SELECT to_char(last_read_at,'YYYY-MM-DD HH24:MI:SS.US') AS at, last_read_message_id AS id
    FROM space_members WHERE space_id=$1 AND user_id=$2`, [space, user]);
  return rows[0] as { at: string | null; id: string | null };
}

async function threadMarker(parent: string, user: string) {
  const { rows } = await q(`SELECT to_char(last_read_at,'YYYY-MM-DD HH24:MI:SS.US') AS at FROM thread_reads
    WHERE parent_message_id=$1 AND user_id=$2`, [parent, user]);
  return (rows[0]?.at ?? null) as string | null;
}

async function unreadFor(viewer: string, space: string) {
  const response = await call(viewer, 'GET', '/api/spaces/unread');
  assert.equal(response.status, 200);
  return (response.json as Array<{ space_id: string; unread: number }>).find((row) => row.space_id === space)?.unread ?? 0;
}

async function readInChatFn() {
  const module = await import('../src/lib/web-push.js') as Record<string, unknown>;
  assert.equal(typeof module.readInChat, 'function', 'readInChat is exported');
  return module.readInChat as (item: { org_id: string; user_id: string; source_type: string; source_id: string }) => Promise<boolean>;
}

const read = async (user: string, source: { type: string; id: string }, org = orgId) =>
  (await readInChatFn())({ org_id: org, user_id: user, source_type: source.type, source_id: source.id });

async function item(recipient: string, source: { type: string; id: string }, kind = 'mention') {
  const id = randomUUID();
  await q(`INSERT INTO attention_items(id,org_id,user_id,kind,lane,dedupe_key,source_type,source_id,title,link)
    VALUES($1,$2,$3,$4,'needs_you',$5,$6,$7,'Alice mentioned you',$8)`,
  [id, orgId, recipient, kind, `r3:${id}`, source.type, source.id, `/chat?message=${source.id}`]);
  return id;
}

async function delivery(recipient: string, source: { type: string; id: string }, kind = 'mention') {
  const attention = await item(recipient, source, kind);
  const id = randomUUID();
  await q("INSERT INTO attention_deliveries(id,org_id,attention_item_id,user_id,channel) VALUES($1,$2,$3,$4,'web_push')", [id, orgId, attention, recipient]);
  return id;
}

async function deliveryStatus(id: string) {
  return (await q('SELECT status FROM attention_deliveries WHERE id=$1', [id])).rows[0]?.status as string;
}

/**
 * Push configured for this test (call once per test): `devices` devices for
 * each recipient, sends and DNS mocked, all restored after the test.
 */
async function pushReady(t: TestContext, recipients: string | string[], devices = 1, onLookup?: (call: number) => Promise<void>) {
  const { protectPushSubscription } = await import('../src/lib/push-subscription.js');
  const { publicFetchDeps } = await import('../src/lib/public-http-fetch.js');
  const originalHosted = process.env.DEFT_HOSTED;
  const original = { VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY: env.VAPID_PRIVATE_KEY, VAPID_SUBJECT: env.VAPID_SUBJECT };
  const keys = webpush.generateVAPIDKeys();
  Object.assign(env, { VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: 'mailto:r3-push@example.test' });
  process.env.DEFT_HOSTED = 'true';
  for (const recipient of Array.isArray(recipients) ? recipients : [recipients]) {
    await q('UPDATE users SET notification_preferences=$1 WHERE id=$2', [{ push: { enabled: true, chat: true } }, recipient]);
    for (let i = 0; i < devices; i++) {
      const sub = protectPushSubscription({ endpoint: `https://fcm.googleapis.com/fcm/send/r3-${recipient}-${i}`, p256dh: keys.publicKey, auth: 'abcdefghijklmnop' });
      await q('INSERT INTO web_push_subscriptions(id,org_id,user_id,endpoint,endpoint_hash,p256dh,auth) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [randomUUID(), orgId, recipient, sub.endpoint, sub.endpoint_hash, sub.p256dh, sub.auth]);
    }
  }
  let lookups = 0;
  const lookup = t.mock.method(publicFetchDeps, 'lookup', async () => {
    lookups += 1;
    if (onLookup) await onLookup(lookups);
    return [{ address: '142.250.1.1', family: 4 }];
  });
  const sends: string[] = [];
  const send = t.mock.method(webpush, 'sendNotification', async (subscription: { endpoint: string }) => {
    sends.push(subscription.endpoint);
    return { statusCode: 201, body: '', headers: {} };
  });
  t.after(() => {
    lookup.mock.restore();
    send.mock.restore();
    Object.assign(env, original);
    if (originalHosted === undefined) delete process.env.DEFT_HOSTED;
    else process.env.DEFT_HOSTED = originalHosted;
  });
  return { sends, lookups: () => lookups };
}

async function sendNow(deliveryId: string) {
  const { sendAttentionDelivery } = await import('../src/lib/web-push.js');
  return sendAttentionDelivery(deliveryId);
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (error) { unavailable = String(error); return; }
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Push read r3', `push-read-r3-${orgId}`]);
  await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,'Alice Example','human',false)", [alice, `r3-${alice}@example.test`]);
  await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), orgId, alice]);
  routes = {
    spaces: (await import('../src/routes/spaces.js')).spaceRoutes,
    messages: (await import('../src/routes/messages.js')).messageRoutes,
  };
  seeded = true;
});

after(async () => {
  if (seeded && client) {
    await q(`DELETE FROM job_queue WHERE name='attention-delivery' AND data->>'delivery_id' IN
      (SELECT id FROM attention_deliveries WHERE org_id=$1)`, [orgId]);
    await q('DELETE FROM thread_reads WHERE parent_message_id IN (SELECT id FROM messages WHERE org_id=$1)', [orgId]);
    await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [orgId]);
    for (const table of ['native_mention_deliveries', 'native_reference_states', 'web_push_subscriptions', 'attention_deliveries',
      'attention_events', 'attention_items', 'notifications', 'messages', 'spaces', 'org_members']) {
      await q(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
    }
    await q('DELETE FROM orgs WHERE id=$1', [orgId]);
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [people]);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});

// ───────────────────────── `through` on the room read ─────────────────────────

test('r3 room read: through the first of two same-millisecond messages leaves the second unread everywhere', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const bob = await person('Bob');
  const R = await room([bob]);
  const m1 = await msg(R, '2026-01-05 10:00:00.500100');
  const m2 = await msg(R, '2026-01-05 10:00:00.500900');

  assert.equal((await readRoom(bob, R, m1)).status, 200);
  assert.deepEqual(await roomMarker(R, bob), { at: '2026-01-05 10:00:00.500100', id: m1 }, 'exactly m1, to the microsecond');
  assert.equal(await unreadFor(bob, R), 1, 'm2 is still unread');
  assert.equal(await read(bob, { type: 'message', id: m1 }), true);
  assert.equal(await read(bob, { type: 'message', id: m2 }), false, 'the alert for m2 still goes');

  assert.equal((await readRoom(bob, R, m2)).status, 200);
  assert.deepEqual(await roomMarker(R, bob), { at: '2026-01-05 10:00:00.500900', id: m2 });
  assert.equal(await unreadFor(bob, R), 0);
  assert.equal(await read(bob, { type: 'message', id: m2 }), true);

  assert.equal((await readRoom(bob, R, m1)).status, 200, 'a late, older mark is accepted');
  assert.deepEqual(await roomMarker(R, bob), { at: '2026-01-05 10:00:00.500900', id: m2 }, 'but never moves the marker back');
  assert.equal(await read(bob, { type: 'message', id: m2 }), true);
});

test('r3 room read: two messages at the very same microsecond are both read through either', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const bob = await person('Bob');
  const R = await room([bob]);
  const at = '2026-01-05 11:00:00.123456';
  const a = await msg(R, at);
  const b = await msg(R, at);
  assert.equal((await readRoom(bob, R, a)).status, 200);
  assert.equal((await roomMarker(R, bob)).at, at);
  assert.equal(await read(bob, { type: 'message', id: a }), true);
  assert.equal(await read(bob, { type: 'message', id: b }), true);
  assert.equal(await unreadFor(bob, R), 0);
  assert.equal((await readRoom(bob, R, b)).status, 200);
  assert.equal((await roomMarker(R, bob)).at, at, 'the same time again moves nothing');
});

test('r3 room read: a thread reply id is not a message of the room read: 404, nothing moves', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const bob = await person('Bob');
  const R = await room([bob]);
  const parent = await msg(R, '2026-01-05 12:00:00.000001');
  const reply = await msg(R, '2026-01-05 12:00:05.000001', { parent });
  const response = await readRoom(bob, R, reply);
  assert.equal(response.status, 404);
  assert.deepEqual(await roomMarker(R, bob), { at: null, id: null });
  assert.equal(await read(bob, { type: 'message', id: parent }), false, 'the parent is still unread');
  assert.equal(await threadMarker(parent, bob), null, 'and the thread is not read either');
});

test('r3 room read: through a deleted message reads up to it and not past it', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const bob = await person('Bob');
  const R = await room([bob]);
  const gone = await msg(R, '2026-01-05 13:00:00.250000', { deleted: true });
  const later = await msg(R, '2026-01-05 13:00:00.250001');
  const response = await readRoom(bob, R, gone);
  assert.equal(response.status, 200, 'a message deleted after it reached the screen is still how far the screen went');
  assert.equal((await roomMarker(R, bob)).at, '2026-01-05 13:00:00.250000');
  assert.equal(await read(bob, { type: 'message', id: later }), false);
  assert.equal(await unreadFor(bob, R), 1);
});

test('r3 room read: ids of another room, unknown ids and an empty id are 404; a non-string is 400; nothing moves', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const bob = await person('Bob');
  const R = await room([bob]);
  const other = await room([bob]);
  await msg(R, '2026-01-05 14:00:00.000001');
  const elsewhere = await msg(other, '2026-01-05 14:00:00.000002');
  for (const through of [elsewhere, randomUUID(), '']) {
    assert.equal((await readRoom(bob, R, through)).status, 404, `through ${JSON.stringify(through)}`);
  }
  for (const through of [42, null, true, {}, [], { id: elsewhere }]) {
    const response = await readRoom(bob, R, through);
    assert.equal(response.status, 400, `through ${JSON.stringify(through)}`);
    assert.equal(response.json?.code, 'VALIDATION_ERROR');
  }
  assert.deepEqual(await roomMarker(R, bob), { at: null, id: null });
  assert.deepEqual(await roomMarker(other, bob), { at: null, id: null }, 'the other room is not read either');
});

test('r3 room read: a person not in the room cannot read it through anything', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const bob = await person('Bob');
  const outsider = await person('Olive');
  const R = await room([bob]);
  const m = await msg(R, '2026-01-05 15:00:00.000001');
  assert.equal((await readRoom(outsider, R, m)).status, 403);
  assert.equal((await readRoom(outsider, R, 42)).status, 403, 'membership first, then the body');
});

test('r3 room read: without `through` (no body, {}, an array, broken JSON) a read is "up to now", as before', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const bob = await person('Bob');
  const R = await room([bob]);
  const recent = await msg(R, '2026-01-05 16:00:00.000001');
  const bodies: Array<{ json?: unknown; raw?: string } | undefined> = [undefined, { json: {} }, { json: [] }, { raw: '{' }, { json: { through: undefined } }];
  for (const body of bodies) {
    await q('UPDATE space_members SET last_read_at=NULL, last_read_message_id=NULL WHERE space_id=$1 AND user_id=$2', [R, bob]);
    const response = await call(bob, 'POST', `/api/spaces/${R}/read`, body);
    assert.equal(response.status, 200, JSON.stringify(body));
    const { rows } = await q(`SELECT sm.last_read_at >= m.created_at AS past FROM space_members sm, messages m
      WHERE sm.space_id=$1 AND sm.user_id=$2 AND m.id=$3`, [R, bob, recent]);
    assert.equal(rows[0]?.past, true, JSON.stringify(body));
    assert.equal((await roomMarker(R, bob)).id, recent);
  }
});

// ───────────────────────── `through` on the thread read ─────────────────────────

test('r3 thread read: same-millisecond replies, never back, and only a reply of that thread', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const bob = await person('Bob');
  const R = await room([bob]);
  const parent = await msg(R, '2026-01-06 09:00:00.000001');
  const r1 = await msg(R, '2026-01-06 09:00:00.700100', { parent });
  const r2 = await msg(R, '2026-01-06 09:00:00.700900', { parent });
  const otherParent = await msg(R, '2026-01-06 09:00:01.000001');
  const otherReply = await msg(R, '2026-01-06 09:00:01.500000', { parent: otherParent });

  assert.equal((await readThread(bob, parent, r1)).status, 200);
  assert.equal(await threadMarker(parent, bob), '2026-01-06 09:00:00.700100');
  assert.equal(await read(bob, { type: 'message', id: r1 }), true);
  assert.equal(await read(bob, { type: 'message', id: r2 }), false, 'the reply 0.8 ms later is unread');

  assert.equal((await readThread(bob, parent, r2)).status, 200);
  assert.equal((await readThread(bob, parent, r1)).status, 200);
  assert.equal(await threadMarker(parent, bob), '2026-01-06 09:00:00.700900', 'never back');
  assert.equal(await read(bob, { type: 'message', id: r2 }), true);

  for (const wrong of [parent, otherReply, otherParent, randomUUID()]) {
    assert.equal((await readThread(bob, parent, wrong)).status, 404, `through ${wrong}`);
  }
  for (const wrong of [7, null, ['x']]) assert.equal((await readThread(bob, parent, wrong)).status, 400, JSON.stringify(wrong));
  assert.equal(await threadMarker(otherParent, bob), null, 'the other thread is untouched');
  assert.equal(await threadMarker(parent, bob), '2026-01-06 09:00:00.700900');
  assert.deepEqual(await roomMarker(R, bob), { at: null, id: null }, 'a thread read never reads the room');
});

test('r3 thread read: the room\'s message list agrees with a microsecond thread marker', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const bob = await person('Bob');
  const R = await room([bob]);
  const parent = await msg(R, '2026-01-06 10:00:00.000001');
  const r1 = await msg(R, '2026-01-06 10:00:00.300100', { parent });
  const r2 = await msg(R, '2026-01-06 10:00:00.300900', { parent });
  const flag = async () => {
    const response = await call(bob, 'GET', `/api/messages/${R}`);
    assert.equal(response.status, 200);
    return (response.json.messages as Array<{ id: string; has_unread_thread_replies: boolean }>).find((m) => m.id === parent)?.has_unread_thread_replies;
  };
  assert.equal(await flag(), true);
  await readThread(bob, parent, r1);
  assert.equal(await flag(), true, 'r2 is still unread');
  await readThread(bob, parent, r2);
  assert.equal(await flag(), false);
});

// ───────────────────────── the send-time recheck ─────────────────────────

test('r3 send: a room marker at the message\'s exact microsecond stops the alert; one microsecond before does not', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const early = await person('Early');
  const exact = await person('Exact');
  const R = await room([early, exact]);
  const m = await msg(R, '2026-01-07 09:00:00.123457');
  await q("UPDATE space_members SET last_read_at='2026-01-07 09:00:00.123456' WHERE space_id=$1 AND user_id=$2", [R, early]);
  await q("UPDATE space_members SET last_read_at='2026-01-07 09:00:00.123457' WHERE space_id=$1 AND user_id=$2", [R, exact]);

  const push = await pushReady(t, [early, exact]);
  const d1 = await delivery(early, { type: 'message', id: m });
  assert.deepEqual(await sendNow(d1), { sent: 1, failed: 0 });
  assert.equal(push.sends.length, 1);

  const d2 = await delivery(exact, { type: 'message', id: m });
  assert.deepEqual(await sendNow(d2), { skipped: true, reason: 'read_in_chat' });
  assert.equal(await deliveryStatus(d2), 'suppressed');
  assert.equal(push.sends.length, 1, 'only the first alert left');
});

test('r3 send: reading the channel never reads a thread reply; the thread\'s marker does', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const channelOnly = await person('ChannelOnly');
  const threadReader = await person('ThreadReader');
  const otherThread = await person('OtherThread');
  const R = await room([channelOnly, threadReader, otherThread]);
  const parent = await msg(R, '2026-01-07 10:00:00.000001');
  const reply = await msg(R, '2026-01-07 10:00:10.000001', { parent });
  const sibling = await msg(R, '2026-01-07 10:00:20.000001');
  const siblingReply = await msg(R, '2026-01-07 10:00:30.000001', { parent: sibling });

  // The whole channel read, up to now (after the reply).
  assert.equal((await readRoom(channelOnly, R)).status, 200);
  assert.equal(await read(channelOnly, { type: 'message', id: parent }), true);
  assert.equal(await read(channelOnly, { type: 'message', id: reply }), false);
  // Another thread read: not this one.
  assert.equal((await readThread(otherThread, sibling, siblingReply)).status, 200);
  assert.equal(await read(otherThread, { type: 'message', id: reply }), false);
  // This thread read through the reply.
  assert.equal((await readThread(threadReader, parent, reply)).status, 200);
  assert.equal(await read(threadReader, { type: 'message', id: reply }), true);

  const pushed = await pushReady(t, [channelOnly, otherThread, threadReader]);
  assert.deepEqual(await sendNow(await delivery(channelOnly, { type: 'message', id: reply })), { sent: 1, failed: 0 });
  assert.deepEqual(await sendNow(await delivery(otherThread, { type: 'message', id: reply })), { sent: 1, failed: 0 });
  const suppressed = await delivery(threadReader, { type: 'message', id: reply });
  assert.deepEqual(await sendNow(suppressed), { skipped: true, reason: 'read_in_chat' });
  assert.equal(await deliveryStatus(suppressed), 'suppressed');
  assert.equal(pushed.sends.length, 2);
});

test('r3 send: a top-level message is not read by a marker of its own thread', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const bob = await person('Bob');
  const R = await room([bob]);
  const top = await msg(R, '2026-01-07 11:00:00.000001');
  await msg(R, '2026-01-07 11:00:05.000001', { parent: top });
  await q("INSERT INTO thread_reads(id,user_id,parent_message_id,last_read_at) VALUES($1,$2,$3,'2099-01-01 00:00:00')", [randomUUID(), bob, top]);
  const push = await pushReady(t, bob);
  assert.deepEqual(await sendNow(await delivery(bob, { type: 'message', id: top })), { sent: 1, failed: 0 });
  assert.equal(push.sends.length, 1);
});

test('r3 send: read through the live route while the device address is checked: nothing leaves', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const bob = await person('Bob');
  const R = await room([bob]);
  const m = await msg(R, '2026-01-07 12:00:00.000001');
  const push = await pushReady(t, bob, 1, async () => {
    assert.equal((await readRoom(bob, R, m)).status, 200);
  });
  const d = await delivery(bob, { type: 'message', id: m });
  assert.deepEqual(await sendNow(d), { skipped: true, reason: 'read_in_chat' });
  assert.equal(push.lookups(), 1, 'the address was checked');
  assert.equal(push.sends.length, 0);
  assert.equal(await deliveryStatus(d), 'suppressed');
});

test('r3 send: a thread read during the address check stops a reply\'s alert', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const bob = await person('Bob');
  const R = await room([bob]);
  const parent = await msg(R, '2026-01-07 12:30:00.000001');
  const reply = await msg(R, '2026-01-07 12:30:00.000002', { parent });
  const push = await pushReady(t, bob, 1, async () => {
    assert.equal((await readRoom(bob, R)).status, 200); // the channel: does not count
    assert.equal((await readThread(bob, parent, reply)).status, 200);
  });
  assert.deepEqual(await sendNow(await delivery(bob, { type: 'message', id: reply })), { skipped: true, reason: 'read_in_chat' });
  assert.equal(push.sends.length, 0);
});

test('r3 send: only a channel read during the address check: the reply\'s alert still goes', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const bob = await person('Bob');
  const R = await room([bob]);
  const parent = await msg(R, '2026-01-07 12:45:00.000001');
  const reply = await msg(R, '2026-01-07 12:45:00.000002', { parent });
  const push = await pushReady(t, bob, 1, async () => {
    assert.equal((await readRoom(bob, R)).status, 200);
  });
  assert.deepEqual(await sendNow(await delivery(bob, { type: 'message', id: reply })), { sent: 1, failed: 0 });
  assert.equal(push.sends.length, 1);
});

test('r3 send: two devices, read while the second device is checked: the first got it, the second does not', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const bob = await person('Bob');
  const R = await room([bob]);
  const m = await msg(R, '2026-01-07 13:00:00.000001');
  const push = await pushReady(t, bob, 2, async (n) => {
    if (n === 2) assert.equal((await readRoom(bob, R, m)).status, 200);
  });
  const d = await delivery(bob, { type: 'message', id: m });
  assert.deepEqual(await sendNow(d), { sent: 1, failed: 0 });
  assert.equal(push.sends.length, 1);
  assert.equal(await deliveryStatus(d), 'sent');
});

test('r3 send: a read only up to an earlier message (same millisecond) during the check does not stop a later one', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const bob = await person('Bob');
  const R = await room([bob]);
  const shown = await msg(R, '2026-01-07 13:30:00.400100');
  const notYetShown = await msg(R, '2026-01-07 13:30:00.400200');
  const push = await pushReady(t, bob, 1, async () => {
    assert.equal((await readRoom(bob, R, shown)).status, 200);
  });
  assert.deepEqual(await sendNow(await delivery(bob, { type: 'message', id: notYetShown })), { sent: 1, failed: 0 });
  assert.equal(push.sends.length, 1);
});

test('r3 send: a DM read through the live route stops its alert', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const bob = await person('Bob');
  const D = await room([bob], 'dm');
  const m = await msg(D, '2026-01-07 14:00:00.000001');
  assert.equal((await readRoom(bob, D, m)).status, 200);
  const push = await pushReady(t, bob);
  const d = await delivery(bob, { type: 'message', id: m }, 'message');
  assert.deepEqual(await sendNow(d), { skipped: true, reason: 'read_in_chat' });
  assert.equal(push.sends.length, 0);
});

test('r3 send: a message marked unread again (marker moved back) is sent', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const bob = await person('Bob');
  const R = await room([bob]);
  const m = await msg(R, '2026-01-07 15:00:00.000001');
  await q("UPDATE space_members SET last_read_at='2026-01-07 15:00:00.000000' WHERE space_id=$1 AND user_id=$2", [R, bob]);
  const push = await pushReady(t, bob);
  assert.deepEqual(await sendNow(await delivery(bob, { type: 'message', id: m })), { sent: 1, failed: 0 });
  assert.equal(push.sends.length, 1);
});

// ───────────────────────── native mentions follow their message ─────────────────────────

async function nativeMention(recipient: string, messageId: string, sourceKind = 'message') {
  const state = randomUUID();
  await q(`INSERT INTO native_reference_states(id,org_id,source_kind,source_id,content_hash) VALUES($1,$2,$3,$4,'r3')`, [state, orgId, sourceKind, messageId]);
  const id = randomUUID();
  await q(`INSERT INTO native_mention_deliveries(id,org_id,source_state_id,publication_revision,recipient_user_id,actor_user_id)
    VALUES($1,$2,$3,1,$4,$5)`, [id, orgId, state, recipient, alice]);
  return id;
}

test('r3 native mention: read by the room marker for a top-level message, by the thread marker for a reply', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const bob = await person('Bob');
  const carol = await person('Carol');
  const R = await room([bob, carol]);
  const top = await msg(R, '2026-01-08 09:00:00.000010');
  const reply = await msg(R, '2026-01-08 09:00:00.000020', { parent: top });
  const onTop = await nativeMention(bob, top);
  const onReply = await nativeMention(bob, reply);
  const carolsOnTop = await nativeMention(carol, randomUUID()); // a mention of some other source
  await q("UPDATE space_members SET last_read_at='2099-01-01 00:00:00' WHERE space_id=$1 AND user_id=$2", [R, carol]);

  assert.equal(await read(bob, { type: 'native_mention', id: onTop }), false);
  await q("UPDATE space_members SET last_read_at='2026-01-08 09:00:00.000010' WHERE space_id=$1 AND user_id=$2", [R, bob]);
  assert.equal(await read(bob, { type: 'native_mention', id: onTop }), true, 'room marker at its exact time');
  await q("UPDATE space_members SET last_read_at='2099-01-01 00:00:00' WHERE space_id=$1 AND user_id=$2", [R, bob]);
  assert.equal(await read(bob, { type: 'native_mention', id: onReply }), false, 'the channel read does not read the reply');
  assert.equal((await readThread(bob, top, reply)).status, 200);
  assert.equal(await read(bob, { type: 'native_mention', id: onReply }), true);

  assert.equal(await read(carol, { type: 'native_mention', id: onTop }), false, 'another recipient\'s delivery is not this person\'s');
  assert.equal(await read(carol, { type: 'native_mention', id: carolsOnTop }), false, 'a mention whose message does not exist is not read');
  assert.equal(await read(bob, { type: 'native_mention', id: onTop }, randomUUID()), false, 'another org is not read');
});

test('r3 native mention: a mention in something other than a message is never read in chat', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const bob = await person('Bob');
  const R = await room([bob]);
  const m = await msg(R, '2026-01-08 10:00:00.000001');
  await q("UPDATE space_members SET last_read_at='2099-01-01 00:00:00' WHERE space_id=$1 AND user_id=$2", [R, bob]);
  const inDocument = await nativeMention(bob, m, 'document');
  assert.equal(await read(bob, { type: 'native_mention', id: inDocument }), false);
  assert.equal(await read(bob, { type: 'task', id: m }), false, 'a non-chat item is never read in chat');
});

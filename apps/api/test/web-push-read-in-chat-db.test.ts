/**
 * A phone alert is held for a few minutes, and just before it is sent the
 * person may already have read that message on their computer. Reading in
 * chat counts: the room's read marker for a channel message or a direct
 * message, the thread's read marker for a thread reply. A message read that
 * way is not pushed; anything still unread is pushed exactly as before.
 *
 * Made-up people: Ana writes, Ben receives the alerts.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before, beforeEach, type TestContext } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import webpush from 'web-push';
import { closeDb } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const orgId = randomUUID();
const ids = { ana: randomUUID(), ben: randomUUID() };
const rooms = { design: randomUUID(), ops: randomUUID(), dm: randomUUID() };
let client: pg.Client | undefined;
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let seeded = false;
const sends: Array<{ title: string; body: string; attention_id: string }> = [];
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

/** Written a little in the past, as every message is by the time its alert is due. */
async function message(space: string, content: string, parentId: string | null = null) {
  const id = randomUUID();
  await q(`INSERT INTO messages(id,org_id,space_id,user_id,content,parent_id,created_at)
    VALUES($1,$2,$3,$4,$5,$6,timezone('utc', now()) - interval '30 seconds')`, [id, orgId, space, ids.ana, content, parentId]);
  return id;
}

/** Ben's attention item and its queued phone alert. */
async function queued(source: { type: string; id: string }, kind = 'mention') {
  const item = randomUUID();
  await q(`INSERT INTO attention_items(id,org_id,user_id,kind,lane,dedupe_key,source_type,source_id,title,link)
    VALUES($1,$2,$3,$4,'needs_you',$5,$6,$7,'Ana Example mentioned you','/chat')`,
  [item, orgId, ids.ben, kind, `test:${item}`, source.type, source.id]);
  const delivery = randomUUID();
  await q("INSERT INTO attention_deliveries(id,org_id,attention_item_id,user_id,channel) VALUES($1,$2,$3,$4,'web_push')",
    [delivery, orgId, item, ids.ben]);
  return delivery;
}

async function send(delivery: string) {
  const { sendAttentionDelivery } = await import('../src/lib/web-push.js');
  const result = await sendAttentionDelivery(delivery);
  // Each case stands alone: the eight-an-hour allowance is not the subject here.
  await q("UPDATE attention_deliveries SET sent_at = sent_at - interval '2 hours' WHERE org_id=$1 AND sent_at IS NOT NULL", [orgId]);
  return result;
}

async function deliveryStatus(delivery: string) {
  return (await q('SELECT status FROM attention_deliveries WHERE id=$1', [delivery])).rows[0]?.status as string;
}

let routes: { spaces?: Hono; messages?: Hono } = {};
/** Ben, on his laptop, through the same routes the web app calls. */
async function asBen(path: string, body?: unknown, expected = 200) {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    c.set('user', { id: ids.ben, org_id: orgId, email: `${ids.ben}@example.test`, role: 'member' } as any);
    await next();
  });
  hono.route('/api/spaces', routes.spaces!);
  hono.route('/api/messages', routes.messages!);
  const response = await hono.request(path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.equal(response.status, expected, await response.text());
}
/** Opening a room or a thread: read up to now, as the app has always done. */
async function benGet(path: string) {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    c.set('user', { id: ids.ben, org_id: orgId, email: `${ids.ben}@example.test`, role: 'member' } as any);
    await next();
  });
  hono.route('/api/spaces', routes.spaces!);
  hono.route('/api/messages', routes.messages!);
  const response = await hono.request(path);
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}
async function benUnread() {
  return new Map(((await benGet('/api/spaces/unread')) as Array<{ space_id: string; unread: number }>).map((row) => [row.space_id, row.unread]));
}
/** The "unread replies" mark the room view shows on a thread's parent. */
async function threadShowsUnread(space: string, parent: string) {
  const listed = (await benGet(`/api/messages/${space}`)) as { messages: Array<{ id: string; has_unread_thread_replies?: boolean }> };
  const row = listed.messages.find((entry) => entry.id === parent);
  assert.ok(row, 'the thread parent is in the room view');
  return row.has_unread_thread_replies;
}
const readRoom = (space: string) => asBen(`/api/spaces/${space}/read`);
const readThread = (parent: string) => asBen(`/api/messages/${parent}/thread-read`);
/** Reading as messages arrive: up to the newest message the screen showed. */
const readRoomThrough = (space: string, through: string, expected?: number) => asBen(`/api/spaces/${space}/read`, { through }, expected);
const readThreadThrough = (parent: string, through: string, expected?: number) => asBen(`/api/messages/${parent}/thread-read`, { through }, expected);

function expectPushed(t: TestContext, result: unknown, before: number) {
  assert.deepEqual(result, { sent: 1, failed: 0 });
  assert.equal(sends.length, before + 1);
  t.diagnostic(`pushed: ${sends.at(-1)!.title} / ${sends.at(-1)!.body}`);
}

async function expectHeld(result: unknown, before: number, delivery: string) {
  assert.deepEqual(result, { skipped: true, reason: 'read_in_chat' });
  assert.equal(sends.length, before, 'no alert leaves for a message already read');
  assert.equal(await deliveryStatus(delivery), 'suppressed');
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
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Read in chat', `read-in-chat-${orgId}`]);
  const names = { [ids.ana]: 'Ana Example', [ids.ben]: 'Ben Example' };
  for (const id of Object.values(ids)) {
    await q("INSERT INTO users(id,email,name,kind,is_agent,notification_preferences) VALUES($1,$2,$3,'human',false,$4)",
      [id, `${id}@example.test`, names[id], { push: { enabled: true, chat: true } }]);
    await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), orgId, id]);
  }
  const room = async (id: string, name: string, type: string) => {
    await q('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)', [id, orgId, name, type, ids.ana]);
    for (const user of Object.values(ids)) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), id, user]);
  };
  await room(rooms.design, 'design', 'private');
  await room(rooms.ops, 'ops', 'private');
  await room(rooms.dm, 'ana-ben', 'dm');
  const { protectPushSubscription } = await import('../src/lib/push-subscription.js');
  const subscription = protectPushSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/read-in-chat', p256dh: keys.publicKey, auth: 'abcdefghijklmnop' });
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
  (webpush as { sendNotification: unknown }).sendNotification = async (_subscription: unknown, payload: unknown) => {
    sends.push(JSON.parse(String(payload)));
    return { statusCode: 201, body: '', headers: {} };
  };
  routes = {
    spaces: (await import('../src/routes/spaces.js')).spaceRoutes,
    messages: (await import('../src/routes/messages.js')).messageRoutes,
  };
  seeded = true;
});

// Each case starts with Ben having read nothing: one case's read must not read the next case's message.
beforeEach(async () => {
  duringLookup = null;
  if (!seeded) return;
  await q('UPDATE space_members SET last_read_at = NULL, last_read_message_id = NULL WHERE user_id=$1 AND space_id=ANY($2::text[])', [ids.ben, Object.values(rooms)]);
  await q('DELETE FROM thread_reads WHERE user_id=$1', [ids.ben]);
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
    await q('DELETE FROM thread_reads WHERE user_id=ANY($1::text[])', [Object.values(ids)]);
    await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [orgId]);
    await q('DELETE FROM native_mention_deliveries WHERE org_id=$1', [orgId]);
    await q('DELETE FROM native_reference_states WHERE org_id=$1', [orgId]);
    for (const table of ['job_queue', 'notifications', 'web_push_subscriptions', 'attention_deliveries', 'attention_events', 'attention_items']) {
      await q(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
    }
    await q('DELETE FROM messages WHERE org_id=$1 AND parent_id IS NOT NULL', [orgId]);
    for (const table of ['messages', 'spaces', 'org_members']) await q(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
    await q('DELETE FROM orgs WHERE id=$1', [orgId]);
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [Object.values(ids)]);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});

test('a mention read on the laptop before the alert is due is not pushed', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await message(rooms.design, '@Ben can you check the launch copy?');
  const delivery = await queued({ type: 'message', id });
  await readRoom(rooms.design);
  const before = sends.length;
  await expectHeld(await send(delivery), before, delivery);
});

test('a mention not read is pushed, with its preview, as today', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await message(rooms.design, '@Ben the launch copy is ready.');
  const before = sends.length;
  expectPushed(t, await send(await queued({ type: 'message', id })), before);
  assert.equal(sends.at(-1)!.title, 'Ana Example in #design');
  assert.equal(sends.at(-1)!.body, '@Ben the launch copy is ready.');
});

test('reading another channel only does not count: the alert is pushed', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await message(rooms.design, '@Ben one more look at the copy, please.');
  const delivery = await queued({ type: 'message', id });
  await readRoom(rooms.ops);
  await readRoom(rooms.dm);
  const before = sends.length;
  expectPushed(t, await send(delivery), before);
});

test('a room read before the message arrived does not count: the alert is pushed', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await readRoom(rooms.design);
  await q("UPDATE space_members SET last_read_at = last_read_at - interval '5 minutes' WHERE space_id=$1 AND user_id=$2", [rooms.design, ids.ben]);
  const id = await message(rooms.design, '@Ben new numbers are in.');
  const before = sends.length;
  expectPushed(t, await send(await queued({ type: 'message', id })), before);
});

test('a message marked unread again after reading is pushed', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await message(rooms.design, '@Ben come back to this later.');
  const delivery = await queued({ type: 'message', id });
  await readRoom(rooms.design);
  await asBen(`/api/spaces/${rooms.design}/mark-unread`, { message_id: id });
  const before = sends.length;
  expectPushed(t, await send(delivery), before);
});

test('a direct message read on the laptop is not pushed; one not read is', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const unread = await message(rooms.dm, 'Lunch at one?');
  let before = sends.length;
  expectPushed(t, await send(await queued({ type: 'message', id: unread }, 'message')), before);
  assert.equal(sends.at(-1)!.title, 'Ana Example');

  const read = await message(rooms.dm, 'Or at two?');
  const delivery = await queued({ type: 'message', id: read }, 'message');
  await readRoom(rooms.dm);
  before = sends.length;
  await expectHeld(await send(delivery), before, delivery);
});

test('a thread reply counts as read only when the thread was read, not the channel', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const parent = await message(rooms.design, 'Launch checklist');
  const reply = await message(rooms.design, '@Ben the last box is ticked.', parent);
  const delivery = await queued({ type: 'message', id: reply });
  await readRoom(rooms.design);
  let before = sends.length;
  expectPushed(t, await send(delivery), before);

  const second = await message(rooms.design, '@Ben and the release notes are done.', parent);
  const held = await queued({ type: 'message', id: second });
  await readThread(parent);
  before = sends.length;
  await expectHeld(await send(held), before, held);
});

test('a mention made through native mentions follows the same read marker', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const native = async (messageId: string) => {
    const state = randomUUID();
    // The message still tags Ben: its current references name him, as a publication writes them.
    await q(`INSERT INTO native_reference_states(id,org_id,source_kind,source_id,content_hash,publication_revision,current_refs)
      VALUES($1,$2,'message',$3,'test',1,jsonb_build_array(jsonb_build_object('resource_type','person','resource_id',$4::text)))`,
    [state, orgId, messageId, ids.ben]);
    const deliveryId = randomUUID();
    await q(`INSERT INTO native_mention_deliveries(id,org_id,source_state_id,publication_revision,recipient_user_id,actor_user_id,status)
      VALUES($1,$2,$3,1,$4,$5,'delivered')`, [deliveryId, orgId, state, ids.ben, ids.ana]);
    return queued({ type: 'native_mention', id: deliveryId });
  };
  const unread = await native(await message(rooms.ops, '@Ben the rota is up.'));
  let before = sends.length;
  expectPushed(t, await send(unread), before);

  const read = await native(await message(rooms.ops, '@Ben swap with me on Friday?'));
  await readRoom(rooms.ops);
  // Since 168 M1, reading the room also marks the mention seen in the Inbox (chat-mention-seen.ts), so the
  // queued alert is dropped as superseded before the read-in-chat check: still no alert leaves.
  const [item] = (await q(`SELECT ai.state FROM attention_items ai JOIN attention_deliveries d ON d.attention_item_id = ai.id
    WHERE d.id = $1`, [read])).rows as Array<{ state: string }>;
  assert.equal(item?.state, 'open_seen', 'reading the room marks the mention seen in the Inbox');
  before = sends.length;
  assert.deepEqual(await send(read), { skipped: true, reason: 'superseded' });
  assert.equal(sends.length, before, 'no alert leaves for a mention already read');
  assert.equal(await deliveryStatus(read), 'superseded');
});

test('an item already seen in the Inbox is still not pushed', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await message(rooms.design, '@Ben seen in the Inbox already.');
  const delivery = await queued({ type: 'message', id });
  await q("UPDATE attention_items SET state='open_seen' WHERE id=(SELECT attention_item_id FROM attention_deliveries WHERE id=$1)", [delivery]);
  const before = sends.length;
  assert.deepEqual(await send(delivery), { skipped: true, reason: 'superseded' });
  assert.equal(sends.length, before);
});

test('reading as messages arrive reads up to the newest one on screen, not one still on its way', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const shown = await message(rooms.design, '@Ben first draft is up.');
  // Reached the server, not yet Ben's screen, when his laptop marked the room read.
  const onItsWay = await message(rooms.design, '@Ben and the second draft.');
  await q("UPDATE messages SET created_at = created_at + interval '10 seconds' WHERE id=$1", [onItsWay]);
  const shownDelivery = await queued({ type: 'message', id: shown });
  const onItsWayDelivery = await queued({ type: 'message', id: onItsWay });
  await readRoomThrough(rooms.design, shown);
  let before = sends.length;
  await expectHeld(await send(shownDelivery), before, shownDelivery);
  before = sends.length;
  expectPushed(t, await send(onItsWayDelivery), before);
  assert.equal(sends.at(-1)!.body, '@Ben and the second draft.');
});

test('a read up to an older message never moves the marker back', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const older = await message(rooms.design, '@Ben older one.');
  const newer = await message(rooms.design, '@Ben newer one.');
  await q("UPDATE messages SET created_at = created_at + interval '5 seconds' WHERE id=$1", [newer]);
  const delivery = await queued({ type: 'message', id: newer });
  await readRoomThrough(rooms.design, newer);
  await readRoomThrough(rooms.design, older);
  const [marker] = (await q(`SELECT sm.last_read_message_id, sm.last_read_at = m.created_at AS exact
    FROM space_members sm JOIN messages m ON m.id=$3 WHERE sm.space_id=$1 AND sm.user_id=$2`, [rooms.design, ids.ben, newer])).rows;
  assert.deepEqual(marker, { last_read_message_id: newer, exact: true });
  const before = sends.length;
  await expectHeld(await send(delivery), before, delivery);
});

test('a read can only be up to a message of that room, never a reply or another room\'s message', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const elsewhere = await message(rooms.ops, '@Ben over in ops.');
  const parent = await message(rooms.design, 'Checklist');
  const reply = await message(rooms.design, '@Ben a reply.', parent);
  await readRoomThrough(rooms.design, elsewhere, 404);
  await readRoomThrough(rooms.design, reply, 404);
  await readRoomThrough(rooms.design, 42 as unknown as string, 400);
  await readThreadThrough(parent, elsewhere, 404);
  const marker = (await q('SELECT last_read_at FROM space_members WHERE space_id=$1 AND user_id=$2', [rooms.design, ids.ben])).rows[0];
  assert.equal(marker.last_read_at, null, 'a refused read changes nothing');
});

test('a thread read as replies arrive reads up to the newest reply on screen, not one still on its way', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const parent = await message(rooms.design, 'Release plan');
  const shown = await message(rooms.design, '@Ben step one done.', parent);
  const onItsWay = await message(rooms.design, '@Ben step two done.', parent);
  await q("UPDATE messages SET created_at = created_at + interval '10 seconds' WHERE id=$1", [onItsWay]);
  const shownDelivery = await queued({ type: 'message', id: shown });
  const onItsWayDelivery = await queued({ type: 'message', id: onItsWay });
  await readThreadThrough(parent, shown);
  let before = sends.length;
  await expectHeld(await send(shownDelivery), before, shownDelivery);
  before = sends.length;
  expectPushed(t, await send(onItsWayDelivery), before);
});

test('a message read while the phone\'s address is being checked is not pushed', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await message(rooms.design, '@Ben quick one.');
  const delivery = await queued({ type: 'message', id });
  duringLookup = () => readRoomThrough(rooms.design, id);
  const before = sends.length;
  await expectHeld(await send(delivery), before, delivery);
  assert.equal(duringLookup, null, 'the read happened during the check');
});

test('a room read up to its newest message shows nothing unread, to the microsecond', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await message(rooms.design, '@Ben unread count check.');
  // The room's newest message, at a time with microseconds that a JS Date cannot hold.
  await q("UPDATE messages SET created_at = date_trunc('milliseconds', timezone('utc', now())) + interval '1 minute 123 microseconds' WHERE id=$1", [id]);
  assert.ok(((await benUnread()).get(rooms.design) ?? 0) >= 1, 'unread before the read');
  await readRoomThrough(rooms.design, id);
  assert.equal((await benUnread()).get(rooms.design), undefined, 'read up to it: nothing unread on the next load');
});

test('a message in the same millisecond as the one read up to, but after it, is still pushed', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const shown = await message(rooms.design, '@Ben first in the millisecond.');
  const after = await message(rooms.design, '@Ben second in the same millisecond.');
  const parent = await message(rooms.design, 'Thread in the same millisecond');
  const replyShown = await message(rooms.design, '@Ben reply one.', parent);
  const replyAfter = await message(rooms.design, '@Ben reply two.', parent);
  // One statement, one clock: all four in the same millisecond, the "after" ones one microsecond later.
  await q(`WITH base AS (SELECT date_trunc('milliseconds', timezone('utc', now())) + interval '2 minutes' AS t)
    UPDATE messages SET created_at = base.t + CASE WHEN messages.id = ANY($1::text[]) THEN interval '456 microseconds' ELSE interval '457 microseconds' END
    FROM base WHERE messages.id = ANY($2::text[])`, [[shown, replyShown], [shown, after, replyShown, replyAfter]]);
  const [spread] = (await q(`SELECT count(DISTINCT date_trunc('milliseconds', created_at))::int AS milliseconds,
      (max(created_at) - min(created_at)) = interval '1 microsecond' AS one_microsecond_apart FROM messages WHERE id = ANY($1::text[])`,
  [[shown, after, replyShown, replyAfter]])).rows;
  assert.deepEqual(spread, { milliseconds: 1, one_microsecond_apart: true });
  const shownDelivery = await queued({ type: 'message', id: shown });
  const afterDelivery = await queued({ type: 'message', id: after });
  const replyShownDelivery = await queued({ type: 'message', id: replyShown });
  const replyAfterDelivery = await queued({ type: 'message', id: replyAfter });
  await readRoomThrough(rooms.design, shown);
  await readThreadThrough(parent, replyShown);
  assert.equal(await threadShowsUnread(rooms.design, parent), true, 'the reply after the one read still shows as unread');
  let before = sends.length;
  await expectHeld(await send(shownDelivery), before, shownDelivery);
  before = sends.length;
  await expectHeld(await send(replyShownDelivery), before, replyShownDelivery);
  before = sends.length;
  expectPushed(t, await send(afterDelivery), before);
  before = sends.length;
  expectPushed(t, await send(replyAfterDelivery), before);
});

test('a thread read up to its newest reply shows no unread replies, to the microsecond', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const parent = await message(rooms.ops, 'Thread for the unread mark');
  const reply = await message(rooms.ops, '@Ben the only reply.', parent);
  await q("UPDATE messages SET created_at = date_trunc('milliseconds', timezone('utc', now())) + interval '3 minutes 123 microseconds' WHERE id=$1", [reply]);
  assert.equal(await threadShowsUnread(rooms.ops, parent), true, 'unread before the read');
  await readThreadThrough(parent, reply);
  assert.equal(await threadShowsUnread(rooms.ops, parent), false, 'read up to it: no unread mark on the next load');
});

test("an assistant's unread list agrees with a read marker at a message's exact time", async (t) => {
  if (unavailable) return t.skip(unavailable);
  const agentUser = randomUUID();
  const employee = randomUUID();
  const slug = `read-in-chat-${employee}`;
  await q("INSERT INTO users(id,name,kind,is_agent) VALUES($1,'Cleo Assistant','agent',true)", [agentUser]);
  try {
    await q(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,trust_level,is_byoa,is_active,created_by)
      VALUES($1,$2,$3,'Cleo Assistant',$4,'engineering_lead','test','autonomous',true,true,$3)`, [employee, orgId, agentUser, slug]);
    await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), rooms.design, agentUser]);
    const shown = await message(rooms.design, 'First in the millisecond, for the assistant.');
    const later = await message(rooms.design, 'Second in the same millisecond, for the assistant.');
    await q(`WITH base AS (SELECT date_trunc('milliseconds', timezone('utc', now())) + interval '4 minutes' AS t)
      UPDATE messages SET created_at = base.t + CASE WHEN messages.id = $1 THEN interval '100 microseconds' ELSE interval '900 microseconds' END
      FROM base WHERE messages.id = ANY($2::text[])`, [shown, [shown, later]]);
    // Read up to the first, at its exact time (as a live read `through` it leaves the marker).
    await q('UPDATE space_members SET last_read_at = (SELECT created_at FROM messages WHERE id=$1) WHERE space_id=$2 AND user_id=$3', [shown, rooms.design, agentUser]);
    const { fetchUnread } = await import('../src/lib/mcp-tools/messages.js');
    const result = await fetchUnread({ caller_employee_slug: slug, space_id: rooms.design }, { org_id: orgId, employee_id: employee, employee_slug: slug, trust_level: 'autonomous' } as never);
    const unread = (JSON.parse((result as { content: Array<{ text: string }> }).content[0].text) as { unread_messages: Array<{ id: string }> }).unread_messages.map((row) => row.id);
    assert.equal(unread.includes(later), true, 'the later message in the same millisecond is unread');
    assert.equal(unread.includes(shown), false, 'the message read up to is not');
  } finally {
    await q('DELETE FROM space_members WHERE user_id=$1', [agentUser]);
    await q('DELETE FROM agent_employees WHERE id=$1', [employee]);
    await q('DELETE FROM users WHERE id=$1', [agentUser]);
  }
});

// A sign-out while an alert is under way: each device's own row is read again right before its message leaves.
const NO_DEVICES = { skipped: true, reason: 'no_devices' };
/** Another device of Ben's, gone after the test. */
async function secondDevice(t: TestContext) {
  const { protectPushSubscription } = await import('../src/lib/push-subscription.js');
  const id = randomUUID();
  const made = protectPushSubscription({ endpoint: `https://fcm.googleapis.com/fcm/send/${id}`, p256dh: env.VAPID_PUBLIC_KEY, auth: 'abcdefghijklmnop' });
  await q('INSERT INTO web_push_subscriptions(id,org_id,user_id,endpoint,endpoint_hash,p256dh,auth) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [id, orgId, ids.ben, made.endpoint, made.endpoint_hash, made.p256dh, made.auth]);
  t.after(() => q('DELETE FROM web_push_subscriptions WHERE id=$1', [id]));
  return id;
}
/** Ben's devices sign out while the address of the first one is checked, and are back after the test. */
function signedOutMeanwhile(t: TestContext) {
  duringLookup = async () => { await q('UPDATE web_push_subscriptions SET is_active=false WHERE org_id=$1', [orgId]); };
  t.after(() => q('UPDATE web_push_subscriptions SET is_active=true, failure_count=0 WHERE org_id=$1', [orgId]));
}
const failures = async () => (await q('SELECT coalesce(sum(failure_count),0)::int AS n FROM web_push_subscriptions WHERE org_id=$1', [orgId])).rows[0].n as number;

test('one of two devices signs out while an alert is under way: only the other one gets it', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const gone = await secondDevice(t);
  const delivery = await queued({ type: 'message', id: await message(rooms.design, '@Ben two devices.') });
  duringLookup = async () => { await q('DELETE FROM web_push_subscriptions WHERE id=$1', [gone]); };
  const before = sends.length;
  expectPushed(t, await send(delivery), before);
  assert.equal(await deliveryStatus(delivery), 'sent');
  assert.equal(await failures(), 0);
});

test('a device that is somebody else’s by now gets nothing', async (t) => {
  if (unavailable) return t.skip(unavailable);
  t.after(() => q('UPDATE web_push_subscriptions SET user_id=$1 WHERE org_id=$2', [ids.ben, orgId]));
  const delivery = await queued({ type: 'message', id: await message(rooms.design, '@Ben for you only.') });
  duringLookup = async () => { await q('UPDATE web_push_subscriptions SET user_id=$1 WHERE org_id=$2', [ids.ana, orgId]); };
  const before = sends.length;
  assert.deepEqual(await send(delivery), NO_DEVICES);
  assert.equal(sends.length, before);
});

for (const how of ['waited in the queue', 'is tried again', 'was put off by quiet hours']) {
  test(`every device signs out while an alert that ${how} is under way: nothing leaves, and it had no devices`, async (t) => {
    if (unavailable) return t.skip(unavailable);
    await secondDevice(t);
    const { scheduleAttentionDelivery } = await import('../src/lib/web-push.js');
    const { db } = await import('../src/lib/db.js');
    const { attentionItems } = await import('@deft/db/schema');
    const { eq } = await import('drizzle-orm');
    const clock = (hours: number) => new Date(Date.now() + hours * 3600_000).toISOString().slice(11, 16);
    if (how === 'was put off by quiet hours') {
      const push = { enabled: true, chat: true };
      await q('UPDATE users SET notification_preferences=$1 WHERE id=$2', [{ push: { ...push, quiet_hours: { enabled: true, start: clock(-1), end: clock(2) } } }, ids.ben]);
      t.after(() => q('UPDATE users SET notification_preferences=$1 WHERE id=$2', [{ push }, ids.ben]));
    }
    // Scheduled as the app does it.
    const draft = await queued({ type: 'message', id: await message(rooms.design, '@Ben on its way.') });
    const [{ attention_item_id: itemId }] = (await q('DELETE FROM attention_deliveries WHERE id=$1 RETURNING attention_item_id', [draft])).rows as [{ attention_item_id: string }];
    const [item] = await db.select().from(attentionItems).where(eq(attentionItems.id, itemId));
    const scheduled = await scheduleAttentionDelivery(item!);
    assert.ok(scheduled);
    const waits = scheduled.next_attempt_at!.getTime() - Date.now();
    assert.ok(how === 'was put off by quiet hours' ? waits > 3600_000 : waits < 3600_000, `${waits} ms`);
    if (how === 'is tried again') {
      const working = webpush.sendNotification;
      (webpush as { sendNotification: unknown }).sendNotification = async () => { throw Object.assign(new Error('Busy'), { statusCode: 503 }); };
      try { await assert.rejects(send(scheduled.id)); } finally { (webpush as { sendNotification: unknown }).sendNotification = working; }
      assert.equal(await deliveryStatus(scheduled.id), 'queued');
    }
    const failed = await failures();
    signedOutMeanwhile(t);
    const before = sends.length;
    assert.deepEqual(await send(scheduled.id), NO_DEVICES);
    assert.equal(sends.length, before);
    assert.equal(await deliveryStatus(scheduled.id), 'no_devices');
    assert.equal(await failures(), failed, 'a sign-out is no failure of the device');
  });
}

test('the test notification does not reach a device that signs out meanwhile', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { sendPushTest } = await import('../src/lib/web-push.js');
  signedOutMeanwhile(t);
  const before = sends.length;
  assert.deepEqual(await sendPushTest({ orgId, userId: ids.ben }), { sent: 0, configured: true });
  assert.equal(sends.length, before);
});

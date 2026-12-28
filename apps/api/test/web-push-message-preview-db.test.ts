/**
 * A pushed notification for a chat message shows who it is from and a short
 * plain-text preview, built at the moment of sending and only for a recipient
 * who may read that message then. Everything else keeps the generic body.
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
const ids = { alice: randomUUID(), bob: randomUUID(), outsider: randomUUID(), departed: randomUUID() };
const rooms = { general: randomUUID(), secret: randomUUID(), dm: randomUUID() };
let client: pg.Client | undefined;
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let seeded = false;
const originalPreviewsEnabled = env.PUSH_MESSAGE_PREVIEWS_ENABLED;

const q = (text: string, values: unknown[] = []) => client!.query(text, values);
const GENERIC = 'Open Deft to review.';

async function message(space: string, author: string, content: string, deleted = false) {
  const id = randomUUID();
  await q('INSERT INTO messages(id,org_id,space_id,user_id,content,is_deleted) VALUES($1,$2,$3,$4,$5,$6)',
    [id, orgId, space, author, content, deleted]);
  return id;
}

async function item(recipient: string, source: { type: string; id: string }, kind = 'mention', title = 'Alice mentioned you') {
  const id = randomUUID();
  await q(`INSERT INTO attention_items(id,org_id,user_id,kind,lane,dedupe_key,source_type,source_id,title,link)
    VALUES($1,$2,$3,$4,'needs_you',$5,$6,$7,$8,$9)`,
  [id, orgId, recipient, kind, `test:${id}`, source.type, source.id, title, `/chat?space=x&message=${source.id}`]);
  const { db } = await import('../src/lib/db.js');
  const { attentionItems } = await import('@deft/db/schema');
  const { eq } = await import('drizzle-orm');
  const [row] = await db.select().from(attentionItems).where(eq(attentionItems.id, id));
  return row!;
}

async function payloadFor(recipient: string, source: { type: string; id: string }, kind?: string) {
  const { attentionPushPayload } = await import('../src/lib/web-push.js');
  return JSON.parse(await attentionPushPayload(await item(recipient, source, kind))) as {
    title: string; body: string; url: string; attention_id: string; tag: string;
  };
}

before(async () => {
  env.PUSH_MESSAGE_PREVIEWS_ENABLED = true;
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (error) { unavailable = String(error); return; }
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Push preview', `push-preview-${orgId}`]);
  const names: Record<string, string> = { [ids.alice]: 'Alice Example', [ids.bob]: 'Bob', [ids.outsider]: 'Olive', [ids.departed]: 'Dee' };
  for (const id of Object.values(ids)) {
    await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)", [id, `${id}@example.test`, names[id]]);
    await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',$4)", [randomUUID(), orgId, id, id !== ids.departed]);
  }
  const room = async (id: string, name: string, type: string, members: string[]) => {
    await q('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)', [id, orgId, name, type, ids.alice]);
    for (const user of members) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), id, user]);
  };
  await room(rooms.general, 'general', 'private', [ids.alice, ids.bob, ids.departed]);
  await room(rooms.secret, 'secret', 'private', [ids.alice]);
  await room(rooms.dm, 'alice-bob', 'dm', [ids.alice, ids.bob]);
  seeded = true;
});

after(async () => {
  env.PUSH_MESSAGE_PREVIEWS_ENABLED = originalPreviewsEnabled;
  if (seeded && client) {
    await q(`DELETE FROM job_queue WHERE name='attention-delivery' AND data->>'delivery_id' IN
      (SELECT id FROM attention_deliveries WHERE org_id=$1)`, [orgId]);
    await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [orgId]);
    for (const table of ['job_queue', 'notifications', 'web_push_subscriptions', 'attention_deliveries', 'attention_events', 'attention_items', 'native_mention_deliveries', 'native_reference_states', 'messages', 'spaces', 'org_members']) {
      await q(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
    }
    await q('DELETE FROM orgs WHERE id=$1', [orgId]);
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [Object.values(ids)]);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});

test('a mention shows the sender, the room and a preview of the message', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await message(rooms.general, ids.alice, '<p>Can you review the <strong>launch</strong> plan?</p>');
  const payload = await payloadFor(ids.bob, { type: 'message', id });
  assert.equal(payload.title, 'Alice Example in #general');
  assert.equal(payload.body, 'Can you review the launch plan?');
  assert.deepEqual(Object.keys(payload).sort(), ['attention_id', 'body', 'tag', 'title', 'url']);
});

test('a direct message shows the sender only', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await message(rooms.dm, ids.alice, 'Lunch at one?');
  const payload = await payloadFor(ids.bob, { type: 'message', id }, 'message');
  assert.equal(payload.title, 'Alice Example');
  assert.equal(payload.body, 'Lunch at one?');
});

test('existing subscribers keep generic text unless the operator opts in', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await message(rooms.general, ids.alice, 'Only show this after opt-in');
  env.PUSH_MESSAGE_PREVIEWS_ENABLED = false;
  try {
    assert.equal((await payloadFor(ids.bob, { type: 'message', id })).body, GENERIC);
  } finally {
    env.PUSH_MESSAGE_PREVIEWS_ENABLED = true;
  }
});

test('a recipient who cannot read the message gets the generic text', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await message(rooms.secret, ids.alice, 'Private numbers: 42');
  const payload = await payloadFor(ids.outsider, { type: 'message', id });
  assert.equal(payload.body, GENERIC);
  assert.equal(payload.title, 'Alice mentioned you');
  assert.equal(JSON.stringify(payload).includes('Private numbers'), false);

  const left = await message(rooms.general, ids.alice, 'Said after you left');
  await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [rooms.general, ids.bob]);
  try {
    assert.equal((await payloadFor(ids.bob, { type: 'message', id: left })).body, GENERIC, 'access is checked at sending time');
  } finally {
    await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), rooms.general, ids.bob]);
  }

  const departed = await message(rooms.general, ids.alice, 'For a departed member');
  assert.equal((await payloadFor(ids.departed, { type: 'message', id: departed })).body, GENERIC, 'an inactive member gets no preview');
});

test('a message and a mention, each from a notice, show their text to a reader and the generic text to someone who lost the room', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { attentionPushPayload } = await import('../src/lib/web-push.js');
  const { db } = await import('../src/lib/db.js');
  const { attentionItems } = await import('@deft/db/schema');
  const { inArray } = await import('drizzle-orm');
  const id = await message(rooms.general, ids.alice, 'The <strong>launch</strong> moved to Friday');
  const [state, delivery, notice] = [randomUUID(), randomUUID(), randomUUID()];
  await q("INSERT INTO native_reference_states(id,org_id,source_kind,source_id,content_hash,current_refs) VALUES($1,$2,'message',$3,'h',$4::jsonb)",
    [state, orgId, id, JSON.stringify([{ resource_type: 'person', resource_id: ids.bob }])]);
  await q('INSERT INTO native_mention_deliveries(id,org_id,source_state_id,publication_revision,recipient_user_id,actor_user_id) VALUES($1,$2,$3,1,$4,$5)',
    [delivery, orgId, state, ids.bob, ids.alice]);
  const raised = await Promise.all([item(ids.bob, { type: 'message', id }, 'message'), item(ids.bob, { type: 'native_mention', id: delivery }),
    item(ids.bob, { type: 'native_mention', id: delivery })]);
  const named = [{ legacy_notification_id: notice, space_id: rooms.general, message_id: id }, { native_mention_delivery_id: delivery },
    { native_mention_delivery_id: delivery, legacy_notification_id: notice }];
  for (const [at, row] of raised.entries()) await q('UPDATE attention_items SET metadata=$2::jsonb WHERE id=$1', [row.id, JSON.stringify(named[at])]);
  const items = await db.select().from(attentionItems).where(inArray(attentionItems.id, raised.map((row) => row.id)));
  assert.equal(items.length, 3);
  const texts = async () => Promise.all(items.map(async (row) => JSON.parse(await attentionPushPayload(row)) as unknown));
  const payloads = (title: string, body: string) => items.map((row) => ({ title, body, url: row.link, attention_id: row.id, tag: `deft-attention-${row.id}` }));
  assert.deepEqual(await texts(), payloads('Alice Example in #general', 'The launch moved to Friday'));
  await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [rooms.general, ids.bob]);
  try {
    assert.deepEqual(await texts(), payloads('Alice mentioned you', GENERIC));
  } finally {
    await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), rooms.general, ids.bob]);
  }
  // The item is about something else by now, or gone: nothing of the message either.
  await q("UPDATE attention_items SET source_type='task' WHERE id=ANY($1::text[])", [items.map((row) => row.id)]);
  assert.deepEqual(await texts(), payloads('Alice mentioned you', GENERIC));
  await q('DELETE FROM attention_items WHERE id=ANY($1::text[])', [items.map((row) => row.id)]);
  assert.deepEqual(await texts(), payloads('Alice mentioned you', GENERIC));
});

test('a deleted message gets the generic text', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await message(rooms.general, ids.alice, 'Oops, wrong room', true);
  const payload = await payloadFor(ids.bob, { type: 'message', id });
  assert.equal(payload.body, GENERIC);
  assert.equal(JSON.stringify(payload).includes('Oops'), false);
});

test('long text is cut to about 100 characters', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await message(rooms.general, ids.alice, `<p>${'word '.repeat(80)}</p>`);
  const payload = await payloadFor(ids.bob, { type: 'message', id });
  assert.ok(Array.from(payload.body).length <= 100, payload.body);
  assert.ok(payload.body.endsWith('…'));
  assert.ok(payload.body.startsWith('word word'));
});

test('a thread reply whose source is the recipient\'s own message, and non-message kinds, stay generic', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const own = await message(rooms.general, ids.bob, 'My own question');
  assert.equal((await payloadFor(ids.bob, { type: 'message', id: own })).body, GENERIC);
  assert.equal((await payloadFor(ids.bob, { type: 'agent_action', id: randomUUID() }, 'approval')).body, GENERIC);
  assert.equal((await payloadFor(ids.bob, { type: 'task', id: randomUUID() }, 'task_assigned')).body, GENERIC);
});

test('queued sends combine opt-in preview text with a checked and pinned push endpoint', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { sendAttentionDelivery } = await import('../src/lib/web-push.js');
  const { protectPushSubscription } = await import('../src/lib/push-subscription.js');
  const { publicFetchDeps } = await import('../src/lib/public-http-fetch.js');
  const originalHosted = process.env.DEFT_HOSTED;
  const originalSettings = {
    VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY,
    VAPID_PRIVATE_KEY: env.VAPID_PRIVATE_KEY,
    VAPID_SUBJECT: env.VAPID_SUBJECT,
    PUSH_MESSAGE_PREVIEWS_ENABLED: env.PUSH_MESSAGE_PREVIEWS_ENABLED,
  };
  t.after(() => {
    Object.assign(env, originalSettings);
    if (originalHosted === undefined) delete process.env.DEFT_HOSTED;
    else process.env.DEFT_HOSTED = originalHosted;
  });
  process.env.DEFT_HOSTED = 'true';
  const keys = webpush.generateVAPIDKeys();
  Object.assign(env, { VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: 'mailto:push-test@example.test' });
  await q('UPDATE users SET notification_preferences=$1 WHERE id=$2', [
    { push: { enabled: true, chat: true } }, ids.bob,
  ]);
  const endpoint = 'https://fcm.googleapis.com/fcm/send/combined-test';
  const protectedSubscription = protectPushSubscription({ endpoint, p256dh: keys.publicKey, auth: 'abcdefghijklmnop' });
  await q('INSERT INTO web_push_subscriptions(id,org_id,user_id,endpoint,endpoint_hash,p256dh,auth) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [randomUUID(), orgId, ids.bob, protectedSubscription.endpoint, protectedSubscription.endpoint_hash, protectedSubscription.p256dh, protectedSubscription.auth]);
  let address = '142.250.1.1';
  t.mock.method(publicFetchDeps, 'lookup', async () => [{ address, family: 4 }]);
  const sends: Array<{ body: string; title: string; endpoint: string; agent: unknown }> = [];
  t.mock.method(webpush, 'sendNotification', async (subscription, payload, options) => {
    sends.push({ ...JSON.parse(String(payload)), endpoint: subscription.endpoint, agent: options?.agent });
    return { statusCode: 201, body: '', headers: {} };
  });
  let queuedMessageId = '';
  const queue = async () => {
    const messageId = await message(rooms.general, ids.alice, 'Review the launch plan');
    queuedMessageId = messageId;
    const attention = await item(ids.bob, { type: 'message', id: messageId });
    const deliveryId = randomUUID();
    await q("INSERT INTO attention_deliveries(id,org_id,attention_item_id,user_id,channel) VALUES($1,$2,$3,$4,'push')",
      [deliveryId, orgId, attention.id, ids.bob]);
    return deliveryId;
  };
  for (const enabled of [true, false]) {
    env.PUSH_MESSAGE_PREVIEWS_ENABLED = enabled;
    assert.deepEqual(await sendAttentionDelivery(await queue()), { sent: 1, failed: 0 });
    const sent = sends.at(-1)!;
    assert.equal(sent.body, enabled ? 'Review the launch plan' : GENERIC);
    assert.equal(sent.title, enabled ? 'Alice Example in #general' : 'Alice mentioned you');
    assert.equal(sent.endpoint, endpoint);
    const agent = sent.agent as { options: { lookup: (host: string, options: object, callback: (...args: unknown[]) => void) => void } };
    const pinned = await new Promise<unknown[]>(resolve => agent.options.lookup('fcm.googleapis.com', {}, (...args) => resolve(args)));
    assert.deepEqual(pinned, [null, '142.250.1.1', 4]);
  }
  const deletionDuringDns = t.mock.method(publicFetchDeps, 'lookup', async () => {
    await q('UPDATE messages SET is_deleted=true WHERE id=$1', [queuedMessageId]);
    return [{ address: '142.250.1.1', family: 4 }];
  });
  try {
    env.PUSH_MESSAGE_PREVIEWS_ENABLED = true;
    assert.deepEqual(await sendAttentionDelivery(await queue()), { skipped: true, reason: 'source_access_revoked' });
    assert.equal(sends.length, 2, 'a source deleted during DNS must not deliver its retained preview');
  } finally { deletionDuringDns.mock.restore(); }
  address = '10.0.0.5';
  await assert.rejects(sendAttentionDelivery(await queue()), /push endpoint/i);
  assert.equal(sends.length, 2, 'a stored endpoint resolving internally is never contacted');
});

for (const mode of ['before', 'concurrent', 'job-first', 'single-before', 'single-concurrent', 'deleted', 'removed', 'deleted-before', 'removed-before']) {
  test(`back-fill and sync preserve one delivery with source mode ${mode}`, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const { ensureAttentionBackfillForUser, syncNotificationToAttention } = await import('../src/lib/attention.js');
    const { handleNotificationAttentionSync } = await import('../src/workers/handlers/notification-attention-sync.js');
    const { sendAttentionDelivery } = await import('../src/lib/web-push.js');
    const { protectPushSubscription } = await import('../src/lib/push-subscription.js');
    const { publicFetchDeps } = await import('../src/lib/public-http-fetch.js');
    const original = { VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY: env.VAPID_PRIVATE_KEY, VAPID_SUBJECT: env.VAPID_SUBJECT };
    t.after(() => { Object.assign(env, original); });
    const keys = webpush.generateVAPIDKeys();
    Object.assign(env, { VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: 'mailto:test@example.test' });
    await q('UPDATE users SET notification_preferences=$1 WHERE id=$2', [{ push: { enabled: true, chat: true } }, ids.bob]);
    await q('DELETE FROM web_push_subscriptions WHERE org_id=$1', [orgId]);
    const protectedSub = protectPushSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/race', p256dh: keys.publicKey, auth: 'abcdefghijklmnop' });
    await q('INSERT INTO web_push_subscriptions(id,org_id,user_id,endpoint,endpoint_hash,p256dh,auth) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [randomUUID(), orgId, ids.bob, protectedSub.endpoint, protectedSub.endpoint_hash, protectedSub.p256dh, protectedSub.auth]);
    let sends = 0;
    t.mock.method(publicFetchDeps, 'lookup', async () => [{ address: '142.250.1.1', family: 4 }]);
    t.mock.method(webpush, 'sendNotification', async () => { sends++; return { statusCode: 201, body: '', headers: {} }; });
    const messageId = await message(rooms.general, ids.alice, 'Race preview');
    const notificationId = randomUUID();
    await q(`INSERT INTO notifications(id,org_id,user_id,type,title,body,link,metadata) VALUES($1,$2,$3,'message','Alice','Race preview',$4,$5)`,
      [notificationId, orgId, ids.bob, `/chat?space=${rooms.general}&message=${messageId}`, { message_id: messageId, space_id: rooms.general }]);
    const backfill = () => ensureAttentionBackfillForUser({ orgId, userId: ids.bob, role: 'member' });
    const job = async () => {
      if (mode.startsWith('single')) {
        const { db } = await import('../src/lib/db.js');
        const { notifications } = await import('@deft/db/schema');
        const { eq } = await import('drizzle-orm');
        const [row] = await db.select().from(notifications).where(eq(notifications.id, notificationId));
        await syncNotificationToAttention(row!);
      } else await handleNotificationAttentionSync({ id: randomUUID(), name: 'notification-attention-sync', attempts: 1, data: { orgId, notificationIds: [notificationId] } });
    };
    const removeMembership = async () => {
      await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [rooms.general, ids.bob]);
      t.after(async () => { await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [randomUUID(), rooms.general, ids.bob]); });
    };
    if (mode.endsWith('concurrent')) {
      await q('BEGIN');
      await q('SELECT id FROM users WHERE id=$1 FOR NO KEY UPDATE', [ids.bob]);
      const racing = Promise.all([backfill(), job()]);
      try {
        const deadline = Date.now() + 5_000;
        let waiting = 0;
        while (waiting < 2 && Date.now() < deadline) {
          await q('SELECT pg_stat_clear_snapshot()');
          const locks = await q(`SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE datname=current_database() AND pid<>pg_backend_pid()
              AND wait_event_type='Lock' AND query LIKE '%users%for no key update%'`);
          waiting = locks.rows[0].count;
          if (waiting < 2) await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.equal(waiting, 2, 'both projection paths must reach the held recipient lock');
      } finally { await q('COMMIT'); }
      await racing;
    }
    else if (mode === 'job-first') { await job(); await backfill(); }
    else {
      await backfill();
      if (mode === 'deleted-before') await q('UPDATE messages SET is_deleted=true WHERE id=$1', [messageId]);
      if (mode === 'removed-before') await removeMembership();
      await job();
    }
    await Promise.all([job(), job()]);
    const deliveries = await q('SELECT d.* FROM attention_deliveries d JOIN attention_items i ON i.id=d.attention_item_id WHERE i.source_id=$1', [messageId]);
    assert.equal(deliveries.rows.length, mode.endsWith('-before') && !mode.startsWith('single') ? 0 : 1);
    if (deliveries.rows.length === 0) return;
    const itemRows = await q('SELECT version,event_count FROM attention_items WHERE source_id=$1', [messageId]);
    assert.equal(itemRows.rows[0].version, 1);
    assert.equal(itemRows.rows[0].event_count, 1);
    if (mode === 'deleted') await q('UPDATE messages SET is_deleted=true WHERE id=$1', [messageId]);
    if (mode === 'removed') await removeMembership();
    const revoked = mode === 'deleted' || mode === 'removed';
    assert.deepEqual(await sendAttentionDelivery(deliveries.rows[0].id), revoked ? { skipped: true, reason: 'source_access_revoked' } : { sent: 1, failed: 0 });
    await sendAttentionDelivery(deliveries.rows[0].id);
    assert.equal(sends, revoked ? 0 : 1);
  });
}

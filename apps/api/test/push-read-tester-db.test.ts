import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import webpush from 'web-push';
import { Hono } from 'hono';
import { closeDb } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

test('blind push read suppression adversarial database scenarios', async t => {
  const url = safeTestDatabaseUrl();
  if (!url) return t.skip('Set DEFT_TEST_DATABASE_URL to a disposable database');
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect(); // Configured but broken DB must fail, rather than silently skip.
  const q = (sql: string, values: unknown[] = []) => client.query(sql, values);
  const org = randomUUID(), otherOrg = randomUUID();
  const recipient = randomUUID(), author = randomUUID(), otherUser = randomUUID();
  const users = [recipient, author, otherUser], orgs = [org, otherOrg];
  const originals = { VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY: env.VAPID_PRIVATE_KEY, VAPID_SUBJECT: env.VAPID_SUBJECT };
  const hosted = process.env.DEFT_HOSTED;
  t.after(async () => {
    Object.assign(env, originals);
    if (hosted === undefined) delete process.env.DEFT_HOSTED; else process.env.DEFT_HOSTED = hosted;
    try {
      await q('DELETE FROM thread_reads WHERE parent_message_id IN (SELECT id FROM messages WHERE org_id=ANY($1::text[]))', [orgs]);
      await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=ANY($1::text[]))', [orgs]);
      for (const table of ['job_queue', 'notifications', 'web_push_subscriptions', 'attention_deliveries', 'attention_events', 'attention_items', 'native_mention_deliveries', 'native_reference_states', 'messages', 'spaces', 'org_members'])
        await q('DELETE FROM ' + table + ' WHERE org_id=ANY($1::text[])', [orgs]);
      await q('DELETE FROM orgs WHERE id=ANY($1::text[])', [orgs]);
      await q('DELETE FROM users WHERE id=ANY($1::text[])', [users]);
    } finally { await client.end(); await closeDb(); }
  });
  for (const id of orgs) await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [id, 'Tester organization', 'blind-' + id]);
  for (const id of users) {
    await q("INSERT INTO users(id,email,name,kind,is_agent,notification_preferences) VALUES($1,$2,$3,'human',false,$4)",
      [id, id + '@example.test', 'Example Tester', { push: { enabled: true, chat: true } }]);
    for (const orgId of orgs)
      await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), orgId, id]);
  }
  const { readInChat, sendAttentionDelivery } = await import('../src/lib/web-push.js');
  const { spaceRoutes } = await import('../src/routes/spaces.js');
  const { messageRoutes } = await import('../src/routes/messages.js');
  const { publicFetchDeps } = await import('../src/lib/public-http-fetch.js');
  const { protectPushSubscription } = await import('../src/lib/push-subscription.js');
  const keys = webpush.generateVAPIDKeys();
  Object.assign(env, { VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: 'mailto:blind@example.test' });
  process.env.DEFT_HOSTED = 'true';
  const sub = protectPushSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/blind-781', p256dh: keys.publicKey, auth: 'abcdefghijklmnop' });
  await q('INSERT INTO web_push_subscriptions(id,org_id,user_id,endpoint,endpoint_hash,p256dh,auth) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [randomUUID(), org, recipient, sub.endpoint, sub.endpoint_hash, sub.p256dh, sub.auth]);
  let sends = 0;
  t.mock.method(publicFetchDeps, 'lookup', async () => [{ address: '142.250.1.1', family: 4 }]);
  t.mock.method(webpush, 'sendNotification', async () => { sends++; return { statusCode: 201, body: '', headers: {} }; });
  const at = new Date('2026-01-01T12:00:00.000Z');
  async function room(type = 'private', orgId = org) {
    const id = randomUUID();
    await q('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)', [id, orgId, 'blind-room', type, author]);
    for (const user of users) await q('INSERT INTO space_members(id,space_id,user_id,last_read_at) VALUES($1,$2,$3,$4)', [randomUUID(), id, user, new Date(at.getTime() - 1000)]);
    return id;
  }
  async function message(space: string, parent: string | null = null, orgId = org) {
    const id = randomUUID();
    await q('INSERT INTO messages(id,org_id,space_id,user_id,content,parent_id,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [id, orgId, space, author, 'Example message', parent, at]);
    return id;
  }
  const source = (id: string, type = 'message', orgId = org, user = recipient) =>
    ({ org_id: orgId, user_id: user, source_type: type, source_id: id });
  async function mark(space: string, date = at, user = recipient) {
    await q('UPDATE space_members SET last_read_at=$1 WHERE space_id=$2 AND user_id=$3', [date, space, user]);
  }
  async function threadMark(parent: string, date = at, user = recipient) {
    await q('INSERT INTO thread_reads(id,parent_message_id,user_id,last_read_at) VALUES($1,$2,$3,$4) ON CONFLICT(user_id,parent_message_id) DO UPDATE SET last_read_at=excluded.last_read_at',
      [randomUUID(), parent, user, date]);
  }
  async function post(path: string, body?: object) {
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('user', { id: recipient, org_id: org, role: 'member', email: 'reader@example.test' } as any);
      await next();
    });
    app.route('/api/spaces', spaceRoutes); app.route('/api/messages', messageRoutes);
    const response = await app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
    assert.equal(response.status, 200, await response.text());
  }
  async function delivery(id: string) {
    const item = randomUUID(), delivery = randomUUID();
    await q("INSERT INTO attention_items(id,org_id,user_id,kind,lane,dedupe_key,source_type,source_id,title,link) VALUES($1,$2,$3,'mention','needs_you',$4,'message',$5,'Example mention',$6)",
      [item, org, recipient, 'blind:' + item, id, '/chat?message=' + id]);
    await q("INSERT INTO attention_deliveries(id,org_id,attention_item_id,user_id,channel) VALUES($1,$2,$3,$4,'push')", [delivery, org, item, recipient]);
    return { item, delivery };
  }

  for (const type of ['private', 'dm']) await t.test(type + ': timestamp tie is read; one millisecond behind is unread', async () => {
    const space = await room(type), id = await message(space);
    await mark(space, new Date(at.getTime() - 1)); assert.equal(await readInChat(source(id)), false);
    await mark(space); assert.equal(await readInChat(source(id)), true);
    await mark(space, new Date(at.getTime() + 1)); assert.equal(await readInChat(source(id)), true);
  });
  await t.test('other users, other rooms and other organizations cannot supply a read marker', async () => {
    const a = await room(), b = await room(), foreign = await room('private', otherOrg);
    const id = await message(a), foreignId = await message(foreign, null, otherOrg);
    await mark(a, at, otherUser); await mark(b); await mark(foreign);
    assert.equal(await readInChat(source(id)), false);
    assert.equal(await readInChat(source(foreignId)), false);
    assert.equal(await readInChat(source(foreignId, 'message', otherOrg)), true);
  });
  await t.test('channel read never reads replies; only this user and this thread count', async () => {
    const space = await room(), parent = await message(space), otherParent = await message(space);
    const reply = await message(space, parent);
    await post('/api/spaces/' + space + '/read');
    assert.equal(await readInChat(source(parent)), true);
    assert.equal(await readInChat(source(reply)), false);
    await threadMark(parent, at, otherUser); await threadMark(otherParent);
    assert.equal(await readInChat(source(reply)), false);
    await threadMark(parent, new Date(at.getTime() - 1));
    assert.equal(await readInChat(source(reply)), false);
    await post('/api/messages/' + parent + '/thread-read');
    assert.equal(await readInChat(source(reply)), true);
  });
  await t.test('mark-unread route reverses a room read without altering another room', async () => {
    const a = await room(), b = await room(), id = await message(a), kept = await message(b);
    await post('/api/spaces/' + a + '/read'); await mark(b);
    assert.equal(await readInChat(source(id)), true);
    await post('/api/spaces/' + a + '/mark-unread', { message_id: id });
    assert.equal(await readInChat(source(id)), false);
    assert.equal(await readInChat(source(kept)), true);
  });
  await t.test('native mentions follow their message and enforce recipient, organization and source kind', async () => {
    const space = await room(), parent = await message(space), reply = await message(space, parent);
    const state = randomUUID(), mention = randomUUID();
    await q("INSERT INTO native_reference_states(id,org_id,source_kind,source_id,content_hash) VALUES($1,$2,'message',$3,'blind')", [state, org, reply]);
    await q('INSERT INTO native_mention_deliveries(id,org_id,source_state_id,publication_revision,recipient_user_id,actor_user_id) VALUES($1,$2,$3,1,$4,$5)',
      [mention, org, state, recipient, author]);
    await mark(space); assert.equal(await readInChat(source(mention, 'native_mention')), false);
    await threadMark(parent); assert.equal(await readInChat(source(mention, 'native_mention')), true);
    assert.equal(await readInChat(source(mention, 'native_mention', otherOrg)), false);
    assert.equal(await readInChat(source(mention, 'native_mention', org, otherUser)), false);
    await q("UPDATE native_reference_states SET source_kind='task' WHERE id=$1", [state]);
    assert.equal(await readInChat(source(mention, 'native_mention')), false);
  });
  await t.test('missing messages and non-chat sources stay unaffected even when their IDs match a read message', async () => {
    const space = await room(), id = await message(space); await mark(space);
    for (const type of ['task', 'agent_action', 'email', 'notification'])
      assert.equal(await readInChat(source(id, type)), false, type);
    assert.equal(await readInChat(source(randomUUID())), false);
    assert.equal(await readInChat(source(randomUUID(), 'native_mention')), false);
  });
  await t.test('send suppresses a newly read message, leaves the Inbox row byte-for-byte unchanged and is idempotent', async () => {
    const space = await room(), id = await message(space), d = await delivery(id);
    const before = (await q('SELECT * FROM attention_items WHERE id=$1', [d.item])).rows[0];
    await post('/api/spaces/' + space + '/read');
    const n = sends;
    assert.deepEqual(await sendAttentionDelivery(d.delivery), { skipped: true, reason: 'read_in_chat' });
    assert.equal(sends, n);
    assert.equal((await q('SELECT status FROM attention_deliveries WHERE id=$1', [d.delivery])).rows[0].status, 'suppressed');
    assert.deepEqual((await q('SELECT * FROM attention_items WHERE id=$1', [d.item])).rows[0], before);
    assert.deepEqual(await sendAttentionDelivery(d.delivery), { skipped: true, reason: 'suppressed' });
    assert.equal(sends, n);
  });
  await t.test('unread sends exactly once even after another person reads or another room is read', async () => {
    const space = await room(), elsewhere = await room(), id = await message(space), d = await delivery(id);
    await mark(space, at, otherUser); await mark(elsewhere);
    const n = sends;
    assert.deepEqual(await sendAttentionDelivery(d.delivery), { sent: 1, failed: 0 });
    await sendAttentionDelivery(d.delivery); assert.equal(sends, n + 1);
  });
  await t.test('deleted message is suppressed for revoked access rather than sent or classified read', async () => {
    const space = await room(), id = await message(space), d = await delivery(id);
    await q('UPDATE messages SET is_deleted=true WHERE id=$1', [id]);
    const n = sends;
    assert.deepEqual(await sendAttentionDelivery(d.delivery), { skipped: true, reason: 'source_access_revoked' });
    assert.equal(sends, n);
  });
  // Endpoint resolution is asynchronous and precedes the actual send. Reading
  // during that interval must win, just as source revocation already does.
  await t.test('read completed during endpoint DNS lookup prevents the actual push', async t => {
    const space = await room(), id = await message(space), d = await delivery(id);
    const lookup = t.mock.method(publicFetchDeps, 'lookup', async () => {
      await post('/api/spaces/' + space + '/read');
      return [{ address: '142.250.1.1', family: 4 }];
    });
    try {
      const n = sends;
      assert.deepEqual(await sendAttentionDelivery(d.delivery), { skipped: true, reason: 'read_in_chat' });
      assert.equal(sends, n);
      assert.equal((await q('SELECT status FROM attention_deliveries WHERE id=$1', [d.delivery])).rows[0].status, 'suppressed');
    } finally { lookup.mock.restore(); }
  });
});


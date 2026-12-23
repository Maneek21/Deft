/** Black-box hostile coverage: fabricated identities, real POST route and DB. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test, { before, after } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { setupSocket } from '../src/socket.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { settleMessageAlerts } from './fixtures/message-alerts.js';

const url = safeTestDatabaseUrl();
const org = randomUUID();
const foreignOrg = randomUUID();
const people: string[] = [];
let db: pg.Client;
let routes: Hono;
let io: ReturnType<typeof setupSocket>;
let unavailable = url ? '' : 'Disposable test DB required';
const q = (sql: string, args: unknown[] = []) => db.query(sql, args);

async function person(name: string, options: { kind?: string; agent?: boolean; active?: boolean; role?: string; org?: string; dnd?: boolean } = {}) {
  const id = randomUUID(); people.push(id);
  await q('INSERT INTO users(id,email,name,kind,is_agent,status_text) VALUES($1,$2,$3,$4,$5,$6)',
    [id, `${id}@example.test`, name, options.kind ?? 'human', options.agent ?? false, options.dnd ? 'Do Not Disturb' : null]);
  await q('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,$5)',
    [randomUUID(), options.org ?? org, id, options.role ?? 'member', options.active ?? true]);
  return id;
}
async function room(members: string[], type = 'public', tenant = org) {
  const id = randomUUID();
  await q('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)', [id, tenant, 'hostile-room', type, members[0]]);
  for (const user of members) await join(id, user);
  return id;
}
async function join(space: string, user: string) {
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), space, user]);
}
async function request(actor: string, space: string, content: string, parent?: string, tenant = org) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: actor, org_id: tenant, email: `${actor}@example.test`, sid: `hostile-${actor}`, role: 'member' } as any);
    await next();
  });
  app.route('/api/messages', routes); app.route('/api/attention', (await import('../src/routes/attention.js')).attentionRoutes); app.route('/api/notifications', (await import('../src/routes/notifications.js')).notificationRoutes);
  const res = await app.request(`/api/messages/${space}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content, ...(parent ? { parent_id: parent } : {}) }) });
  await settleMessageAlerts(tenant);
  return { status: res.status, data: await res.json() as any };
}
async function post(actor: string, space: string, content: string, parent?: string) {
  const res = await request(actor, space, content, parent);
  assert.equal(res.status, 201, JSON.stringify(res)); return res.data.id as string;
}
async function earlier(user: string, space: string, parent: string, age = 100, deleted = false, tenant = org) {
  await q(`INSERT INTO messages(id,org_id,space_id,user_id,content,parent_id,is_deleted,created_at)
    VALUES($1,$2,$3,$4,'historical reply',$5,$6,'2026-01-01'::timestamp + $7 * interval '1 second')`,
    [randomUUID(), tenant, space, user, parent, deleted, age]);
}
async function notices(reply: string) {
  return (await q(`SELECT * FROM notifications WHERE metadata->>'message_id'=$1 OR link LIKE '%' || $1 || '%'`, [reply])).rows;
}
async function threadRecipients(reply: string) {
  return (await notices(reply)).filter(n => n.type === 'message').map(n => n.user_id).sort();
}
async function fixture(type = 'public') {
  const author = await person('Fictional Author'); const sender = await person('Fictional Sender'); const reader = await person('Fictional Reader');
  const space = await room([author, sender, reader], type);
  const parent = await post(author, space, 'Parent');
  return { author, sender, reader, space, parent };
}
before(async () => {
  if (unavailable) return;
  db = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await db.connect(); } catch (e) { unavailable = String(e); return; }
  for (const id of [org, foreignOrg]) await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$1)', [id, 'Hostile fictional threads']);
  routes = (await import('../src/routes/messages.js')).messageRoutes;
  io = setupSocket(createServer());
});
after(async () => {
  if (db && !unavailable) {
    await q('DELETE FROM message_versions WHERE message_id IN (SELECT id FROM messages WHERE org_id=ANY($1::text[]))', [[org, foreignOrg]]);
    for (const table of ['job_queue', 'attention_events', 'attention_items', 'notifications', 'native_reference_states']) await q(`DELETE FROM ${table} WHERE org_id=ANY($1::text[])`, [[org, foreignOrg]]).catch(() => undefined);
    await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=ANY($1::text[]))', [[org, foreignOrg]]);
    await q('UPDATE messages SET parent_id=NULL WHERE org_id=ANY($1::text[])', [[org, foreignOrg]]);
    await q('DELETE FROM messages WHERE org_id=ANY($1::text[])', [[org, foreignOrg]]);
    await q('DELETE FROM spaces WHERE org_id=ANY($1::text[])', [[org, foreignOrg]]);
    await q('DELETE FROM org_members WHERE org_id=ANY($1::text[])', [[org, foreignOrg]]);
    await q('DELETE FROM orgs WHERE id=ANY($1::text[])', [[org, foreignOrg]]);
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [people]);
  }
  io?.close();
  await db?.end().catch(() => undefined); await closeDb();
});


async function api(actor: string, path: string, method = 'GET', body?: unknown) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: actor, org_id: org, email: `${actor}@example.test`, role: 'member' } as any);
    await next();
  });
  app.route('/api/messages', routes);
  app.route('/api/attention', (await import('../src/routes/attention.js')).attentionRoutes);
  app.route('/api/notifications', (await import('../src/routes/notifications.js')).notificationRoutes);
  const res = await app.request(path, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
  return { status: res.status, data: await res.json() as any };
}
async function sync() {
  const { handleNotificationAttentionSync } = await import('../src/workers/handlers/notification-attention-sync.js');
  const jobs = (await q(`SELECT id,data FROM job_queue WHERE org_id=$1 AND name='notification-attention-sync' AND status='pending' ORDER BY run_at,id`, [org])).rows;
  for (const job of jobs) {
    await handleNotificationAttentionSync({ id: job.id, name: 'notification-attention-sync', attempts: 0, data: job.data } as any);
    await q("UPDATE job_queue SET status='completed' WHERE id=$1", [job.id]);
  }
}
async function items(reader: string, parent: string) {
  return (await q('SELECT * FROM attention_items WHERE org_id=$1 AND user_id=$2 AND source_id<>$3', [org, reader, parent])).rows;
}

test('deleted parent rejects a new reply without thread notifications', async t => {
  if (unavailable) return t.skip(unavailable);
  const f = await fixture(); await earlier(f.reader, f.space, f.parent);
  assert.equal((await api(f.author, `/api/messages/${f.parent}`, 'DELETE')).status, 200);
  const res = await request(f.sender, f.space, 'Reply after root deletion', f.parent);
  assert.ok([400, 403, 404].includes(res.status), JSON.stringify(res));
  assert.equal((await q("SELECT count(*)::int n FROM notifications WHERE org_id=$1 AND user_id=$2 AND type='message' AND metadata->>'parent_message_id'=$3", [org, f.reader, f.parent])).rows[0].n, 0);
});

test('editing an earlier reply retains subscription without emitting another thread notice', async t => {
  if (unavailable) return t.skip(unavailable);
  const f = await fixture(); const old = await post(f.reader, f.space, 'Earlier reply', f.parent);
  const beforeCount = (await q('SELECT count(*)::int n FROM notifications WHERE org_id=$1', [org])).rows[0].n;
  assert.equal((await api(f.reader, `/api/messages/${old}`, 'PATCH', { content: 'Edited historical reply' })).status, 200);
  assert.equal((await q('SELECT count(*)::int n FROM notifications WHERE org_id=$1', [org])).rows[0].n, beforeCount);
  assert.deepEqual(await threadRecipients(await post(f.sender, f.space, 'Update after edit', f.parent)), [f.reader]);
});

test('deleting the notified reply hides both its notice and Inbox item', async t => {
  if (unavailable) return t.skip(unavailable);
  const f = await fixture(); await earlier(f.reader, f.space, f.parent);
  const reply = await post(f.sender, f.space, 'Remove this sensitive reply', f.parent); await sync();
  const n = (await notices(reply)).find(n => n.user_id === f.reader); assert.ok(n);
  const inbox = await items(f.reader, f.parent); assert.equal(inbox.length, 1);
  assert.equal((await api(f.reader, `/api/attention/${inbox[0].id}`)).status, 200);
  assert.equal((await api(f.sender, `/api/messages/${reply}`, 'DELETE')).status, 200);
  const visible = await api(f.reader, '/api/notifications'); assert.equal(visible.status, 200);
  assert.ok(!visible.data.notifications.some((row: any) => row.id === n.id), JSON.stringify(visible.data));
  assert.equal((await api(f.reader, `/api/attention/${inbox[0].id}`)).status, 404);
});

test('parent author who previously replied and is repeatedly mentioned gets exactly one mention', async t => {
  if (unavailable) return t.skip(unavailable);
  const f = await fixture(); await earlier(f.author, f.space, f.parent); await earlier(f.reader, f.space, f.parent);
  const reply = await post(f.sender, f.space, `<@${f.author}|Author> <@${f.author}|Author>`, f.parent);
  const ns = (await notices(reply)).filter(n => n.user_id === f.author);
  assert.equal(ns.length, 1, JSON.stringify(ns)); assert.equal(ns[0].type, 'mention');
  assert.deepEqual(await threadRecipients(reply), [f.reader]);
});

for (const type of ['private', 'dm', 'group_dm']) test(`${type}: former member receives neither a notice nor visible Inbox item`, async t => {
  if (unavailable) return t.skip(unavailable);
  const f = await fixture(type); await earlier(f.reader, f.space, f.parent);
  await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [f.space, f.reader]);
  const reply = await post(f.sender, f.space, 'Only current members', f.parent); await sync();
  assert.equal((await notices(reply)).filter(n => n.user_id === f.reader).length, 0);
  assert.equal((await items(f.reader, f.parent)).length, 0);
});

test('archived space rejects posting without thread notices', async t => {
  if (unavailable) return t.skip(unavailable);
  const f = await fixture(); await earlier(f.reader, f.space, f.parent);
  await q('UPDATE spaces SET is_archived=true WHERE id=$1', [f.space]);
  const res = await request(f.sender, f.space, 'Archived update', f.parent);
  assert.equal(res.status, 409, JSON.stringify(res));
  assert.equal((await q("SELECT count(*)::int n FROM notifications WHERE org_id=$1 AND user_id=$2 AND type='message'", [org, f.reader])).rows[0].n, 1); // only initial top-level post
});

test('new reply reopens a seen Inbox thread with latest text and same item identity', async t => {
  if (unavailable) return t.skip(unavailable);
  const f = await fixture(); await earlier(f.reader, f.space, f.parent);
  await post(f.sender, f.space, 'First update', f.parent); await sync();
  const [item] = await items(f.reader, f.parent); assert.ok(item);
  assert.equal((await api(f.reader, `/api/attention/${item.id}/seen`, 'POST')).status, 200);
  assert.equal((await items(f.reader, f.parent))[0].state, 'open_seen');
  const last = await post(f.sender, f.space, 'Fresh update', f.parent); await sync();
  const rows = await items(f.reader, f.parent); assert.equal(rows.length, 1);
  assert.equal(rows[0].id, item.id); assert.equal(rows[0].state, 'open_unseen');
  assert.equal(rows[0].event_count, 2); assert.ok(rows[0].link.includes(last));
});

test('simultaneous replies produce two distinct notices but one Inbox thread item', async t => {
  if (unavailable) return t.skip(unavailable);
  const f = await fixture(); await earlier(f.reader, f.space, f.parent);
  const second = await person('Fictional Concurrent Sender'); await join(f.space, second);
  const replies = await Promise.all([post(f.sender, f.space, 'Concurrent A', f.parent), post(second, f.space, 'Concurrent B', f.parent)]);
  for (const reply of replies) assert.equal((await notices(reply)).filter(n => n.user_id === f.reader).length, 1);
  await sync();
  const rows = await items(f.reader, f.parent); assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0].event_count, 2); assert.ok(replies.some(id => rows[0].link.includes(id)));
});

test('thousands of repeated replies do not starve another distinct participant', async t => {
  if (unavailable) return t.skip(unavailable);
  const f = await fixture(); await earlier(f.reader, f.space, f.parent, 1);
  const prolific = await person('Fictional Prolific Replier'); await join(f.space, prolific);
  await q(`INSERT INTO messages(id,org_id,space_id,user_id,content,parent_id,created_at)
    SELECT gen_random_uuid()::text,$1,$2,$3,'Repeated reply',$4,'2026-02-01'::timestamp + n * interval '1 second' FROM generate_series(1,3000) n`, [org, f.space, prolific, f.parent]);
  assert.deepEqual(await threadRecipients(await post(f.sender, f.space, 'Large thread update', f.parent)), [f.reader, prolific].sort());
});

test('native person mention replaces thread notice with exactly one delivered mention', async t => {
  if (unavailable) return t.skip(unavailable);
  const previous = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  try {
    const f = await fixture(); await earlier(f.reader, f.space, f.parent);
    const { nativeMentionRef, nativeMentionToken } = await import('@deft/shared');
    const { handleNativeMentionPublication, deliverNativeMention } = await import('../src/lib/native-mentions.js');
    const reply = await post(f.sender, f.space, `Native hello ${nativeMentionToken(nativeMentionRef('person', f.reader))}`, f.parent);
    const jobs = (await q("SELECT data FROM job_queue WHERE org_id=$1 AND name='native-mention-publish' AND data->'source'->>'id'=$2", [org, reply])).rows;
    assert.equal(jobs.length, 1);
    await handleNativeMentionPublication(jobs[0].data);
    const deliveries = (await q('SELECT id FROM native_mention_deliveries WHERE org_id=$1 AND recipient_user_id=$2', [org, f.reader])).rows;
    assert.equal(deliveries.length, 1);
    for (const delivery of deliveries) await deliverNativeMention(org, delivery.id);
    const ns = (await q(`SELECT * FROM notifications WHERE org_id=$1 AND user_id=$2 AND
      (metadata->>'message_id'=$3 OR metadata->'native_mention_source'->>'id'=$3 OR link LIKE '%' || $3 || '%')`, [org, f.reader, reply])).rows;
    assert.equal(ns.length, 1, JSON.stringify(ns)); assert.equal(ns[0].type, 'mention');
  } finally {
    if (previous === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
    else process.env.DEFT_NATIVE_MENTIONS_ENABLED = previous;
  }
});


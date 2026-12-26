/** Black-box hostile coverage: fabricated identities, real POST route and DB. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test, { before, after } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { htmlToText } from '@deft/shared/rich-text';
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
  app.route('/api/messages', routes);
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
    for (const table of ['job_queue', 'attention_events', 'attention_items', 'notifications']) await q(`DELETE FROM ${table} WHERE org_id=ANY($1::text[])`, [[org, foreignOrg]]).catch(() => undefined);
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

test('cross-space parent is rejected without persisting a reply or notification', async t => {
  if (unavailable) return t.skip(unavailable);
  const f = await fixture(); const other = await room([f.author, f.sender, f.reader]);
  await earlier(f.reader, f.space, f.parent);
  const res = await request(f.sender, other, 'Cross-space attack', f.parent);
  assert.ok([400, 403, 404].includes(res.status), JSON.stringify(res));
  assert.equal((await q('SELECT count(*)::int AS n FROM messages WHERE space_id=$1 AND parent_id=$2', [other, f.parent])).rows[0].n, 0);
});
test('cross-org parent is rejected even when the actor belongs to both spaces', async t => {
  if (unavailable) return t.skip(unavailable);
  const f = await fixture();
  await q("INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,'member')", [randomUUID(), foreignOrg, f.sender]);
  const other = await room([f.sender], 'public', foreignOrg);
  const p = await request(f.sender, other, 'Foreign parent', undefined, foreignOrg);
  assert.equal(p.status, 201);
  const res = await request(f.sender, f.space, 'Cross-org attack', p.data.id);
  assert.ok([400, 403, 404].includes(res.status), JSON.stringify(res));
});
test('historical replies from a different space or org do not subscribe a reader', async t => {
  if (unavailable) return t.skip(unavailable);
  const f = await fixture(); const other = await room([f.author, f.reader]);
  const foreign = await room([f.author, f.reader], 'public', foreignOrg);
  await earlier(f.reader, other, f.parent);
  await earlier(f.reader, foreign, f.parent, 101, false, foreignOrg);
  assert.deepEqual(await threadRecipients(await post(f.sender, f.space, 'Local reply', f.parent)), []);
});
test('guest who is an active current space member receives a thread notice', async t => {
  if (unavailable) return t.skip(unavailable);
  const f = await fixture(); const guest = await person('Fictional Guest', { role: 'guest' }); await join(f.space, guest);
  await earlier(guest, f.space, f.parent);
  assert.deepEqual(await threadRecipients(await post(f.sender, f.space, 'Guest update', f.parent)), [guest]);
});
test('leavers are excluded and rejoined humans regain eligibility', async t => {
  if (unavailable) return t.skip(unavailable);
  const f = await fixture(); await earlier(f.reader, f.space, f.parent);
  await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [f.space, f.reader]);
  assert.deepEqual(await threadRecipients(await post(f.sender, f.space, 'While away', f.parent)), []);
  await join(f.space, f.reader);
  assert.deepEqual(await threadRecipients(await post(f.sender, f.space, 'Welcome back', f.parent)), [f.reader]);
});
test('kind agent, legacy is_agent, system, inactive, DND, muted and mentions-only are excluded', async t => {
  if (unavailable) return t.skip(unavailable);
  const f = await fixture(); await earlier(f.reader, f.space, f.parent);
  const options = [{ kind: 'agent' }, { agent: true }, { kind: 'system' }, { active: false }, { dnd: true }, {}, {}];
  for (const [i, option] of options.entries()) {
    const id = await person(`Fictional Excluded ${i}`, option); await join(f.space, id); await earlier(id, f.space, f.parent);
    if (i === 5) await q('UPDATE space_members SET is_muted=true WHERE space_id=$1 AND user_id=$2', [f.space, id]);
    if (i === 6) await q("UPDATE space_members SET notification_level='mentions' WHERE space_id=$1 AND user_id=$2", [f.space, id]);
  }
  assert.deepEqual(await threadRecipients(await post(f.sender, f.space, 'Eligibility', f.parent)), [f.reader]);
});
test('deleted replies do not subscribe but a live older reply still counts', async t => {
  if (unavailable) return t.skip(unavailable);
  const f = await fixture(); const deletedOnly = await person('Fictional Deleted'); await join(f.space, deletedOnly);
  await earlier(deletedOnly, f.space, f.parent, 500, true);
  await earlier(f.reader, f.space, f.parent, 100); await earlier(f.reader, f.space, f.parent, 600, true);
  assert.deepEqual(await threadRecipients(await post(f.sender, f.space, 'Deletion', f.parent)), [f.reader]);
});
test('sender, repeated historical repliers and parent author never duplicate notices', async t => {
  if (unavailable) return t.skip(unavailable);
  const f = await fixture();
  for (let i = 0; i < 8; i++) for (const user of [f.reader, f.author, f.sender]) await earlier(user, f.space, f.parent, i);
  const reply = await post(f.sender, f.space, 'Deduplicate', f.parent); const ns = await notices(reply);
  assert.deepEqual(ns.filter(n => n.type === 'message').map(n => n.user_id), [f.reader]);
  assert.equal(ns.filter(n => n.user_id === f.author).length, 1);
  assert.equal(ns.find(n => n.user_id === f.author)?.title, 'Fictional Sender replied to your message');
  assert.equal(ns.filter(n => n.user_id === f.sender).length, 0);
});
test('repeated mentions of repliers and non-repliers each produce exactly one mention', async t => {
  if (unavailable) return t.skip(unavailable);
  const f = await fixture(); const outsider = await person('Fictional Mention'); await join(f.space, outsider);
  await earlier(f.reader, f.space, f.parent);
  const reply = await post(f.sender, f.space, `<@${f.reader}|Reader> <@${f.reader}|Reader> <@${outsider}|Mention> <@${outsider}|Mention>`, f.parent);
  const ns = await notices(reply);
  for (const user of [f.reader, outsider]) assert.deepEqual(ns.filter(n => n.user_id === user).map(n => n.type), ['mention']);
});
test('50-user cap uses newest distinct live replies despite duplicate floods and deleted newer replies', async t => {
  if (unavailable) return t.skip(unavailable);
  const f = await fixture(); const crowd: string[] = [];
  for (let i = 0; i < 55; i++) { const user = await person(`Fictional Crowd ${i}`); crowd.push(user); await join(f.space, user); await earlier(user, f.space, f.parent, i); }
  for (let i = 0; i < 60; i++) await earlier(crowd[0]!, f.space, f.parent, 100 + i);
  await earlier(crowd[1]!, f.space, f.parent, 1000, true);
  const expected = [crowd[0]!, ...crowd.slice(6)].sort();
  assert.deepEqual(await threadRecipients(await post(f.sender, f.space, 'Crowd update', f.parent)), expected);
});
test('ordering ties retain 50 distinct recipients and never duplicate a recipient', async t => {
  if (unavailable) return t.skip(unavailable);
  const f = await fixture(); const crowd: string[] = [];
  for (let i = 0; i < 52; i++) { const user = await person(`Fictional Tie ${i}`); crowd.push(user); await join(f.space, user); await earlier(user, f.space, f.parent, 42); }
  const told = await threadRecipients(await post(f.sender, f.space, 'Tie update', f.parent));
  assert.equal(told.length, 50); assert.equal(new Set(told).size, 50); assert.ok(told.every(id => crowd.includes(id)));
});
test('markup is plain text and long notification bodies are at most 200 characters', async t => {
  if (unavailable) return t.skip(unavailable);
  const f = await fixture(); await earlier(f.reader, f.space, f.parent);
  const reply = await post(f.sender, f.space, `<p>Hello <strong>team</strong> &amp; friends</p><p>${'x'.repeat(240)}</p>`, f.parent);
  const n = (await notices(reply)).find(n => n.user_id === f.reader);
  assert.ok(n); assert.ok(htmlToText(n.body).length <= 200, `length=${n.body.length}`);
  assert.ok(!/<\/?(?:p|strong)>/.test(n.body), n.body);
  assert.ok(htmlToText(n.body).includes('Hello team & friends'), n.body);
  assert.ok(n.link.includes(`message=${reply}`) && n.link.includes(`thread=${f.parent}`), n.link);
});
for (const type of ['dm', 'group_dm']) test(`${type} thread has direct-message wording`, async t => {
  if (unavailable) return t.skip(unavailable);
  const f = await fixture(type); await earlier(f.reader, f.space, f.parent);
  const n = (await notices(await post(f.sender, f.space, 'Private reply', f.parent))).find(n => n.user_id === f.reader);
  assert.equal(n?.title, 'Fictional Sender replied in a thread in your direct message');
  assert.equal(n?.metadata.is_direct_message, true);
});
test('multiple replies coalesce into one Inbox item per thread and reader', async t => {
  if (unavailable) return t.skip(unavailable);
  const f = await fixture(); await earlier(f.reader, f.space, f.parent);
  await post(f.sender, f.space, 'First update', f.parent);
  const last = await post(f.sender, f.space, 'Second update', f.parent);
  // Notices fanned out to several people reach the Inbox through the queued
  // notification-attention-sync job; run those jobs, in order, as the worker does.
  const { handleNotificationAttentionSync } = await import('../src/workers/handlers/notification-attention-sync.js');
  const jobs = (await q(`SELECT id, data FROM job_queue WHERE org_id=$1 AND name='notification-attention-sync' AND status='pending' ORDER BY run_at, id`, [org])).rows;
  for (const job of jobs) {
    await handleNotificationAttentionSync({ id: job.id, name: 'notification-attention-sync', attempts: 0, data: job.data } as any);
    await q(`UPDATE job_queue SET status='completed' WHERE id=$1`, [job.id]);
  }
  // This reader is unique to the fixture. Inspect the user-visible item count,
  // without assuming the attention layer's internal dedupe-key namespace.
  let rows: any[] = [];
  for (let attempt = 0; attempt < 40; attempt++) {
    // The reader's own notice for the parent post (a top-level message) is not about the replies.
    rows = (await q('SELECT * FROM attention_items WHERE org_id=$1 AND user_id=$2 AND source_id<>$3', [org, f.reader, f.parent])).rows;
    if (rows.some(row => row.event_count >= 2)) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(rows.length, 1, JSON.stringify(rows)); assert.ok(rows[0].link.includes(last), JSON.stringify(rows)); assert.equal(rows[0].event_count, 2);
});

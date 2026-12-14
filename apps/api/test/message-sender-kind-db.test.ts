/**
 * Every message says what kind of sender wrote it (170).
 *
 * The chat draws people, agents and channel webhooks differently, and it must
 * never guess from a name. So `user_kind` (human, agent or system) comes with
 * each message wherever one is read: the channel's list, the list around a
 * linked message, a thread and its parent, search, the answer to a post, and
 * the live broadcasts, whatever the code that sends one put in its payload.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/message-sender-kind-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const orgId = randomUUID();
const spaceId = randomUUID();
const TOKEN = `kindmsg${Date.now()}q`;
/** `namesake` is a person whose name is Defty: a name never makes an agent. */
const ids = { person: randomUUID(), namesake: randomUUID(), defty: randomUUID(), employee: randomUUID() };
const senders = { ...ids, webhook: '' };
type Sender = keyof typeof senders;
const KINDS: Record<Sender, string> = { person: 'human', namesake: 'human', defty: 'agent', employee: 'agent', webhook: 'system' };
const NAMES: Record<keyof typeof ids, string> = { person: 'Nadia', namesake: 'Defty', defty: 'Defty', employee: 'Forge' };

let client: pg.Client | undefined;
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let seeded = false;
let app: Hono | undefined;
/** Each sender's message in the channel, and their reply in the person's thread. */
const top = {} as Record<Sender, string>;
const replies = {} as Record<Sender, string>;

async function call(path: string, init?: RequestInit) {
  const response = await app!.request(path, init);
  const text = await response.text();
  assert.ok(response.status < 300, `${path}: ${response.status} ${text}`);
  return JSON.parse(text) as any;
}

/** The kind each of `rows` carries, by the sender's name in this test. */
function kindsOf(rows: Array<{ id: string; user_kind?: unknown }>, messages: Record<Sender, string>) {
  return Object.fromEntries((Object.keys(messages) as Sender[]).map((sender) => [
    sender, rows.find((row) => row.id === messages[sender])?.user_kind,
  ]));
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (error) { unavailable = String(error); return; }
  const q = (text: string, values: unknown[]) => client!.query(text, values);
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Sender kinds', `sender-kinds-${orgId}`]);
  for (const [key, id] of Object.entries(ids) as Array<[keyof typeof ids, string]>) {
    const agent = KINDS[key] === 'agent';
    await q('INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,$4,$5)', [id, `${id}@example.test`, NAMES[key], KINDS[key], agent]);
    await q('INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)', [randomUUID(), orgId, id, key === 'person' ? 'owner' : 'member']);
  }
  await q(`INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,'public',$4)`, [spaceId, orgId, `kinds-${spaceId}`, ids.person]);
  for (const id of Object.values(ids)) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), spaceId, id]);

  const { createChannelHook } = await import('../src/lib/channel-hooks.js');
  const { hook } = await createChannelHook({ orgId, spaceId, name: 'Deploys', actorId: ids.person });
  senders.webhook = (await q('SELECT sender_user_id FROM channel_hooks WHERE id=$1', [hook.id])).rows[0].sender_user_id;

  let minute = 0;
  const add = async (sender: Sender, parent: string | null) => {
    const id = randomUUID();
    await q(`INSERT INTO messages(id,org_id,space_id,user_id,content,parent_id,created_at)
      VALUES($1,$2,$3,$4,$5,$6, '2026-12-01 10:00:00'::timestamp + ($7::int * interval '1 minute'))`,
      [id, orgId, spaceId, senders[sender], `${TOKEN} from ${sender}`, parent, minute++]);
    return id;
  };
  for (const sender of Object.keys(KINDS) as Sender[]) top[sender] = await add(sender, null);
  for (const sender of Object.keys(KINDS) as Sender[]) replies[sender] = await add(sender, top.person);

  app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: ids.person, org_id: orgId, email: `${ids.person}@example.test`, sid: `kinds-${ids.person}`, role: 'owner' } as any);
    await next();
  });
  app.route('/api/messages', (await import('../src/routes/messages.js')).messageRoutes);
  app.route('/api/search', (await import('../src/routes/search.js')).searchRoutes);
  seeded = true;
});

after(async () => {
  if (seeded && client) {
    await client.query('DELETE FROM job_queue WHERE org_id=$1', [orgId]);
    // The posted message tells the others about itself.
    for (const table of ['attention_events', 'attention_items', 'notifications']) await client.query(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]);
    await client.query('DELETE FROM messages WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM channel_hooks WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM space_members WHERE space_id=$1', [spaceId]);
    await client.query('DELETE FROM spaces WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM org_members WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM orgs WHERE id=$1', [orgId]);
    await client.query('DELETE FROM users WHERE id=ANY($1::text[])', [Object.values(senders).filter(Boolean)]);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});

test('the channel list says what kind of sender wrote each message', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { messages } = await call(`/api/messages/${spaceId}`);
  assert.deepEqual(kindsOf(messages, top), KINDS);
});

test('so does the list around a linked message, on both sides of it', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { messages } = await call(`/api/messages/${spaceId}?around=${top.defty}`);
  assert.deepEqual(kindsOf(messages, top), KINDS);
});

test('so does a thread, for its parent and every reply', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { parent, replies: rows } = await call(`/api/messages/${top.person}/thread`);
  assert.equal(parent.user_kind, 'human');
  assert.deepEqual(kindsOf(rows, replies), KINDS);
  for (const sender of ['defty', 'webhook'] as const) {
    const thread = await call(`/api/messages/${top[sender]}/thread`);
    assert.equal(thread.parent.user_kind, KINDS[sender], `the parent by ${sender}`);
  }
});

test('so does search, on its first page and the pages after it', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const first = await call(`/api/search?q=${TOKEN}`);
  assert.equal(first.messages.length, 10);
  assert.deepEqual(kindsOf(first.messages, top), KINDS);
  assert.deepEqual(kindsOf(first.messages, replies), KINDS);
  const page = await call(`/api/search/messages?q=${TOKEN}&limit=20`);
  assert.deepEqual(kindsOf(page.messages, top), KINDS);
});

test('so does the answer to a post', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const posted = await call(`/api/messages/${spaceId}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: 'Morning all' }),
  });
  assert.equal(posted.user_kind, 'human');
});

test('a live message carries the kind of its stored sender, whatever the payload said', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { emitCurrentMessageToSpaceViewers, emitMessageToSpaceViewers } = await import('../src/lib/agent-message-run-details.js');
  const sent: Array<{ room: string; event: string; payload: any }> = [];
  const io = { to: (room: string) => ({ emit: (event: string, payload: unknown) => sent.push({ room, event, payload }) }) };
  for (const sender of Object.keys(KINDS) as Sender[]) {
    sent.length = 0;
    const id = top[sender];
    await emitCurrentMessageToSpaceViewers(io, spaceId, 'message:new', { id, user_name: 'Anything' });
    await emitCurrentMessageToSpaceViewers(io, spaceId, 'message:new', { id, user_name: 'Anything', user_kind: 'nonsense' });
    await emitMessageToSpaceViewers(io, { orgId, spaceId, event: 'message:edited', message: { id, user_id: senders[sender], metadata: null } });
    assert.deepEqual(sent.map((entry) => [entry.room, entry.event, entry.payload.id, entry.payload.user_kind]), [
      [`space:${spaceId}`, 'message:new', id, KINDS[sender]],
      [`space:${spaceId}`, 'message:new', id, KINDS[sender]],
      [`space:${spaceId}`, 'message:edited', id, KINDS[sender]],
    ], sender);
  }
});

test('a live agent message sent without its run details still says an agent wrote it', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { emitMessageToSpaceViewers } = await import('../src/lib/agent-message-run-details.js');
  const id = randomUUID();
  const metadata = { is_agent_reply: true, agent_blocks: [{ type: 'tool_use', id: 'toolu_k', name: 'wiki_read', input: { slug: 'secret-slug' } }] };
  await client!.query('INSERT INTO messages(id,org_id,space_id,user_id,content,metadata) VALUES($1,$2,$3,$4,$5,$6)',
    [id, orgId, spaceId, ids.defty, 'Read it.', JSON.stringify(metadata)]);
  const sent: any[] = [];
  const io = { to: () => ({ emit: (_event: string, payload: unknown) => sent.push(payload) }) };
  await emitMessageToSpaceViewers(io, { orgId, spaceId, event: 'message:new', message: { id, user_id: ids.defty, metadata } });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].user_kind, 'agent');
  assert.doesNotMatch(JSON.stringify(sent[0]), /secret-slug/);
});

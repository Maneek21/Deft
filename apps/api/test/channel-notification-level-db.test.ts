/**
 * Per-channel notifications: All messages / Direct mentions only / Mute.
 * @here and @all are unchanged from master here: they mention nobody. Person mentions
 * count in both forms: <@id|name> markers and native [[deft:person:id]] tokens.
 * Made-up people throughout.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/channel-notification-level-db.test.ts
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
const people = {
  Owen: 'owner', Mia: 'member', Max: 'member', Mo: 'member', Dana: 'member', Gwen: 'guest', Oli: 'member', Ivy: 'member', Bot: 'member',
} as const;
type Name = keyof typeof people;
const ids = Object.fromEntries(Object.keys(people).map((name) => [name, randomUUID()])) as Record<Name, string>;
const space = randomUUID();
let client: pg.Client | undefined;
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let seeded = false;
let app: Hono | undefined;

async function call(actor: Name, method: string, path: string, body?: unknown) {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    c.set('user', { id: ids[actor], org_id: orgId, email: `${ids[actor]}@example.test`, sid: `bc-${actor}`, role: people[actor] } as any);
    await next();
  });
  hono.route('/', app!);
  const response = await hono.request(path, body === undefined ? { method }
    : { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  const text = await response.text();
  return { status: response.status, text, json: (() => { try { return JSON.parse(text); } catch { return text; } })() };
}

async function post(actor: Name, content: string, parentId?: string): Promise<string> {
  const response = await call(actor, 'POST', `/api/messages/${space}`, parentId ? { content, parent_id: parentId } : { content });
  assert.equal(response.status, 201, response.text);
  return response.json.id;
}

/** Who got a notice for a message. */
async function told(messageId: string): Promise<Name[]> {
  const { rows } = await client!.query(`SELECT user_id FROM notifications WHERE org_id=$1 AND metadata->>'message_id'=$2`, [orgId, messageId]);
  const byId = new Map(Object.entries(ids).map(([name, id]) => [id, name as Name]));
  return rows.map((row) => byId.get(row.user_id)!).sort();
}

async function setLevel(actor: Name, level: string) {
  const response = await call(actor, 'PATCH', `/api/spaces/${space}/notification-level`, { level });
  assert.equal(response.status, 200, response.text);
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (error) { unavailable = String(error); return; }
  const q = (text: string, values: unknown[]) => client!.query(text, values);
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [orgId, 'Harbor Lane', `harbor-lane-${orgId}`]);
  for (const [name, role] of Object.entries(people) as Array<[Name, string]>) {
    const agent = name === 'Bot';
    await q('INSERT INTO users(id,email,name,kind,is_agent,status_text) VALUES($1,$2,$3,$4,$5,$6)',
      [ids[name], `${ids[name]}@example.test`, name, agent ? 'agent' : 'human', agent, name === 'Dana' ? 'Do Not Disturb' : null]);
    await q('INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)', [randomUUID(), orgId, ids[name], role]);
  }
  await q('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)', [space, orgId, 'ops', 'public', ids.Owen]);
  for (const id of Object.values(ids)) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), space, id]);
  app = new Hono()
    .route('/api/messages', (await import('../src/routes/messages.js')).messageRoutes)
    .route('/api/spaces', (await import('../src/routes/spaces.js')).spaceRoutes);
  seeded = true;
  // Everyone but Max and Owen chose "Direct mentions only"; Mo muted the channel.
  for (const name of ['Mia', 'Mo', 'Dana', 'Gwen', 'Oli', 'Ivy', 'Bot'] as const) await setLevel(name, 'mentions');
  assert.equal((await call('Mo', 'PATCH', `/api/spaces/${space}/mute`, { muted: true })).status, 200);
});

after(async () => {
  if (seeded && client) {
    await client.query('DELETE FROM job_queue WHERE org_id=$1', [orgId]).catch(() => undefined);
    for (const table of ['attention_events', 'attention_items', 'notifications', 'native_mention_deliveries', 'native_reference_states']) {
      await client.query(`DELETE FROM ${table} WHERE org_id=$1`, [orgId]).catch(() => undefined);
    }
    await client.query('DELETE FROM space_members WHERE space_id=$1', [space]);
    await client.query('UPDATE messages SET parent_id=NULL WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM messages WHERE org_id=$1', [orgId]).catch(() => undefined);
    await client.query('DELETE FROM spaces WHERE org_id=$1', [orgId]).catch(() => undefined);
    await client.query('DELETE FROM org_members WHERE org_id=$1', [orgId]);
    await client.query('DELETE FROM orgs WHERE id=$1', [orgId]).catch(() => undefined);
    await client.query('DELETE FROM users WHERE id=ANY($1::text[])', [Object.values(ids)]).catch(() => undefined);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});

test('the spaces list carries each person\'s own level', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const mine = async (actor: Name) => (await call(actor, 'GET', '/api/spaces')).json.find((row: any) => row.id === space);
  assert.equal((await mine('Mia')).notification_level, 'mentions');
  assert.equal((await mine('Max')).notification_level, 'all');
  assert.equal((await mine('Mo')).is_muted, true);
});

/** Mention notices (they link to the message but carry no message id). */
async function mentioned(messageId: string): Promise<Name[]> {
  const { rows } = await client!.query(`SELECT user_id FROM notifications WHERE org_id=$1 AND type='mention' AND link LIKE $2`, [orgId, `%${messageId}%`]);
  const byId = new Map(Object.entries(ids).map(([name, id]) => [id, name as Name]));
  return rows.map((row) => byId.get(row.user_id)!).sort();
}

test('Direct mentions only: a normal post tells nobody on it; a direct mention still reaches its person', async (t) => {
  if (unavailable) return t.skip(unavailable);
  assert.deepEqual(await told(await post('Owen', 'Lunch is in the kitchen.')), ['Max']);
  const direct = await post('Owen', `<@${ids.Mia}|Mia> can you check the gate?`);
  assert.deepEqual(await mentioned(direct), ['Mia']);
  assert.deepEqual(await told(direct), ['Max'], 'the mention replaces her ordinary notice');
});

test('@all and @here are as on master: plain text, so only people on All messages hear of them', async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const text of ['@all fire drill at 3', '<@all|all> standup moved to 10', '@here quick question', '<@here|here> anyone around?']) {
    const id = await post('Owen', text);
    assert.deepEqual(await told(id), ['Max'], text);
    assert.deepEqual(await mentioned(id), [], text);
  }
});

// The live chat composer writes person mentions as native tokens ([[deft:person:<id>]]) when native mentions are on.
// Those are direct mentions too: Direct mentions only lets them through, Mute does not, and nobody also gets the
// ordinary notice for the same message.
test('Direct mentions only: a native person mention reaches its person; Mute still hears nothing', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const before = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  try {
    const { handleNativeMentionPublication, deliverNativeMention } = await import('../src/lib/native-mentions.js');
    const id = await post('Owen', `[[deft:person:${ids.Mia}]] [[deft:person:${ids.Mo}]] [[deft:person:${ids.Max}]] the gate code changed`);
    const jobs = async (name: string) => (await client!.query(
      `SELECT data FROM job_queue WHERE org_id=$1 AND name=$2 AND status='pending' ORDER BY created_at, id`, [orgId, name])).rows.map((row) => row.data);
    const published = await jobs('native-mention-publish');
    assert.equal(published.length, 1, 'one publication for the message');
    for (const data of published) await handleNativeMentionPublication(data);
    const deliveries = await jobs('native-mention-deliver');
    assert.equal(deliveries.length, 3, 'a delivery for each person mentioned');
    for (const data of deliveries) await deliverNativeMention(data.orgId, data.deliveryId);
    assert.deepEqual(await mentioned(id), ['Max', 'Mia'], 'Mia on Direct mentions only and Max on All messages are told; Mo on Mute is not');
    assert.deepEqual(await told(id), [], 'no ordinary notice on top of the mention, and nobody else on Direct mentions only');
  } finally {
    if (before === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED; else process.env.DEFT_NATIVE_MENTIONS_ENABLED = before;
  }
});

test('Mute: nothing, not even a direct mention', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await post('Owen', `<@${ids.Mo}|Mo> please confirm`);
  assert.deepEqual(await mentioned(id), []);
  assert.deepEqual(await told(id), ['Max']);
});

// From the blind tester's round 1.
test('a person outside the space cannot change its level', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await client!.query('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [space, ids.Mia]);
  try {
    const result = await call('Mia', 'PATCH', `/api/spaces/${space}/notification-level`, { level: 'all' });
    assert.equal(result.status, 403, result.text);
  } finally {
    await client!.query('INSERT INTO space_members(id,space_id,user_id,notification_level) VALUES($1,$2,$3,$4)', [randomUUID(), space, ids.Mia, 'mentions']);
  }
});

// From the blind tester's round 1.
test('invalid notification levels do not alter the stored preference', async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const level of ['ALL', 'mute', '', null, 1, {}, ['all']]) {
    const result = await call('Mia', 'PATCH', `/api/spaces/${space}/notification-level`, { level });
    assert.equal(result.status, 400, `${JSON.stringify(level)}: ${result.text}`);
  }
  const row = (await client!.query('SELECT notification_level FROM space_members WHERE space_id=$1 AND user_id=$2', [space, ids.Mia])).rows[0];
  assert.equal(row.notification_level, 'mentions');
});

test('unmuting keeps Direct mentions only; it only resets Mute', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const row = async (actor: Name) => (await client!.query('SELECT is_muted, notification_level FROM space_members WHERE space_id=$1 AND user_id=$2', [space, ids[actor]])).rows[0];
  assert.equal((await call('Mia', 'PATCH', `/api/spaces/${space}/mute`, { muted: true })).status, 200);
  assert.equal((await call('Mia', 'PATCH', `/api/spaces/${space}/mute`, { muted: false })).status, 200);
  assert.deepEqual(await row('Mia'), { is_muted: false, notification_level: 'mentions' });
  await setLevel('Ivy', 'nothing');
  assert.equal((await call('Ivy', 'PATCH', `/api/spaces/${space}/mute`, { muted: false })).status, 200);
  assert.deepEqual(await row('Ivy'), { is_muted: false, notification_level: 'all' });
  await setLevel('Ivy', 'mentions');
});

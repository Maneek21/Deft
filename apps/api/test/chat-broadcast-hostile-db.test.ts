/**
 * Per-channel notifications (All / Mentions only / Mute) and @all / @here.
 * Made-up people throughout.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/chat-broadcast-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { broadcastMentionRecipients } from '../src/lib/chat-broadcast.js';
import { settleMessageAlerts } from './fixtures/message-alerts.js';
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
  await settleMessageAlerts(orgId);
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
  // Everyone but Max and Owen chose "Mentions only"; Mo muted the channel.
  for (const name of ['Mia', 'Mo', 'Dana', 'Gwen', 'Oli', 'Ivy', 'Bot'] as const) await setLevel(name, 'mentions');
  assert.equal((await call('Mo', 'PATCH', `/api/spaces/${space}/mute`, { muted: true })).status, 200);
});

after(async () => {
  if (seeded && client) {
    await client.query('DELETE FROM job_queue WHERE org_id=$1', [orgId]).catch(() => undefined);
    for (const table of ['attention_events', 'attention_items', 'notifications']) {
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

test('Mentions only: a normal post tells nobody on it, @all tells everyone not muted, Do Not Disturb included', async (t) => {
  if (unavailable) return t.skip(unavailable);
  assert.deepEqual(await told(await post('Owen', 'Lunch is in the kitchen.')), ['Max']);
  const everyone = ['Dana', 'Gwen', 'Ivy', 'Max', 'Mia', 'Oli'];
  assert.deepEqual(await told(await post('Owen', '@all fire drill at 3')), everyone);
  assert.deepEqual(await told(await post('Owen', '<@all|all> standup moved to 10')), everyone);
  assert.deepEqual(await told(await post('Owen', '<p>Ping <@channel|channel></p>')), everyone);
});

test('@all in code, in an address or in a thread reply is plain text', async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const text of ['type `@all` to ping everyone', 'write to ops@all.example', '<pre><code>@all</code></pre>']) {
    assert.deepEqual(await told(await post('Owen', text)), ['Max'], text);
  }
  const parent = await post('Owen', 'Thread for the drill');
  assert.deepEqual(await told(await post('Owen', '@all see above', parent)), [], 'a thread reply never broadcasts');
});

test('a guest\'s or an agent\'s @all is plain text', async (t) => {
  if (unavailable) return t.skip(unavailable);
  assert.deepEqual(await told(await post('Gwen', '@all can someone help?')), ['Max', 'Owen']);
  assert.deepEqual(await told(await post('Bot', '@all build finished')), ['Max', 'Owen']);
});

test('@here reaches only people online now; nobody idle or offline', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const status = (_org: string, userId: string) => (userId === ids.Oli || userId === ids.Mo ? 'online' : userId === ids.Ivy ? 'idle' : 'offline');
  const reached = await broadcastMentionRecipients(orgId, space, ids.Owen, '@here quick question', status);
  assert.deepEqual([...reached].sort(), [ids.Mo, ids.Oli].sort());
  // Through the route nobody has a live socket, so @here promotes nobody, and Mo stays muted regardless.
  assert.deepEqual(await told(await post('Owen', '@here quick question')), ['Max']);
  assert.equal((await broadcastMentionRecipients(orgId, space, ids.Gwen, '@here hi', status)).size, 0);
});

test('unmuting keeps Mentions only; it only resets Mute', async (t) => {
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

// Hostile cases: isolated fabricated fixtures from the baseline above.
test('inactive space member is not promoted by @all', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await client!.query('UPDATE org_members SET is_active=false WHERE org_id=$1 AND user_id=$2', [orgId, ids.Mia]);
  try {
    assert.deepEqual(await told(await post('Owen', '@all active humans only')), ['Dana', 'Gwen', 'Ivy', 'Max', 'Oli']);
  } finally {
    await client!.query('UPDATE org_members SET is_active=true WHERE org_id=$1 AND user_id=$2', [orgId, ids.Mia]);
  }
});

test('person outside the space cannot change its level and receives no broadcast', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await client!.query('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [space, ids.Mia]);
  try {
    const result = await call('Mia', 'PATCH', `/api/spaces/${space}/notification-level`, {level:'all'});
    assert.equal(result.status, 403, result.text);
    assert.equal((await broadcastMentionRecipients(orgId, space, ids.Owen, '@all')).has(ids.Mia), false);
  } finally {
    await client!.query('INSERT INTO space_members(id,space_id,user_id,notification_level) VALUES($1,$2,$3,$4)', [randomUUID(), space, ids.Mia, 'mentions']);
  }
});

test('member without active membership in this org is not promoted', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await client!.query('DELETE FROM org_members WHERE org_id=$1 AND user_id=$2', [orgId, ids.Mia]);
  try {
    assert.equal((await broadcastMentionRecipients(orgId, space, ids.Owen, '@all')).has(ids.Mia), false);
  } finally {
    await client!.query('INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)', [randomUUID(), orgId, ids.Mia, 'member']);
  }
});

test('invalid notification levels do not alter the stored preference', async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const level of ['ALL', 'mute', '', null, 1, {}, ['all']]) {
    const result = await call('Mia', 'PATCH', `/api/spaces/${space}/notification-level`, {level});
    assert.equal(result.status, 400, `${JSON.stringify(level)}: ${result.text}`);
  }
  const row = (await client!.query('SELECT notification_level FROM space_members WHERE space_id=$1 AND user_id=$2', [space, ids.Mia])).rows[0];
  assert.equal(row.notification_level, 'mentions');
});

test('explicit person plus repeated broadcast gets exactly one notification', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await post('Owen', `<@${ids.Mia}|Mia> @all <@all|All> @channel`);
  const { rows } = await client!.query(`SELECT id FROM notifications WHERE org_id=$1 AND user_id=$2 AND (metadata->>'message_id'=$3 OR link LIKE $4)`, [orgId, ids.Mia, id, `%${id}%`]);
  assert.equal(rows.length, 1);
});

test('ordinary members and admins can broadcast, inactive senders cannot', async (t) => {
  if (unavailable) return t.skip(unavailable);
  assert.equal((await broadcastMentionRecipients(orgId, space, ids.Mia, '@all')).has(ids.Owen), true);
  await client!.query('UPDATE org_members SET role=$3 WHERE org_id=$1 AND user_id=$2', [orgId, ids.Mia, 'admin']);
  try {
    assert.equal((await broadcastMentionRecipients(orgId, space, ids.Mia, '@all')).has(ids.Owen), true);
    await client!.query('UPDATE org_members SET is_active=false WHERE org_id=$1 AND user_id=$2', [orgId, ids.Mia]);
    assert.equal((await broadcastMentionRecipients(orgId, space, ids.Mia, '@all')).size, 0);
  } finally {
    await client!.query('UPDATE org_members SET role=$3,is_active=true WHERE org_id=$1 AND user_id=$2', [orgId, ids.Mia, 'member']);
  }
});

test('mute suppresses an explicit mention combined with broadcast', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await post('Owen', `<@${ids.Mo}|Mo> @all`);
  const { rows } = await client!.query(`SELECT id FROM notifications WHERE org_id=$1 AND user_id=$2 AND (metadata->>'message_id'=$3 OR link LIKE $4)`, [orgId, ids.Mo, id, `%${id}%`]);
  assert.equal(rows.length, 0);
});

for (const [label, content] of [
  ['unterminated fence', '```js\n@all'],
  ['unterminated HTML', '<pre><code>@all'],
  ['nested HTML', '<pre><pre>example</pre> @all</pre>'],
  ['multiline inline code', '`example\n@all`'],
]) {
  test(`HTTP code broadcast is plain text: ${label}`, async (t) => {
    if (unavailable) return t.skip(unavailable);
    assert.deepEqual(await told(await post('Owen', content!)), ['Max'], String(content));
  });
}

test('DM broadcasts honor mentions-only and mute; Do Not Disturb keeps the Inbox item', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await client!.query('UPDATE spaces SET type=$2 WHERE id=$1', [space, 'group_dm']);
  try {
    assert.deepEqual(await told(await post('Owen', '@all DM ping')), ['Dana', 'Gwen', 'Ivy', 'Max', 'Mia', 'Oli']);
  } finally {
    await client!.query('UPDATE spaces SET type=$2 WHERE id=$1', [space, 'public']);
  }
});

test('mixed @here and @channel reaches offline members once', async (t) => {
  if (unavailable) return t.skip(unavailable);
  assert.deepEqual(await told(await post('Owen', '@here @channel @ALL')), ['Dana', 'Gwen', 'Ivy', 'Max', 'Mia', 'Oli']);
});

test('cross-org broadcaster cannot promote anyone in this space', async (t) => {
  if (unavailable) return t.skip(unavailable);
  assert.equal((await broadcastMentionRecipients(randomUUID(), space, ids.Owen, '@all')).size, 0);
});

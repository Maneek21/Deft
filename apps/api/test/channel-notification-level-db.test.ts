/**
 * Per-channel notifications: All messages / Mentions only / Mute.
 * @all, @here and @channel reach Mentions only (release 167). Person mentions count in
 * both forms: <@id|name> markers and native [[deft:person:id]] tokens.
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
import { broadcastMentionRecipients } from '../src/lib/chat-broadcast.js';
import { notificationToAttentionDraft } from '../src/lib/attention.js';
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

test('Mentions only: a normal post tells nobody on it; a direct mention still reaches its person', async (t) => {
  if (unavailable) return t.skip(unavailable);
  assert.deepEqual(await told(await post('Owen', 'Lunch is in the kitchen.')), ['Max']);
  const direct = await post('Owen', `<@${ids.Mia}|Mia> can you check the gate?`);
  assert.deepEqual(await mentioned(direct), ['Mia']);
  assert.deepEqual(await told(direct), ['Max'], 'the mention replaces her ordinary notice');
});

test('Mentions only: @all, its token and @channel tell everyone not muted, Do Not Disturb included', async (t) => {
  if (unavailable) return t.skip(unavailable);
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

// The live chat composer writes person mentions as native tokens ([[deft:person:<id>]]) when native mentions are on.
// Those are direct mentions too: Mentions only lets them through, and nobody also gets the ordinary notice for
// the same message. A personal tag reaches the Inbox even in a muted room (#855), as in Slack; an @all does not.
test('Mentions only: a native person mention reaches its person; Mute still gets a personal tag, as in #855', async (t) => {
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
    assert.deepEqual(await mentioned(id), ['Max', 'Mia', 'Mo'], 'Mia on Mentions only, Max on All messages and Mo on Mute are each told of their tag');
    assert.deepEqual(await told(id), [], 'no ordinary notice on top of the mention, and nobody else on Mentions only');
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

test('a group whose handle is here, all or channel is never reached through the broadcast word', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const groups = ['here', 'all', 'channel'].map((handle) => ({ handle, id: randomUUID() }));
  try {
    for (const { handle, id } of groups) {
      await client!.query('INSERT INTO user_groups(id,org_id,name,handle,created_by) VALUES($1,$2,$3,$4,$5)', [id, orgId, `Group ${handle}`, handle, ids.Owen]);
      await client!.query('INSERT INTO user_group_members(id,group_id,user_id) VALUES($1,$2,$3)', [randomUUID(), id, ids.Ivy]);
    }
    // Ivy is on Mentions only and offline: @here gives her nothing, and no group turns it into a mention of her.
    const id = await post('Owen', '@here quick question');
    const { rows } = await client!.query('SELECT id FROM notifications WHERE org_id=$1 AND user_id=$2 AND link LIKE $3', [orgId, ids.Ivy, `%${id}%`]);
    assert.equal(rows.length, 0);
  } finally {
    await client!.query('DELETE FROM user_group_members WHERE group_id=ANY($1::text[])', [groups.map((g) => g.id)]);
    await client!.query('DELETE FROM user_groups WHERE id=ANY($1::text[])', [groups.map((g) => g.id)]);
  }
});

test('an @all notice is a mention: it lands in Needs you, and a person also mentioned by name gets one notice', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const notices = async (messageId: string) => (await client!.query(
    `SELECT * FROM notifications WHERE org_id=$1 AND (metadata->>'message_id'=$2 OR link LIKE $3)`, [orgId, messageId, `%${messageId}%`])).rows;
  const drill = await notices(await post('Owen', '@all fire drill at 3'));
  assert.deepEqual(drill.map((row) => row.type), ['mention', 'mention', 'mention', 'mention', 'mention', 'mention']);
  for (const row of drill) assert.equal(notificationToAttentionDraft(row as any).lane, 'needs_you', row.user_id);
  const lunch = await notices(await post('Owen', 'Lunch is in the kitchen.'));
  assert.deepEqual(lunch.map((row) => row.type), ['message'], 'an ordinary post is still a message notice');
  assert.equal(notificationToAttentionDraft(lunch[0] as any).lane, 'updates');
  const both = await notices(await post('Owen', `<@${ids.Mia}|Mia> and @all, please read`));
  assert.deepEqual(both.filter((row) => row.user_id === ids.Mia).map((row) => row.type), ['mention'], 'one notice for Mia');
  assert.equal(both.length, 6);
});

/** Runs `fn` while `name` watches the keyword "drill", then restores their saved preferences. */
async function watchingDrill(name: Name, fn: () => Promise<void>) {
  const saved = (await client!.query('SELECT notification_preferences FROM users WHERE id=$1', [ids[name]])).rows[0];
  assert.ok(saved, `${name} exists`);
  await client!.query(`UPDATE users SET notification_preferences = coalesce(notification_preferences, '{}'::jsonb)
    || '{"keywords":["drill"]}'::jsonb WHERE id=$1`, [ids[name]]);
  try {
    await fn();
  } finally {
    await client!.query('UPDATE users SET notification_preferences=$2 WHERE id=$1', [ids[name], saved.notification_preferences]);
  }
}
async function noticesFor(name: Name, messageId: string) {
  return (await client!.query(`SELECT type, title, metadata FROM notifications WHERE org_id=$1 AND user_id=$2
    AND (metadata->>'message_id'=$3 OR link LIKE $4)`, [orgId, ids[name], messageId, `%${messageId}%`])).rows;
}

// Through the route nobody has a live socket, so @here would reach nobody; @all takes the same broadcast path.
test('an @all that matches a keyword: the watcher gets one notice, the keyword alert (a mention), and no room notice', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await watchingDrill('Max', async () => {
    const rows = await noticesFor('Max', await post('Owen', '@all drill practice at 4'));
    assert.equal(rows.length, 1, 'exactly one notice for Max');
    assert.equal(rows[0].type, 'mention');
    assert.equal(rows[0].metadata?.keyword_alert, true, 'the keyword alert');
    assert.equal(rows[0].title, 'Owen said "drill" in #ops');
  });
});

test('on Do Not Disturb, an @all that matches a keyword still leaves one Inbox item, the keyword alert', async (t) => {
  if (unavailable) return t.skip(unavailable);
  // Dana is on Do Not Disturb and on Mentions only: the @all alone reaches her Inbox too; with the keyword she
  // still gets one notice, the keyword alert.
  await watchingDrill('Dana', async () => {
    const rows = await noticesFor('Dana', await post('Owen', '@all drill practice at 5'));
    assert.equal(rows.length, 1, 'exactly one Inbox item for Dana');
    assert.equal(rows[0].type, 'mention');
    assert.equal(rows[0].metadata?.keyword_alert, true, 'the keyword alert');
  });
});

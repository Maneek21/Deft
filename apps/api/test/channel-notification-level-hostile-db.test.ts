/** CI/disposable Postgres only. No browser or external services. All people are fictional. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { settleMessageAlerts } from './fixtures/message-alerts.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const org = randomUUID();
const foreignOrg = randomUUID();
const actors = { fern: randomUUID(), moss: randomUUID(), reed: randomUUID() };
type Actor = keyof typeof actors;
const spaceIds: string[] = [];
let client: pg.Client | undefined;
let app: Hono;
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let seeded = false;

async function call(actor: Actor, method: string, path: string, body?: unknown, activeOrg = org, raw = false) {
  const request = new Hono();
  request.use('*', async (c, next) => {
    c.set('user', { id: actors[actor], org_id: activeOrg, email: `${actors[actor]}@example.test`, role: 'owner', sid: 'hostile-test' } as any);
    await next();
  });
  request.route('/', app);
  const response = await request.request(path, {
    method,
    ...(body === undefined ? {} : { body: raw ? String(body) : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
  const text = await response.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: response.status, text, json };
}

async function space(type = 'public', activeOrg = org, members: Actor[] = ['fern', 'moss']) {
  const id = randomUUID();
  await client!.query('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)',
    [id, activeOrg, `cedar-${id}`, type, actors.fern]);
  spaceIds.push(id);
  for (const member of members) {
    await client!.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), id, actors[member]]);
  }
  return id;
}

async function preference(id: string, actor: Actor) {
  return (await client!.query('SELECT notification_level,is_muted FROM space_members WHERE space_id=$1 AND user_id=$2', [id, actors[actor]])).rows[0];
}

async function patch(id: string, actor: Actor, body: unknown, endpoint = 'notification-level') {
  const result = await call(actor, 'PATCH', `/api/spaces/${id}/${endpoint}`, body);
  assert.equal(result.status, 200, result.text);
}

async function listed(id: string, actor: Actor, activeOrg = org) {
  const result = await call(actor, 'GET', '/api/spaces', undefined, activeOrg);
  assert.equal(result.status, 200, result.text);
  assert.ok(Array.isArray(result.json), result.text);
  return result.json.find((row: any) => row.id === id);
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (error) { unavailable = String(error); return; }
  // Mark before seeding, so partial fixture failures are also cleaned up.
  seeded = true;
  for (const id of [org, foreignOrg]) {
    await client.query('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [id, 'Cedar Observatory', `cedar-hostile-${id}`]);
  }
  for (const [name, id] of Object.entries(actors)) {
    await client.query('INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,$4,$5)', [id, `${id}@example.test`, `Fictional ${name}`, 'human', false]);
    for (const activeOrg of [org, foreignOrg]) {
      await client.query('INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)', [randomUUID(), activeOrg, id, 'owner']);
    }
  }
  app = new Hono()
    .route('/api/spaces', (await import('../src/routes/spaces.js')).spaceRoutes)
    .route('/api/messages', (await import('../src/routes/messages.js')).messageRoutes);
});

after(async () => {
  if (seeded && client) {
    for (const table of ['job_queue', 'attention_events', 'attention_items', 'notifications']) {
      await client.query(`DELETE FROM ${table} WHERE org_id=ANY($1::text[])`, [[org, foreignOrg]]).catch(() => undefined);
    }
    await client.query('UPDATE messages SET parent_id=NULL WHERE org_id=ANY($1::text[])', [[org, foreignOrg]]).catch(() => undefined);
    await client.query('DELETE FROM messages WHERE org_id=ANY($1::text[])', [[org, foreignOrg]]).catch(() => undefined);
    await client.query('DELETE FROM space_members WHERE space_id=ANY($1::text[])', [spaceIds]);
    await client.query('DELETE FROM spaces WHERE org_id=ANY($1::text[])', [[org, foreignOrg]]);
    await client.query('DELETE FROM org_members WHERE org_id=ANY($1::text[])', [[org, foreignOrg]]);
    await client.query('DELETE FROM orgs WHERE id=ANY($1::text[])', [[org, foreignOrg]]);
    await client.query('DELETE FROM users WHERE id=ANY($1::text[])', [Object.values(actors)]);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});

test('R1/R4: all three levels round-trip independently for both members in channels, DMs and group DMs', async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const type of ['public', 'private', 'dm', 'group_dm']) {
    const id = await space(type);
    for (const level of ['all', 'mentions', 'nothing', 'mentions', 'all']) {
      const other = await preference(id, 'moss');
      await patch(id, 'fern', { level, user_id: actors.moss, is_muted: level !== 'nothing' });
      assert.deepEqual(await preference(id, 'fern'), { notification_level: level, is_muted: level === 'nothing' }, `${type}: stores both fields coherently`);
      assert.deepEqual(await preference(id, 'moss'), other, `${type}: extra target fields cannot change the other member`);
      const read = await listed(id, 'fern');
      assert.deepEqual([read.notification_level, read.is_muted], [level, level === 'nothing'], `${type}: a new GET carries the persisted preference`);
      const peer = await listed(id, 'moss');
      assert.deepEqual([peer.notification_level, peer.is_muted], [other.notification_level, other.is_muted], `${type}: GET is personal`);
    }
  }
});

test('R4: malformed JSON shapes and near-miss levels are client errors and never change either preference field', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await space();
  await patch(id, 'fern', { level: 'nothing' });
  const invalid = [null, [], {}, 'mentions', { level: null }, { level: true }, { level: ['all'] },
    { level: 'All' }, { level: 'all ' }, { level: ' mentions' }, { level: 'mute' }, { level: 'NOTHING' }, { level: 0 }];
  for (const body of invalid) {
    const result = await call('fern', 'PATCH', `/api/spaces/${id}/notification-level`, body);
    assert.equal(result.status, 400, `${JSON.stringify(body)} must be rejected as invalid input: ${result.text}`);
    assert.equal(typeof result.json.error, 'string');
    assert.equal(typeof result.json.code, 'string');
    assert.deepEqual(await preference(id, 'fern'), { notification_level: 'nothing', is_muted: true });
  }
  const malformed = await call('fern', 'PATCH', `/api/spaces/${id}/notification-level`, '{"level":', org, true);
  assert.equal(malformed.status, 400, 'unparseable JSON is also a client validation error');
  assert.deepEqual(await preference(id, 'fern'), { notification_level: 'nothing', is_muted: true });
});

// Review r9: /mute takes { muted: true | false } only; anything else is the client's error and changes nothing.
test('R9: /mute rejects a body that is not { muted: boolean } and leaves both preference fields alone', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await space();
  await patch(id, 'fern', { level: 'mentions' });
  for (const body of [null, [], {}, true, { muted: 'false' }, { muted: 'true' }, { muted: 1 }, { muted: 0 }, { muted: null }]) {
    const result = await call('fern', 'PATCH', `/api/spaces/${id}/mute`, body);
    assert.equal(result.status, 400, `${JSON.stringify(body)} must be rejected as invalid input: ${result.text}`);
    assert.equal(typeof result.json.error, 'string');
    assert.equal(typeof result.json.code, 'string');
    assert.deepEqual(await preference(id, 'fern'), { notification_level: 'mentions', is_muted: false });
  }
  const malformed = await call('fern', 'PATCH', `/api/spaces/${id}/mute`, '{"muted":', org, true);
  assert.equal(malformed.status, 400, 'unparseable JSON is also a client validation error');
  assert.deepEqual(await preference(id, 'fern'), { notification_level: 'mentions', is_muted: false });
  const muted = await call('fern', 'PATCH', `/api/spaces/${id}/mute`, { muted: true });
  assert.equal(muted.status, 200, muted.text);
  assert.deepEqual(await preference(id, 'fern'), { notification_level: 'mentions', is_muted: true });
});

test('R1/R4/R5: even an org owner cannot write a nonmember channel or a space outside the active org', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const local = await space('public');
  const remote = await space('dm', foreignOrg);
  for (const [id, actor] of [[local, 'reed'], [remote, 'fern']] as const) {
    const before = await preference(id, 'fern');
    for (const [endpoint, body] of [['notification-level', { level: 'nothing' }], ['mute', { muted: true }]] as const) {
      const result = await call(actor, 'PATCH', `/api/spaces/${id}/${endpoint}`, body);
      assert.equal(result.status, 403, `${endpoint}: ${result.text}`);
      assert.deepEqual(await preference(id, 'fern'), before, 'a refused request changes nobody');
    }
  }
  assert.equal(await listed(local, 'reed'), undefined, 'a public nonmember channel is absent from the joined list');
  assert.equal(await listed(remote, 'fern'), undefined, 'an actual membership in another org does not leak into this list');
  assert.ok(await listed(remote, 'fern', foreignOrg), 'the same person can read their preference in the correct active org');
});

test('R5: legacy mute/unmute preserves mentions, resets nothing to all, and never changes another member', async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const type of ['public', 'dm']) {
    const id = await space(type);
    await patch(id, 'moss', { level: 'nothing' });
    for (const level of ['all', 'mentions', 'nothing']) {
      await patch(id, 'fern', { level });
      await patch(id, 'fern', { muted: true }, 'mute');
      assert.deepEqual(await preference(id, 'fern'), { notification_level: level, is_muted: true });
      const muted = await listed(id, 'fern');
      assert.equal(muted.is_muted, true, `${type}: legacy mute is visible after reload`);
      await patch(id, 'fern', { muted: false }, 'mute');
      const expected = { notification_level: level === 'nothing' ? 'all' : level, is_muted: false };
      assert.deepEqual(await preference(id, 'fern'), expected);
      const unmuted = await listed(id, 'fern');
      assert.deepEqual([unmuted.notification_level, unmuted.is_muted], [expected.notification_level, false]);
      assert.deepEqual(await preference(id, 'moss'), { notification_level: 'nothing', is_muted: true });
    }
  }
});

test('R1/R4: changing one channel leaves this member\'s other channel preference intact', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const a = await space();
  const b = await space('dm');
  await patch(a, 'fern', { level: 'nothing' });
  await patch(b, 'fern', { level: 'mentions' });
  await patch(a, 'fern', { level: 'all' });
  assert.deepEqual(await preference(b, 'fern'), { notification_level: 'mentions', is_muted: false });
  const row = await listed(b, 'fern');
  assert.deepEqual([row.notification_level, row.is_muted], ['mentions', false]);
});

test('R5: selecting nothing suppresses ordinary messages, direct mentions and thread replies in channels and DMs', async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const type of ['public', 'dm']) {
    const id = await space(type);
    const parent = await call('fern', 'POST', `/api/messages/${id}`, { content: 'Fictional observatory log entry.' });
    assert.equal(parent.status, 201, parent.text);
    await settleMessageAlerts(org);
    await patch(id, 'fern', { level: 'nothing' });
    const posts = [
      { content: 'Fictional ordinary follow-up.' },
      { content: `<@${actors.fern}|Fern> fictional direct mention.` },
      { content: 'Fictional thread follow-up.', parent_id: parent.json.id },
    ];
    for (const body of posts) {
      // Exclude notices generated by the initial all-messages parent.
      await client!.query('DELETE FROM notifications WHERE org_id=$1 AND user_id=$2', [org, actors.fern]);
      const result = await call('moss', 'POST', `/api/messages/${id}`, body);
      assert.equal(result.status, 201, result.text);
      await settleMessageAlerts(org);
      const count = await client!.query('SELECT count(*)::int AS n FROM notifications WHERE org_id=$1 AND user_id=$2', [org, actors.fern]);
      assert.equal(count.rows[0].n, 0, `${type}: nothing suppresses ${body.parent_id ? 'a reply to the muted member' : body.content}`);
    }
    // Positive control: the same route must deliver after unmuting.
    await patch(id, 'fern', { muted: false }, 'mute');
    const audible = await call('moss', 'POST', `/api/messages/${id}`, { content: `<@${actors.fern}|Fern> fictional audible mention.` });
    assert.equal(audible.status, 201, audible.text);
    await settleMessageAlerts(org);
    const count = await client!.query('SELECT count(*)::int AS n FROM notifications WHERE org_id=$1 AND user_id=$2', [org, actors.fern]);
    assert.ok(count.rows[0].n > 0, 'positive control: unmuting restores delivery');
  }
});

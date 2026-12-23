/**
 * Blind tester (#769 + #776): per-channel alert levels and @all / @here / @channel, judged by the spec only.
 * CI/disposable Postgres only (skips without DEFT_TEST_DATABASE_URL). No browser or external services.
 * All people are made up. Every row created here is removed in after().
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { settleMessageAlerts } from './fixtures/message-alerts.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const orgId = randomUUID();
const otherOrgId = randomUUID();
// Ada sends. Bea: Mentions only. Cy: All messages. Dee: Mute (level). Eli: a guest on Mentions only. Fay: Mentions
// only on Do Not Disturb. Gus: an agent on Mentions only. Hal: Mentions only, then /mute.
const people = {
  Ada: 'owner', Bea: 'member', Cy: 'member', Dee: 'member', Eli: 'guest', Fay: 'member', Gus: 'member', Hal: 'member',
} as const;
type Name = keyof typeof people;
const ids = Object.fromEntries(Object.keys(people).map((name) => [name, randomUUID()])) as Record<Name, string>;
const channel = randomUUID();
const spaceIds: string[] = [channel];
let client: pg.Client | undefined;
let app: Hono | undefined;
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let seeded = false;

async function call(actor: Name, method: string, path: string, body?: unknown, raw = false, activeOrg = orgId) {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    c.set('user', { id: ids[actor], org_id: activeOrg, email: `${ids[actor]}@example.test`, sid: `blind-${actor}`, role: people[actor] } as any);
    await next();
  });
  hono.route('/', app!);
  const response = await hono.request(path, body === undefined ? { method }
    : { method, body: raw ? String(body) : JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  const text = await response.text();
  return { status: response.status, text, json: (() => { try { return JSON.parse(text); } catch { return text; } })() };
}

async function post(actor: Name, content: string, space = channel): Promise<string> {
  const response = await call(actor, 'POST', `/api/messages/${space}`, { content });
  assert.equal(response.status, 201, response.text);
  await settleMessageAlerts(orgId);
  return response.json.id;
}

/** Every notice made for a message, by person: [name, type]. A direct mention carries the message only in its link. */
async function notices(messageId: string): Promise<Array<[Name, string]>> {
  const { rows } = await client!.query(
    `SELECT user_id, type FROM notifications WHERE org_id=$1 AND (metadata->>'message_id'=$2 OR link LIKE $3)`,
    [orgId, messageId, `%${messageId}%`]);
  const byId = new Map(Object.entries(ids).map(([name, id]) => [id, name as Name]));
  return rows.map((row) => [byId.get(row.user_id)!, row.type] as [Name, string]).sort((a, b) => a[0].localeCompare(b[0]));
}
const told = async (messageId: string) => (await notices(messageId)).map(([name]) => name);

async function preference(actor: Name, space = channel) {
  return (await client!.query('SELECT notification_level, is_muted FROM space_members WHERE space_id=$1 AND user_id=$2', [space, ids[actor]])).rows[0];
}

async function setLevel(actor: Name, level: string, space = channel) {
  const response = await call(actor, 'PATCH', `/api/spaces/${space}/notification-level`, { level });
  assert.equal(response.status, 200, response.text);
}

async function newSpace(type: string, members: Name[], org = orgId) {
  const id = randomUUID();
  await client!.query('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)', [id, org, `blind-${id}`, type, ids.Ada]);
  spaceIds.push(id);
  for (const name of members) await client!.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), id, ids[name]]);
  return id;
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (error) { unavailable = String(error); return; }
  seeded = true; // before seeding, so a partial fixture is still cleaned up
  const q = (text: string, values: unknown[]) => client!.query(text, values);
  for (const org of [orgId, otherOrgId]) await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [org, 'Juniper Yard', `juniper-blind-${org}`]);
  for (const [name, role] of Object.entries(people) as Array<[Name, string]>) {
    const agent = name === 'Gus';
    await q('INSERT INTO users(id,email,name,kind,is_agent,status_text) VALUES($1,$2,$3,$4,$5,$6)',
      [ids[name], `${ids[name]}@example.test`, `Fictional ${name}`, agent ? 'agent' : 'human', agent, name === 'Fay' ? 'Do Not Disturb' : null]);
    await q('INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)', [randomUUID(), orgId, ids[name], role]);
  }
  await q('INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)', [randomUUID(), otherOrgId, ids.Bea, 'owner']);
  await q('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)', [channel, orgId, 'yard', 'public', ids.Ada]);
  for (const id of Object.values(ids)) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), channel, id]);
  app = new Hono()
    .route('/api/messages', (await import('../src/routes/messages.js')).messageRoutes)
    .route('/api/spaces', (await import('../src/routes/spaces.js')).spaceRoutes);
  for (const name of ['Bea', 'Eli', 'Fay', 'Gus', 'Hal'] as const) await setLevel(name, 'mentions');
  await setLevel('Dee', 'nothing');
  assert.equal((await call('Hal', 'PATCH', `/api/spaces/${channel}/mute`, { muted: true })).status, 200);
});

after(async () => {
  if (seeded && client) {
    const orgs = [orgId, otherOrgId];
    for (const table of ['job_queue', 'attention_events', 'attention_items', 'notifications']) {
      await client.query(`DELETE FROM ${table} WHERE org_id=ANY($1::text[])`, [orgs]).catch(() => undefined);
    }
    await client.query('UPDATE messages SET parent_id=NULL WHERE org_id=ANY($1::text[])', [orgs]).catch(() => undefined);
    await client.query('DELETE FROM messages WHERE org_id=ANY($1::text[])', [orgs]).catch(() => undefined);
    await client.query('DELETE FROM space_members WHERE space_id=ANY($1::text[])', [spaceIds]).catch(() => undefined);
    await client.query('DELETE FROM spaces WHERE org_id=ANY($1::text[])', [orgs]).catch(() => undefined);
    await client.query('DELETE FROM org_members WHERE org_id=ANY($1::text[])', [orgs]).catch(() => undefined);
    await client.query('DELETE FROM orgs WHERE id=ANY($1::text[])', [orgs]).catch(() => undefined);
    await client.query('DELETE FROM users WHERE id=ANY($1::text[])', [Object.values(ids)]).catch(() => undefined);
  }
  await client?.end().catch(() => undefined);
  await closeDb();
});

test('blind: GET /api/spaces carries each person\'s own level and mute', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const mine = async (actor: Name) => {
    const rows = (await call(actor, 'GET', '/api/spaces')).json;
    assert.ok(Array.isArray(rows));
    const row = rows.find((r: any) => r.id === channel);
    return [row.notification_level, row.is_muted];
  };
  assert.deepEqual(await mine('Bea'), ['mentions', false]);
  assert.deepEqual(await mine('Cy'), ['all', false]);
  assert.deepEqual(await mine('Dee'), ['nothing', true]);
  // Recorded, not asserted: the spec says is_muted is true exactly for "nothing", and also that unmuting keeps
  // Mentions only. /mute keeps the level, so Hal reads as Mentions only and muted.
  console.log(`# observe Hal after /mute: ${JSON.stringify(await mine('Hal'))}`);
});

test('blind: hostile bodies are a 400 { error, code } and change nothing', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const before = await preference('Bea');
  const levelBodies: unknown[] = [
    { level: 'mentions'.repeat(50_000) }, { level: { level: 'all' } }, { level: 'all\u0000' }, { level: 'ａｌｌ' },
    { level: 'mentions\n' }, { Level: 'all' }, { levels: 'all' }, [{ level: 'all' }], { level: undefined }, 42,
  ];
  for (const body of levelBodies) {
    const result = await call('Bea', 'PATCH', `/api/spaces/${channel}/notification-level`, body);
    assert.equal(result.status, 400, `${JSON.stringify(body)?.slice(0, 60)}: ${result.text}`);
    assert.equal(typeof result.json.error, 'string');
    assert.equal(typeof result.json.code, 'string');
    assert.deepEqual(await preference('Bea'), before);
  }
  for (const raw of ['', 'level=all', '{"level":"all"', '{"level":"all"}}', '\u0000']) {
    const result = await call('Bea', 'PATCH', `/api/spaces/${channel}/notification-level`, raw, true);
    assert.equal(result.status, 400, `${JSON.stringify(raw)}: ${result.text}`);
    assert.deepEqual(await preference('Bea'), before);
  }
  const polluted = await call('Bea', 'PATCH', `/api/spaces/${channel}/notification-level`, '{"__proto__":{"level":"all"}}', true);
  assert.equal(polluted.status, 400, polluted.text);
  assert.equal(({} as any).level, undefined, 'no prototype pollution');
  for (const body of [{ muted: 'false' }, { muted: [true] }, { muted: { muted: true } }, { mute: true }, 'true', { muted: 'yes' }]) {
    const result = await call('Bea', 'PATCH', `/api/spaces/${channel}/mute`, body);
    assert.equal(result.status, 400, `${JSON.stringify(body)}: ${result.text}`);
    assert.equal(typeof result.json.code, 'string');
    assert.deepEqual(await preference('Bea'), before);
  }
  assert.deepEqual(before, { notification_level: 'mentions', is_muted: false });
  // Recorded, not asserted: the spec says the endpoint takes exactly { level }. An extra key is tried on a throwaway
  // space so nothing else depends on its result.
  const scratch = await newSpace('public', ['Bea', 'Cy']);
  const extra = await call('Bea', 'PATCH', `/api/spaces/${scratch}/notification-level`, { level: 'mentions', extra: 1 });
  console.log(`# observe {level:'mentions', extra:1} -> ${extra.status} ${extra.text}; stored ${JSON.stringify(await preference('Bea', scratch))}`);
  const extraMute = await call('Bea', 'PATCH', `/api/spaces/${scratch}/mute`, { muted: true, user_id: ids.Cy });
  console.log(`# observe {muted:true, user_id:<Cy>} -> ${extraMute.status}; Cy stored ${JSON.stringify(await preference('Cy', scratch))}`);
  assert.deepEqual(await preference('Cy', scratch), { notification_level: 'all', is_muted: false }, 'never another person\'s level');
});

test('blind: only a member, in the active org, changes only their own level', async (t) => {
  if (unavailable) return t.skip(unavailable);
  // A DM between Bea and Cy; Ada (an owner) is not in it.
  const dm = await newSpace('dm', ['Bea', 'Cy']);
  for (const [endpoint, body] of [['notification-level', { level: 'nothing' }], ['mute', { muted: true }]] as const) {
    const result = await call('Ada', 'PATCH', `/api/spaces/${dm}/${endpoint}`, body);
    assert.equal(result.status, 403, result.text);
    assert.equal(typeof result.json.code, 'string');
  }
  assert.deepEqual(await preference('Bea', dm), { notification_level: 'all', is_muted: false });
  assert.deepEqual(await preference('Cy', dm), { notification_level: 'all', is_muted: false });
  // A space Bea left: the membership row is gone.
  const left = await newSpace('public', ['Bea', 'Cy']);
  await client!.query('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [left, ids.Bea]);
  assert.equal((await call('Bea', 'PATCH', `/api/spaces/${left}/notification-level`, { level: 'nothing' })).status, 403);
  assert.equal((await call('Bea', 'PATCH', `/api/spaces/${left}/mute`, { muted: true })).status, 403);
  assert.equal((await client!.query('SELECT count(*)::int AS n FROM space_members WHERE space_id=$1 AND user_id=$2', [left, ids.Bea])).rows[0].n, 0, 'no row is made');
  // Bea is a real member of a space in another org; with this org active she cannot reach it, and an unknown id is refused.
  const foreign = await newSpace('public', ['Bea'], otherOrgId);
  assert.equal((await call('Bea', 'PATCH', `/api/spaces/${foreign}/notification-level`, { level: 'nothing' })).status, 403);
  assert.deepEqual(await preference('Bea', foreign), { notification_level: 'all', is_muted: false });
  assert.equal((await call('Bea', 'PATCH', `/api/spaces/${randomUUID()}/notification-level`, { level: 'all' })).status, 403);
  const ok = await call('Bea', 'PATCH', `/api/spaces/${foreign}/notification-level`, { level: 'mentions' }, false, otherOrgId);
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(await preference('Bea', foreign), { notification_level: 'mentions', is_muted: false });
});

test('blind: an ordinary post reaches only All messages; Mute, DND, guests and agents on Mentions only stay quiet', async (t) => {
  if (unavailable) return t.skip(unavailable);
  assert.deepEqual(await notices(await post('Ada', 'Fictional crates arrive at noon.')), [['Cy', 'message']]);
});

test('blind: @all reaches every active human member on Mentions only as a mention, Do Not Disturb included (only the alert is held); Mute and agents excepted', async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const text of ['@all crates at noon', '@ALL.', '(@channel)', 'crates https://x.test/ @all', '@Channel: fire drill']) {
    const got = await notices(await post('Ada', text));
    assert.deepEqual(got.map(([name]) => name), ['Bea', 'Cy', 'Eli', 'Fay'], text);
    assert.ok(got.every(([, type]) => type === 'mention'), `${text}: a broadcast notice is a mention: ${JSON.stringify(got)}`);
  }
});

test('blind: a handle that is not a word of its own, or sits in code or an address, is an ordinary post', async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const text of ['https://x.test/@all', 'www.x.test/@here', '<https://x.test/@all>', 'HTTPS://X.TEST/@channel',
    'write ops@here.com', '@alligator', '@here-now', '`@all`', '```\n@all\n```', '    @all', '<p><code>@all</code></p>',
    '[docs](https://x.test/@all)', '＠all', '@аll']) {
    assert.deepEqual(await notices(await post('Ada', text)), [['Cy', 'message']], JSON.stringify(text));
  }
});

test('blind: named and broadcast in one message gives one notice; Mute still gets nothing', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await post('Ada', `<@${ids.Bea}|Bea> <@${ids.Dee}|Dee> <@${ids.Hal}|Hal> @all @here @channel <@all|all>`);
  const got = await notices(id);
  assert.deepEqual(got.filter(([name]) => name === 'Bea'), [['Bea', 'mention']], 'Bea: one notice, a mention');
  assert.deepEqual(got.filter(([name]) => name === 'Dee' || name === 'Hal'), [], 'Mute gets nothing, not even a direct mention');
  assert.deepEqual(got.map(([name]) => name), ['Bea', 'Cy', 'Eli', 'Fay']);
});

test('blind: Mentions only gets a direct mention; All messages a plain post; Mute neither', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await post('Ada', `<@${ids.Bea}|Bea> <@${ids.Eli}|Eli> <@${ids.Dee}|Dee> please check the fictional crates`);
  assert.deepEqual(await notices(id), [['Bea', 'mention'], ['Cy', 'message'], ['Eli', 'mention']]);
});

test('blind: a guest\'s or an agent\'s @all is plain text; a member\'s @all reaches the guest on Mentions only', async (t) => {
  if (unavailable) return t.skip(unavailable);
  assert.deepEqual(await told(await post('Eli', '@all who has the yard key?')), ['Ada', 'Cy']);
  assert.deepEqual(await told(await post('Gus', '@all fictional build finished')), ['Ada', 'Cy']);
  const fromBea = await notices(await post('Bea', '@all yard key is at the desk'));
  assert.deepEqual(fromBea, [['Ada', 'mention'], ['Cy', 'mention'], ['Eli', 'mention'], ['Fay', 'mention']]);
});

test('blind: @here with nobody online is an ordinary post', async (t) => {
  if (unavailable) return t.skip(unavailable);
  // No live sockets in this test: nobody is online, so @here promotes nobody.
  assert.deepEqual(await notices(await post('Ada', '@here quick fictional question')), [['Cy', 'message']]);
});

test('blind: a person on Mentions only in a DM gets @all as a mention; the level is per space', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const dm = await newSpace('group_dm', ['Ada', 'Bea', 'Cy']);
  await setLevel('Bea', 'mentions', dm);
  await setLevel('Cy', 'nothing', dm);
  assert.deepEqual(await notices(await post('Ada', 'plain fictional note', dm)), []);
  assert.deepEqual(await notices(await post('Ada', '@all fictional ping', dm)), [['Bea', 'mention']]);
  assert.deepEqual(await preference('Cy'), { notification_level: 'all', is_muted: false }, 'the channel level is untouched');
});

test('blind: observations on Do Not Disturb (not asserted)', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await post('Ada', `<@${ids.Fay}|Fay> fictional direct question`);
  console.log(`# observe direct mention of a person on Do Not Disturb -> ${JSON.stringify(await notices(id))}`);
});

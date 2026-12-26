/**
 * Apps at their own address: who sees them, who changes them, which address
 * is refused, and what a change writes and tells.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/address-apps-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test, { after, before, beforeEach, mock } from 'node:test';
import pg from 'pg';
import { deftOrigins } from '../src/lib/address-apps.js';
import { closeDb } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { getIO, setupSocket } from '../src/socket.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const org = randomUUID(), otherOrg = randomUUID();
const owner = randomUUID(), admin = randomUUID(), member = randomUUID(), guest = randomUUID(), removed = randomUUID(), outsider = randomUUID(), agent = randomUUID();
const agentKey = `deft_agent_${randomUUID()}`;
const tokens = new Map<string, string>();
const EMAIL = 'https://email.team.example';

let client: pg.Client;
let app: { request: (path: string, init?: RequestInit) => Response | Promise<Response> };
let told: Array<{ room: string; event: string; payload: unknown }> = [];
const realEnv = { DEFT_PUBLIC_URL: env.DEFT_PUBLIC_URL, NEXT_PUBLIC_APP_URL: env.NEXT_PUBLIC_APP_URL, NEXT_PUBLIC_API_URL: env.NEXT_PUBLIC_API_URL };
const KEYS = ['DEFT_HOSTED', 'NEXT_PUBLIC_APP_URL', 'NEXT_PUBLIC_WS_URL'] as const;
const realProcess = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

/** Deft's own settings, as a server would start with them. */
function settings(given: { DEFT_PUBLIC_URL?: string; NEXT_PUBLIC_APP_URL?: string; NEXT_PUBLIC_API_URL?: string; NEXT_PUBLIC_WS_URL?: string }) {
  env.DEFT_PUBLIC_URL = given.DEFT_PUBLIC_URL ?? '';
  env.NEXT_PUBLIC_APP_URL = given.NEXT_PUBLIC_APP_URL ?? 'http://localhost:3000';
  env.NEXT_PUBLIC_API_URL = given.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';
  for (const key of ['NEXT_PUBLIC_APP_URL', 'NEXT_PUBLIC_WS_URL'] as const) {
    if (given[key] === undefined) delete process.env[key]; else process.env[key] = given[key];
  }
}
const TEAM = { DEFT_PUBLIC_URL: 'https://team.example', NEXT_PUBLIC_APP_URL: 'https://team.example', NEXT_PUBLIC_API_URL: 'https://team.example' };

const call = async (method: string, path: string, as: string | null, body?: unknown) => {
  const res = await app.request(`/api/address-apps${path}`, {
    method, headers: { ...(as ? { Authorization: `Bearer ${tokens.get(as) ?? as}` } : {}), 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json() as Record<string, any> };
};
const put = (as: string | null, address: unknown, id = 'email') => call('PUT', `/${id}`, as, { address });
const rows = async (id = org) => (await client.query('SELECT app, origin, created_by FROM address_apps WHERE org_id = $1', [id])).rows;
const audit = async () => (await client.query('SELECT actor_id, action, entity_type, entity_id, before_state, after_state FROM audit_log WHERE org_id = $1 ORDER BY created_at, id', [org])).rows;

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url! });
  await client.connect();
  ({ app } = await import('../src/index.js') as any);
  if (!getIO()) setupSocket(createServer());
  mock.method(getIO()!, 'to', (room: string) => ({ emit: (event: string, payload: unknown) => { told.push({ room, event, payload }); return true; } }));
  await client.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Acorn', $1), ($2, 'Birch', $2)`, [org, otherOrg]);
  for (const [id, where, role] of [[owner, org, 'owner'], [admin, org, 'admin'], [member, org, 'member'], [guest, org, 'guest'], [removed, org, 'admin'], [outsider, otherOrg, 'owner']] as const) {
    await client.query('INSERT INTO users (id, email, name, email_verified) VALUES ($1, $2, $3, true)', [id, `${id}@test.local`, `Person ${role}`]);
    await client.query('INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)', [randomUUID(), where, id, role]);
    tokens.set(id, (await createWebSession({ id, email: `${id}@test.local`, org_id: where })).accessToken);
  }
  await client.query('UPDATE org_members SET is_active = false WHERE user_id = $1', [removed]);
  await client.query(`INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, 'Robin', 'agent', true)`, [agent, `${agent}@test.local`]);
  await client.query(`INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')`, [randomUUID(), org, agent]);
  await client.query(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, created_by, mcp_token_hash) VALUES ($1, $2, $3, 'Robin', $1, 'custom', 'x', $4, $5)`,
    [randomUUID(), org, agent, owner, createHash('sha256').update(agentKey).digest('hex')]);
});

beforeEach(async () => {
  if (skip) return;
  delete process.env.DEFT_HOSTED;
  settings(TEAM);
  told = [];
  await client.query('DELETE FROM address_apps WHERE org_id = ANY($1)', [[org, otherOrg]]);
  await client.query('DELETE FROM audit_log WHERE org_id = $1', [org]);
});

after(async () => {
  mock.restoreAll();
  Object.assign(env, realEnv);
  for (const key of KEYS) { if (realProcess[key] === undefined) delete process.env[key]; else process.env[key] = realProcess[key]; }
  if (!skip) {
    const orgs = [[org, otherOrg]];
    for (const table of ['address_apps', 'audit_log', 'agent_employees', 'org_members']) await client.query(`DELETE FROM ${table} WHERE org_id = ANY($1)`, orgs);
    await client.query('DELETE FROM web_sessions WHERE user_id = ANY($1)', [[owner, admin, member, guest, removed, outsider]]).catch(() => undefined);
    await client.query('DELETE FROM orgs WHERE id = ANY($1)', orgs);
    await client.query('DELETE FROM users WHERE id = ANY($1)', [[owner, admin, member, guest, removed, outsider, agent]]);
    await client.end();
  }
  await closeDb();
});

test('an owner or admin adds an app, changes its address and removes it; everybody but guests sees it', { skip }, async () => {
  assert.deepEqual((await call('GET', '', member)).body, { apps: [] });
  assert.deepEqual(await put(owner, ` ${EMAIL}/ `), { status: 200, body: { apps: [{ app: 'email', origin: EMAIL }], deft: { url: 'https://team.example', api: null, local: false, taken: deftOrigins() } } });
  for (const person of [owner, admin, member]) assert.deepEqual((await call('GET', '', person)).body.apps, [{ app: 'email', origin: EMAIL }]);
  assert.deepEqual(await rows(), [{ app: 'email', origin: EMAIL, created_by: owner }]);

  assert.equal((await put(admin, 'https://mail.team.example')).body.apps[0].origin, 'https://mail.team.example');
  assert.equal((await rows()).length, 1);
  assert.deepEqual((await call('DELETE', '/email', admin)).body.apps, []);
  assert.deepEqual(await rows(), []);

  const next = { app: 'email', address: 'https://mail.team.example' };
  assert.deepEqual(await audit(), [
    { actor_id: owner, action: 'address_app.saved', entity_type: 'org', entity_id: org, before_state: null, after_state: { app: 'email', address: EMAIL } },
    { actor_id: admin, action: 'address_app.saved', entity_type: 'org', entity_id: org, before_state: { app: 'email', address: EMAIL }, after_state: next },
    { actor_id: admin, action: 'address_app.removed', entity_type: 'org', entity_id: org, before_state: next, after_state: null },
  ]);
  assert.deepEqual(told, Array.from({ length: 3 }, () => ({ room: `org-members:${org}`, event: 'address-app:changed', payload: { app: 'email' } })), 'members are told, guests are not');
});

test('the same address again, and a second removal, change nothing and are not told', { skip }, async () => {
  await put(owner, EMAIL);
  const before = (await client.query('SELECT updated_at FROM address_apps WHERE org_id = $1', [org])).rows;
  told = [];
  assert.equal((await put(admin, `${EMAIL}:443/`)).status, 200);
  assert.deepEqual((await client.query('SELECT updated_at FROM address_apps WHERE org_id = $1', [org])).rows, before);
  assert.deepEqual([told.length, (await audit()).length], [0, 1]);
  await call('DELETE', '/email', owner);
  told = [];
  assert.equal((await call('DELETE', '/email', owner)).status, 200);
  assert.deepEqual([told.length, (await audit()).length], [0, 2]);
});

test('Deft’s own address is told to an owner or admin only', { skip }, async () => {
  for (const [given, deft] of [
    [TEAM, { url: 'https://team.example', api: null, local: false }],
    [{ NEXT_PUBLIC_APP_URL: 'https://team.example', NEXT_PUBLIC_API_URL: 'https://api.team.example/base/' }, { url: 'https://team.example', api: 'https://api.team.example', local: false }],
    [{ NEXT_PUBLIC_APP_URL: 'http://192.168.1.5:3000', NEXT_PUBLIC_API_URL: 'http://192.168.1.5:3001' }, { url: 'http://192.168.1.5:3000', api: 'http://192.168.1.5:3001', local: false }],
    [{}, { url: 'http://localhost:3000', api: 'http://localhost:3001', local: true }],
  ] as const) {
    settings(given);
    for (const person of [owner, admin]) assert.deepEqual((await call('GET', '', person)).body, { apps: [], deft: { ...deft, taken: deftOrigins() } });
    assert.deepEqual((await call('GET', '', member)).body, { apps: [] });
  }
});

test('a guest, a member who is no admin, someone removed, an agent, another workspace and nobody', { skip }, async () => {
  await put(owner, EMAIL);
  told = [];
  for (const [who, read, write] of [[member, 200, 403], [guest, 403, 403], [agentKey, 401, 401], [null, 401, 401]] as const) {
    assert.equal((await call('GET', '', who)).status, read);
    for (const res of [await put(who, 'https://other.example'), await call('DELETE', '/email', who)]) {
      assert.equal(res.status, write);
      assert.ok(res.body.error && res.body.code);
    }
  }
  for (const res of [await call('GET', '', removed), await put(removed, 'https://other.example')]) assert.ok([401, 403].includes(res.status));
  assert.deepEqual((await call('GET', '', outsider)).body.apps, [], 'another workspace sees its own');
  await call('DELETE', '/email', outsider);
  await put(outsider, 'https://other.example');
  assert.deepEqual((await rows()).map((row) => row.origin), [EMAIL]);
  assert.deepEqual((await rows(otherOrg)).map((row) => row.origin), ['https://other.example']);
  assert.ok(told.every((one) => one.room === `org-members:${otherOrg}`));
});

test('an app Deft does not know is not there', { skip }, async () => {
  for (const id of ['notes', 'Email', 'constructor']) {
    assert.deepEqual([(await put(owner, EMAIL, id)).status, (await call('DELETE', `/${id}`, owner)).status], [404, 404], id);
  }
  assert.deepEqual(await rows(), []);
});

test('on a hosted install every route answers 404', { skip }, async () => {
  await put(owner, EMAIL);
  // A hosted owner had set up two-step verification before they signed in.
  await client.query(`INSERT INTO user_two_step (user_id, secret_encrypted, confirmed_at) VALUES ($1, 'made up', now() - interval '1 hour')`, [owner]);
  process.env.DEFT_HOSTED = 'true';
  for (const person of [owner, member, guest]) for (const res of [await call('GET', '', person), await put(person, 'https://other.example'), await call('DELETE', '/email', person)]) {
    assert.deepEqual(res, { status: 404, body: { error: 'Not found', code: 'NOT_FOUND' } });
  }
  assert.deepEqual((await rows()).map((row) => row.origin), [EMAIL]);
});

test('an address that cannot be one is refused with what to do', { skip }, async () => {
  for (const [address, says] of [
    ['https://ada:secret@email.team.example', /only the address itself/], ['https://ada@email.team.example', /only the address itself/],
    ['https://email.team.example/inbox', /only the address itself/], ['https://email.team.example?x=1', /only the address itself/], ['https://email.team.example#x', /only the address itself/],
    ['https://*', /letters, digits, hyphens/], ['https://a;sandbox', /letters, digits, hyphens/], ['https://a,b.example', /letters, digits, hyphens/], ['https://a"b', /letters, digits, hyphens/],
    ['https://[::1]', /letters, digits, hyphens/], ['https://email.team.example.', /letters, digits, hyphens/], ['https://-email.team.example', /letters, digits, hyphens/],
    ['http://email.team.example', /begin with https/], ['http://localhost:8790', /begin with https/], ['http://127.0.0.1:8790', /begin with https/], ['email.team.example', /not an address/],
  ] as const) {
    const res = await put(owner, address);
    assert.deepEqual([res.status, res.body.code], [400, 'ADDRESS_REFUSED'], address);
    assert.match(res.body.error, says, address);
  }
  for (const body of [{}, { address: 7 }, { address: EMAIL, name: 'Mine' }, { address: `https://${'a'.repeat(2100)}.example` }, null]) {
    assert.equal((await call('PUT', '/email', owner, body)).body.code, 'VALIDATION_ERROR');
  }
  assert.deepEqual([await rows(), await audit(), told], [[], [], []]);
});

test('no address Deft answers at', { skip }, async () => {
  settings({ DEFT_PUBLIC_URL: 'https://deft.team.example/', NEXT_PUBLIC_APP_URL: 'https://web.team.example', NEXT_PUBLIC_API_URL: 'https://api.team.example/base', NEXT_PUBLIC_WS_URL: 'wss://live.team.example/socket' });
  assert.deepEqual(new Set(deftOrigins()), new Set(['https://deft.team.example', 'https://web.team.example', 'https://api.team.example', 'https://live.team.example',
    ...['3000', '3001', env.API_PORT].flatMap((port) => [`http://localhost:${port}`, `http://127.0.0.1:${port}`])]));
  for (const name of ['deft', 'web', 'api', 'live']) {
    const res = await put(owner, `https://${name}.team.example`);
    assert.deepEqual([res.status, res.body.code], [400, 'ADDRESS_REFUSED'], name);
    assert.match(res.body.error, /address of Deft itself/);
  }
  settings({ NEXT_PUBLIC_WS_URL: 'ws://localhost:3005' });
  for (const address of ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://localhost:3001', 'http://127.0.0.1:3001', 'http://localhost:3005']) assert.match((await put(owner, address)).body.error, /address of Deft itself/, address);
  assert.equal((await put(owner, 'http://127.0.0.1:8790')).status, 200);
});

test('an address on this computer only while every address of Deft’s pages is there too', { skip }, async () => {
  for (const [given, status] of [
    [{}, 200],
    [{ NEXT_PUBLIC_APP_URL: 'http://127.0.0.1:3000' }, 200],
    [{ DEFT_PUBLIC_URL: 'http://localhost:3000', NEXT_PUBLIC_APP_URL: 'http://localhost:3000' }, 200],
    // The web address falls back to localhost when only this one is set.
    [{ DEFT_PUBLIC_URL: 'https://team.example' }, 400],
    [{ DEFT_PUBLIC_URL: 'http://localhost:3000', NEXT_PUBLIC_APP_URL: 'https://team.example' }, 400],
    [{ NEXT_PUBLIC_APP_URL: 'http://192.168.1.5:3000' }, 400],
  ] as const) {
    settings(given);
    assert.equal((await put(owner, 'http://127.0.0.1:8790')).status, status, JSON.stringify(given));
  }
});

test('two admins at once: one row, and each entry names the address before it', { skip }, async () => {
  const addresses = Array.from({ length: 6 }, (_, at) => `https://email-${at}.team.example`);
  const answers = await Promise.all(addresses.map((address, at) => put(at % 2 ? admin : owner, address)));
  assert.ok(answers.every((answer) => answer.status === 200));
  const [row] = await rows();
  assert.equal((await rows()).length, 1);
  const entries = await audit();
  assert.equal(entries.length, addresses.length);
  // Followed from the first one: each starts where another ended.
  let at: string | null = null;
  for (let left = entries.length; left > 0; left -= 1) {
    const next = entries.filter((entry) => (entry.before_state?.address ?? null) === at);
    assert.equal(next.length, 1);
    at = next[0]!.after_state.address;
  }
  assert.equal(at, row!.origin);
});

test('whoever added it can be deleted, and the app stays', { skip }, async () => {
  const gone = randomUUID();
  await client.query('INSERT INTO users (id, email, name) VALUES ($1, $2, $1)', [gone, `${gone}@test.local`]);
  await put(owner, EMAIL);
  await client.query('UPDATE address_apps SET created_by = $1 WHERE org_id = $2', [gone, org]);
  await client.query('DELETE FROM users WHERE id = $1', [gone]);
  assert.deepEqual(await rows(), [{ app: 'email', origin: EMAIL, created_by: null }]);
});

test('someone who stops being an admin while their change waits changes nothing', { skip }, async () => {
  await put(owner, EMAIL);
  const other = new pg.Client({ connectionString: url! });
  await other.connect();
  try {
    await other.query('BEGIN');
    await other.query(`UPDATE org_members SET role = 'member' WHERE user_id = $1`, [admin]);
    const changes = [put(admin, 'https://other.example'), call('DELETE', '/email', admin)];
    for (const end = Date.now() + 10_000; ;) {
      const { rows: waiting } = await client.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%org_member%for share%'`);
      if (waiting.length >= changes.length) break;
      assert.ok(Date.now() < end, `${waiting.length} of ${changes.length} wait`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await other.query('COMMIT');
    assert.deepEqual((await Promise.all(changes)).map((answer) => answer.status), [403, 403]);
  } finally {
    await other.end();
    await client.query(`UPDATE org_members SET role = 'admin' WHERE user_id = $1`, [admin]);
  }
  assert.deepEqual((await rows()).map((row) => row.origin), [EMAIL]);
  assert.equal((await audit()).length, 1);
});

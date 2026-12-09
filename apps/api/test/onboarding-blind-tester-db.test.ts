import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import pg from 'pg';

const DATABASE_URL = process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/deft';
const ORG_ID = crypto.randomUUID();
const PASSWORD = 'onboarding-fixture-password';
const userIds: string[] = [];
const FLAGS = ['org_created', 'profile_set', 'first_space_created', 'first_message_sent',
  'first_invite_sent', 'first_task_created', 'agent_tried', 'completed'] as const;
type Flag = typeof FLAGS[number];
// org_created is set at sign-up only; PATCH accepts the other seven flags.
const CLIENT_FLAGS = FLAGS.filter(flag => flag !== 'org_created');
type Patch = Partial<Record<Flag, boolean>>;
type Row = Record<Flag, boolean> & { id: string; user_id: string; created_at: string; updated_at: string };
type Actor = { id: string; token: string };
type Call = { method: 'GET' | 'PATCH'; body?: Patch };
type App = typeof import('../src/index.js')['app'];
let app: App;
let passwordHash: string;

async function withClient<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

before(async () => {
  passwordHash = await bcrypt.hash(PASSWORD, 4);
  await withClient(c => c.query('INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)',
    [ORG_ID, 'Onboarding fixture', `onboarding-${ORG_ID}`]));
  ({ app } = await import('../src/index.js'));
});

after(async () => {
  try {
    await withClient(async c => {
      await c.query('DELETE FROM web_sessions WHERE user_id = ANY($1::text[])', [userIds]);
      await c.query('DELETE FROM onboarding_state WHERE user_id = ANY($1::text[])', [userIds]);
      await c.query('DELETE FROM org_members WHERE user_id = ANY($1::text[])', [userIds]);
      await c.query('DELETE FROM users WHERE id = ANY($1::text[])', [userIds]);
      await c.query('DELETE FROM orgs WHERE id = $1', [ORG_ID]);
    });
  } finally {
    const { closeDb } = await import('../src/lib/db.js');
    await closeDb();
  }
});

async function rows(id: string): Promise<Row[]> {
  return withClient(async c => (await c.query('SELECT * FROM onboarding_state WHERE user_id = $1', [id])).rows);
}

async function actor(): Promise<Actor> {
  const id = `onboarding-${crypto.randomUUID()}`;
  userIds.push(id);
  const email = `${id}@test.local`;
  await withClient(async c => {
    await c.query(`INSERT INTO users (id, email, name, password_hash, email_verified)
      VALUES ($1, $2, 'Onboarding fixture', $3, true)`, [id, email, passwordHash]);
    await c.query(`INSERT INTO org_members (id, org_id, user_id, role)
      VALUES ($1, $2, $3, 'member')`, [crypto.randomUUID(), ORG_ID, id]);
  });
  const response = await app.request('/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  assert.equal(response.status, 200, 'fixture login');
  const body = await response.json() as { accessToken: string };
  assert.equal(typeof body.accessToken, 'string');
  assert.equal((await rows(id)).length, 0, 'fixture starts without onboarding state');
  return { id, token: body.accessToken };
}

function request(method: 'GET' | 'PATCH', token?: string, body?: unknown) {
  return app.request('/api/auth/onboarding', {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(method === 'PATCH' ? { 'Content-Type': 'application/json' } : {}) },
    ...(method === 'PATCH' ? { body: JSON.stringify(body ?? {}) } : {}),
  });
}

function checkRow(row: Row, id: string, expected?: Patch) {
  assert.deepEqual(Object.keys(row).sort(), ['id', 'user_id', 'created_at', 'updated_at', ...FLAGS].sort());
  assert.equal(row.user_id, id);
  assert.equal(typeof row.id, 'string');
  assert.ok(row.id.length > 0);
  for (const column of ['created_at', 'updated_at'] as const) {
    assert.equal(typeof row[column], 'string');
    assert.ok(Number.isFinite(Date.parse(row[column])), column);
  }
  for (const flag of FLAGS) {
    assert.equal(typeof row[flag], 'boolean', flag);
    if (expected) assert.equal(row[flag], expected[flag] ?? false, flag);
  }
}

async function success(response: Response, id: string, expected?: Patch): Promise<Row> {
  assert.equal(response.status, 200, await response.clone().text());
  const row = await response.json() as Row;
  checkRow(row, id, expected);
  return row;
}

async function persisted(id: string, expected: Patch, returnedId?: string) {
  const stored = await rows(id);
  assert.equal(stored.length, 1, 'one onboarding row');
  for (const flag of FLAGS) assert.equal(stored[0]![flag], expected[flag] ?? false, flag);
  if (returnedId) assert.equal(stored[0]!.id, returnedId);
  return stored[0]!;
}

test('GET creates a default row and later reads return the same row', async () => {
  const user = await actor();
  const first = await success(await request('GET', user.token), user.id, {});
  const second = await success(await request('GET', user.token), user.id, {});
  assert.deepEqual(second, first);
  await persisted(user.id, {}, first.id);
});

test('PATCH creates a row for a subset, each flag, or an empty subset', async () => {
  for (const patch of [{}, { profile_set: true, first_space_created: true },
    ...CLIENT_FLAGS.map(flag => ({ [flag]: true }))] as Patch[]) {
    const user = await actor();
    const row = await success(await request('PATCH', user.token, patch), user.id, patch);
    await persisted(user.id, patch, row.id);
    assert.deepEqual(await success(await request('GET', user.token), user.id, patch), row);
  }
});

const scenarios: Array<{ name: string; calls: Call[] }> = [
  { name: 'GET and PATCH', calls: [{ method: 'GET' }, { method: 'PATCH', body: { profile_set: true } }] },
  { name: 'PATCH and GET', calls: [{ method: 'PATCH', body: { agent_tried: true } }, { method: 'GET' }] },
  { name: 'three GETs', calls: [{ method: 'GET' }, { method: 'GET' }, { method: 'GET' }] },
  { name: 'two PATCHes', calls: [{ method: 'PATCH', body: { profile_set: true } },
    { method: 'PATCH', body: { agent_tried: true } }] },
  { name: 'five mixed requests', calls: [{ method: 'GET' },
    { method: 'PATCH', body: { first_space_created: true, first_message_sent: true } },
    { method: 'GET' }, { method: 'PATCH', body: { first_invite_sent: true, first_task_created: true } },
    { method: 'PATCH', body: { profile_set: true, agent_tried: true } }] },
];
for (const scenario of scenarios) {
  test(`concurrent ${scenario.name} on fresh users`, async () => {
    for (let round = 0; round < 4; round++) {
      const user = await actor();
      const responses = await Promise.all(scenario.calls.map(call => request(call.method, user.token, call.body)));
      const returned = await Promise.all(responses.map(response => success(response, user.id)));
      const expected = Object.assign({}, ...scenario.calls.map(call => call.body ?? {})) as Patch;
      for (let i = 0; i < returned.length; i++) {
        assert.equal(returned[i]!.id, returned[0]!.id);
        for (const [flag, value] of Object.entries(scenario.calls[i]!.body ?? {})) {
          assert.equal(returned[i]![flag as Flag], value, `PATCH response ${flag}`);
        }
      }
      await persisted(user.id, expected, returned[0]!.id);
      await success(await request('GET', user.token), user.id, expected);
    }
  });
}

test('PATCH preserves unspecified flags and accepts true to false updates', async () => {
  const user = await actor();
  const allTrue = Object.fromEntries(CLIENT_FLAGS.map(flag => [flag, true])) as Patch;
  const initial = await success(await request('PATCH', user.token, allTrue), user.id, allTrue);
  const expected = { ...allTrue, profile_set: false, completed: false };
  const updated = await success(await request('PATCH', user.token, { profile_set: false, completed: false }), user.id, expected);
  assert.equal(updated.id, initial.id);
  await persisted(user.id, expected, initial.id);
});

test('missing and malformed tokens keep the authentication error contract', async () => {
  for (const method of ['GET', 'PATCH'] as const) {
    const missing = await request(method);
    assert.equal(missing.status, 401);
    assert.deepEqual(await missing.json(), { error: 'Unauthorized', code: 'NO_TOKEN' });
    const malformed = await request(method, 'not-a-token');
    assert.equal(malformed.status, 401);
    const body = await malformed.json() as { error: string; code: string };
    assert.equal(body.code, 'INVALID_TOKEN');
    assert.equal(typeof body.error, 'string');
  }
});

test('non-boolean PATCH flags are rejected without creating state', async () => {
  for (const flag of CLIENT_FLAGS) {
    const user = await actor();
    const response = await request('PATCH', user.token, { [flag]: 'yes' });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'Invalid input', code: 'VALIDATION_ERROR' });
    assert.deepEqual(await rows(user.id), []);
  }
});

test('removed membership prevents GET and PATCH from creating state', async () => {
  for (const method of ['GET', 'PATCH'] as const) {
    const user = await actor();
    await withClient(c => c.query('DELETE FROM org_members WHERE user_id = $1 AND org_id = $2', [user.id, ORG_ID]));
    const response = await request(method, user.token, { profile_set: true });
    assert.equal(response.status, 403);
    const body = await response.json() as { error: string; code: string };
    assert.deepEqual(Object.keys(body).sort(), ['code', 'error']);
    assert.equal(typeof body.error, 'string');
    assert.equal(typeof body.code, 'string');
    assert.ok(body.error.length > 0 && body.code.length > 0);
    assert.deepEqual(await rows(user.id), []);
  }
});

test('requests are scoped to the caller with absent and existing peer state', async () => {
  const first = await actor();
  const second = await actor();
  const absentPeer = await actor();
  await success(await request('GET', first.token), first.id, {});
  assert.deepEqual(await rows(second.id), []);
  assert.deepEqual(await rows(absentPeer.id), []);
  await success(await request('PATCH', first.token, { profile_set: true }), first.id, { profile_set: true });
  assert.deepEqual(await rows(second.id), []);
  const firstBefore = await rows(first.id);
  await success(await request('PATCH', second.token, { agent_tried: true }), second.id, { agent_tried: true });
  assert.deepEqual(await rows(first.id), firstBefore);
  const secondBefore = await rows(second.id);
  await success(await request('PATCH', first.token, { first_task_created: true }), first.id,
    { profile_set: true, first_task_created: true });
  assert.deepEqual(await rows(second.id), secondBefore);
  assert.deepEqual(await rows(absentPeer.id), []);
});
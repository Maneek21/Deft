/**
 * A new teammate's first load sends GET and PATCH /api/auth/onboarding at the
 * same time, before any onboarding_state row exists. Both requests must answer
 * 200, and the user must end up with exactly one row that keeps every flag
 * the PATCH requests set.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import pg from 'pg';

const DATABASE_URL = process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/deft';
const RUN = crypto.randomUUID().slice(0, 8);
const ORG_ID = crypto.randomUUID();
const PASSWORD = 'onboarding-concurrent-password';
const ROUNDS = 4;

type App = typeof import('../src/index.js')['app'];
let app: App;
let passwordHash = '';
const userIds: string[] = [];

async function withClient<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: DATABASE_URL });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

before(async () => {
  passwordHash = await bcrypt.hash(PASSWORD, 4);
  await withClient(async (c) => {
    await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Onboarding race org', $2)`,
      [ORG_ID, `onboarding-race-${RUN}`]);
  });
  ({ app } = await import('../src/index.js'));
});

after(async () => {
  await withClient(async (c) => {
    await c.query('DELETE FROM web_sessions WHERE user_id = ANY($1)', [userIds]);
    await c.query('DELETE FROM onboarding_state WHERE user_id = ANY($1)', [userIds]);
    await c.query('DELETE FROM org_members WHERE org_id = $1', [ORG_ID]);
    await c.query('DELETE FROM users WHERE id = ANY($1)', [userIds]);
    await c.query('DELETE FROM orgs WHERE id = $1', [ORG_ID]);
  });
  const { closeDb } = await import('../src/lib/db.js');
  await closeDb();
});

/** A teammate who has never loaded the app: no onboarding_state row yet. */
async function freshTeammate(label: string): Promise<{ userId: string; token: string }> {
  const userId = `onboarding-race-${label}-${crypto.randomUUID()}`;
  const email = `${userId}@test.local`;
  userIds.push(userId);
  await withClient(async (c) => {
    await c.query(`INSERT INTO users (id, email, name, password_hash, email_verified) VALUES ($1, $2, 'Robin Hale', $3, true)`,
      [userId, email, passwordHash]);
    await c.query(`INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, 'member')`,
      [crypto.randomUUID(), ORG_ID, userId]);
  });
  const res = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  assert.equal(res.status, 200, 'login must work');
  const { accessToken } = await res.json() as { accessToken: string };
  const [{ count }] = await withClient(async (c) =>
    (await c.query('SELECT count(*)::int AS count FROM onboarding_state WHERE user_id = $1', [userId])).rows);
  assert.equal(count, 0, 'the teammate starts with no onboarding row');
  return { userId, token: accessToken };
}

function getOnboarding(token: string) {
  return app.request('/api/auth/onboarding', { headers: { Authorization: `Bearer ${token}` } });
}

function patchOnboarding(token: string, body: Record<string, boolean>) {
  return app.request('/api/auth/onboarding', {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function rowsFor(userId: string) {
  return withClient(async (c) =>
    (await c.query('SELECT * FROM onboarding_state WHERE user_id = $1', [userId])).rows);
}

async function expectOk(res: Response, what: string) {
  const text = await res.text();
  assert.equal(res.status, 200, `${what} must answer 200, got ${res.status}: ${text}`);
  return JSON.parse(text) as Record<string, unknown>;
}

test('GET and PATCH at the same time on first load: both 200, one row, the PATCH flag kept', async () => {
  for (let round = 0; round < ROUNDS; round += 1) {
    const { userId, token } = await freshTeammate(`get-patch-${round}`);
    const [getRes, patchRes] = await Promise.all([
      getOnboarding(token),
      patchOnboarding(token, { profile_set: true }),
    ]);
    const got = await expectOk(getRes, `GET (round ${round})`);
    const patched = await expectOk(patchRes, `PATCH (round ${round})`);
    const rows = await rowsFor(userId);
    assert.equal(rows.length, 1, `exactly one onboarding row (round ${round})`);
    assert.equal(rows[0].profile_set, true, `the PATCH flag is kept (round ${round})`);
    assert.equal(got.user_id, userId);
    assert.equal(patched.user_id, userId);
    assert.equal(patched.profile_set, true);
    assert.equal(got.id, rows[0].id);
    assert.equal(patched.id, rows[0].id);
  }
});

test('two GETs at the same time on first load: both 200, one row, the same row in both answers', async () => {
  for (let round = 0; round < ROUNDS; round += 1) {
    const { userId, token } = await freshTeammate(`get-get-${round}`);
    const [first, second] = await Promise.all([getOnboarding(token), getOnboarding(token)]);
    const a = await expectOk(first, `first GET (round ${round})`);
    const b = await expectOk(second, `second GET (round ${round})`);
    const rows = await rowsFor(userId);
    assert.equal(rows.length, 1, `exactly one onboarding row (round ${round})`);
    assert.equal(a.id, rows[0].id);
    assert.equal(b.id, rows[0].id);
  }
});

test('two PATCHes at the same time on first load: both 200, one row, both flags kept', async () => {
  for (let round = 0; round < ROUNDS; round += 1) {
    const { userId, token } = await freshTeammate(`patch-patch-${round}`);
    const [first, second] = await Promise.all([
      patchOnboarding(token, { profile_set: true }),
      patchOnboarding(token, { agent_tried: true }),
    ]);
    await expectOk(first, `first PATCH (round ${round})`);
    await expectOk(second, `second PATCH (round ${round})`);
    const rows = await rowsFor(userId);
    assert.equal(rows.length, 1, `exactly one onboarding row (round ${round})`);
    assert.equal(rows[0].profile_set, true, `profile_set kept (round ${round})`);
    assert.equal(rows[0].agent_tried, true, `agent_tried kept (round ${round})`);
  }
});

test('PATCH with no flags answers 200 and leaves the row as it was, for a new and an existing row', async () => {
  const fresh = await freshTeammate('empty-new');
  const created = await expectOk(await patchOnboarding(fresh.token, {}), 'PATCH {} for a new user');
  const freshRows = await rowsFor(fresh.userId);
  assert.equal(freshRows.length, 1, 'PATCH {} creates the one row');
  assert.equal(created.id, freshRows[0].id);
  assert.equal(created.profile_set, false);

  const existing = await freshTeammate('empty-existing');
  await expectOk(await patchOnboarding(existing.token, { agent_tried: true }), 'first PATCH');
  const before = (await rowsFor(existing.userId))[0];
  const unchanged = await expectOk(await patchOnboarding(existing.token, {}), 'PATCH {} for an existing row');
  const after = await rowsFor(existing.userId);
  assert.equal(after.length, 1);
  assert.equal(unchanged.id, before.id);
  assert.equal(unchanged.agent_tried, true, 'flags set earlier are kept');
  assert.equal(unchanged.profile_set, false);
  const onlyUnknown = await expectOk(await app.request('/api/auth/onboarding', {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${existing.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ not_a_flag: true }),
  }), 'PATCH with only an unknown key');
  assert.equal(onlyUnknown.agent_tried, true);
});

test('one request at a time still answers with the same shape', async () => {
  const { userId, token } = await freshTeammate('sequential');
  const got = await expectOk(await getOnboarding(token), 'GET');
  const patched = await expectOk(await patchOnboarding(token, { completed: true }), 'PATCH');
  const again = await expectOk(await getOnboarding(token), 'second GET');
  const columns = Object.keys((await rowsFor(userId))[0]).sort();
  assert.deepEqual(Object.keys(got).sort(), columns, 'GET returns the whole row');
  assert.deepEqual(Object.keys(patched).sort(), columns, 'PATCH returns the whole row');
  assert.equal(got.completed, false);
  assert.equal(patched.completed, true);
  assert.equal(again.completed, true);
  assert.equal(again.id, got.id);
});

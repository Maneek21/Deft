/**
 * 170: a person's mode and highlight are saved on their account.
 *
 * GET /api/auth/me returns `user.appearance` (null until something is saved).
 * PATCH /api/auth/me/appearance saves one or both choices; every save adds one
 * to `rev`. With `if_rev` the save happens only when that is still the current
 * rev, so an old choice never beats a newer one. The choice belongs to the
 * account (the users row), so the table has no org_id.
 *
 * The requests go through the real app, so the request gate, the paused start
 * and a guest's role are all the real ones.
 *
 *   pnpm --filter @deft/api test test/user-appearance-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = !url;

// An empty schema first on the search path. It holds nothing, so every query
// reads the public tables, until a test puts a broken user_appearance in it.
const shadow = `appearance_shadow_${randomUUID().replaceAll('-', '')}`;
const savedOptions = process.env.PGOPTIONS;
if (!skip) process.env.PGOPTIONS = `-c search_path=${shadow},public`;

const { app } = await import('../src/index.js');
const { createWebSession } = await import('../src/lib/web-sessions.js');
const { _setPausedStartForTest } = await import('../src/lib/paused-start.js');
const { closeDb } = await import('../src/lib/db.js');

let admin: pg.Client;
let fx: DrivesFixture;

before(async () => {
  if (skip) return;
  admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA "${shadow}"`);
  fx = await setupDrivesFixture('appearance170');
});

after(async () => {
  _setPausedStartForTest(false);
  if (!skip) {
    if (fx) {
      await fx.client.query('DELETE FROM web_sessions WHERE org_id = $1', [fx.orgId]);
      await fx.teardown();
    }
    await admin.query(`DROP SCHEMA IF EXISTS "${shadow}" CASCADE`);
    await admin.end();
  }
  if (savedOptions === undefined) delete process.env.PGOPTIONS; else process.env.PGOPTIONS = savedOptions;
  await closeDb();
});

async function tokenFor(userId: string): Promise<string> {
  const { rows: [person] } = await admin.query('SELECT email FROM users WHERE id = $1', [userId]);
  return (await createWebSession({ id: userId, org_id: fx.orgId, email: person.email })).accessToken;
}

async function me(userId: string): Promise<{ status: number; body: any }> {
  const res = await app.request('/api/auth/me', { headers: { Authorization: `Bearer ${await tokenFor(userId)}` } });
  return { status: res.status, body: await res.json() };
}

async function save(userId: string, body: unknown): Promise<{ status: number; body: any }> {
  const res = await app.request('/api/auth/me/appearance', {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${await tokenFor(userId)}`, 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

const stored = async (userId: string) =>
  (await admin.query('SELECT mode, accent, rev FROM user_appearance WHERE user_id = $1', [userId])).rows[0] ?? null;

test('a new person has no saved look', { skip }, async () => {
  const { status, body } = await me(fx.people.member);
  assert.equal(status, 200);
  assert.equal(body.user.appearance, null);
});

test('saving only a highlight leaves the mode unchosen', { skip }, async () => {
  const who = await fx.addPerson();
  const saved = await save(who, { accent: 'moss' });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body, { mode: null, accent: 'moss', rev: 1 });
  assert.deepEqual((await me(who)).body.user.appearance, { mode: null, accent: 'moss', rev: 1 });
});

test('two partial saves merge, and each adds one to rev', { skip }, async () => {
  const who = await fx.addPerson();
  await save(who, { mode: 'light' });
  const saved = await save(who, { accent: 'blue' });
  assert.deepEqual(saved.body, { mode: 'light', accent: 'blue', rev: 2 });
  assert.deepEqual((await save(who, { mode: 'system' })).body, { mode: 'system', accent: 'blue', rev: 3 });
});

test('a save with an old if_rev changes nothing and returns the current look', { skip }, async () => {
  const who = await fx.addPerson();
  await save(who, { accent: 'moss' });
  await save(who, { accent: 'blue' });
  const late = await save(who, { accent: 'plum', if_rev: 1 });
  assert.equal(late.status, 409);
  assert.equal(late.body.code, 'STALE');
  assert.equal(typeof late.body.error, 'string');
  assert.deepEqual(late.body.appearance, { mode: null, accent: 'blue', rev: 2 });
  assert.deepEqual(await stored(who), { mode: null, accent: 'blue', rev: 2 });

  const current = await save(who, { accent: 'plum', if_rev: 2 });
  assert.equal(current.status, 200);
  assert.deepEqual(current.body, { mode: null, accent: 'plum', rev: 3 });
});

test('if_rev 0 means nothing was saved yet', { skip }, async () => {
  const who = await fx.addPerson();
  const early = await save(who, { accent: 'teal', if_rev: 4 });
  assert.equal(early.status, 409);
  assert.deepEqual(early.body.appearance, { mode: null, accent: null, rev: 0 });
  assert.equal(await stored(who), null);

  const first = await save(who, { accent: 'teal', if_rev: 0 });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { mode: null, accent: 'teal', rev: 1 });

  const again = await save(who, { accent: 'plum', if_rev: 0 });
  assert.equal(again.status, 409);
  assert.deepEqual(again.body.appearance, { mode: null, accent: 'teal', rev: 1 });
});

test('the five names of 171 and a colour of one\'s own are saved, and the HEX is kept in capitals', { skip }, async () => {
  const who = await fx.addPerson();
  for (const accent of ['rose', 'orange', 'gold', 'jade', 'sky', '#DC4D21', '#000000']) {
    const saved = await save(who, { accent });
    assert.equal(saved.status, 200, accent);
    assert.equal(saved.body.accent, accent);
  }
  assert.equal((await save(who, { accent: '#dc4d2f' })).body.accent, '#DC4D2F');
  assert.deepEqual(await stored(who), { mode: null, accent: '#DC4D2F', rev: 8 });
  assert.equal((await me(who)).body.user.appearance.accent, '#DC4D2F');
});

test('a guest can save a colour of their own', { skip }, async () => {
  const guest = await fx.addPerson({ role: 'guest' });
  const saved = await save(guest, { accent: '#0A9F4C' });
  assert.equal(saved.status, 200);
  assert.equal((await me(guest)).body.user.appearance.accent, '#0A9F4C');
});

test('unknown values, unknown keys and an empty change are refused and change nothing', { skip }, async () => {
  const who = await fx.addPerson();
  await save(who, { accent: 'moss' });
  const refused: unknown[] = [
    { accent: 'clay' }, { mode: 'sepia' }, { accent: '__proto__' }, { mode: null }, { accent: 'blue', theme: 'dark' },
    { user_id: fx.people.member2, accent: 'blue' }, { accent: 'blue', if_rev: -1 }, { accent: 'blue', if_rev: '1' },
    {}, { if_rev: 1 }, [], 'not json',
    ...['#FFF', '#GGGGGG', '#DC4D21FF', 'DC4D21', 'red', 'Moss', 'url(#DC4D21)', 'url(//x.y/z)', '#DC4D21;color:red', ' #DC4D21', '#DC4D21 ', '#DC4D21\n', '', '#\uFB00\uFB00\uFB00', // letters that are only FF once in capitals
      ['#DC4D21'], { hex: '#DC4D21' }, 0xDC4D21, true, null].map((accent) => ({ accent })),
  ];
  for (const body of refused) {
    const answer = await save(who, body);
    assert.equal(answer.status, 400, JSON.stringify(body));
    assert.equal(answer.body.code, 'VALIDATION_ERROR', JSON.stringify(body));
  }
  assert.deepEqual(await stored(who), { mode: null, accent: 'moss', rev: 1 });
});

test('a stored value this release does not know reads as not chosen', { skip }, async () => {
  const who = await fx.addPerson();
  await admin.query('INSERT INTO user_appearance (user_id, mode, accent, rev) VALUES ($1, $2, $3, 7)', [who, 'sepia', 'clay']);
  assert.deepEqual((await me(who)).body.user.appearance, { mode: null, accent: null, rev: 7 });
  // A save of one field leaves the other one, known or not, as it was.
  assert.deepEqual((await save(who, { mode: 'dark' })).body, { mode: 'dark', accent: null, rev: 8 });
  for (const accent of ['#dc4d21', '#FFF', '#DC4D21FF', '#DC4D21 #000000', 'url(//x.y/z)', 'Moss', '']) {
    await admin.query('UPDATE user_appearance SET accent = $2 WHERE user_id = $1', [who, accent]);
    assert.equal((await me(who)).body.user.appearance.accent, null, accent);
  }
});

test('a guest can save their own look', { skip }, async () => {
  const { guest } = fx.people;
  const saved = await save(guest, { mode: 'dark', accent: 'graphite' });
  assert.equal(saved.status, 200);
  assert.deepEqual((await me(guest)).body.user.appearance, { mode: 'dark', accent: 'graphite', rev: 1 });
});

test('one person saving does not change another person', { skip }, async () => {
  const a = await fx.addPerson();
  const b = await fx.addPerson();
  await save(b, { accent: 'blue' });
  await save(a, { accent: 'moss' });
  await save(a, { mode: 'light' });
  assert.deepEqual((await me(b)).body.user.appearance, { mode: null, accent: 'blue', rev: 1 });
});

test('saving needs a session', { skip }, async () => {
  const res = await app.request('/api/auth/me/appearance', {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accent: 'moss' }),
  });
  assert.equal(res.status, 401);
});

test('a paused workspace refuses the save with 503 PAUSED and keeps the old look', { skip }, async () => {
  const who = await fx.addPerson();
  await save(who, { accent: 'moss' });
  const token = await tokenFor(who);
  _setPausedStartForTest(true);
  try {
    const res = await app.request('/api/auth/me/appearance', {
      method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ accent: 'blue' }),
    });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, 'PAUSED');
  } finally {
    _setPausedStartForTest(false);
  }
  assert.deepEqual(await stored(who), { mode: null, accent: 'moss', rev: 1 });
});

test('deleting the account removes its saved look', { skip }, async () => {
  const who = await fx.addPerson();
  await save(who, { accent: 'moss' });
  await admin.query('DELETE FROM web_sessions WHERE user_id = $1', [who]);
  await admin.query('DELETE FROM org_members WHERE user_id = $1', [who]);
  await admin.query('DELETE FROM users WHERE id = $1', [who]);
  assert.equal(await stored(who), null);
});

test('if the lookup fails, /me still answers, and says nothing about a saved look', { skip }, async () => {
  const who = await fx.addPerson();
  await save(who, { accent: 'moss' });
  const token = await tokenFor(who);
  // Found before the public table, and it has none of the columns.
  await admin.query(`CREATE TABLE "${shadow}".user_appearance (broken integer)`);
  try {
    const res = await app.request('/api/auth/me', { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200);
    const body = await res.json() as { user: { id: string } };
    assert.equal(body.user.id, who);
    assert.ok(!('appearance' in body.user), 'unknown is not the same as nothing saved');
  } finally {
    await admin.query(`DROP TABLE "${shadow}".user_appearance`);
  }
});

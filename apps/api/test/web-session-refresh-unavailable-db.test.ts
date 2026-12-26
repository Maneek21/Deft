/**
 * POST /api/auth/refresh answers 401 only when the session itself is refused.
 * When the server cannot tell, here because the database does not have the
 * newest column yet, it answers 503 and the session goes on.
 *
 * Run: DEFT_TEST_DATABASE_URL=<disposable test db> pnpm --filter @deft/api test test/web-session-refresh-unavailable-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import { isSafeTestDatabaseTarget } from './fixtures/safe-test-database-target.js';

const databaseUrl = isSafeTestDatabaseTarget(process.env.DEFT_TEST_DATABASE_URL, process.env.DATABASE_URL);

test('a renewal the database cannot carry out', { skip: !databaseUrl && 'needs DEFT_TEST_DATABASE_URL on a disposable test database', timeout: 60_000 }, async (t) => {
  // The app under test finds this copy of web_sessions first, and every other table in public.
  const namespace = `refresh_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: databaseUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${namespace};
    CREATE TABLE ${namespace}.web_sessions (LIKE public.web_sessions INCLUDING ALL);
    ALTER TABLE ${namespace}.web_sessions DROP COLUMN refresh_rotated_at;`);
  const scoped = new URL(databaseUrl!);
  scoped.searchParams.set('options', `-c search_path=${namespace},public`);
  process.env.DATABASE_URL = scoped.toString();
  const { db, closeDb } = await import('../src/lib/db.js');
  const { env } = await import('../src/lib/env.js');
  const { orgs, users, orgMembers } = await import('@deft/db/schema');
  const { createWebSession } = await import('../src/lib/web-sessions.js');
  const { app } = await import('../src/index.js');
  const identity = { id: randomUUID(), org_id: randomUUID(), email: `${randomUUID()}@test.local` };
  t.after(async () => {
    process.env.DATABASE_URL = databaseUrl;
    await closeDb();
    await admin.query(`DROP SCHEMA ${namespace} CASCADE`);
    await admin.query('DELETE FROM org_members WHERE org_id=$1', [identity.org_id]);
    await admin.query('DELETE FROM users WHERE id=$1', [identity.id]);
    await admin.query('DELETE FROM orgs WHERE id=$1', [identity.org_id]);
    await admin.end();
  });
  await db.insert(orgs).values({ id: identity.org_id, name: 'Renewal unavailable', slug: `renewal-unavailable-${identity.org_id}` });
  await db.insert(users).values({ id: identity.id, name: 'Robin Vale', email: identity.email });
  await db.insert(orgMembers).values({ org_id: identity.org_id, user_id: identity.id, role: 'member' });

  const renew = async (refreshToken: string) => {
    const answer = await app.request('/api/auth/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshToken }) });
    return { status: answer.status, json: await answer.json() as Record<string, string> };
  };
  const session = await createWebSession(identity);
  const stored = async () => (await admin.query(`SELECT refresh_token_hash, revoked_at FROM ${namespace}.web_sessions`)).rows;
  const before = await stored();
  assert.equal(before.length, 1, 'the session is in the copy');

  await t.test('is a 503, logged without a token, and leaves the session as it was', async (sub) => {
    const logged: string[] = [];
    for (const method of ['error', 'warn', 'log'] as const) sub.mock.method(console, method, (...values: unknown[]) => { logged.push(values.map(String).join(' ')); });
    const answer = await renew(session.refreshToken);
    sub.mock.restoreAll();
    assert.equal(answer.status, 503, JSON.stringify(answer.json));
    assert.deepEqual(answer.json, { error: 'Database unavailable', code: 'DATABASE_UNAVAILABLE' });
    assert.deepEqual(await stored(), before);
    const text = logged.join('\n');
    assert.match(text, /POST \/api\/auth\/refresh \w+ code=42703/);
    for (const secret of [session.refreshToken, session.refreshToken.split('.')[2]!, before[0].refresh_token_hash, identity.email]) assert.ok(!text.includes(secret));
  });

  await t.test('a refused session is still a 401', async () => {
    const claims = jwt.decode(session.refreshToken) as Record<string, unknown>;
    const signed = (change: object, secret = env.JWT_REFRESH_SECRET) => jwt.sign({ ...claims, ...change }, secret);
    for (const [name, token] of Object.entries({
      'not a token': 'totally.garbage.jwt',
      'signed by someone else': signed({}, 'another-secret'),
      'out of date': signed({ exp: 1 }),
      'for another purpose': signed({ purpose: 'web-access' }),
      'without a session': signed({ sid: undefined }),
      'of a session that does not exist': signed({ sid: randomUUID() }),
    })) {
      const answer = await renew(token);
      assert.equal(answer.status, 401, name);
      assert.equal(answer.json.code, 'INVALID_TOKEN', name);
    }
  });

  await t.test('the same token renews once the database is ready', async () => {
    await admin.query(`ALTER TABLE ${namespace}.web_sessions ADD COLUMN refresh_rotated_at timestamptz`);
    const answer = await renew(session.refreshToken);
    assert.equal(answer.status, 200, JSON.stringify(answer.json));
  });
});

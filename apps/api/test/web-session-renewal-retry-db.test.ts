/**
 * A renewal whose answer was lost can be repeated: for 60 seconds the refresh
 * token that was replaced last answers with the same replacement. An older
 * token, or that one later, ends the session, and every kind of sign-out ends
 * both at once.
 *
 * Run: DEFT_TEST_DATABASE_URL=<disposable test db> pnpm --filter @deft/api test test/web-session-renewal-retry-db.test.ts
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mock, test } from 'node:test';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { isSafeTestDatabaseTarget } from './fixtures/safe-test-database-target.js';

const databaseUrl = isSafeTestDatabaseTarget(process.env.DEFT_TEST_DATABASE_URL, process.env.DATABASE_URL);
const PASSWORD = 'Renewal-retry-2026!';
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

test('a repeated session renewal', { skip: !databaseUrl && 'needs DEFT_TEST_DATABASE_URL on a disposable test database', timeout: 300_000 }, async (t) => {
  const hostedBefore = process.env.DEFT_HOSTED;
  delete process.env.DEFT_HOSTED;
  const { db, closeDb } = await import('../src/lib/db.js');
  const { env } = await import('../src/lib/env.js');
  const { users, orgs, orgMembers, webSessions } = await import('@deft/db/schema');
  const { createWebSession, revokeMemberWebSessions, webSessionEvents } = await import('../src/lib/web-sessions.js');
  const { authRoutes } = await import('../src/routes/auth.js');
  const { twoStepRoutes } = await import('../src/routes/two-step.js');
  const { twoStepCodeForStep, twoStepStepAt } = await import('../src/lib/two-step.js');
  const { memberRoutes } = await import('../src/routes/members.js');
  const { authMiddleware } = await import('../src/middleware/auth.js');
  t.after(async () => {
    if (hostedBefore === undefined) delete process.env.DEFT_HOSTED; else process.env.DEFT_HOSTED = hostedBefore;
    await closeDb();
  });

  const app = new Hono();
  app.route('/api/auth/two-step', twoStepRoutes);
  app.route('/api/auth', authRoutes);
  app.use('/api/*', authMiddleware);
  app.get('/api/probe', (c) => c.json({ ok: true }));
  app.route('/api/members', memberRoutes);
  const request = async (method: string, route: string, body?: unknown, token?: string) => {
    const res = await app.request(route, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: await res.json().catch(() => ({})) as Record<string, any> };
  };
  type Pair = { accessToken: string; refreshToken: string };
  const renew = (refreshToken: string) => request('POST', '/api/auth/refresh', { refreshToken });
  const renewed = async (refreshToken: string): Promise<Pair> => {
    const answer = await renew(refreshToken);
    assert.equal(answer.status, 200, JSON.stringify(answer.json));
    return answer.json as Pair;
  };
  const refused = async (refreshToken: string, message: string) => {
    const answer = await renew(refreshToken);
    assert.equal(answer.status, 401, message);
    assert.equal(answer.json.code, 'INVALID_TOKEN', message);
    assert.equal(answer.json.accessToken, undefined, message);
  };
  const works = async (pair: Pair, message: string) => assert.equal((await request('GET', '/api/probe', undefined, pair.accessToken)).status, 200, message);
  const stopped = async (pair: Pair, message: string) => assert.equal((await request('GET', '/api/probe', undefined, pair.accessToken)).status, 401, message);
  const sidOf = (pair: Pair) => (jwt.decode(pair.accessToken) as { sid: string }).sid;
  /** Runs `work` with the clock `ms` ahead. */
  const later = async <T>(ms: number, work: () => Promise<T>): Promise<T> => {
    mock.timers.enable({ apis: ['Date'], now: Date.now() + ms });
    try { return await work(); } finally { mock.timers.reset(); }
  };

  const passwordHash = await bcrypt.hash(PASSWORD, 4);
  const workspace = async () => {
    const id = randomUUID();
    await db.insert(orgs).values({ id, name: 'Renewal retry', slug: `renewal-retry-${id}` });
    return id;
  };
  const orgId = await workspace();
  const person = async (role: 'owner' | 'member' = 'member', org = orgId) => {
    const id = randomUUID();
    const email = `renewal-retry-${id}@test.local`;
    await db.insert(users).values({ id, name: 'Robin Vale', email, email_verified: true, password_hash: passwordHash });
    await db.insert(orgMembers).values({ org_id: org, user_id: id, role });
    return { id, email, org_id: org };
  };
  const owner = await person('owner');

  await t.test('a lost answer: the same token renews again and every window stays signed in', async () => {
    const first = await createWebSession(await person());
    const lost = await renewed(first.refreshToken);
    const again = await renewed(first.refreshToken);
    assert.equal(again.refreshToken, lost.refreshToken, 'the same replacement');
    await works(again, 'the window that asked again');
    await works(first, 'a window still on the access token before');
    await works(lost, 'the first answer, arriving late');
    const next = await renewed(lost.refreshToken);
    assert.notEqual(next.refreshToken, lost.refreshToken);
    await works(next, 'the session goes on renewing');
  });

  await t.test('an answer lost twice, up to the end of the minute', async () => {
    const first = await createWebSession(await person());
    const lost = await renewed(first.refreshToken);
    await later(20_000, () => renewed(first.refreshToken));
    const again = await later(58_000, () => renewed(first.refreshToken));
    assert.equal(again.refreshToken, lost.refreshToken);
    await works(await renewed(again.refreshToken), 'still signed in');
  });

  await t.test('61 seconds after its replacement the token ends the session, however often it was repeated', async () => {
    const first = await createWebSession(await person());
    const lost = await renewed(first.refreshToken);
    await later(50_000, () => renewed(first.refreshToken));
    const ended: string[] = [];
    const heard = (sid: string) => { ended.push(sid); };
    webSessionEvents.on('revoked', heard);
    t.after(() => webSessionEvents.off('revoked', heard));
    await later(61_000, () => refused(first.refreshToken, 'after the minute'));
    assert.deepEqual(ended, [sidOf(first)], 'open connections are told');
    await stopped(lost, 'the whole session is over');
    await refused(lost.refreshToken, 'its current token too');
  });

  await t.test('a clock set back does not lengthen the minute', async () => {
    const first = await createWebSession(await person());
    await later(3_600_000, () => renewed(first.refreshToken));
    await refused(first.refreshToken, 'an hour before its replacement');
  });

  await t.test('an older token ends the session at once', async () => {
    const first = await createWebSession(await person());
    const second = await renewed(first.refreshToken);
    const third = await renewed(second.refreshToken);
    assert.equal((await renewed(second.refreshToken)).refreshToken, third.refreshToken, 'the token before is accepted');
    await refused(first.refreshToken, 'the one before that is not');
    await stopped(third, 'the session is over');
    await refused(third.refreshToken, 'for its current token');
    await refused(second.refreshToken, 'and for the one before');
  });

  await t.test('windows that renew at once all get the same session', async () => {
    const first = await createWebSession(await person());
    const answers = await Promise.all(Array.from({ length: 5 }, () => renewed(first.refreshToken)));
    assert.equal(new Set(answers.map((answer) => answer.refreshToken)).size, 1, 'one replacement');
    for (const answer of answers) await works(answer, 'each window');
    await works(await renewed(answers[0]!.refreshToken), 'and the next renewal');
  });

  await t.test('a server started again answers the same', async () => {
    const first = await createWebSession(await person());
    const lost = await renewed(first.refreshToken);
    const other = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
      `const { rotateWebSession } = await import(${JSON.stringify(new URL('../src/lib/web-sessions.ts', import.meta.url).href)});
       console.log('ANSWER ' + (await rotateWebSession(process.env.RENEWAL_TOKEN)).refreshToken); process.exit(0);`],
    { encoding: 'utf8', timeout: 60_000, env: { ...process.env, JWT_SECRET: env.JWT_SECRET, JWT_REFRESH_SECRET: env.JWT_REFRESH_SECRET, RENEWAL_TOKEN: first.refreshToken } });
    assert.equal(/ANSWER (\S+)/.exec(other.stdout)?.[1], lost.refreshToken, other.stderr);
    await works(lost, 'still signed in');
  });

  await t.test('a renewal by a server that does not record the time leaves only its own token', async () => {
    const first = await createWebSession(await person());
    const second = await renewed(first.refreshToken);
    // What an older server writes: the new hash alone.
    const unrecorded = jwt.sign({ ...jwt.decode(second.refreshToken) as object, jti: randomUUID() }, env.JWT_REFRESH_SECRET);
    await db.update(webSessions).set({ refresh_token_hash: sha256(unrecorded) }).where(eq(webSessions.id, sidOf(first)));
    await works(await renewed(unrecorded), 'its token renews');
    const other = await createWebSession(await person());
    const next = await renewed(other.refreshToken);
    await db.update(webSessions).set({ refresh_token_hash: sha256('replaced elsewhere') }).where(eq(webSessions.id, sidOf(other)));
    await refused(other.refreshToken, 'the recorded time belongs to an earlier replacement');
    await stopped(next, 'the session is over');
  });

  await t.test('a token from before the upgrade renews, and its renewal can be repeated', async () => {
    const first = await createWebSession(await person());
    // As the server signed it before: with an issue time. The row has no renewal time yet.
    const { exp, ...claims } = jwt.decode(first.refreshToken) as Record<string, unknown> & { exp: number };
    const earlier = jwt.sign({ ...claims, jti: randomUUID() }, env.JWT_REFRESH_SECRET, { algorithm: 'HS256', expiresIn: exp - Math.floor(Date.now() / 1000) });
    assert.ok((jwt.decode(earlier) as { iat?: number }).iat);
    await db.$client.query('UPDATE web_sessions SET refresh_token_hash=$2, refresh_rotated_at=NULL WHERE id=$1', [sidOf(first), sha256(earlier)]);
    const lost = await renewed(earlier);
    const again = await renewed(earlier);
    assert.equal(again.refreshToken, lost.refreshToken, 'the same replacement');
    await works(again, 'signed in');
    await works(await renewed(again.refreshToken), 'and the next renewal');
    await refused(earlier, 'by now it is an older token');
  });

  await t.test('a renewal at the same moment as a sign-out or a password change leaves no token alive', async (moments) => {
    type Who = Awaited<ReturnType<typeof person>>;
    const ends: Record<string, (who: Who, pair: Pair) => Promise<{ status: number; json: unknown }>> = {
      'sign-out': (_who, pair) => request('POST', '/api/auth/logout', { refreshToken: pair.refreshToken }),
      'password change': (_who, pair) => request('PATCH', '/api/auth/password', { current_password: PASSWORD, new_password: `${PASSWORD}-new` }, pair.accessToken),
    };
    /** Both wait for the session's row, in this order, and go on in it once it is free. */
    const together = async <A, B>(sid: string, one: () => Promise<A>, two: () => Promise<B>): Promise<[A, B]> => {
      const holder = await db.$client.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM web_sessions WHERE id=$1 FOR UPDATE', [sid]);
        const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() AS pid');
        const waiting = async (count: number) => {
          for (let look = 0; look < 500; look++) {
            // Directly behind the holder, or behind the one that is.
            const { rows } = await db.$client.query(`WITH first AS (SELECT pid FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid)))
              SELECT count(*)::int AS count FROM pg_stat_activity WHERE pid IN (SELECT pid FROM first) OR pg_blocking_pids(pid) && ARRAY(SELECT pid FROM first)`, [pid]);
            if (rows[0].count === count) return;
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          throw new Error(`${count} did not come to wait for the session`);
        };
        const first = one();
        first.catch(() => {});
        await waiting(1);
        const second = two();
        second.catch(() => {});
        await waiting(2);
        await holder.query('COMMIT');
        return await Promise.all([first, second]);
      } finally {
        await holder.query('ROLLBACK').catch(() => {});
        holder.release();
      }
    };
    for (const [name, end] of Object.entries(ends)) {
      await moments.test(`${name} just after the renewal`, async () => {
        const who = await person();
        const before = await createWebSession(who);
        const [renewal, ended] = await together(sidOf(before), () => renew(before.refreshToken), () => end(who, before));
        assert.equal(renewal.status, 200, JSON.stringify(renewal.json));
        assert.equal(ended.status, 200, JSON.stringify(ended.json));
        const now = renewal.json as Pair;
        for (const pair of [before, now]) await stopped(pair, 'access stops');
        await refused(now.refreshToken, 'the new token');
        await refused(before.refreshToken, 'the token before');
      });
      await moments.test(`${name} just before the renewal`, async () => {
        const who = await person();
        const first = await createWebSession(who);
        const before = await renewed(first.refreshToken);
        const [ended, renewal] = await together(sidOf(before), () => end(who, before), () => renew(before.refreshToken));
        assert.equal(ended.status, 200, JSON.stringify(ended.json));
        assert.equal(renewal.status, 401, 'nothing is renewed');
        assert.equal(renewal.json.accessToken, undefined);
        for (const pair of [first, before]) await stopped(pair, 'access stops');
        await refused(before.refreshToken, 'the current token');
        await refused(first.refreshToken, 'the token before');
      });
    }
  });

  await t.test('no token is stored', async () => {
    const first = await createWebSession(await person());
    const next = await renewed(first.refreshToken);
    const row = JSON.stringify((await db.$client.query('SELECT * FROM web_sessions WHERE id=$1', [sidOf(first)])).rows[0]);
    for (const token of [first.refreshToken, next.refreshToken, next.accessToken]) {
      assert.ok(!row.includes(token) && !row.includes(token.split('.')[2]!), 'neither a token nor its signature');
    }
  });

  await t.test('every kind of sign-out ends both tokens at once', async (kinds) => {
    const ways: Record<string, (who: Awaited<ReturnType<typeof person>>, before: Pair, now: Pair) => Promise<unknown>> = {
      'sign-out with the current token': async (_who, _before, now) => assert.equal((await request('POST', '/api/auth/logout', { refreshToken: now.refreshToken })).status, 200),
      'sign-out with the token before': async (_who, before) => assert.equal((await request('POST', '/api/auth/logout', { refreshToken: before.refreshToken })).status, 200),
      'password change': async (_who, _before, now) => {
        const changed = await request('PATCH', '/api/auth/password', { current_password: PASSWORD, new_password: `${PASSWORD}-new` }, now.accessToken);
        assert.equal(changed.status, 200, JSON.stringify(changed.json));
      },
      'password reset': async (who) => {
        const token = jwt.sign({ id: who.id, email: who.email, org_id: orgId, purpose: 'password-reset', password_version: 0, issued_by: owner.id, jti: randomUUID() }, env.JWT_SECRET, { expiresIn: '1h' });
        const reset = await request('POST', '/api/auth/reset-password', { token, password: `${PASSWORD}-reset` });
        assert.equal(reset.status, 200, JSON.stringify(reset.json));
      },
      'removal from the workspace': async (who) => {
        const removed = await request('DELETE', `/api/members/${who.id}`, undefined, (await createWebSession(owner)).accessToken);
        assert.equal(removed.status, 200, JSON.stringify(removed.json));
      },
      'the end of every session in the workspace': (who) => revokeMemberWebSessions(orgId, who.id),
      'two-step verification set up in another session, which signs out everywhere else': async (who) => {
        const other = await createWebSession(who);
        const started = await request('POST', '/api/auth/two-step/enrol/start', { current_password: PASSWORD }, other.accessToken);
        assert.equal(started.status, 200, JSON.stringify(started.json));
        const code = twoStepCodeForStep(started.json.secret, twoStepStepAt(Date.now()));
        const confirmed = await request('POST', '/api/auth/two-step/enrol/confirm', { code }, other.accessToken);
        assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
      },
    };
    for (const [name, end] of Object.entries(ways)) {
      await kinds.test(name, async () => {
        const who = await person();
        const before = await createWebSession(who);
        const now = await renewed(before.refreshToken);
        await end(who, before, now);
        await stopped(now, 'access stops');
        await refused(before.refreshToken, 'the token before');
        await refused(now.refreshToken, 'the current token');
        await refused(before.refreshToken, 'and it stays that way');
      });
    }
    await kinds.test('deactivation', async () => {
      const who = await person();
      const before = await createWebSession(who);
      const now = await renewed(before.refreshToken);
      await db.update(orgMembers).set({ is_active: false }).where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, who.id)));
      for (const pair of [before, now]) assert.equal((await renew(pair.refreshToken)).status, 403);
    });
    await kinds.test('an account that is no longer a person’s', async () => {
      const who = await person();
      const before = await createWebSession(who);
      const now = await renewed(before.refreshToken);
      await db.update(users).set({ kind: 'agent', is_agent: true }).where(eq(users.id, who.id));
      await refused(before.refreshToken, 'the token before');
      await refused(now.refreshToken, 'the current token');
    });
  });

  await t.test('another workspace: its session is neither renewed nor ended', async () => {
    const who = await person();
    const otherOrg = await workspace();
    await db.insert(orgMembers).values({ org_id: otherOrg, user_id: who.id, role: 'member' });
    const here = await createWebSession(who);
    const there = await createWebSession({ ...who, org_id: otherOrg });
    const now = await renewed(here.refreshToken);
    // The token before, naming the other workspace.
    const moved = jwt.sign({ ...jwt.decode(here.refreshToken) as object, org_id: otherOrg }, env.JWT_REFRESH_SECRET);
    await refused(moved, 'a session of this workspace does not answer there');
    assert.equal((jwt.decode((await renewed(here.refreshToken)).accessToken) as { org_id: string }).org_id, orgId);
    await works(now, 'this workspace');
    await works(there, 'the other workspace');
    await later(61_000, () => refused(here.refreshToken, 'ended here'));
    await works(there, 'the other workspace goes on');
    await works(await renewed(there.refreshToken), 'and renews');
  });
});

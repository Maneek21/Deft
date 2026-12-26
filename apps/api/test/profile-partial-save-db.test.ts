/**
 * Saving a profile or a status changes only the fields that were sent.
 *
 * Run: DEFT_TEST_DATABASE_URL=<disposable test db> pnpm --filter @deft/api test test/profile-partial-save-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { isSafeTestDatabaseTarget } from './fixtures/safe-test-database-target.js';

const databaseUrl = isSafeTestDatabaseTarget(process.env.DEFT_TEST_DATABASE_URL, process.env.DATABASE_URL);

test('a save changes only what it sends', { skip: !databaseUrl && 'needs DEFT_TEST_DATABASE_URL on a disposable test database', timeout: 120_000 }, async (t) => {
  const { db, closeDb } = await import('../src/lib/db.js');
  const { users, orgs, orgMembers } = await import('@deft/db/schema');
  const { authRoutes } = await import('../src/routes/auth.js');
  const { userStatusRoutes } = await import('../src/routes/user-status.js');
  const { authMiddleware } = await import('../src/middleware/auth.js');
  const { createWebSession } = await import('../src/lib/web-sessions.js');
  t.after(() => closeDb());

  const app = new Hono();
  app.route('/api/auth', authRoutes);
  app.use('/api/*', authMiddleware);
  app.route('/api/users', userStatusRoutes);

  const [orgId, userId] = [randomUUID(), randomUUID()];
  const email = `partial-${userId}@test.local`;
  await db.insert(orgs).values({ id: orgId, name: 'Partial saves', slug: `partial-${orgId}` });
  await db.insert(users).values({ id: userId, name: 'Priya Raman', email, email_verified: true });
  await db.insert(orgMembers).values({ org_id: orgId, user_id: userId, role: 'member' });
  const { accessToken } = await createWebSession({ id: userId, email, org_id: orgId });

  const save = async (path: string, body: unknown, method = 'PATCH') => {
    const res = await app.request(path, {
      method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` }, body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as Record<string, any> };
  };
  const stored = async () => (await db.select().from(users).where(eq(users.id, userId)))[0]!;
  const status = async () => {
    const { status_emoji, status_text, status_expires_at } = await stored();
    return [status_emoji, status_text, status_expires_at?.toISOString() ?? null];
  };
  const later = new Date(Date.now() + 3_600_000).toISOString();
  const lunch = { emoji: '🍜', text: 'Lunch', expires_at: later };

  await t.test('a profile save leaves the status and its end time', async () => {
    assert.equal((await save('/api/users/status', lunch)).status, 200);
    assert.equal((await save('/api/auth/me', { title: 'Buyer' })).status, 200);
    assert.deepEqual(await status(), ['🍜', 'Lunch', later]);
  });

  await t.test('a status field that is not sent stays, the end time too', async () => {
    await save('/api/users/status', lunch);
    assert.equal((await save('/api/users/status', { text: 'Long lunch' })).status, 200);
    assert.deepEqual(await status(), ['🍜', 'Long lunch', later]);
    await save('/api/users/status', { emoji: '🥪' });
    assert.deepEqual(await status(), ['🥪', 'Long lunch', later]);
    await save('/api/users/status', { expires_at: null });
    assert.deepEqual(await status(), ['🥪', 'Long lunch', null]);
  });

  await t.test('a save that sends no status field changes nothing', async () => {
    await save('/api/users/status', lunch);
    const answer = await save('/api/users/status', {});
    assert.deepEqual([answer.status, answer.json.code], [400, 'EMPTY_UPDATE']);
    assert.deepEqual(await status(), ['🍜', 'Lunch', later]);
  });

  await t.test('a status that is over gives nothing to the next one', async () => {
    await save('/api/users/status', { ...lunch, expires_at: new Date(Date.now() - 60_000).toISOString() });
    await save('/api/users/status', { text: 'In the field' });
    assert.deepEqual(await status(), [null, 'In the field', null]);
  });

  await t.test('a marker or a text alone takes nothing from Do Not Disturb', async () => {
    for (const [sent, kept] of [
      [{ text: 'In the field' }, [null, 'In the field', null]], [{ emoji: '🥪' }, ['🥪', null, null]], [{ text: null }, [null, null, null]],
      [{ emoji: '🥪', expires_at: later }, ['🥪', null, later]],
      [{ expires_at: later }, ['🌙', 'Do Not Disturb', later]],
    ] as const) {
      await save('/api/users/dnd', { enabled: true });
      assert.equal((await save('/api/users/status', sent)).status, 200);
      assert.deepEqual(await status(), kept, JSON.stringify(sent));
    }
    // One that is over gives nothing either, also when only its marker is replaced.
    await save('/api/users/status', { ...lunch, expires_at: new Date(Date.now() - 60_000).toISOString() });
    await save('/api/users/status', { emoji: '🥪' });
    assert.deepEqual(await status(), ['🥪', null, null]);
  });

  await t.test('spaces around a marker and a text go, only spaces is empty, and both have a longest length', async () => {
    await save('/api/users/status', { emoji: ' 🍜 ', text: '  Lunch  ', expires_at: later });
    assert.deepEqual(await status(), ['🍜', 'Lunch', later]);
    await save('/api/users/status', { emoji: '  ', text: ' \n ' });
    assert.deepEqual(await status(), [null, null, null]);
    const [marker, text] = ['m'.repeat(32), 't'.repeat(10_000)];
    assert.equal((await save('/api/users/status', { emoji: ` ${marker} `, text: ` ${text} ` })).status, 200);
    assert.deepEqual(await status(), [marker, text, null]);
    for (const body of [{ emoji: `${marker}m` }, { text: `${text}t` }]) {
      const answer = await save('/api/users/status', body);
      assert.deepEqual([answer.status, answer.json.code], [400, 'VALIDATION_ERROR']);
    }
    assert.deepEqual(await status(), [marker, text, null], 'a refused one changes nothing');
  });

  await t.test('emptying the marker and the text clears the end time', async () => {
    await save('/api/users/status', lunch);
    await save('/api/users/status', { emoji: null, text: null });
    assert.deepEqual(await status(), [null, null, null]);
  });

  await t.test('wrong input is refused', async () => {
    for (const body of [null, [], { text: 5 }, { emoji: {} }, { expires_at: 'soon' }]) {
      assert.deepEqual([(await save('/api/users/status', body)).status], [400], JSON.stringify(body));
    }
  });

  await t.test('a time zone is one the workspace takes too', async () => {
    assert.equal((await save('/api/auth/me', { timezone: 'Asia/Kolkata' })).status, 200);
    for (const timezone of ['Nowhere/City', 'Mars/Olympus', '+05:30', 'Europe/Paris; --', '']) {
      const answer = await save('/api/auth/me', { title: 'Not saved', timezone });
      assert.deepEqual([answer.status, answer.json.code], [400, 'VALIDATION_ERROR'], timezone);
    }
    assert.deepEqual([(await stored()).timezone, (await stored()).title === 'Not saved'], ['Asia/Kolkata', false]);
  });

  await t.test('someone who already has an unknown time zone can save the rest', async () => {
    await db.update(users).set({ timezone: 'Nowhere/City' }).where(eq(users.id, userId));
    assert.equal((await save('/api/auth/me', { title: 'Lead buyer' })).status, 200);
    assert.equal((await save('/api/auth/me', { name: 'Priya R.', timezone: 'Nowhere/City' })).status, 200);
    assert.equal((await save('/api/auth/me', { timezone: 'Sun' })).status, 400);
    assert.deepEqual([(await stored()).timezone, (await stored()).name], ['Nowhere/City', 'Priya R.']);
    assert.equal((await save('/api/auth/me', { timezone: 'Europe/Paris' })).status, 200);
  });

  await t.test('two windows saving different fields keep both, also at the same moment', async () => {
    const photo = '/avatars/avatar-08-elf.png';
    await save('/api/auth/me', { avatar_url: photo, timezone: 'Asia/Tokyo' });
    await save('/api/auth/me', { title: 'Lead buyer' });
    for (let round = 0; round < 5; round++) {
      await save('/api/auth/me', { notification_preferences: { channels: { chat: true, tasks: true, calendar: true, agents: true } }, notification_keywords: [] });
      const answers = await Promise.all([
        save('/api/auth/me', { notification_preferences: { channels: { chat: false } } }),
        save('/api/auth/me', { notification_preferences: { channels: { tasks: false } } }),
        save('/api/auth/me', { notification_preferences: { push: { agents: false } } }),
        save('/api/auth/me', { notification_keywords: ['harvest'] }),
      ]);
      assert.deepEqual(answers.map((answer) => answer.status), [200, 200, 200, 200]);
      const row = await stored();
      assert.deepEqual(row.notification_preferences.channels, { chat: false, tasks: false, approvals: true, calendar: true, agents: true });
      assert.equal(row.notification_preferences.push.agents, false);
      assert.deepEqual([row.notification_preferences.keywords, row.notification_keywords], [['harvest'], ['harvest']]);
    }
    const row = await stored();
    assert.deepEqual([row.avatar_url, row.timezone, row.title], [photo, 'Asia/Tokyo', 'Lead buyer']);
  });
});

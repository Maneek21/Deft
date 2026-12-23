/**
 * Two faults of an invited person's first day, against a real database: a
 * guest was put in the workspace's default spaces, and an address typed with a
 * different letter case found no account.
 *
 * Run: DEFT_TEST_DATABASE_URL=<disposable test db> pnpm --filter @deft/api test test/guest-default-spaces-and-email-case-db.test.ts
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Hono } from 'hono';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { isSafeTestDatabaseTarget } from './fixtures/safe-test-database-target.js';
import { ensureTwoStepTables } from './fixtures/two-step-tables.js';

const databaseUrl = isSafeTestDatabaseTarget(process.env.DEFT_TEST_DATABASE_URL, process.env.DATABASE_URL);
const PASSWORD = 'First-day-2026!';
type Json = Record<string, any>;

test('an invited person\'s first day', { skip: !databaseUrl && 'needs DEFT_TEST_DATABASE_URL on a disposable test database', timeout: 300_000 }, async (t) => {
  const hostedBefore = process.env.DEFT_HOSTED;
  delete process.env.DEFT_HOSTED;
  await ensureTwoStepTables(databaseUrl!);

  const { db, closeDb } = await import('../src/lib/db.js');
  const { users, orgs, orgMembers, invites, messages, spaces, spaceMembers } = await import('@deft/db/schema');
  const { authRoutes } = await import('../src/routes/auth.js');
  const { inviteRoutes } = await import('../src/routes/invites.js');
  const { memberRoutes } = await import('../src/routes/members.js');
  const { authMiddleware } = await import('../src/middleware/auth.js');
  const { lockRoomAccessChange } = await import('../src/lib/room-access-lock.js');

  t.after(async () => {
    if (hostedBefore === undefined) delete process.env.DEFT_HOSTED; else process.env.DEFT_HOSTED = hostedBefore;
    await closeDb();
  });

  // Mounted the way index.ts mounts them.
  const app = new Hono();
  app.route('/api/auth', authRoutes);
  app.route('/api/invites', inviteRoutes);
  app.use('/api/*', authMiddleware);
  app.route('/api/members', memberRoutes);

  const request = async (method: string, path: string, body?: unknown, bearer?: string) => {
    const res = await app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: await res.json().catch(() => ({})) as Json };
  };

  const run = randomUUID().slice(0, 8);
  const passwordHash = await bcrypt.hash(PASSWORD, 4);
  const orgId = randomUUID();
  await db.insert(orgs).values({ id: orgId, name: 'First day', slug: `first-day-${orgId}` });
  const person = async (email: string, role: 'owner' | 'member' = 'member') => {
    const id = randomUUID();
    await db.insert(users).values({ id, name: 'Person', email, email_verified: true, password_hash: passwordHash });
    await db.insert(orgMembers).values({ org_id: orgId, user_id: id, role });
    return id;
  };
  const ownerId = await person(`first-day-owner-${run}@test.local`, 'owner');
  const [general, news, chosen] = [randomUUID(), randomUUID(), randomUUID()];
  await db.insert(spaces).values([
    { id: general, org_id: orgId, name: 'general', type: 'public', is_default: true, created_by: ownerId },
    { id: news, org_id: orgId, name: 'news', type: 'public', is_default: true, created_by: ownerId },
    { id: chosen, org_id: orgId, name: 'client room', type: 'public', created_by: ownerId },
  ]);
  const login = (email: string, password = PASSWORD) => request('POST', '/api/auth/login', { email, password });
  const owner = (await login(`first-day-owner-${run}@test.local`)).json.accessToken as string;
  assert.ok(owner, 'the owner signs in');
  const roomsOf = async (userId: string) => (await db.select({ id: spaceMembers.space_id }).from(spaceMembers)
    .where(and(eq(spaceMembers.user_id, userId), inArray(spaceMembers.space_id, [general, news, chosen])))).map((row) => row.id).sort();
  const invite = (email: string, role: string) => request('POST', '/api/members/invite', { email, role }, owner);
  const accountsWith = async (email: string) => (await db.select({ id: users.id }).from(users).where(sql`lower(${users.email}) = ${email}`)).length;

  await t.test('a guest is invited into no space; a member into the default ones', async () => {
    const guest = await invite(`guest-${run}@test.local`, 'guest');
    assert.equal(guest.status, 201);
    assert.deepEqual(await roomsOf(guest.json.user_id), []);
    const member = await invite(`member-${run}@test.local`, 'member');
    assert.equal(member.status, 201);
    assert.deepEqual(await roomsOf(member.json.user_id), [general, news].sort());
  });

  await t.test('a guest made a member joins the default spaces and keeps the room they had', async () => {
    const guest = await invite(`promoted-${run}@test.local`, 'guest');
    const id = guest.json.user_id as string;
    await db.insert(spaceMembers).values([{ space_id: chosen, user_id: id }, { space_id: news, user_id: id }]);
    assert.equal((await request('PATCH', `/api/members/${id}`, { role: 'member' }, owner)).status, 200);
    assert.deepEqual(await roomsOf(id), [general, news, chosen].sort());
  });

  await t.test('a guest can be posting in a default space while they are made a member', async () => {
    const id = (await invite(`posting-${run}@test.local`, 'guest')).json.user_id as string;
    await db.insert(spaceMembers).values({ space_id: general, user_id: id });
    const roleOf = async () => (await db.select({ role: orgMembers.role }).from(orgMembers).where(eq(orgMembers.user_id, id)))[0]!.role;
    let change: ReturnType<typeof request> | undefined;
    await db.transaction(async (tx) => {
      // A message locks its space first and its author second.
      await tx.select({ id: spaces.id }).from(spaces).where(eq(spaces.id, general)).for('update');
      change = request('PATCH', `/api/members/${id}`, { role: 'member' }, owner);
      for (let i = 0; i < 100 && await roleOf() === 'guest'; i++) await new Promise((resolve) => setTimeout(resolve, 50));
      await tx.insert(messages).values({ org_id: orgId, space_id: general, user_id: id, content: 'hello' });
    });
    assert.equal((await change!).status, 200);
    assert.deepEqual(await roomsOf(id), [general, news].sort());
  });

  await t.test('someone removed again before they join the default spaces stays out of them', async () => {
    const email = `leaving-${run}@test.local`;
    const id = (await invite(email, 'member')).json.user_id as string;
    assert.equal((await request('DELETE', `/api/members/${id}`, {}, owner)).status, 200);
    const isActive = async () => (await db.select({ active: orgMembers.is_active }).from(orgMembers).where(eq(orgMembers.user_id, id)))[0]!.active;
    let again: ReturnType<typeof request> | undefined;
    await db.transaction(async (tx) => {
      // A removal takes this lock first and holds it until it is done.
      await lockRoomAccessChange(tx, orgId, id);
      again = invite(email, 'member');
      for (let i = 0; i < 100 && !(await isActive()); i++) await new Promise((resolve) => setTimeout(resolve, 50));
      await new Promise((resolve) => setTimeout(resolve, 300));
      await tx.update(orgMembers).set({ is_active: false }).where(eq(orgMembers.user_id, id));
    });
    assert.equal((await again!).status, 201);
    assert.deepEqual(await roomsOf(id), []);
  });

  await t.test('sign-in ignores letter case in the email, in both directions', async () => {
    const lower = await person(`mei-${run}@test.local`);
    const mixed = await person(`Asha-${run}@Test.local`);
    assert.equal((await login(`Mei-${run}@Test.Local`)).json.user?.id, lower);
    assert.equal((await login(`asha-${run}@test.local`)).json.user?.id, mixed);
    assert.equal((await login(`MEI-${run}@test.local`, 'wrong-password')).status, 401);
  });

  await t.test('two accounts that differ only in case: each signs in as typed, a third spelling as neither', async () => {
    const one = await person(`twin-${run}@test.local`);
    const two = await person(`Twin-${run}@test.local`);
    assert.equal((await login(`twin-${run}@test.local`)).json.user?.id, one);
    assert.equal((await login(`Twin-${run}@test.local`)).json.user?.id, two);
    const neither = await login(`TWIN-${run}@test.local`);
    const unknown = await login(`nobody-${run}@test.local`);
    assert.deepEqual([neither.status, neither.json], [unknown.status, unknown.json]);
    // Nor does an invite in a third spelling make a third account.
    const refused = await invite(`TWIN-${run}@test.local`, 'member');
    assert.deepEqual([refused.status, refused.json.code], [409, 'EMAIL_AMBIGUOUS']);
    assert.equal(await accountsWith(`twin-${run}@test.local`), 2);
  });

  await t.test('one new address invited twice at once, in two letter cases, is one account', async () => {
    const both = await Promise.all([invite(`Nia-${run}@test.local`, 'member'), invite(`nia-${run}@test.local`, 'member')]);
    assert.deepEqual(both.map((answer) => answer.status).sort(), [201, 409]);
    assert.equal(await accountsWith(`nia-${run}@test.local`), 1);
  });

  await t.test('an invite in another letter case finds the same person, and its link can be renewed', async () => {
    const email = `kofi-${run}@test.local`;
    const id = (await invite(email, 'member')).json.user_id as string;
    assert.equal((await invite(`Kofi-${run}@test.local`, 'member')).status, 409, 'already a member, not a second account');
    assert.equal(await accountsWith(email), 1);

    // Removed, then invited again as "Kofi@": the link is for the account they had, and removing them again ends it.
    const remove = async () => assert.equal((await request('DELETE', `/api/members/${id}`, {}, owner)).status, 200);
    const pending = () => db.select({ id: invites.id }).from(invites)
      .where(and(eq(invites.org_id, orgId), sql`lower(${invites.email}) = ${email}`));
    for (let i = 0; i < 2; i++) {
      await remove();
      assert.deepEqual(await pending(), []);
      const again = await invite(`Kofi-${run}@test.local`, 'member');
      assert.deepEqual([again.status, again.json.user_id], [201, id]);
    }
    const [row] = await pending();
    const renewed = await request('POST', `/api/members/invites/${row!.id}/reissue`, {}, owner);
    assert.equal(renewed.status, 200);
    const token = decodeURIComponent(new URL(renewed.json.invite_url).hash.replace('#token=', ''));
    const accepted = await request('POST', '/api/invites/accept', { token, password: PASSWORD });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
    assert.equal((await login(`KOFI-${run}@test.local`)).json.user?.id, id);
  });
});

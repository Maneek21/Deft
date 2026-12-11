/**
 * Agent accounts can't sign in or receive password links, against a real
 * database. An account whose kind isn't 'human' (Defty, an agent employee)
 * gets no recovery link, no password from a reset or an invite, no session
 * from a login or a refresh, and every answer is the one an unknown account
 * gets. Defty's email can't be used to sign up or be invited, in any case.
 *
 * Run: DEFT_TEST_DATABASE_URL=<disposable test db> pnpm --filter @deft/api test test/agent-accounts-sign-in-db.test.ts
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { Hono } from 'hono';
import { and, eq, gte, isNull, sql } from 'drizzle-orm';
import { isSafeTestDatabaseTarget } from './fixtures/safe-test-database-target.js';
import { ensureTwoStepTables } from './fixtures/two-step-tables.js';

const databaseUrl = isSafeTestDatabaseTarget(process.env.DEFT_TEST_DATABASE_URL, process.env.DATABASE_URL);
const PASSWORD = 'Agent-accounts-2026!';
type Json = Record<string, any>;

test('agent accounts can\'t sign in or receive password links', { skip: !databaseUrl && 'needs DEFT_TEST_DATABASE_URL on a disposable test database', timeout: 300_000 }, async (t) => {
  const hostedBefore = process.env.DEFT_HOSTED;
  delete process.env.DEFT_HOSTED;
  await ensureTwoStepTables(databaseUrl!);

  const { db, closeDb } = await import('../src/lib/db.js');
  const { env } = await import('../src/lib/env.js');
  const { users, orgs, orgMembers, invites, webSessions } = await import('@deft/db/schema');
  const { closeAgentAccountSignIn } = await import('../src/lib/account-sign-in.js');
  const { authRoutes } = await import('../src/routes/auth.js');
  const { inviteRoutes } = await import('../src/routes/invites.js');
  const { memberRoutes } = await import('../src/routes/members.js');
  const { authMiddleware } = await import('../src/middleware/auth.js');
  const { DEFTY_EMAIL } = await import('../src/lib/defty-identity.js');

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
    const text = await res.text();
    let json: Json = {};
    try { json = JSON.parse(text) as Json; } catch { /* not JSON */ }
    return { status: res.status, json };
  };
  const answer = (res: { status: number; json: Json }) => ({ status: res.status, json: res.json });

  // Rows this run makes: an earlier run on the same database may have left others.
  const startedAt = new Date(Date.now() - 60_000);
  const passwordHash = await bcrypt.hash(PASSWORD, 4);
  const orgId = randomUUID();
  await db.insert(orgs).values({ id: orgId, name: 'Agent accounts', slug: `agent-accounts-${orgId}` });

  const ownerId = randomUUID();
  const ownerEmail = `agent-accounts-owner-${ownerId}@test.local`;
  await db.insert(users).values({ id: ownerId, name: 'Owner', email: ownerEmail, email_verified: true, password_hash: passwordHash });
  await db.insert(orgMembers).values({ org_id: orgId, user_id: ownerId, role: 'owner' });
  const ownerLogin = await request('POST', '/api/auth/login', { email: ownerEmail, password: PASSWORD });
  const owner = ownerLogin.json.accessToken as string;
  assert.ok(owner, 'the owner signs in');

  /** An agent account in this workspace. `password` gives it a known password, as an older install might have. */
  async function agentAccount(options: { password?: boolean; active?: boolean } = {}) {
    const id = randomUUID();
    const email = `agent-accounts-agent-${id}@test.local`;
    await db.insert(users).values({
      id, name: 'Helper agent', email, kind: 'agent', is_agent: true, email_verified: true,
      password_hash: options.password === false ? null : passwordHash,
    });
    await db.insert(orgMembers).values({ org_id: orgId, user_id: id, role: 'member', is_active: options.active ?? true });
    return { id, email };
  }
  const passwordOf = async (id: string) => (await db.select({ hash: users.password_hash }).from(users).where(eq(users.id, id)).limit(1))[0]?.hash ?? null;

  await t.test('recovery link: an agent gets none, with the answer an unknown member gets', async () => {
    const agent = await agentAccount();
    const unknown = await request('POST', `/api/members/${randomUUID()}/recovery-url`, {}, owner);
    assert.equal(unknown.status, 404);
    const refused = await request('POST', `/api/members/${agent.id}/recovery-url`, {}, owner);
    assert.deepEqual(answer(refused), answer(unknown), 'the same answer as for an unknown member');
    assert.equal(refused.json.recovery_url, undefined, 'no link');
  });

  await t.test('reset: a recovery link made for an agent sets no password', async () => {
    const agent = await agentAccount();
    const before = await passwordOf(agent.id);
    const [account] = await db.select({ version: users.password_version }).from(users).where(eq(users.id, agent.id)).limit(1);
    // A link as an earlier release would have made it.
    const token = jwt.sign({ id: agent.id, email: agent.email, org_id: orgId, purpose: 'password-reset', password_version: account!.version, issued_by: ownerId },
      env.JWT_SECRET, { expiresIn: '1h' });
    const garbage = await request('POST', '/api/auth/reset-password', { token: 'not-a-token', password: 'New-password-2026!' });
    const refused = await request('POST', '/api/auth/reset-password', { token, password: 'New-password-2026!' });
    assert.deepEqual(answer(refused), answer(garbage), 'the same answer as for a link that is no good');
    assert.equal(await passwordOf(agent.id), before, 'the password is unchanged');
  });

  await t.test('login: an agent with a password gets no session, with the answer an unknown account gets', async () => {
    const agent = await agentAccount();
    const unknown = await request('POST', '/api/auth/login', { email: `nobody-${randomUUID()}@test.local`, password: PASSWORD });
    assert.equal(unknown.status, 401);
    const refused = await request('POST', '/api/auth/login', { email: agent.email, password: PASSWORD });
    assert.deepEqual(answer(refused), answer(unknown), 'the same answer as for an unknown account');
    assert.equal(refused.json.accessToken, undefined);
    assert.equal(refused.json.two_step, undefined);
  });

  await t.test('refresh: a session an agent account already holds is not renewed', async () => {
    const id = randomUUID();
    const email = `agent-accounts-turned-${id}@test.local`;
    await db.insert(users).values({ id, name: 'Turned agent', email, email_verified: true, password_hash: passwordHash });
    await db.insert(orgMembers).values({ org_id: orgId, user_id: id, role: 'member' });
    const login = await request('POST', '/api/auth/login', { email, password: PASSWORD });
    assert.ok(login.json.refreshToken, 'signed in while a person');
    await db.update(users).set({ kind: 'agent', is_agent: true }).where(eq(users.id, id));
    const garbage = await request('POST', '/api/auth/refresh', { refreshToken: 'not-a-token' });
    const refreshed = await request('POST', '/api/auth/refresh', { refreshToken: login.json.refreshToken });
    assert.deepEqual(answer(refreshed), answer(garbage), 'the answer a refresh token that is no good gets');
    assert.equal(refreshed.json.accessToken, undefined, 'no new session');
    const open = await db.select({ id: webSessions.id }).from(webSessions)
      .where(and(eq(webSessions.user_id, id), isNull(webSessions.revoked_at)));
    assert.equal(open.length, 0, 'the session is ended');
  });

  await t.test('invite: an agent account is not invited, and no link is made', async () => {
    const agent = await agentAccount({ password: false, active: false });
    const invalid = await request('POST', '/api/members/invite', { email: 'not-an-email', role: 'member' }, owner);
    assert.equal(invalid.status, 400);
    const refused = await request('POST', '/api/members/invite', { email: agent.email, role: 'member' }, owner);
    assert.deepEqual(answer(refused), answer(invalid), 'the answer a bad email gets');
    const [membership] = await db.select({ active: orgMembers.is_active }).from(orgMembers)
      .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, agent.id))).limit(1);
    assert.equal(membership!.active, false, 'the agent is not made an active member');
    const links = await db.select({ id: invites.id }).from(invites).where(and(eq(invites.org_id, orgId), eq(invites.email, agent.email)));
    assert.equal(links.length, 0, 'no invite link');
  });

  await t.test('invite: Defty\'s email is reserved, in any letter case', async () => {
    const invalid = await request('POST', '/api/members/invite', { email: 'not-an-email', role: 'member' }, owner);
    for (const email of [DEFTY_EMAIL, DEFTY_EMAIL.toUpperCase(), DEFTY_EMAIL.replace('deft', 'Deft')]) {
      const refused = await request('POST', '/api/members/invite', { email, role: 'member' }, owner);
      assert.deepEqual(answer(refused), answer(invalid), `${email}: the answer a bad email gets`);
      const links = await db.select({ id: invites.id }).from(invites)
        .where(and(eq(invites.org_id, orgId), sql`lower(${invites.email}) = ${DEFTY_EMAIL.toLowerCase()}`));
      assert.equal(links.length, 0, `${email}: no invite link`);
    }
    const copies = await db.select({ id: users.id }).from(users)
      .where(and(sql`lower(${users.email}) = ${DEFTY_EMAIL.toLowerCase()}`, sql`${users.email} <> ${DEFTY_EMAIL}`, gte(users.created_at, startedAt)));
    assert.equal(copies.length, 0, 'no second account with Defty\'s email in another case');
  });

  await t.test('invite acceptance: a link made for an agent sets no password and gives no session', async () => {
    const agent = await agentAccount({ password: false });
    const [account] = await db.select({ version: users.password_version }).from(users).where(eq(users.id, agent.id)).limit(1);
    // A link as an earlier release would have made it.
    const token = jwt.sign({ purpose: 'invite-accept', password_version: account!.version, user_id: agent.id, org_id: orgId, email: agent.email,
      inviter_id: ownerId, role: 'member', nonce: randomUUID() }, env.JWT_SECRET, { expiresIn: '1h' });
    await db.insert(invites).values({ org_id: orgId, email: agent.email, token, type: 'email', invited_by: ownerId, expires_at: new Date(Date.now() + 3600_000) });
    const unknown = await request('POST', '/api/invites/accept', { token: 'not-a-token', password: 'Agent-password-2026!' });
    const refused = await request('POST', '/api/invites/accept', { token, password: 'Agent-password-2026!' });
    assert.deepEqual(answer(refused), answer(unknown), 'the answer a link that is no good gets');
    assert.equal(await passwordOf(agent.id), null, 'no password is set');
    const preview = await request('POST', '/api/invites/preview', { token });
    const unknownPreview = await request('POST', '/api/invites/preview', { token: 'not-a-token' });
    assert.deepEqual(answer(preview), answer(unknownPreview), 'the preview gives the same answer as for a link that is no good');
  });

  await t.test('signup: Defty\'s email is reserved, in any letter case', async () => {
    const invalid = await request('POST', '/api/auth/signup', { name: 'Someone', email: 'not-an-email', password: PASSWORD, org_name: 'Another' });
    assert.equal(invalid.status, 400);
    for (const email of [DEFTY_EMAIL, DEFTY_EMAIL.toUpperCase()]) {
      const refused = await request('POST', '/api/auth/signup', { name: 'Someone', email, password: PASSWORD, org_name: 'Another' });
      assert.deepEqual(answer(refused), answer(invalid), `${email}: the answer a bad email gets`);
    }
  });

  await t.test('at startup, a session an agent account holds ends and its password is cleared; a person keeps theirs', async () => {
    const turned = randomUUID();
    const turnedEmail = `agent-accounts-startup-${turned}@test.local`;
    await db.insert(users).values({ id: turned, name: 'Turned at startup', email: turnedEmail, email_verified: true, password_hash: passwordHash });
    await db.insert(orgMembers).values({ org_id: orgId, user_id: turned, role: 'member' });
    const login = await request('POST', '/api/auth/login', { email: turnedEmail, password: PASSWORD });
    assert.ok(login.json.refreshToken, 'signed in while a person');
    await db.update(users).set({ kind: 'agent', is_agent: true }).where(eq(users.id, turned));
    const first = await closeAgentAccountSignIn();
    assert.ok(first.sessions >= 1 && first.passwords >= 1, JSON.stringify(first));
    const open = await db.select({ id: webSessions.id }).from(webSessions)
      .where(and(eq(webSessions.user_id, turned), isNull(webSessions.revoked_at)));
    assert.equal(open.length, 0, "the agent account's session is ended");
    assert.equal(await passwordOf(turned), null, "the agent account's password is cleared");
    const ownerOpen = await db.select({ id: webSessions.id }).from(webSessions)
      .where(and(eq(webSessions.user_id, ownerId), isNull(webSessions.revoked_at)));
    assert.ok(ownerOpen.length > 0, "the owner's session is untouched");
    assert.ok(await passwordOf(ownerId), "the owner's password is untouched");
    assert.deepEqual(await closeAgentAccountSignIn(), { sessions: 0, passwords: 0 }, 'a second run changes nothing');
  });

  await t.test('a person in the same workspace still signs in, resets and is invited as before', async () => {
    const recovery = await request('POST', `/api/members/${ownerId}/recovery-url`, {}, owner);
    assert.equal(recovery.status, 200);
    assert.ok(recovery.json.recovery_url, 'a link');
    const email = `agent-accounts-person-${randomUUID()}@test.local`;
    const invited = await request('POST', '/api/members/invite', { email, role: 'member' }, owner);
    assert.ok(invited.status === 200 || invited.status === 201, `invited (${invited.status})`);
  });
});

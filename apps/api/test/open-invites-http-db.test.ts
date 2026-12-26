/**
 * An invitation from the day it is made until the person is in, against a real database: inviting the same address again
 * says that it is invited, and coming in closes every open invitation to it in that workspace.
 *
 * Run: DEFT_TEST_DATABASE_URL=<disposable test db> pnpm --filter @deft/api test test/open-invites-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Hono } from 'hono';
import { and, eq, isNull } from 'drizzle-orm';
import { isSafeTestDatabaseTarget } from './fixtures/safe-test-database-target.js';
import { ensureTwoStepTables } from './fixtures/two-step-tables.js';

const databaseUrl = isSafeTestDatabaseTarget(process.env.DEFT_TEST_DATABASE_URL, process.env.DATABASE_URL);
const PASSWORD = 'Open-invites-2026!';
type Json = Record<string, any>;

test('open invitations', { skip: !databaseUrl && 'needs DEFT_TEST_DATABASE_URL on a disposable test database', timeout: 300_000 }, async (t) => {
  const hostedBefore = process.env.DEFT_HOSTED;
  delete process.env.DEFT_HOSTED;
  await ensureTwoStepTables(databaseUrl!);
  const { db, closeDb } = await import('../src/lib/db.js');
  const { users, orgs, orgMembers, invites } = await import('@deft/db/schema');
  const { authRoutes } = await import('../src/routes/auth.js');
  const { inviteRoutes } = await import('../src/routes/invites.js');
  const { memberRoutes } = await import('../src/routes/members.js');
  const { authMiddleware } = await import('../src/middleware/auth.js');
  t.after(async () => {
    if (hostedBefore === undefined) delete process.env.DEFT_HOSTED; else process.env.DEFT_HOSTED = hostedBefore;
    await closeDb();
  });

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
  const address = (name: string) => `${name}-${run}@test.local`;
  const passwordHash = await bcrypt.hash(PASSWORD, 4);
  const login = async (name: string) => (await request('POST', '/api/auth/login', { email: address(name), password: PASSWORD })).json;
  const workspace = async (name: string, people: Array<[string, 'owner' | 'admin' | 'member']>) => {
    const orgId = randomUUID();
    await db.insert(orgs).values({ id: orgId, name, slug: `${name}-${orgId}` });
    const tokens: Json = {};
    for (const [person, role] of people) {
      const id = randomUUID();
      await db.insert(users).values({ id, name: person, email: address(person), email_verified: true, password_hash: passwordHash });
      await db.insert(orgMembers).values({ org_id: orgId, user_id: id, role });
      tokens[person] = (await login(person)).accessToken;
      assert.ok(tokens[person]);
    }
    return { orgId, tokens };
  };
  const here = await workspace('here', [['owner', 'owner'], ['admin', 'admin'], ['member', 'member']]);
  const there = await workspace('there', [['far', 'owner']]);
  const invite = (name: string, role = 'member', bearer = here.tokens.owner) => request('POST', '/api/members/invite', { email: address(name), role }, bearer);
  const tokenOf = (body: Json) => decodeURIComponent(String(body.invite_url).split('#token=')[1]!);
  const accept = (token: string) => request('POST', '/api/invites/accept', { token, password: PASSWORD });
  const open = async (name: string, orgId = here.orgId) => (await db.select({ id: invites.id }).from(invites)
    .where(and(eq(invites.org_id, orgId), eq(invites.email, address(name)), isNull(invites.accepted_at)))).length;
  const inPeople = async (name: string) => {
    const { json } = await request('GET', '/api/members/directory', undefined, here.tokens.owner);
    const person = json.members.find((row: Json) => row.email === address(name));
    return { status: person.lifecycle_status, invite: person.pending_invite_id, open: json.invites.filter((row: Json) => row.email === address(name) && row.status === 'pending').length };
  };

  await t.test('an invited address says so, and the invitation can be sent again; a member is a member', async () => {
    const first = await invite('robin', 'guest');
    const again = await invite('robin');
    assert.deepEqual([again.status, again.json.code, again.json.error], [409, 'ALREADY_INVITED', 'Already invited as a guest, and not here yet.']);
    const sent = await request('POST', `/api/members/invites/${again.json.invite_id}/reissue`, {}, here.tokens.owner);
    assert.equal(sent.status, 200);
    assert.equal((await accept(tokenOf(first.json))).status, 400, 'the link before is replaced');
    assert.equal(await open('robin'), 1);
    assert.equal((await accept(tokenOf(sent.json))).status, 200);
    assert.equal((await invite('robin')).json.code, 'ALREADY_MEMBER');
  });

  await t.test('an invitation that ran out can still be sent again', async () => {
    await invite('late');
    await db.update(invites).set({ expires_at: new Date(Date.now() - 1000) }).where(eq(invites.email, address('late')));
    const again = await invite('late');
    assert.equal(again.json.code, 'ALREADY_INVITED');
    assert.equal((await request('POST', `/api/members/invites/${again.json.invite_id}/reissue`, {}, here.tokens.owner)).status, 200);
  });

  await t.test('only who may invite is told, and only of this workspace', async () => {
    await invite('sam');
    assert.deepEqual((await invite('sam', 'member', here.tokens.member)).json.code, 'FORBIDDEN');
    const elsewhere = await invite('sam', 'member', there.tokens.far);
    assert.equal(elsewhere.status, 201, 'the other workspace invites them as anybody');
  });

  await t.test('an admin is told of an invited admin, without the way to send it that only the owner has', async () => {
    await invite('ada', 'admin');
    const again = await invite('ada', 'admin', here.tokens.admin);
    assert.deepEqual([again.json.code, again.json.invite_id], ['ALREADY_INVITED', null]);
    assert.ok((await invite('ada', 'admin')).json.invite_id);
  });

  await t.test('the list of invitations says which of them only the owner can send again', async () => {
    const { json } = await request('GET', '/api/members/directory', undefined, here.tokens.admin);
    const said = (name: string) => json.invites.find((row: Json) => row.email === address(name)).owner_only;
    assert.deepEqual([said('ada'), said('sam')], [true, false]);
    // Someone who was an admin once and is invited as a member.
    const once = (await invite('former', 'admin')).json.user_id;
    assert.equal((await request('PATCH', `/api/members/${once}`, { role: 'member' }, here.tokens.owner)).status, 200);
    const later = await request('GET', '/api/members/directory', undefined, here.tokens.admin);
    assert.equal(later.json.invites.find((row: Json) => row.email === address('former')).owner_only, true);
  });

  await t.test('of two invitations made at the same moment, the same one is always the newest', async () => {
    const made = (await invite('tie')).json;
    const at = new Date();
    const [low, high] = [`0-${randomUUID()}`, `z-${randomUUID()}`];
    await db.update(invites).set({ created_at: new Date(at.getTime() - 1000) }).where(eq(invites.email, address('tie')));
    await db.insert(invites).values([high, low].map((id) => ({ id, org_id: here.orgId, email: address('tie'), token: `${id}-${run}`, invited_by: made.user_id, created_at: at })));
    assert.equal((await invite('tie')).json.invite_id, high);
    // Rewritten rows lie in another order in the table.
    for (const id of [high, low]) {
      await db.update(invites).set({ updated_at: new Date() }).where(eq(invites.id, id));
      assert.equal((await invite('tie')).json.invite_id, high);
      const { json } = await request('GET', '/api/members/directory', undefined, here.tokens.owner);
      assert.deepEqual(json.invites.filter((row: Json) => row.email === address('tie')).slice(0, 2).map((row: Json) => row.id), [high, low], 'the list has the same order');
    }
  });

  await t.test('someone who was removed and invited again is in at once when they have a password, and signing in closes their invitations', async () => {
    const made = (await invite('noor')).json;
    const id = made.user_id;
    assert.equal((await accept(tokenOf(made))).status, 200);
    assert.deepEqual(await inPeople('noor'), { status: 'active', invite: null, open: 0 });
    assert.equal((await request('DELETE', `/api/members/${id}`, {}, here.tokens.owner)).status, 200);
    const back = await invite('noor');
    await invite('noor', 'member', there.tokens.far);
    assert.deepEqual(await inPeople('noor'), { status: 'active', invite: null, open: 0 });
    assert.equal((await invite('noor')).json.code, 'ALREADY_MEMBER', 'nothing to send again');
    assert.equal(await open('noor'), 1);
    // Another spelling of the address, as older invitations have it.
    await db.insert(invites).values({ org_id: here.orgId, email: address('noor').toUpperCase(), token: `older-${run}`, invited_by: id });
    assert.deepEqual(await inPeople('noor'), { status: 'active', invite: null, open: 0 }, 'whatever its capital letters');
    // Signing in takes any active workspace of theirs: this one is the only one.
    await db.update(orgMembers).set({ is_active: false }).where(and(eq(orgMembers.org_id, there.orgId), eq(orgMembers.user_id, id)));
    assert.ok((await login('noor')).accessToken);
    assert.equal(await open('noor'), 0);
    assert.deepEqual(await inPeople('noor'), { status: 'active', invite: null, open: 0 });
    assert.equal((await accept(tokenOf(back.json))).json.code, 'INVITE_ALREADY_ACCEPTED');
    assert.equal((await request('POST', '/api/invites/preview', { token: tokenOf(back.json) })).json.already_accepted, true);
    const older = await db.select({ by: invites.accepted_by }).from(invites).where(eq(invites.token, `older-${run}`));
    assert.deepEqual(older, [{ by: id }]);
    assert.equal(await open('noor', there.orgId), 1, 'the other workspace still waits for them');
  });

  await t.test('accepting one invitation closes the others to the same address', async () => {
    const made = await invite('kim');
    await db.insert(invites).values({ org_id: here.orgId, email: address('kim'), token: `second-${run}`, invited_by: made.json.user_id });
    assert.equal(await open('kim'), 2);
    assert.equal((await accept(tokenOf(made.json))).status, 200);
    assert.equal(await open('kim'), 0);
  });

  await t.test('older invitations of someone who is in close once their session is renewed, also while another invitation is held', async () => {
    const made = await invite('lea');
    const session = (await accept(tokenOf(made.json))).json;
    const [stale, held] = [randomUUID(), randomUUID()];
    await db.insert(invites).values([stale, held].map((id) => ({ id, org_id: here.orgId, email: address('lea'), token: `${id}-${run}`, invited_by: made.json.user_id })));
    assert.deepEqual([(await inPeople('lea')).status, await open('lea')], ['active', 2]);
    await db.transaction(async (tx) => {
      await tx.select().from(invites).where(eq(invites.id, held)).for('update');
      const renewed = await request('POST', '/api/auth/refresh', { refreshToken: session.refreshToken });
      assert.equal(renewed.status, 200);
      session.refreshToken = renewed.json.refreshToken;
    });
    assert.equal(await open('lea'), 1);
    assert.equal((await request('POST', '/api/auth/refresh', { refreshToken: session.refreshToken })).status, 200);
    assert.deepEqual(await inPeople('lea'), { status: 'active', invite: null, open: 0 });
  });

  await t.test('two accounts whose addresses differ in capital letters keep their own invitations', async () => {
    const one = (await invite('twin')).json;
    const other = randomUUID();
    await db.insert(users).values({ id: other, name: 'Twin', email: address('Twin'), email_verified: true, password_hash: passwordHash });
    await db.insert(orgMembers).values({ org_id: here.orgId, user_id: other, role: 'member' });
    assert.ok((await login('Twin')).accessToken);
    assert.equal(await open('twin'), 1);
    const detail = async (id: string) => (await request('GET', `/api/members/${id}/detail`, undefined, here.tokens.owner)).json.member.lifecycle_status;
    const both = async () => {
      const said = [await inPeople('twin'), await inPeople('Twin')].map(({ status, open }) => [status, open]);
      assert.deepEqual([await detail(one.user_id), await detail(other)], said.map(([status]) => status));
      return said;
    };
    assert.deepEqual(await both(), [['pending', 1], ['active', 0]], 'the one of them who is in does not stand for the other');
    // An invitation whose link names no account is for the exact address, beside the other one and alone.
    await db.insert(invites).values({ org_id: here.orgId, email: address('twin'), token: `unnamed-${run}`, invited_by: other });
    assert.deepEqual(await both(), [['pending', 2], ['active', 0]]);
    const named = and(eq(invites.org_id, here.orgId), eq(invites.token, tokenOf(one)));
    await db.update(invites).set({ email: address('elsewhere') }).where(named);
    assert.deepEqual(await both(), [['pending', 1], ['active', 0]]);
    await db.update(invites).set({ email: address('twin') }).where(named);
    assert.equal((await accept(tokenOf(one))).status, 200);
  });
});

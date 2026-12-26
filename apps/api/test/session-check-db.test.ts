/**
 * The session check's statement is built once for each of its two forms, and
 * the key of the sign-in tokens is made once for each secret
 * (lib/web-sessions.ts). Every check still asks the database, and answers as
 * the same check built for that one request does.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/session-check-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, mock, test } from 'node:test';
import { eq, inArray } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import { orgMembers, orgs, users, webSessions } from '@deft/db/schema';
import { userTwoStep } from '@deft/db/two-step';
import { closeDb, db } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { createWebSession, verifyWebAccess } from '../src/lib/web-sessions.js';

const org = randomUUID(), otherOrg = randomUUID();
const names = ['owner', 'enrolled', 'admin', 'member', 'guest', 'left'] as const;
const id = Object.fromEntries(names.map((name) => [name, randomUUID()])) as Record<(typeof names)[number], string>;
const role = (name: string) => (name === 'enrolled' ? 'owner' : name === 'left' ? 'member' : name) as 'owner';
const tokens: Record<string, string> = {};
const hostedBefore = process.env.DEFT_HOSTED;

const claimsOf = (token: string) => jwt.decode(token) as { sid: string };
const answer = (check: Promise<{ role: string; id: string }>) => check.then(
  (found) => `${found.id} ${found.role}`, (error: Error) => `${error.constructor.name}: ${error.message}`);

before(async () => {
  delete process.env.DEFT_HOSTED;
  await db.insert(orgs).values([org, otherOrg].map((one) => ({ id: one, name: 'Session check', slug: `session-check-${one}` })));
  await db.insert(users).values(names.map((name) => ({ id: id[name], name, email: `${id[name]}@test.local`, email_verified: true })));
  await db.insert(orgMembers).values(names.map((name) => ({ org_id: org, user_id: id[name], role: role(name) })));
  for (const name of names) tokens[name] = (await createWebSession({ id: id[name], email: `${id[name]}@test.local`, org_id: org })).accessToken;
  const extra = async (change: Partial<typeof webSessions.$inferInsert>) => {
    const token = (await createWebSession({ id: id.enrolled, email: 'x', org_id: org })).accessToken;
    await db.update(webSessions).set(change).where(eq(webSessions.id, claimsOf(token).sid));
    return token;
  };
  tokens.revoked = await extra({ revoked_at: new Date() });
  tokens.expired = await extra({ expires_at: new Date(Date.now() - 1_000) });
  tokens.beforeEnrolment = await extra({ created_at: new Date(Date.now() - 3_600_000) });
  const sign = (claims: object, secret = env.JWT_SECRET) => jwt.sign({ email: 'x', jti: randomUUID(), purpose: 'web-access', ...claims }, secret, { algorithm: 'HS256', expiresIn: 60 });
  const { sid } = claimsOf(tokens.member!);
  tokens.unknown = sign({ id: id.member, org_id: org, sid: randomUUID() });
  tokens.someoneElses = sign({ id: id.owner, org_id: org, sid });
  tokens.otherWorkspace = sign({ id: id.member, org_id: otherOrg, sid });
  tokens.otherPurpose = sign({ id: id.member, org_id: org, sid, purpose: 'web-refresh' });
  tokens.otherSecret = sign({ id: id.member, org_id: org, sid }, env.JWT_REFRESH_SECRET);
  await db.insert(userTwoStep).values({ user_id: id.enrolled, secret_encrypted: 'made-up', confirmed_at: new Date(Date.now() - 60_000) });
  await db.update(orgMembers).set({ is_active: false }).where(eq(orgMembers.user_id, id.left));
});

after(async () => {
  if (hostedBefore === undefined) delete process.env.DEFT_HOSTED; else process.env.DEFT_HOSTED = hostedBefore;
  const everyone = Object.values(id);
  await db.delete(webSessions).where(inArray(webSessions.user_id, everyone));
  await db.delete(userTwoStep).where(inArray(userTwoStep.user_id, everyone));
  await db.delete(orgMembers).where(inArray(orgMembers.org_id, [org, otherOrg]));
  await db.delete(users).where(inArray(users.id, everyone));
  await db.delete(orgs).where(inArray(orgs.id, [org, otherOrg]));
  await closeDb();
});

for (const hosted of [false, true]) {
  test(`every kind of session gets the answer of a check built for it alone${hosted ? ', hosted' : ''}`, async () => {
    if (hosted) process.env.DEFT_HOSTED = 'true'; else delete process.env.DEFT_HOSTED;
    const answers: Record<string, string> = {};
    for (const round of [1, 2]) {
      for (const [name, token] of Object.entries(tokens)) {
        answers[name] = await answer(verifyWebAccess(token));
        assert.equal(answers[name], await db.transaction((tx) => answer(verifyWebAccess(token, tx))), `${name}, round ${round}`);
      }
    }
    for (const name of ['enrolled', 'member', 'guest'] as const) assert.equal(answers[name], `${id[name]} ${role(name)}`);
    for (const name of ['owner', 'admin'] as const) assert.equal(answers[name]!.startsWith('SecondStepRequiredError'), hosted, name);
    assert.equal(answers.beforeEnrolment!.startsWith('SecondStepRequiredError'), hosted);
    assert.match(answers.left!, /^OrgMembershipError/);
    for (const name of ['revoked', 'expired', 'unknown', 'someoneElses', 'otherWorkspace']) assert.equal(answers[name], 'Error: Session unavailable', name);
    for (const name of ['otherPurpose', 'otherSecret']) assert.match(answers[name]!, /purpose|signature/i, name);
  });
}

test('a revoked session and a changed role count at the next check, and the statement has no name', async () => {
  delete process.env.DEFT_HOSTED;
  const sent: Array<{ name?: string; text: string }> = [];
  const query = pg.Pool.prototype.query;
  const spy = mock.method(pg.Pool.prototype, 'query', function (this: pg.Pool, ...args: any[]) { sent.push(args[0]); return (query as any).apply(this, args); });
  try {
    assert.equal((await verifyWebAccess(tokens.guest!)).role, 'guest');
    assert.equal((await verifyWebAccess(tokens.guest!)).role, 'guest');
  } finally { spy.mock.restore(); }
  assert.equal(sent.length, 2, 'each check asks the database');
  for (const statement of sent) assert.ok(!statement.name);
  await db.update(orgMembers).set({ role: 'member' }).where(eq(orgMembers.user_id, id.guest));
  assert.equal((await verifyWebAccess(tokens.guest!)).role, 'member');
  await db.update(webSessions).set({ revoked_at: new Date() }).where(eq(webSessions.id, claimsOf(tokens.guest!).sid));
  await assert.rejects(verifyWebAccess(tokens.guest!), /Session unavailable/);
});

test('another secret counts at once, and an empty one accepts nothing', async () => {
  const secret = env.JWT_SECRET;
  try {
    env.JWT_SECRET = 'another-made-up-secret-of-enough-length';
    await assert.rejects(verifyWebAccess(tokens.member!), /invalid signature/);
    const own = jwt.sign({ ...claimsOf(tokens.member!) }, env.JWT_SECRET, { algorithm: 'HS256' });
    assert.equal((await verifyWebAccess(own)).id, id.member);
    env.JWT_SECRET = '';
    await assert.rejects(verifyWebAccess(own), /secret or public key must be provided/);
  } finally { env.JWT_SECRET = secret; }
  assert.equal((await verifyWebAccess(tokens.member!)).id, id.member);
});

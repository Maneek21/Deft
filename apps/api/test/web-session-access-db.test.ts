import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { and, eq, inArray } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import { orgMembers, orgs, users, webSessions } from '@deft/db/schema';
import { userTwoStep } from '@deft/db/two-step';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { ensureTwoStepTables } from './fixtures/two-step-tables.js';
import type { OrgRole } from '../src/lib/org-membership.js';

const url = safeTestDatabaseUrl();

test('web access matches the separate session, membership and policy reads in one statement', { skip: !url }, async t => {
  await ensureTwoStepTables(url!);
  const { db, closeDb } = await import('../src/lib/db.js');
  const { env } = await import('../src/lib/env.js');
  const { verifyWebAccess } = await import('../src/lib/web-sessions.js');
  const { requireActiveOrgMembership, OrgMembershipError } = await import('../src/lib/org-membership.js');
  const { roleMustHaveSecondStep, secondStepPolicy, sessionMeetsSecondStep, SecondStepRequiredError } =
    await import('../src/lib/two-step-policy.js');

  const hosted = process.env.DEFT_HOSTED;
  const id = randomUUID(), org = randomUUID(), otherOrg = randomUUID(), sid = randomUUID();
  const email = `${id}@example.invalid`;
  const start = new Date(Date.now() - 60_000);
  const end = new Date(Date.now() + 600_000);
  const claims = { id, org_id: org, email, sid, jti: randomUUID(), purpose: 'web-access', exp: Math.floor(end.getTime() / 1000) };
  t.after(async () => {
    if (hosted === undefined) delete process.env.DEFT_HOSTED; else process.env.DEFT_HOSTED = hosted;
    try {
      await db.delete(userTwoStep).where(eq(userTwoStep.user_id, id));
      await db.delete(webSessions).where(eq(webSessions.id, sid));
      await db.delete(orgMembers).where(eq(orgMembers.user_id, id));
      await db.delete(orgs).where(inArray(orgs.id, [org, otherOrg]));
      await db.delete(users).where(eq(users.id, id));
    } finally {
      await closeDb();
    }
  });
  await db.insert(users).values({ id, email, name: 'Session reader' });
  await db.insert(orgs).values([org, otherOrg].map(key => ({ id: key, slug: key, name: key })));
  await db.insert(orgMembers).values({ org_id: otherOrg, user_id: id, role: 'owner' });
  await db.insert(webSessions).values({ id: sid, user_id: id, org_id: org, refresh_token_hash: randomUUID(), created_at: start, expires_at: end });

  // Keep the original read sequence as the reference for the very same rows.
  async function separateReads(payload: typeof claims) {
    const [session] = await db.select().from(webSessions).where(and(
      eq(webSessions.id, payload.sid), eq(webSessions.user_id, payload.id), eq(webSessions.org_id, payload.org_id),
    )).limit(1);
    if (!session || session.revoked_at || session.expires_at.getTime() <= Date.now()) throw new Error('Session unavailable');
    const membership = await requireActiveOrgMembership(payload.org_id, payload.id);
    if (roleMustHaveSecondStep(membership.role)) {
      const policy = await secondStepPolicy(db, payload.id, membership.role);
      if (!sessionMeetsSecondStep(policy, session.created_at)) {
        throw new SecondStepRequiredError(policy.requirement === 'code' ? 'code' : 'enrolment');
      }
    }
    return { ...payload, role: membership.role };
  }

  async function outcome(read: Promise<unknown>) {
    try {
      return await read;
    } catch (error) {
      assert.ok(error instanceof Error);
      return { ...error, error: error.constructor, message: error.message };
    }
  }

  const cases: Array<{
    name: string; role?: OrgRole; selfHosted?: boolean; inactive?: boolean; revoked?: boolean; expired?: boolean;
    confirmed?: number; token?: Partial<typeof claims>; refusal?: typeof Error | typeof OrgMembershipError | typeof SecondStepRequiredError;
  }> = [
    { name: 'member', role: 'member' },
    { name: 'promoted to admin', role: 'admin', refusal: SecondStepRequiredError },
    { name: 'owner enrolled before sign-in', role: 'owner', confirmed: -1 },
    { name: 'admin enrolled at sign-in', role: 'admin', confirmed: 0 },
    { name: 'owner enrolled later', role: 'owner', confirmed: 1, refusal: SecondStepRequiredError },
    { name: 'member enrolled later', role: 'member', confirmed: 1 },
    { name: 'guest', role: 'guest' },
    { name: 'revoked and inactive', role: 'owner', revoked: true, inactive: true, refusal: Error },
    { name: 'expired', role: 'admin', expired: true, refusal: Error },
    { name: 'missing session', role: 'member', token: { sid: randomUUID() }, refusal: Error },
    { name: 'wrong user', role: 'member', token: { id: randomUUID() }, refusal: Error },
    { name: 'wrong workspace', role: 'member', token: { org_id: otherOrg }, refusal: Error },
    { name: 'inactive', role: 'owner', inactive: true, refusal: OrgMembershipError },
    { name: 'no membership here', refusal: OrgMembershipError },
    ...(['member', 'guest', 'owner', 'admin'] as const).map(role => ({ name: `self-hosted ${role}`, role, selfHosted: true })),
  ];
  const queries = t.mock.method(pg.Pool.prototype, 'query');
  for (const row of cases) {
    await t.test(row.name, async t => {
      process.env.DEFT_HOSTED = String(!row.selfHosted);
      await db.update(webSessions).set({ revoked_at: row.revoked ? start : null, expires_at: row.expired ? start : end })
        .where(eq(webSessions.id, sid));
      if (row.role) {
        const membership = { role: row.role, is_active: !row.inactive };
        await db.insert(orgMembers).values({ org_id: org, user_id: id, ...membership })
          .onConflictDoUpdate({ target: [orgMembers.org_id, orgMembers.user_id], set: membership });
      } else {
        await db.delete(orgMembers).where(and(eq(orgMembers.org_id, org), eq(orgMembers.user_id, id)));
      }
      await db.delete(userTwoStep).where(eq(userTwoStep.user_id, id));
      if (row.confirmed !== undefined) {
        await db.insert(userTwoStep).values({
          user_id: id, secret_encrypted: randomUUID(), confirmed_at: new Date(start.getTime() + row.confirmed),
        });
      }

      const payload = { ...claims, ...row.token };
      const token = jwt.sign(payload, env.JWT_SECRET, { noTimestamp: true });
      queries.mock.resetCalls();
      const expected = await outcome(separateReads(payload));
      const previous = queries.mock.callCount();
      if (row.refusal) assert.equal((expected as { error: unknown }).error, row.refusal);
      else assert.deepEqual(expected, { ...payload, role: row.role });
      queries.mock.resetCalls();
      assert.deepEqual(await outcome(verifyWebAccess(token)), expected);
      t.diagnostic(`statements: separate ${previous}, verifyWebAccess ${queries.mock.callCount()}`);
      assert.equal(queries.mock.callCount(), 1);
      if (row.selfHosted) assert.doesNotMatch(JSON.stringify(queries.mock.calls[0]!.arguments[0]), /user_two_step/);
    });
  }
});

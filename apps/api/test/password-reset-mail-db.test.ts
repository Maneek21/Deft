/**
 * Password reset by email on a hosted workspace: who gets one, that nobody can
 * tell from the answer, and what the link may do.
 *
 * Run: pnpm --filter @deft/api test test/password-reset-mail-db.test.ts
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import bcrypt from 'bcryptjs';
import { and, eq, inArray, like } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import { userMail, userMailLinks } from '@deft/db/account-mail';
import { attentionItems, auditLog, notifications, orgMembers, users, webSessions } from '@deft/db/schema';
import { userTwoStep } from '@deft/db/two-step';
import { db } from '../src/lib/db.js';
import { encrypt } from '../src/lib/encryption.js';
import { clearOldAddress } from '../src/lib/account-mail.js';
import { env } from '../src/lib/env.js';
import { lockMembership, recordMembershipChange } from '../src/lib/membership-guard.js';
import { forgetPasswordResetCallersForTest, passwordResetWorkSettled } from '../src/lib/password-reset-mail.js';
import { changeWebPassword, verifyWebAccess } from '../src/lib/web-sessions.js';
import { accountMailWorld, PASSWORD, type Name } from './fixtures/account-mail.js';
import { HOSTED_ENV, SELF_HOSTED_ENV } from './fixtures/telemetry.js';

const NEW = 'Another-password-2026!';
let world: Awaited<ReturnType<typeof accountMailWorld>>;
before(async () => { world = await accountMailWorld(); });
after(async () => { await world.close(); });
beforeEach(async () => {
  world.fresh();
  forgetPasswordResetCallersForTest();
  await db.delete(userMail);
  await db.delete(userMailLinks);
  await db.delete(auditLog).where(eq(auditLog.org_id, world.orgId));
  await db.delete(notifications).where(eq(notifications.org_id, world.orgId));
  await db.delete(attentionItems).where(eq(attentionItems.org_id, world.orgId));
  await db.update(users).set({ password_hash: await bcrypt.hash(PASSWORD, 4) }).where(and(like(users.email, `%-${world.s}@test.local`), eq(users.kind, 'human')));
});

const forgot = async (email: unknown) => {
  const answer = await world.call('POST', '/api/auth/forgot-password', { body: { email } });
  await passwordResetWorkSettled();
  return answer;
};
const reset = (token: string, password = NEW) => world.call('POST', '/api/auth/reset-password', { body: { token, password } });
const login = (name: Name, password: string) => world.call('POST', '/api/auth/login', { body: { email: world.address(name), password } });
const linkFor = async (name: Name) => {
  await world.confirm(name);
  await forgot(world.address(name));
  return world.service.personMails.at(-1)!.token;
};
const audits = () => db.select().from(auditLog).where(and(eq(auditLog.org_id, world.orgId), like(auditLog.action, 'password_reset.%')));

test('one answer for everybody; an email only for an active person with a password and a confirmed address', async () => {
  await world.confirm('member', 'removed', 'agent');
  const answers = [];
  for (const email of [world.address('member'), world.address('guest'), world.address('removed'), world.address('agent'), `nobody-${world.s}@test.local`]) {
    answers.push(await forgot(email));
  }
  for (const answer of answers) assert.deepEqual(answer, answers[0]);
  assert.equal(answers[0]!.status, 200);
  assert.equal(answers[0]!.body.self_service, true);
  assert.match(answers[0]!.body.message, /If this address is confirmed in this workspace, an email is on its way\. Otherwise ask an owner or admin for a recovery link\./);
  assert.deepEqual(world.service.problems, []);
  assert.equal(world.service.personMails.length, 1);
  const mail = world.service.personMails[0]!;
  assert.deepEqual(mail, {
    cell_id: HOSTED_ENV.DEFT_CELL_ID, request_id: jwt.decode(mail.token, { json: true })!.link, person_id: world.id.member, kind: 'password_reset',
    to: world.address('member'), token: mail.token, expires_at: mail.expires_at,
  });
  const left = Date.parse(mail.expires_at) - Date.now();
  assert.ok(left > 59 * 60_000 && left <= 60 * 60_000);

  await db.update(users).set({ password_hash: null }).where(eq(users.id, world.id.member));
  await forgot(world.address('member'));
  assert.equal(world.service.personMails.length, 1, 'no password, no reset');
});

test('every role may, in any letter case, and the email goes to the address on the account', async () => {
  for (const name of ['owner', 'admin', 'member', 'guest', 'stranger'] as const) {
    await world.confirm(name);
    await forgot(world.address(name).toUpperCase());
    assert.equal(world.service.personMails.at(-1)!.to, world.address(name), name);
    assert.equal((await reset(world.service.personMails.at(-1)!.token)).status, 200, name);
    assert.ok((await login(name, NEW)).body.accessToken, name);
  }
});

test('the answer comes before any work, also while the service hangs', async () => {
  await world.confirm('member');
  world.service.always = 'hang';
  const sentAt: number[] = [];
  const send = world.service.fetch;
  const { hostedMailDeps } = await import('../src/lib/hosted-mail.js');
  hostedMailDeps.fetch = async (url, init) => { sentAt.push(performance.now()); return send(url, init); };
  const answer = await world.call('POST', '/api/auth/forgot-password', { body: { email: world.address('member') } });
  const answeredAt = performance.now();
  assert.equal(answer.status, 200);
  assert.equal((await db.select().from(userMailLinks)).length, 0, 'no link was made before the answer');
  await passwordResetWorkSettled();
  assert.equal(sentAt.length, 2);
  assert.ok(sentAt[0]! > answeredAt);
});

test('the link sets a password once, ends every session, tells the person and leaves a record', async () => {
  const session = await world.session('member');
  await verifyWebAccess(session);
  const token = await linkFor('member');
  assert.deepEqual((await audits()).map((row) => [row.action, row.actor_type, row.actor_id, row.entity_type, row.entity_id]),
    [['password_reset.requested', 'system', 'password-reset', 'user', world.id.member]]);

  const both = await Promise.all([reset(token), reset(token, 'A-third-password-2026!')]);
  assert.deepEqual(both.map((answer) => answer.status).sort(), [200, 400], 'once');
  await assert.rejects(verifyWebAccess(session));
  assert.equal((await db.select().from(webSessions).where(eq(webSessions.user_id, world.id.member))).filter((row) => !row.revoked_at).length, 0);
  assert.equal((await login('member', PASSWORD)).status, 401);

  const rows = await audits();
  assert.deepEqual(rows.map((row) => row.action).sort(), ['password_reset.requested', 'password_reset.used']);
  assert.equal(rows.find((row) => row.action === 'password_reset.used')!.actor_id, world.id.member);
  assert.doesNotMatch(JSON.stringify(rows), /@|eyJ/, 'no address and no token in the record');
  const notices = await db.select().from(notifications).where(eq(notifications.user_id, world.id.member));
  assert.deepEqual(notices.map((notice) => [notice.type, notice.title]), [['system', 'Your password was reset']]);
  assert.equal((await db.select().from(attentionItems).where(eq(attentionItems.user_id, world.id.member))).length, 1, 'also in the Inbox');
});

test('two-step verification is still asked for at the next sign-in', async () => {
  const token = await linkFor('admin');
  await db.insert(userTwoStep).values({ user_id: world.id.admin, secret_encrypted: encrypt('JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP'), confirmed_at: new Date(Date.now() - 60_000) });
  try {
    assert.equal((await reset(token)).status, 200);
    const { status, body } = await login('admin', NEW);
    assert.equal(status, 200);
    assert.equal(body.accessToken, undefined);
    assert.match(JSON.stringify(body), /two_step/);
    const [row] = await db.select().from(userTwoStep).where(eq(userTwoStep.user_id, world.id.admin));
    assert.ok(row!.confirmed_at && row!.secret_encrypted, 'the authenticator stays');
  } finally { await db.delete(userTwoStep).where(eq(userTwoStep.user_id, world.id.admin)); }
});

test('the link ends with any change of the password, the address, the role or the active state', async () => {
  const id = world.id.member;
  const change = (value: { role?: string; isActive?: boolean }) => db.transaction(async (tx) => {
    const locked = await lockMembership(tx, { orgId: world.orgId, targetUserId: id });
    await recordMembershipChange(tx, { orgId: world.orgId, targetUserId: id, locked, change: value });
    await tx.update(orgMembers).set({ ...(value.role ? { role: value.role as 'guest' } : {}), ...(value.isActive === undefined ? {} : { is_active: value.isActive }) })
      .where(and(eq(orgMembers.user_id, id), eq(orgMembers.org_id, world.orgId)));
  });
  const move = (email: string) => db.update(users).set({ email }).where(eq(users.id, id));
  const changes: Record<string, () => Promise<unknown>> = {
    password: async () => changeWebPassword(id, await bcrypt.hash('x-password-x', 4), { expectedPasswordHash: (await db.select().from(users).where(eq(users.id, id)))[0]!.password_hash! }),
    'the address': () => move(`else-${world.s}@test.local`),
    'the address and back': async () => { await move(`else-${world.s}@test.local`); await clearOldAddress(); await move(world.address('member')); await world.confirm('member'); },
    role: () => change({ role: 'guest' }),
    'the role and back': async () => { await change({ role: 'guest' }); await change({ role: 'member' }); },
    'the active state': () => change({ isActive: false }),
    'the active state and back': async () => { await change({ isActive: false }); await change({ isActive: true }); },
    // Written past the guard, which moves the generation on.
    'the role alone': () => db.update(orgMembers).set({ role: 'guest' }).where(eq(orgMembers.user_id, id)),
    'the confirmation': () => db.delete(userMail).where(eq(userMail.user_id, id)),
    'the time': () => db.update(userMailLinks).set({ expires_at: new Date(Date.now() - 1000) }),
  };
  for (const [name, run] of Object.entries(changes)) {
    await db.delete(userMailLinks);
    forgetPasswordResetCallersForTest();
    const token = await linkFor('member');
    await run();
    const [before] = await db.select({ hash: users.password_hash }).from(users).where(eq(users.id, id));
    assert.deepEqual([(await reset(token)).status, (await reset(token)).body.code], [400, 'INVALID_TOKEN'], name);
    assert.deepEqual((await db.select({ hash: users.password_hash }).from(users).where(eq(users.id, id)))[0], before, name);
    await move(world.address('member'));
    await db.update(orgMembers).set({ role: 'member', is_active: true }).where(eq(orgMembers.user_id, id));
  }
});

test('this link and an admin’s recovery link never stand in for each other', async () => {
  const token = await linkFor('member');
  const claims = jwt.decode(token, { json: true })!;
  const [account] = await db.select().from(users).where(eq(users.id, world.id.member));
  const forged = [
    // As a recovery link, with and without the operator's name on it: these never come from an email.
    { ...claims, purpose: 'password-reset', password_version: account!.password_version },
    { ...claims, purpose: 'mail-confirm' },
    { ...claims, id: world.id.owner },
    { ...claims, org_id: world.otherOrgId },
    { id: claims.id, org_id: claims.org_id, purpose: 'mail-password-reset', password_version: account!.password_version, issued_by: 'operator' },
  ];
  for (const value of forged) assert.equal((await reset(jwt.sign(value, env.JWT_SECRET))).status, 400, JSON.stringify(Object.keys(value)));
  assert.equal((await reset(jwt.sign(claims, 'another-secret'))).status, 400);
  assert.equal((await world.call('POST', '/api/auth/email/confirm', { body: { token } })).status, 400);
  assert.equal((await reset(token)).status, 200, 'none of them spent it');
});

test('three an hour for each address and ten for each caller, and the caller is not told', async () => {
  await world.confirm('member', 'guest', 'admin');
  const answers = [];
  for (let i = 0; i < 5; i += 1) answers.push(await forgot(world.address('member')));
  assert.equal(world.service.personMails.length, 3);
  assert.equal((await audits()).length, 3);
  // Five asked; five more reach the caller's ten, whoever they name.
  for (let i = 0; i < 5; i += 1) answers.push(await forgot(`nobody-${i}@test.local`));
  answers.push(await forgot(world.address('guest')));
  assert.equal(world.service.personMails.length, 3, 'the eleventh is not acted on');
  for (const answer of answers) assert.deepEqual(answer, answers[0]);
  forgetPasswordResetCallersForTest();
  await forgot(world.address('guest'));
  assert.equal(world.service.personMails.length, 4);
  await db.update(userMailLinks).set({ created_at: new Date(Date.now() - 61 * 60_000) });
  await forgot(world.address('member'));
  assert.equal(world.service.personMails.length, 5);
});

test('the service is down or does not know the kind: the same answer, no crash', async () => {
  await world.confirm('member');
  const expected = await forgot('nobody@test.local');
  for (const always of [400, 404, 500, 'refused connection'] as const) {
    world.fresh().always = always;
    await db.delete(userMailLinks);
    assert.deepEqual(await forgot(world.address('member')), expected, String(always));
  }
});

test('one try without an answer does not hold up the next person, and an email never sent does not count', async () => {
  await world.confirm('member', 'guest');
  world.service.always = 500;
  await forgot(world.address('guest'));
  assert.equal((await db.select().from(userMailLinks)).length, 1, 'it may have been sent');
  world.service.always = 202;
  await forgot(world.address('member'));
  assert.equal(world.service.personMails.at(-1)!.to, world.address('member'));
  await db.delete(userMailLinks);
  world.fresh().always = 400;
  for (let i = 0; i < 4; i += 1) await forgot(world.address('member'));
  assert.equal(world.service.personMails.length, 4);
  world.service.always = 202;
  await forgot(world.address('member'));
  assert.equal((await reset(world.service.personMails.at(-1)!.token)).status, 200);
});

test('refused after a try without an answer: the link of the first try works', async () => {
  await world.confirm('member');
  for (const first of [500, 'refused connection'] as const) {
    await db.delete(userMailLinks);
    world.fresh().answers = [first, 400];
    await forgot(world.address('member'));
    assert.equal(world.service.personMails.length, 2);
    assert.equal(world.service.personMails[0]!.token, world.service.personMails[1]!.token);
    assert.equal((await reset(world.service.personMails[0]!.token)).status, 200, String(first));
  }
  await db.delete(userMailLinks);
  world.fresh().answers = [500, 404];
  await forgot(world.address('member'));
  assert.equal((await db.select().from(userMailLinks)).length, 0, 'a service without this email sent none');
});

test('a workspace that sends no email takes no emailed link', async () => {
  const token = await linkFor('member');
  world.fresh(SELF_HOSTED_ENV);
  assert.deepEqual([(await reset(token)).status, (await reset(token)).body.code], [400, 'INVALID_TOKEN']);
  assert.ok((await login('member', PASSWORD)).body.accessToken, 'the password is as it was');
  world.fresh();
  assert.equal((await reset(token)).status, 200);
});

test('a request that is not an address is refused; nothing about it is logged', async () => {
  const lines: string[] = [];
  const saved = { log: console.log, warn: console.warn, error: console.error };
  for (const level of ['log', 'warn', 'error'] as const) console[level] = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  try {
    for (const email of [undefined, 7, 'not an address', `${'a'.repeat(400)}@test.local`]) assert.deepEqual((await forgot(email)).body.code, 'VALIDATION_ERROR');
    const token = await linkFor('member');
    await reset(token);
    await reset(token);
    const logged = lines.join('\n');
    assert.ok(!logged.includes(world.address('member')) && !logged.includes(token));
  } finally { Object.assign(console, saved); }
});

test('without hosted mail, password recovery stays with the admin', async () => {
  world.fresh({ ...HOSTED_ENV, DEFT_HOSTED_MAIL: undefined });
  assert.ok(!('password_email' in (await world.call('GET', '/api/auth/has-workspace')).body));
  await world.confirm('member');
  assert.equal((await forgot(world.address('member'))).body.self_service, false);
  assert.equal(world.service.personMails.length, 0);
});

test('self-hosted: the answers are what they always were', async () => {
  world.fresh(SELF_HOSTED_ENV);
  await world.confirm('member');
  for (const body of [{ email: world.address('member') }, undefined]) {
    assert.deepEqual(await world.call('POST', '/api/auth/forgot-password', { body }), { status: 200, body: {
      success: true, self_service: false,
      message: 'Password reset is handled by your workspace admin. Ask an admin to generate a recovery link from Settings → People (open the person, then Recovery link).',
    } });
  }
  await passwordResetWorkSettled();
  assert.equal(world.service.personMails.length, 0);
  assert.ok(!('password_email' in (await world.call('GET', '/api/auth/has-workspace')).body));
  world.fresh();
  assert.equal((await world.call('GET', '/api/auth/has-workspace')).body.password_email, true);
  assert.equal((await db.select().from(auditLog).where(inArray(auditLog.org_id, [world.orgId]))).length, 0);
});

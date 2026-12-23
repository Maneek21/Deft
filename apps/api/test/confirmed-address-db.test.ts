/**
 * Confirming an address on a hosted workspace: only the link of a confirmation
 * email does it, once, for the address it was sent to.
 *
 * Run: pnpm --filter @deft/api test test/confirmed-address-db.test.ts
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { eq, sql } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import { userMail, userMailLinks } from '@deft/db/account-mail';
import { orgMembers, users } from '@deft/db/schema';
import { db } from '../src/lib/db.js';
import { clearOldAddress } from '../src/lib/account-mail.js';
import { env } from '../src/lib/env.js';
import { _setPausedStartForTest } from '../src/lib/paused-start.js';
import { mailRequestId } from '../src/lib/hosted-mail.js';
import { accountMailWorld, type Name } from './fixtures/account-mail.js';
import { HOSTED_ENV, SELF_HOSTED_ENV } from './fixtures/telemetry.js';

let world: Awaited<ReturnType<typeof accountMailWorld>>;
before(async () => { world = await accountMailWorld(); });
after(async () => { await world.close(); });
beforeEach(async () => {
  world.fresh();
  await db.delete(userMail);
  await db.delete(userMailLinks);
});

const ask = async (name: Name) => world.call('POST', '/api/auth/email/confirm-request', { as: await world.session(name) });
const open = (token: unknown) => world.call('POST', '/api/auth/email/confirm', { body: { token } });
const me = async (name: Name) => (await world.call('GET', '/api/auth/me', { as: await world.session(name) })).body;
const lastToken = () => world.service.personMails.at(-1)!.token;

test('every person may confirm their own address: exactly the agreed request, and no word of the token', async () => {
  for (const name of ['owner', 'admin', 'member', 'guest', 'stranger'] as const) {
    assert.deepEqual((await me(name)).mail, { confirmed: false, missed_messages: true }, name);
    const asked = await ask(name);
    assert.deepEqual(asked, { status: 202, body: { status: 'queued' } }, name);
    const mail = world.service.personMails.at(-1)!;
    assert.deepEqual(mail, {
      cell_id: HOSTED_ENV.DEFT_CELL_ID, request_id: mailRequestId(mail.token), person_id: world.id[name], kind: 'confirm',
      to: world.address(name), token: mail.token, expires_at: mail.expires_at,
    });
    const left = Date.parse(mail.expires_at) - Date.now();
    assert.ok(left > 23.9 * 3600_000 && left <= 24 * 3600_000);
    assert.equal(jwt.decode(mail.token, { json: true })!.exp, Date.parse(mail.expires_at) / 1000);
    assert.doesNotMatch(Buffer.from(mail.token.split('.')[1]!, 'base64url').toString(), /@/, 'no address inside');
    assert.deepEqual(await open(mail.token), { status: 200, body: { success: true } }, name);
    assert.deepEqual((await me(name)).mail, { confirmed: true, missed_messages: true }, name);
    assert.equal((await world.mark(name))!.confirmed_email, world.address(name));
    assert.equal((await open(mail.token)).body.code, 'LINK_INVALID', 'once');
    assert.equal((await ask(name)).body.code, 'ALREADY_CONFIRMED');
  }
  assert.deepEqual(world.service.problems, []);
  // Nothing kept in Deft can be turned into a link.
  const { rows } = await db.execute(sql`SELECT row_to_json(l)::text AS kept FROM user_mail_links l`);
  for (const mail of world.service.personMails) assert.ok(rows.every((row) => !String(row.kept).includes(mail.token)));
});

test('no one else: removed, an agent, a key, nobody', async () => {
  const removed = jwt.sign({ id: world.id.removed, org_id: world.orgId }, env.JWT_SECRET);
  await assert.rejects(world.session('removed'));
  await assert.rejects(world.session('agent'));
  for (const as of [undefined, 'dft_an-agent-key', removed]) {
    assert.equal((await world.call('POST', '/api/auth/email/confirm-request', { as })).status, 401);
  }
  assert.equal(world.service.personMails.length, 0);
});

test('someone removed after the email was sent confirms nothing', async () => {
  await ask('member');
  const where = eq(orgMembers.user_id, world.id.member);
  await db.update(orgMembers).set({ is_active: false }).where(where);
  try { assert.equal((await open(lastToken())).body.code, 'LINK_INVALID'); }
  finally { await db.update(orgMembers).set({ is_active: true }).where(where); }
  assert.equal(await world.mark('member'), null);
});

test('a link that is old, altered, or of another purpose confirms nothing', async () => {
  await ask('member');
  const good = lastToken();
  const claims = jwt.decode(good, { json: true })!;
  await db.update(userMailLinks).set({ expires_at: new Date(Date.now() - 1000) });
  assert.equal((await open(good)).body.code, 'LINK_INVALID');
  await db.update(userMailLinks).set({ expires_at: new Date(Date.now() + 1000_000) });
  const forged = [
    jwt.sign(claims, 'another-secret'),
    jwt.sign({ ...claims, purpose: 'mail-password-reset' }, env.JWT_SECRET),
    jwt.sign({ ...claims, id: world.id.admin }, env.JWT_SECRET),
    jwt.sign({ ...claims, org_id: world.otherOrgId }, env.JWT_SECRET),
    jwt.sign({ ...claims, exp: Math.floor(Date.now() / 1000) - 10 }, env.JWT_SECRET),
    jwt.sign({ purpose: 'invite-accept', user_id: world.id.member, org_id: world.orgId, email: world.address('member') }, env.JWT_SECRET),
    await world.session('member'),
  ];
  for (const token of forged) assert.deepEqual([(await open(token)).status, (await open(token)).body.code], [400, 'LINK_INVALID']);
  for (const token of [undefined, 7, '', 'x'.repeat(9000)]) assert.equal((await open(token)).body.code, 'VALIDATION_ERROR');
  assert.equal(await world.mark('member'), null);
  assert.equal((await open(good)).status, 200, 'none of them spent it');
});

test('two openings at once: one confirms', async () => {
  await ask('member');
  const both = await Promise.all([open(lastToken()), open(lastToken())]);
  assert.deepEqual(both.map((answer) => answer.status).sort(), [200, 400]);
});

test('a change of the address clears the mark and every link sent to the old one, for good', async () => {
  const where = eq(users.id, world.id.member);
  await ask('member');
  const early = lastToken();
  await ask('member');
  await open(lastToken());
  assert.equal((await me('member')).mail.confirmed, true);
  await db.update(users).set({ name: 'Another name' }).where(where);
  assert.equal((await me('member')).mail.confirmed, true, 'another change keeps it');
  await db.update(users).set({ email: `moved-${world.s}@test.local` }).where(where);
  try {
    assert.equal((await me('member')).mail.confirmed, false);
    assert.equal((await open(early)).body.code, 'LINK_INVALID');
  } finally { await db.update(users).set({ email: world.address('member') }).where(where); }
  assert.equal((await me('member')).mail.confirmed, false, 'changed back: confirm again');
  assert.equal((await open(early)).body.code, 'LINK_INVALID');
});

test('a paused workspace only reads', async () => {
  await world.confirm('member');
  await db.update(userMail).set({ confirmed_email: `old-${world.s}@test.local` });
  const as = await world.session('member');
  _setPausedStartForTest(true);
  try { assert.equal((await world.call('GET', '/api/auth/me', { as })).body.mail.confirmed, false); } finally { _setPausedStartForTest(false); }
  assert.ok((await world.mark('member'))!.confirmed_email);
});

test('the regular pass clears it too, for everybody whose address changed and nobody else', async () => {
  await world.confirm('member', 'admin');
  await ask('guest');
  const where = eq(users.id, world.id.member);
  await db.update(users).set({ email: `moved-${world.s}@test.local` }).where(where);
  await clearOldAddress();
  await db.update(users).set({ email: world.address('member') }).where(where);
  assert.equal((await world.mark('member'))!.confirmed_email, null);
  assert.equal((await world.mark('admin'))!.confirmed_email, world.address('admin'));
  assert.equal((await db.select().from(userMailLinks)).length, 1);
});

test('at most three in an hour for each person, also when asked for at once', async () => {
  const as = await world.session('member');
  const answers = await Promise.all(Array.from({ length: 6 }, () => world.call('POST', '/api/auth/email/confirm-request', { as })));
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [202, 202, 202, 429, 429, 429]);
  assert.equal(world.service.personMails.length, 3);
  assert.equal((await ask('admin')).status, 202, 'each has their own');
  await db.update(userMailLinks).set({ created_at: new Date(Date.now() - 61 * 60_000) });
  assert.equal((await ask('member')).status, 202);
});

test('the service is down or does not know the kind: a clear answer, no crash', async () => {
  for (const always of [400, 404, 500, 'refused connection', 'hang'] as const) {
    world.fresh().always = always;
    await db.delete(userMailLinks);
    const answer = await ask('member');
    assert.deepEqual([answer.status, answer.body.code], [503, 'MAIL_UNAVAILABLE'], String(always));
    assert.equal(world.service.personMails.length, always === 400 || always === 404 ? 1 : 2, String(always));
  }
});

test('an email that was never sent does not count towards the three', async () => {
  for (const always of [400, 404]) {
    world.fresh().always = always;
    for (let i = 0; i < 4; i += 1) assert.equal((await ask('member')).body.code, 'MAIL_UNAVAILABLE');
    assert.equal(world.service.personMails.length, 4);
    assert.equal((await db.select().from(userMailLinks)).length, 0);
  }
  // No answer: it may have been sent, so that one counts. The pause after it does not.
  world.fresh().always = 500;
  for (let i = 0; i < 5; i += 1) assert.equal((await ask('member')).body.code, 'MAIL_UNAVAILABLE');
  assert.equal(world.service.personMails.length, 2, 'asked once, then paused');
  assert.equal((await db.select().from(userMailLinks)).length, 1);
});

test('self-hosted: no such thing, and /me says what it always said', async () => {
  world.fresh(SELF_HOSTED_ENV);
  const as = await world.session('member');
  for (const [method, path, body] of [['POST', 'confirm-request', {}], ['POST', 'confirm', { token: 'x' }], ['PATCH', 'missed', { enabled: false }],
    ['POST', 'missed-off', { token: 'x' }], ['POST', 'used', {}]] as const) {
    assert.deepEqual([(await world.call(method, `/api/auth/email/${path}`, { as, body })).status], [404], path);
  }
  assert.deepEqual(Object.keys((await me('member'))).sort(), ['org', 'user']);
  assert.equal(world.service.personMails.length, 0);
  assert.equal(await world.mark('member'), null);
});

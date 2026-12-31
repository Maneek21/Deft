/**
 * Invitation emails through the real members routes: who gets one, what the
 * answers say, and that the invitation never depends on it. The hosting
 * service is a stand-in that keeps the agreed form of the requests.
 *
 * Run: pnpm --filter @deft/api test test/invite-mail-db.test.ts
 */
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { and, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import jwt from 'jsonwebtoken';
import { invites, orgMembers, orgs, spaceMembers, users } from '@deft/db/schema';
import { DEFTY_EMAIL } from '../src/lib/defty-identity.js';
import { db } from '../src/lib/db.js';
import { forgetInviteMailPauseForTest, inviteMailDeps, inviteMailRequestId } from '../src/lib/invite-mail.js';
import { _setPausedStartForTest } from '../src/lib/paused-start.js';
import { inviteMailService } from './fixtures/invite-mail-service.js';
import { HOSTED_ENV, SELF_HOSTED_ENV } from './fixtures/telemetry.js';

const s = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
const orgId = crypto.randomUUID(), otherOrgId = crypto.randomUUID();
const ownerId = crypto.randomUUID(), memberId = crypto.randomUUID(), agentId = crypto.randomUUID();
const address = (name: string) => `${name}-${s}@test.local`;
const saved = { ...inviteMailDeps };
let service = inviteMailService();
let actingUserId = ownerId;

const app = new Hono();
app.use('*', async (c, next) => {
  c.set('user' as never, { id: actingUserId, email: address('acting'), org_id: orgId } as never);
  await next();
});

async function post(path: string, body: unknown) {
  const res = await app.request(`/api/members${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() as Record<string, any> };
}
// Guests, because they need no seat statement.
const invite = (name: string) => post('/invite', { email: address(name), role: 'guest' });
const tokenOf = (body: Record<string, any>) => decodeURIComponent(String(body.invite_url).split('#token=')[1]!);
const inviteFor = async (name: string) => (await db.select().from(invites).where(and(eq(invites.org_id, orgId), eq(invites.email, address(name)))))[0]!;
const emailStatus = async () => {
  const res = await app.request('/api/members/invites/email-status');
  return { status: res.status, body: await res.json() as Record<string, any> };
};

before(async () => {
  await db.insert(orgs).values([
    { id: orgId, name: `Invite mail ${s}`, slug: `invite-mail-${s}` },
    { id: otherOrgId, name: `Invite mail other ${s}`, slug: `invite-mail-other-${s}` },
  ]);
  await db.insert(users).values([
    { id: ownerId, email: address('owner'), name: 'Made-up owner' },
    { id: memberId, email: address('member'), name: 'Made-up member', password_hash: 'hash' },
    { id: agentId, email: address('agent'), name: 'Made-up agent', kind: 'agent', is_agent: true },
  ]);
  await db.insert(orgMembers).values([
    { org_id: orgId, user_id: ownerId, role: 'owner' },
    { org_id: orgId, user_id: memberId, role: 'member' },
  ]);
  const { memberRoutes } = await import('../src/routes/members.js');
  app.route('/api/members', memberRoutes);
});

beforeEach(() => {
  service = inviteMailService();
  actingUserId = ownerId;
  forgetInviteMailPauseForTest();
  Object.assign(inviteMailDeps, saved, { env: HOSTED_ENV, fetch: service.fetch, triesMs: [60, 40] });
});

afterEach(() => { _setPausedStartForTest(false); });

after(async () => {
  Object.assign(inviteMailDeps, saved);
  const made = (await db.select({ id: orgMembers.user_id }).from(orgMembers).where(eq(orgMembers.org_id, orgId))).map((row) => row.id);
  const ids = [...new Set([...made, ownerId, memberId, agentId])];
  await db.delete(invites).where(inArray(invites.org_id, [orgId, otherOrgId]));
  await db.delete(spaceMembers).where(inArray(spaceMembers.user_id, ids));
  await db.delete(orgMembers).where(eq(orgMembers.org_id, orgId));
  await db.delete(users).where(inArray(users.id, ids));
  await db.delete(orgs).where(inArray(orgs.id, [orgId, otherOrgId]));
});

test('an invitation is emailed to its own address, once it is saved', async () => {
  let savedFirst = false;
  const send = service.fetch;
  inviteMailDeps.fetch = async (url, init) => {
    // Another connection sees the invitation: its transaction is over.
    savedFirst = Boolean((await inviteFor('maya'))?.token);
    return send(url, init);
  };
  const { status, body } = await invite('maya');
  assert.equal(status, 201);
  assert.equal(body.email, 'queued');
  assert.equal(savedFirst, true);
  assert.deepEqual(service.problems, []);
  const row = await inviteFor('maya');
  assert.equal(tokenOf(body), row.token);
  assert.deepEqual(service.mails, [{
    cell_id: HOSTED_ENV.DEFT_CELL_ID, request_id: inviteMailRequestId(row.token), invite_id: body.user_id, kind: 'invite',
    to: address('maya'), token: row.token, expires_at: body.expires_at,
  }]);
});

test('a new link is emailed too, to the address of the invitation and never one from the request', async () => {
  await invite('omar');
  const before = await inviteFor('omar');
  const { status, body } = await post(`/invites/${before.id}/reissue`, { email: 'someone.else@test.local', to: 'someone.else@test.local' });
  assert.equal(status, 200);
  assert.equal(body.email, 'queued');
  const [first, second] = service.mails;
  assert.equal(second!.to, address('omar'));
  assert.equal(second!.invite_id, first!.invite_id, 'the same person');
  assert.notEqual(second!.request_id, first!.request_id);
  assert.equal(second!.token, tokenOf(body));
  assert.equal(second!.token, (await inviteFor('omar')).token);
  assert.deepEqual(service.problems, []);
});

test('invited again after a revoke: the same person, so the newer link takes the place of the older one', async () => {
  await invite('again');
  const revoked = await app.request(`/api/members/invites/${(await inviteFor('again')).id}`, { method: 'DELETE' });
  assert.equal(revoked.status, 200);
  assert.equal((await invite('again')).status, 201);
  const [first, second] = service.mails;
  assert.equal(second!.invite_id, first!.invite_id);
  assert.notEqual(second!.request_id, first!.request_id);
});

test('no second try for a link that was revoked, replaced or used meanwhile', async () => {
  const send = service.fetch;
  const meanwhile: Record<string, (id: string) => Promise<unknown>> = {
    revoked: (id) => db.delete(invites).where(eq(invites.id, id)),
    replaced: (id) => db.update(invites).set({ token: `a-newer-link-${crypto.randomUUID()}` }).where(eq(invites.id, id)),
    used: (id) => db.update(invites).set({ accepted_at: new Date() }).where(eq(invites.id, id)),
  };
  for (const [name, change] of Object.entries(meanwhile)) {
    for (const again of [false, true]) {
      if (again) await invite(`${name}-again`);
      const person = again ? `${name}-again` : name;
      forgetInviteMailPauseForTest();
      service.mails = [];
      inviteMailDeps.fetch = async (url, init) => {
        const row = await inviteFor(person);
        if (row) await change(row.id);
        service.answers = ['refused connection'];
        return send(url, init);
      };
      const { status, body } = again ? await post(`/invites/${(await inviteFor(person)).id}/reissue`, {}) : await invite(person);
      assert.equal(status, again ? 200 : 201);
      assert.equal(body.email, 'not_sent', person);
      assert.equal(service.mails.length, 1, person);
      service.answers = [];
      inviteMailDeps.fetch = send;
    }
  }
});

test('self-hosted, or a service without this feature: the answers are what they always were', async () => {
  const expected = ['expires_at', 'invite_url', 'message', 'success', 'user_id'];
  inviteMailDeps.env = SELF_HOSTED_ENV;
  const made = await invite('self0');
  assert.equal(made.status, 201);
  assert.deepEqual(Object.keys(made.body).sort(), expected);
  const again = await post(`/invites/${(await inviteFor('self0')).id}/reissue`, {});
  assert.deepEqual(Object.keys(again.body).sort(), ['expires_at', 'invite_url', 'success']);
  assert.deepEqual(await emailStatus(), { status: 200, body: { states: {} } });
  assert.equal(service.mails.length + service.statusRequests.length, 0, 'no request leaves a self-hosted Deft');

  inviteMailDeps.env = HOSTED_ENV;
  service.always = 404;
  assert.deepEqual(Object.keys((await invite('off')).body).sort(), expected);
  assert.deepEqual(Object.keys((await post(`/invites/${(await inviteFor('off')).id}/reissue`, {})).body).sort(), ['expires_at', 'invite_url', 'success']);
});

test('whatever the service does, the invitation is made and its link works', async () => {
  let n = 0;
  for (const always of [400, 401, 404, 413, 429, 500, 'hang', 'refused connection'] as const) {
    forgetInviteMailPauseForTest();
    service.always = always;
    const name = `any${n += 1}`;
    const { status, body } = await invite(name);
    assert.equal(status, 201, String(always));
    assert.equal(tokenOf(body), (await inviteFor(name)).token);
    assert.equal(body.email, always === 404 ? undefined : 'not_sent', String(always));
  }
  forgetInviteMailPauseForTest();
  service.answers = [500];
  service.always = 202;
  service.mails = [];
  assert.equal((await invite('second-try')).body.email, 'queued');
  assert.equal(service.mails[0]!.request_id, service.mails[1]!.request_id);
});

test('no invitation, no email', async () => {
  await invite('twice');
  const guest = await inviteFor('twice');
  service.mails = [];
  assert.equal((await invite('twice')).body.code, 'ALREADY_INVITED');
  assert.equal((await invite('member')).body.code, 'ALREADY_MEMBER');
  assert.equal((await invite('agent')).body.code, 'VALIDATION_ERROR');
  assert.equal((await post('/invite', { email: DEFTY_EMAIL, role: 'guest' })).body.code, 'VALIDATION_ERROR');
  assert.equal((await post('/invite', { email: 'not an address' })).status, 400);
  assert.equal((await post(`/invites/${crypto.randomUUID()}/reissue`, {})).status, 404);
  // Adding a member needs a confirmed seat limit, which this workspace has none of.
  process.env.DEFT_HOSTED = 'true';
  try {
    assert.equal((await post('/invite', { email: address('no-seat'), role: 'member' })).body.code, 'SEAT_GROWTH_FROZEN');
  } finally { delete process.env.DEFT_HOSTED; }
  actingUserId = memberId;
  assert.equal((await invite('by-a-member')).status, 403);
  assert.equal((await post(`/invites/${guest.id}/reissue`, {})).status, 403);
  assert.equal((await emailStatus()).status, 403);
  actingUserId = ownerId;
  await db.update(invites).set({ accepted_at: new Date() }).where(eq(invites.id, guest.id));
  assert.equal((await post(`/invites/${guest.id}/reissue`, {})).status, 409);
  assert.equal(service.mails.length + service.statusRequests.length, 0);
});

test('twenty invitations while the service hangs: a few seconds more in all, not for each', async () => {
  inviteMailDeps.triesMs = saved.triesMs;
  service.always = 'hang';
  let slowest = 0;
  const started = Date.now();
  for (let i = 0; i < 20; i += 1) {
    const at = Date.now();
    const { status, body } = await invite(`team${i}`);
    assert.equal(status, 201);
    assert.equal(body.email, 'not_sent');
    if (i > 0) slowest = Math.max(slowest, Date.now() - at);
  }
  const total = Date.now() - started;
  console.log(`# twenty invitations with a hanging service: ${total} ms in all; slowest after the first: ${slowest} ms`);
  assert.equal(service.mails.length, 2, 'both tries of the first invitation');
  assert.ok(slowest < 2_000, `${slowest} ms`);
  assert.ok(total < 15_000, `${total} ms`);
});

test('email status: pending invitations of this workspace only, by invitation, without a token or an address', async () => {
  await db.delete(invites).where(eq(invites.org_id, orgId));
  const link = (madeHoursAgo: number, days = 7) => jwt.sign(
    { purpose: 'invite-accept', nonce: crypto.randomUUID(), iat: Math.floor(Date.now() / 1000) - madeHoursAgo * 3600 }, 'test-secret', { expiresIn: `${days}d` });
  const row = (name: string, token: string, extra: Record<string, unknown> = {}) => ({
    id: crypto.randomUUID(), org_id: orgId, email: address(name), token, invited_by: ownerId, expires_at: new Date(Date.now() + 86_400_000), ...extra,
  });
  const sent = row('s1', link(5)), refused = row('s2', link(5)), fresh = row('s3', link(0)), old = row('s4', link(5));
  const accepted = row('s5', link(1), { accepted_at: new Date() });
  const expired = row('s6', link(1), { expires_at: new Date(Date.now() - 1000) });
  const endless = row('s8', link(6), { expires_at: null });
  const elsewhere = row('s7', link(1), { org_id: otherOrgId });
  await db.insert(invites).values([sent, refused, fresh, old, accepted, expired, elsewhere, endless]);
  service.states = { [inviteMailRequestId(sent.token)]: 'sent', [inviteMailRequestId(refused.token)]: 'not_sent' };

  const { status, body } = await emailStatus();
  assert.equal(status, 200);
  assert.deepEqual(body, { states: { [sent.id]: 'sent', [refused.id]: 'not_sent', [old.id]: 'not_sent', [endless.id]: 'not_sent' } });
  assert.deepEqual(service.problems, []);
  assert.equal(service.statusRequests[0]!.request_ids[0], inviteMailRequestId(fresh.token), 'newest first');
  assert.equal(service.statusRequests[0]!.request_ids.length, 5);

  service.statusAnswer = 500;
  assert.deepEqual(await emailStatus(), { status: 200, body: { states: {} } });

  service.statusAnswer = 200;
  service.statusRequests = [];
  _setPausedStartForTest(true);
  assert.deepEqual(await emailStatus(), { status: 200, body: { states: {} } });
  assert.equal(service.statusRequests.length, 0);

  _setPausedStartForTest(false);
  assert.deepEqual(await emailStatus(), {
    status: 200,
    body: { states: { [sent.id]: 'sent', [refused.id]: 'not_sent', [old.id]: 'not_sent', [endless.id]: 'not_sent' } },
  });
  assert.equal(service.statusRequests.length, 1);
});

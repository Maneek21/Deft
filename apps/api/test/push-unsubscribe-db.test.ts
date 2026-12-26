import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test, { after, before, beforeEach } from 'node:test';
import bcrypt from 'bcryptjs';
import { Hono } from 'hono';
import { and, eq, inArray, sql } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import { auditLog, notifications, orgMembers, orgs, users, webPushSubscriptions, webSessions } from '@deft/db/schema';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// A browser's notifications end with the sign-in, and it learns whose subscription it holds.
const skip = !safeTestDatabaseUrl();
const PASSWORD = 'Made-up-password-2026!';
const NAMES = ['owner', 'admin', 'member', 'guest'] as const;
type Name = (typeof NAMES)[number];
const key = randomUUID().slice(0, 8);
const w = {
  orgId: randomUUID(), otherOrgId: randomUUID(),
  id: Object.fromEntries(NAMES.map((name) => [name, randomUUID()])) as Record<Name, string>,
  address: (name: Name) => `${name}-${key}@test.local`,
  async call(method: string, path: string, options: { as?: string; body?: unknown } = {}) {
    const res = await app.request(path, {
      method, headers: { 'content-type': 'application/json', ...(options.as ? { authorization: `Bearer ${options.as}` } : {}) },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    return { status: res.status, body: await res.json() as Record<string, any> };
  },
};
let db: typeof import('../src/lib/db.js').db;
let app: Hono;
let sessions: typeof import('../src/lib/web-sessions.js');

before(async () => {
  if (skip) return;
  ({ db } = await import('../src/lib/db.js'));
  sessions = await import('../src/lib/web-sessions.js');
  const { authMiddleware } = await import('../src/middleware/auth.js');
  app = new Hono();
  app.route('/api/auth', (await import('../src/routes/auth.js')).authRoutes);
  app.use('*', authMiddleware);
  app.route('/api/push', (await import('../src/routes/push.js')).pushRoutes);
  app.route('/api/members', (await import('../src/routes/members.js')).memberRoutes);
  const hash = await bcrypt.hash(PASSWORD, 4);
  await db.insert(orgs).values([{ id: w.orgId, name: 'Here', slug: `push-${key}` }, { id: w.otherOrgId, name: 'There', slug: `push-other-${key}` }]);
  await db.insert(users).values(NAMES.map((name) => ({ id: w.id[name], email: w.address(name), name: `Made-up ${name}`, password_hash: hash, email_verified: true })));
  await db.insert(orgMembers).values([
    ...NAMES.map((name) => ({ org_id: w.orgId, user_id: w.id[name], role: name })),
    { org_id: w.otherOrgId, user_id: w.id.member, role: 'member' as const },
  ]);
});
const clear = async () => {
  await db.delete(webPushSubscriptions).where(inArray(webPushSubscriptions.user_id, Object.values(w.id)));
  await db.delete(webSessions).where(inArray(webSessions.user_id, Object.values(w.id)));
};
beforeEach(async () => { if (!skip) await clear(); });
after(async () => {
  if (skip) return;
  await clear();
  const orgIds = [w.orgId, w.otherOrgId];
  await db.delete(notifications).where(inArray(notifications.org_id, orgIds));
  await db.delete(auditLog).where(inArray(auditLog.org_id, orgIds));
  await db.execute(sql`DELETE FROM attention_items WHERE org_id IN (${w.orgId}, ${w.otherOrgId})`);
  await db.delete(orgMembers).where(inArray(orgMembers.org_id, orgIds));
  await db.delete(users).where(inArray(users.id, Object.values(w.id)));
  await db.delete(orgs).where(inArray(orgs.id, orgIds));
  await (await import('../src/lib/db.js')).closeDb();
});

const signIn = async (name: Name, orgId = w.orgId) => sessions.createWebSession({ id: w.id[name], email: w.address(name), org_id: orgId });
async function pushFor(name: Name, orgId = w.orgId) {
  const hash = createHash('sha256').update(randomUUID()).digest('hex');
  await db.insert(webPushSubscriptions).values({ org_id: orgId, user_id: w.id[name], endpoint: 'x', endpoint_hash: hash, p256dh: 'x', auth: 'x' });
  return hash;
}
const left = async (name: Name) => (await db.select({ hash: webPushSubscriptions.endpoint_hash }).from(webPushSubscriptions)
  .where(eq(webPushSubscriptions.user_id, w.id[name]))).map((row) => row.hash).sort();
const status = async (token: string) => (await app.request('/api/push/status', { headers: { authorization: `Bearer ${token}` } })).json() as Promise<any>;

test('a subscription turned on in another workspace is the person’s own, and nothing is said of other people’s', { skip }, async () => {
  const [there, theirs] = [await pushFor('member', w.otherOrgId), await pushFor('admin')];
  const answer = await status((await signIn('member')).accessToken);
  assert.deepEqual(answer.devices, [], 'the list in Settings is of this workspace');
  assert.deepEqual(answer.own_endpoint_hashes, [there]);
  assert.ok(!JSON.stringify(answer).includes(theirs));
});

// The log out itself carries the hash: the access token may have run out by then.
const logOut = async (refreshToken: string, endpoint_hash?: unknown) => {
  const answer = await w.call('POST', '/api/auth/logout', { body: { refreshToken, endpoint_hash } });
  assert.deepEqual([answer.status, answer.body], [200, { ok: true }]);
};
const isOver = (session: { refreshToken: string }) => assert.rejects(sessions.rotateWebSession(session.refreshToken));

test('a log out ends the browser’s subscription with the session, in whichever workspace it is, and twice does no harm', { skip }, async () => {
  const [there, phone] = [await pushFor('member', w.otherOrgId), await pushFor('member')];
  const session = await signIn('member');
  for (let i = 0; i < 2; i++) {
    await logOut(session.refreshToken, there);
    assert.deepEqual(await left('member'), [phone]);
  }
  await isOver(session);
});

test('a log out with an access token that has run out ends the subscription all the same', { skip }, async () => {
  const mine = await pushFor('member');
  const session = await signIn('member');
  const { exp: _exp, iat: _iat, ...claims } = jwt.decode(session.accessToken) as Record<string, unknown>;
  const runOut = jwt.sign(claims, process.env.JWT_SECRET!, { expiresIn: -10 });
  assert.equal((await w.call('GET', '/api/push/status', { as: runOut })).status, 401);
  assert.equal((await w.call('POST', '/api/auth/logout', { as: runOut, body: { refreshToken: session.refreshToken, endpoint_hash: mine } })).status, 200);
  assert.deepEqual(await left('member'), []);
  await isOver(session);
});

test('a log out never ends another person’s subscription, and answers the same', { skip }, async () => {
  const [theirs, mine] = [await pushFor('admin'), await pushFor('member')];
  const session = await signIn('member');
  await logOut(session.refreshToken, theirs);
  assert.deepEqual([await left('admin'), await left('member')], [[theirs], [mine]]);
  await isOver(session);
});

test('a log out without a hash, or with one that is none, ends the session alone', { skip }, async () => {
  const mine = await pushFor('member');
  for (const none of [undefined, null, '', 7, [mine], `${mine}x`]) {
    const session = await signIn('member');
    await logOut(session.refreshToken, none);
    await isOver(session);
  }
  assert.deepEqual(await left('member'), [mine]);
});

test('only the person’s own refresh token ends a subscription', { skip }, async () => {
  const mine = await pushFor('member');
  const { accessToken } = await signIn('member');
  const forged = jwt.sign({ ...(jwt.decode(accessToken) as object), purpose: 'web-refresh' }, 'another secret');
  for (const refreshToken of [accessToken, forged, 'x']) assert.equal((await w.call('POST', '/api/auth/logout', { body: { refreshToken, endpoint_hash: mine } })).status, 401);
  assert.deepEqual(await left('member'), [mine]);
});

// The list of a person's own, and turning notifications on in another workspace.
test('the list of a person’s own has only active ones, of workspaces they are active in', { skip }, async () => {
  const [here, there, off] = [await pushFor('member'), await pushFor('member', w.otherOrgId), await pushFor('member')];
  await db.update(webPushSubscriptions).set({ is_active: false }).where(eq(webPushSubscriptions.endpoint_hash, off));
  const { accessToken } = await signIn('member');
  assert.deepEqual((await status(accessToken)).own_endpoint_hashes.sort(), [here, there].sort());
  const membership = and(eq(orgMembers.org_id, w.otherOrgId), eq(orgMembers.user_id, w.id.member));
  await db.update(orgMembers).set({ is_active: false }).where(membership);
  try {
    assert.deepEqual((await status(accessToken)).own_endpoint_hashes, [here]);
  } finally {
    await db.update(orgMembers).set({ is_active: true }).where(membership);
  }
});

const subscribe = async (token: string, endpoint: string) => {
  const { env } = await import('../src/lib/env.js');
  const saved = { VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY: env.VAPID_PRIVATE_KEY, VAPID_SUBJECT: env.VAPID_SUBJECT };
  Object.assign(env, { VAPID_PUBLIC_KEY: 'made-up', VAPID_PRIVATE_KEY: 'made-up', VAPID_SUBJECT: 'mailto:nobody@test.local' });
  try {
    const response = await app.request('/api/push/subscribe', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ endpoint, keys: { p256dh: 'p'.repeat(20), auth: 'a'.repeat(20) } }),
    });
    return { status: response.status, body: await response.json() as { error?: string; code?: string } };
  } finally {
    Object.assign(env, saved);
  }
};
const anEndpoint = () => `https://93.184.216.34/${randomUUID()}`;

test('nobody takes over a subscription of somebody else, nor of another workspace', { skip }, async () => {
  const endpoint = anEndpoint();
  assert.equal((await subscribe((await signIn('member', w.otherOrgId)).accessToken, endpoint)).status, 201);
  for (const name of ['member', 'admin'] as const) {
    const refused = await subscribe((await signIn(name)).accessToken, endpoint);
    assert.deepEqual([refused.status, refused.body.code], [409, 'SUBSCRIPTION_CONFLICT']);
  }
  assert.equal((await left('member')).length, 1);
});

test('somebody removed from a workspace loses its notifications, keeps those of the other one, and can turn them on there in the same browser', { skip }, async () => {
  const endpoint = anEndpoint();
  assert.equal((await subscribe((await signIn('member')).accessToken, endpoint)).status, 201);
  const [there, theirs] = [await pushFor('member', w.otherOrgId), await pushFor('admin')];
  const { accessToken } = await signIn('owner');
  const removed = await app.request(`/api/members/${w.id.member}`, { method: 'DELETE', headers: { authorization: `Bearer ${accessToken}` } });
  assert.equal(removed.status, 200, await removed.text());
  try {
    assert.deepEqual([await left('member'), await left('admin')], [[there], [theirs]]);
    assert.equal((await subscribe((await signIn('member', w.otherOrgId)).accessToken, endpoint)).status, 201);
  } finally {
    await db.update(orgMembers).set({ is_active: true }).where(and(eq(orgMembers.org_id, w.orgId), eq(orgMembers.user_id, w.id.member)));
  }
});

// A new password ends every sign-in of the person, so every browser's notifications too.
const changePassword = (token: string, current: string, next: string) => w.call('PATCH', '/api/auth/password', { as: token, body: { current_password: current, new_password: next } });
async function resetLink(name: Name, version?: number) {
  const [user] = await db.select().from(users).where(eq(users.id, w.id[name]));
  return jwt.sign({ id: w.id[name], org_id: w.orgId, purpose: 'password-reset', password_version: version ?? user!.password_version, jti: randomUUID(), issued_by: 'operator' },
    process.env.JWT_SECRET!, { expiresIn: '15m' });
}
const everywhere = async (name: Name) => [await pushFor(name), await pushFor(name), await pushFor(name, w.otherOrgId)].sort();

for (const how of ['changed in Settings', 'set by a link']) {
  test(`a password ${how} ends the person’s notifications in every workspace, and nobody else’s`, { skip }, async () => {
    await everywhere('member');
    const theirs = await pushFor('admin');
    const [here, there, other] = [await signIn('member'), await signIn('member', w.otherOrgId), await signIn('admin')];
    const name = how === 'set by a link' ? 'guest' : 'member';
    if (name === 'guest') await everywhere('guest');
    const answer = name === 'member' ? await changePassword(here.accessToken, PASSWORD, 'Another-password-2026!')
      : await w.call('POST', '/api/auth/reset-password', { body: { token: await resetLink('guest'), password: 'Another-password-2026!' } });
    assert.equal(answer.status, 200);
    assert.deepEqual(await left(name), []);
    assert.deepEqual(await left('admin'), [theirs]);
    if (name === 'member') for (const session of [here, there]) await assert.rejects(sessions.verifyWebAccess(session.accessToken));
    else assert.equal((await left('member')).length, 3);
    await sessions.verifyWebAccess(other.accessToken);
  });
}

test('a password that is not changed leaves the notifications as they are', { skip }, async () => {
  const mine = await everywhere('admin');
  const { accessToken } = await signIn('admin');
  assert.equal((await changePassword(accessToken, 'wrong', 'Another-password-2026!')).status, 403);
  assert.equal((await w.call('POST', '/api/auth/reset-password', { body: { token: await resetLink('admin', 99), password: 'Another-password-2026!' } })).status, 400);
  await assert.rejects(sessions.changeWebPassword(w.id.admin, 'hash', { expectedPasswordHash: 'an older one' }));
  assert.deepEqual(await left('admin'), mine);
  await sessions.verifyWebAccess(accessToken);
});

test('a new password beside log outs, renewals and an alert on its way: all of it finishes', { skip }, async () => {
  for (let round = 0; round < 10; round++) {
    const mine = await everywhere('owner');
    const signedIn = [await signIn('owner'), await signIn('owner'), await signIn('owner')];
    const [user] = await db.select().from(users).where(eq(users.id, w.id.owner));
    const [, renewal] = await Promise.all([
      sessions.changeWebPassword(w.id.owner, `hash ${round}`, { expectedPasswordHash: user!.password_hash! }),
      sessions.rotateWebSession(signedIn[2]!.refreshToken).catch((error: unknown) => error),
      ...signedIn.map(({ refreshToken }, index) => logOut(refreshToken, mine[index])),
      ...mine.map((hash) => db.update(webPushSubscriptions).set({ failure_count: 1 }).where(eq(webPushSubscriptions.endpoint_hash, hash))),
    ]);
    if (renewal instanceof Error) assert.ok(renewal instanceof sessions.WebSessionRefusedError, String(renewal));
    assert.deepEqual(await left('owner'), []);
  }
});

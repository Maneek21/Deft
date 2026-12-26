import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test, { after, before, beforeEach } from 'node:test';
import { Hono } from 'hono';
import { and, eq, inArray } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import { orgMembers, users, webPushSubscriptions, webSessions } from '@deft/db/schema';
import { accountMailWorld, PASSWORD, type Name } from './fixtures/account-mail.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

// What a browser asks when its person logs out, and how it learns whose subscription it holds.
const skip = !safeTestDatabaseUrl();
let w: Awaited<ReturnType<typeof accountMailWorld>>;
let db: typeof import('../src/lib/db.js').db;
let app: Hono;
let sessions: typeof import('../src/lib/web-sessions.js');

before(async () => {
  if (skip) return;
  ({ db } = await import('../src/lib/db.js'));
  sessions = await import('../src/lib/web-sessions.js');
  w = await accountMailWorld();
  const { authMiddleware } = await import('../src/middleware/auth.js');
  const { pushRoutes } = await import('../src/routes/push.js');
  app = new Hono();
  app.use('*', authMiddleware);
  app.route('/api/push', pushRoutes);
  app.route('/api/members', (await import('../src/routes/members.js')).memberRoutes);
  await db.insert(orgMembers).values({ org_id: w.otherOrgId, user_id: w.id.member, role: 'member' });
});
const clear = async () => {
  await db.delete(webPushSubscriptions).where(inArray(webPushSubscriptions.user_id, Object.values(w.id)));
  await db.delete(webSessions).where(inArray(webSessions.user_id, Object.values(w.id)));
};
beforeEach(async () => { if (!skip) await clear(); });
after(async () => {
  if (skip) return;
  await clear();
  await w.close();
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
const end = (token: string, endpoint_hash: unknown) => app.request('/api/push/unsubscribe', {
  method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ endpoint_hash }),
});
const status = async (token: string) => (await app.request('/api/push/status', { headers: { authorization: `Bearer ${token}` } })).json() as Promise<any>;

test('a browser ends its own subscription; the person’s other device stays, and a second time does no harm', { skip }, async () => {
  const [here, phone] = [await pushFor('member'), await pushFor('member')];
  const { accessToken } = await signIn('member');
  for (let i = 0; i < 2; i++) {
    const response = await end(accessToken, here);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { success: true });
    assert.deepEqual(await left('member'), [phone]);
  }
});

test('another person’s subscription stays, and the answer does not tell that there is one', { skip }, async () => {
  const theirs = await pushFor('admin');
  const response = await end((await signIn('member')).accessToken, theirs);
  assert.deepEqual([response.status, await response.json()], [200, { success: true }]);
  assert.deepEqual(await left('admin'), [theirs]);
});

test('a subscription turned on in another workspace is the person’s own: listed as such, and ended with the log out', { skip }, async () => {
  const [there, theirs] = [await pushFor('member', w.otherOrgId), await pushFor('admin')];
  const { accessToken } = await signIn('member');
  const answer = await status(accessToken);
  assert.deepEqual(answer.devices, [], 'the list in Settings is of this workspace');
  assert.deepEqual(answer.own_endpoint_hashes, [there]);
  assert.ok(!JSON.stringify(answer).includes(theirs));
  assert.equal((await end(accessToken, there)).status, 200);
  assert.deepEqual(await left('member'), []);
});

test('without a session, or without a hash, nothing is ended', { skip }, async () => {
  const here = await pushFor('member');
  const session = await signIn('member');
  for (const wrong of [undefined, '', here.slice(1), here.toUpperCase() + 'x', [here]]) assert.equal((await end(session.accessToken, wrong)).status, 400);
  await sessions.revokeWebSession(session.refreshToken);
  assert.equal((await end(session.accessToken, here)).status, 401);
  assert.deepEqual(await left('member'), [here]);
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

test('a sign-in that was ended on another device still ends the subscription of its own browser', { skip }, async () => {
  const [here, other] = [await pushFor('admin'), await pushFor('admin')];
  const { refreshToken } = await signIn('admin');
  await sessions.revokeWebSession(refreshToken);
  await logOut(refreshToken, here);
  assert.deepEqual(await left('admin'), [other]);
});

test('what ends sign-ins and subscriptions takes the sign-ins first, so none waits for another in a circle', { skip }, async () => {
  const [user] = await db.select().from(users).where(eq(users.id, w.id.owner));
  for (const [how, run] of [
    ['a log out', (refreshToken: string, hash: string) => logOut(refreshToken, hash)],
    ['a new password', () => sessions.changeWebPassword(w.id.owner, user!.password_hash!, { expectedPasswordHash: user!.password_hash! })],
  ] as const) {
    const hash = await pushFor('owner');
    const { accessToken, refreshToken } = await signIn('owner');
    const { sid } = jwt.decode(accessToken) as { sid: string };
    let done!: Promise<unknown>;
    await db.transaction(async (tx) => {
      await tx.select({ id: webSessions.id }).from(webSessions).where(eq(webSessions.id, sid)).for('update');
      done = Promise.resolve(run(refreshToken, hash));
      done.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 300));
      const free = await tx.select({ id: webPushSubscriptions.id }).from(webPushSubscriptions).where(eq(webPushSubscriptions.endpoint_hash, hash)).for('update', { skipLocked: true });
      assert.equal(free.length, 1, `${how} waits for the sign-in and holds no subscription`);
    });
    await done;
    assert.deepEqual(await left('owner'), [], how);
  }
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

test('notifications that are on for another workspace: the person is told so, and nobody else', { skip }, async () => {
  const endpoint = anEndpoint();
  assert.equal((await subscribe((await signIn('member', w.otherOrgId)).accessToken, endpoint)).status, 201);
  const mine = await subscribe((await signIn('member')).accessToken, endpoint);
  assert.deepEqual(mine, { status: 409, body: { error: 'Notifications in this browser are on for another workspace of yours.', code: 'SUBSCRIPTION_CONFLICT' } });
  const theirs = await subscribe((await signIn('admin')).accessToken, endpoint);
  assert.deepEqual(theirs, { status: 409, body: { error: 'This browser subscription belongs to another account', code: 'SUBSCRIPTION_CONFLICT' } });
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

test('a new password beside everything else that ends notifications: all of it finishes', { skip }, async () => {
  const { endOtherSignIns } = await import('../src/lib/sign-ins.js');
  for (let round = 0; round < 10; round++) {
    const mine = await everywhere('owner');
    const { accessToken } = await signIn('owner');
    const others = [await signIn('owner'), await signIn('owner')];
    const { sid } = jwt.decode(accessToken) as { sid: string };
    const [user] = await db.select().from(users).where(eq(users.id, w.id.owner));
    await Promise.all([
      endOtherSignIns({ id: w.id.owner, org_id: w.orgId, sid }, mine[0]!),
      sessions.changeWebPassword(w.id.owner, `hash ${round}`, { expectedPasswordHash: user!.password_hash! }),
      ...mine.map((hash) => end(accessToken, hash)),
      ...others.map(({ refreshToken }, index) => logOut(refreshToken, mine[index + 1])),
      db.update(webPushSubscriptions).set({ failure_count: 1 }).where(eq(webPushSubscriptions.endpoint_hash, mine[1]!)),
    ]);
    assert.deepEqual(await left('owner'), []);
  }
});

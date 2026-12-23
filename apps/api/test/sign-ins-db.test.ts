/**
 * The places a person is signed in, over HTTP against a real database: the
 * list, ending one, ending all but the current one, and who may not.
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import test, { after, before, beforeEach, type TestContext } from 'node:test';
import { and, eq, inArray, sql } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import { apiKeys, auditLog, orgMembers, webPushSubscriptions, webSessions } from '@deft/db/schema';
import { accountMailWorld, type Name } from './fixtures/account-mail.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
const PATH = '/api/auth/sign-ins';
type World = Awaited<ReturnType<typeof accountMailWorld>>;
type Pair = { accessToken: string; refreshToken: string; sid: string };
let w: World;
let db: typeof import('../src/lib/db.js').db;
let sessions: typeof import('../src/lib/web-sessions.js');

before(async () => {
  if (skip) return;
  ({ db } = await import('../src/lib/db.js'));
  sessions = await import('../src/lib/web-sessions.js');
  w = await accountMailWorld();
  const { signInRoutes } = await import('../src/routes/sign-ins.js');
  w.app.route(PATH, signInRoutes);
  const { auditRoutes } = await import('../src/routes/audit.js');
  const { authMiddleware } = await import('../src/middleware/auth.js');
  w.app.use('/api/audit/*', authMiddleware);
  w.app.route('/api/audit', auditRoutes);
  // The member has the same account in the other workspace.
  await db.insert(orgMembers).values({ org_id: w.otherOrgId, user_id: w.id.member, role: 'member' });
});
beforeEach(async () => {
  if (skip) return;
  await db.delete(webSessions).where(inArray(webSessions.user_id, Object.values(w.id)));
  await db.delete(webPushSubscriptions).where(inArray(webPushSubscriptions.user_id, Object.values(w.id)));
  await db.delete(auditLog).where(inArray(auditLog.org_id, [w.orgId, w.otherOrgId]));
});
after(async () => {
  if (skip) return;
  await db.delete(webPushSubscriptions).where(inArray(webPushSubscriptions.user_id, Object.values(w.id)));
  await db.delete(apiKeys).where(eq(apiKeys.org_id, w.orgId));
  await w.close();
  const { closeDb } = await import('../src/lib/db.js');
  await closeDb();
});

/** A sign-in; `daysAgo` moves when it was made. */
async function signIn(name: Name, daysAgo = 0, orgId = name === 'stranger' ? w.otherOrgId : w.orgId): Promise<Pair> {
  const pair = await sessions.createWebSession({ id: w.id[name], email: w.address(name), org_id: orgId });
  const { sid } = jwt.decode(pair.accessToken) as { sid: string };
  if (daysAgo) await db.update(webSessions).set({ created_at: new Date(Date.now() - daysAgo * 86400_000) }).where(eq(webSessions.id, sid));
  return { ...pair, sid };
}
const list = async (pair: Pair) => {
  const res = await w.call('GET', PATH, { as: pair.accessToken });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.sign_ins as Array<{ id: string; signed_in_at: string; expires_in_ms: number; current: boolean; workspace: string | null }>;
};
const works = async (pair: Pair) => (await w.call('GET', PATH, { as: pair.accessToken })).status === 200;
const audits = () => db.select().from(auditLog).where(and(inArray(auditLog.org_id, [w.orgId, w.otherOrgId]), eq(auditLog.action, 'sign_ins.ended')));
const pushHash = () => createHash('sha256').update(randomUUID()).digest('hex');
async function pushFor(name: Name, orgId = w.orgId) {
  const hash = pushHash();
  await db.insert(webPushSubscriptions).values({ org_id: orgId, user_id: w.id[name], endpoint: 'x', endpoint_hash: hash, p256dh: 'x', auth: 'x' });
  return hash;
}
const pushLeft = async (name: Name) => (await db.select({ h: webPushSubscriptions.endpoint_hash }).from(webPushSubscriptions).where(eq(webPushSubscriptions.user_id, w.id[name]))).map((row) => row.h).sort();

/** The text of every statement from now on. */
function watchStatements(t: TestContext): string[] {
  const statements: string[] = [];
  const query = pg.Client.prototype.query;
  t.mock.method(pg.Client.prototype, 'query', function (this: pg.Client, ...args: unknown[]) {
    statements.push(typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string }).text ?? '');
    return Reflect.apply(query, this, args);
  });
  return statements;
}

test('every person sees their own live sign-ins, newest first, and never what a session is recognised by', { skip }, async () => {
  for (const name of ['owner', 'admin', 'member', 'guest'] as const) {
    const old = await signIn(name, 5), current = await signIn(name, 2), newest = await signIn(name);
    const ended = await signIn(name), over = await signIn(name);
    await sessions.revokeWebSession(ended.refreshToken);
    await db.update(webSessions).set({ expires_at: new Date(Date.now() - 1000) }).where(eq(webSessions.id, over.sid));
    const rows = await list(current);
    assert.deepEqual(rows.map((row) => row.current), [false, true, false], name);
    assert.ok(rows[0]!.signed_in_at > rows[1]!.signed_in_at && rows[1]!.signed_in_at > rows[2]!.signed_in_at);
    assert.deepEqual(Object.keys(rows[0]!).sort(), ['current', 'expires_in_ms', 'id', 'signed_in_at', 'workspace']);
    assert.ok(rows.every((row) => row.workspace === null), 'only another workspace is named');
    const text = JSON.stringify(rows);
    for (const pair of [old, current, newest]) assert.ok(!text.includes(pair.sid), 'no session id');
    assert.equal(new Set(rows.map((row) => row.id)).size, 3);
    assert.deepEqual((await list(newest)).map((row) => row.id), rows.map((row) => row.id), 'the ids stay the same');
  }
});

test('each sign-in says how long it still lasts', { skip }, async () => {
  const here = await signIn('guest'), short = await signIn('guest', 1);
  await db.update(webSessions).set({ expires_at: new Date(Date.now() + 90_000) }).where(eq(webSessions.id, short.sid));
  const [current, other] = await list(here);
  assert.ok(other!.expires_in_ms > 60_000 && other!.expires_in_ms <= 90_000, String(other!.expires_in_ms));
  assert.ok(current!.expires_in_ms > 29 * 86400_000 && current!.expires_in_ms <= 30 * 86400_000, String(current!.expires_in_ms));
});

test('a sign-in to another workspace of the account shows its name, while the person is in it', { skip }, async () => {
  const here = await signIn('member'), there = await signIn('member', 1, w.otherOrgId);
  assert.deepEqual((await list(here)).map((row) => row.workspace), [null, `Mail other ${w.s}`]);
  assert.deepEqual((await list(there)).map((row) => row.workspace), [`Mail ${w.s}`, null]);
  const inOther = and(eq(orgMembers.org_id, w.otherOrgId), eq(orgMembers.user_id, w.id.member));
  await db.update(orgMembers).set({ is_active: false }).where(inOther);
  try {
    assert.equal((await list(here)).length, 1);
  } finally {
    await db.update(orgMembers).set({ is_active: true }).where(inOther);
  }
});

test('ending one refuses its next request and its refresh, and nothing else', { skip }, async () => {
  const here = await signIn('member'), other = await signIn('member', 1), third = await signIn('member', 2), colleague = await signIn('admin');
  const kept = await pushFor('member');
  const id = (await list(here))[1]!.id;
  assert.equal((await w.call('DELETE', `${PATH}/${id}`, { as: here.accessToken })).status, 200);
  assert.equal(await works(other), false);
  assert.equal((await w.call('POST', '/api/auth/refresh', { body: { refreshToken: other.refreshToken } })).status, 401);
  for (const pair of [here, third, colleague]) assert.equal(await works(pair), true);
  assert.deepEqual(await pushLeft('member'), [kept], 'which browser a notification goes to is not known for one sign-in');
  // A second press finds nothing, and writes nothing.
  assert.equal((await w.call('DELETE', `${PATH}/${id}`, { as: here.accessToken })).status, 404);
  const rows = await audits();
  assert.equal(rows.length, 1);
  const { org_id, actor_type, actor_id, entity_type, entity_id, before_state, after_state, metadata } = rows[0]!;
  assert.deepEqual({ org_id, actor_type, actor_id, entity_type, entity_id, before_state, after_state, metadata }, {
    org_id: w.orgId, actor_type: 'user', actor_id: w.id.member, entity_type: 'user', entity_id: w.id.member,
    before_state: null, after_state: null, metadata: { count: 1, everywhere_else: false },
  });
});

test('ending one reads no workspace name and sorts nothing', { skip }, async (t) => {
  const here = await signIn('guest'); await signIn('guest', 1);
  const id = (await list(here))[1]!.id;
  const statements = watchStatements(t);
  assert.equal((await w.call('DELETE', `${PATH}/${id}`, { as: here.accessToken })).status, 200);
  const reads = statements.filter((text) => text.includes('from "web_sessions"'));
  assert.ok(reads.length > 0);
  for (const text of reads) assert.doesNotMatch(text, /"orgs"|order by/);
});

test('someone else’s sign-in, an ended one, a run-out one, a session id and nonsense all get the same answer', { skip }, async () => {
  const here = await signIn('member'), admin = await signIn('admin'), stranger = await signIn('stranger'), over = await signIn('member', 1);
  const overId = (await list(here))[1]!.id;
  await db.update(webSessions).set({ expires_at: new Date(Date.now() - 1000) }).where(eq(webSessions.id, over.sid));
  const ids = [(await list(admin))[0]!.id, (await list(stranger))[0]!.id, overId, admin.sid, over.sid, here.sid, '0'.repeat(64), 'nonsense', '%00'];
  const answers = [];
  for (const id of ids) answers.push(await w.call('DELETE', `${PATH}/${id}`, { as: here.accessToken }));
  for (const answer of answers) assert.deepEqual(answer, { status: 404, body: { error: 'Sign-in not found', code: 'NOT_FOUND' } });
  // Nor may an owner end a member's.
  const owner = await signIn('owner');
  assert.equal((await w.call('DELETE', `${PATH}/${(await list(here))[0]!.id}`, { as: owner.accessToken })).status, 404);
  for (const pair of [here, admin, stranger]) assert.equal(await works(pair), true);
  assert.equal((await audits()).length, 0);
});

test('the current sign-in is not ended here', { skip }, async () => {
  const here = await signIn('guest');
  const res = await w.call('DELETE', `${PATH}/${(await list(here))[0]!.id}`, { as: here.accessToken });
  assert.deepEqual([res.status, res.body.code], [409, 'CURRENT_SIGN_IN']);
  assert.equal(await works(here), true);
});

test('ending everything else leaves this one, other people, and the notifications of this browser', { skip }, async () => {
  const here = await signIn('member'), a = await signIn('member', 1), b = await signIn('member', 2, w.otherOrgId), colleague = await signIn('admin');
  const mine = await pushFor('member'); await pushFor('member'); await pushFor('member', w.otherOrgId);
  const theirs = await pushFor('admin');
  const res = await w.call('POST', `${PATH}/end-others`, { as: here.accessToken, body: { this_browser_push: mine } });
  assert.deepEqual(res, { status: 200, body: { ended: 2 } });
  assert.deepEqual([await works(here), await works(a), await works(b), await works(colleague)], [true, false, false, true]);
  assert.deepEqual(await pushLeft('member'), [mine]);
  assert.deepEqual(await pushLeft('admin'), [theirs]);
  const rows = await audits();
  assert.deepEqual(rows.map((row) => row.org_id).sort(), [w.orgId, w.otherOrgId].sort(), 'each workspace has its own entry');
  assert.ok(rows.every((row) => JSON.stringify(row.metadata) === JSON.stringify({ count: 1, everywhere_else: true })));
  assert.deepEqual((await w.call('POST', `${PATH}/end-others`, { as: here.accessToken, body: { this_browser_push: mine } })).body, { ended: 0 });
  assert.equal((await audits()).length, 2, 'nothing ended, nothing written');
});

test('a workspace the person is no longer active in: ended too, not counted, and nothing in its audit log', { skip }, async (t) => {
  await db.insert(orgMembers).values({ org_id: w.otherOrgId, user_id: w.id.admin, role: 'member' });
  const inOther = and(eq(orgMembers.org_id, w.otherOrgId), eq(orgMembers.user_id, w.id.admin));
  t.after(async () => { await db.delete(orgMembers).where(inOther); });
  const here = await signIn('admin'), other = await signIn('admin', 1), left = await signIn('admin', 2, w.otherOrgId);
  await pushFor('admin'); await pushFor('admin', w.otherOrgId);
  await db.update(orgMembers).set({ is_active: false }).where(inOther);
  const statements = watchStatements(t);
  const res = await w.call('POST', `${PATH}/end-others`, { as: here.accessToken, body: { this_browser_push: null } });
  assert.deepEqual(res, { status: 200, body: { ended: 1 } });
  for (const pair of [other, left]) {
    assert.ok((await db.select().from(webSessions).where(eq(webSessions.id, pair.sid)))[0]!.revoked_at, 'ended');
    assert.equal((await w.call('POST', '/api/auth/refresh', { body: { refreshToken: pair.refreshToken } })).status, 401);
  }
  assert.deepEqual((await audits()).map((row) => [row.org_id, row.metadata]), [[w.orgId, { count: 1, everywhere_else: true }]]);
  assert.deepEqual(await pushLeft('admin'), []);
  const removal = statements.find((text) => text.startsWith('delete from "web_push_subscriptions"'))!;
  assert.match(removal, /"org_id" in \(/, 'the workspaces are named');
});

test('owners and admins read in the audit log how many sign-ins ended and which way, and nothing more', { skip }, async () => {
  const here = await signIn('guest'), one = await signIn('guest', 1); await signIn('guest', 2); await signIn('guest', 3);
  assert.equal((await w.call('DELETE', `${PATH}/${(await list(here))[1]!.id}`, { as: here.accessToken })).status, 200);
  assert.equal((await w.call('POST', `${PATH}/end-others`, { as: here.accessToken, body: {} })).status, 200);
  assert.equal(await works(one), false);
  const entry = { org_id: w.orgId, actor_type: 'user', actor_id: w.id.owner, action: 'sign_ins.ended', entity_type: 'user', entity_id: w.id.owner };
  const more = { count: 3, everywhere_else: true, workspace: 'Hidden name' };
  await db.insert(auditLog).values([
    { ...entry, before_state: more, after_state: more, metadata: more },
    { ...entry, entity_id: 'odd', metadata: { count: 'Hidden name', everywhere_else: true } },
    { ...entry, entity_id: 'half', metadata: { count: 1 } },
    { ...entry, entity_id: 'project', entity_type: 'project', metadata: more },
    { ...entry, entity_id: 'other', action: 'user.updated', metadata: more },
  ]);
  const nothing = [null, null, null, true];
  for (const name of ['owner', 'admin'] as const) {
    const res = await w.call('GET', '/api/audit', { as: (await signIn(name)).accessToken });
    assert.equal(res.status, 200, name);
    const shown = (id: string) => (res.body as any as Array<Record<string, any>>).filter((row) => row.entity_id === id)
      .map((row) => [row.metadata, row.before_state, row.after_state, row.content_omitted]);
    assert.deepEqual(shown(w.id.guest), [[{ count: 2, everywhere_else: true }, null, null, undefined], [{ count: 1, everywhere_else: false }, null, null, undefined]], name);
    assert.deepEqual(shown(w.id.owner), [[{ count: 3, everywhere_else: true }, null, null, undefined]], name);
    for (const id of ['odd', 'half', 'project', 'other']) assert.deepEqual(shown(id), [nothing], id);
  }
  for (const name of ['member', 'guest'] as const) assert.equal((await w.call('GET', '/api/audit', { as: (await signIn(name)).accessToken })).status, 403, name);
});

test('a browser that cannot tell its own notifications leaves them all; one without any stops them all', { skip }, async () => {
  const here = await signIn('member');
  const first = await pushFor('member');
  assert.equal((await w.call('POST', `${PATH}/end-others`, { as: here.accessToken, body: {} })).status, 200);
  assert.deepEqual(await pushLeft('member'), [first]);
  assert.equal((await w.call('POST', `${PATH}/end-others`, { as: here.accessToken, body: { this_browser_push: null } })).status, 200);
  assert.deepEqual(await pushLeft('member'), []);
  for (const body of [{ this_browser_push: 'x' }, { extra: 1 }, [], undefined]) {
    assert.deepEqual(await w.call('POST', `${PATH}/end-others`, { as: here.accessToken, body }), { status: 400, body: { error: 'Invalid input', code: 'VALIDATION_ERROR' } });
  }
});

test('two browsers ending each other at once leave exactly one', { skip }, async () => {
  const a = await signIn('member'), b = await signIn('member', 1);
  const answers = await Promise.all([a, b].map((pair) => w.call('POST', `${PATH}/end-others`, { as: pair.accessToken, body: {} })));
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, 401]);
  assert.equal([await works(a), await works(b)].filter(Boolean).length, 1);
});

/** Both requests wait for the session's row, `first` in front, and then go on in that order. */
async function inOrder<A, B>(sid: string, first: () => Promise<A>, second: () => Promise<B>): Promise<[A, B]> {
  const holder = new pg.Client({ connectionString: safeTestDatabaseUrl() });
  await holder.connect();
  const waiting = async (count: number) => {
    for (let n = 0; n < 200; n += 1) {
      // Not on `holder`: inside its transaction the answer would stay the first one.
      const { rows } = await db.execute(sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%web_sessions%'`);
      if (rows[0]!.n === count) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`${count} requests never waited`);
  };
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM web_sessions WHERE id = $1 FOR UPDATE', [sid]);
    const a = first();
    await waiting(1);
    const b = second();
    await waiting(2);
    await holder.query('COMMIT');
    return await Promise.all([a, b]);
  } finally {
    await holder.end();
  }
}

test('a token refreshed at the same moment as the sign-out is refused, whichever comes first', { skip }, async () => {
  const here = await signIn('owner');
  const endings = {
    one: async (id: string) => w.call('DELETE', `${PATH}/${id}`, { as: here.accessToken }),
    others: async () => w.call('POST', `${PATH}/end-others`, { as: here.accessToken, body: {} }),
  };
  for (const [name, end] of Object.entries(endings)) {
    for (const refreshFirst of [true, false]) {
      const other = await signIn('owner', 1);
      const id = (await list(here)).find((row) => !row.current)!.id;
      const refresh = () => w.call('POST', '/api/auth/refresh', { body: { refreshToken: other.refreshToken } });
      const [refreshed, ended] = refreshFirst
        ? await inOrder(other.sid, refresh, () => end(id))
        : (await inOrder(other.sid, () => end(id), refresh)).reverse() as [Awaited<ReturnType<typeof refresh>>, Awaited<ReturnType<typeof refresh>>];
      const which = `${name}, ${refreshFirst ? 'refresh' : 'sign-out'} first`;
      assert.equal(ended.status, 200, which);
      assert.equal(refreshed.status, refreshFirst ? 200 : 401, which);
      const tokens = refreshFirst ? refreshed.body as Pair : other;
      if (refreshFirst) assert.notEqual(tokens.refreshToken, other.refreshToken);
      assert.equal(await works(tokens), false, which);
      assert.equal((await w.call('POST', '/api/auth/refresh', { body: { refreshToken: tokens.refreshToken } })).status, 401, which);
      assert.deepEqual((await list(here)).map((row) => row.current), [true], which);
    }
  }
});

test('no session, no list: no token, a removed person, an agent’s key and a refresh token are refused', { skip }, async () => {
  const removed = await signIn('member');
  const membership = and(eq(orgMembers.org_id, w.orgId), eq(orgMembers.user_id, w.id.member));
  const calls = [['GET', PATH, undefined], ['DELETE', `${PATH}/${'0'.repeat(64)}`, undefined], ['POST', `${PATH}/end-others`, {}]] as const;
  const key = `deft_${randomUUID().replaceAll('-', '')}`;
  await db.insert(apiKeys).values({ org_id: w.orgId, created_by: w.id.owner, name: 'Made-up key', permissions: ['read'], key_hash: createHash('sha256').update(key).digest('hex'), key_prefix: key.slice(0, 12) });
  for (const [method, path, body] of calls) {
    assert.equal((await w.call(method, path, { body })).status, 401);
    assert.equal((await w.call(method, path, { as: key, body })).status, 401);
    assert.equal((await w.call(method, path, { as: removed.refreshToken, body })).status, 401);
  }
  await db.update(orgMembers).set({ is_active: false }).where(membership);
  try {
    for (const [method, path, body] of calls) assert.equal((await w.call(method, path, { as: removed.accessToken, body })).status, 403);
  } finally {
    await db.update(orgMembers).set({ is_active: true }).where(membership);
  }
  // Keys are left alone by "everywhere else".
  const owner = await signIn('owner');
  assert.equal((await w.call('POST', `${PATH}/end-others`, { as: owner.accessToken, body: {} })).status, 200);
  assert.equal((await db.select().from(apiKeys).where(eq(apiKeys.org_id, w.orgId)))[0]!.is_active, true);
});

test('an open live connection of an ended sign-in is cut; the one kept stays', { skip }, async () => {
  const { setupSocket } = await import('../src/socket.js');
  const { io: connect } = createRequire(new URL('../../web/package.json', import.meta.url))('socket.io-client');
  const server = createServer();
  const sockets = setupSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const here = await signIn('member'), one = await signIn('member', 1), rest = await signIn('member', 2);
  const open = async (pair: Pair) => {
    const client = connect(url, { auth: { token: pair.accessToken }, transports: ['websocket'], reconnection: false });
    await new Promise((resolve, reject) => { client.once('presence:init', resolve); client.once('connect_error', reject); });
    return client;
  };
  const clients = [await open(here), await open(one), await open(rest)];
  const cut = (client: any) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('still connected')), 5000);
    client.once('disconnect', () => { clearTimeout(timer); resolve(); });
  });
  try {
    const first = cut(clients[1]);
    await w.call('DELETE', `${PATH}/${(await list(here))[1]!.id}`, { as: here.accessToken });
    await first;
    assert.equal(clients[2].connected, true);
    const second = cut(clients[2]);
    await w.call('POST', `${PATH}/end-others`, { as: here.accessToken, body: {} });
    await second;
    assert.equal(clients[0].connected, true);
    await assert.rejects(open(one), /Invalid token/);
  } finally {
    for (const client of clients) client.close();
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
  }
});

test('ending is limited per person', { skip }, async () => {
  const here = await signIn('stranger');
  const statuses: number[] = [];
  for (let n = 0; n < 31; n += 1) statuses.push((await w.call('DELETE', `${PATH}/${'0'.repeat(64)}`, { as: here.accessToken })).status);
  assert.equal(statuses.at(-1), 429);
  assert.equal(statuses.filter((status) => status === 429).length, 1);
  assert.equal(await works(here), true, 'the list still opens');
  const guest = await signIn('guest');
  assert.equal((await w.call('DELETE', `${PATH}/${'0'.repeat(64)}`, { as: guest.accessToken })).status, 404, 'another person is not held up');
});

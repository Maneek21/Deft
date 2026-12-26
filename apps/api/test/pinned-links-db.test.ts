// Pinned messages (routes/pins.ts): who may read them and with them their links, and that an edit, a deletion and an
// unpin reach everybody who has the channel open.
// Run: DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/pinned-links-db.test.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { closeDb } from '../src/lib/db.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { messageRoutes } from '../src/routes/messages.js';
import { pinRoutes } from '../src/routes/pins.js';
import { setupSocket } from '../src/socket.js';

const { io: connectSocket } = createRequire(new URL('../../web/package.json', import.meta.url))('socket.io-client');
const DATABASE_URL = safeTestDatabaseUrl();
if (!DATABASE_URL) throw new Error('This test needs a disposable DEFT_TEST_DATABASE_URL');

const c = new pg.Client({ connectionString: DATABASE_URL });
const q = async (text: string, values: unknown[] = []) => (await c.query(text, values)).rows;
const id = () => randomUUID();
const org = id(), otherOrg = id();
const P = { owner: id(), admin: id(), member: id(), guest: id(), removed: id(), left: id(), outside: id(), stranger: id() };
const room = id(), root = id(), reply = id();
const LINK = '<p>Read <a href="https://a.test/plan">the plan</a></p>';
const token: Record<string, string> = {};

const app = new Hono();
app.use('/api/*', authMiddleware);
app.route('/api/spaces', pinRoutes);
app.route('/api/messages', messageRoutes);
async function call(bearer: string | undefined, method: string, path: string, body?: unknown) {
  const res = await app.request(path, { method, headers: { ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}), 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json() as any };
}

before(async () => {
  await c.connect();
  await q(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Pins', $2), ($3, 'Elsewhere', $4)`, [org, `pins-${org}`, otherOrg, `pins-${otherOrg}`]);
  for (const [name, who] of Object.entries(P)) {
    const where = name === 'stranger' ? otherOrg : org;
    await q(`INSERT INTO users (id, email, name) VALUES ($1, $2, $3)`, [who, `${who}@test.local`, name]);
    await q(`INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)`, [id(), where, who, ['owner', 'admin', 'guest'].includes(name) ? name : 'member']);
    token[name] = (await createWebSession({ id: who, org_id: where, email: `${who}@test.local` })).accessToken;
  }
  await q(`UPDATE org_members SET is_active = false WHERE user_id = $1`, [P.left]);
  await q(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'launch', 'private', $3)`, [room, org, P.owner]);
  for (const who of [P.owner, P.admin, P.member, P.guest, P.left, P.stranger]) await q(`INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)`, [id(), room, who]);
  await q(`INSERT INTO messages (id, org_id, space_id, user_id, content, parent_id) VALUES ($1, $3, $4, $5, $6, NULL), ($2, $3, $4, $5, 'A reply', $1)`, [root, reply, org, room, P.member, LINK]);
});

after(async () => {
  const orgs = [[org, otherOrg]];
  await q(`DELETE FROM pinned_messages WHERE space_id = $1`, [room]);
  await q(`DELETE FROM message_versions WHERE message_id = ANY($1::text[])`, [[root, reply]]);
  for (const table of ['notifications', 'attention_events', 'attention_items', 'audit_log', 'job_queue', 'web_sessions']) await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, orgs);
  await q(`DELETE FROM space_members WHERE space_id = $1`, [room]);
  await q(`DELETE FROM messages WHERE id = $1`, [reply]);
  await q(`DELETE FROM messages WHERE id = $1`, [root]);
  await q(`DELETE FROM spaces WHERE id = $1`, [room]);
  await q(`DELETE FROM org_members WHERE org_id = ANY($1::text[])`, orgs);
  await q(`DELETE FROM users WHERE id = ANY($1::text[])`, [Object.values(P)]);
  await q(`DELETE FROM orgs WHERE id = ANY($1::text[])`, orgs);
  await c.end();
  await closeDb();
});

test('people of the channel read its pins with their links; a reply names the message it answers', async () => {
  for (const messageId of [root, reply]) assert.equal((await call(token.member, 'POST', `/api/spaces/${room}/pins`, { message_id: messageId })).status, 201);
  for (const name of ['owner', 'admin', 'member', 'guest']) {
    const { status, body } = await call(token[name], 'GET', `/api/spaces/${room}/pins`);
    assert.equal(status, 200, name);
    assert.deepEqual(body.map((pin: any) => [pin.message_id, pin.parent_id, pin.content]), [[reply, root, 'A reply'], [root, null, LINK]], name);
  }
});

test('nobody else reads them: not in the channel, deactivated, another workspace, an agent key, no session', async () => {
  for (const [name, bearer, status] of [['outside', token.outside, 403], ['left', token.left, 403], ['stranger', token.stranger, 403], ['agent key', 'deft_agent_0123456789abcdef', 401], ['nobody', undefined, 401]] as const) {
    for (const [method, path, body] of [['GET', '', undefined], ['POST', '', { message_id: root }], ['DELETE', `/${root}`, undefined]] as const) {
      const answer = await call(bearer, method, `/api/spaces/${room}/pins${path}`, body);
      assert.equal(answer.status, status, `${name} ${method}`);
      assert.deepEqual(Object.keys(answer.body).sort(), ['code', 'error'], `${name} ${method}`);
    }
  }
  assert.equal((await q(`SELECT count(*)::int n FROM pinned_messages WHERE space_id = $1`, [room]))[0].n, 2);
  // Taken out of the channel, a person no longer reads them.
  await q(`INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)`, [id(), room, P.removed]);
  assert.equal((await call(token.removed, 'GET', `/api/spaces/${room}/pins`)).status, 200);
  await q(`DELETE FROM space_members WHERE space_id = $1 AND user_id = $2`, [room, P.removed]);
  assert.equal((await call(token.removed, 'GET', `/api/spaces/${room}/pins`)).status, 403);
});

test('an edit, an unpin and a deletion are told to everybody who has the channel open, and to nobody else', async () => {
  const server = createServer();
  const sockets = setupSocket(server, {
    verifyAccess: async (who: string) => ({ id: who, org_id: org, email: 'x@test.local', sid: `sid-${who}`, exp: Math.floor(Date.now() / 1000) + 600 }) as never,
    recordLastSeen: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const heard: Record<string, Array<[string, unknown]>> = {};
  const clients: any[] = [];
  try {
    for (const who of [P.owner, P.guest, P.outside]) {
      const client = connectSocket(`http://127.0.0.1:${(server.address() as { port: number }).port}`, { auth: { token: who }, transports: ['websocket'], reconnection: false });
      clients.push(client);
      const list: Array<[string, unknown]> = heard[who] = [];
      client.on('message:edited', (data: any) => list.push(['edited', data.content]));
      client.on('message:deleted', (data: any) => list.push(['deleted', data.id]));
      client.on('pins:updated', (data: any) => list.push(['pins', data.space_id]));
      await new Promise((resolve, reject) => { client.once('presence:init', resolve); client.once('connect_error', reject); });
      await new Promise<void>((resolve) => client.emit('space:join', room, () => resolve()));
    }
    const edited = '<p>Read <a href="https://a.test/new">the new plan</a></p>';
    assert.equal((await call(token.member, 'PATCH', `/api/messages/${root}`, { content: edited })).status, 200);
    assert.equal((await call(token.member, 'GET', `/api/spaces/${room}/pins`)).body[1].content, edited);
    assert.equal((await call(token.owner, 'DELETE', `/api/spaces/${room}/pins/${reply}`)).status, 200);
    assert.equal((await call(token.member, 'DELETE', `/api/messages/${root}`)).status, 200);
    assert.deepEqual((await call(token.member, 'GET', `/api/spaces/${room}/pins`)).body, []);
    await new Promise((resolve) => setTimeout(resolve, 400));
    for (const who of [P.owner, P.guest]) assert.deepEqual(heard[who], [['edited', edited], ['pins', room], ['deleted', root]]);
    assert.deepEqual(heard[P.outside], []);
  } finally {
    for (const client of clients) client.close();
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
  }
});

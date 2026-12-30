import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { inboxRoutes } from '../src/routes/inbox.js';
import { messageRoutes } from '../src/routes/messages.js';
import { spaceRoutes } from '../src/routes/spaces.js';

const DATABASE_URL = process.env.DEFT_TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:55432/deft_test';
const stamp = randomUUID().slice(0, 8);
const ORG = `perf-chat-org-${stamp}`;
const U1 = `perf-chat-u1-${stamp}`;
const U2 = `perf-chat-u2-${stamp}`;
const U3 = `perf-chat-u3-${stamp}`;
const ROOM = `perf-chat-room-${stamp}`;

let client: pg.Client;

function makeApp(userId: string) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: ORG, email: `${userId}@test.local`, role: 'member', sid: `sid-${stamp}` } as any);
    await next();
  });
  app.route('/api/spaces', spaceRoutes);
  app.route('/api/messages', messageRoutes);
  app.route('/api/inbox', inboxRoutes);
  return app;
}

before(async () => {
  client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  await client.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, $1, $1)`, [ORG]);
  for (const id of [U1, U2, U3]) {
    await client.query(`INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, $3, 'human', false)`, [id, `${id}@test.local`, id]);
    await client.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'member', true)`, [ORG, id]);
  }
  await client.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'general', 'public', $3)`, [ROOM, ORG, U1]);
  await client.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2), (gen_random_uuid()::text, $1, $3)`, [ROOM, U1, U2]);
});

after(async () => {
  await client.query(`DELETE FROM job_queue WHERE org_id = $1`, [ORG]);
  await client.query(`DELETE FROM messages WHERE org_id = $1`, [ORG]);
  await client.query(`DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = $1)`, [ORG]);
  await client.query(`DELETE FROM spaces WHERE org_id = $1`, [ORG]);
  await client.query(`DELETE FROM org_members WHERE org_id = $1`, [ORG]);
  await client.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [[U1, U2, U3]]);
  await client.query(`DELETE FROM orgs WHERE id = $1`, [ORG]);
  await client.end();
  await closeDb();
});

test('POST /api/spaces deduplicates existing DM via grouped query', async () => {
  const app = makeApp(U1);
  const first = await app.request('/api/spaces', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'dm', name: 'dm', user_ids: [U2] }),
  });
  assert.equal(first.status, 201, await first.clone().text());
  const firstBody = await first.json() as { id: string };

  const second = await app.request('/api/spaces', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'dm', name: 'dm', user_ids: [U2] }),
  });
  assert.equal(second.status, 200);
  const secondBody = await second.json() as { id: string };
  assert.equal(secondBody.id, firstBody.id);

  // Different peer creates a distinct DM.
  const third = await app.request('/api/spaces', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'dm', name: 'dm', user_ids: [U3] }),
  });
  assert.equal(third.status, 201);
  const thirdBody = await third.json() as { id: string };
  assert.notEqual(thirdBody.id, firstBody.id);

  // Seed unread messages from U2 and U3 for batched inbox test.
  await client.query(
    `INSERT INTO messages (id, org_id, space_id, user_id, content)
     VALUES ($1, $2, $3, $4, 'hello u1 from u2'), ($5, $2, $6, $7, 'hello u1 from u3')`,
    [`m1-${stamp}`, ORG, firstBody.id, U2, `m2-${stamp}`, thirdBody.id, U3],
  );

  const countRes = await app.request('/api/inbox?count_only=1&kinds=dm_unread');
  assert.equal(countRes.status, 200);
  const countJson = await countRes.json() as { unread_count: number };
  assert.equal(countJson.unread_count, 2);

  const listRes = await app.request('/api/inbox?kinds=dm_unread');
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json() as { items: Array<{ body: string | null }> };
  assert.equal(listJson.items.length, 2);
  assert.ok(listJson.items.some((item) => item.body === 'hello u1 from u2'));
  assert.ok(listJson.items.some((item) => item.body === 'hello u1 from u3'));
});

test('POST /api/messages/:spaceId checks membership in one query and bounds GET thread', async () => {
  const outsider = makeApp(U3);
  const denied = await outsider.request(`/api/messages/${ROOM}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'should fail' }),
  });
  assert.equal(denied.status, 403);

  const member = makeApp(U1);
  const root = await member.request(`/api/messages/${ROOM}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'root post' }),
  });
  assert.equal(root.status, 201);
  const rootId = (await root.json() as { id: string }).id;

  for (let i = 0; i < 4; i += 1) {
    const r = await member.request(`/api/messages/${ROOM}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: `reply ${i}`, parent_id: rootId }),
    });
    assert.equal(r.status, 201);
  }

  const threadLimited = await member.request(`/api/messages/${rootId}/thread?limit=2`);
  assert.equal(threadLimited.status, 200);
  const limitedJson = await threadLimited.json() as { replies: unknown[] };
  assert.equal(limitedJson.replies.length, 2);
});

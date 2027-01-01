import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = !url;
const run = randomUUID().slice(0, 8);
const token = `hiddenSearch${run}`;
const org = `hs-org-${run}`;
const alice = `hs-alice-${run}`;
const room = `hs-room-${run}`;

const ids = {
  visiblePlain: `hs-vis-plain-${run}`,
  visibleNullMeta: `hs-vis-null-${run}`,
  hiddenToolStep: `hs-hid-tool-${run}`,
  hiddenGeneric: `hs-hid-gen-${run}`,
  systemNote: `hs-sys-note-${run}`,
};

let client: pg.Client;

const { closeDb } = await import('../src/lib/db.js');
const { searchRoutes } = await import('../src/routes/search.js');
const { executeToolCall } = await import('../src/lib/agent-context.js');

async function getSearch(path: string) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user' as never, {
      id: alice,
      org_id: org,
      role: 'member',
      email: `${alice}@example.test`,
      sid: randomUUID(),
    } as never);
    await next();
  });
  app.route('/api/search', searchRoutes);
  const res = await app.request(path, { method: 'GET' });
  assert.equal(res.status, 200, `${path} -> ${res.status}`);
  return await res.json() as any;
}

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url! });
  await client.connect();
  await client.query('INSERT INTO orgs(id, name, slug) VALUES($1, $1, $1)', [org]);
  await client.query("INSERT INTO users(id, email, name, kind) VALUES($1, $1 || '@example.test', 'Alice', 'human')", [alice]);
  await client.query("INSERT INTO org_members(id, org_id, user_id, role, is_active) VALUES(gen_random_uuid()::text, $1, $2, 'member', true)", [org, alice]);
  await client.query("INSERT INTO spaces(id, org_id, name, type, is_archived, created_by) VALUES($1, $2, 'general', 'public', false, $3)", [room, org, alice]);
  await client.query('INSERT INTO space_members(id, space_id, user_id) VALUES(gen_random_uuid()::text, $1, $2)', [room, alice]);

  const rows: Array<[string, string, unknown]> = [
    [ids.visiblePlain, `Blocked on ${token} release`, {}],
    [ids.visibleNullMeta, `Waiting on ${token} checklist`, null],
    [ids.hiddenToolStep, `Blocked on ${token} hidden tool step`, { kind: 'tool_result', hidden: true }],
    [ids.hiddenGeneric, `Stuck on ${token} internal work step`, { hidden: true }],
    [ids.systemNote, `Blocked on ${token} delivery note`, { kind: 'system_note' }],
  ];
  for (const [id, content, metadata] of rows) {
    await client.query(
      'INSERT INTO messages(id, org_id, space_id, user_id, content, metadata) VALUES($1, $2, $3, $4, $5, $6)',
      [id, org, room, alice, content, metadata],
    );
  }
});

after(async () => {
  if (skip) return;
  try {
    await client.query('DELETE FROM messages WHERE org_id = $1', [org]);
    await client.query('DELETE FROM space_members WHERE space_id = $1', [room]);
    await client.query('DELETE FROM spaces WHERE org_id = $1', [org]);
    await client.query('DELETE FROM org_members WHERE org_id = $1', [org]);
    await client.query('DELETE FROM users WHERE id = $1', [alice]);
    await client.query('DELETE FROM orgs WHERE id = $1', [org]);
  } finally {
    await client.end();
    await closeDb();
  }
});

test('GET /api/search excludes hidden work steps while keeping visible messages and system_note handling', { skip }, async () => {
  const expected = [ids.visiblePlain, ids.visibleNullMeta].sort();

  const unfiltered = await getSearch(`/api/search?q=${encodeURIComponent(token)}`);
  assert.deepEqual(unfiltered.messages.map((m: { id: string }) => m.id).sort(), expected);

  const filtered = await getSearch(`/api/search?q=${encodeURIComponent(token)}&space_id=${encodeURIComponent(room)}`);
  assert.deepEqual(filtered.messages.map((m: { id: string }) => m.id).sort(), expected);
});

test('GET /api/search/messages excludes hidden work steps while keeping visible messages and system_note handling', { skip }, async () => {
  const expected = [ids.visiblePlain, ids.visibleNullMeta].sort();
  const page = await getSearch(`/api/search/messages?q=${encodeURIComponent(token)}&limit=20`);
  assert.deepEqual(page.messages.map((m: { id: string }) => m.id).sort(), expected);
});

test('agent search_messages excludes hidden work steps while keeping visible messages and system_note handling', { skip }, async () => {
  const expected = [ids.visiblePlain, ids.visibleNullMeta].sort();

  const byQuery = await executeToolCall('search_messages', { query: token, limit: 20 }, org, alice);
  assert.deepEqual((byQuery.result as Array<{ id: string }>).map((m) => m.id).sort(), expected);

  const byRoom = await executeToolCall('search_messages', { space_id: room, limit: 20 }, org, alice);
  assert.deepEqual((byRoom.result as Array<{ id: string }>).map((m) => m.id).sort(), expected);
});

test('agent search_blockers excludes hidden work steps while keeping visible messages and current system_note handling', { skip }, async () => {
  const expected = [ids.visiblePlain, ids.visibleNullMeta, ids.systemNote].sort();
  const res = await executeToolCall('search_blockers', { query: token, days: 7 }, org, alice);
  assert.deepEqual((res.result as Array<{ id: string }>).map((m) => m.id).sort(), expected);
});

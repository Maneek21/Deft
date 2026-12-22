import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import type { ToolContext, ToolResult } from '../src/lib/mcp-tools/types.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
let fx: DrivesFixture;
let ctx: ToolContext;
let defty: string;
const root = randomUUID(), answer = randomUUID(), old = randomUUID(), live = randomUUID(), gone = randomUUID();
const conversation = randomUUID();
const q = (text: string, params: unknown[] = []) => fx.client.query(text, params);
const get = async (path: string) => {
  const res = await fx.request(fx.people.member, 'GET', path);
  assert.equal(res.status, 200, path);
  return await res.json() as any;
};
const data = (result: ToolResult) => {
  assert.ok(!result.isError, result.content[0]?.text);
  return JSON.parse(result.content[0]!.text);
};
const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id).sort();

before(async () => {
  if (options.skip) return;
  const [{ messageRoutes }, { spaceRoutes }, { agentRoutes }, { ensureDeftyMembership }] = await Promise.all([
    import('../src/routes/messages.js'), import('../src/routes/spaces.js'), import('../src/routes/agent.js'),
    import('../src/lib/ensure-defty-membership.js'),
  ]);
  fx = await setupDrivesFixture('status-reads', { routes: [
    { path: '/api/messages', app: messageRoutes }, { path: '/api/spaces', app: spaceRoutes }, { path: '/api/agent', app: agentRoutes },
  ] });
  const { member, agentUser } = fx.people;
  const { orgId, spaces: { team } } = fx;
  defty = await ensureDeftyMembership(orgId);
  const [employee] = (await q('SELECT id, slug FROM agent_employees WHERE user_id = $1', [agentUser])).rows;
  ctx = { org_id: orgId, employee_id: employee.id, employee_slug: employee.slug, trust_level: 'standard' };
  await q(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'Conversation', 'agent_conversation', $3)`,
    [conversation, orgId, member]);
  for (const user of [member, defty]) {
    await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), conversation, user]);
  }
  await q(`UPDATE space_members SET last_read_at = now() - interval '1 day' WHERE space_id = $1`, [team]);
  const add = (id: string, user: string, parent: string | null, state?: string, deleted = false, room = team) =>
    q(`INSERT INTO messages (id, org_id, space_id, user_id, content, parent_id, metadata, is_deleted)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [id, orgId, room, user, 'Saffron is working on it.', parent,
      JSON.stringify(state ? { kind: 'system_note', subtype: 'byoa_mention_received', delivery_state: state } : { is_agent_reply: true }), deleted]);
  await add(root, member, null);
  await add(gone, defty, root, 'working', true);
  await add(answer, defty, root);
  await q(`INSERT INTO thread_reads (id, user_id, parent_message_id, last_read_at)
    SELECT $1, $2, $3, created_at FROM messages WHERE id = $4`, [randomUUID(), member, root, answer]);
  await add(live, defty, root, 'working');
  await add(old, defty, null, 'sent');
  await add(randomUUID(), defty, null, 'queued', false, conversation);
  await add(randomUUID(), defty, null, 'working', true, conversation);
  await add(randomUUID(), defty, null, undefined, false, conversation);
  await add(randomUUID(), member, null, undefined, true, conversation);
});

after(async () => {
  if (!fx) return;
  await q('DELETE FROM thread_reads WHERE parent_message_id = $1', [root]);
  await q('DELETE FROM messages WHERE org_id = $1', [fx.orgId]);
  await fx.teardown();
  await (await import('../src/lib/db.js')).closeDb();
});

test('a delivery line is still displayed in chat but does not add to room unreads', options, async () => {
  const room = await get('/api/messages/' + fx.spaces.team);
  assert.ok(ids(room.messages).includes(old));
  assert.equal((await get('/api/spaces/unread')).find((row: { space_id: string }) => row.space_id === fx.spaces.team), undefined);
});

test('a newer status leaves the last real reply, its count and read marker alone', options, async () => {
  const room = await get('/api/messages/' + fx.spaces.team);
  const parent = room.messages.find((row: { id: string }) => row.id === root);
  // The API stores UTC in a timestamp without time zone. Tell pg how to
  // interpret it even when the test process runs in another time zone.
  const [reply] = (await q("SELECT created_at AT TIME ZONE 'UTC' AS created_at FROM messages WHERE id = $1", [answer])).rows;
  assert.deepEqual([parent.reply_count, parent.has_unread_thread_replies, parent.latest_reply_at], [1, false, reply.created_at.toISOString()]);
});

test('message search omits current and legacy status lines, keeping identical words from Defty', options, async () => {
  const { searchMessagesPage } = await import('../src/routes/search.js');
  const page = await searchMessagesPage({ user: { id: fx.people.member, org_id: fx.orgId }, q: 'Saffron',
    filters: { spaceId: fx.spaces.team }, limit: 2 });
  assert.deepEqual(ids(page.messages), [answer, root].sort());
  assert.equal(page.next_cursor, null);
});

test('Defty search reads the two messages only', options, async () => {
  const { executeToolCall } = await import('../src/lib/agent-context.js');
  const { result } = await executeToolCall('search_messages', { query: 'Saffron', space_id: fx.spaces.team }, fx.orgId, fx.people.member);
  assert.deepEqual(ids(result as Array<{ id: string }>), [answer, root].sort());
});

test('thread_fetch removes deleted and active statuses before applying its limit', options, async () => {
  const { threadFetch } = await import('../src/lib/mcp-tools/messages.js');
  const rows = data(await threadFetch({ parent_message_id: root, caller_employee_slug: ctx.employee_slug, limit: 2 }, ctx));
  assert.deepEqual(ids(rows), [answer, root].sort());
});

test('fetch_unread omits status lines before pagination', options, async () => {
  const { fetchUnread } = await import('../src/lib/mcp-tools/messages.js');
  const rows = data(await fetchUnread({ space_id: fx.spaces.team, caller_employee_slug: ctx.employee_slug, limit: 2 }, ctx));
  assert.deepEqual(ids(rows.unread_messages), [answer, root].sort());
});

test('trace omits status lines but retains actual answers and ordinary deletion markers', options, async () => {
  const trace = await get('/api/agent/conversations/' + conversation + '/trace.json');
  assert.deepEqual(trace.messages.map((row: { role: string; deleted: boolean }) => [row.role, row.deleted]),
    [['assistant', false], ['user', true]]);
});

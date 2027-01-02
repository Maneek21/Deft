import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = !url;
const run = randomUUID().slice(0, 8);
const org = `hac-org-${run}`;
const alice = `hac-alice-${run}`;
const bob = `hac-bob-${run}`;
const room = `hac-room-${run}`;

let client: pg.Client;

const { closeDb } = await import('../src/lib/db.js');
const { executeToolCall } = await import('../src/lib/agent-context.js');

function hiddenDecisionMetadata(actionId: string) {
  return {
    kind: 'tool_result',
    hidden: true,
    agent_action_id: actionId,
    agent_blocks: [{ type: 'tool_result', tool_use_id: `tu-${actionId}`, content: '{"ok":true}' }],
  };
}

before(async () => {
  if (skip) return;
  client = new pg.Client({ connectionString: url! });
  await client.connect();
  await client.query('INSERT INTO orgs(id, name, slug) VALUES($1, $1, $1)', [org]);
  await client.query(
    `INSERT INTO users(id, email, name, kind) VALUES
       ($1, $1 || '@example.test', 'Alice', 'human'),
       ($2, $2 || '@example.test', 'Bob', 'human')`,
    [alice, bob],
  );
  await client.query(
    `INSERT INTO org_members(id, org_id, user_id, role, is_active) VALUES
       (gen_random_uuid()::text, $1, $2, 'owner', true),
       (gen_random_uuid()::text, $1, $3, 'member', true)`,
    [org, alice, bob],
  );
  await client.query(
    "INSERT INTO spaces(id, org_id, name, type, is_archived, created_by) VALUES($1, $2, 'general', 'public', false, $3)",
    [room, org, alice],
  );
  await client.query(
    `INSERT INTO space_members(id, space_id, user_id) VALUES
       (gen_random_uuid()::text, $1, $2),
       (gen_random_uuid()::text, $1, $3)`,
    [room, alice, bob],
  );

  // Alice: 1 real message + 1 hidden decision record under her user_id.
  // Bob: only 1 hidden decision record under his user_id (no visible messages).
  const rows: Array<[string, string, string, unknown]> = [
    [`hac-m-alice-vis-${run}`, alice, 'Shipped the fix', {}],
    [`hac-m-alice-dec-${run}`, alice, '', hiddenDecisionMetadata(`act-alice-${run}`)],
    [`hac-m-bob-dec-${run}`, bob, '', hiddenDecisionMetadata(`act-bob-${run}`)],
  ];
  for (const [id, userId, content, metadata] of rows) {
    await client.query(
      'INSERT INTO messages(id, org_id, space_id, user_id, content, metadata) VALUES($1, $2, $3, $4, $5, $6)',
      [id, org, room, userId, content, metadata],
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
    await client.query('DELETE FROM users WHERE id = ANY($1::text[])', [[alice, bob]]);
    await client.query('DELETE FROM orgs WHERE id = $1', [org]);
  } finally {
    await client.end();
    await closeDb();
  }
});

test('activity can look up just the hidden messages in a period and the tasks of one person', { skip }, async () => {
  const { rows } = await client.query(`SELECT pg_get_indexdef(indexrelid) AS indexdef FROM pg_index
    WHERE indexrelid IN (to_regclass('public.message_hidden_org_created_id_idx'), to_regclass('public.task_assignee_user_task_idx'))
      AND indisready AND indisvalid ORDER BY indexdef`);
  assert.deepEqual(rows.map(row => row.indexdef), [
    "CREATE INDEX message_hidden_org_created_id_idx ON public.messages USING btree (org_id, created_at, id) WHERE ((metadata -> 'hidden'::text) = 'true'::jsonb)",
    'CREATE INDEX task_assignee_user_task_idx ON public.task_assignees USING btree (user_id, task_id)',
  ]);
});

test('get_workspace_stats excludes hidden decision records from messages_sent and active_users', { skip }, async () => {
  const allRes = await executeToolCall('get_workspace_stats', { time_range: '7d', metric: 'all' }, org, alice);
  const allStats = allRes.result as { messages_sent: number; active_users: number };
  assert.equal(allStats.messages_sent, 1);
  assert.equal(allStats.active_users, 1);

  const sentRes = await executeToolCall('get_workspace_stats', { time_range: '7d', metric: 'messages_sent' }, org, alice);
  assert.equal((sentRes.result as { messages_sent: number }).messages_sent, 1);

  const activeRes = await executeToolCall('get_workspace_stats', { time_range: '7d', metric: 'active_users' }, org, alice);
  assert.equal((activeRes.result as { active_users: number }).active_users, 1);
});

test('get_user_activity excludes hidden decision records from per-space message counts', { skip }, async () => {
  const aliceRes = await executeToolCall('get_user_activity', { user_name: 'Alice', days: 7 }, org, alice);
  assert.deepEqual((aliceRes.result as { message_counts_by_space: Record<string, number> }).message_counts_by_space, { general: 1 });

  const bobRes = await executeToolCall('get_user_activity', { user_name: 'Bob', days: 7 }, org, alice);
  assert.deepEqual((bobRes.result as { message_counts_by_space: Record<string, number> }).message_counts_by_space, {});
});

test('get_team_health excludes hidden decision records from weekly message counts and engagement', { skip }, async () => {
  const res = await executeToolCall('get_team_health', {}, org, alice);
  const cards = (res.result as { cards: Array<{ user_id: string; messages_7d: number; status: string; insight: string }> }).cards;
  const aliceCard = cards.find((c) => c.user_id === alice);
  const bobCard = cards.find((c) => c.user_id === bob);

  assert.ok(aliceCard);
  assert.equal(aliceCard.messages_7d, 1);
  assert.equal(aliceCard.status, 'green');

  assert.ok(bobCard);
  assert.equal(bobCard.messages_7d, 0);
  assert.equal(bobCard.status, 'yellow');
  assert.equal(bobCard.insight, 'Low engagement this week');
});

test('activity includes replies and only the boolean hidden flag excludes a message', { skip }, async () => {
  const counts = async () => {
    const stats = await executeToolCall('get_workspace_stats', { time_range: '7d', metric: 'all' }, org, alice);
    const { messages_sent, active_users } = stats.result as { messages_sent: number; active_users: number };
    const activity = await executeToolCall('get_user_activity', { user_name: 'Bob', days: 7 }, org, alice);
    const { message_counts_by_space } = activity.result as { message_counts_by_space: Record<string, number> };
    const health = await executeToolCall('get_team_health', {}, org, alice);
    const { cards } = health.result as { cards: Array<{ user_id: string; messages_7d: number }> };
    return [messages_sent, active_users, message_counts_by_space, cards.find(c => c.user_id === bob)?.messages_7d];
  };
  const hiddenIds = [`hac-m-alice-dec-${run}`, `hac-m-bob-dec-${run}`];
  const parent = `hac-m-alice-vis-${run}`;
  try {
    await client.query(`INSERT INTO messages(id, org_id, space_id, user_id, parent_id, content, metadata) VALUES
      (gen_random_uuid()::text, $1, $2, $3, $4, 'Reply', '{"hidden":"true"}'),
      (gen_random_uuid()::text, $1, $2, $3, $4, 'Another', NULL),
      (gen_random_uuid()::text, $1, $2, $3, $4, 'Work', '{"hidden":true}')`, [org, room, bob, parent]);
    const expected = [3, 2, { general: 2 }, 2];
    assert.deepEqual(await counts(), expected);
    await client.query(`UPDATE messages SET created_at = now() - interval '8 days'
      WHERE org_id = $1 AND metadata->'hidden' = 'true'::jsonb`, [org]);
    assert.deepEqual(await counts(), expected);
    await client.query(`UPDATE messages SET metadata = metadata - 'hidden'
      WHERE org_id = $1 AND metadata->'hidden' = 'true'::jsonb`, [org]);
    assert.deepEqual(await counts(), expected);
  } finally {
    await client.query('DELETE FROM messages WHERE org_id = $1 AND parent_id = $2', [org, parent]);
    await client.query(`UPDATE messages SET metadata = metadata || '{"hidden":true}'::jsonb, created_at = updated_at
      WHERE org_id = $1 AND id = ANY($2::text[])`, [org, hiddenIds]);
  }
});

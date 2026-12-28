/**
 * The side menu's agent list (`?expand=sidebar`) says of every agent what
 * `?expand=stats` says, for every viewer, without the reads only the agents
 * page needs: the turns and the installed skills.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
const LIST = '/api/agent-employees';
const VIEWERS = ['owner', 'admin', 'member', 'member2', 'guest'] as const;
/** What only `?expand=stats` answers. */
const STATS_ONLY = ['recent_turn_count_24h', 'last_turn_at', 'avg_latency_ms_24h', 'channel_last_error', 'channel_has_error',
  'installed_skill_count', 'required_workspace_skill_installed', 'has_key'];
/** What the side menu and the task card read (sidebar.tsx, agent-employee-status.ts, agent-state.ts, task-detail.tsx). */
const SHOWN = ['id', 'user_id', 'name', 'avatar_url', 'runtime_kind', 'is_active', 'unhealthy', 'unhealthy_reason', 'last_mcp_call_at',
  'last_heartbeat_at', 'channel_last_seen_at', 'channel_status', 'program_status', 'program_access', 'daily_cost_cents',
  'daily_budget_cents', 'pending_action_count'];
type Row = Record<string, any>;

let fx: DrivesFixture;
const shared = { id: '' }, closed = { id: randomUUID(), user: '' }, personal = { id: randomUUID(), user: '' };
const q = (text: string, params: unknown[] = []) => fx.client.query(text, params);

async function read(viewer: typeof VIEWERS[number], query: string): Promise<{ rows: Row[]; statements: string[] }> {
  const statements: string[] = [];
  const proto = pg.Client.prototype as any;
  const original = proto.query;
  proto.query = function (this: unknown, config: any, ...rest: unknown[]) {
    // The fixture's own client reads the viewer's role; the app's connections do the rest.
    if (this !== fx.client) statements.push(typeof config === 'string' ? config : config.text);
    return original.call(this, config, ...rest);
  };
  try {
    const res = await fx.request(fx.people[viewer], 'GET', LIST + query);
    assert.equal(res.status, 200, await res.clone().text());
    return { rows: await res.json() as Row[], statements: statements.filter((text) => !/^SET /i.test(text)) };
  } finally {
    proto.query = original;
  }
}

async function same(viewer: typeof VIEWERS[number]) {
  const stats = await read(viewer, '?expand=stats');
  const sidebar = await read(viewer, '?expand=sidebar');
  assert.deepEqual(sidebar.rows, stats.rows.map((row) => {
    const rest = { ...row };
    for (const field of STATS_ONLY) delete rest[field];
    return rest;
  }), viewer);
  for (const field of SHOWN) {
    assert.deepEqual(sidebar.rows.map((row) => row[field]), stats.rows.map((row) => row[field]), `${viewer}: ${field}`);
  }
  return { stats, sidebar, of: (id: string) => sidebar.rows.find((row) => row.id === id) };
}

before(async () => {
  if (options.skip) return;
  const { agentEmployeeRoutes } = await import('../src/routes/agent-employees.js');
  fx = await setupDrivesFixture('agent-list', { routes: [{ path: LIST, app: agentEmployeeRoutes }] });
  shared.id = (await q('SELECT id FROM agent_employees WHERE user_id = $1', [fx.people.agentUser])).rows[0].id;
  closed.user = await fx.addPerson({ kind: 'agent', agentEmployeeId: closed.id });
  await q(`UPDATE agent_employees SET heartbeat_overrides = $2, unhealthy = true, unhealthy_reason = 'Stopped during a private task',
    daily_cost_cents = 13, last_mcp_call_at = now() WHERE id = $1`,
  [closed.id, JSON.stringify({ access_policy: { preset: 'private', allowed_user_ids: [fx.people.member2] } })]);
  await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), fx.spaces.team, closed.user]);
  await q(`UPDATE agent_employees SET heartbeat_overrides = '{"access_policy":{"preset":"workspace"}}' WHERE id = $1`, [shared.id]);
  for (const id of [shared.id, closed.id]) {
    await q(`INSERT INTO agent_channel_connections (id, org_id, agent_employee_id, status, last_seen_at, last_error)
      VALUES ($1, $2, $3, 'connected', now(), 'It failed')`, [randomUUID(), fx.orgId, id]);
    await q(`INSERT INTO agent_session_turns (id, org_id, employee_id, trigger_kind, input_messages_json, latency_ms, result)
      VALUES ($1, $2, $3, 'mention', '[]', 40, 'success')`, [randomUUID(), fx.orgId, id]);
    await q(`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, action, params, approval_tier, approval_status, source)
      VALUES ($1, $2, $3, $4, 'create_task', '{"title":"Order paper"}', 'quick', 'pending', 'mention')`,
    [randomUUID(), fx.orgId, fx.people.member, id]);
  }
});

after(async () => {
  if (!fx) return;
  for (const table of ['agent_actions', 'agent_session_turns', 'agent_channel_tokens', 'agent_channel_connections']) {
    await q(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
  }
  await fx.teardown();
  await (await import('../src/lib/db.js')).closeDb();
});

for (const stage of ['only older agents', 'a personal agent too'] as const) {
  test(`with ${stage}, the side menu reads what the full list says, for everybody`, options, async (t) => {
    if (stage === 'a personal agent too') {
      personal.user = await fx.addPerson({ kind: 'agent', agentEmployeeId: personal.id });
      await q(`UPDATE agent_employees SET runtime_kind = 'claude_code', created_by = $2, daily_cost_cents = 9, daily_budget_cents = 100 WHERE id = $1`,
        [personal.id, fx.people.member]);
      await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), fx.spaces.team, personal.user]);
      await q(`INSERT INTO agent_channel_connections (id, org_id, agent_employee_id, runtime_kind, status, last_seen_at)
        VALUES ($1, $2, $3, 'claude_code', 'connected', now())`, [randomUUID(), fx.orgId, personal.id]);
    }
    for (const viewer of VIEWERS) {
      const { stats, sidebar, of } = await same(viewer);
      assert.equal(sidebar.rows.length, stage === 'only older agents' ? 2 : 3, viewer);
      // The channel is read also when nobody has a personal agent. A guest gets one time for all contact (lib/agent-diagnostics.ts).
      assert.equal(of(shared.id)!.channel_status, 'connected', viewer);
      assert.ok(of(shared.id)![viewer === 'guest' ? 'last_mcp_call_at' : 'channel_last_seen_at'], viewer);
      assert.equal('channel_last_seen_at' in of(shared.id)!, viewer !== 'guest', viewer);
      // An approval counts for the person who may review it, and for nobody else.
      assert.equal(of(shared.id)!.pending_action_count, viewer === 'member' ? 1 : 0, viewer);
      // Someone who may not use the agent reads nothing of its state.
      const allowed = viewer === 'owner' || viewer === 'admin' || viewer === 'member2';
      for (const field of ['unhealthy', 'unhealthy_reason', 'last_mcp_call_at', 'channel_status', 'channel_last_seen_at', 'daily_cost_cents', 'daily_budget_cents']) {
        assert.equal(field in of(closed.id)!, allowed, `${viewer}: ${field}`);
      }
      if (stage === 'a personal agent too') {
        assert.equal(of(personal.id)!.viewer_can_use, viewer === 'member');
        assert.equal('daily_budget_cents' in of(personal.id)!, viewer === 'member', viewer);
        assert.ok(of(personal.id)!.program_status.state);
      }
      assert.ok(stats.statements.some((text) => /agent_session_turns/.test(text)), 'the yardstick is measured');
      for (const text of sidebar.statements) assert.doesNotMatch(text, /agent_session_turns|agent_employee_skills/);
      assert.equal(sidebar.statements.length, stats.statements.length - 3, viewer);
      t.diagnostic(`${viewer}: ${stats.statements.length} statements before, ${sidebar.statements.length} now`);
    }
  });
}

test('the plain list and a word it does not know answer as before', options, async () => {
  const plain = await read('member', '');
  assert.deepEqual((await read('member', '?expand=other')).rows, plain.rows);
  for (const row of plain.rows) assert.ok(!('pending_action_count' in row) && !('channel_status' in row));
});

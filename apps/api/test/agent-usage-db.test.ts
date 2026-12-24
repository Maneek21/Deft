/**
 * GET /api/usage (Settings, Usage) and GET /api/agent-employees/:id/usage (an
 * agent's own page): who may read them, what is counted, and what they never say.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
const DAY = 24 * 60 * 60_000;
const NONE = { actions: 0, waited: 0, refused: 0, failed: 0 };
type Row = Record<string, any>;

let fx: DrivesFixture;
let shared = '';
const own = randomUUID(), guarded = randomUUID(), gone = randomUUID(), foreign = randomUUID(), handed = randomUUID();
const extra = { deactivated: '', adminAgent: '', otherOwner: '' };
const users: Record<string, string> = {};
let deftyId = '';
let madeDefty = false;
const q = (text: string, params: unknown[] = []) => fx.client.query(text, params);

async function get(who: string, path = '/api/usage') {
  const res = await fx.request(users[who]!, 'GET', path);
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as Row };
}
const agentsOf = async (who: string) => new Map(((await get(who)).body.agents as Row[]).map((row) => [row.id, row]));

/** One recorded action of `agent`, `daysAgo` days old. */
async function act(agent: string, daysAgo: number, fields: Row = {}, org = fx.orgId) {
  const row = {
    id: randomUUID(), org_id: org, user_id: fx.people.agentUser, agent_employee_id: agent, action: 'task_create', source: 'mcp',
    params: '{"title":"Secret plan"}', approval_tier: 'quick', approval_status: 'approved', ...fields,
  };
  const names = Object.keys(row);
  await q(`INSERT INTO agent_actions (${names.join(', ')}, created_at) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')}, now() - $${names.length + 1} * interval '1 day')`,
    [...Object.values(row), daysAgo]);
}
async function answer(at: Date, metadata: unknown, fields: { org?: string; user?: string } = {}) {
  await q('INSERT INTO messages (id, org_id, space_id, user_id, content, metadata, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz)',
    [randomUUID(), fields.org ?? fx.orgId, fx.spaces.other, fields.user ?? deftyId, 'Secret answer', JSON.stringify(metadata), at.toISOString()]);
}
const reply = (model: string, tokens_in: unknown, tokens_out: unknown) => ({ is_agent_reply: true, model, tokens_in, tokens_out, citations: [{ title: 'Secret page' }] });

async function agent(id: string, org: string, overrides: Row = {}) {
  const user = org === fx.orgId ? await fx.addPerson({ kind: 'agent', agentEmployeeId: id }) : fx.people.outsider;
  if (org !== fx.orgId) {
    await q(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, created_by) VALUES ($1, $2, $3, 'Foreign', $4, 'custom', 'x', $3)`,
      [id, org, user, `foreign-${id.slice(0, 8)}`]);
  }
  for (const [name, value] of Object.entries(overrides)) {
    await q(`UPDATE agent_employees SET ${name} = $2 WHERE id = $1`, [id, value]);
  }
  return user;
}

before(async () => {
  if (options.skip) return;
  const { agentEmployeeRoutes } = await import('../src/routes/agent-employees.js');
  const { usageRoutes } = await import('../src/routes/usage.js');
  fx = await setupDrivesFixture('usage', { routes: [{ path: '/api/agent-employees', app: agentEmployeeRoutes }, { path: '/api/usage', app: usageRoutes }] });
  Object.assign(users, fx.people);
  users.deactivated = extra.deactivated = await fx.addPerson({ role: 'admin', active: false });
  users.adminAgent = extra.adminAgent = await fx.addPerson({ role: 'admin', kind: 'agent' });
  await q(`UPDATE org_members SET role = 'owner' WHERE user_id = $1`, [fx.people.outsider]);
  await q(`UPDATE orgs SET timezone = 'Asia/Tokyo' WHERE id = $1`, [fx.orgId]);

  shared = (await q('SELECT id FROM agent_employees WHERE user_id = $1', [fx.people.agentUser])).rows[0].id;
  await q(`UPDATE agent_employees SET name = 'Atlas', daily_action_count = 4, max_daily_actions = 20, daily_action_reset_at = now() AT TIME ZONE 'UTC',
    last_mcp_call_at = '2026-01-02 03:04:05', created_by = $2 WHERE id = $1`, [shared, fx.people.owner]);
  await agent(own, fx.orgId, { name: 'Own Claude', created_by: fx.people.member, runtime_kind: 'claude_code', heartbeat_overrides: '{"personal_agent":"claude"}',
    daily_action_count: 3, max_daily_actions: 50, daily_action_reset_at: new Date(), last_work_outcome_at: new Date() });
  await q(`INSERT INTO agent_channel_connections (id, org_id, agent_employee_id, status, last_seen_at) VALUES ($1, $2, $3, 'connected', '2026-02-03 04:05:06')`,
    [randomUUID(), fx.orgId, own]);
  const guardedUser = await agent(guarded, fx.orgId, { name: 'Guarded', is_active: false, created_by: fx.people.owner });
  await q(`UPDATE org_members SET role = 'admin' WHERE user_id = $1`, [guardedUser]);
  await agent(gone, fx.orgId, { name: 'Gone', is_deleted: true });
  await agent(handed, fx.orgId, { name: 'handed', unhealthy: true, created_by: fx.people.member2, daily_action_count: 9, daily_action_reset_at: new Date(Date.now() - 2 * DAY) });
  await agent(foreign, fx.otherOrgId);

  await act(shared, 1);
  await act(shared, 2, { approval_status: 'pending' });
  await act(shared, 3, { approved_by_user_id: fx.people.owner });
  await act(shared, 4, { approval_status: 'rejected', error: 'No thanks' });
  await act(shared, 5, { error: 'It broke' });
  await act(shared, 10, { approval_status: 'expired' });
  await act(shared, 20, { approved_by_user_id: fx.people.owner, error: 'It broke' });
  await act(shared, 31);
  // Work waiting for the agent, and what a person did about it, are not its actions.
  for (const action of ['chat_mention', 'heartbeat_tick', 'trigger_dispatch', 'task_assigned']) await act(shared, 1, { action, approval_status: 'pending' });
  await act(shared, 1, { action: 'action_budget_reset', source: 'user' });
  for (const id of [own, guarded, gone, handed]) await act(id, 1);
  await act(foreign, 1, { user_id: fx.people.outsider }, fx.otherOrgId);
  // The same agent id under another workspace never counts here.
  await act(shared, 1, { user_id: fx.people.outsider }, fx.otherOrgId);

  const { rows } = await q(`SELECT id FROM users WHERE email = 'deft-agent@system.local'`);
  deftyId = rows[0]?.id ?? randomUUID();
  if (!rows[0]) {
    madeDefty = true;
    await q(`INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, 'deft-agent@system.local', 'Defty', 'system', true)`, [deftyId]);
  }
});

after(async () => {
  if (!fx) return;
  const orgs = [fx.orgId, fx.otherOrgId];
  for (const table of ['messages', 'agent_actions', 'agent_channel_connections']) await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [orgs]);
  if (madeDefty) await q('DELETE FROM users WHERE id = $1', [deftyId]);
  await fx.teardown();
  const { closeDb } = await import('../src/lib/db.js');
  await closeDb();
});

test('only an active human owner or admin reads the usage of the workspace', options, async () => {
  for (const who of ['member', 'member2', 'guest', 'agentUser', 'adminAgent', 'deactivated']) {
    const { status, body } = await get(who);
    assert.equal(status, 403, who);
    assert.deepEqual(body, { error: 'Only workspace owners and admins can see this page.', code: 'FORBIDDEN' });
  }
  for (const who of ['owner', 'admin', 'outsider']) assert.equal((await get(who)).status, 200, who);
});

test('an agent key opens neither route', options, async () => {
  const { Hono } = await import('hono');
  const { authMiddleware } = await import('../src/middleware/auth.js');
  const { usageRoutes } = await import('../src/routes/usage.js');
  const app = new Hono();
  app.use('*', authMiddleware);
  app.route('/api/usage', usageRoutes);
  assert.equal((await app.request('/api/usage')).status, 401);
  assert.equal((await app.request('/api/usage', { headers: { authorization: 'Bearer deft_agent_key_of_some_kind' } })).status, 401);
});

test('each agent: today against its limit, and what is recorded of the last 7 and 30 days', options, async () => {
  const atlas = (await agentsOf('admin')).get(shared)!;
  const { last_active_at, ...rest } = atlas;
  assert.deepEqual(rest, {
    id: shared, name: 'Atlas', avatar_url: null, personal: false, state: null, owner_only: false,
    today: { actions: 4, limit: 20 },
    last_7_days: { actions: 5, waited: 3, refused: 1, failed: 1 },
    last_30_days: { actions: 7, waited: 5, refused: 1, failed: 2 },
  });
  assert.ok(Math.abs(Date.parse(last_active_at) - (Date.now() - DAY)) < 60_000, `its last action, not the older call: ${last_active_at}`);
});

test('a count from an earlier day is 0 today, a stopped agent says so, and a deleted one is not listed', options, async () => {
  const agents = await agentsOf('owner');
  assert.deepEqual([agents.get(handed)!.today.actions, agents.get(handed)!.state], [0, 'stopped']);
  assert.deepEqual([...agents.values()].map((row) => row.name), ['Atlas', 'Guarded', 'handed', 'Own Claude'], 'by name');
});

test('the daily count starts again at the next midnight UTC', options, async () => {
  const next = new Date();
  next.setUTCHours(24, 0, 0, 0);
  assert.equal(Date.parse((await get('owner')).body.resets_at), next.getTime());
});

test('a member’s own agent shows what the list of agents shows, also to the workspace owner', options, async () => {
  for (const who of ['owner', 'admin']) {
    assert.deepEqual((await agentsOf(who)).get(own), {
      id: own, name: 'Own Claude', avatar_url: null, personal: true, state: null, owner_only: false,
      today: { actions: 3, limit: 50 }, last_7_days: null, last_30_days: null, last_active_at: '2026-02-03T04:05:06Z',
    }, who);
  }
});

test('while the workspace has members’ own agents off, they are paused, also on their own usage', options, async () => {
  const states = async () => {
    const all = await agentsOf('owner'), its = await get('member', `/api/agent-employees/${own}/usage`);
    return [all.get(own)!.state, its.body.agent?.state ?? its.status, all.get(shared)!.state];
  };
  assert.deepEqual(await states(), [null, 200, null]);
  await q(`UPDATE orgs SET ai_config = '{"personal_agents":false}' WHERE id = $1`, [fx.orgId]);
  try {
    assert.deepEqual(await states(), ['paused', 'paused', null]);
  } finally {
    await q(`UPDATE orgs SET ai_config = '{"personal_agents":true}' WHERE id = $1`, [fx.orgId]);
  }
  assert.deepEqual(await states(), [null, 200, null]);
});

test('off for the workspace and also stopped after errors or paused by a person: which one shows, and what shows once they are on again', options, async () => {
  const states = async () => [(await agentsOf('owner')).get(own)!.state, (await get('member', `/api/agent-employees/${own}/usage`)).body.agent?.state];
  const turn = (on: boolean) => q(`UPDATE orgs SET ai_config = jsonb_build_object('personal_agents', $2::boolean) WHERE id = $1`, [fx.orgId, on]);
  const make = (is_active: boolean, unhealthy: boolean) => q('UPDATE agent_employees SET is_active = $2, unhealthy = $3 WHERE id = $1', [own, is_active, unhealthy]);
  try {
    for (const [name, is_active, unhealthy, off, on] of [
      ['stopped after errors', true, true, 'stopped', 'stopped'],
      ['paused by a person', false, false, 'paused', 'paused'],
      ['both', false, true, 'stopped', 'stopped'],
      ['neither', true, false, 'paused', null],
    ] as const) {
      await make(is_active, unhealthy);
      await turn(false);
      assert.deepEqual(await states(), [off, off], `${name}, off`);
      await turn(true);
      assert.deepEqual((await states())[0], on, `${name}, on again`);
    }
  } finally {
    await make(true, false);
    await turn(true);
  }
});

test('the numbers of an agent that is or was an admin are for the workspace owner', options, async () => {
  assert.deepEqual((await agentsOf('admin')).get(guarded), {
    id: guarded, name: 'Guarded', avatar_url: null, personal: false, state: 'paused', owner_only: true,
    today: null, last_7_days: null, last_30_days: null, last_active_at: null,
  });
  assert.equal((await agentsOf('owner')).get(guarded)!.last_7_days.actions, 1);
});

test('another workspace sees its own agents only', options, async () => {
  const agents = await agentsOf('outsider');
  assert.deepEqual([...agents.keys()], [foreign]);
  assert.equal(agents.get(foreign)!.last_30_days.actions, 1);
});

test('Defty: answers and tokens per day of the workspace, and by model', options, async () => {
  // Midnight in Tokyo is 15:00 UTC: these two are on different days there.
  const midnight = new Date(`${new Date(Date.now() - 5 * DAY).toISOString().slice(0, 10)}T15:00:00Z`);
  const [dayBefore, dayAfter] = [-60_000, 60_000].map((ms) => new Date(midnight.getTime() + ms));
  await answer(dayBefore!, reply('model-a', 1000, 50));
  await answer(dayAfter!, reply('model-a', 200, 5));
  await answer(dayAfter!, reply('model-b', 30, 7));
  // No tokens were recorded for these.
  await answer(dayAfter!, reply('agent-error', 0, 0));
  await answer(dayAfter!, { is_agent_reply: true, model: 'model-a' });
  await answer(dayAfter!, reply('model-a', 'many', null));
  await answer(dayAfter!, null);
  // Not Defty's, not an answer, not in the last 30 days, not this workspace.
  await answer(dayAfter!, reply('model-a', 9, 9), { user: fx.people.agentUser });
  await answer(dayAfter!, { model: 'model-a', tokens_in: 9, tokens_out: 9 });
  await answer(new Date(Date.now() - 31 * DAY), reply('model-a', 9, 9));
  await answer(dayAfter!, reply('model-c', 9, 9), { org: fx.otherOrgId });

  const { defty } = (await get('admin')).body;
  assert.equal(defty.timezone, 'Asia/Tokyo');
  assert.equal(defty.days.length, 30);
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(new Date());
  assert.equal(defty.days.at(-1).date, today);
  const first = midnight.toISOString().slice(0, 10);
  const second = new Date(midnight.getTime() + DAY).toISOString().slice(0, 10);
  assert.deepEqual(defty.days.filter((day: Row) => day.answers > 0), [
    { date: first, answers: 1, tokens_in: 1000, tokens_out: 50 },
    { date: second, answers: 2, tokens_in: 230, tokens_out: 12 },
  ]);
  assert.deepEqual(defty.models, [
    { model: 'model-a', answers: 2, tokens_in: 1200, tokens_out: 55 },
    { model: 'model-b', answers: 1, tokens_in: 30, tokens_out: 7 },
  ]);
  assert.deepEqual((await get('outsider')).body.defty.models, [{ model: 'model-c', answers: 1, tokens_in: 9, tokens_out: 9 }]);
});

test('the answer holds no money, no person and nothing an agent did or said', options, async () => {
  const { text } = await get('owner');
  assert.doesNotMatch(text, /secret|task_create|cents|cost|budget|price|user_id|created_by|owner_name/i);
  for (const id of Object.values(users)) assert.ok(!text.includes(id));
});

test('an agent’s own page: whoever may manage it and its owner get the same numbers, nobody else', options, async () => {
  const path = (id: string) => `/api/agent-employees/${id}/usage`;
  const listed = (await agentsOf('owner')).get(shared);
  for (const who of ['owner', 'admin']) {
    const { status, body } = await get(who, path(shared));
    assert.equal(status, 200, who);
    assert.deepEqual(body.agent, listed);
    assert.equal(typeof body.resets_at, 'string');
    assert.equal(body.defty, undefined);
  }
  for (const who of ['member', 'agentUser', 'adminAgent']) assert.equal((await get(who, path(shared))).status, 403, who);
  // Neither sees that there is such an agent.
  for (const who of ['guest', 'deactivated']) assert.ok([403, 404].includes((await get(who, path(shared))).status), who);
  assert.equal((await get('outsider', path(shared))).status, 404);
  // A member who owns a workspace agent.
  assert.equal((await get('member2', path(handed))).status, 200);
  assert.equal((await get('member', path(handed))).status, 403);
  // An admin may not manage this one.
  assert.equal((await get('admin', path(guarded))).status, 403);
  assert.equal((await get('owner', path(guarded))).status, 200);
  assert.equal((await get('owner', path(gone))).status, 404);
});

test('a member’s own agent gives its numbers to that member only', options, async () => {
  const path = `/api/agent-employees/${own}/usage`;
  const { status, body } = await get('member', path);
  assert.equal(status, 200);
  assert.deepEqual(body.agent.last_30_days, { ...NONE, actions: 1 });
  for (const who of ['owner', 'admin', 'member2', 'guest', 'deactivated']) {
    const refused = await get(who, path);
    assert.equal(refused.status, 403, who);
    assert.doesNotMatch(refused.text, /last_30_days/);
  }
  await q(`UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2`, [fx.orgId, fx.people.member]);
  try {
    assert.equal((await get('member', path)).status, 404, 'after its owner was deactivated');
  } finally {
    await q(`UPDATE org_members SET is_active = true WHERE org_id = $1 AND user_id = $2`, [fx.orgId, fx.people.member]);
  }
});

test('the numbers of an agent for the workspace owner only are not for the admin or member who made it', options, async () => {
  const id = randomUUID();
  const agentUser = await agent(id, fx.orgId, { name: 'Kept', created_by: fx.people.admin });
  const page = (path: string) => `/api/agent-employees/${id}/${path}`;
  try {
    await q(`UPDATE org_members SET role = 'admin' WHERE user_id = $1`, [agentUser]);
    // An admin who made it, and a member who made it while an admin.
    await q(`UPDATE org_members SET role = 'admin' WHERE org_id = $1 AND user_id = $2`, [fx.orgId, fx.people.member2]);
    await q(`UPDATE org_members SET role = 'member' WHERE org_id = $1 AND user_id = $2`, [fx.orgId, fx.people.member2]);
    for (const maker of ['admin', 'member2']) {
      await q('UPDATE agent_employees SET created_by = $2 WHERE id = $1', [id, users[maker]]);
      for (const path of ['usage', 'heartbeats']) {
        const refused = await get(maker, page(path));
        assert.deepEqual([refused.status, refused.body.code], [403, 'FORBIDDEN'], `${maker}: ${path}`);
        assert.equal((await get('owner', page(path))).status, 200, path);
      }
    }
    const hidden = { today: null, last_7_days: null, last_30_days: null, last_active_at: null, owner_only: true };
    for (const mark of ['{}', '{"personal_agent":"claude"}']) {
      await q('UPDATE agent_employees SET heartbeat_overrides = $2, created_by = $3 WHERE id = $1', [id, mark, fx.people.member2]);
      const listed = (await agentsOf('admin')).get(id)!;
      assert.deepEqual(Object.fromEntries(Object.keys(hidden).map((key) => [key, listed[key]])), hidden, mark);
      assert.equal((await agentsOf('owner')).get(id)!.today.limit > 0, true, mark);
      assert.equal((await get('member2', page('usage'))).status, 403, mark);
    }
  } finally {
    await q('UPDATE agent_employees SET is_deleted = true WHERE id = $1', [id]);
  }
});

test('reading the usage uses at most two connections at a time', options, async () => {
  const { ordinaryPoolUsage } = await import('../src/lib/db.js');
  const proto = pg.Client.prototype as any;
  const original = proto.query;
  let most = 0, queries = 0;
  proto.query = function (this: unknown, ...args: any[]) {
    if (this !== fx.client) {
      const { total, idle, waiting } = ordinaryPoolUsage();
      queries += 1;
      most = Math.max(most, total - idle + waiting);
    }
    return original.apply(this, args);
  };
  try {
    for (const [who, path] of [['owner', '/api/usage'], ['member2', `/api/agent-employees/${handed}/usage`]] as const) {
      [most, queries] = [0, 0];
      assert.equal((await get(who, path)).status, 200);
      assert.ok(queries > 3, `${path}: ${queries} queries seen`);
      assert.ok(most <= 2, `${path}: ${most} at a time`);
    }
  } finally { proto.query = original; }
});

// With few rows any index will do. Without the others only an index whose
// conditions match the query can be used, and that is what this checks.
test('the counts and Defty’s answers can be read from the usage indexes', options, async () => {
  const seen: Array<{ text: string; values: unknown[] }> = [];
  const proto = pg.Client.prototype as any;
  const original = proto.query;
  proto.query = function (this: unknown, config: any, ...rest: any[]) {
    const text = typeof config === 'string' ? config : config?.text;
    if (this !== fx.client && /FROM (agent_actions|messages)/.test(text ?? '')) seen.push({ text, values: config.values ?? rest[0] ?? [] });
    return original.call(this, config, ...rest);
  };
  try { await get('owner'); } finally { proto.query = original; }
  assert.equal(seen.length, 3);
  for (const { text, values } of seen) {
    const [table, index] = /FROM messages/.test(text) ? ['messages', 'message_agent_reply_usage_idx']
      : ['agent_actions', /error IS NOT NULL/.test(text) ? 'agent_action_failed_usage_idx' : 'agent_action_usage_idx'];
    await q('BEGIN');
    try {
      await q('SET LOCAL enable_seqscan = off');
      const { rows } = await q(`SELECT i.indexrelid::regclass::text AS name FROM pg_index i LEFT JOIN pg_constraint c ON c.conindid = i.indexrelid
        WHERE i.indrelid = $2::regclass AND c.oid IS NULL AND i.indexrelid::regclass::text <> $1`, [index, table]);
      for (const { name } of rows) await q(`DROP INDEX ${name}`);
      const plan = JSON.stringify((await q(`EXPLAIN (FORMAT JSON) ${text}`, values)).rows);
      const used = [...plan.matchAll(/"Index Name":"(\w+)"/g)].map((match) => match[1]).filter((name) => !name!.startsWith('users_'));
      assert.deepEqual(used, [index]);
      assert.match(plan, /"Index Cond":"[^"]*created_at >= /, index);
    } finally { await q('ROLLBACK'); }
  }
});

import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { agentChannelConnections, agentChannelEvents, agentEmployees, messages, orgMembers, orgs, projects, spaceMembers, spaces, tasks, users } from '@deft/db/schema';
import { db, closeDb } from '../src/lib/db.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
import { issueAgentChannelToken } from '../src/lib/agent-channel.js';
import { PERSONAL_PROGRAM_CAPABILITY } from '../src/lib/agent-personal-program.js';
import { POST_MESSAGES_ONLY_MARKER } from '../src/lib/agent-posting-only.js';

const url = process.env.DEFT_TEST_DATABASE_URL;
if (!url || process.env.DATABASE_URL !== url || !/(test|ci|acceptance)/i.test(new URL(url).pathname)) {
  throw new Error('Use a disposable test database');
}

const orgId = randomUUID(), employeeId = randomUUID(), owner = randomUUID(), admin = randomUUID(), member = randomUUID(), agent = randomUUID();
const key = { org_id: orgId, agent_employee_id: employeeId };
const employee = and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.id, employeeId));
const connection = and(eq(agentChannelConnections.org_id, orgId), eq(agentChannelConnections.agent_employee_id, employeeId));
const personal = { runtime_capabilities: [PERSONAL_PROGRAM_CAPABILITY], worker_id: 'worker' };
const room = randomUUID(), question = randomUUID(), project = randomUUID(), task = randomUUID();
const pendingQuestion = () => db.insert(agentChannelEvents).values({
  ...key, kind: 'message.created', source_kind: 'message', source_id: question,
  space_id: room, actor_user_id: owner, idempotency_key: randomUUID(),
});
const root = '/api/agent-employees';

before(async () => {
  await db.insert(orgs).values({ id: orgId, name: 'Agent status', slug: `status-${orgId}` });
  await db.insert(users).values([owner, admin, member, agent].map((id) => ({
    id, email: `${id}@example.test`, name: id === owner ? 'Dana' : id === admin ? 'Lee' : 'Casey', is_agent: id === agent,
  })));
  await db.insert(orgMembers).values([
    { org_id: orgId, user_id: owner, role: 'owner' }, { org_id: orgId, user_id: admin, role: 'admin' },
    { org_id: orgId, user_id: member, role: 'member' }, { org_id: orgId, user_id: agent, role: 'member' },
  ]);
  await db.insert(agentEmployees).values({
    id: employeeId, org_id: orgId, user_id: agent, name: 'Casey Rivera', slug: 'casey', runtime_kind: 'claude_code',
    role: 'custom', created_by: owner, system_prompt: 'Test', is_byoa: true, is_active: true,
    last_heartbeat_at: new Date(), last_mcp_call_at: new Date(),
  });
  await issueAgentChannelToken({ orgId, employeeId, createdBy: owner, employeeName: 'Casey Rivera' });
  await db.insert(spaces).values({ id: room, org_id: orgId, type: 'private', name: 'Questions', created_by: owner });
  await db.insert(spaceMembers).values([owner, agent].map((user_id) => ({ space_id: room, user_id })));
  await db.insert(messages).values({ id: question, org_id: orgId, space_id: room, user_id: owner, content: 'Can you help?' });
  await db.insert(projects).values({ id: project, org_id: orgId, name: 'Tasks', prefix: 'TASK' });
  await db.insert(tasks).values({ id: task, org_id: orgId, project_id: project, number: 1, title: 'Check the result', assignee_id: agent, created_by: owner });
});

beforeEach(async () => {
  await db.delete(agentChannelEvents).where(eq(agentChannelEvents.org_id, orgId));
  await db.delete(agentChannelConnections).where(connection);
  await db.update(agentEmployees).set({
    is_active: true, unhealthy: false, disabled_tools: [], heartbeat_overrides: {},
    daily_action_count: 0, max_daily_actions: 50, daily_budget_cents: 100, daily_cost_cents: 0,
  }).where(employee);
});

after(async () => {
  await db.delete(agentEmployees).where(employee);
  await db.delete(tasks).where(eq(tasks.org_id, orgId));
  await db.delete(projects).where(eq(projects.org_id, orgId));
  await db.delete(messages).where(eq(messages.org_id, orgId));
  await db.delete(spaceMembers).where(eq(spaceMembers.space_id, room));
  await db.delete(spaces).where(eq(spaces.org_id, orgId));
  await db.delete(orgMembers).where(eq(orgMembers.org_id, orgId));
  await db.delete(users).where(inArray(users.id, [owner, admin, member, agent]));
  await db.delete(orgs).where(eq(orgs.id, orgId));
  await closeDb();
});

function appFor(id: string) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id, org_id: orgId, role: id === owner ? 'owner' : id === admin ? 'admin' : 'member', email: `${id}@example.test` } as any);
    await next();
  });
  app.route(root, agentEmployeeRoutes);
  return app;
}

async function check(state: string, viewer: string = owner, detail?: RegExp) {
  const app = appFor(viewer);
  const developer = await app.request(`${root}/${employeeId}/developer`);
  assert.equal(developer.status, 200);
  const { channel, viewer_can_use } = await developer.json();
  assert.equal(channel.recovery.state, state);
  if (detail) assert.match(channel.recovery.detail, detail);
  if (state === 'restricted') assert.equal(viewer_can_use, false);
  const list = await app.request(`${root}?expand=stats`);
  assert.equal(list.status, 200);
  const [row] = await list.json();
  assert.deepEqual(row.program_status, channel.recovery);
  assert.equal(JSON.stringify(row).includes('worker_id'), false);
  return { row, channel };
}

test('only program contact or an unexpired program claim counts on both pages', async () => {
  await check('setup_required');
  await db.insert(agentChannelConnections).values({ ...key, status: 'connected', last_seen_at: new Date(Date.now() - 60_000), metadata: personal });
  await check('offline');
  await db.insert(agentChannelEvents).values({
    ...key, kind: 'message.created', status: 'running', idempotency_key: randomUUID(), claim_owner: 'mcp-manual:casey',
    claim_token: randomUUID(), claimed_at: new Date(), lease_expires_at: new Date(Date.now() + 90_000),
  });
  await check('offline');
  await db.update(agentChannelEvents).set({ claim_owner: 'worker' }).where(eq(agentChannelEvents.org_id, orgId));
  await check('working');
  await db.update(agentChannelEvents).set({ lease_expires_at: new Date(Date.now() - 1_000) }).where(eq(agentChannelEvents.org_id, orgId));
  await check('offline');
});

test('both pages read the program, access, limits and waiting questions for this viewer', async () => {
  await db.insert(agentChannelConnections).values({ ...key, status: 'connected', last_seen_at: new Date(), metadata: personal });
  await check('ready', owner, /@casey /);
  await check('restricted', admin, /answers only Dana/);
  await db.update(agentEmployees).set({ heartbeat_overrides: { access_policy: { preset: 'private', allowed_user_ids: [agent] } } }).where(employee);
  await db.update(agentChannelConnections).set({ metadata: {} }).where(connection);
  await check('restricted', admin, /answers only Dana/);
  for (const program_state of ['signed_out', 'not_installed', 'ready']) {
    await db.update(agentChannelConnections).set({ metadata: { ...personal, program_state }, last_seen_at: new Date() }).where(connection);
    await check(program_state);
  }
  await pendingQuestion();
  await check('backlogged');
  await db.update(agentEmployees).set({ daily_budget_cents: 20, daily_cost_cents: 20 }).where(employee);
  await check('over_budget');
  await db.update(agentEmployees).set({ daily_action_count: 50, max_daily_actions: 50 }).where(employee);
  await check('daily_limit');
  await db.update(agentEmployees).set({ disabled_tools: [POST_MESSAGES_ONLY_MARKER] }).where(employee);
  await check('posting_only');
});

test('the waiting count follows message, room and assignment eligibility without consuming work', async () => {
  await db.insert(agentChannelConnections).values({ ...key, status: 'connected', last_seen_at: new Date(), metadata: personal });
  await pendingQuestion();
  await check('backlogged');
  const source = and(eq(messages.org_id, orgId), eq(messages.id, question));
  await db.update(messages).set({ is_deleted: true }).where(source);
  assert.equal((await check('ready')).channel.queue.pending, 0);
  await db.update(messages).set({ is_deleted: false }).where(source);
  await db.update(spaces).set({ is_archived: true }).where(eq(spaces.org_id, orgId));
  await check('ready');
  await db.update(spaces).set({ is_archived: false }).where(eq(spaces.org_id, orgId));
  await db.delete(spaceMembers).where(and(eq(spaceMembers.space_id, room), eq(spaceMembers.user_id, agent)));
  await check('ready');
  await db.insert(agentChannelEvents).values({
    ...key, kind: 'task.assigned', source_kind: 'task', source_id: task, actor_user_id: owner, idempotency_key: randomUUID(),
  });
  assert.equal((await check('backlogged')).channel.queue.pending, 1);
  await db.update(tasks).set({ status: 'done' }).where(eq(tasks.org_id, orgId));
  await check('ready');
  await db.update(tasks).set({ status: 'todo', assignee_id: owner }).where(eq(tasks.org_id, orgId));
  await check('ready');
});

test('private activity and usage are absent from every status response for other viewers', async () => {
  await db.insert(agentChannelConnections).values({ ...key, status: 'connected', last_seen_at: new Date(), metadata: personal });
  await pendingQuestion();
  await db.update(agentEmployees).set({ daily_action_count: 50, daily_cost_cents: 100 }).where(employee);
  const { row, channel } = await check('restricted', admin, /answers only Dana/);
  assert.equal(channel.queue, undefined);
  assert.equal(channel.metrics, undefined);
  const [chat] = await (await appFor(admin).request(root)).json();
  assert.deepEqual(chat.program_status, row.program_status);
  for (const other of [row, chat]) {
    assert.equal(other.viewer_can_use, false);
    assert.equal(other.program_access, 'private');
    for (const field of ['daily_action_count', 'max_daily_actions', 'daily_cost_cents', 'daily_budget_cents']) {
      assert.equal(other[field], undefined);
    }
  }
  await db.update(agentEmployees).set({ is_active: false }).where(employee);
  assert.equal((await check('paused', admin)).row.program_access, 'private');
});

test('a legacy team grant on Claude Code cannot offer an outsider access', async () => {
  await db.update(agentEmployees).set({ heartbeat_overrides: { access_policy: { preset: 'team', allowed_user_ids: [agent] } } }).where(employee);
  await db.insert(agentChannelConnections).values({ ...key, status: 'connected', last_seen_at: new Date(), metadata: {} });
  const { row } = await check('restricted', admin, /answers only Dana/);
  assert.equal(row.program_access, 'private');
  assert.equal(row.access_profile.preset, 'private');
  assert.deepEqual(row.heartbeat_overrides.access_policy.allowed_user_ids, []);
});

for (const runtime of ['claude_code', 'codex', 'hermes', 'custom_mcp', 'openclaw']) {
  test(runtime + ' diagnostics follow the same access rule in chat, settings and personal apps', async () => {
    const { humanAgentEmployeeGet, humanAgentEmployeeList } = await import('../src/lib/mcp-tools/human/domains/agents.js');
    const ctx = { org_id: orgId, user_id: member, role: 'member' as const, scopes: ['read:workspace'] };
    async function read() {
      const app = appFor(member);
      const [chat] = await (await app.request(root)).json();
      const [stats] = await (await app.request(root + '?expand=stats')).json();
      const detail = await (await app.request(root + '/' + employeeId)).json();
      const [list] = JSON.parse((await humanAgentEmployeeList({}, ctx)).content[0]!.text);
      const get = JSON.parse((await humanAgentEmployeeGet({ employee_id: employeeId }, ctx)).content[0]!.text);
      return { chat, stats, detail, list, get };
    }

    await db.update(agentEmployees).set({
      runtime_kind: runtime, unhealthy: true, unhealthy_reason: 'Stopped during a private task',
      daily_action_count: 7, daily_cost_cents: 13, heartbeat_overrides: { access_policy: { preset: 'private' } },
    }).where(employee);
    const restricted = await read();
    for (const [surface, row] of Object.entries(restricted)) {
      assert.equal(row.id, employeeId);
      for (const field of ['canUse', 'unhealthy', 'unhealthy_reason', 'certification_status', 'last_mcp_call_at',
        'last_work_outcome_at', 'last_heartbeat_at', 'trust_level', 'last_verified_at', 'max_daily_actions',
        'daily_action_count', 'daily_action_reset_at', 'daily_cost_cents', 'daily_budget_cents',
        'recent_turn_count_24h', 'last_turn_at', 'avg_latency_ms_24h', 'channel_status', 'channel_has_error', 'has_key']) {
        assert.ok(!(field in row), surface + ' exposed ' + field);
      }
    }
    for (const manager of [owner, admin]) {
      const detail = await (await appFor(manager).request(root + '/' + employeeId)).json();
      assert.equal(detail.daily_action_count, 7);
    }
    await db.update(agentEmployees).set({
      heartbeat_overrides: { access_policy: { preset: 'private', allowed_user_ids: [member] } },
    }).where(employee);
    const allowed = await read();
    if (runtime === 'claude_code' || runtime === 'codex') {
      for (const row of Object.values(allowed)) {
        assert.equal(row.unhealthy_reason, undefined);
        assert.equal(row.daily_action_count, undefined);
      }
      assert.equal(allowed.chat.viewer_can_use, false);
      return;
    }
    for (const row of Object.values(allowed)) {
      assert.equal(row.unhealthy_reason, 'Stopped during a private task');
      assert.ok(!('canUse' in row));
    }
    for (const row of [allowed.chat, allowed.stats, allowed.detail, allowed.get]) assert.equal(row.daily_action_count, 7);
    assert.equal(allowed.stats.daily_cost_cents, 13);
    assert.equal(allowed.stats.recent_turn_count_24h, 0);
  });
}

test('document access reports removal to the open Developer page', async () => {
  await db.update(agentEmployees).set({ is_deleted: true }).where(employee);
  const res = await appFor(owner).request(`${root}/${employeeId}/document-access`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ read: true, write: false }),
  });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).code, 'AGENT_REMOVED');
});

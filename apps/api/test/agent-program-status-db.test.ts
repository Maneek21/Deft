import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { agentChannelConnections, agentChannelEvents, agentEmployees, orgMembers, orgs, users } from '@deft/db/schema';
import { db, closeDb } from '../src/lib/db.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
import { issueAgentChannelToken } from '../src/lib/agent-channel.js';
import { PERSONAL_PROGRAM_CAPABILITY } from '../src/lib/agent-personal-program.js';
import { POST_MESSAGES_ONLY_MARKER } from '../src/lib/agent-posting-only.js';

const url = process.env.DEFT_TEST_DATABASE_URL;
if (!url || process.env.DATABASE_URL !== url || !/(test|ci|acceptance)/i.test(new URL(url).pathname)) {
  throw new Error('Use a disposable test database');
}

const orgId = randomUUID(), employeeId = randomUUID(), owner = randomUUID(), admin = randomUUID(), agent = randomUUID();
const key = { org_id: orgId, agent_employee_id: employeeId };
const employee = and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.id, employeeId));
const connection = and(eq(agentChannelConnections.org_id, orgId), eq(agentChannelConnections.agent_employee_id, employeeId));
const personal = { runtime_capabilities: [PERSONAL_PROGRAM_CAPABILITY], worker_id: 'worker' };
const root = '/api/agent-employees';

before(async () => {
  await db.insert(orgs).values({ id: orgId, name: 'Agent status', slug: `status-${orgId}` });
  await db.insert(users).values([owner, admin, agent].map((id) => ({
    id, email: `${id}@example.test`, name: id === owner ? 'Dana' : id === admin ? 'Lee' : 'Casey', is_agent: id === agent,
  })));
  await db.insert(orgMembers).values([
    { org_id: orgId, user_id: owner, role: 'owner' }, { org_id: orgId, user_id: admin, role: 'admin' },
    { org_id: orgId, user_id: agent, role: 'member' },
  ]);
  await db.insert(agentEmployees).values({
    id: employeeId, org_id: orgId, user_id: agent, name: 'Casey Rivera', slug: 'casey', runtime_kind: 'claude_code',
    role: 'custom', created_by: owner, system_prompt: 'Test', is_byoa: true, is_active: true,
    last_heartbeat_at: new Date(), last_mcp_call_at: new Date(),
  });
  await issueAgentChannelToken({ orgId, employeeId, createdBy: owner, employeeName: 'Casey Rivera' });
});

beforeEach(async () => {
  await db.delete(agentChannelEvents).where(eq(agentChannelEvents.org_id, orgId));
  await db.delete(agentChannelConnections).where(connection);
});

after(async () => {
  await db.delete(agentEmployees).where(employee);
  await db.delete(orgMembers).where(eq(orgMembers.org_id, orgId));
  await db.delete(users).where(inArray(users.id, [owner, admin, agent]));
  await db.delete(orgs).where(eq(orgs.id, orgId));
  await closeDb();
});

function appFor(id: string) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id, org_id: orgId, role: id === owner ? 'owner' : 'admin', email: `${id}@example.test` } as any);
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
  await check('restricted', admin, /Dana and 1 other person/);
  for (const program_state of ['signed_out', 'not_installed', 'ready']) {
    await db.update(agentChannelConnections).set({ metadata: { ...personal, program_state }, last_seen_at: new Date() }).where(connection);
    await check(program_state);
  }
  await db.insert(agentChannelEvents).values({ ...key, kind: 'message.created', idempotency_key: randomUUID() });
  await check('backlogged');
  await db.update(agentEmployees).set({ daily_budget_cents: 20, daily_cost_cents: 20 }).where(employee);
  await check('over_budget');
  await db.update(agentEmployees).set({ daily_action_count: 50, max_daily_actions: 50 }).where(employee);
  await check('daily_limit');
  await db.update(agentEmployees).set({ disabled_tools: [POST_MESSAGES_ONLY_MARKER] }).where(employee);
  await check('posting_only');
});

test('document access reports removal to the open Developer page', async () => {
  await db.update(agentEmployees).set({ is_deleted: true }).where(employee);
  const res = await appFor(owner).request(`${root}/${employeeId}/document-access`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ read: true, write: false }),
  });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).code, 'AGENT_REMOVED');
});

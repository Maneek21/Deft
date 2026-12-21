import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { and, eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import {
  actionReceipts, agentActions, agentEmployees, agentHeartbeatTurns, jobQueue,
  orgMembers, orgs, triggers, users,
} from '@deft/db/schema';
import { executeToolCall } from '../src/lib/agent-context.js';
import { currentDailyUsage } from '../src/lib/agent-daily-limit.js';
import { appDiscoveryActorCanUseBinding } from '../src/lib/app-discovery.js';
import { closeDb, db } from '../src/lib/db.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
import { handleAgentEmployeeHeartbeat } from '../src/workers/handlers/agent-employee-heartbeat.js';
import { handleAgentEmployeeTrigger } from '../src/workers/handlers/agent-employee-trigger.js';
import { handleEmployeeTrigger } from '../src/workers/handlers/employee-trigger.js';
import { handleTriggerDispatch } from '../src/workers/handlers/trigger-dispatch.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

if (!safeTestDatabaseUrl()) throw new Error('Use a disposable test database');

const org = randomUUID(), owner = randomUUID(), agent = randomUUID(), employee = randomUUID(), trigger = randomUUID();
const filter = and(eq(agentEmployees.org_id, org), eq(agentEmployees.id, employee));
const job = { id: randomUUID(), name: 'webhook', attempts: 1, orgId: org,
  data: { employee_id: employee, trigger_kind: 'webhook', context: {}, goal: 'Summarize' } };

before(async () => {
  await db.insert(orgs).values({ id: org, name: 'Usage', slug: 'usage-' + org });
  await db.insert(users).values([owner, agent].map(id => ({
    id, name: id === owner ? 'Owner' : 'Robin', email: id + '@example.test', is_agent: id === agent,
  })));
  await db.insert(orgMembers).values([
    { org_id: org, user_id: owner, role: 'owner' }, { org_id: org, user_id: agent, role: 'member' },
  ]);
  await db.insert(agentEmployees).values({
    id: employee, org_id: org, user_id: agent, created_by: owner, role: 'custom', name: 'Robin', slug: 'robin',
    system_prompt: 'Test', trigger_subscriptions: ['webhook'], mcp_connection_ids: ['connection'],
    is_active: true, is_byoa: true, max_daily_actions: 5, daily_budget_cents: 20,
  });
  await db.insert(triggers).values({
    id: trigger, name: 'Weekly', org_id: org, created_by: owner, agent_employee_id: employee,
    event_type: 'webhook', actions: [{ type: 'run_agent', prompt: 'Summarize' }],
  });
});

async function clearWork() {
  await db.delete(actionReceipts).where(eq(actionReceipts.org_id, org));
  await db.delete(agentActions).where(eq(agentActions.org_id, org));
  await db.delete(jobQueue).where(eq(jobQueue.org_id, org));
}

beforeEach(async () => {
  await clearWork();
  await db.update(agentEmployees).set({
    daily_action_count: 5, daily_cost_cents: 20, heartbeat_enabled: false, last_heartbeat_at: null,
    daily_action_reset_at: sql`(now() AT TIME ZONE 'UTC') - interval '1 day'`,
  }).where(filter);
});

after(async () => {
  await clearWork();
  await db.delete(agentHeartbeatTurns).where(eq(agentHeartbeatTurns.org_id, org));
  await db.delete(triggers).where(eq(triggers.org_id, org));
  await db.delete(agentEmployees).where(filter);
  await db.delete(orgMembers).where(eq(orgMembers.org_id, org));
  await db.delete(users).where(inArray(users.id, [owner, agent]));
  await db.delete(orgs).where(eq(orgs.id, org));
  await closeDb();
});

test('app discovery can join membership and read only today’s usage', async () => {
  const [row] = await db.select({
    ...getTableColumns(agentEmployees), ...currentDailyUsage, membership_active: orgMembers.is_active,
  }).from(agentEmployees).leftJoin(orgMembers, and(
    eq(orgMembers.org_id, agentEmployees.org_id), eq(orgMembers.user_id, agentEmployees.user_id),
  )).where(filter);
  assert.ok(row);
  assert.equal(row.daily_cost_cents, 0);
  assert.ok(appDiscoveryActorCanUseBinding({
    org_id: org, actor_id: employee, kind: 'agent_employee', trust_level: 'standard', source: 'mcp', scopes: [],
  }, { operation_name: 'publish', mcp_connection_id: 'connection', risk_class: 'write' }, row));
});

test('the context gate, listed usage and workspace total all turn over together', async () => {
  const call = (name: string) => executeToolCall(name, {}, org, owner, undefined, employee);
  const economics = (await call('get_agent_economics')).result;
  assert.equal(economics.total_daily_actions_used, 0, economics.error);
  assert.equal(economics.employees[0].daily_actions_used, 0);
  assert.equal((await call('list_agent_employees')).result.employees[0].daily_actions, '0/5');
  await db.update(agentEmployees).set({ daily_action_reset_at: sql`now() AT TIME ZONE 'UTC'` }).where(filter);
  assert.match((await call('get_agent_economics')).result.error, /Daily action limit reached/);
});

test('a reset ignores yesterday and audits exactly the current count', async () => {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: owner, sid: 'session', org_id: org, role: 'owner', email: owner + '@example.test' });
    await next();
  });
  app.route('/agents', agentEmployeeRoutes);
  const reset = async () => {
    const response = await app.request('/agents/' + employee + '/action-budget/reset', { method: 'POST' });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal((await reset()).action_id, null);
  await db.update(agentEmployees).set({ daily_action_reset_at: sql`now() AT TIME ZONE 'UTC'`, daily_action_count: 2 }).where(filter);
  const { action_id } = await reset();
  const audit = await db.select({ id: agentActions.id, params: agentActions.params }).from(agentActions)
    .where(and(eq(agentActions.org_id, org), eq(agentActions.action, 'action_budget_reset')));
  assert.deepEqual(audit, [{ id: action_id, params: { previous_count: 2 } }]);
});

test('dispatch ignores yesterday’s action and cost limits', async () => {
  await handleTriggerDispatch(job);
  const work = await db.select().from(jobQueue).where(and(eq(jobQueue.org_id, org), eq(jobQueue.name, 'employee-trigger')));
  assert.equal(work.length, 1);
});

for (const source of ['subscription', 'automation', 'heartbeat']) {
  test(source + ' goes through before the midnight worker runs', async () => {
    if (source === 'subscription') await handleEmployeeTrigger(job);
    if (source === 'automation') await handleAgentEmployeeTrigger({
      ...job, data: { triggerId: trigger, eventType: 'webhook', eventData: {} },
    });
    if (source === 'heartbeat') {
      await db.update(agentEmployees).set({ heartbeat_enabled: true }).where(filter);
      await handleAgentEmployeeHeartbeat(job);
    }
    const work = await db.select({ name: agentActions.action }).from(agentActions)
      .where(and(eq(agentActions.org_id, org), eq(agentActions.agent_employee_id, employee)));
    assert.deepEqual(work, [{ name: source === 'heartbeat' ? 'heartbeat_tick' : 'trigger_dispatch' }]);
  });
}

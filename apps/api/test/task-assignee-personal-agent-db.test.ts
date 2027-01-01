/**
 * Non-PATCH writers remove a promoted primary assignee's additional-assignee
 * row except when the account is a personal agent (whose `task_assignees` row
 * keeps owner-granted work on its personal list). Meanwhile, once a personal
 * agent's additional row was cleared by PATCH and the task moved to someone
 * else, the agent assigning the task back to itself must not put it on its own
 * work list.
 *
 * Run: DEFT_TEST_DATABASE_URL=... npx tsx --test test/task-assignee-personal-agent-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import { sql, type SQL } from 'drizzle-orm';
import { closeDb } from '../src/lib/db.js';
import { humanTaskUpdate } from '../src/lib/mcp-tools/human/domains/tasks.js';
import { taskQuery } from '../src/lib/mcp-tools/tasks.js';
import type { ToolContext, ToolResult } from '../src/lib/mcp-tools/types.js';
import { executeTaskUpdate } from '../src/lib/mcp-tools/writes.js';
import { memberRoutes } from '../src/routes/members.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { handleWorkflowExecute } from '../src/workers/handlers/workflow-execute.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl(), timeout: 60_000 };
let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let dana = '', bob = '', leaving = '';
let robin: Awaited<ReturnType<typeof ws.agent>>;
let ember: Awaited<ReturnType<typeof ws.agent>>;

const rows = async <T>(query: SQL) => (await ws.run(query)).rows as T[];
const textOf = (result: ToolResult) => result.content[0]?.text ?? '';

const humanCtx = (userId: string) => ({
  org_id: ws.orgId,
  user_id: userId,
  role: 'owner' as const,
  scopes: ['read:tasks', 'write:tasks'],
  token_id: userId,
  principal_kind: 'human' as const,
});

const agentCtx = (agent: typeof robin): ToolContext => ({
  org_id: ws.orgId,
  employee_id: agent.id,
  employee_slug: `${agent.name.toLowerCase()}-${agent.id}`,
  trust_level: 'autonomous',
});

async function as(userId: string, method: string, path: string, body?: unknown) {
  const role = (await rows<{ role: string }>(
    sql`SELECT role FROM org_members WHERE org_id = ${ws.orgId} AND user_id = ${userId}`,
  ))[0]?.role;
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user' as never, {
      id: userId,
      org_id: ws.orgId,
      email: `${userId}@test.invalid`,
      name: 'Person',
      role,
      sid: `pa-${userId}`,
    } as never);
    await next();
  });
  app.route('/api/tasks', taskRoutes);
  app.route('/api/members', memberRoutes);
  const res = await app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as Record<string, any> };
}

async function isMine(agent: typeof robin, taskId: string): Promise<boolean> {
  const ctx = agentCtx(agent);
  const mine = await taskQuery({ mine: true, limit: 100, caller_employee_slug: ctx.employee_slug }, ctx);
  assert.ok(!mine.isError, textOf(mine));
  return textOf(mine).includes(taskId);
}

async function extrasOf(taskId: string): Promise<string[]> {
  return (await rows<{ user_id: string }>(
    sql`SELECT user_id FROM task_assignees WHERE task_id = ${taskId} ORDER BY user_id`,
  )).map((r) => r.user_id);
}

async function primaryOf(taskId: string): Promise<string | null> {
  return (await rows<{ assignee_id: string | null }>(
    sql`SELECT assignee_id FROM tasks WHERE id = ${taskId}`,
  ))[0]?.assignee_id ?? null;
}

before(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Personal agent assignee rule');
  dana = await ws.person('Dana', 'owner');
  bob = await ws.person('Bob', 'member');
  leaving = await ws.person('Leaving', 'member');
  robin = await ws.agent('Robin', dana, { preset: 'workspace' });
  ember = await ws.agent('Ember', dana, { preset: 'workspace' });
  await ws.run(sql`UPDATE agent_employees SET runtime_kind = 'codex' WHERE id = ${robin.id}`);
});

after(async () => {
  if (!ws) return;
  await ws.run(sql`DELETE FROM workflow_runs WHERE rule_id IN (SELECT id FROM workflow_rules WHERE org_id = ${ws.orgId})`);
  await ws.run(sql`DELETE FROM workflow_rules WHERE org_id = ${ws.orgId}`);
  await ws.run(sql`DELETE FROM task_assignees WHERE task_id IN (SELECT id FROM tasks WHERE org_id = ${ws.orgId})`);
  await ws.run(sql`DELETE FROM human_mcp_idempotency WHERE org_id = ${ws.orgId}`).catch(() => undefined);
  await ws.drop();
  await closeDb();
});

test('non-PATCH writers keep a personal agent additional row so it stays on its own work list', options, async () => {
  // 1. Workflow assign_to rule
  const wfTask = await ws.task(dana, { assigneeId: bob });
  assert.equal((await as(dana, 'POST', `/api/tasks/${wfTask}/assignees`, { user_id: robin.userId })).status, 200);
  assert.equal(await isMine(robin, wfTask), true, 'owned before workflow promotion');

  const ruleId = randomUUID();
  await ws.run(sql`INSERT INTO workflow_rules(id, org_id, name, trigger_type, trigger_config, action_type, action_config, created_by, is_active)
    VALUES (${ruleId}, ${ws.orgId}, 'Assign Robin', 'task.status_changed', '{}'::jsonb, 'assign_to', ${JSON.stringify({ user_id: robin.userId })}::jsonb, ${dana}, true)`);
  await handleWorkflowExecute({
    id: randomUUID(),
    name: 'workflow-execute',
    orgId: ws.orgId,
    data: { workflow_id: ruleId, org_id: ws.orgId, task_id: wfTask, actor_user_id: dana },
  } as any);
  assert.equal(await primaryOf(wfTask), robin.userId);
  assert.deepEqual(await extrasOf(wfTask), [robin.userId], 'personal agent additional row stays on workflow promotion');
  assert.equal(await isMine(robin, wfTask), true, 'still on personal work list after workflow promotion');

  // 2. Human MCP task_update
  const humanMcpTask = await ws.task(dana, { assigneeId: bob });
  assert.equal((await as(dana, 'POST', `/api/tasks/${humanMcpTask}/assignees`, { user_id: robin.userId })).status, 200);
  const updRes = await humanTaskUpdate(
    { task_id: humanMcpTask, patch: { assignee_id: robin.userId }, idempotency_key: randomUUID() },
    humanCtx(dana),
  );
  assert.ok(!updRes.isError, textOf(updRes));
  assert.equal(await primaryOf(humanMcpTask), robin.userId);
  assert.deepEqual(await extrasOf(humanMcpTask), [robin.userId], 'personal agent additional row stays on human connector promotion');
  assert.equal(await isMine(robin, humanMcpTask), true, 'still on personal work list after human connector promotion');

  // 3. Leaving member handover
  const handoverTask = await ws.task(dana, { assigneeId: leaving });
  assert.equal((await as(dana, 'POST', `/api/tasks/${handoverTask}/assignees`, { user_id: robin.userId })).status, 200);
  const remRes = await as(dana, 'DELETE', `/api/members/${leaving}`, { replacement_user_id: robin.userId });
  assert.equal(remRes.status, 200, JSON.stringify(remRes.body));
  assert.equal(await primaryOf(handoverTask), robin.userId);
  assert.deepEqual(await extrasOf(handoverTask), [robin.userId], 'personal agent additional row stays on member handover');
  assert.equal(await isMine(robin, handoverTask), true, 'still on personal work list after member handover');
});

test('personal agent added by owner, promoted via PATCH, moved to Bob, then self-assigned is not on its own work list', options, async () => {
  const taskId = await ws.task(dana, { assigneeId: dana });
  // Dana adds her personal agent to the task.
  assert.equal((await as(dana, 'POST', `/api/tasks/${taskId}/assignees`, { user_id: robin.userId })).status, 200);
  assert.equal(await isMine(robin, taskId), true);

  // Dana makes her agent the primary assignee via PATCH (which clears task_assignees).
  const toAgent = await as(dana, 'PATCH', `/api/tasks/${taskId}`, { assignee_id: robin.userId });
  assert.equal(toAgent.status, 200, JSON.stringify(toAgent.body));
  assert.deepEqual(await extrasOf(taskId), []);

  // The task goes to Bob.
  const toBob = await as(dana, 'PATCH', `/api/tasks/${taskId}`, { assignee_id: bob });
  assert.equal(toBob.status, 200, JSON.stringify(toBob.body));
  assert.equal(await isMine(robin, taskId), false);

  // Later, the agent assigns the task back to itself.
  const selfTake = await executeTaskUpdate(
    { task_id: taskId, patch: { assignee_id: robin.userId } },
    agentCtx(robin),
  );
  assert.ok(!selfTake.isError, textOf(selfTake));
  assert.equal(await primaryOf(taskId), robin.userId);
  assert.equal(await isMine(robin, taskId), false, 'self-assigned task after handover to Bob must not appear on personal list');
});

test('human connector task_update removes a non-personal additional assignee when promoting them to primary', options, async () => {
  const humanTask = await ws.task(dana, { assigneeId: dana });
  assert.equal((await as(dana, 'POST', `/api/tasks/${humanTask}/assignees`, { user_id: bob })).status, 200);
  assert.deepEqual(await extrasOf(humanTask), [bob]);

  const humanRes = await humanTaskUpdate(
    { task_id: humanTask, patch: { assignee_id: bob }, idempotency_key: randomUUID() },
    humanCtx(dana),
  );
  assert.ok(!humanRes.isError, textOf(humanRes));
  assert.equal(await primaryOf(humanTask), bob);
  assert.deepEqual(await extrasOf(humanTask), [], 'promoted human must not remain in task_assignees');

  const sharedAgentTask = await ws.task(dana, { assigneeId: dana });
  assert.equal((await as(dana, 'POST', `/api/tasks/${sharedAgentTask}/assignees`, { user_id: ember.userId })).status, 200);
  const sharedRes = await humanTaskUpdate(
    { task_id: sharedAgentTask, patch: { assignee_id: ember.userId }, idempotency_key: randomUUID() },
    humanCtx(dana),
  );
  assert.ok(!sharedRes.isError, textOf(sharedRes));
  assert.equal(await primaryOf(sharedAgentTask), ember.userId);
  assert.deepEqual(await extrasOf(sharedAgentTask), [], 'promoted shared agent must not remain in task_assignees');
});

test('employee MCP task_update removes a non-personal additional assignee when promoting them to primary', options, async () => {
  const mcpTask = await ws.task(dana, { assigneeId: dana });
  assert.equal((await as(dana, 'POST', `/api/tasks/${mcpTask}/assignees`, { user_id: bob })).status, 200);
  assert.deepEqual(await extrasOf(mcpTask), [bob]);

  const res = await executeTaskUpdate({ task_id: mcpTask, patch: { assignee_id: bob } }, agentCtx(ember));
  assert.ok(!res.isError, textOf(res));
  assert.equal(await primaryOf(mcpTask), bob);
  assert.deepEqual(await extrasOf(mcpTask), [], 'promoted human must not remain in task_assignees after employee MCP update');
});

test('workflow assign_to rule removes a non-personal additional assignee when promoting them to primary', options, async () => {
  const wfTask = await ws.task(dana, { assigneeId: dana });
  assert.equal((await as(dana, 'POST', `/api/tasks/${wfTask}/assignees`, { user_id: bob })).status, 200);
  assert.deepEqual(await extrasOf(wfTask), [bob]);

  const ruleId = randomUUID();
  await ws.run(sql`INSERT INTO workflow_rules(id, org_id, name, trigger_type, trigger_config, action_type, action_config, created_by, is_active)
    VALUES (${ruleId}, ${ws.orgId}, 'Assign Bob', 'task.status_changed', '{}'::jsonb, 'assign_to', ${JSON.stringify({ user_id: bob })}::jsonb, ${dana}, true)`);
  await handleWorkflowExecute({
    id: randomUUID(),
    name: 'workflow-execute',
    orgId: ws.orgId,
    data: { workflow_id: ruleId, org_id: ws.orgId, task_id: wfTask, actor_user_id: dana },
  } as any);

  assert.equal(await primaryOf(wfTask), bob);
  assert.deepEqual(await extrasOf(wfTask), [], 'promoted human must not remain in task_assignees after workflow assign_to');
});

test('member removal handover removes a non-personal additional assignee when promoting them to primary', options, async () => {
  const departingMember = await ws.person('Departing Normal', 'member');
  const handoverTask = await ws.task(dana, { assigneeId: departingMember });
  assert.equal((await as(dana, 'POST', `/api/tasks/${handoverTask}/assignees`, { user_id: bob })).status, 200);
  assert.deepEqual(await extrasOf(handoverTask), [bob]);

  const remRes = await as(dana, 'DELETE', `/api/members/${departingMember}`, { replacement_user_id: bob });
  assert.equal(remRes.status, 200, JSON.stringify(remRes.body));
  assert.equal(await primaryOf(handoverTask), bob);
  assert.deepEqual(await extrasOf(handoverTask), [], 'promoted human must not remain in task_assignees after member handover');
});

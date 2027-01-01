/**
 * Plans bind only to an active employee of the caller's workspace; a plan is
 * approved, started, resumed or cancelled by its creator or a workspace
 * owner/admin; connected (MCP) tools are available to workspace members, not
 * guests. Provider discovery and execution are stubbed; no external service
 * is called. Run only against a disposable DB.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before, type TestContext } from 'node:test';
import pg from 'pg';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { agentActions } from '@deft/db/schema';
import { mcpClientManager, type MCPToolDiscovery } from '@deft/mcp';
import { closeDb, db } from '../src/lib/db.js';
import { ensureDeftyEmployee } from '../src/lib/ensure-defty-membership.js';
import { executeActionDirect } from '../src/lib/agent-actions.js';
import { executeToolCall } from '../src/lib/agent-context.js';
import { recoverInterruptedApproval } from '../src/lib/agent-action-execution-lease.js';
import { PERSONAL_AGENT_REFUSAL } from '../src/lib/agent-management.js';
import { createPlanRow } from '../src/lib/agent-plans.js';
import { CONNECTED_TOOL_UNAVAILABLE_ERROR } from '../src/lib/connected-tool-access.js';
import { WRITE_CANVAS_RETIRED_ERROR } from '../src/lib/legacy-notes.js';
import { CapabilityService } from '../src/lib/capability-service.js';
import { APP_RUN_LEGACY_MCP_CUTOVER_ENABLED } from '../src/lib/env.js';
import { shutdownAppRunRuntime } from '../src/lib/app-run-runtime.js';
import { agentPlanRoutes } from '../src/routes/agent-plans.js';
import { agentRoutes } from '../src/routes/agent.js';
import { handlePlanExecutor } from '../src/workers/handlers/plan-executor.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const databaseUrl = safeTestDatabaseUrl();
const dbTest = !databaseUrl ? test.skip : test;
const legacyTest = !databaseUrl || APP_RUN_LEGACY_MCP_CUTOVER_ENABLED ? test.skip : test;

const s = randomUUID().replaceAll('-', '').slice(0, 10);
const ORG = `d0-org-${s}`;
const OTHER_ORG = `d0-other-${s}`;
const OWNER = `d0-owner-${s}`;
const ADMIN = `d0-admin-${s}`;
const CREATOR = `d0-creator-${s}`;
const MEMBER = `d0-member-${s}`;
const GUEST = `d0-guest-${s}`;
const OTHER_OWNER = `d0-other-owner-${s}`;
const USERS = [OWNER, ADMIN, CREATOR, MEMBER, GUEST, OTHER_OWNER];
const ROLES: Record<string, string> = {
  [OWNER]: 'owner', [ADMIN]: 'admin', [CREATOR]: 'member', [MEMBER]: 'member', [GUEST]: 'guest',
};
const EMPLOYEE = `d0-emp-${s}`;
const DELETED_EMPLOYEE = `d0-emp-del-${s}`;
const DISABLED_EMPLOYEE = `d0-emp-off-${s}`;
const FOREIGN_EMPLOYEE = `d0-emp-foreign-${s}`;
const CONNECTION = `d0-conn-${s}`;
const SLUG = `d0crm${s}`;
const READ_TOOL = 'lookup_contact';
const WRITE_TOOL = 'update_contact';
const MCP_READ = `mcp__${SLUG}__${READ_TOOL}`;
const MCP_WRITE = `mcp__${SLUG}__${WRITE_TOOL}`;

let client: pg.Client;

before(async () => {
  if (!databaseUrl) return;
  client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  for (const [id, slug] of [[ORG, `d0-${s}`], [OTHER_ORG, `d0-other-${s}`]]) {
    await client.query('INSERT INTO orgs (id, name, slug) VALUES ($1, $1, $2)', [id, slug]);
  }
  for (const id of USERS) {
    await client.query(`INSERT INTO users (id, email, name, kind, is_agent, email_verified)
       VALUES ($1, $2, $1, 'human', false, true)`, [id, `${id}@test.local`]);
  }
  // The guest of ORG is an ordinary member of OTHER_ORG.
  const memberships = [
    ...Object.entries(ROLES).map(([user, role]) => [ORG, user, role]),
    [OTHER_ORG, OTHER_OWNER, 'owner'], [OTHER_ORG, GUEST, 'member'],
  ];
  for (const [org, user, role] of memberships) {
    await client.query('INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, $4, true)',
      [randomUUID(), org, user, role]);
  }
  await client.query(
    `INSERT INTO mcp_connections
      (id, org_id, name, slug, server_url, transport, auth_type, is_active,
       default_trust_tier, enabled_tools, created_by)
     VALUES ($1, $2, 'D0 CRM', $3, 'https://api.example.com/mcp',
       'streamable-http', 'none', true, 'auto', $4::text[], $5)`,
    [CONNECTION, ORG, SLUG, [READ_TOOL, WRITE_TOOL], OWNER],
  );
  const employees: Array<[string, string, boolean, boolean]> = [
    [EMPLOYEE, ORG, true, false],
    [DELETED_EMPLOYEE, ORG, true, true],
    [DISABLED_EMPLOYEE, ORG, false, false],
    [FOREIGN_EMPLOYEE, OTHER_ORG, true, false],
  ];
  for (const [id, org, active, deleted] of employees) {
    await client.query(
      `INSERT INTO agent_employees
        (id, org_id, user_id, name, slug, role, system_prompt, mcp_connection_ids,
         disabled_tools, trust_level, max_daily_actions, daily_action_count, created_by,
         is_active, is_deleted, is_byoa)
       VALUES ($1, $2, $3, $1, $1, 'custom', 'test', $4::text[], '{}'::text[], 'standard',
         500, 0, $3, $5, $6, true)`,
      [id, org, org === ORG ? OWNER : OTHER_OWNER, org === ORG ? [CONNECTION] : [], active, deleted],
    );
  }
});

after(async () => {
  if (client) {
    for (const table of ['agent_plans', 'action_receipts', 'agent_action_approvers', 'agent_actions',
      'attention_items', 'notifications', 'job_queue', 'agent_employees', 'mcp_connections', 'org_members']) {
      await client.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [[ORG, OTHER_ORG]]);
    }
    await client.query('DELETE FROM users WHERE id = ANY($1::text[])', [USERS]);
    await client.query('DELETE FROM orgs WHERE id = ANY($1::text[])', [[ORG, OTHER_ORG]]);
    await client.end();
  }
  await shutdownAppRunRuntime();
  await closeDb();
});

function stubProvider(t: TestContext) {
  const originalDiscovery = mcpClientManager.getCachedToolDiscovery;
  const originalExecute = mcpClientManager.executeTool;
  const tool = (name: string, isWrite: boolean, annotations: Record<string, boolean>) => {
    const rawTool = { name, description: name, inputSchema: { type: 'object', properties: {} }, annotations };
    return { rawTool, tool: {
      name: `mcp__${SLUG}__${name}`, originalName: name, description: name, inputSchema: rawTool.inputSchema,
      connectionId: CONNECTION, connectionSlug: SLUG, isWrite, approvalTier: 'auto-execute' as const, annotations, rawTool,
    } };
  };
  const read = tool(READ_TOOL, false, { readOnlyHint: true });
  const write = tool(WRITE_TOOL, true, { destructiveHint: false });
  const discovered = { tools: [read.tool, write.tool], providerTools: [read.rawTool, write.rawTool] } as unknown as MCPToolDiscovery;
  const calls: string[] = [];
  mcpClientManager.getCachedToolDiscovery = async () => discovered;
  mcpClientManager.executeTool = async (_config, toolName) => {
    calls.push(toolName);
    return { success: true, content: [{ type: 'text', text: 'ok' }], rawResult: {}, durationMs: 1 };
  };
  t.after(() => {
    mcpClientManager.getCachedToolDiscovery = originalDiscovery;
    mcpClientManager.executeTool = originalExecute;
  });
  return calls;
}

function appAs(userId: string, orgId = ORG) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: orgId, email: `${userId}@test.local`, role: ROLES[userId] } as any);
    await next();
  });
  app.route('/api/agent-plans', agentPlanRoutes);
  app.route('/api/agent', agentRoutes);
  return app;
}

function post(app: Hono, path: string, body?: unknown) {
  return app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
}

function put(app: Hono, path: string, body: unknown) {
  return app.request(path, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

const NATIVE_STEP = { id: 'list', description: 'List projects', tool: 'list_projects', params: {} };
const READ_STEP = { id: 'read', description: 'Look up', tool: MCP_READ, params: { id: 'c-1' } };

async function insertPlanRow(userId: string, steps: unknown[], status = 'draft', employeeId: string | null = EMPLOYEE): Promise<string> {
  const id = randomUUID();
  await client.query(
    `INSERT INTO agent_plans (id, org_id, user_id, agent_employee_id, title, steps, status, current_step, context)
     VALUES ($1, $2, $3, $4, 'D0 plan', $5::jsonb, $6, 0, '{"created_via":"api"}'::jsonb)`,
    [id, ORG, userId, employeeId, JSON.stringify(steps.map((step) => ({ ...(step as object), status: 'pending' }))), status],
  );
  return id;
}

async function executorJobUserIds(planId: string): Promise<string[]> {
  const rows = await client.query(`SELECT data->>'userId' AS user_id FROM job_queue
      WHERE name = 'plan-executor' AND data->>'planId' = $1 ORDER BY created_at`, [planId]);
  return rows.rows.map((row) => row.user_id);
}

// ─── Plan binding ────────────────────────────────────────────────────────────

dbTest('a plan can be bound only to an active employee of the same workspace', async () => {
  const app = appAs(CREATOR);
  const refusals: string[] = [];
  for (const employeeId of [FOREIGN_EMPLOYEE, `d0-missing-${s}`, DELETED_EMPLOYEE, DISABLED_EMPLOYEE]) {
    const res = await post(app, '/api/agent-plans', { title: 'Bind', steps: [NATIVE_STEP], agent_employee_id: employeeId });
    assert.equal(res.status, 400, employeeId);
    refusals.push(await res.text());
  }
  assert.equal(new Set(refusals).size, 1, `refusals must be identical: ${refusals.join(' | ')}`);
  const stored = await client.query('SELECT count(*)::int AS n FROM agent_plans WHERE org_id = $1 AND user_id = $2', [ORG, CREATOR]);
  assert.equal(stored.rows[0].n, 0, 'no plan is stored for a refused binding');

  const ok = await post(app, '/api/agent-plans', { title: 'Bind', steps: [NATIVE_STEP], agent_employee_id: EMPLOYEE });
  assert.equal(ok.status, 201, await ok.text());
  const unbound = await post(app, '/api/agent-plans', { title: 'No employee', steps: [NATIVE_STEP] });
  assert.equal(unbound.status, 201);
});

// ─── Plan verbs ──────────────────────────────────────────────────────────────

dbTest('another member cannot approve, start, resume or cancel a plan; its creator and owners/admins can', async () => {
  const planId = await insertPlanRow(CREATOR, [NATIVE_STEP]);
  const member = appAs(MEMBER);
  for (const verb of ['approve', 'execute', 'resume', 'abort']) {
    assert.equal((await post(member, `/api/agent-plans/${planId}/${verb}`)).status, 404, verb);
  }
  assert.equal((await client.query('SELECT status FROM agent_plans WHERE id = $1', [planId])).rows[0].status, 'draft');
  assert.deepEqual(await executorJobUserIds(planId), []);

  // Admin approves; owner starts. The run belongs to the plan's creator.
  assert.equal((await post(appAs(ADMIN), `/api/agent-plans/${planId}/approve`)).status, 200);
  const started = await post(appAs(OWNER), `/api/agent-plans/${planId}/execute`);
  assert.equal(started.status, 200, await started.text());
  assert.deepEqual(await executorJobUserIds(planId), [CREATOR]);

  await client.query("UPDATE agent_plans SET status = 'paused' WHERE id = $1", [planId]);
  assert.equal((await post(member, `/api/agent-plans/${planId}/resume`)).status, 404);
  assert.equal((await post(appAs(ADMIN), `/api/agent-plans/${planId}/resume`)).status, 200);
  assert.deepEqual(await executorJobUserIds(planId), [CREATOR, CREATOR]);

  assert.equal((await post(appAs(OWNER), `/api/agent-plans/${planId}/abort`)).status, 200);
  assert.equal((await client.query('SELECT status FROM agent_plans WHERE id = $1', [planId])).rows[0].status, 'failed');

  // Whoever decides on somebody's plan is answered with its id and status; its creator with the plan.
  const begun = [{ ...NATIVE_STEP, description: 'CANARY-decided-step' }];
  const decided = await insertPlanRow(CREATOR, begun, 'paused');
  await client.query(`UPDATE agent_plans SET title = 'CANARY-decided-title', error = 'CANARY-decided-error', context = context || '{"done":{"result":"CANARY-decided-result"}}',
    steps = jsonb_set(steps, '{0,result}', '"CANARY-decided-result"') WHERE id = $1`, [decided]);
  const answers = async (person: string, verb: string) => (await post(appAs(person), `/api/agent-plans/${decided}/${verb}`)).json();
  assert.deepEqual(await answers(ADMIN, 'approve'), { id: decided, status: 'approved' });
  assert.deepEqual(await answers(OWNER, 'abort'), { id: decided, status: 'failed' });
  await client.query("UPDATE agent_plans SET status = 'paused' WHERE id = $1", [decided]);
  for (const verb of ['approve', 'abort']) {
    const answer = await answers(CREATOR, verb);
    assert.equal(answer.title, 'CANARY-decided-title', verb);
    assert.equal(answer.steps[0].result, 'CANARY-decided-result', verb);
  }

  // The creator keeps every verb on their own plan.
  const own = await insertPlanRow(CREATOR, [NATIVE_STEP]);
  const creator = appAs(CREATOR);
  assert.equal((await post(creator, `/api/agent-plans/${own}/approve`)).status, 200);
  assert.equal((await post(creator, `/api/agent-plans/${own}/execute`)).status, 200);
  assert.equal((await post(creator, `/api/agent-plans/${own}/abort`)).status, 200);

  // An owner of another workspace reaches nothing.
  const foreign = await insertPlanRow(CREATOR, [NATIVE_STEP]);
  assert.equal((await post(appAs(OTHER_OWNER, OTHER_ORG), `/api/agent-plans/${foreign}/approve`)).status, 404);

  // An inactive admin reaches nothing.
  await client.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [ORG, ADMIN]);
  try {
    assert.equal((await post(appAs(ADMIN), `/api/agent-plans/${foreign}/approve`)).status, 404);
  } finally {
    await client.query('UPDATE org_members SET is_active = true WHERE org_id = $1 AND user_id = $2', [ORG, ADMIN]);
  }
});

dbTest('a plan run executes only for its own creator', async () => {
  const planId = await insertPlanRow(CREATOR, [NATIVE_STEP], 'approved');
  await assert.rejects(
    handlePlanExecutor({ id: randomUUID(), name: 'plan-executor', data: { planId, orgId: ORG, userId: OWNER }, attempts: 1 } as any),
  );
  assert.equal((await client.query('SELECT status FROM agent_plans WHERE id = $1', [planId])).rows[0].status, 'approved');
});

dbTest('a plan is bound only to a task its creator can open', async (t) => {
  const [projectId, open, restricted, deleted] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  t.after(async () => {
    await client.query('DELETE FROM agent_plans WHERE org_id = $1 AND title = $2', [ORG, 'On a task']);
    await client.query('DELETE FROM tasks WHERE project_id = $1', [projectId]);
    await client.query('DELETE FROM projects WHERE id = $1', [projectId]);
  });
  await client.query('INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, $1, $3, $4)', [projectId, ORG, `T${s.slice(0, 4).toUpperCase()}`, OWNER]);
  for (const [index, [id, metadata, isDeleted]] of ([[open, {}, false], [restricted, { visibility: 'restricted' }, false], [deleted, {}, true]] as const).entries()) {
    await client.query(`INSERT INTO tasks (id, org_id, project_id, number, title, status, created_by, metadata, is_deleted)
       VALUES ($1, $2, $3, $4, $1, 'todo', $5, $6::jsonb, $7)`, [id, ORG, projectId, index + 1, OWNER, JSON.stringify(metadata), isDeleted]);
  }
  const make = (userId: string, taskId: unknown) => post(appAs(userId), '/api/agent-plans', { title: 'On a task', steps: [NATIVE_STEP], task_id: taskId });

  const unknown = await make(MEMBER, randomUUID());
  assert.equal(unknown.status, 404);
  const answer = await unknown.text();
  for (const [person, taskId] of [[GUEST, open], [GUEST, restricted], [MEMBER, restricted], [MEMBER, deleted], [MEMBER, 7]] as const) {
    const refused = await make(person, taskId);
    assert.equal(refused.status, 404, `${person} ${taskId}`);
    assert.equal(await refused.text(), answer);
  }
  assert.equal((await client.query('SELECT count(*)::int AS n FROM agent_plans WHERE org_id = $1 AND title = $2', [ORG, 'On a task'])).rows[0].n, 0);

  for (const [person, taskId] of [[MEMBER, open], [OWNER, restricted]] as const) {
    const made = await make(person, taskId);
    assert.equal(made.status, 201, `${person}: ${await made.clone().text()}`);
    const { id } = await made.json();
    assert.equal((await client.query("SELECT context->>'task_id' AS task_id FROM agent_plans WHERE id = $1", [id])).rows[0].task_id, taskId);
  }
});

// ─── Guests and agents ───────────────────────────────────────────────────────

const runPlan = (planId: string, userId: string) =>
  handlePlanExecutor({ id: randomUUID(), name: 'plan-executor', data: { planId, orgId: ORG, userId }, attempts: 1 } as any);
const planRow = async (planId: string) => (await client.query('SELECT status, steps FROM agent_plans WHERE id = $1', [planId])).rows[0];
const forgetGuestPlans = async () => {
  await client.query('DELETE FROM agent_actions WHERE org_id = $1 AND user_id = $2', [ORG, GUEST]);
  await client.query('DELETE FROM agent_plans WHERE org_id = $1 AND user_id = $2', [ORG, GUEST]);
};

dbTest('a plan is given to an agent by a member; the answer to a guest is the same for every agent', async (t) => {
  t.after(forgetGuestPlans);
  const answers: string[] = [];
  for (const employeeId of [EMPLOYEE, DISABLED_EMPLOYEE, `d0-missing-${s}`]) {
    const made = await post(appAs(GUEST), '/api/agent-plans', { title: 'Guest', steps: [NATIVE_STEP], agent_employee_id: employeeId });
    assert.equal(made.status, 403, employeeId);
    answers.push(await made.text());
  }
  assert.equal(new Set(answers).size, 1, `answers must be identical: ${answers.join(' | ')}`);
  await assert.rejects(createPlanRow({ org_id: ORG, user_id: GUEST, title: 'Guest', steps: [NATIVE_STEP], agent_employee_id: EMPLOYEE }));
  const stored = await client.query('SELECT count(*)::int AS n FROM agent_plans WHERE org_id = $1 AND user_id = $2', [ORG, GUEST]);
  assert.equal(stored.rows[0].n, 0);

  // The guest's own plan, given to nobody, and a member's plan for the agent both run.
  for (const [person, employeeId] of [[GUEST, null], [MEMBER, EMPLOYEE]] as const) {
    const made = await createPlanRow({ org_id: ORG, user_id: person, title: 'Runs', steps: [NATIVE_STEP], agent_employee_id: employeeId, created_via: 'api' });
    assert.equal((await post(appAs(person), `/api/agent-plans/${made.plan_id}/approve`)).status, 200, person);
    await runPlan(made.plan_id, person);
    assert.equal((await planRow(made.plan_id)).status, 'completed', person);
    assert.equal((await appAs(person).request(`/api/agent-plans/${made.plan_id}`)).status, 200, person);
  }
});

dbTest('a stored plan that is given to an agent is not shown to a guest, and not changed, approved or run for one', async (t) => {
  t.after(forgetGuestPlans);
  const guest = appAs(GUEST);
  const step = { ...NATIVE_STEP, result: { note: 'CANARY-plan-result' } };
  const planId = await insertPlanRow(GUEST, [step], 'completed');
  assert.equal((await guest.request(`/api/agent-plans/${planId}`)).status, 404);
  const list = await (await guest.request('/api/agent-plans')).text();
  assert.ok(!list.includes(planId) && !list.includes('CANARY-plan-result'), list);

  const edit = { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Changed' }) };
  await client.query("UPDATE agent_plans SET status = 'draft' WHERE id = $1", [planId]);
  assert.equal((await guest.request(`/api/agent-plans/${planId}`, edit)).status, 404);
  for (const [verb, status] of [['approve', 'draft'], ['execute', 'approved'], ['resume', 'paused']] as const) {
    await client.query('UPDATE agent_plans SET status = $1 WHERE id = $2', [status, planId]);
    for (const person of [GUEST, ADMIN]) {
      assert.equal((await post(appAs(person), `/api/agent-plans/${planId}/${verb}`)).status, 404, `${verb} by ${person}`);
    }
    assert.equal((await planRow(planId)).status, status, verb);
  }
  assert.deepEqual(await executorJobUserIds(planId), []);

  // Queued already: it stops before its first step.
  await client.query("UPDATE agent_plans SET status = 'approved', steps = $2::jsonb WHERE id = $1", [planId, JSON.stringify([{ ...NATIVE_STEP, status: 'pending' }])]);
  await runPlan(planId, GUEST);
  const run = await planRow(planId);
  assert.equal(run.status, 'paused', JSON.stringify(run));
  assert.equal(run.steps[0].result, undefined);

  // Stopping it stays open, and says nothing of it.
  await client.query('UPDATE agent_plans SET steps = $2::jsonb WHERE id = $1', [planId, JSON.stringify([step])]);
  const stopped = await post(guest, `/api/agent-plans/${planId}/abort`);
  assert.equal(stopped.status, 200);
  assert.deepEqual(await stopped.json(), { id: planId, status: 'failed' });

  // A member reads the same plan of their own.
  const memberPlan = await insertPlanRow(MEMBER, [step], 'completed');
  assert.ok((await (await appAs(MEMBER).request(`/api/agent-plans/${memberPlan}`)).text()).includes('CANARY-plan-result'));
});

dbTest('a waiting step of a plan that is given to an agent is carried out for a member and not for a guest', async (t) => {
  t.after(forgetGuestPlans);
  const projectId = randomUUID();
  await client.query('INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, $1, $3, $4)', [projectId, ORG, `P${s.slice(0, 4).toUpperCase()}`, OWNER]);
  t.after(async () => {
    await client.query('DELETE FROM task_activity WHERE org_id = $1', [ORG]);
    await client.query('DELETE FROM tasks WHERE project_id = $1', [projectId]);
    await client.query('DELETE FROM projects WHERE id = $1', [projectId]);
  });
  const waiting = async (userId: string) => {
    const planId = await insertPlanRow(userId, [NATIVE_STEP], 'paused');
    const [id, title] = [randomUUID(), `CANARY-waiting-${userId}`];
    await client.query(
      `INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, source, plan_id, plan_step_id, action, params, approval_tier, approval_status)
       VALUES ($1, $2, $3, $4, 'plan', $5, 'list', 'create_task', $6::jsonb, 'quick', 'pending')`,
      [id, ORG, userId, EMPLOYEE, planId, JSON.stringify({ title, resolved_project_id: projectId, priority: 'p2' })]);
    return { id, title };
  };
  const tasksNamed = async (title: string) => (await client.query('SELECT count(*)::int AS n FROM tasks WHERE org_id = $1 AND title = $2', [ORG, title])).rows[0].n;

  const ofGuest = await waiting(GUEST);
  for (const path of ['/api/agent/actions?limit=200', '/api/agent/actions/pending']) {
    const text = await (await appAs(GUEST).request(path)).text();
    assert.ok(!text.includes(ofGuest.id) && !text.includes(ofGuest.title), path);
  }
  for (const person of [GUEST, ADMIN, OWNER]) {
    const answer = await post(appAs(person), `/api/agent/actions/${ofGuest.id}/approve`);
    assert.notEqual(answer.status, 200, `${person}: ${await answer.text()}`);
  }
  assert.equal(await tasksNamed(ofGuest.title), 0);
  assert.equal((await client.query('SELECT executed_at FROM agent_actions WHERE id = $1', [ofGuest.id])).rows[0].executed_at, null);

  const ofMember = await waiting(MEMBER);
  const approved = await post(appAs(MEMBER), `/api/agent/actions/${ofMember.id}/approve`);
  assert.equal(approved.status, 200, await approved.text());
  assert.equal(await tasksNamed(ofMember.title), 1);
});

legacyTest('a plan that is given to an agent stops at its next step once its creator is a guest', async (t) => {
  const calls = stubProvider(t);
  const execute = mcpClientManager.executeTool;
  // The creator becomes a guest during the first step.
  mcpClientManager.executeTool = async (...args) => {
    await client.query("UPDATE org_members SET role = 'guest' WHERE org_id = $1 AND user_id = $2", [ORG, CREATOR]);
    return execute(...args);
  };
  t.after(() => client.query("UPDATE org_members SET role = 'member' WHERE org_id = $1 AND user_id = $2", [ORG, CREATOR]));
  const planId = await insertPlanRow(CREATOR, [READ_STEP, NATIVE_STEP], 'approved');
  await runPlan(planId, CREATOR);
  const run = await planRow(planId);
  assert.deepEqual(calls, [READ_TOOL]);
  assert.equal(run.status, 'paused', JSON.stringify(run));
  assert.equal(run.steps[1].result, undefined);
  assert.equal((await appAs(CREATOR).request(`/api/agent-plans/${planId}`)).status, 404);
});

dbTest('nothing of a plan goes on once its maker may not give the agent work: no condition is looked at, no interrupted step taken up again', async (t) => {
  const old = (await client.query('SELECT heartbeat_overrides FROM agent_employees WHERE id = $1', [EMPLOYEE])).rows[0].heartbeat_overrides;
  const projectId = randomUUID();
  await client.query('INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, $1, $3, $4)', [projectId, ORG, `R${s.slice(0, 4).toUpperCase()}`, OWNER]);
  t.after(async () => {
    await client.query('UPDATE agent_employees SET heartbeat_overrides = $2::jsonb WHERE id = $1', [EMPLOYEE, old === null ? null : JSON.stringify(old)]);
    await client.query('DELETE FROM action_receipts WHERE org_id = $1', [ORG]);
    await client.query('DELETE FROM agent_actions WHERE org_id = $1 AND user_id = $2', [ORG, MEMBER]);
    await client.query('DELETE FROM agent_plans WHERE org_id = $1 AND user_id = $2', [ORG, MEMBER]);
    await client.query('DELETE FROM task_activity WHERE org_id = $1', [ORG]);
    await client.query('DELETE FROM tasks WHERE project_id = $1', [projectId]);
    await client.query('DELETE FROM projects WHERE id = $1', [projectId]);
  });
  const notNow = { ...NATIVE_STEP, condition: { field: '$step.none.result.count', operator: 'eq', value: 1 } };
  const interrupted = async () => {
    const planId = await insertPlanRow(MEMBER, [NATIVE_STEP], 'paused');
    const id = randomUUID();
    await client.query(
      `INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, source, plan_id, plan_step_id, action, params, approval_tier, approval_status,
         approved_by_user_id, approved_at, result)
       VALUES ($1, $2, $3, $4, 'plan', $5, 'list', 'create_task', $6::jsonb, 'quick', 'approved', $3, now() - interval '10 minutes', '{"lifecycle_state":"executing"}'::jsonb)`,
      [id, ORG, MEMBER, EMPLOYEE, planId, JSON.stringify({ title: `Interrupted ${id}`, resolved_project_id: projectId, priority: 'p2' })]);
    const [row] = await db.select().from(agentActions).where(eq(agentActions.id, id));
    return row!;
  };
  const tasksOf = async (id: string) => (await client.query('SELECT count(*)::int AS n FROM tasks WHERE org_id = $1 AND title = $2', [ORG, `Interrupted ${id}`])).rows[0].n;

  const [skipped, stopped] = [await insertPlanRow(MEMBER, [notNow], 'approved'), await insertPlanRow(MEMBER, [notNow], 'approved')];
  const [taken, left] = [await interrupted(), await interrupted()];
  await runPlan(skipped, MEMBER);
  assert.equal((await planRow(skipped)).status, 'completed');
  assert.equal((await recoverInterruptedApproval(taken, {})).kind, 'reexecuted');
  assert.equal(await tasksOf(taken.id), 1);

  await client.query('UPDATE agent_employees SET heartbeat_overrides = $2::jsonb WHERE id = $1', [EMPLOYEE, JSON.stringify({ access_policy: { preset: 'private' } })]);
  await runPlan(stopped, MEMBER);
  assert.equal((await planRow(stopped)).status, 'paused');
  assert.equal((await recoverInterruptedApproval(left, {})).kind, 'settled_failed');
  assert.equal(await tasksOf(left.id), 0);
});

dbTest('a plan that names the row of Defty reads as the person who made it', async (t) => {
  const { employeeId } = await ensureDeftyEmployee(ORG);
  const { user_id: deftyUser } = (await client.query('SELECT user_id FROM agent_employees WHERE id = $1', [employeeId])).rows[0];
  t.after(async () => {
    await client.query('DELETE FROM agent_plans WHERE org_id = $1 AND user_id = $2', [ORG, MEMBER]);
    await client.query('DELETE FROM events WHERE org_id = $1', [ORG]);
  });
  for (const [person, title] of [[MEMBER, 'CANARY-own-meeting'], [deftyUser, 'CANARY-meeting-of-defty']]) {
    await client.query(`INSERT INTO events (id, org_id, source, event_type, title, timestamp, metadata, user_id)
       VALUES ($1, $2, 'ics', 'calendar_event', $3, '2037-06-15T10:00:00Z', '{}'::jsonb, $4)`, [randomUUID(), ORG, title, person]);
  }
  const planId = await insertPlanRow(MEMBER, [
    { id: 'day', description: 'Look at the day', tool: 'check_calendar', params: { date: '2037-06-15' } },
    { id: 'more', description: 'Plan the rest', tool: 'create_plan', params: { title: 'The rest', steps: [NATIVE_STEP] } },
  ], 'approved', employeeId);
  await runPlan(planId, MEMBER);
  const run = await planRow(planId);
  assert.equal(run.status, 'completed', JSON.stringify(run));
  assert.deepEqual(run.steps[0].result.map((event: { title: string }) => event.title), ['CANARY-own-meeting']);
  const further = await client.query("SELECT agent_employee_id FROM agent_plans WHERE org_id = $1 AND user_id = $2 AND title = 'The rest'", [ORG, MEMBER]);
  assert.deepEqual(further.rows, [{ agent_employee_id: employeeId }], 'a further plan follows the same settings');
});

dbTest('a plan is given to an agent only by people who may give that agent work', async (t) => {
  const setAccess = (policy: object | null) => client.query('UPDATE agent_employees SET heartbeat_overrides = $2::jsonb WHERE id = $1',
    [EMPLOYEE, JSON.stringify(policy ? { access_policy: policy } : {})]);
  const old = (await client.query('SELECT heartbeat_overrides FROM agent_employees WHERE id = $1', [EMPLOYEE])).rows[0].heartbeat_overrides;
  t.after(() => client.query('UPDATE agent_employees SET heartbeat_overrides = $2::jsonb WHERE id = $1', [EMPLOYEE, old === null ? null : JSON.stringify(old)]));
  t.after(() => client.query('DELETE FROM agent_plans WHERE org_id = $1 AND user_id = ANY($2::text[])', [ORG, [MEMBER, CREATOR, OWNER]]));
  const make = (userId: string, employeeId: string) => post(appAs(userId), '/api/agent-plans', { title: 'Shared', steps: [NATIVE_STEP], agent_employee_id: employeeId });
  const nested = (userId: string) => executeToolCall('create_plan', { title: 'Nested', steps: [NATIVE_STEP] }, ORG, userId, undefined, EMPLOYEE, { createdVia: 'api' });

  const draft = await insertPlanRow(MEMBER, [NATIVE_STEP], 'draft');
  const approved = await insertPlanRow(MEMBER, [NATIVE_STEP], 'approved');
  const paused = await insertPlanRow(MEMBER, [NATIVE_STEP], 'paused');
  const running = await insertPlanRow(MEMBER, [NATIVE_STEP], 'approved');
  await setAccess({ preset: 'private' });

  const refused = await make(MEMBER, EMPLOYEE);
  const unknown = await make(MEMBER, `d0-missing-${s}`);
  assert.equal(refused.status, unknown.status);
  assert.equal(await refused.text(), await unknown.text());
  await assert.rejects(nested(MEMBER), /Agent employee is not available/);
  for (const [planId, verb] of [[draft, 'approve'], [approved, 'execute'], [paused, 'resume']] as const) {
    for (const person of [MEMBER, ADMIN]) {
      const answer = await post(appAs(person), `/api/agent-plans/${planId}/${verb}`);
      assert.ok(answer.status >= 400, `${person} ${verb}: ${answer.status}`);
    }
    assert.deepEqual(await executorJobUserIds(planId), []);
  }
  await runPlan(running, MEMBER);
  const stopped = await planRow(running);
  assert.equal(stopped.status, 'paused', JSON.stringify(stopped));
  assert.equal(stopped.steps[0].result, undefined);

  const action = randomUUID();
  await client.query(
    `INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, source, plan_id, plan_step_id, action, params, approval_tier, approval_status)
     VALUES ($1, $2, $3, $4, 'plan', $5, 'list', 'create_reminder', '{}'::jsonb, 'quick', 'pending')`, [action, ORG, MEMBER, EMPLOYEE, paused]);
  const waiting = await post(appAs(MEMBER), `/api/agent/actions/${action}/approve`);
  assert.equal(waiting.status, 403, await waiting.text());
  assert.equal((await client.query('SELECT executed_at FROM agent_actions WHERE id = $1', [action])).rows[0].executed_at, null);

  assert.equal((await make(OWNER, EMPLOYEE)).status, 201, 'its owner always may');
  await setAccess({ preset: 'private', allowed_user_ids: [CREATOR] });
  assert.equal((await make(CREATOR, EMPLOYEE)).status, 201, 'a person named on the Access page');
  assert.ok((await nested(CREATOR)).result.plan_id);
  await setAccess(null);
  assert.equal((await make(MEMBER, EMPLOYEE)).status, 201, 'an agent for the whole workspace');
});

// ─── Guests and connected tools ──────────────────────────────────────────────

legacyTest('a guest cannot create or approve a plan with a connected step', async (t) => {
  const calls = stubProvider(t);
  const guest = appAs(GUEST);
  const refused = await post(guest, '/api/agent-plans', { title: 'Guest', steps: [READ_STEP], agent_employee_id: EMPLOYEE });
  assert.equal(refused.status, 403, await refused.text());
  await assert.rejects(createPlanRow({ org_id: ORG, user_id: GUEST, title: 'Guest', steps: [READ_STEP] }));
  const stored = await client.query('SELECT count(*)::int AS n FROM agent_plans WHERE org_id = $1 AND user_id = $2', [ORG, GUEST]);
  assert.equal(stored.rows[0].n, 0);

  // Guests keep native plans.
  assert.equal((await post(guest, '/api/agent-plans', { title: 'Guest native', steps: [NATIVE_STEP] })).status, 201);

  const existing = await insertPlanRow(GUEST, [READ_STEP], 'draft', null);
  assert.equal((await post(guest, `/api/agent-plans/${existing}/approve`)).status, 403);
  assert.equal((await client.query('SELECT status FROM agent_plans WHERE id = $1', [existing])).rows[0].status, 'draft');
  assert.equal(calls.length, 0);

  // A member's connected plan is created and approved as before.
  const member = appAs(MEMBER);
  const created = await post(member, '/api/agent-plans', { title: 'Member', steps: [READ_STEP], agent_employee_id: EMPLOYEE });
  const createdText = await created.text();
  assert.equal(created.status, 201, createdText);
  const memberPlan = JSON.parse(createdText).id;
  assert.equal((await post(member, `/api/agent-plans/${memberPlan}/approve`)).status, 200);
});

legacyTest('a guest-owned plan step calling a connected tool fails without calling the provider', async (t) => {
  const calls = stubProvider(t);
  const planId = await insertPlanRow(GUEST, [READ_STEP], 'approved', null);
  await handlePlanExecutor({ id: randomUUID(), name: 'plan-executor', data: { planId, orgId: ORG, userId: GUEST }, attempts: 1 } as any);
  const plan = await client.query('SELECT status, steps FROM agent_plans WHERE id = $1', [planId]);
  assert.equal(calls.length, 0);
  assert.equal(plan.rows[0].steps[0].status, 'failed', JSON.stringify(plan.rows[0]));
  assert.notEqual(plan.rows[0].status, 'completed');
  const actions = await client.query('SELECT count(*)::int AS n FROM agent_actions WHERE plan_id = $1', [planId]);
  assert.equal(actions.rows[0].n, 0);

  // The same plan owned by a member reads through the provider.
  const memberPlan = await insertPlanRow(MEMBER, [READ_STEP], 'approved');
  await handlePlanExecutor({ id: randomUUID(), name: 'plan-executor', data: { planId: memberPlan, orgId: ORG, userId: MEMBER }, attempts: 1 } as any);
  assert.deepEqual(calls, [READ_TOOL]);
  assert.equal((await client.query('SELECT status FROM agent_plans WHERE id = $1', [memberPlan])).rows[0].status, 'completed');
});

legacyTest('a guest-requested connected read or write is refused before the provider and settles failed', async (t) => {
  const calls = stubProvider(t);
  const read = await executeToolCall(MCP_READ, { id: 'c-1' }, ORG, GUEST, undefined, EMPLOYEE);
  assert.ok(read.result && typeof read.result === 'object' && 'error' in read.result, JSON.stringify(read.result));

  const write = await executeActionDirect(MCP_WRITE, { id: 'c-1' }, ORG, GUEST, null, 'auto', { agentEmployeeId: EMPLOYEE, source: 'runner' });
  assert.equal(write.success, false);
  assert.equal(calls.length, 0, 'nothing is sent to the provider');
  const row = await client.query('SELECT approval_status, executed_at, error FROM agent_actions WHERE id = $1', [write.actionId]);
  assert.equal(row.rows[0].approval_status, 'approved');
  assert.ok(row.rows[0].executed_at, 'the refused action is settled');
  assert.ok(row.rows[0].error, 'the refused action carries its error');

  // A member's read and write behave as before.
  const memberRead = await executeToolCall(MCP_READ, { id: 'c-1' }, ORG, MEMBER, undefined, EMPLOYEE);
  assert.ok(!(memberRead.result && typeof memberRead.result === 'object' && 'error' in memberRead.result), JSON.stringify(memberRead.result));
  const memberWrite = await executeActionDirect(MCP_WRITE, { id: 'c-1' }, ORG, MEMBER, null, 'auto', { agentEmployeeId: EMPLOYEE, source: 'runner' });
  assert.equal(memberWrite.success, true, JSON.stringify(memberWrite));
  assert.deepEqual(calls, [READ_TOOL, WRITE_TOOL]);
});

legacyTest('a connected tool is used through an agent it is given to, and by nobody without one', async (t) => {
  const calls = stubProvider(t);
  for (const person of [MEMBER, OWNER]) {
    const [read, unknown] = [await executeToolCall(MCP_READ, { id: 'c-1' }, ORG, person), await executeToolCall(MCP_READ.replace(SLUG, 'none'), { id: 'c-1' }, ORG, person)];
    assert.deepEqual(read.result, { error: `MCP connection '${SLUG}' is unavailable`, code: 'MCP_TOOL_UNAVAILABLE' });
    assert.deepEqual(unknown.result, { error: "MCP connection 'none' is unavailable", code: 'MCP_TOOL_UNAVAILABLE' });
    const write = await executeActionDirect(MCP_WRITE, { id: 'c-1' }, ORG, person, null, 'auto', { source: 'runner' });
    assert.equal(write.success, false, JSON.stringify(write));
  }
  const planId = await insertPlanRow(MEMBER, [READ_STEP], 'approved', null);
  await runPlan(planId, MEMBER);
  const run = await planRow(planId);
  assert.equal(run.steps[0].status, 'failed', JSON.stringify(run));
  // An action that was waiting from before, without an agent: approving it sends nothing, and it can still be declined.
  const waiting = randomUUID();
  await client.query(`INSERT INTO agent_actions (id, org_id, user_id, action, params, approval_tier, approval_status, mcp_connection_id)
     VALUES ($1, $2, $3, $4, '{"id":"c-9"}'::jsonb, 'quick', 'pending', $5)`, [waiting, ORG, MEMBER, MCP_WRITE, CONNECTION]);
  const stateOf = async () => (await client.query('SELECT approval_status, error FROM agent_actions WHERE id = $1', [waiting])).rows[0];
  await post(appAs(MEMBER), `/api/agent/actions/${waiting}/approve`);
  assert.deepEqual(await stateOf(), { approval_status: 'pending', error: `MCP connection '${SLUG}' is unavailable` });
  await post(appAs(MEMBER), `/api/agent/actions/${waiting}/reject`);
  assert.equal((await stateOf()).approval_status, 'rejected');
  assert.deepEqual(calls, [], 'nothing is sent to the provider');

  await executeToolCall(MCP_READ, { id: 'c-1' }, ORG, MEMBER, undefined, EMPLOYEE);
  assert.deepEqual(calls, [READ_TOOL]);
});

legacyTest('a guest cannot approve a connected action and admin approval still cannot execute for a guest', async (t) => {
  const calls = stubProvider(t);
  const insertPending = async (userId: string) => {
    const id = randomUUID();
    await client.query(
      `INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, action, params, approval_tier, approval_status, mcp_connection_id)
       VALUES ($1, $2, $3, $4, $5, '{"id":"c-9"}'::jsonb, 'quick', 'pending', $6)`,
      [id, ORG, userId, EMPLOYEE, MCP_WRITE, CONNECTION],
    );
    return id;
  };
  const guestAction = await insertPending(GUEST);
  const refused = await post(appAs(GUEST), `/api/agent/actions/${guestAction}/approve`);
  assert.equal(refused.status, 404, await refused.text());
  assert.deepEqual((await client.query('SELECT approval_status, executed_at, error FROM agent_actions WHERE id = $1', [guestAction])).rows,
    [{ approval_status: 'pending', executed_at: null, error: null }]);
  assert.equal(calls.length, 0);

  await post(appAs(ADMIN), `/api/agent/actions/${guestAction}/approve`);
  const row = await client.query('SELECT approval_status, executed_at, error FROM agent_actions WHERE id = $1', [guestAction]);
  assert.equal(calls.length, 0);
  assert.equal(row.rows[0].approval_status, 'approved', JSON.stringify(row.rows[0]));
  assert.ok(row.rows[0].executed_at, 'settled, not reopened');
  assert.ok(row.rows[0].error);

  const memberAction = await insertPending(MEMBER);
  const approved = await post(appAs(MEMBER), `/api/agent/actions/${memberAction}/approve`);
  assert.equal(approved.status, 200, await approved.text());
  assert.deepEqual(calls, [WRITE_TOOL]);
});

function fakeCapabilityService(cutover: boolean) {
  const counter = { calls: 0 };
  const result = { provider: { provider_kind: 'mcp', requested_provider_key: SLUG }, operation_name: WRITE_TOOL, provider_call_attempted: true, provider_succeeded: true, legacy_output: {}, duration_ms: 1 } as any;
  const count = async () => { counter.calls += 1; return result; };
  const service = new CapabilityService({ discover: async () => { throw new Error('unused'); }, invoke: count }, { invoke: count }, () => cutover);
  const invoke = (orgId: string, userId: string, legacyActionId?: string) => service.invoke({
    org_id: orgId, actor: { user_id: userId }, provider: { provider_kind: 'mcp', connection_slug: SLUG, operation_name: WRITE_TOOL }, input: {},
  }, legacyActionId ? { legacy_action_id: legacyActionId } : {});
  return { counter, invoke };
}

dbTest('connected tools are available to workspace members in either execution mode', async () => {
  for (const cutover of [false, true]) {
    const { counter, invoke } = fakeCapabilityService(cutover);
    assert.equal((await invoke(ORG, GUEST)).provider_call_attempted, false);
    assert.equal(counter.calls, 0, `guest refused (cutover=${cutover})`);
    // The same person is a member of another workspace, where the call proceeds.
    await invoke(OTHER_ORG, GUEST);
    await invoke(ORG, MEMBER);
    assert.equal(counter.calls, 2, `members proceed (cutover=${cutover})`);
  }
});

legacyTest('a connected plan step refused at execution stops the plan instead of completing the step', async (t) => {
  const calls = stubProvider(t);
  const discover = mcpClientManager.getCachedToolDiscovery;
  // The plan's creator becomes a guest after the run starts.
  mcpClientManager.getCachedToolDiscovery = async (...args) => {
    await client.query("UPDATE org_members SET role = 'guest' WHERE org_id = $1 AND user_id = $2", [ORG, CREATOR]);
    return discover(...args);
  };
  t.after(() => client.query("UPDATE org_members SET role = 'member' WHERE org_id = $1 AND user_id = $2", [ORG, CREATOR]));
  const planId = await insertPlanRow(CREATOR, [READ_STEP], 'approved');
  await handlePlanExecutor({ id: randomUUID(), name: 'plan-executor', data: { planId, orgId: ORG, userId: CREATOR }, attempts: 1 } as any);
  const plan = await client.query('SELECT status, steps FROM agent_plans WHERE id = $1', [planId]);
  assert.equal((await client.query('SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2', [ORG, CREATOR])).rows[0].role, 'guest', 'the role changed during the run');
  assert.equal(calls.length, 0);
  assert.notEqual(plan.rows[0].steps[0].status, 'completed', JSON.stringify(plan.rows[0]));
  assert.equal(plan.rows[0].status, 'paused');
});

dbTest('a connected call is made for the requester of its action row', async () => {
  const { counter, invoke } = fakeCapabilityService(false);
  const captureRow = async (userId: string, sourceUserId: string) => {
    const id = randomUUID();
    await client.query(`INSERT INTO agent_actions (id, org_id, user_id, action, params, approval_tier, approval_status, source)
       VALUES ($1, $2, $3, $4, $5::jsonb, 'quick', 'approved', 'defty_capture')`,
    [id, ORG, userId, MCP_WRITE, JSON.stringify({ source_user_id: sourceUserId })]);
    return id;
  };
  const guestRequested = await captureRow(MEMBER, GUEST);
  assert.equal((await invoke(ORG, MEMBER, guestRequested)).provider_call_attempted, false);
  assert.equal(counter.calls, 0);
  const row = await client.query('SELECT executed_at, error FROM agent_actions WHERE id = $1', [guestRequested]);
  assert.ok(row.rows[0].executed_at && row.rows[0].error);
  await invoke(ORG, GUEST, await captureRow(GUEST, MEMBER));
  assert.equal(counter.calls, 1);
});

async function insertPaused(t: TestContext, userId: string, steps: unknown[], employeeId: string | null = null, currentStep = 0) {
  const id = randomUUID();
  await client.query(
    `INSERT INTO agent_plans (id, org_id, user_id, agent_employee_id, title, steps, status, current_step, context)
     VALUES ($1, $2, $3, $4, 'Paused plan', $5::jsonb, 'paused', $6, '{"created_via":"api"}'::jsonb)`,
    [id, ORG, userId, employeeId, JSON.stringify(steps), currentStep],
  );
  t.after(async () => {
    await client.query("DELETE FROM job_queue WHERE org_id = $1 AND name = 'plan-executor' AND data->>'planId' = $2", [ORG, id]);
    await client.query('DELETE FROM agent_plans WHERE org_id = $1 AND id = $2', [ORG, id]);
  });
  return id;
}

dbTest('resuming a paused plan enforces the same step rules as approving it', async (t) => {
  t.after(() => client.query("UPDATE org_members SET role = 'member' WHERE org_id = $1 AND user_id = $2", [ORG, CREATOR]));

  // Legacy retired step: resume returns the same refusal as approval, keeps paused state, and adds no job.
  const retiredPlanId = await insertPaused(t, MEMBER, [{
    id: 'canvas',
    description: 'Update canvas',
    tool: 'write_canvas',
    params: { space_name: 'general', content: 'Draft' },
    status: 'waiting_approval',
  }]);
  const retiredApprove = await post(appAs(MEMBER), `/api/agent-plans/${retiredPlanId}/approve`);
  const retiredResume = await post(appAs(MEMBER), `/api/agent-plans/${retiredPlanId}/resume`);
  assert.equal(retiredApprove.status, 400);
  assert.equal(retiredResume.status, retiredApprove.status);
  const retiredApproveBody = await retiredApprove.json();
  assert.deepEqual(retiredApproveBody, { error: WRITE_CANVAS_RETIRED_ERROR, code: 'TOOL_RETIRED' });
  assert.deepEqual(await retiredResume.json(), retiredApproveBody);
  const retiredStored = await planRow(retiredPlanId);
  assert.equal(retiredStored.status, 'paused');
  assert.equal(retiredStored.steps[0].status, 'waiting_approval');
  assert.equal(retiredStored.steps[0].approved_by_user_id, undefined);
  assert.deepEqual(await executorJobUserIds(retiredPlanId), []);

  // Connected step after a guest transition: both creator and admin get the same refusal as approval.
  const guestConnectedPlanId = await insertPaused(t, CREATOR, [{ ...READ_STEP, status: 'waiting_approval' }]);
  await client.query("UPDATE org_members SET role = 'guest' WHERE org_id = $1 AND user_id = $2", [ORG, CREATOR]);
  const guestApprove = await post(appAs(CREATOR), `/api/agent-plans/${guestConnectedPlanId}/approve`);
  const guestResume = await post(appAs(CREATOR), `/api/agent-plans/${guestConnectedPlanId}/resume`);
  const adminResume = await post(appAs(ADMIN), `/api/agent-plans/${guestConnectedPlanId}/resume`);
  assert.equal(guestApprove.status, 403);
  assert.equal(guestResume.status, guestApprove.status);
  assert.equal(adminResume.status, guestApprove.status);
  const guestApproveBody = await guestApprove.json();
  assert.deepEqual(guestApproveBody, { error: CONNECTED_TOOL_UNAVAILABLE_ERROR, code: 'FORBIDDEN' });
  assert.deepEqual(await guestResume.json(), guestApproveBody);
  assert.deepEqual(await adminResume.json(), guestApproveBody);
  const guestStored = await planRow(guestConnectedPlanId);
  assert.equal(guestStored.status, 'paused');
  assert.equal(guestStored.steps[0].status, 'waiting_approval');
  assert.equal(guestStored.steps[0].approved_by_user_id, undefined);
  assert.deepEqual(await executorJobUserIds(guestConnectedPlanId), []);
});

dbTest('resuming a personal employee plan checks stamped work proof in the same transaction before enqueue', async (t) => {
  const personalEmployeeId = `d0-emp-personal-${s}`;
  await client.query(
    `INSERT INTO agent_employees
      (id, org_id, user_id, name, slug, role, runtime_kind, system_prompt, mcp_connection_ids,
       disabled_tools, trust_level, max_daily_actions, daily_action_count, created_by,
       is_active, is_deleted, is_byoa)
     VALUES ($1, $2, $3, $1, $1, 'custom', 'codex', 'test', '{}'::text[], '{}'::text[], 'standard',
       500, 0, $3, true, false, true)`,
    [personalEmployeeId, ORG, OWNER],
  );
  t.after(() => client.query('DELETE FROM agent_employees WHERE org_id = $1 AND id = $2', [ORG, personalEmployeeId]));
  const insertPersonalPaused = (steps: unknown[], currentStep = 0) =>
    insertPaused(t, OWNER, steps, personalEmployeeId, currentStep);

  // 1. An empty edited step list passes binding but lacks valid work proof: refuse, stay paused, and add no job.
  const emptyPlanId = await insertPersonalPaused([{ ...NATIVE_STEP, status: 'pending', approved_by_user_id: OWNER }]);
  assert.equal((await put(appAs(OWNER), `/api/agent-plans/${emptyPlanId}`, { steps: [] })).status, 200);
  const emptyResume = await post(appAs(OWNER), `/api/agent-plans/${emptyPlanId}/resume`);
  assert.equal(emptyResume.status, 403);
  assert.deepEqual(await emptyResume.json(), { error: PERSONAL_AGENT_REFUSAL, code: 'FORBIDDEN' });
  const emptyStored = await planRow(emptyPlanId);
  assert.equal(emptyStored.status, 'paused');
  assert.deepEqual(emptyStored.steps, []);
  assert.deepEqual(await executorJobUserIds(emptyPlanId), []);

  // 2. If personal ownership ends before the locked resume check runs, status and step stamps roll back with no job.
  const rollbackPlanId = await insertPersonalPaused([{ ...NATIVE_STEP, status: 'waiting_approval' }]);
  const waitLimitMs = 10_000;
  const holder = new pg.Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 3000,
    lock_timeout: 5000,
    statement_timeout: waitLimitMs,
  });
  await holder.connect();
  const within = async <T>(work: Promise<T>, label: string): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${label} timed out after ${waitLimitMs} ms`)), waitLimitMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  let pendingResume: Promise<Response> | undefined;
  let rollbackResume!: Response;
  try {
    await holder.query('BEGIN');
    const { rows: [pidRow] } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await holder.query('SELECT id FROM agent_plans WHERE org_id = $1 AND id = $2 FOR UPDATE', [ORG, rollbackPlanId]);
    await holder.query(
      `UPDATE agent_employees SET heartbeat_overrides = '{"owner_left":"true"}'::jsonb WHERE org_id = $1 AND id = $2`,
      [ORG, personalEmployeeId],
    );
    pendingResume = Promise.resolve(post(appAs(OWNER), `/api/agent-plans/${rollbackPlanId}/resume`));
    pendingResume.catch(() => undefined);

    let blocked = false;
    for (let attempt = 0; attempt < 200 && !blocked; attempt += 1) {
      const { rows: [row] } = await client.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
        [pidRow!.pid],
      );
      blocked = (row?.n ?? 0) > 0;
      if (!blocked) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(blocked, 'resume did not wait on the plan row lock');
    await holder.query('COMMIT');
    rollbackResume = await within(pendingResume, 'resume after ownership loss');
  } catch (err) {
    await holder.query('ROLLBACK').catch(() => undefined);
    if (pendingResume) await within(pendingResume.catch(() => undefined), 'resume cleanup').catch(() => undefined);
    throw err;
  } finally {
    await holder.end().catch(() => undefined);
    await client.query(`UPDATE agent_employees SET heartbeat_overrides = '{}'::jsonb WHERE org_id = $1 AND id = $2`, [ORG, personalEmployeeId]);
  }
  assert.equal(rollbackResume.status, 403);
  assert.deepEqual(await rollbackResume.json(), { error: PERSONAL_AGENT_REFUSAL, code: 'FORBIDDEN' });
  const rollbackStored = await planRow(rollbackPlanId);
  assert.equal(rollbackStored.status, 'paused');
  assert.equal(rollbackStored.steps[0].status, 'waiting_approval');
  assert.equal(rollbackStored.steps[0].approved_by_user_id, undefined);
  assert.deepEqual(await executorJobUserIds(rollbackPlanId), []);

  // 3. An owner's newly added pending step has no prior stamp until resume stamps it, then succeeds and runs.
  const addedWorkPlanId = await insertPersonalPaused(
    [{ ...NATIVE_STEP, status: 'completed', approved_by_user_id: OWNER, result: [] }],
    1,
  );
  const addedStep = { id: 'added', description: 'List projects again', tool: 'list_projects', params: {} };
  assert.equal((await put(appAs(OWNER), `/api/agent-plans/${addedWorkPlanId}`, { steps: [NATIVE_STEP, addedStep] })).status, 200);
  const beforeResume = await planRow(addedWorkPlanId);
  assert.equal(beforeResume.steps.length, 2);
  assert.equal(beforeResume.steps[0].approved_by_user_id, OWNER);
  assert.equal(beforeResume.steps[1].status, 'pending');
  assert.equal(beforeResume.steps[1].approved_by_user_id, undefined);

  const resumed = await post(appAs(OWNER), `/api/agent-plans/${addedWorkPlanId}/resume`);
  assert.equal(resumed.status, 200, await resumed.clone().text());
  const afterResume = await planRow(addedWorkPlanId);
  assert.equal(afterResume.status, 'approved');
  assert.equal(afterResume.steps[0].approved_by_user_id, OWNER);
  assert.equal(afterResume.steps[1].status, 'pending');
  assert.equal(afterResume.steps[1].approved_by_user_id, OWNER);
  assert.deepEqual(await executorJobUserIds(addedWorkPlanId), [OWNER]);

  await runPlan(addedWorkPlanId, OWNER);
  const completed = await planRow(addedWorkPlanId);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.steps[1].status, 'completed');
  assert.ok(Array.isArray(completed.steps[1].result));
});

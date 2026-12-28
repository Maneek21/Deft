/**
 * Plan-worker identity regressions for Defty's canonical soft-hidden employee.
 *
 * Run only against a disposable DB:
 *   pnpm --filter @deft/api exec tsx --test test/agent-plan-defty-worker-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { mcpClientManager, type MCPToolDiscovery } from '@deft/mcp';
import { Hono } from 'hono';
import pg from 'pg';

import { closeDb } from '../src/lib/db.js';
import { executeActionDirect } from '../src/lib/agent-actions.js';
import { ensureDeftyEmployee } from '../src/lib/ensure-defty-membership.js';
import { createPlanRow, PLAN_GAVE_UP_ERROR } from '../src/lib/agent-plans.js';
import { cleanupStaleJobs, failJob } from '../src/lib/queues.js';
import {
  createModuleRecord,
  humanModuleActor,
  installBundledModule,
  updateModuleInstallation,
} from '../src/lib/module-service.js';
import { agentRoutes } from '../src/routes/agent.js';
import { agentPlanRoutes } from '../src/routes/agent-plans.js';
import { CONNECTED_TOOL_UNAVAILABLE_ERROR, workspaceConnectedCallAccess } from '../src/lib/connected-tool-access.js';
import { FAIL_APPROVAL_FINAL_MARKER, FORCED_FINAL_FAILURE_ERROR, TEST_FAILURE_SWITCHES_SETTING } from '../src/lib/test-failure-switches.js';
import { WIKI_PAGE_CHANGED_ERROR } from '../src/lib/wiki-proposal-target.js';
import { handlePlanExecutor } from '../src/workers/handlers/plan-executor.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const databaseUrl = safeTestDatabaseUrl();
const canRun = Boolean(databaseUrl);
const suffix = randomUUID();
const orgId = randomUUID();
const otherOrgId = randomUUID();
const ownerId = randomUUID();
const inactiveUserId = randomUUID();
const forgedUserId = randomUUID();
const crossOrgUserId = randomUUID();
const inactiveEmployeeId = randomUUID();
const forgedEmployeeId = randomUUID();
const crossOrgEmployeeId = randomUUID();
const projectId = randomUUID();
const projectName = `Defty plan project ${suffix}`;
const planIds: string[] = [];

let client: pg.Client;

const app = new Hono();
app.use('*', async (c, next) => {
  c.set('user', {
    id: ownerId,
    org_id: orgId,
    email: `defty-plan-owner-${suffix}@example.test`,
    role: 'owner',
  } as any);
  await next();
});
app.route('/api/agent', agentRoutes);
app.route('/api/agent-plans', agentPlanRoutes);

function dependencySteps(label: string) {
  return [
    {
      id: 'create-followup',
      description: 'Create a follow-up task',
      tool: 'create_task',
      params: { title: label, project_name: projectName },
    },
    {
      id: 'inspect-followup',
      description: 'Inspect the created follow-up task',
      tool: 'get_task_detail',
      params: { task_identifier: '$step.create-followup.result.task_id' },
      depends_on: ['create-followup'],
    },
  ];
}

async function planAction(planId: string) {
  const result = await client.query<{
    id: string;
    approval_status: string;
    executed_at: Date | null;
    runtime_request_key: string | null;
  }>(
    `SELECT id, approval_status, executed_at, runtime_request_key
       FROM agent_actions
      WHERE org_id = $1 AND plan_id = $2 AND plan_step_id = 'create-followup'
      ORDER BY created_at`,
    [orgId, planId],
  );
  return result.rows;
}

async function resumePlan(planId: string): Promise<void> {
  const response = await app.request(`/api/agent-plans/${planId}/resume`, { method: 'POST' });
  assert.equal(response.status, 200, await response.text());
}

async function createApprovedPlan(
  agentEmployeeId: string,
  steps = [{
    id: 'list-projects',
    description: 'List visible projects',
    tool: 'list_projects',
    params: {},
  }],
  options?: { failFast?: boolean },
): Promise<string> {
  const plan = await createPlanRow({
    org_id: orgId,
    user_id: ownerId,
    agent_employee_id: agentEmployeeId,
    title: `Defty worker boundary ${suffix}`,
    steps,
    fail_fast: options?.failFast ?? true,
  });
  planIds.push(plan.plan_id);
  await client.query("UPDATE agent_plans SET status = 'approved' WHERE id = $1", [plan.plan_id]);
  return plan.plan_id;
}

function planJob(planId: string) {
  return {
    id: randomUUID(),
    name: 'plan-executor',
    data: { planId, orgId, userId: ownerId },
    attempts: 1,
  };
}

before(async () => {
  if (!canRun) return;
  client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  await client.query(
    `INSERT INTO orgs (id, name, slug)
     VALUES ($1, 'Defty plan boundary', $2), ($3, 'Other plan boundary', $4)`,
    [orgId, `defty-plan-${suffix}`, otherOrgId, `defty-plan-other-${suffix}`],
  );
  const userIds = [ownerId, inactiveUserId, forgedUserId, crossOrgUserId];
  for (const [index, userId] of userIds.entries()) {
    await client.query(
      `INSERT INTO users (id, email, name, kind, is_agent, email_verified)
       VALUES ($1, $2, $3, $4, $5, true)`,
      [
        userId,
        `defty-plan-${index}-${suffix}@example.test`,
        `Defty plan user ${index}`,
        index === 0 ? 'human' : 'agent',
        index !== 0,
      ],
    );
  }
  await client.query(
    'INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, $3, $4, $5)',
    [projectId, orgId, projectName, `DP${suffix.slice(0, 5)}`.toUpperCase(), ownerId],
  );
  await client.query(
    `INSERT INTO org_members (id, org_id, user_id, role, is_active)
     VALUES
       ($1, $2, $3, 'owner', true),
       ($4, $2, $5, 'member', true),
       ($6, $2, $7, 'member', true),
       ($8, $9, $10, 'member', true)`,
    [
      randomUUID(), orgId, ownerId,
      randomUUID(), inactiveUserId,
      randomUUID(), forgedUserId,
      randomUUID(), otherOrgId, crossOrgUserId,
    ],
  );
  await client.query(
    `INSERT INTO agent_employees
      (id, org_id, user_id, name, slug, role, system_prompt, runtime_kind,
       trust_level, max_daily_actions, created_by, is_active, is_deleted, is_byoa)
     VALUES
       ($1, $2, $3, 'Inactive employee', $4, 'custom', 'inactive',
        'custom_mcp', 'standard', 50, $5, false, false, true),
       ($6, $2, $7, 'Forged Defty runtime', $8, 'custom', 'forged',
        'defty_system', 'standard', 50, $5, true, true, true),
       ($9, $10, $11, 'Cross-org employee', $12, 'custom', 'cross org',
        'custom_mcp', 'standard', 50, $11, true, false, true)`,
    [
      inactiveEmployeeId, orgId, inactiveUserId, `inactive-${suffix}`, ownerId,
      forgedEmployeeId, forgedUserId, `forged-${suffix}`,
      crossOrgEmployeeId, otherOrgId, crossOrgUserId, `cross-org-${suffix}`,
    ],
  );
});

after(async () => {
  if (!client) {
    await closeDb();
    return;
  }
  try {
    if (planIds.length > 0) {
      await client.query('DELETE FROM agent_plans WHERE id = ANY($1::text[])', [planIds]);
    }
    await client.query('DELETE FROM action_receipts WHERE org_id = $1', [orgId]);
    await client.query('DELETE FROM notifications WHERE org_id = $1', [orgId]);
    await client.query('DELETE FROM attention_items WHERE org_id = $1', [orgId]);
    await client.query('DELETE FROM job_queue WHERE org_id = $1', [orgId]);
    await client.query('DELETE FROM module_mutation_receipts WHERE org_id = $1', [orgId]);
    await client.query('DELETE FROM agent_action_approvers WHERE org_id = $1', [orgId]);
    await client.query('DELETE FROM agent_actions WHERE org_id = $1', [orgId]);
    await client.query('DELETE FROM module_records WHERE org_id = $1', [orgId]);
    await client.query('DELETE FROM module_versions WHERE org_id = $1', [orgId]);
    await client.query('DELETE FROM module_installations WHERE org_id = $1', [orgId]);
    await client.query('DELETE FROM task_activity WHERE org_id = $1', [orgId]);
    await client.query('DELETE FROM task_comments WHERE org_id = $1', [orgId]);
    await client.query(
      `DELETE FROM task_relationships
        WHERE source_task_id IN (SELECT id FROM tasks WHERE org_id = $1)
           OR target_task_id IN (SELECT id FROM tasks WHERE org_id = $1)`,
      [orgId],
    );
    await client.query(
      'DELETE FROM task_labels WHERE task_id IN (SELECT id FROM tasks WHERE org_id = $1)',
      [orgId],
    );
    await client.query('DELETE FROM audit_log WHERE org_id = $1', [orgId]);
    await client.query('DELETE FROM wiki_ops_log WHERE org_id = $1', [orgId]);
    await client.query('DELETE FROM wiki_page_versions WHERE page_id IN (SELECT id FROM wiki_pages WHERE org_id = $1)', [orgId]);
    await client.query('DELETE FROM wiki_pages WHERE org_id = $1', [orgId]);
    await client.query('DELETE FROM tasks WHERE org_id = $1', [orgId]);
    await client.query('DELETE FROM projects WHERE org_id = $1', [orgId]);
    await client.query('DELETE FROM mcp_connections WHERE org_id = $1', [orgId]);
    await client.query('DELETE FROM agent_employees WHERE org_id = ANY($1::text[])', [[orgId, otherOrgId]]);
    await client.query('DELETE FROM org_members WHERE org_id = ANY($1::text[])', [[orgId, otherOrgId]]);
    await client.query('DELETE FROM orgs WHERE id = ANY($1::text[])', [[orgId, otherOrgId]]);
    await client.query(
      'DELETE FROM users WHERE id = ANY($1::text[])',
      [[ownerId, inactiveUserId, forgedUserId, crossOrgUserId]],
    );
  } finally {
    await client.end();
    await closeDb();
  }
});

test('plan worker executes a native read for canonical soft-hidden Defty', { skip: !canRun }, async () => {
  const defty = await ensureDeftyEmployee(orgId);
  const planId = await createApprovedPlan(defty.employeeId);

  await assert.doesNotReject(handlePlanExecutor(planJob(planId)));

  const result = await client.query<{ status: string; current_step: number; steps: Array<{ status: string; result: unknown }> }>(
    'SELECT status, current_step, steps FROM agent_plans WHERE id = $1',
    [planId],
  );
  assert.equal(result.rows[0]?.status, 'completed');
  assert.equal(result.rows[0]?.current_step, 1);
  assert.equal(result.rows[0]?.steps[0]?.status, 'completed');
  const projects = result.rows[0]?.steps[0]?.result as Array<{ id: string }>;
  assert.deepEqual(projects.map((project) => project.id), [projectId]);
});

test('plan worker still denies inactive, noncanonical deleted, and cross-org employees', { skip: !canRun }, async () => {
  for (const employeeId of [inactiveEmployeeId, forgedEmployeeId, crossOrgEmployeeId]) {
    await assert.rejects(createApprovedPlan(employeeId), /Agent employee is not available/);
    // Reproduce a stored binding from before the employee became unavailable.
    const planId = await createApprovedPlan((await ensureDeftyEmployee(orgId)).employeeId);
    await client.query('UPDATE agent_plans SET agent_employee_id = $1 WHERE id = $2', [employeeId, planId]);
    await handlePlanExecutor(planJob(planId));
    const result = await client.query<{ status: string; error: string | null; step: string }>(
      "SELECT status, error, steps->0->>'status' AS step FROM agent_plans WHERE id = $1",
      [planId],
    );
    assert.deepEqual(result.rows[0], { status: 'paused', error: 'Agent employee is not available', step: 'pending' });
  }
});

test('conservative dependency writes pause with one actionable approval proposal', { skip: !canRun }, async () => {
  const defty = await ensureDeftyEmployee(orgId);
  const taskTitle = `Follow up ${suffix}`;
  const planId = await createApprovedPlan(defty.employeeId, dependencySteps(taskTitle));

  await Promise.all([
    handlePlanExecutor(planJob(planId)),
    handlePlanExecutor(planJob(planId)),
  ]);

  const plan = await client.query<{ status: string; current_step: number; steps: Array<{ status: string }> }>(
    'SELECT status, current_step, steps FROM agent_plans WHERE id = $1',
    [planId],
  );
  assert.equal(plan.rows[0]?.status, 'paused');
  assert.equal(plan.rows[0]?.current_step, 0);
  assert.equal(plan.rows[0]?.steps[0]?.status, 'waiting_approval');

  const actions = await planAction(planId);
  assert.equal(actions.length, 1, 'the paused plan step must create exactly one reviewable action');
  assert.equal(actions[0]?.approval_status, 'pending');
  assert.equal(actions[0]?.executed_at, null);
  assert.match(actions[0]?.runtime_request_key ?? '', /^plan-step:/);

  await resumePlan(planId);
  await Promise.all([
    handlePlanExecutor(planJob(planId)),
    handlePlanExecutor(planJob(planId)),
  ]);
  assert.equal((await planAction(planId)).length, 1, 'manual resume and concurrent workers reuse the pending action');

  const tasks = await client.query<{ count: string }>(
    'SELECT count(*) FROM tasks WHERE org_id = $1 AND title = $2',
    [orgId, taskTitle],
  );
  assert.equal(tasks.rows[0]?.count, '0', 'the dependency write must not execute before approval');
});

test('human route approval and manual resume continue the same plan without duplicating the write', { skip: !canRun }, async () => {
  const defty = await ensureDeftyEmployee(orgId);
  const taskTitle = `Approved follow up ${suffix}`;
  const planId = await createApprovedPlan(defty.employeeId, dependencySteps(taskTitle));
  await handlePlanExecutor(planJob(planId));
  const [action] = await planAction(planId);
  assert.ok(action);

  const approval = await app.request(`/api/agent/actions/${action.id}/approve`, { method: 'POST' });
  assert.equal(approval.status, 200, await approval.text());
  await resumePlan(planId);
  await Promise.all([
    handlePlanExecutor(planJob(planId)),
    handlePlanExecutor(planJob(planId)),
  ]);

  const plan = await client.query<{ status: string; current_step: number; steps: Array<{ status: string }> }>(
    'SELECT status, current_step, steps FROM agent_plans WHERE id = $1',
    [planId],
  );
  assert.equal(plan.rows[0]?.status, 'completed');
  assert.equal(plan.rows[0]?.current_step, 2);
  assert.deepEqual(plan.rows[0]?.steps.map((step) => step.status), ['completed', 'completed']);
  assert.equal((await planAction(planId)).length, 1);
  const tasks = await client.query<{ count: string }>(
    'SELECT count(*) FROM tasks WHERE org_id = $1 AND title = $2',
    [orgId, taskTitle],
  );
  assert.equal(tasks.rows[0]?.count, '1');
});

test('completed module update replay rechecks access without rejecting its consumed revision', { skip: !canRun }, async () => {
  const defty = await ensureDeftyEmployee(orgId);
  const owner = humanModuleActor({ orgId, userId: ownerId, role: 'owner', source: 'rest' });
  const installed = await installBundledModule(owner, 'contacts');
  const configured = await updateModuleInstallation(owner, 'contacts', { agent_access: 'write' });
  const created = await createModuleRecord(owner, {
    module_id: installed.module_id,
    collection_key: 'contacts',
    data: { name: `Plan replay contact ${suffix}`, status: 'lead' },
    expected_manifest_digest: configured.manifest_digest,
    idempotency_key: `plan-replay-create-${suffix}`,
  });
  assert.ok(created.record);
  const planId = await createApprovedPlan(defty.employeeId, [
    {
      id: 'update-contact',
      description: 'Update a contact after review',
      tool: 'module_record_update',
      params: {
        record_id: created.record.id,
        patch: { status: 'active' },
        expected_revision: created.record.revision,
        expected_manifest_digest: configured.manifest_digest,
        idempotency_key: `plan-replay-update-${suffix}`,
      },
    },
    {
      id: 'inspect-projects',
      description: 'Continue after the reviewed update',
      tool: 'list_projects',
      params: {},
      depends_on: ['update-contact'],
    },
  ]);

  await handlePlanExecutor(planJob(planId));
  const paused = await client.query<{ status: string; error: string | null; steps: Array<{ status: string; error?: string }> }>(
    'SELECT status, error, steps FROM agent_plans WHERE id = $1',
    [planId],
  );
  assert.equal(paused.rows[0]?.status, 'paused', JSON.stringify(paused.rows[0]));
  const actionResult = await client.query<{ id: string; action: string; plan_step_id: string | null }>(
    `SELECT id, action, plan_step_id FROM agent_actions
      WHERE org_id = $1 AND plan_id = $2`,
    [orgId, planId],
  );
  const actionId = actionResult.rows[0]?.id;
  assert.ok(actionId, JSON.stringify({ plan: paused.rows[0], actions: actionResult.rows }));
  const approval = await app.request(`/api/agent/actions/${actionId}/approve`, { method: 'POST' });
  assert.equal(approval.status, 200, await approval.text());

  await resumePlan(planId);
  await handlePlanExecutor(planJob(planId));

  const plan = await client.query<{ status: string; steps: Array<{ status: string }> }>(
    'SELECT status, steps FROM agent_plans WHERE id = $1',
    [planId],
  );
  assert.equal(plan.rows[0]?.status, 'completed');
  assert.deepEqual(plan.rows[0]?.steps.map((step) => step.status), ['completed', 'completed']);
  const record = await client.query<{ revision: number; data: Record<string, unknown> }>(
    'SELECT revision, data FROM module_records WHERE id = $1 AND org_id = $2',
    [created.record.id, orgId],
  );
  assert.equal(record.rows[0]?.revision, created.record.revision + 1);
  assert.equal(record.rows[0]?.data.status, 'active');

  const collisionRecord = await createModuleRecord(owner, {
    module_id: installed.module_id,
    collection_key: 'contacts',
    data: { name: `Plan collision contact ${suffix}`, status: 'lead' },
    expected_manifest_digest: configured.manifest_digest,
    idempotency_key: `plan-collision-create-${suffix}`,
  });
  assert.ok(collisionRecord.record);
  const collisionParams = {
    record_id: collisionRecord.record.id,
    patch: { status: 'active' },
    expected_revision: collisionRecord.record.revision,
    expected_manifest_digest: configured.manifest_digest,
    idempotency_key: `plan-collision-update-${suffix}`,
  };
  const prior = await executeActionDirect(
    'module_record_update',
    collisionParams,
    orgId,
    ownerId,
    null,
    'full',
    { agentEmployeeId: defty.employeeId, source: 'native' },
  );
  assert.equal(prior.requiresApproval, true);
  const collisionPlanId = await createApprovedPlan(defty.employeeId, [
    {
      id: 'collision-update',
      description: 'Review the colliding update in this plan',
      tool: 'module_record_update',
      params: collisionParams,
    },
    {
      id: 'collision-read',
      description: 'Continue only after the reviewed update',
      tool: 'list_projects',
      params: {},
      depends_on: ['collision-update'],
    },
  ], { failFast: false });

  await handlePlanExecutor(planJob(collisionPlanId));

  const collision = await client.query<{
    status: string;
    error: string | null;
    steps: Array<{ status: string; error?: string }>;
  }>('SELECT status, error, steps FROM agent_plans WHERE id = $1', [collisionPlanId]);
  assert.equal(collision.rows[0]?.status, 'paused');
  assert.equal(collision.rows[0]?.steps[0]?.status, 'failed');
  assert.match(collision.rows[0]?.error ?? '', /different approval context/);
  const scopedActions = await client.query<{ count: string }>(
    'SELECT count(*) FROM agent_actions WHERE org_id = $1 AND plan_id = $2',
    [orgId, collisionPlanId],
  );
  assert.equal(scopedActions.rows[0]?.count, '0');
});

test('a plan step never takes over the module action of another plan through its idempotency key', { skip: !canRun }, async () => {
  const defty = await ensureDeftyEmployee(orgId);
  const owner = humanModuleActor({ orgId, userId: ownerId, role: 'owner', source: 'rest' });
  // Contacts is installed by the replay test above.
  const configured = await updateModuleInstallation(owner, 'contacts', { agent_access: 'write' });
  const created = await createModuleRecord(owner, {
    module_id: configured.module_id,
    collection_key: 'contacts',
    data: { name: `Plan takeover contact ${suffix}`, status: 'lead' },
    expected_manifest_digest: configured.manifest_digest,
    idempotency_key: `plan-takeover-create-${suffix}`,
  });
  assert.ok(created.record);
  const step = {
    id: 'update-contact',
    description: 'Update a contact',
    tool: 'module_record_update',
    params: {
      record_id: created.record.id,
      patch: { status: 'active' },
      expected_revision: created.record.revision,
      expected_manifest_digest: configured.manifest_digest,
      idempotency_key: `plan-takeover-update-${suffix}`,
    },
  };
  // The first plan's step runs (after review when it asks for one).
  const first = await createApprovedPlan(defty.employeeId, [step], { failFast: false });
  await handlePlanExecutor(planJob(first));
  const pending = await client.query<{ id: string }>(
    "SELECT id FROM agent_actions WHERE org_id = $1 AND plan_id = $2 AND approval_status = 'pending'", [orgId, first]);
  if (pending.rows[0]) {
    const approval = await app.request(`/api/agent/actions/${pending.rows[0].id}/approve`, { method: 'POST' });
    assert.equal(approval.status, 200, await approval.text());
  }
  const firstActions = await client.query<{ id: string; executed_at: Date | null }>(
    'SELECT id, executed_at FROM agent_actions WHERE org_id = $1 AND plan_id = $2', [orgId, first]);
  assert.equal(firstActions.rows.length, 1);
  assert.ok(firstActions.rows[0]?.executed_at, 'the write of the first plan ran');

  // Another plan with the same step and key: it must not answer with, or run
  // under, the first plan's action.
  const second = await createApprovedPlan(defty.employeeId, [step], { failFast: false });
  await handlePlanExecutor(planJob(second));
  const secondPlan = await client.query<{ steps: Array<{ status: string; error?: string; result?: unknown }> }>(
    'SELECT steps FROM agent_plans WHERE id = $1', [second]);
  const secondStep = secondPlan.rows[0]?.steps[0];
  assert.notEqual(secondStep?.status, 'completed', JSON.stringify(secondStep));
  assert.match(secondStep?.error ?? '', /different approval context/);
});

test('plan terminal state remains failed when processed steps contain failures', { skip: !canRun }, async () => {
  const defty = await ensureDeftyEmployee(orgId);
  const planId = await createApprovedPlan(defty.employeeId);
  const processedSteps = [
    {
      id: 'bad-reference',
      description: 'A previously failed result reference',
      tool: 'list_projects',
      params: {},
      status: 'failed',
      error: 'Referenced result field was unavailable',
    },
    {
      id: 'blocked-dependent',
      description: 'A dependency that could not run',
      tool: 'list_projects',
      params: {},
      depends_on: ['bad-reference'],
      status: 'failed',
      error: 'Dependencies not met',
    },
  ];
  await client.query(
    `UPDATE agent_plans
        SET steps = $2::jsonb, current_step = 2, status = 'approved', error = NULL
      WHERE id = $1`,
    [planId, JSON.stringify(processedSteps)],
  );

  await handlePlanExecutor(planJob(planId));

  const terminal = await client.query<{ status: string; error: string | null }>(
    'SELECT status, error FROM agent_plans WHERE id = $1',
    [planId],
  );
  assert.equal(terminal.rows[0]?.status, 'failed');
  assert.match(terminal.rows[0]?.error ?? '', /2 plan steps failed/);
});

test('rejected, changed-input, and changed-tool approvals pause fail closed without recovery or replacement actions', { skip: !canRun }, async () => {
  const defty = await ensureDeftyEmployee(orgId);
  for (const mode of ['rejected', 'changed', 'tool_changed'] as const) {
    const taskTitle = `${mode} follow up ${suffix}`;
    const planId = await createApprovedPlan(
      defty.employeeId,
      dependencySteps(taskTitle),
      { failFast: false },
    );
    await handlePlanExecutor(planJob(planId));
    const [action] = await planAction(planId);
    assert.ok(action);

    if (mode === 'rejected') {
      const rejection = await app.request(`/api/agent/actions/${action.id}/reject`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason: 'Do not create this follow-up' }),
      });
      assert.equal(rejection.status, 200, await rejection.text());
    } else {
      const editedSteps = mode === 'tool_changed'
        ? [
          {
            id: 'create-followup',
            description: 'Create a different reviewed artifact',
            tool: 'create_note',
            params: { title: `${taskTitle} note`, content: 'Changed after review request' },
          },
          {
            id: 'inspect-followup',
            description: 'Inspect the changed artifact',
            tool: 'list_projects',
            params: {},
            depends_on: ['create-followup'],
          },
        ]
        : dependencySteps(`${taskTitle} changed`);
      const edit = await app.request(`/api/agent-plans/${planId}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ steps: editedSteps }),
      });
      assert.equal(edit.status, 200, await edit.text());
    }

    await resumePlan(planId);
    await handlePlanExecutor(planJob(planId));
    const state = await client.query<{ status: string; error: string | null }>(
      'SELECT status, error FROM agent_plans WHERE id = $1',
      [planId],
    );
    assert.equal(state.rows[0]?.status, 'paused');
    assert.match(state.rows[0]?.error ?? '', mode === 'rejected' ? /rejected/ : /input changed/);
    const actions = await planAction(planId);
    assert.equal(actions.length, 1);
    assert.equal(actions[0]?.approval_status, mode === 'rejected' ? 'rejected' : 'expired');
    const tasks = await client.query<{ count: string }>(
      'SELECT count(*) FROM tasks WHERE org_id = $1 AND title LIKE $2',
      [orgId, `${taskTitle}%`],
    );
    assert.equal(tasks.rows[0]?.count, '0');
  }
});

test('approved action with no durable execution outcome pauses fail closed without recovery', { skip: !canRun }, async () => {
  const defty = await ensureDeftyEmployee(orgId);
  const taskTitle = `Unknown outcome ${suffix}`;
  const planId = await createApprovedPlan(
    defty.employeeId,
    dependencySteps(taskTitle),
    { failFast: false },
  );
  await handlePlanExecutor(planJob(planId));
  const [action] = await planAction(planId);
  assert.ok(action);
  await client.query(
    `UPDATE agent_actions
        SET approval_status = 'approved', approved_at = now(), executed_at = NULL, result = NULL
      WHERE id = $1`,
    [action.id],
  );

  await resumePlan(planId);
  await handlePlanExecutor(planJob(planId));

  const state = await client.query<{ status: string; error: string | null }>(
    'SELECT status, error FROM agent_plans WHERE id = $1',
    [planId],
  );
  assert.equal(state.rows[0]?.status, 'paused');
  assert.match(state.rows[0]?.error ?? '', /execution outcome is unavailable/);
  assert.equal((await planAction(planId)).length, 1);
  const tasks = await client.query<{ count: string }>(
    'SELECT count(*) FROM tasks WHERE org_id = $1 AND title = $2',
    [orgId, taskTitle],
  );
  assert.equal(tasks.rows[0]?.count, '0');
});

test('a step that ran before the plan stopped is not run a second time', { skip: !canRun }, async () => {
  const defty = await ensureDeftyEmployee(orgId);
  const start = async (label: string) => {
    const title = `${label} ${suffix}`;
    const planId = await createApprovedPlan(defty.employeeId, [dependencySteps(title)[0]!]);
    const rows = async () => ({
      plan: (await client.query('SELECT status, error, steps FROM agent_plans WHERE id = $1', [planId])).rows[0],
      actions: await planAction(planId),
      tasks: (await client.query('SELECT id FROM tasks WHERE org_id = $1 AND title = $2', [orgId, title])).rows,
    });
    // As a restart finds it: the step begun, nothing of its outcome noted in the plan.
    const interrupt = () => client.query(
      `UPDATE agent_plans SET status = 'approved', context = '{}'::jsonb, current_step = 0,
         steps = (SELECT jsonb_agg(step - 'result' || '{"status":"running"}') FROM jsonb_array_elements(steps) step) WHERE id = $1`, [planId]);
    return { planId, rows, interrupt, run: () => handlePlanExecutor(planJob(planId)) };
  };

  const done = await start('Ran once');
  await done.run();
  const first = await done.rows();
  assert.deepEqual([first.plan.status, first.actions.length, first.tasks.length], ['completed', 1, 1], JSON.stringify(first.plan));
  await done.interrupt();
  await done.run();
  const again = await done.rows();
  assert.deepEqual([again.plan.status, again.actions.length, again.tasks.length], ['completed', 1, 1], JSON.stringify(again.plan));
  assert.equal(again.plan.steps[0].result.task_id, first.tasks[0].id, 'the plan goes on with what the step made');

  // Its outcome was never noted: nobody can say whether it was done, so the plan stops there.
  const unknown = await start('Outcome unknown');
  await unknown.run();
  await unknown.interrupt();
  await client.query('UPDATE agent_actions SET executed_at = NULL, result = NULL WHERE plan_id = $1', [unknown.planId]);
  await unknown.run();
  const stopped = await unknown.rows();
  assert.deepEqual([stopped.plan.status, stopped.actions.length, stopped.tasks.length], ['paused', 1, 1]);
  assert.match(stopped.plan.error, /outcome is not known/);

  // One that failed is tried again.
  const failed = await start('Failed first');
  await client.query('UPDATE projects SET is_archived = true WHERE id = $1', [projectId]);
  try { await failed.run(); } finally { await client.query('UPDATE projects SET is_archived = false WHERE id = $1', [projectId]); }
  assert.equal((await failed.rows()).tasks.length, 0);
  await failed.interrupt();
  await failed.run();
  const retried = await failed.rows();
  assert.deepEqual([retried.plan.status, retried.tasks.length], ['completed', 1], JSON.stringify(retried.plan));
});

test('a plan goes on after a step that found its decision marked as implemented already', { skip: !canRun }, async () => {
  const defty = await ensureDeftyEmployee(orgId);
  const pageId = randomUUID();
  await client.query(
    `INSERT INTO wiki_pages (id, org_id, scope, type, title, slug, content, tags)
     VALUES ($1, $2, 'org', 'decision', $3, $3, 'Decided', ARRAY['implemented'])`, [pageId, orgId, `decision-${suffix}`]);
  const planId = await createApprovedPlan(defty.employeeId, [
    { id: 'mark', description: 'Mark the decision', tool: 'mark_decision_implemented', params: { decision_id: pageId } },
    { id: 'after', description: 'List projects', tool: 'list_projects', params: {} },
  ]);
  const run = async () => {
    await handlePlanExecutor(planJob(planId));
    const plan = (await client.query('SELECT status, error, steps FROM agent_plans WHERE id = $1', [planId])).rows[0];
    const actions = (await client.query('SELECT executed_at, result FROM agent_actions WHERE plan_id = $1', [planId])).rows;
    assert.deepEqual([plan.status, plan.error, plan.steps.map((step: any) => step.status), actions.length], ['completed', null, ['completed', 'completed'], 1]);
    assert.ok(actions[0].executed_at);
    assert.equal(actions[0].result.already_implemented, true);
  };
  await run();
  // As a restart finds it: the step begun, nothing of its outcome noted in the plan.
  await client.query(
    `UPDATE agent_plans SET status = 'approved', context = '{}'::jsonb, current_step = 0,
       steps = (SELECT jsonb_agg(step - 'result' || '{"status":"running"}') FROM jsonb_array_elements(steps) step) WHERE id = $1`, [planId]);
  await run();
});

test('a step of a paused plan that was begun keeps its tool and input, and every other step can be changed', { skip: !canRun }, async () => {
  const defty = await ensureDeftyEmployee(orgId);
  const title = `Begun step ${suffix}`, other = `Other step ${suffix}`;
  const task = (id: string, name: string, extra: object = {}) => ({ id, description: 'Create a task', tool: 'create_task', params: { title: name, project_name: projectName, ...extra } });
  const planId = await createApprovedPlan(defty.employeeId, [task('begun', title)]);
  const stored = async () => (await client.query('SELECT steps FROM agent_plans WHERE id = $1', [planId])).rows[0].steps;
  const edit = async (steps: unknown[]) => {
    const response = await app.request(`/api/agent-plans/${planId}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Edited', steps }) });
    return [response.status, response.status === 200 ? null : await response.json()];
  };
  const refusal = [409, { error: 'This step was already started. Ask for a new plan for the rest.', code: 'STEP_STARTED' }];
  await handlePlanExecutor(planJob(planId));
  // Paused while it ran: its outcome is with its action, not in the plan.
  const pause = () => client.query(`UPDATE agent_plans SET title = 'Before', status = 'paused', context = '{}'::jsonb, current_step = 0, steps = $2 WHERE id = $1`,
    [planId, JSON.stringify([{ ...task('begun', title), status: 'running' }, { ...task('later', other), status: 'pending' }])]);
  await pause();
  for (const steps of [[task('begun', `${title} changed`), task('later', other)], [{ ...task('begun', title), tool: 'create_note' }, task('later', other)], [task('begun', title, { priority: 'p0' })]]) {
    assert.deepEqual(await edit(steps), refusal);
    assert.equal((await stored())[0].params.title, title);
    assert.equal((await client.query('SELECT title FROM agent_plans WHERE id = $1', [planId])).rows[0].title, 'Before', 'nothing of a refused edit is kept');
  }
  // Nor under its old name, once it was taken out.
  assert.deepEqual(await edit([task('later', other)]), [200, null]);
  assert.deepEqual(await edit([task('begun', `${title} changed`), task('later', other)]), refusal);
  await pause();
  // Its words, and the same input in another order, are no change of it.
  assert.deepEqual(await edit([{ ...task('begun', title), description: 'Said better', params: { project_name: projectName, title } }, task('later', `${other} changed`)]), [200, null]);
  await resumePlan(planId);
  await handlePlanExecutor(planJob(planId));
  const made = await client.query('SELECT title FROM tasks WHERE org_id = $1 AND (title LIKE $2 OR title LIKE $3) ORDER BY title', [orgId, `${title}%`, `${other}%`]);
  assert.deepEqual(made.rows.map((row) => row.title), [title, `${other} changed`]);

  // Of unknown outcome: begun. One that failed can be mended.
  for (const [outcome, answer] of [["executed_at = NULL, result = NULL, error = NULL", refusal], ["executed_at = NULL, result = NULL, error = 'Project not found'", [200, null]]] as const) {
    await client.query(`UPDATE agent_actions SET ${outcome} WHERE plan_id = $1 AND plan_step_id = 'begun'`, [planId]);
    await pause();
    assert.deepEqual(await edit([task('begun', `${title} changed`), task('later', other)]), answer, outcome);
  }
});

test('an edit that waited until the plan ran, went to somebody else or lost its room says no more than that there is no plan', { skip: !canRun }, async () => {
  const defty = await ensureDeftyEmployee(orgId);
  const title = `Waited for ${suffix}`, room = randomUUID(), message = randomUUID();
  await client.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'plan-room', 'private', $3)`, [room, orgId, ownerId]);
  await client.query('INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)', [room, ownerId]);
  await client.query(`INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, 'Please plan')`, [message, orgId, room, ownerId]);
  const planId = await createApprovedPlan(defty.employeeId, [dependencySteps(title)[0]!]);
  await handlePlanExecutor(planJob(planId));
  const steps = [{ ...dependencySteps(title)[0]!, params: { title: 'Changed', project_name: projectName } }];
  const edit = async () => {
    const response = await app.request(`/api/agent-plans/${planId}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ steps }) });
    return [response.status, (await response.json()).code];
  };
  const other = new pg.Client({ connectionString: databaseUrl! });
  await other.connect();
  try {
    for (const [change, values, code] of [
      ['UPDATE agent_plans SET updated_at = now() WHERE id = $1', [planId], [409, 'STEP_STARTED']],
      [`UPDATE agent_plans SET status = 'executing' WHERE id = $1`, [planId], [404, 'NOT_FOUND']],
      ['UPDATE agent_plans SET user_id = $2 WHERE id = $1', [planId, inactiveUserId], [404, 'NOT_FOUND']],
      [`WITH plan AS (UPDATE agent_plans SET updated_at = now() WHERE id = $1 RETURNING id) DELETE FROM space_members WHERE space_id = $2`, [planId, room], [404, 'NOT_FOUND']],
    ] as Array<[string, string[], [number, string]]>) {
      await client.query(`UPDATE agent_plans SET status = 'paused', user_id = $2, context = jsonb_build_object('source_message_id', $3::text), steps = $4 WHERE id = $1`,
        [planId, ownerId, message, JSON.stringify([{ ...dependencySteps(title)[0]!, status: 'running' }])]);
      await other.query('BEGIN');
      const { pid } = (await other.query('SELECT pg_backend_pid() AS pid')).rows[0];
      await other.query(change, values);
      const answer = edit();
      for (let i = 0; i < 400; i += 1) {
        if ((await client.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid])).rowCount) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await other.query('COMMIT');
      assert.deepEqual(await answer, code, change);
      assert.equal((await client.query('SELECT steps FROM agent_plans WHERE id = $1', [planId])).rows[0].steps[0].params.title, title);
    }
  } finally {
    await other.end();
    await client.query('DELETE FROM messages WHERE id = $1', [message]);
    await client.query('DELETE FROM space_members WHERE space_id = $1', [room]);
    await client.query('DELETE FROM spaces WHERE id = $1', [room]);
  }
});

test('a step that ran after its own approval is not run a second time when it needs none', { skip: !canRun }, async () => {
  const defty = await ensureDeftyEmployee(orgId);
  const start = async (label: string) => {
    const title = `${label} ${suffix}`;
    const planId = await createApprovedPlan(defty.employeeId, dependencySteps(title), { failFast: false });
    const run = () => handlePlanExecutor(planJob(planId));
    await run();
    const [action] = await planAction(planId);
    assert.equal(action?.approval_status, 'pending');
    const decide = async () => {
      const approval = await app.request(`/api/agent/actions/${action!.id}/approve`, { method: 'POST' });
      assert.equal(approval.status, 200, await approval.text());
    };
    return {
      planId, actionId: action!.id, decide,
      // Nothing waits on the step any more, so it needs no approval of its own.
      runAlone: async () => {
        await client.query(`UPDATE agent_plans SET status = 'approved', current_step = 0, context = '{}'::jsonb, steps = $2::jsonb WHERE id = $1`,
          [planId, JSON.stringify([dependencySteps(title)[0]])]);
        await run();
      },
      runTrusted: async () => {
        await client.query("UPDATE agent_employees SET trust_level = 'autonomous' WHERE id = $1", [defty.employeeId]);
        await client.query("UPDATE orgs SET trust_level = 'autonomous' WHERE id = $1", [orgId]);
        try {
          await client.query("UPDATE agent_plans SET status = 'approved', current_step = 0, context = '{}'::jsonb WHERE id = $1", [planId]);
          await run();
        } finally {
          await client.query('UPDATE agent_employees SET trust_level = $2 WHERE id = $1', [defty.employeeId, trust.employee]);
          await client.query('UPDATE orgs SET trust_level = $2 WHERE id = $1', [orgId, trust.org]);
        }
      },
      state: async () => {
        const plan = (await client.query('SELECT status, error FROM agent_plans WHERE id = $1', [planId])).rows[0];
        const tasks = (await client.query('SELECT id FROM tasks WHERE org_id = $1 AND title = $2', [orgId, title])).rows;
        return { status: plan.status, error: plan.error, actions: (await planAction(planId)).length, tasks: tasks.length };
      },
    };
  };
  const trust = {
    employee: (await client.query('SELECT trust_level FROM agent_employees WHERE id = $1', [defty.employeeId])).rows[0].trust_level,
    org: (await client.query('SELECT trust_level FROM orgs WHERE id = $1', [orgId])).rows[0].trust_level,
  };

  const trusted = await start('Approved, then more trust');
  await trusted.decide();
  await trusted.runTrusted();
  assert.deepEqual(await trusted.state(), { status: 'completed', error: null, actions: 1, tasks: 1 });

  const edited = await start('Approved, then edited');
  await edited.decide();
  await edited.runAlone();
  assert.deepEqual(await edited.state(), { status: 'completed', error: null, actions: 1, tasks: 1 });

  // The approval began the step and its outcome was never noted, or was noted as unknown.
  for (const [label, change] of [
    ['Approval running', `executed_at = NULL, result = '{"lifecycle_state":"executing"}'::jsonb`],
    ['Approval interrupted', `error = 'Approval interrupted; outcome unknown. Check whether the change was made before asking for it again.', result = '{"lifecycle_state":"interrupted"}'::jsonb`],
  ] as const) {
    const unknown = await start(label);
    await unknown.decide();
    await client.query(`UPDATE agent_actions SET ${change} WHERE id = $1`, [unknown.actionId]);
    await unknown.runAlone();
    const stopped = await unknown.state();
    assert.deepEqual([stopped.status, stopped.actions, stopped.tasks], ['paused', 1, 1], label);
    assert.match(stopped.error, /outcome is not known/);
  }

  // Approved and not begun: the step still has to run.
  const waiting = await start('Approved, not begun');
  await client.query("UPDATE agent_actions SET approval_status = 'approved', approved_at = now() WHERE id = $1", [waiting.actionId]);
  await waiting.runAlone();
  assert.deepEqual(await waiting.state(), { status: 'completed', error: null, actions: 2, tasks: 1 });

  // One that failed may be tried again, and is done once after that.
  const failed = await start('Approved, failed');
  await client.query("UPDATE agent_actions SET approval_status = 'approved', approved_at = now(), approved_by_user_id = $2, executed_at = now(), error = 'Project not found' WHERE id = $1", [failed.actionId, ownerId]);
  await failed.runAlone();
  assert.deepEqual(await failed.state(), { status: 'completed', error: null, actions: 2, tasks: 1 });
  await failed.runAlone();
  assert.deepEqual(await failed.state(), { status: 'completed', error: null, actions: 2, tasks: 1 });
});

test('a step whose approved change was refused because the page changed is not run again when it needs no approval', { skip: !canRun }, async () => {
  const defty = await ensureDeftyEmployee(orgId);
  const trust = {
    employee: (await client.query('SELECT trust_level FROM agent_employees WHERE id = $1', [defty.employeeId])).rows[0].trust_level,
    org: (await client.query('SELECT trust_level FROM orgs WHERE id = $1', [orgId])).rows[0].trust_level,
  };
  const setTrust = async (employee: string, org: string) => {
    await client.query('UPDATE agent_employees SET trust_level = $2 WHERE id = $1', [defty.employeeId, employee]);
    await client.query('UPDATE orgs SET trust_level = $2 WHERE id = $1', [orgId, org]);
  };
  for (const way of ['edited', 'trusted'] as const) {
    const pageId = randomUUID();
    const slug = `plan-page-${way}-${suffix}`;
    await client.query(`INSERT INTO wiki_pages (id, org_id, scope, type, title, slug, content) VALUES ($1, $2, 'org', 'concept', 'Plan page', $3, 'First text')`,
      [pageId, orgId, slug]);
    const steps = [
      { id: 'write-page', description: 'Update the page', tool: 'wiki_write', params: { slug, content: 'Proposed text' } },
      { id: 'list-after', description: 'List visible projects', tool: 'list_projects', params: {}, depends_on: ['write-page'] },
    ];
    const planId = await createApprovedPlan(defty.employeeId, steps);
    await handlePlanExecutor(planJob(planId));
    const actions = async () => (await client.query(
      'SELECT id, approval_status, error, executed_at FROM agent_actions WHERE org_id = $1 AND plan_id = $2 ORDER BY created_at', [orgId, planId])).rows;
    const [action] = await actions();
    assert.equal(action?.approval_status, 'pending');
    await client.query("UPDATE wiki_pages SET content = 'Text of a person' WHERE id = $1", [pageId]);
    const approval = await app.request(`/api/agent/actions/${action.id}/approve`, { method: 'POST' });
    await approval.text();
    const settled = await actions();
    assert.equal(settled[0].error, WIKI_PAGE_CHANGED_ERROR);
    assert.ok(settled[0].executed_at);

    // Nothing waits on the step any more, or the agent has more trust: the step needs no approval of its own.
    await client.query(`UPDATE agent_plans SET status = 'approved', current_step = 0, context = '{}'::jsonb, steps = $2::jsonb WHERE id = $1`,
      [planId, JSON.stringify(way === 'edited' ? [steps[0]] : steps)]);
    if (way === 'trusted') await setTrust('autonomous', 'autonomous');
    try { await handlePlanExecutor(planJob(planId)); } finally { await setTrust(trust.employee, trust.org); }

    const page = (await client.query('SELECT content FROM wiki_pages WHERE id = $1', [pageId])).rows[0];
    const plan = (await client.query('SELECT status, error FROM agent_plans WHERE id = $1', [planId])).rows[0];
    assert.deepEqual({ page: page.content, ...plan, actions: await actions() },
      { page: 'Text of a person', status: 'failed', error: WIKI_PAGE_CHANGED_ERROR, actions: settled }, way);
  }
});

test('a step refused for good after its approval keeps that answer when it needs no approval', { skip: !canRun }, async (t) => {
  const defty = await ensureDeftyEmployee(orgId);

  // A connected tool. No service is called.
  const connectionId = randomUUID();
  const connectionSlug = `plancrm${suffix.slice(0, 8)}`;
  const toolName = `mcp__${connectionSlug}__update_contact`;
  await client.query(`INSERT INTO mcp_connections (id, org_id, name, slug, server_url, transport, auth_type, is_active, default_trust_tier, enabled_tools, created_by)
    VALUES ($1, $2, 'Plan CRM', $3, 'https://api.example.com/mcp', 'streamable-http', 'none', true, 'full', '{update_contact}', $4)`, [connectionId, orgId, connectionSlug, ownerId]);
  const connectedEmployeeId = randomUUID();
  await client.query(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, runtime_kind, mcp_connection_ids, trust_level, max_daily_actions, created_by, is_active, is_deleted, is_byoa)
    VALUES ($1, $2, $3, 'Connected employee', $4, 'custom', 'connected', 'custom_mcp', ARRAY[$5]::text[], 'standard', 50, $3, true, false, true)`, [connectedEmployeeId, orgId, ownerId, `connected-${suffix}`, connectionId]);
  const rawTool = { name: 'update_contact', description: 'Contacts', inputSchema: { type: 'object' as const, properties: {} }, annotations: { destructiveHint: false } };
  const discovered = { providerTools: [rawTool], tools: [{ name: toolName, originalName: rawTool.name, description: 'Contacts', inputSchema: rawTool.inputSchema,
    connectionId, connectionSlug, isWrite: true, approvalTier: 'auto-execute', annotations: rawTool.annotations, rawTool }] } as unknown as MCPToolDiscovery;
  let calls = 0;
  const { allows } = workspaceConnectedCallAccess;
  const { getCachedToolDiscovery, executeTool } = mcpClientManager;
  mcpClientManager.getCachedToolDiscovery = async () => discovered;
  mcpClientManager.executeTool = async () => { calls += 1; return { success: true, content: [{ type: 'text', text: 'saved' }], rawResult: {}, durationMs: 1 }; };
  t.after(async () => {
    Object.assign(mcpClientManager, { getCachedToolDiscovery, executeTool });
  });

  const trust = {
    employee: async (id: string) => (await client.query('SELECT trust_level FROM agent_employees WHERE id = $1', [id])).rows[0].trust_level as string,
    org: (await client.query('SELECT trust_level FROM orgs WHERE id = $1', [orgId])).rows[0].trust_level,
  };
  const setTrust = async (employeeId: string, employee: string, org: string) => {
    await client.query('UPDATE agent_employees SET trust_level = $2 WHERE id = $1', [employeeId, employee]);
    await client.query('UPDATE orgs SET trust_level = $2 WHERE id = $1', [orgId, org]);
  };
  const setRole = (role: string) => client.query('UPDATE org_members SET role = $3 WHERE org_id = $1 AND user_id = $2', [orgId, ownerId, role]);
  const count = async (query: string, value: string) => Number((await client.query(query, [orgId, value])).rows[0].count);

  for (const way of ['edited', 'trusted'] as const) {
    const linked = `plan-linked-${way}-${suffix}`;
    const title = `Refused ${way} ${suffix}`;
    const cases = [
      {
        name: 'a page with a link to no page', tool: 'wiki_write', params: { title, content: 'Text', type: 'concept', related_slugs: [linked] }, plan: 'failed', error: null, employeeId: defty.employeeId,
        during: async () => {},
        // The page exists by the time the plan runs again.
        after: () => client.query("INSERT INTO wiki_pages (id, org_id, scope, type, title, slug, content) VALUES ($1, $2, 'org', 'concept', 'Linked', $3, 'Text')", [randomUUID(), orgId, linked]),
        done: () => count('SELECT count(*) FROM wiki_pages WHERE org_id = $1 AND title = $2', title),
      },
      {
        name: 'a document', tool: 'create_document', params: { title, markdown: `Text ${FAIL_APPROVAL_FINAL_MARKER}` }, plan: 'failed', error: FORCED_FINAL_FAILURE_ERROR, employeeId: defty.employeeId,
        during: async () => { process.env[TEST_FAILURE_SWITCHES_SETTING] = 'on'; },
        after: async () => { delete process.env[TEST_FAILURE_SWITCHES_SETTING]; },
        done: () => count('SELECT count(*) FROM documents WHERE org_id = $1 AND title = $2', title),
      },
      {
        name: 'a connected tool', tool: toolName, params: { id: 'c-1' }, plan: 'paused', error: CONNECTED_TOOL_UNAVAILABLE_ERROR, employeeId: connectedEmployeeId,
        // The person is a guest at the moment the call is checked.
        during: async () => {
          workspaceConnectedCallAccess.allows = async (...call) => {
            await setRole('guest');
            try { return await allows(...call); } finally { await setRole('owner'); }
          };
        },
        after: async () => { workspaceConnectedCallAccess.allows = allows; },
        done: async () => calls,
      },
    ];
    for (const item of cases) await t.test(`${item.name}, ${way}`, async () => {
      const steps = [
        { id: 'change', description: 'Make the change', tool: item.tool, params: item.params },
        { id: 'list-after', description: 'List visible projects', tool: 'list_projects', params: {}, depends_on: ['change'] },
      ];
      const planId = await createApprovedPlan(item.employeeId, steps);
      await handlePlanExecutor(planJob(planId));
      const actions = async () => (await client.query(
        'SELECT id, approval_status, error, executed_at, result FROM agent_actions WHERE org_id = $1 AND plan_id = $2 ORDER BY created_at', [orgId, planId])).rows;
      const [action] = await actions();
      assert.equal(action?.approval_status, 'pending');
      await item.during();
      try {
        const approval = await app.request(`/api/agent/actions/${action.id}/approve`, { method: 'POST' });
        const answer = await approval.json() as { status?: string };
        assert.equal(answer.status, 'failed', `${JSON.stringify(answer)}`);
      } finally { await item.after(); }
      const settled = await actions();
      assert.ok(settled[0].executed_at);
      if (item.error) assert.equal(settled[0].error, item.error);

      // What people read of it is the refusal, and its receipt holds no result.
      const shown = await (await app.request(`/api/agent/actions/${action.id}`)).json() as { error?: string };
      assert.equal(shown.error, settled[0].error);
      const receipts = (await client.query('SELECT result_json FROM action_receipts WHERE action_id = $1', [action.id])).rows;
      assert.ok(receipts.every((receipt) => receipt.result_json === null));

      await client.query(`UPDATE agent_plans SET status = 'approved', current_step = 0, context = '{}'::jsonb, steps = $2::jsonb WHERE id = $1`,
        [planId, JSON.stringify(way === 'edited' ? [steps[0]] : steps)]);
      const before = await trust.employee(item.employeeId);
      if (way === 'trusted') await setTrust(item.employeeId, 'autonomous', 'autonomous');
      try { await handlePlanExecutor(planJob(planId)); } finally { await setTrust(item.employeeId, before, trust.org); }

      const plan = (await client.query('SELECT status, error FROM agent_plans WHERE id = $1', [planId])).rows[0];
      assert.deepEqual({ done: await item.done(), ...plan, actions: await actions() },
        { done: 0, status: item.plan, error: settled[0].error, actions: settled });
      assert.deepEqual(settled[0].result, { terminal_refusal: true });
    });
  }
});

test('membership revocation blocks approved-result replay before plan continuation', { skip: !canRun }, async () => {
  const defty = await ensureDeftyEmployee(orgId);
  const taskTitle = `Revoked replay ${suffix}`;
  const planId = await createApprovedPlan(defty.employeeId, dependencySteps(taskTitle));
  await handlePlanExecutor(planJob(planId));
  const [action] = await planAction(planId);
  assert.ok(action);
  const approval = await app.request(`/api/agent/actions/${action.id}/approve`, { method: 'POST' });
  assert.equal(approval.status, 200, await approval.text());

  await client.query(
    'UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2',
    [orgId, ownerId],
  );
  try {
    await client.query(
      `UPDATE agent_plans
          SET status = 'approved',
              steps = jsonb_set(steps, '{0,status}', '"pending"'::jsonb)
        WHERE id = $1`,
      [planId],
    );
    await handlePlanExecutor(planJob(planId));
    const plan = await client.query<{ status: string; context: Record<string, unknown> }>(
      'SELECT status, context FROM agent_plans WHERE id = $1',
      [planId],
    );
    assert.equal(plan.rows[0]?.status, 'paused');
    assert.equal(plan.rows[0]?.context['create-followup'], undefined);
    assert.equal((await planAction(planId)).length, 1);
  } finally {
    await client.query(
      'UPDATE org_members SET is_active = true WHERE org_id = $1 AND user_id = $2',
      [orgId, ownerId],
    );
  }
  const tasks = await client.query<{ count: string }>(
    'SELECT count(*) FROM tasks WHERE org_id = $1 AND title = $2',
    [orgId, taskTitle],
  );
  assert.equal(tasks.rows[0]?.count, '1', 'only the already approved effect exists');
});

test('a plan whose job failed for good says that it stopped, and can be resumed', { skip: !canRun }, async () => {
  const addJob = (planId: string, attempts: number, lease: string) => client.query<{ id: string; lock_token: string }>(
    `INSERT INTO job_queue (id, queue, name, data, status, attempts, max_attempts, locked_by, lock_token, lock_expires_at)
     VALUES ($1, 'agent-jobs', 'plan-executor', $2, 'running', $3, 3, 'gone', $4, now() + $5::interval) RETURNING id, lock_token`,
    [randomUUID(), JSON.stringify({ planId, orgId, userId: ownerId }), attempts, randomUUID(), lease],
  );
  const { employeeId: deftyEmployeeId } = await ensureDeftyEmployee(orgId);
  const read = async (planId: string) => (await client.query<{ status: string; error: string | null }>(
    'SELECT status, error FROM agent_plans WHERE id = $1', [planId])).rows[0]!;
  const noJob = `no_job_${randomUUID().replaceAll('-', '')}`;
  const [stopped, refused, later, done, slow] = [
    await createApprovedPlan(deftyEmployeeId), await createApprovedPlan(deftyEmployeeId),
    await createApprovedPlan(deftyEmployeeId), await createApprovedPlan(deftyEmployeeId), await createApprovedPlan(deftyEmployeeId),
  ];
  const all = [stopped, refused, later, done, slow];
  try {
    await client.query(`UPDATE agent_plans SET status = 'executing', steps = jsonb_set(steps, '{0,status}', '"running"') WHERE id = ANY($1::text[])`, [[stopped, later, slow]]);
    await client.query("UPDATE agent_plans SET status = 'completed' WHERE id = $1", [done]);

    // The server ended during the last try, and nobody holds the job any more.
    for (const planId of [stopped, later, done, slow]) await addJob(planId, 3, '-1 minute');
    // Except for this one: its worker is only slow, and still holds the plan.
    await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [`agent-plan:${orgId}:${slow}`]);
    // Somebody resumed this one meanwhile: another job has it.
    await addJob(later, 1, '10 minutes');
    await cleanupStaleJobs();
    await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [`agent-plan:${orgId}:${slow}`]);
    assert.deepEqual(await read(slow), { status: 'executing', error: null });
    assert.deepEqual(await read(stopped), { status: 'paused', error: PLAN_GAVE_UP_ERROR });
    const { rows: [step] } = await client.query("SELECT steps->0->>'status' AS status FROM agent_plans WHERE id = $1", [stopped]);
    assert.equal(step.status, 'pending', 'the step that had begun waits again');
    assert.deepEqual(await read(later), { status: 'executing', error: null });
    assert.deepEqual(await read(done), { status: 'completed', error: null });

    // The last try ended with an error; the one before it is tried again.
    const { rows: [job] } = await addJob(refused, 2, '10 minutes');
    assert.equal(await failJob(job!.id, job!.lock_token, 'no'), true);
    assert.equal((await read(refused)).status, 'approved');
    const { rows: [last] } = await client.query<{ id: string; lock_token: string }>(
      "UPDATE job_queue SET status = 'running', attempts = 3, lock_token = $2, lock_expires_at = now() + interval '10 minutes' WHERE id = $1 RETURNING id, lock_token",
      [job!.id, randomUUID()]);
    assert.equal(await failJob(last!.id, last!.lock_token, 'no'), true);
    assert.deepEqual(await read(refused), { status: 'paused', error: PLAN_GAVE_UP_ERROR });

    // It goes on only together with its new job: without one, the failure of an older job would pause it again.
    await client.query(`CREATE FUNCTION ${noJob}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no job'; END $$`);
    await client.query(`CREATE TRIGGER ${noJob} BEFORE INSERT ON job_queue FOR EACH ROW WHEN (NEW.data->>'planId' = '${stopped}') EXECUTE FUNCTION ${noJob}()`);
    assert.equal((await app.request(`/api/agent-plans/${stopped}/resume`, { method: 'POST' })).status, 500);
    assert.equal((await read(stopped)).status, 'paused');
    await client.query(`DROP FUNCTION ${noJob}() CASCADE`);

    await resumePlan(stopped);
    await handlePlanExecutor(planJob(stopped));
    assert.equal((await read(stopped)).status, 'completed');
  } finally {
    await client.query(`DROP FUNCTION IF EXISTS ${noJob}() CASCADE`);
    await client.query("DELETE FROM job_queue WHERE name = 'plan-executor' AND data->>'planId' = ANY($1::text[])", [all]);
  }
});

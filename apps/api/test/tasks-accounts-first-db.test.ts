/**
 * Verifies account-before-task lock ordering (users -> tasks -> task_assignees)
 * and post-hold membership checks across workflow execution, agent assign_task,
 * human and employee MCP task updates, recurring task completion callers, and
 * agent action undo.
 *
 * Run:
 *   DEFT_TEST_DATABASE_URL=... npx tsx --test test/tasks-accounts-first-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { executeAction } from '../src/lib/agent-actions.js';
import { closeDb } from '../src/lib/db.js';
import { humanTaskTransition, humanTaskUpdate } from '../src/lib/mcp-tools/human/domains/tasks.js';
import { executeTaskUpdate } from '../src/lib/mcp-tools/writes.js';
import { bulkUpdateTasks } from '../src/lib/task-bulk-update.js';
import { agentRoutes } from '../src/routes/agent.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { closeTasksForMergedPR } from '../src/workers/github-sync.js';
import { handleWorkflowExecute } from '../src/workers/handlers/workflow-execute.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const dbUrl = safeTestDatabaseUrl();
const skip = !dbUrl;
const projectId = randomUUID();
let fx: DrivesFixture;
let taskSeq = 100;

const createdTaskIds: string[] = [];
const createdActionIds: string[] = [];
const createdRuleIds: string[] = [];
const createdEmployeeIds: string[] = [];

async function makeTask(opts: {
  assigneeId?: string | null;
  status?: string;
  recurrence?: string | null;
  createdBy?: string;
} = {}) {
  const id = randomUUID();
  taskSeq += 10;
  createdTaskIds.push(id);
  await fx.client.query(
    `INSERT INTO tasks(id, org_id, project_id, number, title, status, priority, created_by, assignee_id, recurrence, due_date)
     VALUES ($1, $2, $3, $4, $5, $6, 'p2', $7, $8, $9, $10)`,
    [
      id,
      fx.orgId,
      projectId,
      taskSeq,
      `Lock order task ${taskSeq}`,
      opts.status ?? 'todo',
      opts.createdBy ?? fx.people.owner,
      opts.assigneeId ?? fx.people.owner,
      opts.recurrence ?? null,
      opts.recurrence ? new Date('2027-02-01T00:00:00.000Z') : null,
    ],
  );
  return id;
}

/**
 * Waits until a distinct session has an ungranted lock in pg_locks blocked by
 * `holderPid`, confirming the target operation is actually waiting on our lock.
 */
async function waitForBlockedSession(holderPid: number, timeoutMs = 10_000): Promise<number | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { rows } = await fx.client.query(
      `SELECT a.pid
       FROM pg_stat_activity a
       JOIN pg_locks l ON l.pid = a.pid AND NOT l.granted
       WHERE a.datname = current_database()
         AND a.pid <> $1
         AND $1 = ANY(pg_blocking_pids(a.pid))
       LIMIT 1`,
      [holderPid],
    );
    if (rows.length > 0) return Number(rows[0].pid);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return null;
}

async function withHolder<T>(fn: (holder: pg.Client, holderPid: number) => Promise<T>): Promise<T> {
  const holder = new pg.Client({ connectionString: dbUrl! });
  await holder.connect();
  try {
    await holder.query('BEGIN');
    const [{ pid }] = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
    return await fn(holder, Number(pid));
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
  }
}

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('accounts-first', {
    routes: [
      { path: '/api/tasks', app: taskRoutes },
      { path: '/api/agent', app: agentRoutes },
    ],
  });
  await fx.client.query(
    `INSERT INTO projects(id, org_id, name, prefix) VALUES ($1, $2, 'Order', 'ORD')`,
    [projectId, fx.orgId],
  );
});

after(async () => {
  if (!skip) {
    await fx.client.query('DELETE FROM job_queue WHERE org_id = $1', [fx.orgId]).catch(() => undefined);
    await fx.client.query('DELETE FROM audit_log WHERE org_id = $1', [fx.orgId]).catch(() => undefined);
    await fx.client.query('DELETE FROM notifications WHERE org_id = $1', [fx.orgId]).catch(() => undefined);
    await fx.client.query('DELETE FROM action_receipts WHERE org_id = $1', [fx.orgId]).catch(() => undefined);
    if (createdRuleIds.length) {
      await fx.client.query('DELETE FROM workflow_runs WHERE rule_id = ANY($1::text[])', [createdRuleIds]);
      await fx.client.query('DELETE FROM workflow_rules WHERE id = ANY($1::text[])', [createdRuleIds]);
    }
    await fx.client.query('DELETE FROM agent_actions WHERE org_id = $1', [fx.orgId]);
    await fx.client.query('DELETE FROM task_comments WHERE org_id = $1', [fx.orgId]);
    await fx.client.query('DELETE FROM task_activity WHERE org_id = $1', [fx.orgId]);
    await fx.client.query('DELETE FROM task_relationships WHERE source_task_id IN (SELECT id FROM tasks WHERE org_id = $1)', [fx.orgId]);
    await fx.client.query('DELETE FROM native_mention_deliveries WHERE org_id = $1', [fx.orgId]).catch(() => undefined);
    await fx.client.query('DELETE FROM native_reference_states WHERE org_id = $1', [fx.orgId]).catch(() => undefined);
    await fx.client.query('DELETE FROM task_assignees WHERE task_id IN (SELECT id FROM tasks WHERE org_id = $1)', [fx.orgId]);
    await fx.client.query('DELETE FROM tasks WHERE org_id = $1', [fx.orgId]);
    if (createdEmployeeIds.length) {
      await fx.client.query('DELETE FROM agent_employees WHERE id = ANY($1::text[])', [createdEmployeeIds]);
    }
    await fx.client.query('DELETE FROM projects WHERE org_id = $1', [fx.orgId]);
    await fx.teardown();
  }
  await closeDb();
});

test('workflow execution holds actor and step accounts before task and refuses deactivated targets', { skip, timeout: 60_000 }, async () => {
  const { owner } = fx.people;
  const target = await fx.addPerson();
  const taskId = await makeTask({ assigneeId: owner });
  const ruleId = randomUUID();
  createdRuleIds.push(ruleId);
  await fx.client.query(
    `INSERT INTO workflow_rules(id, org_id, name, trigger_type, trigger_config, action_type, action_config, created_by, is_active)
     VALUES ($1, $2, 'Comment and assign', 'task.status_changed', '{}'::jsonb, 'composite', $3::jsonb, $4, true)`,
    [
      ruleId,
      fx.orgId,
      JSON.stringify({
        actions: [
          { kind: 'add_comment', template: 'Handing off' },
          { kind: 'assign_to', user_id: target },
        ],
      }),
      owner,
    ],
  );

  await withHolder(async (holder, holderPid) => {
    await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [target]);
    await holder.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [fx.orgId, target]);

    let runPromise: Promise<unknown> | undefined;
    try {
      runPromise = handleWorkflowExecute({
        id: randomUUID(),
        name: 'workflow-execute',
        orgId: fx.orgId,
        data: { workflow_id: ruleId, org_id: fx.orgId, task_id: taskId, actor_user_id: owner },
      } as any);

      const waitingPid = await Promise.race([waitForBlockedSession(holderPid), runPromise.then(() => null)]);
      assert.ok(waitingPid !== null, 'workflow execution waited on target account lock');

      // Account must be held before any task lock or comment write touches the task row.
      await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE NOWAIT', [taskId]);
      await holder.query('COMMIT');
      await runPromise;
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await runPromise?.catch(() => undefined);
    }
  });

  const [row] = (await fx.client.query('SELECT assignee_id FROM tasks WHERE id = $1', [taskId])).rows;
  assert.equal(row.assignee_id, owner, 'deactivated target must not be assigned');

  // Also verify actor deactivation while waiting on actor account lock prevents running.
  const leavingActor = await fx.addPerson();
  const taskId2 = await makeTask({ assigneeId: owner });
  const commentRuleId = randomUUID();
  createdRuleIds.push(commentRuleId);
  await fx.client.query(
    `INSERT INTO workflow_rules(id, org_id, name, trigger_type, trigger_config, action_type, action_config, created_by, is_active)
     VALUES ($1, $2, 'Comment only', 'task.status_changed', '{}'::jsonb, 'add_comment', $3::jsonb, $4, true)`,
    [commentRuleId, fx.orgId, JSON.stringify({ actions: [{ kind: 'add_comment', template: 'Should skip' }] }), owner],
  );
  await withHolder(async (holder, holderPid) => {
    await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [leavingActor]);
    await holder.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [fx.orgId, leavingActor]);

    const runPromise = handleWorkflowExecute({
      id: randomUUID(),
      name: 'workflow-execute',
      orgId: fx.orgId,
      data: { workflow_id: commentRuleId, org_id: fx.orgId, task_id: taskId2, actor_user_id: leavingActor },
    } as any);

    const waitingPid = await Promise.race([waitForBlockedSession(holderPid), runPromise.then(() => null)]);
    assert.ok(waitingPid !== null, 'workflow execution waited on actor account lock');

    await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE NOWAIT', [taskId2]);
    await holder.query('COMMIT');
    await runPromise;
  });
  const comments = (await fx.client.query('SELECT id FROM task_comments WHERE task_id = $1', [taskId2])).rows;
  assert.equal(comments.length, 0, 'deactivated actor must not post workflow comment');
});

test('agent assign_task holds caller and assignee accounts before locking the task and refuses deactivated assignee', { skip, timeout: 60_000 }, async () => {
  const { owner } = fx.people;
  const target = await fx.addPerson();
  const taskId = await makeTask({ assigneeId: owner });
  const actionId = randomUUID();
  createdActionIds.push(actionId);
  const params = { task_identifier: taskId, assignee_name: target };
  await fx.client.query(
    `INSERT INTO agent_actions(id, org_id, user_id, source, action, params, approval_tier, approval_status, approved_by_user_id)
     VALUES ($1, $2, $3, 'native', 'assign_task', $4::jsonb, 'quick', 'approved', $3)`,
    [actionId, fx.orgId, owner, JSON.stringify(params)],
  );

  const outcome = await withHolder(async (holder, holderPid) => {
    await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [target]);
    await holder.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [fx.orgId, target]);

    let actionPromise: Promise<Awaited<ReturnType<typeof executeAction>>> | undefined;
    try {
      actionPromise = executeAction(actionId, 'assign_task', params, fx.orgId, owner);
      const waitingPid = await Promise.race([waitForBlockedSession(holderPid), actionPromise.then(() => null)]);
      assert.ok(waitingPid !== null, 'assign_task waited on assignee account lock');

      await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE NOWAIT', [taskId]);
      await holder.query('COMMIT');
      return await actionPromise;
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await actionPromise?.catch(() => undefined);
    }
  });

  assert.equal(outcome.success, false, 'deactivated assignee must be refused after waiting');
  const [row] = (await fx.client.query('SELECT assignee_id FROM tasks WHERE id = $1', [taskId])).rows;
  assert.equal(row.assignee_id, owner);
});

test('human MCP task_update holds caller and assignee accounts before locking the task and refuses deactivated assignee', { skip, timeout: 60_000 }, async () => {
  const { owner } = fx.people;
  const target = await fx.addPerson();
  const taskId = await makeTask({ assigneeId: owner });
  const ctx = { org_id: fx.orgId, user_id: owner, role: 'owner', scopes: ['read:tasks', 'write:tasks'] } as any;

  const result = await withHolder(async (holder, holderPid) => {
    await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [target]);
    await holder.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [fx.orgId, target]);

    let updatePromise: Promise<Awaited<ReturnType<typeof humanTaskUpdate>>> | undefined;
    try {
      updatePromise = humanTaskUpdate({ task_id: taskId, patch: { assignee_id: target } }, ctx);
      const waitingPid = await Promise.race([waitForBlockedSession(holderPid), updatePromise.then(() => null)]);
      assert.ok(waitingPid !== null, 'human task_update waited on assignee account lock');

      await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE NOWAIT', [taskId]);
      await holder.query('COMMIT');
      return await updatePromise;
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await updatePromise?.catch(() => undefined);
    }
  });

  assert.equal(result.isError, true, 'deactivated assignee must be refused by human task_update');
  const [row] = (await fx.client.query('SELECT assignee_id FROM tasks WHERE id = $1', [taskId])).rows;
  assert.equal(row.assignee_id, owner);
});

test('employee MCP task_update holds employee and assignee accounts before locking the task and refuses deactivated assignee', { skip, timeout: 60_000 }, async () => {
  const { owner } = fx.people;
  const target = await fx.addPerson();
  const employeeId = randomUUID();
  createdEmployeeIds.push(employeeId);
  await fx.addPerson({ kind: 'agent', agentEmployeeId: employeeId });
  const taskId = await makeTask({ assigneeId: owner });
  const empCtx = {
    org_id: fx.orgId,
    employee_id: employeeId,
    employee_slug: `emp-${employeeId.slice(0, 8)}`,
    trust_level: 'autonomous',
  } as any;

  const result = await withHolder(async (holder, holderPid) => {
    await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [target]);
    await holder.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [fx.orgId, target]);

    let updatePromise: Promise<Awaited<ReturnType<typeof executeTaskUpdate>>> | undefined;
    try {
      updatePromise = executeTaskUpdate({ task_id: taskId, patch: { assignee_id: target } }, empCtx);
      const waitingPid = await Promise.race([waitForBlockedSession(holderPid), updatePromise.then(() => null)]);
      assert.ok(waitingPid !== null, 'employee task_update waited on assignee account lock');

      await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE NOWAIT', [taskId]);
      await holder.query('COMMIT');
      return await updatePromise;
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await updatePromise?.catch(() => undefined);
    }
  });

  assert.equal(result.isError, true, 'deactivated assignee must be refused by employee task_update');
  const [row] = (await fx.client.query('SELECT assignee_id FROM tasks WHERE id = $1', [taskId])).rows;
  assert.equal(row.assignee_id, owner);
});

test('closing a recurring task holds its present assignee before locking the task and drops a departed assignee on the copy', { skip, timeout: 60_000 }, async () => {
  const { owner } = fx.people;
  const humanCtx = { org_id: fx.orgId, user_id: owner, role: 'owner', scopes: ['read:tasks', 'write:tasks'] } as any;

  const cases: Array<{ name: string; close: (taskId: string) => Promise<void> }> = [
    {
      name: 'REST PATCH',
      close: async (taskId) => {
        const res = await fx.request(owner, 'PATCH', `/api/tasks/${taskId}`, { status: 'done' });
        assert.equal(res.status, 200, await res.clone().text());
      },
    },
    {
      name: 'bulk update',
      close: async (taskId) => {
        const res = await bulkUpdateTasks({ task_ids: [taskId], updates: { status: 'done' } }, { orgId: fx.orgId, userId: owner });
        assert.deepEqual(res.updated_ids, [taskId]);
      },
    },
    {
      name: 'human MCP transition',
      close: async (taskId) => {
        const res = await humanTaskTransition({ task_id: taskId, status: 'done' }, humanCtx);
        assert.equal(res.isError ?? false, false);
      },
    },
    {
      name: 'agent update_task_status',
      close: async (taskId) => {
        const actionId = randomUUID();
        createdActionIds.push(actionId);
        const params = { task_identifier: taskId, new_status: 'done' };
        await fx.client.query(
          `INSERT INTO agent_actions(id, org_id, user_id, source, action, params, approval_tier, approval_status, approved_by_user_id)
           VALUES ($1, $2, $3, 'native', 'update_task_status', $4::jsonb, 'quick', 'approved', $3)`,
          [actionId, fx.orgId, owner, JSON.stringify(params)],
        );
        const outcome = await executeAction(actionId, 'update_task_status', params, fx.orgId, owner);
        assert.equal(outcome.success, true, outcome.error ?? 'update_task_status failed');
      },
    },
  ];

  for (const item of cases) {
    const presentAssignee = await fx.addPerson();
    const taskId = await makeTask({ assigneeId: presentAssignee, status: 'in_progress', recurrence: 'weekly' });

    await withHolder(async (holder, holderPid) => {
      await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [presentAssignee]);
      await holder.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [fx.orgId, presentAssignee]);

      let closePromise: Promise<void> | undefined;
      try {
        closePromise = item.close(taskId);
        const waitingPid = await Promise.race([waitForBlockedSession(holderPid), closePromise.then(() => null)]);
        assert.ok(waitingPid !== null, `${item.name} waited on present assignee account lock`);

        await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE NOWAIT', [taskId]);
        await holder.query('COMMIT');
        await closePromise;
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        await closePromise?.catch(() => undefined);
      }
    });

    const clones = (await fx.client.query(
      'SELECT id, assignee_id FROM tasks WHERE org_id = $1 AND recurrence_source_id = $2',
      [fx.orgId, taskId],
    )).rows;
    assert.equal(clones.length, 1, `${item.name} created the next recurring copy`);
    assert.equal(clones[0].assignee_id, null, `${item.name} dropped departed assignee on the next copy`);
  }
});

test('undoing create_task and update_task_status holds the asking person account before locking the task', { skip, timeout: 60_000 }, async () => {
  // 1. Undo of create_task: hold actor account before task lock, refuse if deactivated.
  const actor1 = await fx.addPerson();
  const createdTaskId = await makeTask({ assigneeId: actor1, createdBy: actor1 });
  const createActionId = randomUUID();
  createdActionIds.push(createActionId);
  await fx.client.query(
    `INSERT INTO agent_actions(id, org_id, user_id, source, action, params, approval_tier, approval_status, approved_by_user_id, result, before_state, after_state, executed_at)
     VALUES ($1, $2, $3, 'native', 'create_task', '{}'::jsonb, 'quick', 'approved', $3, $4::jsonb, '{}'::jsonb, $4::jsonb, now())`,
    [createActionId, fx.orgId, actor1, JSON.stringify({ task_id: createdTaskId })],
  );

  const createUndoRes = await withHolder(async (holder, holderPid) => {
    await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [actor1]);
    await holder.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [fx.orgId, actor1]);

    let undoPromise: Promise<Response> | undefined;
    try {
      undoPromise = fx.request(actor1, 'POST', `/api/agent/actions/${createActionId}/undo`);
      const waitingPid = await Promise.race([waitForBlockedSession(holderPid), undoPromise.then(() => null)]);
      assert.ok(waitingPid !== null, 'create_task undo waited on actor account lock');

      await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE NOWAIT', [createdTaskId]);
      await holder.query('COMMIT');
      return await undoPromise;
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await undoPromise?.catch(() => undefined);
    }
  });
  assert.equal(createUndoRes.status, 404, 'deactivated actor cannot undo create_task');
  const [stillLive] = (await fx.client.query('SELECT is_deleted FROM tasks WHERE id = $1', [createdTaskId])).rows;
  assert.equal(stillLive.is_deleted, false);

  // 2. Undo of update_task_status: hold actor account before task lock, refuse if deactivated.
  const actor2 = await fx.addPerson();
  const statusTaskId = await makeTask({ assigneeId: actor2, status: 'in_progress', createdBy: actor2 });
  const statusActionId = randomUUID();
  createdActionIds.push(statusActionId);
  await fx.client.query(
    `INSERT INTO agent_actions(id, org_id, user_id, source, action, params, approval_tier, approval_status, approved_by_user_id, result, before_state, after_state, executed_at)
     VALUES ($1, $2, $3, 'native', 'update_task_status', '{}'::jsonb, 'quick', 'approved', $3, $4::jsonb, $5::jsonb, $6::jsonb, now())`,
    [
      statusActionId,
      fx.orgId,
      actor2,
      JSON.stringify({ task_id: statusTaskId }),
      JSON.stringify({ status: 'todo', task_id: statusTaskId }),
      JSON.stringify({ status: 'in_progress', task_id: statusTaskId }),
    ],
  );

  const statusUndoRes = await withHolder(async (holder, holderPid) => {
    await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [actor2]);
    await holder.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [fx.orgId, actor2]);

    let undoPromise: Promise<Response> | undefined;
    try {
      undoPromise = fx.request(actor2, 'POST', `/api/agent/actions/${statusActionId}/undo`);
      const waitingPid = await Promise.race([waitForBlockedSession(holderPid), undoPromise.then(() => null)]);
      assert.ok(waitingPid !== null, 'update_task_status undo waited on actor account lock');

      await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE NOWAIT', [statusTaskId]);
      await holder.query('COMMIT');
      return await undoPromise;
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await undoPromise?.catch(() => undefined);
    }
  });
  assert.equal(statusUndoRes.status, 404, 'deactivated actor cannot undo update_task_status');
  const [stillInProgress] = (await fx.client.query('SELECT status FROM tasks WHERE id = $1', [statusTaskId])).rows;
  assert.equal(stillInProgress.status, 'in_progress');
});

test('PATCH setting recurrence and done together holds the assignee first, and restarts when recurrence appears before the lock', { skip, timeout: 60_000 }, async () => {
  const { owner } = fx.people;

  // 1. Setting recurrence + status=done in one PATCH must hold the task's assignee before locking the task.
  const assignee1 = await fx.addPerson();
  const taskId1 = await makeTask({ assigneeId: assignee1, status: 'in_progress', recurrence: null });
  await withHolder(async (holder, holderPid) => {
    await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [assignee1]);
    let patchPromise: Promise<Response> | undefined;
    try {
      patchPromise = fx.request(owner, 'PATCH', `/api/tasks/${taskId1}`, { recurrence: 'weekly', status: 'done' });
      const waitingPid = await Promise.race([waitForBlockedSession(holderPid), patchPromise.then(() => null)]);
      assert.ok(waitingPid !== null, 'PATCH setting recurrence+done waited on assignee account lock');

      await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE NOWAIT', [taskId1]);
      await holder.query('ROLLBACK');
      const res = await patchPromise;
      assert.equal(res.status, 200, await res.clone().text());
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await patchPromise?.catch(() => undefined);
    }
  });

  // 2. Preliminary read sees non-recurring task; while PATCH waits on owner, another writer enables recurrence.
  // PATCH must release the task lock and restart holding [owner, assignee2] instead of locking assignee2 after tasks.
  const assignee2 = await fx.addPerson();
  const taskId2 = await makeTask({ assigneeId: assignee2, status: 'in_progress', recurrence: null });
  const holder2 = new pg.Client({ connectionString: dbUrl! });
  await holder2.connect();
  try {
    await holder2.query('BEGIN');
    const [{ pid: holder2Pid }] = (await holder2.query('SELECT pg_backend_pid() AS pid')).rows;
    await holder2.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [assignee2]);

    await withHolder(async (holder1, holder1Pid) => {
      await holder1.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [owner]);
      await holder1.query("UPDATE tasks SET recurrence = 'weekly' WHERE id = $1", [taskId2]);

      let patchPromise: Promise<Response> | undefined;
      try {
        patchPromise = fx.request(owner, 'PATCH', `/api/tasks/${taskId2}`, { status: 'done' });
        const waitingOnOwner = await Promise.race([waitForBlockedSession(holder1Pid), patchPromise.then(() => null)]);
        assert.ok(waitingOnOwner !== null, 'PATCH waited on owner lock before reading locked task');

        await holder1.query('COMMIT');
        const waitingOnAssignee = await Promise.race([waitForBlockedSession(Number(holder2Pid)), patchPromise.then(() => null)]);
        assert.ok(waitingOnAssignee !== null, 'PATCH restarted and waited on newly needed assignee lock');

        await holder2.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE NOWAIT', [taskId2]);
        await holder2.query('ROLLBACK');
        const res = await patchPromise;
        assert.equal(res.status, 200, await res.clone().text());
      } finally {
        await holder1.query('ROLLBACK').catch(() => undefined);
        await holder2.query('ROLLBACK').catch(() => undefined);
        await patchPromise?.catch(() => undefined);
      }
    });
  } finally {
    await holder2.query('ROLLBACK').catch(() => undefined);
    await holder2.end();
  }
});

test('employee MCP task_update holds mentioned recipients before locking the task', { skip, timeout: 60_000 }, async () => {
  const { owner } = fx.people;
  const mentioned = await fx.addPerson();
  const employeeId = randomUUID();
  createdEmployeeIds.push(employeeId);
  await fx.addPerson({ kind: 'agent', agentEmployeeId: employeeId });
  const taskId = await makeTask({ assigneeId: mentioned });
  const empCtx = {
    org_id: fx.orgId,
    employee_id: employeeId,
    employee_slug: `emp-mention-${employeeId.slice(0, 8)}`,
    trust_level: 'autonomous',
  } as any;
  const prevMentions = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
  try {
    const result = await withHolder(async (holder, holderPid) => {
      await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [mentioned]);
      let updatePromise: Promise<Awaited<ReturnType<typeof executeTaskUpdate>>> | undefined;
      try {
        updatePromise = executeTaskUpdate(
          { task_id: taskId, patch: { description: `Please review [[deft:person:${mentioned}]]` } },
          empCtx,
        );
        const waitingPid = await Promise.race([waitForBlockedSession(holderPid), updatePromise.then(() => null)]);
        assert.ok(waitingPid !== null, 'employee task_update waited on mentioned recipient account lock');

        await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE NOWAIT', [taskId]);
        await holder.query('ROLLBACK');
        return await updatePromise;
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        await updatePromise?.catch(() => undefined);
      }
    });
    assert.equal(result.isError ?? false, false);
  } finally {
    if (prevMentions === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
    else process.env.DEFT_NATIVE_MENTIONS_ENABLED = prevMentions;
  }
});

test('employee MCP task_update rechecks deleted project, restricted task, and source reader after holding accounts', { skip, timeout: 60_000 }, async () => {
  const { owner, member } = fx.people;
  const employeeId = randomUUID();
  createdEmployeeIds.push(employeeId);
  const empUserId = await fx.addPerson({ kind: 'agent', agentEmployeeId: employeeId });
  const empCtx = {
    org_id: fx.orgId,
    employee_id: employeeId,
    employee_slug: `emp-recheck-${employeeId.slice(0, 8)}`,
    trust_level: 'autonomous',
  } as any;

  // 1. Project deleted while waiting on account lock.
  const tempProj = randomUUID();
  await fx.client.query(`INSERT INTO projects(id, org_id, name, prefix) VALUES ($1, $2, 'TempDel', 'TDL')`, [tempProj, fx.orgId]);
  const projTaskId = randomUUID();
  taskSeq += 10;
  await fx.client.query(
    `INSERT INTO tasks(id, org_id, project_id, number, title, status, priority, created_by, assignee_id)
     VALUES ($1, $2, $3, $4, 'Project delete race', 'todo', 'p2', $5, $5)`,
    [projTaskId, fx.orgId, tempProj, taskSeq, owner],
  );
  const resProj = await withHolder(async (holder, holderPid) => {
    await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [empUserId]);
    await holder.query('UPDATE projects SET is_deleted = true WHERE id = $1', [tempProj]);
    let p: Promise<Awaited<ReturnType<typeof executeTaskUpdate>>> | undefined;
    try {
      p = executeTaskUpdate({ task_id: projTaskId, patch: { status: 'in_progress' } }, empCtx);
      const waitingPid = await Promise.race([waitForBlockedSession(holderPid), p.then(() => null)]);
      assert.ok(waitingPid !== null, 'employee task_update waited on employee account lock');
      await holder.query('COMMIT');
      return await p;
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await p?.catch(() => undefined);
    }
  });
  assert.equal(resProj.isError, true, 'must refuse update after project soft-delete during wait');
  assert.equal((await fx.client.query('SELECT status FROM tasks WHERE id = $1', [projTaskId])).rows[0].status, 'todo');

  // 2. Task restricted away from employee and source reader while waiting on account lock.
  const restrictTaskId = await makeTask({ assigneeId: owner, status: 'todo' });
  const resRestrict = await withHolder(async (holder, holderPid) => {
    await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [empUserId]);
    await holder.query(
      'UPDATE tasks SET metadata = $1::jsonb WHERE id = $2',
      [JSON.stringify({ visibility: 'restricted', visible_user_ids: [owner] }), restrictTaskId],
    );
    let p: Promise<Awaited<ReturnType<typeof executeTaskUpdate>>> | undefined;
    try {
      p = executeTaskUpdate(
        { task_id: restrictTaskId, patch: { status: 'in_progress' } },
        empCtx,
        { sourceReaderUserId: member },
      );
      const waitingPid = await Promise.race([waitForBlockedSession(holderPid), p.then(() => null)]);
      assert.ok(waitingPid !== null, 'employee task_update waited on employee account lock');
      await holder.query('COMMIT');
      return await p;
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await p?.catch(() => undefined);
    }
  });
  assert.equal(resRestrict.isError, true, 'must refuse update after task restriction during wait');
  assert.equal((await fx.client.query('SELECT status FROM tasks WHERE id = $1', [restrictTaskId])).rows[0].status, 'todo');
});

test('workflow execution rechecks task writability under lease claim and restarts when a dependent assignee changes', { skip, timeout: 60_000 }, async () => {
  const { owner } = fx.people;

  // 1. Deleted task while waiting under a real job_queue lease token must not receive a comment.
  const taskDeletedId = await makeTask({ assigneeId: owner });
  const commentRuleId = randomUUID();
  createdRuleIds.push(commentRuleId);
  await fx.client.query(
    `INSERT INTO workflow_rules(id, org_id, name, trigger_type, trigger_config, action_type, action_config, created_by, is_active)
     VALUES ($1, $2, 'Lease comment', 'task.status_changed', '{}'::jsonb, 'add_comment', $3::jsonb, $4, true)`,
    [commentRuleId, fx.orgId, JSON.stringify({ actions: [{ kind: 'add_comment', template: 'After delete' }] }), owner],
  );
  const jobId1 = randomUUID();
  const lockToken1 = randomUUID();
  await fx.client.query(
    `INSERT INTO job_queue(id, queue, name, org_id, data, status, lock_token, lock_expires_at)
     VALUES ($1, 'agent-jobs', 'workflow-execute', $2, $3::jsonb, 'running', $4, now() + interval '5 minutes')`,
    [jobId1, fx.orgId, JSON.stringify({ workflow_id: commentRuleId, org_id: fx.orgId, task_id: taskDeletedId, actor_user_id: owner }), lockToken1],
  );
  await withHolder(async (holder, holderPid) => {
    await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [owner]);
    await holder.query('UPDATE tasks SET is_deleted = true WHERE id = $1', [taskDeletedId]);
    let runPromise: Promise<unknown> | undefined;
    try {
      runPromise = handleWorkflowExecute({
        id: jobId1,
        name: 'workflow-execute',
        orgId: fx.orgId,
        lockToken: lockToken1,
        data: { workflow_id: commentRuleId, org_id: fx.orgId, task_id: taskDeletedId, actor_user_id: owner },
      } as any);
      const waitingPid = await Promise.race([waitForBlockedSession(holderPid), runPromise.then(() => null)]);
      assert.ok(waitingPid !== null, 'workflow with lease token waited on actor account lock');
      await holder.query('COMMIT');
      await runPromise;
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await runPromise?.catch(() => undefined);
    }
  });
  assert.equal((await fx.client.query('SELECT id FROM task_comments WHERE task_id = $1', [taskDeletedId])).rows.length, 0, 'deleted task must not receive workflow comment');

  // 2. Dependent reassigned after initial read -> workflow rolls back and restarts holding the new recipient before blocker task.
  const blockerId = await makeTask({ assigneeId: owner, status: 'done' });
  const depId = await makeTask({ assigneeId: null, status: 'todo' });
  await fx.client.query('UPDATE tasks SET assignee_id = NULL WHERE id = $1', [depId]);
  await fx.client.query(
    `INSERT INTO task_relationships(id, source_task_id, target_task_id, type) VALUES ($1, $2, $3, 'blocks')`,
    [randomUUID(), blockerId, depId],
  );
  const newRecipient = await fx.addPerson();
  const unblockRuleId = randomUUID();
  createdRuleIds.push(unblockRuleId);
  await fx.client.query(
    `INSERT INTO workflow_rules(id, org_id, name, trigger_type, trigger_config, action_type, action_config, created_by, is_active)
     VALUES ($1, $2, 'Comment and unblock', 'task.status_changed', '{}'::jsonb, 'composite', $3::jsonb, $4, true)`,
    [
      unblockRuleId,
      fx.orgId,
      JSON.stringify({ actions: [{ kind: 'add_comment', template: 'Blocker finished' }, { kind: 'unblock_dependents' }] }),
      owner,
    ],
  );
  const jobId2 = randomUUID();
  const lockToken2 = randomUUID();
  await fx.client.query(
    `INSERT INTO job_queue(id, queue, name, org_id, data, status, lock_token, lock_expires_at)
     VALUES ($1, 'agent-jobs', 'workflow-execute', $2, $3::jsonb, 'running', $4, now() + interval '5 minutes')`,
    [jobId2, fx.orgId, JSON.stringify({ workflow_id: unblockRuleId, org_id: fx.orgId, task_id: blockerId, actor_user_id: owner }), lockToken2],
  );

  const holder2 = new pg.Client({ connectionString: dbUrl! });
  await holder2.connect();
  try {
    await withHolder(async (holder1, holder1Pid) => {
      await holder1.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [owner]);
      let runPromise: Promise<unknown> | undefined;
      try {
        runPromise = handleWorkflowExecute({
          id: jobId2,
          name: 'workflow-execute',
          orgId: fx.orgId,
          lockToken: lockToken2,
          data: { workflow_id: unblockRuleId, org_id: fx.orgId, task_id: blockerId, actor_user_id: owner },
        } as any);
        const waitingOnOwner = await Promise.race([waitForBlockedSession(holder1Pid), runPromise.then(() => null)]);
        assert.ok(waitingOnOwner !== null, 'workflow waited on owner account lock');

        // Reassign dependent after initial read and hold the new recipient's account before releasing owner.
        await fx.client.query('UPDATE tasks SET assignee_id = $1 WHERE id = $2', [newRecipient, depId]);
        await holder2.query('BEGIN');
        const [{ pid: holder2Pid }] = (await holder2.query('SELECT pg_backend_pid() AS pid')).rows;
        await holder2.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [newRecipient]);
        await holder1.query('COMMIT');

        const waitingOnRecipient = await Promise.race([waitForBlockedSession(Number(holder2Pid)), runPromise.then(() => null)]);
        assert.ok(waitingOnRecipient !== null, 'workflow waited on newly assigned dependent recipient lock');

        // Blocker task must NOT be held while waiting on the new recipient's account.
        await holder2.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE NOWAIT', [blockerId]);
        await holder2.query('ROLLBACK');
        await runPromise;
      } finally {
        await holder1.query('ROLLBACK').catch(() => undefined);
        await holder2.query('ROLLBACK').catch(() => undefined);
        await runPromise?.catch(() => undefined);
      }
    });
  } finally {
    await holder2.query('ROLLBACK').catch(() => undefined);
    await holder2.end();
  }
  assert.equal((await fx.client.query('SELECT id FROM task_comments WHERE task_id = $1', [blockerId])).rows.length, 1, 'restarted workflow posts comment once');
  assert.equal((await fx.client.query("SELECT id FROM notifications WHERE org_id = $1 AND user_id = $2 AND metadata->>'subtype' = 'unblocked'", [fx.orgId, newRecipient])).rows.length, 1, 'restarted workflow notifies new dependent assignee');
});

async function afterTaskWait<T>(taskId: string, start: () => Promise<T>, change: (client: pg.Client) => Promise<unknown>) {
  return withHolder(async (holder, pid) => {
    await holder.query('SELECT id FROM tasks WHERE org_id = $1 AND id = $2 FOR UPDATE', [fx.orgId, taskId]);
    const work = start();
    try {
      assert.ok(await Promise.race([waitForBlockedSession(pid), work.then(() => null)]), 'worker waited for the task');
      await change(holder);
      await holder.query('COMMIT');
      return await work;
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await work.catch(() => undefined);
    }
  });
}

for (const worker of ['workflow', 'GitHub'] as const) {
  test(`${worker} reads the project after waiting for the task row`, { skip, timeout: 30_000 }, async () => {
    const taskId = await makeTask();
    const number = taskSeq;
    const rule = randomUUID();
    const actor = fx.people.owner;
    if (worker === 'workflow') {
      createdRuleIds.push(rule);
      await fx.client.query(
        `INSERT INTO workflow_rules(id, org_id, name, trigger_type, trigger_config, action_type, action_config, created_by, is_active)
         VALUES ($1, $2, 'Waiting comment', 'task.status_changed', '{}', 'add_comment', '{"template":"Waiting"}', $3, true)`,
        [rule, fx.orgId, actor]);
    }
    try {
      await afterTaskWait<unknown>(taskId, () => worker === 'workflow'
        ? handleWorkflowExecute({
          id: randomUUID(), name: 'workflow-execute', orgId: fx.orgId,
          data: { workflow_id: rule, org_id: fx.orgId, task_id: taskId, actor_user_id: actor },
        } as Parameters<typeof handleWorkflowExecute>[0])
        : closeTasksForMergedPR({ org_id: fx.orgId, title: `Fixes ORD-${number}`, pr_number: 121, connected_by: actor, body: null, url: null }),
      holder => holder.query('UPDATE projects SET is_deleted = true WHERE org_id = $1 AND id = $2', [fx.orgId, projectId]));
      assert.equal((await fx.client.query('SELECT status FROM tasks WHERE id = $1', [taskId])).rows[0].status, 'todo');
      assert.equal((await fx.client.query('SELECT id FROM task_comments WHERE task_id = $1', [taskId])).rowCount, 0);
    } finally {
      await fx.client.query('UPDATE projects SET is_deleted = false WHERE org_id = $1 AND id = $2', [fx.orgId, projectId]);
    }
  });
}

test('GitHub makes the next occurrence when a task starts repeating during the task wait', { skip, timeout: 30_000 }, async () => {
  const taskId = await makeTask();
  const closed = await afterTaskWait(taskId, () => closeTasksForMergedPR({
    org_id: fx.orgId, title: `Fixes ORD-${taskSeq}`, pr_number: 122, connected_by: fx.people.owner, body: null, url: null,
  }), holder => holder.query("UPDATE tasks SET recurrence = 'weekly' WHERE org_id = $1 AND id = $2", [fx.orgId, taskId]));
  assert.deepEqual(closed.closed_task_ids, [taskId]);
  assert.equal((await fx.client.query('SELECT id FROM tasks WHERE org_id = $1 AND recurrence_source_id = $2', [fx.orgId, taskId])).rowCount, 1);
});

test('GitHub PR closure rechecks actor and project after holding accounts and skips extra transaction for nonrecurring tasks', { skip, timeout: 60_000 }, async (t) => {
  const { owner } = fx.people;
  // Pick a dedicated project so PR ref matching is isolated.
  const ghProj = randomUUID();
  const letters = Array.from({ length: 4 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join('');
  const prefix = `GH${letters}`;
  await fx.client.query(`INSERT INTO projects(id, org_id, name, prefix) VALUES ($1, $2, 'GH Sync', $3)`, [ghProj, fx.orgId, prefix]);

  // 1. Project deleted while GitHub closure waits on actor account lock -> task must not close.
  const taskId1 = randomUUID();
  await fx.client.query(
    `INSERT INTO tasks(id, org_id, project_id, number, title, status, priority, created_by, assignee_id)
     VALUES ($1, $2, $3, 1, 'GH deleted project', 'in_progress', 'p2', $4, $4)`,
    [taskId1, fx.orgId, ghProj, owner],
  );
  // pickActorUserId prefers any active agent member in org, else earliest active org member.
  const { rows: agentMembers } = await fx.client.query(
    `SELECT u.id FROM users u JOIN org_members om ON om.user_id = u.id
     WHERE om.org_id = $1 AND om.is_active = true AND u.is_agent = true
     ORDER BY u.id`,
    [fx.orgId],
  );
  const ghActorIds = agentMembers.length > 0
    ? agentMembers.map((r) => r.id as string)
    : [(await fx.client.query(
      'SELECT user_id AS id FROM org_members WHERE org_id = $1 AND is_active = true ORDER BY created_at ASC LIMIT 1',
      [fx.orgId],
    )).rows[0].id as string];
  const res1 = await withHolder(async (holder, holderPid) => {
    await holder.query('SELECT id FROM users WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE', [ghActorIds]);
    await holder.query('UPDATE projects SET is_deleted = true WHERE id = $1', [ghProj]);
    let p: Promise<Awaited<ReturnType<typeof closeTasksForMergedPR>>> | undefined;
    try {
      p = closeTasksForMergedPR({
        org_id: fx.orgId,
        pr_number: 101,
        title: `Fixes ${prefix}-1`,
        body: null,
        url: null,
        connected_by: owner,
      });
      const waitingPid = await Promise.race([waitForBlockedSession(holderPid), p.then(() => null)]);
      assert.ok(waitingPid !== null, 'GitHub closure waited on actor account lock');
      await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE NOWAIT', [taskId1]);
      await holder.query('COMMIT');
      return await p;
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await p?.catch(() => undefined);
    }
  });
  assert.deepEqual(res1.closed_task_ids, [], 'must not close task after project soft-delete during wait');
  assert.equal((await fx.client.query('SELECT status FROM tasks WHERE id = $1', [taskId1])).rows[0].status, 'in_progress');

  // 2. Actor deactivated while GitHub closure waits on actor account lock -> task must not close.
  await fx.client.query('UPDATE projects SET is_deleted = false WHERE id = $1', [ghProj]);
  const resDeactivated = await withHolder(async (holder, holderPid) => {
    await holder.query('SELECT id FROM users WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE', [ghActorIds]);
    await holder.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = ANY($2::text[])', [fx.orgId, ghActorIds]);
    let p: Promise<Awaited<ReturnType<typeof closeTasksForMergedPR>>> | undefined;
    try {
      p = closeTasksForMergedPR({
        org_id: fx.orgId,
        pr_number: 103,
        title: `Fixes ${prefix}-1`,
        body: null,
        url: null,
        connected_by: owner,
      });
      const waitingPid = await Promise.race([waitForBlockedSession(holderPid), p.then(() => null)]);
      assert.ok(waitingPid !== null, 'GitHub closure waited on actor account lock before deactivation');
      await holder.query('COMMIT');
      return await p;
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await p?.catch(() => undefined);
    }
  });
  await fx.client.query('UPDATE org_members SET is_active = true WHERE org_id = $1 AND user_id = ANY($2::text[])', [fx.orgId, ghActorIds]);
  assert.deepEqual(resDeactivated.closed_task_ids, [], 'must not close task after actor deactivated during wait');
  assert.equal((await fx.client.query('SELECT status FROM tasks WHERE id = $1', [taskId1])).rows[0].status, 'in_progress');

  // 3. Nonrecurring closure opens only 1 transaction (no extra recurrence copy transaction).
  const spy = t.mock.method(pg.Client.prototype, 'query');
  const startCalls = spy.mock.calls.length;
  const res2 = await closeTasksForMergedPR({
    org_id: fx.orgId,
    pr_number: 102,
    title: `Fixes ${prefix}-1`,
    body: null,
    url: null,
    connected_by: owner,
  });
  assert.deepEqual(res2.closed_task_ids, [taskId1]);
  const begins = spy.mock.calls.slice(startCalls)
    .filter((call) => call.this !== fx.client)
    .map((call) => {
      const q = call.arguments[0] as unknown as string | { text?: string };
      return typeof q === 'string' ? q : (q?.text ?? '');
    })
    .filter((sqlText) => /^\s*begin\b/i.test(sqlText));
  assert.equal(begins.length, 1, 'nonrecurring GitHub task closure must not open a second copy transaction');
});

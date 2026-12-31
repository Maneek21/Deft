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
    await fx.client.query('DELETE FROM task_assignees WHERE task_id IN (SELECT id FROM tasks WHERE org_id = $1)', [fx.orgId]);
    await fx.client.query('DELETE FROM tasks WHERE org_id = $1', [fx.orgId]);
    if (createdEmployeeIds.length) {
      await fx.client.query('DELETE FROM agent_employees WHERE id = ANY($1::text[])', [createdEmployeeIds]);
    }
    await fx.client.query('DELETE FROM projects WHERE id = $1', [projectId]);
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

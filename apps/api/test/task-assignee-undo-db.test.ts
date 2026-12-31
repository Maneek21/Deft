/**
 * Undoing an approved `assign_task` action restores the previous primary
 * assignee and restores any additional-assignee row that was removed when the
 * promoted person became primary — provided they may still hold the task —
 * while never leaving the restored primary duplicated in `task_assignees`.
 *
 * Run: DEFT_TEST_DATABASE_URL=... npx tsx --test test/task-assignee-undo-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { executeAction } from '../src/lib/agent-actions.js';
import { closeDb } from '../src/lib/db.js';
import { agentRoutes } from '../src/routes/agent.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
const projectId = randomUUID();
let fx: DrivesFixture;
const createdTasks: string[] = [];
const createdActions: string[] = [];

async function makeTask(primaryId: string | null, additionalIds: string[]) {
  const id = randomUUID();
  createdTasks.push(id);
  const num = createdTasks.length;
  await fx.client.query(
    `INSERT INTO tasks(id, org_id, project_id, number, title, status, created_by, assignee_id)
     VALUES ($1, $2, $3, $4, $5, 'todo', $6, $7)`,
    [id, fx.orgId, projectId, num, `Undo assignee ${num}`, fx.people.owner, primaryId],
  );
  for (const uid of additionalIds) {
    await fx.client.query(
      `INSERT INTO task_assignees(id, task_id, user_id) VALUES ($1, $2, $3)`,
      [randomUUID(), id, uid],
    );
  }
  return id;
}

async function runAssignTaskAction(taskId: string, assigneeUserId: string, actorUserId: string) {
  const actionId = randomUUID();
  createdActions.push(actionId);
  const params = { task_identifier: taskId, assignee_name: assigneeUserId };
  await fx.client.query(
    `INSERT INTO agent_actions(id, org_id, user_id, source, action, params, approval_tier, approval_status, approved_by_user_id)
     VALUES ($1, $2, $3, 'native', 'assign_task', $4::jsonb, 'quick', 'approved', $3)`,
    [actionId, fx.orgId, actorUserId, JSON.stringify(params)],
  );
  const outcome = await executeAction(actionId, 'assign_task', params, fx.orgId, actorUserId);
  assert.equal(outcome.success, true, outcome.error ?? 'assign_task failed');
  return actionId;
}

async function assigneeState(taskId: string) {
  const [task] = (await fx.client.query('SELECT assignee_id FROM tasks WHERE id = $1', [taskId])).rows;
  const extras = (await fx.client.query(
    'SELECT user_id FROM task_assignees WHERE task_id = $1 ORDER BY user_id',
    [taskId],
  )).rows.map((row) => row.user_id as string);
  return { primary: (task?.assignee_id as string | null) ?? null, extras };
}

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('assign-undo', {
    routes: [{ path: '/api/agent', app: agentRoutes }],
  });
  await fx.client.query(
    `INSERT INTO projects(id, org_id, name, prefix) VALUES ($1, $2, 'Undo', 'UND')`,
    [projectId, fx.orgId],
  );
});

after(async () => {
  if (!skip) {
    if (createdActions.length) {
      await fx.client.query('DELETE FROM audit_log WHERE org_id = $1', [fx.orgId]);
      await fx.client.query('DELETE FROM agent_actions WHERE id = ANY($1::text[])', [createdActions]);
    }
    if (createdTasks.length) {
      await fx.client.query('DELETE FROM task_activity WHERE task_id = ANY($1::text[])', [createdTasks]);
      await fx.client.query('DELETE FROM task_assignees WHERE task_id = ANY($1::text[])', [createdTasks]);
      await fx.client.query('DELETE FROM tasks WHERE id = ANY($1::text[])', [createdTasks]);
    }
    await fx.client.query('DELETE FROM projects WHERE id = $1', [projectId]);
    await fx.teardown();
  }
  await closeDb();
});

test('undoing assign_task restores the primary assignee and the removed additional assignee', { skip, timeout: 60_000 }, async () => {
  const { owner, member } = fx.people;
  const taskId = await makeTask(owner, [member]);

  const actionId = await runAssignTaskAction(taskId, member, owner);
  assert.deepEqual(await assigneeState(taskId), { primary: member, extras: [] });

  const undoRes = await fx.request(owner, 'POST', `/api/agent/actions/${actionId}/undo`);
  assert.equal(undoRes.status, 200, await undoRes.clone().text());
  assert.deepEqual(await assigneeState(taskId), { primary: owner, extras: [member] });
});

test('undoing assign_task does not restore an additional assignee who is no longer active in the workspace', { skip, timeout: 60_000 }, async () => {
  const { owner, member } = fx.people;
  const taskId = await makeTask(owner, [member]);

  const actionId = await runAssignTaskAction(taskId, member, owner);
  assert.deepEqual(await assigneeState(taskId), { primary: member, extras: [] });

  await fx.client.query(
    'UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2',
    [fx.orgId, member],
  );
  try {
    const undoRes = await fx.request(owner, 'POST', `/api/agent/actions/${actionId}/undo`);
    assert.equal(undoRes.status, 200, await undoRes.clone().text());
    assert.deepEqual(await assigneeState(taskId), { primary: owner, extras: [] });
  } finally {
    await fx.client.query(
      'UPDATE org_members SET is_active = true WHERE org_id = $1 AND user_id = $2',
      [fx.orgId, member],
    );
  }
});

test('undoing assign_task removes the restored primary from additional assignees if added there meanwhile', { skip, timeout: 60_000 }, async () => {
  const { owner, member } = fx.people;
  const taskId = await makeTask(owner, []);

  const actionId = await runAssignTaskAction(taskId, member, owner);
  await fx.client.query(
    'INSERT INTO task_assignees(id, task_id, user_id) VALUES ($1, $2, $3)',
    [randomUUID(), taskId, owner],
  );

  const undoRes = await fx.request(owner, 'POST', `/api/agent/actions/${actionId}/undo`);
  assert.equal(undoRes.status, 200, await undoRes.clone().text());
  assert.deepEqual(await assigneeState(taskId), { primary: owner, extras: [] });
});

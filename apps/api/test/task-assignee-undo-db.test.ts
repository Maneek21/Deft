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
import pg from 'pg';
import { executeAction } from '../src/lib/agent-actions.js';
import { closeDb } from '../src/lib/db.js';
import { agentRoutes } from '../src/routes/agent.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const dbUrl = safeTestDatabaseUrl();
const skip = !dbUrl;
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

async function waitUntilBlockedBy(holderPid: number, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { rows } = await fx.client.query(
      'SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
      [holderPid],
    );
    if (rows.length > 0) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

test('undoing assign_task holds accounts before the task and skips restoring a person who leaves while undo waits', { skip, timeout: 60_000 }, async () => {
  const { owner, member } = fx.people;
  const taskId = await makeTask(owner, [member]);

  const actionId = await runAssignTaskAction(taskId, member, owner);
  assert.deepEqual(await assigneeState(taskId), { primary: member, extras: [] });

  const holder = new pg.Client({ connectionString: dbUrl! });
  await holder.connect();
  try {
    await holder.query('BEGIN');
    const [{ pid: holderPid }] = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
    // House order step 1: hold the restored person's account and deactivate their membership.
    await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [member]);
    await holder.query(
      'UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2',
      [fx.orgId, member],
    );

    const undoPromise = fx.request(owner, 'POST', `/api/agent/actions/${actionId}/undo`);
    const blocked = await Promise.race([
      waitUntilBlockedBy(holderPid),
      undoPromise.then(() => false),
    ]);
    assert.equal(blocked, true, 'undo must wait on the restored person account lock before proceeding');

    // House order step 2: lock the task while still holding the account lock (no deadlock).
    await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE', [taskId]);
    await holder.query('COMMIT');

    const undoRes = await undoPromise;
    assert.equal(undoRes.status, 200, await undoRes.clone().text());
    assert.deepEqual(await assigneeState(taskId), { primary: owner, extras: [] });
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
    await fx.client.query(
      'UPDATE org_members SET is_active = true WHERE org_id = $1 AND user_id = $2',
      [fx.orgId, member],
    );
  }
});

test('undoing assign_task holds the former primary account and refuses if that person leaves while undo waits', { skip, timeout: 60_000 }, async () => {
  const { owner, member } = fx.people;
  const former = randomUUID();
  await fx.client.query(
    `INSERT INTO users(id, email, name) VALUES ($1, $2, 'Former Assignee')`,
    [former, `former-${former}@test.invalid`],
  );
  await fx.client.query(
    `INSERT INTO org_members(id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, 'member', true)`,
    [randomUUID(), fx.orgId, former],
  );

  const holder = new pg.Client({ connectionString: dbUrl! });
  await holder.connect();
  try {
    const taskId = await makeTask(former, [member]);
    const actionId = await runAssignTaskAction(taskId, member, owner);
    assert.deepEqual(await assigneeState(taskId), { primary: member, extras: [] });

    await holder.query('BEGIN');
    const [{ pid: holderPid }] = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
    await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [former]);
    await holder.query(
      'UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2',
      [fx.orgId, former],
    );

    const undoPromise = fx.request(owner, 'POST', `/api/agent/actions/${actionId}/undo`);
    const blocked = await Promise.race([
      waitUntilBlockedBy(holderPid),
      undoPromise.then(() => false),
    ]);
    assert.equal(blocked, true, 'undo must hold the former primary assignee account before locking the task');

    await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE', [taskId]);
    await holder.query('COMMIT');

    const undoRes = await undoPromise;
    assert.equal(undoRes.status, 409, await undoRes.clone().text());
    const body = await undoRes.json() as { code: string };
    assert.equal(body.code, 'UNDO_CONFLICT');
    assert.deepEqual(await assigneeState(taskId), { primary: member, extras: [] });
    const [act] = (await fx.client.query('SELECT undone_at FROM agent_actions WHERE id = $1', [actionId])).rows;
    assert.equal(act?.undone_at, null, 'refused undo must not stamp undone_at');
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
    await fx.client.query('DELETE FROM task_activity WHERE user_id = $1', [former]);
    await fx.client.query('DELETE FROM tasks WHERE assignee_id = $1', [former]);
    await fx.client.query('DELETE FROM org_members WHERE user_id = $1', [former]);
    await fx.client.query('DELETE FROM users WHERE id = $1', [former]);
  }
});

test('undoing assign_task refuses when the former primary is someone else personal agent', { skip, timeout: 60_000 }, async () => {
  const { owner, member } = fx.people;
  const agentUserId = randomUUID();
  const employeeId = randomUUID();
  await fx.client.query(
    `INSERT INTO users(id, email, name, kind, is_agent) VALUES ($1, $2, 'Member Agent', 'agent', true)`,
    [agentUserId, `agent-${agentUserId}@test.invalid`],
  );
  await fx.client.query(
    `INSERT INTO agent_employees(id, org_id, user_id, name, slug, role, system_prompt, runtime_kind, created_by, is_active, is_deleted, unhealthy)
     VALUES ($1, $2, $3, 'Member Agent', $4, 'custom', 'test', 'codex', $5, true, false, false)`,
    [employeeId, fx.orgId, agentUserId, `member-agent-${employeeId.slice(0, 8)}`, member],
  );
  try {
    const taskId = await makeTask(agentUserId, []);
    const actionId = await runAssignTaskAction(taskId, owner, owner);
    assert.deepEqual(await assigneeState(taskId), { primary: owner, extras: [] });

    const undoRes = await fx.request(owner, 'POST', `/api/agent/actions/${actionId}/undo`);
    assert.equal(undoRes.status, 409, await undoRes.clone().text());
    const body = await undoRes.json() as { code: string };
    assert.equal(body.code, 'UNDO_CONFLICT');
    assert.deepEqual(await assigneeState(taskId), { primary: owner, extras: [] });
    const [act] = (await fx.client.query('SELECT undone_at FROM agent_actions WHERE id = $1', [actionId])).rows;
    assert.equal(act?.undone_at, null);
  } finally {
    await fx.client.query('DELETE FROM task_activity WHERE task_id IN (SELECT id FROM tasks WHERE assignee_id = $1)', [agentUserId]);
    await fx.client.query('DELETE FROM agent_employees WHERE id = $1', [employeeId]);
    await fx.client.query('DELETE FROM tasks WHERE assignee_id = $1', [agentUserId]);
    await fx.client.query('DELETE FROM users WHERE id = $1', [agentUserId]);
  }
});

for (const [what, change] of [
  ['is removed', 'UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2'],
  ['is an administrator no more', "UPDATE org_members SET role = 'member' WHERE org_id = $1 AND user_id = $2"],
] as const) {
  test(`undoing assign_task answers as for a missing action when the caller ${what} while the undo waits`, { skip, timeout: 60_000 }, async () => {
    const { owner, member } = fx.people;
    const caller = await fx.addPerson({ role: 'admin' });
    const taskId = await makeTask(owner, []);
    // Somebody else asked for it: the caller may undo it only as an administrator.
    const actionId = await runAssignTaskAction(taskId, member, owner);
    const holder = new pg.Client({ connectionString: dbUrl! });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      const [{ pid: holderPid }] = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
      await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [caller]);
      await holder.query(change, [fx.orgId, caller]);

      const undo = fx.request(caller, 'POST', `/api/agent/actions/${actionId}/undo`);
      assert.equal(await Promise.race([waitUntilBlockedBy(holderPid), undo.then(() => false)]), true, 'the undo waits for the account');
      await holder.query('COMMIT');

      const answer = await undo;
      assert.equal(answer.status, 404, await answer.clone().text());
      assert.deepEqual(await assigneeState(taskId), { primary: member, extras: [] });
      const [action] = (await fx.client.query('SELECT undone_at FROM agent_actions WHERE id = $1', [actionId])).rows;
      assert.equal(action?.undone_at, null);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
  });
}

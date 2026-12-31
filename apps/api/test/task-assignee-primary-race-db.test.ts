/**
 * POST /api/tasks/:id/assignees checks `tasks.assignee_id` outside its
 * transaction without locking the task row, and PATCH /api/tasks/:id deletes
 * any matching `task_assignees` row only after committing the primary
 * reassignment. When both run concurrently for the same user, the user ends
 * up stored as both primary assignee (`tasks.assignee_id`) and additional
 * assignee (`task_assignees`), violating the no-duplication invariant.
 *
 * Run:
 *   DEFT_TEST_DATABASE_URL=... npx tsx --test test/task-assignee-primary-race-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const dbUrl = safeTestDatabaseUrl();
const skip = !dbUrl;
const projectId = randomUUID();
const taskId = randomUUID();
let fx: DrivesFixture;

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('assignee-race', {
    routes: [{ path: '/api/tasks', app: taskRoutes }],
  });
  await fx.client.query(
    `INSERT INTO projects(id, org_id, name, prefix) VALUES ($1, $2, 'Core', 'COR')`,
    [projectId, fx.orgId],
  );
  await fx.client.query(
    `INSERT INTO tasks(id, org_id, project_id, number, title, status, created_by, assignee_id)
     VALUES ($1, $2, $3, 1, 'Check transfer queue', 'todo', $4, $4)`,
    [taskId, fx.orgId, projectId, fx.people.owner],
  );
});

after(async () => {
  if (!skip) {
    await fx.client.query('DELETE FROM task_activity WHERE task_id = $1', [taskId]);
    await fx.client.query('DELETE FROM task_assignees WHERE task_id = $1', [taskId]);
    await fx.client.query('DELETE FROM tasks WHERE id = $1', [taskId]);
    await fx.client.query('DELETE FROM projects WHERE id = $1', [projectId]);
    await fx.teardown();
  }
  await closeDb();
});

test('concurrent primary reassignment and co-assignee add do not leave the same user in both places', { skip, timeout: 60_000 }, async () => {
  const { owner, member } = fx.people;
  // Hold an uncommitted unique-index entry on (taskId, member) so POST /assignees
  // passes its unlocked primary-assignee read and pauses right before inserting.
  const blocker = new pg.Client({ connectionString: dbUrl! });
  await blocker.connect();
  try {
    await blocker.query('BEGIN');
    const [{ pid: blockerPid }] = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows;
    await blocker.query(
      `INSERT INTO task_assignees(id, task_id, user_id) VALUES ($1, $2, $3)`,
      [randomUUID(), taskId, member],
    );

    const addCoAssignee = fx.request(owner, 'POST', `/api/tasks/${taskId}/assignees`, {
      user_id: member,
    });

    // Wait until POST /assignees has passed getVisibleTaskForOrg and is blocked on the insert.
    const deadline = Date.now() + 10_000;
    let waiting = false;
    while (Date.now() < deadline) {
      const { rows } = await fx.client.query(
        `SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`,
        [blockerPid],
      );
      if (rows.length > 0) {
        waiting = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(waiting, 'POST /assignees reached its insert without locking the task row');

    // While POST /assignees is in flight, PATCH reassigns primary assignee to `member`.
    // Wait briefly so an unserialized PATCH finishes before the blocker rolls back,
    // while a serialized PATCH waits on the task row lock without deadlocking the test.
    const patchPromise = fx.request(owner, 'PATCH', `/api/tasks/${taskId}`, {
      assignee_id: member,
    });
    await new Promise((r) => setTimeout(r, 250));

    // Release the unique-index blocker so both requests complete.
    await blocker.query('ROLLBACK');
    const [addRes, patchRes] = await Promise.all([addCoAssignee, patchPromise]);
    assert.equal(patchRes.status, 200, await patchRes.clone().text());
    assert.ok(addRes.status === 200 || addRes.status === 409, `unexpected status ${addRes.status}`);

    const [taskRow] = (await fx.client.query('SELECT assignee_id FROM tasks WHERE id = $1', [taskId])).rows;
    assert.equal(taskRow.assignee_id, member);

    const junctionRows = (await fx.client.query(
      'SELECT id, user_id FROM task_assignees WHERE task_id = $1 AND user_id = $2',
      [taskId, member],
    )).rows;
    assert.equal(
      junctionRows.length,
      0,
      `primary assignee ${member} must not also exist in task_assignees (found ${junctionRows.length} row)`,
    );
  } finally {
    await blocker.query('ROLLBACK').catch(() => undefined);
    await blocker.end();
  }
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

test('POST /:id/assignees locks account before task so it does not deadlock with account-then-task locks or PATCH', { skip, timeout: 60_000 }, async () => {
  const { owner, member } = fx.people;
  await fx.client.query('DELETE FROM task_assignees WHERE task_id = $1', [taskId]);
  await fx.client.query('UPDATE tasks SET assignee_id = $1 WHERE id = $2', [owner, taskId]);

  const holder = new pg.Client({ connectionString: dbUrl! });
  await holder.connect();
  try {
    await holder.query('BEGIN');
    const [{ pid: holderPid }] = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
    // House order step 1: lock the caller's account row before any task.
    await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [owner]);

    const postPromise = fx.request(owner, 'POST', `/api/tasks/${taskId}/assignees`, { user_id: member });
    assert.ok(await waitUntilBlockedBy(holderPid), 'POST /:id/assignees waited on holder account lock');

    // House order step 2: lock the task row while still holding the account row.
    // Without account-first locking in POST, POST holds the task and waits on users -> 40P01 deadlock.
    await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE', [taskId]);
    await holder.query('ROLLBACK');

    const postRes = await postPromise;
    assert.equal(postRes.status, 200, await postRes.clone().text());
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
  }

  // Concurrent PATCH and POST serialize without circular waits or duplicate rows.
  await fx.client.query('DELETE FROM task_assignees WHERE task_id = $1', [taskId]);
  await fx.client.query('UPDATE tasks SET assignee_id = $1 WHERE id = $2', [owner, taskId]);
  const [patchRes, postRes] = await Promise.all([
    fx.request(owner, 'PATCH', `/api/tasks/${taskId}`, { assignee_id: member }),
    fx.request(owner, 'POST', `/api/tasks/${taskId}/assignees`, { user_id: member }),
  ]);
  assert.equal(patchRes.status, 200, await patchRes.clone().text());
  assert.ok(postRes.status === 200 || postRes.status === 409, `unexpected POST status ${postRes.status}`);
  const extras = (await fx.client.query('SELECT id FROM task_assignees WHERE task_id = $1 AND user_id = $2', [taskId, member])).rows;
  assert.equal(extras.length, 0);
});

test('DELETE /:id/assignees/:userId locks account then task before task_assignees so it does not deadlock with PATCH', { skip, timeout: 60_000 }, async () => {
  const { owner, member } = fx.people;
  await fx.client.query('DELETE FROM task_assignees WHERE task_id = $1', [taskId]);
  await fx.client.query('UPDATE tasks SET assignee_id = $1 WHERE id = $2', [owner, taskId]);
  await fx.client.query('INSERT INTO task_assignees(id, task_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), taskId, member]);

  const holder = new pg.Client({ connectionString: dbUrl! });
  await holder.connect();
  try {
    await holder.query('BEGIN');
    const [{ pid: holderPid }] = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
    // House order steps 1 & 2: account -> task.
    await holder.query('SELECT id FROM users WHERE id = $1 FOR KEY SHARE', [owner]);
    await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE', [taskId]);

    const delPromise = fx.request(owner, 'DELETE', `/api/tasks/${taskId}/assignees/${member}`);
    assert.ok(await waitUntilBlockedBy(holderPid), 'DELETE /:id/assignees/:userId waited on holder task lock');

    // House order step 3: delete the task_assignees row while holding the task row.
    // Without task-before-assignee locking in DELETE, DELETE holds task_assignees and waits on tasks -> 40P01 deadlock.
    await holder.query('DELETE FROM task_assignees WHERE task_id = $1 AND user_id = $2', [taskId, member]);
    await holder.query('COMMIT');

    const delRes = await delPromise;
    assert.equal(delRes.status, 404, await delRes.clone().text());
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
  }

  // Concurrent PATCH and DELETE serialize cleanly without 500 or circular waits.
  for (let round = 0; round < 3; round += 1) {
    await fx.client.query('DELETE FROM task_assignees WHERE task_id = $1', [taskId]);
    await fx.client.query('UPDATE tasks SET assignee_id = $1 WHERE id = $2', [owner, taskId]);
    await fx.client.query('INSERT INTO task_assignees(id, task_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), taskId, member]);
    const [patchRes, delRes] = await Promise.all([
      fx.request(owner, 'PATCH', `/api/tasks/${taskId}`, { assignee_id: member }),
      fx.request(owner, 'DELETE', `/api/tasks/${taskId}/assignees/${member}`),
    ]);
    assert.equal(patchRes.status, 200, await patchRes.clone().text());
    assert.ok(delRes.status === 200 || delRes.status === 404, `unexpected DELETE status ${delRes.status}`);
    const [taskRow] = (await fx.client.query('SELECT assignee_id FROM tasks WHERE id = $1', [taskId])).rows;
    assert.equal(taskRow.assignee_id, member);
    const extras = (await fx.client.query('SELECT id FROM task_assignees WHERE task_id = $1 AND user_id = $2', [taskId, member])).rows;
    assert.equal(extras.length, 0);
  }
});

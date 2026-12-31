/**
 * Verifies lock order (account -> task -> task_assignees) and inside-lock
 * re-checks across POST /:id/assignees, DELETE /:id/assignees/:userId, and
 * PATCH /:id so the same account is never left in both tasks.assignee_id and
 * task_assignees and inactive accounts are not added while waiting on locks.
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

async function waitForBlockedPid(holderPid: number, timeoutMs = 10_000): Promise<number | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { rows } = await fx.client.query(
      'SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) LIMIT 1',
      [holderPid],
    );
    if (rows.length > 0) return Number(rows[0].pid);
    await new Promise((r) => setTimeout(r, 25));
  }
  return null;
}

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

test('concurrent primary reassignment and co-assignee add serialize on the task lock without duplicate rows', { skip, timeout: 60_000 }, async () => {
  const { owner, member } = fx.people;
  await fx.client.query('DELETE FROM task_assignees WHERE task_id = $1', [taskId]);
  await fx.client.query('UPDATE tasks SET assignee_id = $1 WHERE id = $2', [owner, taskId]);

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
    const postPid = await waitForBlockedPid(blockerPid);
    assert.ok(postPid !== null, 'POST /:id/assignees waited on the blocker unique-index entry');

    // Start PATCH while POST holds the task lock and waits on blocker; prove PATCH blocks on POST's backend pid.
    const patchPromise = fx.request(owner, 'PATCH', `/api/tasks/${taskId}`, {
      assignee_id: member,
    });
    const patchPid = await Promise.race([
      waitForBlockedPid(postPid),
      patchPromise.then(() => null),
    ]);
    assert.ok(patchPid !== null, 'PATCH /:id waited on POST /:id/assignees task lock');

    await blocker.query('ROLLBACK');
    const [addRes, patchRes] = await Promise.all([addCoAssignee, patchPromise]);
    assert.equal(patchRes.status, 200, await patchRes.clone().text());
    assert.equal(addRes.status, 200, await addRes.clone().text());

    const [taskRow] = (await fx.client.query('SELECT assignee_id FROM tasks WHERE id = $1', [taskId])).rows;
    assert.equal(taskRow.assignee_id, member);

    const junctionRows = (await fx.client.query(
      'SELECT id, user_id FROM task_assignees WHERE task_id = $1 AND user_id = $2',
      [taskId, member],
    )).rows;
    assert.equal(junctionRows.length, 0, 'primary assignee must not remain in task_assignees');
  } finally {
    await blocker.query('ROLLBACK').catch(() => undefined);
    await blocker.end();
  }
});

test('POST /:id/assignees returns 409 and inserts no row when the person becomes primary while waiting on the task lock', { skip, timeout: 60_000 }, async () => {
  const { owner, member } = fx.people;
  await fx.client.query('DELETE FROM task_assignees WHERE task_id = $1', [taskId]);
  await fx.client.query('UPDATE tasks SET assignee_id = $1 WHERE id = $2', [owner, taskId]);

  const holder = new pg.Client({ connectionString: dbUrl! });
  await holder.connect();
  try {
    await holder.query('BEGIN');
    const [{ pid: holderPid }] = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
    await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE', [taskId]);
    await holder.query('UPDATE tasks SET assignee_id = $1 WHERE id = $2', [member, taskId]);

    const postPromise = fx.request(owner, 'POST', `/api/tasks/${taskId}/assignees`, { user_id: member });
    const waitingPid = await Promise.race([
      waitForBlockedPid(holderPid),
      postPromise.then(() => null),
    ]);
    assert.ok(waitingPid !== null, 'POST /:id/assignees waited on the task lock');

    await holder.query('COMMIT');
    const postRes = await postPromise;
    assert.equal(postRes.status, 409, await postRes.clone().text());
    const body = await postRes.json() as { code: string };
    assert.equal(body.code, 'ALREADY_PRIMARY_ASSIGNEE');

    const junctionRows = (await fx.client.query(
      'SELECT id FROM task_assignees WHERE task_id = $1 AND user_id = $2',
      [taskId, member],
    )).rows;
    assert.equal(junctionRows.length, 0);
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
  }
});

test('POST /:id/assignees re-checks inside the lock and refuses someone who became inactive while waiting', { skip, timeout: 60_000 }, async () => {
  const { owner, member } = fx.people;
  await fx.client.query('DELETE FROM task_assignees WHERE task_id = $1', [taskId]);
  await fx.client.query('UPDATE tasks SET assignee_id = $1 WHERE id = $2', [owner, taskId]);

  const holder = new pg.Client({ connectionString: dbUrl! });
  await holder.connect();
  try {
    await holder.query('BEGIN');
    const [{ pid: holderPid }] = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
    await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [member]);
    await holder.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [fx.orgId, member]);

    const postPromise = fx.request(owner, 'POST', `/api/tasks/${taskId}/assignees`, { user_id: member });
    const waitingPid = await Promise.race([
      waitForBlockedPid(holderPid),
      postPromise.then(() => null),
    ]);
    assert.ok(waitingPid !== null, 'POST /:id/assignees waited on the assignee account lock');

    await holder.query('COMMIT');
    const postRes = await postPromise;
    assert.equal(postRes.status, 400, await postRes.clone().text());
    const body = await postRes.json() as { code: string; error: string };
    assert.equal(body.code, 'INVALID_ASSIGNEE');
    assert.equal(body.error, 'This person or agent can’t be assigned to this task.');

    const junctionRows = (await fx.client.query(
      'SELECT id FROM task_assignees WHERE task_id = $1 AND user_id = $2',
      [taskId, member],
    )).rows;
    assert.equal(junctionRows.length, 0);
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
    await fx.client.query('UPDATE org_members SET is_active = true WHERE org_id = $1 AND user_id = $2', [fx.orgId, member]);
  }
});

test('POST /:id/assignees locks account before task so it does not deadlock with account-then-task locks', { skip, timeout: 60_000 }, async () => {
  const { owner, member } = fx.people;
  await fx.client.query('DELETE FROM task_assignees WHERE task_id = $1', [taskId]);
  await fx.client.query('UPDATE tasks SET assignee_id = $1 WHERE id = $2', [owner, taskId]);

  const holder = new pg.Client({ connectionString: dbUrl! });
  await holder.connect();
  try {
    await holder.query('BEGIN');
    const [{ pid: holderPid }] = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
    await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [owner]);

    const postPromise = fx.request(owner, 'POST', `/api/tasks/${taskId}/assignees`, { user_id: member });
    const waitingPid = await Promise.race([
      waitForBlockedPid(holderPid),
      postPromise.then(() => null),
    ]);
    assert.ok(waitingPid !== null, 'POST /:id/assignees waited on holder account lock');

    await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE', [taskId]);
    await holder.query('ROLLBACK');

    const postRes = await postPromise;
    assert.equal(postRes.status, 200, await postRes.clone().text());
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
  }
});

test('DELETE /:id/assignees/:userId locks account then task before task_assignees without deadlocking', { skip, timeout: 60_000 }, async () => {
  const { owner, member } = fx.people;
  await fx.client.query('DELETE FROM task_assignees WHERE task_id = $1', [taskId]);
  await fx.client.query('UPDATE tasks SET assignee_id = $1 WHERE id = $2', [owner, taskId]);
  await fx.client.query('INSERT INTO task_assignees(id, task_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), taskId, member]);

  const holder = new pg.Client({ connectionString: dbUrl! });
  await holder.connect();
  try {
    await holder.query('BEGIN');
    const [{ pid: holderPid }] = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
    // Hold the caller's account in a mode that conflicts with holdAccount (FOR KEY SHARE).
    await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [owner]);

    const delPromise = fx.request(owner, 'DELETE', `/api/tasks/${taskId}/assignees/${member}`);
    const waitingOnAccount = await Promise.race([
      waitForBlockedPid(holderPid),
      delPromise.then(() => null),
    ]);
    assert.ok(waitingOnAccount !== null, 'DELETE /:id/assignees/:userId waited on holder account lock');

    // House order steps 2 & 3 while still holding the account lock: task -> task_assignees.
    await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE', [taskId]);
    await holder.query('DELETE FROM task_assignees WHERE task_id = $1 AND user_id = $2', [taskId, member]);
    await holder.query('COMMIT');

    const delRes = await delPromise;
    assert.equal(delRes.status, 404, await delRes.clone().text());
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
  }
});

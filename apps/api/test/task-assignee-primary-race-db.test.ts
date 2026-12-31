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

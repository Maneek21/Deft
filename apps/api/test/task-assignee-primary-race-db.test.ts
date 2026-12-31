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
import { bulkUpdateTasks } from '../src/lib/task-bulk-update.js';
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

test('POST and DELETE /:id/assignees return 404 when the caller loses visibility while waiting on the lock', { skip, timeout: 60_000 }, async () => {
  const { owner, member, member2 } = fx.people;
  const restrictedTask = randomUUID();
  await fx.client.query(
    `INSERT INTO tasks(id, org_id, project_id, number, title, status, created_by, assignee_id, metadata)
     VALUES ($1, $2, $3, 91, 'Restricted access', 'todo', $4, $4, $5::jsonb)`,
    [restrictedTask, fx.orgId, projectId, owner, JSON.stringify({ visibility: 'restricted', visible_user_ids: [owner, member] })],
  );
  const holder = new pg.Client({ connectionString: dbUrl! });
  await holder.connect();
  try {
    // 1. POST waits on task lock while member loses visibility -> 404 and no row inserted.
    await holder.query('BEGIN');
    const [{ pid: postHolderPid }] = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
    await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE', [restrictedTask]);
    await holder.query(
      `UPDATE tasks SET metadata = $1::jsonb WHERE id = $2`,
      [JSON.stringify({ visibility: 'restricted', visible_user_ids: [owner] }), restrictedTask],
    );
    const postPromise = fx.request(member, 'POST', `/api/tasks/${restrictedTask}/assignees`, { user_id: member2 });
    assert.ok((await Promise.race([waitForBlockedPid(postHolderPid), postPromise.then(() => null)])) !== null);
    await holder.query('COMMIT');
    const postRes = await postPromise;
    assert.equal(postRes.status, 404, await postRes.clone().text());
    assert.equal((await fx.client.query('SELECT id FROM task_assignees WHERE task_id = $1', [restrictedTask])).rows.length, 0);

    // 2. Restore visibility + add another assignee row, then revoke member's visibility while DELETE waits -> 404 and row stays.
    await fx.client.query(
      `UPDATE tasks SET metadata = $1::jsonb WHERE id = $2`,
      [JSON.stringify({ visibility: 'restricted', visible_user_ids: [owner, member] }), restrictedTask],
    );
    await fx.client.query('INSERT INTO task_assignees(id, task_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), restrictedTask, member2]);
    await holder.query('BEGIN');
    const [{ pid: delHolderPid }] = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
    await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE', [restrictedTask]);
    await holder.query(
      `UPDATE tasks SET metadata = $1::jsonb WHERE id = $2`,
      [JSON.stringify({ visibility: 'restricted', visible_user_ids: [owner] }), restrictedTask],
    );
    const delPromise = fx.request(member, 'DELETE', `/api/tasks/${restrictedTask}/assignees/${member2}`);
    assert.ok((await Promise.race([waitForBlockedPid(delHolderPid), delPromise.then(() => null)])) !== null);
    await holder.query('COMMIT');
    const delRes = await delPromise;
    assert.equal(delRes.status, 404, await delRes.clone().text());
    assert.equal((await fx.client.query('SELECT id FROM task_assignees WHERE task_id = $1 AND user_id = $2', [restrictedTask, member2])).rows.length, 1);
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
    await fx.client.query('DELETE FROM task_activity WHERE task_id = $1', [restrictedTask]);
    await fx.client.query('DELETE FROM task_assignees WHERE task_id = $1', [restrictedTask]);
    await fx.client.query('DELETE FROM tasks WHERE id = $1', [restrictedTask]);
  }
});

test('POST and DELETE /:id/assignees return 409 when the project is deleted while waiting on the lock', { skip, timeout: 60_000 }, async () => {
  const { owner, member } = fx.people;
  const tempProj = randomUUID();
  const tempTask = randomUUID();
  await fx.client.query(`INSERT INTO projects(id, org_id, name, prefix) VALUES ($1, $2, 'Temp', 'TMP')`, [tempProj, fx.orgId]);
  await fx.client.query(
    `INSERT INTO tasks(id, org_id, project_id, number, title, status, created_by, assignee_id)
     VALUES ($1, $2, $3, 1, 'Project gone', 'todo', $4, $4)`,
    [tempTask, fx.orgId, tempProj, owner],
  );
  const holder = new pg.Client({ connectionString: dbUrl! });
  await holder.connect();
  try {
    // 1. POST waits while project is soft-deleted -> 409 PROJECT_DELETED and no row inserted.
    await holder.query('BEGIN');
    const [{ pid: postHolderPid }] = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
    await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE', [tempTask]);
    await holder.query('UPDATE projects SET is_deleted = true WHERE id = $1', [tempProj]);
    const postPromise = fx.request(owner, 'POST', `/api/tasks/${tempTask}/assignees`, { user_id: member });
    assert.ok((await Promise.race([waitForBlockedPid(postHolderPid), postPromise.then(() => null)])) !== null);
    await holder.query('COMMIT');
    const postRes = await postPromise;
    assert.equal(postRes.status, 409, await postRes.clone().text());
    assert.equal((await postRes.json() as { code: string }).code, 'PROJECT_DELETED');
    assert.equal((await fx.client.query('SELECT id FROM task_assignees WHERE task_id = $1', [tempTask])).rows.length, 0);

    // 2. Restore project + insert assignee row, then soft-delete project while DELETE waits -> 409 PROJECT_DELETED and row stays.
    await fx.client.query('UPDATE projects SET is_deleted = false WHERE id = $1', [tempProj]);
    await fx.client.query('INSERT INTO task_assignees(id, task_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), tempTask, member]);
    await holder.query('BEGIN');
    const [{ pid: delHolderPid }] = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
    await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE', [tempTask]);
    await holder.query('UPDATE projects SET is_deleted = true WHERE id = $1', [tempProj]);
    const delPromise = fx.request(owner, 'DELETE', `/api/tasks/${tempTask}/assignees/${member}`);
    assert.ok((await Promise.race([waitForBlockedPid(delHolderPid), delPromise.then(() => null)])) !== null);
    await holder.query('COMMIT');
    const delRes = await delPromise;
    assert.equal(delRes.status, 409, await delRes.clone().text());
    assert.equal((await delRes.json() as { code: string }).code, 'PROJECT_DELETED');
    assert.equal((await fx.client.query('SELECT id FROM task_assignees WHERE task_id = $1 AND user_id = $2', [tempTask, member])).rows.length, 1);
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
    await fx.client.query('DELETE FROM task_activity WHERE task_id = $1', [tempTask]);
    await fx.client.query('DELETE FROM task_assignees WHERE task_id = $1', [tempTask]);
    await fx.client.query('DELETE FROM tasks WHERE id = $1', [tempTask]);
    await fx.client.query('DELETE FROM projects WHERE id = $1', [tempProj]);
  }
});

test('POST /:id/assignees refuses a guest who loses the last shared space with the assignee while waiting', { skip, timeout: 60_000 }, async () => {
  const { owner, member } = fx.people;
  const guest = randomUUID();
  const sharedSpace = randomUUID();
  const guestTask = randomUUID();
  await fx.client.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'Guest')`, [guest, `guest-${guest}@test.invalid`]);
  await fx.client.query(`INSERT INTO org_members(id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, 'guest', true)`, [randomUUID(), fx.orgId, guest]);
  await fx.client.query(`INSERT INTO spaces(id, org_id, name, type) VALUES ($1, $2, 'Guest Room', 'private')`, [sharedSpace, fx.orgId]);
  await fx.client.query(`INSERT INTO space_members(id, space_id, user_id) VALUES ($1, $2, $3), ($4, $2, $5)`, [randomUUID(), sharedSpace, guest, randomUUID(), member]);
  await fx.client.query(
    `INSERT INTO tasks(id, org_id, project_id, number, title, status, created_by, assignee_id)
     VALUES ($1, $2, $3, 92, 'Guest task', 'todo', $4, $5)`,
    [guestTask, fx.orgId, projectId, owner, guest],
  );
  const holder = new pg.Client({ connectionString: dbUrl! });
  await holder.connect();
  try {
    await holder.query('BEGIN');
    const [{ pid: holderPid }] = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
    await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE', [guestTask]);
    await holder.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [sharedSpace, member]);

    const postPromise = fx.request(guest, 'POST', `/api/tasks/${guestTask}/assignees`, { user_id: member });
    assert.ok((await Promise.race([waitForBlockedPid(holderPid), postPromise.then(() => null)])) !== null);
    await holder.query('COMMIT');

    const postRes = await postPromise;
    assert.equal(postRes.status, 400, await postRes.clone().text());
    const body = await postRes.json() as { code: string; error: string };
    assert.equal(body.code, 'INVALID_ASSIGNEE');
    assert.equal(body.error, 'This person or agent can’t be assigned to this task.');
    assert.equal((await fx.client.query('SELECT id FROM task_assignees WHERE task_id = $1 AND user_id = $2', [guestTask, member])).rows.length, 0);
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
    await fx.client.query('DELETE FROM task_activity WHERE task_id = $1', [guestTask]);
    await fx.client.query('DELETE FROM task_assignees WHERE task_id = $1', [guestTask]);
    await fx.client.query('DELETE FROM tasks WHERE id = $1', [guestTask]);
    await fx.client.query('DELETE FROM space_members WHERE space_id = $1', [sharedSpace]);
    await fx.client.query('DELETE FROM spaces WHERE id = $1', [sharedSpace]);
    await fx.client.query('DELETE FROM org_members WHERE user_id = $1', [guest]);
    await fx.client.query('DELETE FROM users WHERE id = $1', [guest]);
  }
});

test('bulkUpdateTasks holds caller and new assignee accounts in ID order before tasks so removal does not deadlock', { skip, timeout: 60_000 }, async () => {
  const { owner, member } = fx.people;
  await fx.client.query('DELETE FROM task_assignees WHERE task_id = $1', [taskId]);
  await fx.client.query('UPDATE tasks SET assignee_id = $1 WHERE id = $2', [owner, taskId]);

  const holder = new pg.Client({ connectionString: dbUrl! });
  await holder.connect();
  try {
    await holder.query('BEGIN');
    const [{ pid: holderPid }] = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
    // Member removal locks the target user's account before updating tasks.
    await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [member]);

    const bulkPromise = bulkUpdateTasks(
      { task_ids: [taskId], updates: { assignee_id: member } },
      { orgId: fx.orgId, userId: owner },
    );
    const waitingPid = await Promise.race([
      waitForBlockedPid(holderPid),
      bulkPromise.then(() => null),
    ]);
    assert.ok(waitingPid !== null, 'bulkUpdateTasks waited on the new assignee account lock');

    // Now lock the task row while still holding the account lock (no 40P01 deadlock).
    await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE', [taskId]);
    await holder.query('ROLLBACK');

    const result = await bulkPromise;
    assert.deepEqual(result.updated_ids, [taskId]);
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
  }
});

test('bulkUpdateTasks refuses an assignee who leaves the workspace while it waits, and changes no task', { skip, timeout: 60_000 }, async () => {
  const { owner } = fx.people;
  const leaver = await fx.addPerson();
  await fx.client.query("UPDATE tasks SET assignee_id = $1, status = 'todo' WHERE id = $2", [owner, taskId]);
  const holder = new pg.Client({ connectionString: dbUrl! });
  await holder.connect();
  try {
    await holder.query('BEGIN');
    const [{ pid: holderPid }] = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
    await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [leaver]);
    await holder.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [fx.orgId, leaver]);

    const bulk = bulkUpdateTasks(
      { task_ids: [taskId], updates: { assignee_id: leaver, status: 'in_progress' } },
      { orgId: fx.orgId, userId: owner },
    ).then(() => null, (error: { code?: string; status?: number }) => error);
    assert.ok((await Promise.race([waitForBlockedPid(holderPid), bulk.then(() => null)])) !== null, 'the bulk change waits for the account');
    await holder.query('COMMIT');

    const error = await bulk;
    assert.deepEqual([error?.code, error?.status], ['INVALID_ASSIGNEE', 400]);
    const [row] = (await fx.client.query('SELECT assignee_id, status FROM tasks WHERE id = $1', [taskId])).rows;
    assert.deepEqual(row, { assignee_id: owner, status: 'todo' });
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
  }
});

test('POST /:id/assignees refuses an agent once the caller has left its team while waiting, as a fresh request does', { skip, timeout: 60_000 }, async () => {
  const { owner, member } = fx.people;
  const employee = randomUUID();
  const team = randomUUID();
  const agent = await fx.addPerson({ kind: 'agent', agentEmployeeId: employee });
  await fx.client.query("INSERT INTO teams (id, org_id, name, handle, created_by) VALUES ($1, $2, 'Crew', $3, $4)", [team, fx.orgId, `crew-${team.slice(0, 6)}`, owner]);
  await fx.client.query('INSERT INTO team_members (id, org_id, team_id, user_id) VALUES ($1, $2, $3, $4)', [randomUUID(), fx.orgId, team, member]);
  await fx.client.query('UPDATE agent_employees SET heartbeat_overrides = $2 WHERE id = $1',
    [employee, JSON.stringify({ access_policy: { preset: 'team', allowed_user_ids: [], allowed_team_ids: [team] } })]);
  await fx.client.query('DELETE FROM task_assignees WHERE task_id = $1', [taskId]);
  const add = () => fx.request(member, 'POST', `/api/tasks/${taskId}/assignees`, { user_id: agent });
  const holder = new pg.Client({ connectionString: dbUrl! });
  await holder.connect();
  try {
    assert.equal((await add()).status, 200, 'while in the team, the agent can be added');
    await fx.client.query('DELETE FROM task_assignees WHERE task_id = $1', [taskId]);

    await holder.query('BEGIN');
    const [{ pid: holderPid }] = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
    await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE', [taskId]);
    await holder.query('DELETE FROM team_members WHERE team_id = $1', [team]);
    const waiting = add();
    assert.ok((await Promise.race([waitForBlockedPid(holderPid), waiting.then(() => null)])) !== null, 'the request waits for the task');
    await holder.query('COMMIT');

    const late = await waiting;
    const fresh = await add();
    assert.equal(late.status, 403, await late.clone().text());
    assert.deepEqual(await late.json(), await fresh.json());
    assert.equal((await fx.client.query('SELECT id FROM task_assignees WHERE task_id = $1', [taskId])).rows.length, 0);
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
    await fx.client.query('DELETE FROM task_assignees WHERE task_id = $1', [taskId]);
    await fx.client.query('DELETE FROM team_members WHERE team_id = $1', [team]);
    await fx.client.query('DELETE FROM teams WHERE id = $1', [team]);
  }
});

test('POST /:id/assignees refuses an agent that is resumed while it waits and is not shared with the caller', { skip, timeout: 60_000 }, async () => {
  const { owner, member } = fx.people;
  const employee = randomUUID();
  const team = randomUUID();
  const agent = await fx.addPerson({ kind: 'agent', agentEmployeeId: employee });
  await fx.client.query("INSERT INTO teams (id, org_id, name, handle, created_by) VALUES ($1, $2, 'Crew', $3, $4)", [team, fx.orgId, `crew-${team.slice(0, 6)}`, owner]);
  await fx.client.query('UPDATE agent_employees SET is_active = false, heartbeat_overrides = $2 WHERE id = $1',
    [employee, JSON.stringify({ access_policy: { preset: 'team', allowed_user_ids: [], allowed_team_ids: [team] } })]);
  await fx.client.query('DELETE FROM task_assignees WHERE task_id = $1', [taskId]);
  const add = () => fx.request(member, 'POST', `/api/tasks/${taskId}/assignees`, { user_id: agent });
  const holder = new pg.Client({ connectionString: dbUrl! });
  await holder.connect();
  try {
    await holder.query('BEGIN');
    const [{ pid: holderPid }] = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
    await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE', [taskId]);
    await holder.query('UPDATE agent_employees SET is_active = true WHERE id = $1', [employee]);
    const waiting = add();
    assert.ok((await Promise.race([waitForBlockedPid(holderPid), waiting.then(() => null)])) !== null, 'the request waits for the task');
    await holder.query('COMMIT');

    const late = await waiting;
    const fresh = await add();
    assert.equal(late.status, 403, await late.clone().text());
    assert.deepEqual(await late.json(), await fresh.json());
    assert.equal((await fx.client.query('SELECT id FROM task_assignees WHERE task_id = $1', [taskId])).rows.length, 0);
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
    await fx.client.query('DELETE FROM task_assignees WHERE task_id = $1', [taskId]);
    await fx.client.query('DELETE FROM teams WHERE id = $1', [team]);
  }
});

test('PATCH /:id refuses an assignee who leaves the workspace while it waits, and changes nothing', { skip, timeout: 60_000 }, async () => {
  const { owner } = fx.people;
  const leaver = await fx.addPerson();
  await fx.client.query("UPDATE tasks SET assignee_id = $1, status = 'todo' WHERE id = $2", [owner, taskId]);
  const holder = new pg.Client({ connectionString: dbUrl! });
  await holder.connect();
  try {
    await holder.query('BEGIN');
    const [{ pid: holderPid }] = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
    await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [leaver]);
    await holder.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [fx.orgId, leaver]);

    const patch = fx.request(owner, 'PATCH', `/api/tasks/${taskId}`, { assignee_id: leaver, status: 'in_progress' });
    assert.ok((await Promise.race([waitForBlockedPid(holderPid), patch.then(() => null)])) !== null, 'the change waits for the account');
    // The account comes first: the task is still free.
    await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE NOWAIT', [taskId]);
    await holder.query('COMMIT');

    const late = await patch;
    const fresh = await fx.request(owner, 'PATCH', `/api/tasks/${taskId}`, { assignee_id: leaver, status: 'in_progress' });
    assert.equal(late.status, 400, await late.clone().text());
    assert.deepEqual(await late.json(), await fresh.json());
    const [row] = (await fx.client.query('SELECT assignee_id, status FROM tasks WHERE id = $1', [taskId])).rows;
    assert.deepEqual(row, { assignee_id: owner, status: 'todo' });
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
  }
});

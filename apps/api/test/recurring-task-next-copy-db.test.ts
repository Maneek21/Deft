/**
 * Closing a repeating task makes its next occurrence: one, however often or
 * however quickly it is closed, and on the series' own day of the month.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/recurring-task-next-copy-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { spawnNextRecurringTaskIfNeeded } from '../src/lib/task-recurrence-service.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { handleAgentEmployeeTask } from '../src/workers/handlers/agent-employee-task.js';

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const org = randomUUID(), owner = randomUUID(), project = randomUUID(), label = randomUUID();
const agent = randomUUID(), employee = randomUUID();

before(async () => {
  await c.connect();
  await c.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1)', [org]);
  await c.query(`INSERT INTO users(id,email,name) VALUES($1,$1||'@recurring.test',$1)`, [owner]);
  await c.query(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'owner',true)`, [randomUUID(), org, owner]);
  await c.query(`INSERT INTO projects(id,org_id,name,prefix) VALUES($1,$2,$1,'RPT')`, [project, org]);
  await c.query(`INSERT INTO labels(id,org_id,name,color) VALUES($1,$2,'monthly','#888888')`, [label, org]);
  await c.query(`INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$1||'@recurring.test','Claude','agent',true)`, [agent]);
  await c.query(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)`, [randomUUID(), org, agent]);
  await c.query(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,is_byoa,is_active,created_by,project_ids)
    VALUES($1,$2,$3,'Claude',$1,'custom','test',true,true,$4,$5)`, [employee, org, agent, owner, [project]]);
  await c.query('UPDATE users SET agent_employee_id=$1 WHERE id=$2', [employee, agent]);
});
after(async () => {
  await c.query('DELETE FROM job_queue WHERE data->>\'orgId\'=$1', [org]).catch(() => undefined);
  await c.query('UPDATE users SET agent_employee_id=NULL WHERE id=$1', [agent]).catch(() => undefined);
  for (const sql of [
    'DELETE FROM agent_actions WHERE org_id=$1', 'DELETE FROM agent_channel_events WHERE org_id=$1',
    'DELETE FROM task_labels WHERE task_id IN (SELECT id FROM tasks WHERE org_id=$1)',
    'DELETE FROM task_activity WHERE org_id=$1', 'DELETE FROM tasks WHERE org_id=$1', 'DELETE FROM labels WHERE org_id=$1',
    'DELETE FROM agent_employees WHERE org_id=$1', 'DELETE FROM projects WHERE org_id=$1', 'DELETE FROM org_members WHERE org_id=$1', 'DELETE FROM orgs WHERE id=$1',
  ]) await c.query(sql, [org]).catch(() => undefined);
  await c.query('DELETE FROM users WHERE id=ANY($1)', [[owner, agent]]).catch(() => undefined);
  await c.end();
  await closeDb();
});

async function repeating(due: string, recurrence = 'monthly'): Promise<string> {
  const id = randomUUID();
  const { rows: [{ number }] } = await c.query('UPDATE projects SET task_counter=task_counter+1 WHERE id=$1 RETURNING task_counter AS number', [project]);
  await c.query(`INSERT INTO tasks(id,org_id,project_id,number,title,status,created_by,due_date,recurrence)
    VALUES($1,$2,$3,$4,'Send the report','in_progress',$5,$6,$7)`, [id, org, project, number, owner, due, recurrence]);
  await c.query('INSERT INTO task_labels(task_id,label_id) VALUES($1,$2)', [id, label]);
  return id;
}
async function patch(id: string, body: Record<string, unknown>) {
  const app = new Hono();
  app.use('*', async (ctx, next) => {
    ctx.set('user' as never, { id: owner, org_id: org, email: `${owner}@recurring.test`, role: 'owner', sid: 's' } as never);
    await next();
  });
  app.route('/', taskRoutes);
  const res = await app.request(`/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal(res.status, 200, await res.text());
}
async function close(id: string) {
  await patch(id, { status: 'in_progress' });
  await patch(id, { status: 'done' });
}
/** The series after its first task, oldest first. */
const copies = async (source: string) => (await c.query(
  `SELECT id, to_char(due_date,'YYYY-MM-DD') AS due, number FROM tasks WHERE recurrence_source_id=$1 AND is_deleted=false ORDER BY created_at`,
  [source],
)).rows as Array<{ id: string; due: string; number: number }>;

for (const [recurrence, due, next] of [
  ['daily', '2027-02-28', '2027-03-01'],
  ['weekly', '2027-12-29', '2028-01-05'],
  ['biweekly', '2027-02-22', '2027-03-08'],
  ['monthly', '2027-03-15', '2027-04-15'],
] as const) {
  test(`closing a ${recurrence} task makes exactly one next task, due ${next}`, async () => {
    const source = await repeating(due, recurrence);
    await patch(source, { status: 'done' });
    const { rows } = await c.query(
      `SELECT title, status, recurrence, to_char(due_date,'YYYY-MM-DD HH24:MI') AS due FROM tasks WHERE recurrence_source_id=$1`, [source]);
    assert.deepEqual(rows, [{ title: 'Send the report', status: 'todo', recurrence, due: `${next} 00:00` }]);
    await patch(source, { status: 'in_progress' });
    await patch(source, { status: 'done' });
    assert.equal((await copies(source)).length, 1, 'closed a second time');
  });
}

for (const [due, following] of [
  ['2027-01-29', ['2027-02-28', '2027-03-29', '2027-04-29']],
  ['2027-01-30', ['2027-02-28', '2027-03-30', '2027-04-30']],
  ['2028-01-31', ['2028-02-29', '2028-03-31', '2028-04-30']],
] as const) {
  test(`a monthly task first due ${due} returns to its day after a shorter month`, async () => {
    const source = await repeating(due);
    await patch(source, { status: 'done' });
    for (let month = 1; month < following.length; month += 1) await close((await copies(source)).at(-1)!.id);
    assert.deepEqual((await copies(source)).map((row) => row.due), following);
  });
}

test('a monthly task set for the 31st comes back on the 31st after February', async () => {
  const source = await repeating('2027-01-31');
  await patch(source, { status: 'done' });
  for (let month = 0; month < 3; month += 1) await close((await copies(source)).at(-1)!.id);
  assert.deepEqual((await copies(source)).map((row) => row.due), ['2027-02-28', '2027-03-31', '2027-04-30', '2027-05-31']);
  const { rows } = await c.query('SELECT count(*)::int AS n FROM task_labels WHERE task_id=ANY($1)', [(await copies(source)).map((row) => row.id)]);
  assert.equal(rows[0].n, 4, 'each occurrence keeps its label');
});

test('a series that is already on 28 February goes back to the 31st, with a duplicate copy in it or not', async () => {
  const source = await repeating('2027-01-31');
  await patch(source, { status: 'done' });
  const [february] = await copies(source);
  // A second copy for February, as made before this was fixed.
  const duplicate = await repeating('2027-02-28');
  await c.query('UPDATE tasks SET recurrence_source_id=$2 WHERE id=$1', [duplicate, source]);
  await close(february!.id);
  assert.equal((await copies(source)).length, 2, 'the duplicate is still open, so it carries the series on');
  await patch(duplicate, { status: 'done' });
  assert.deepEqual((await copies(source)).map((row) => row.due), ['2027-02-28', '2027-02-28', '2027-03-31']);
});

test('an occurrence someone moved is followed from its new date', async () => {
  const source = await repeating('2027-01-31');
  await patch(source, { status: 'done' });
  const [february] = await copies(source);
  await patch(february!.id, { due_date: '2027-02-15' });
  await close(february!.id);
  assert.equal((await copies(source)).at(-1)!.due, '2027-03-15');
});

test('closing, reopening and closing a task again makes one next copy', async () => {
  const source = await repeating('2027-01-05', 'weekly');
  await patch(source, { status: 'done' });
  await patch(source, { status: 'in_progress' });
  await patch(source, { status: 'done' });
  await patch(source, { status: 'in_progress' });
  await patch(source, { status: 'cancelled' });
  assert.deepEqual((await copies(source)).map((row) => row.due), ['2027-01-12']);
});

test('closing a task twice at the same moment makes one next copy', async () => {
  const source = await repeating('2027-01-05', 'weekly');
  // Every request reads the task as open and then waits to write it.
  await c.query('BEGIN');
  await c.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE', [source]);
  const closing = Promise.all(Array.from({ length: 3 }, () => patch(source, { status: 'done' })));
  const watcher = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await watcher.connect();
  try {
    let waiting = 0;
    for (let tries = 0; tries < 200 && waiting < 3; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      waiting = (await watcher.query(`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname=current_database() AND wait_event_type='Lock' AND (query ILIKE 'update "tasks"%' OR query ILIKE 'select %from "tasks"%for update%')`)).rows[0].n;
    }
    assert.equal(waiting, 3, 'all three requests wait to close the open task');
  } finally {
    await c.query('COMMIT');
    await watcher.end();
  }
  await closing;
  assert.deepEqual((await copies(source)).map((row) => row.due), ['2027-01-12']);
});

/** The jobs that tell an agent about a task, as the worker reads them. */
const handoffs = async (taskId: string) => (await c.query(
  `SELECT data FROM job_queue WHERE name='agent-employee-task' AND data->>'taskId'=$1`, [taskId],
)).rows.map((row) => row.data as { taskId: string; employeeId: string; assignedBy: string });

test('an agent that has a repeating task hears about the next one, once', async () => {
  const source = await repeating('2027-01-05', 'weekly');
  await c.query('UPDATE tasks SET assignee_id=$2 WHERE id=$1', [source, agent]);
  await patch(source, { status: 'done' });
  await patch(source, { status: 'in_progress' });
  await patch(source, { status: 'done' });
  const [next] = await copies(source);
  const jobs = await handoffs(next!.id);
  assert.equal(jobs.length, 1);
  assert.deepEqual([jobs[0]!.employeeId, jobs[0]!.assignedBy], [employee, owner], 'from the person who closed the last one');
  assert.equal((await handoffs(source)).length, 0, 'the closed task is not handed over again');

  for (let run = 0; run < 2; run += 1) await handleAgentEmployeeTask({ data: jobs[0] } as never);
  const { rows } = await c.query('SELECT source_id, payload FROM agent_channel_events WHERE org_id=$1 AND kind=\'task.assigned\'', [org]);
  assert.deepEqual(rows.map((row) => [row.source_id, row.payload.recurrence_source_id]), [[next!.id, source]]);
});

test('an agent that closes its own repeating task does not start the next one at once', async () => {
  const source = await repeating('2027-01-05', 'daily');
  const { rows: [task] } = await c.query(`UPDATE tasks SET assignee_id=$2, status='done' WHERE id=$1 RETURNING *`, [source, agent]);
  // Everyone in the workspace may use this agent, itself included.
  await c.query(`UPDATE agent_employees SET heartbeat_overrides='{"access_policy":{"preset":"workspace"}}' WHERE id=$1`, [employee]);
  const made = await spawnNextRecurringTaskIfNeeded({ task, nextStatus: 'done', actorUserId: agent });
  assert.equal(made.created, true);
  assert.equal((await handoffs(made.nextTaskId!)).length, 0);
});

test('when the next copy was deleted, closing the task again makes a new one', async () => {
  const source = await repeating('2027-01-05', 'weekly');
  await patch(source, { status: 'done' });
  const [next] = await copies(source);
  await c.query('UPDATE tasks SET is_deleted=true WHERE id=$1', [next!.id]);
  await patch(source, { status: 'in_progress' });
  await patch(source, { status: 'done' });
  assert.deepEqual((await copies(source)).map((row) => row.due), ['2027-01-12']);
});

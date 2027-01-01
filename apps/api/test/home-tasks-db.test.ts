/**
 * Home's task numbers and the page they open hold the same tasks, and equal rows keep their places.
 *
 * Run: pnpm --filter @deft/api test test/home-tasks-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { tasks, taskAssignees } from '@deft/db/schema';
import { Hono } from 'hono';
import pg from 'pg';

const { assignedToUserSql } = await import('../src/lib/my-tasks.js');
const { visibleTaskSql } = await import('../src/lib/task-visibility.js');
const { closeDb } = await import('../src/lib/db.js');
const { calendarDayInZone } = await import('../src/lib/task-dates.js');
const { dashboardRoutes } = await import('../src/routes/dashboard.js');
const { queryCompactTasks } = await import('../src/lib/task-compact-query.js');
const { taskRoutes } = await import('../src/routes/tasks.js');

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const org = randomUUID();
const me = randomUUID();
const other = randomUUID();
const project = randomUUID();
let number = 0;

async function person(id: string, role = 'member') {
  await c.query(`INSERT INTO users(id,email,name) VALUES($1,$1||'@home-tasks.test','Person')`, [id]);
  await c.query(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,true)`, [randomUUID(), org, id, role]);
}

async function task(fields: { assignee?: string; status?: string; due?: number; template?: boolean; parent?: string; id?: string } = {}) {
  const id = fields.id ?? randomUUID();
  number += 1;
  await c.query(`INSERT INTO tasks(id,org_id,project_id,number,title,status,priority,assignee_id,created_by,due_date,is_template,parent_task_id)
    VALUES($1,$2,$3,$4,$11,$5,'p2',$6,$7,$8,$9,$10)`,
  [id, org, project, number, fields.status ?? 'todo', fields.assignee ?? me, other,
    fields.due === undefined ? null : `${calendarDayInZone('UTC', fields.due)}T00:00:00.000Z`, fields.template ?? false, fields.parent ?? null, `Task ${number}`]);
  return id;
}

const share = (id: string) => c.query('INSERT INTO task_assignees(id,task_id,user_id) VALUES($1,$2,$3)', [randomUUID(), id, me]);

async function read(path: string, user = me): Promise<any> {
  const app = new Hono();
  app.use('*', async (context, next) => { context.set('user', { id: user, org_id: org, role: 'member' } as never); await next(); });
  app.route('/dashboard', dashboardRoutes);
  app.route('/tasks', taskRoutes);
  const response = await app.request(path);
  assert.equal(response.status, 200, path);
  return response.json();
}

const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id).sort();

before(async () => {
  await c.connect();
  await c.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1)', [org]);
  await person(me);
  await person(other);
  await c.query(`INSERT INTO projects(id,org_id,name,prefix) VALUES($1,$2,'Home','HOME')`, [project, org]);
});

after(async () => {
  await c.query('DELETE FROM task_activity WHERE task_id IN (SELECT id FROM tasks WHERE org_id=$1)', [org]);
  await c.query('DELETE FROM task_assignees WHERE task_id IN (SELECT id FROM tasks WHERE org_id=$1)', [org]);
  for (const table of ['tasks', 'projects', 'org_members']) await c.query(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
  await c.query('DELETE FROM orgs WHERE id=$1', [org]);
  await c.query('DELETE FROM users WHERE id=ANY($1)', [[me, other]]);
  await c.end();
  await closeDb();
});

test('what Home calls overdue is what My Tasks lists as overdue', async () => {
  const own = await task({ due: -1 });
  const shared = await task({ due: -2, assignee: other });
  await share(shared);
  const part = await task({ due: -1, parent: own });
  await task({ due: -1, status: 'done' });
  await task({ due: -1, status: 'cancelled' });
  await task({ due: -1, template: true });
  await task({ due: -1, assignee: other });
  await task({ due: 0 });

  const home = await read('/dashboard?tz=UTC');
  const table = await read('/tasks/table?mine=true&due=overdue&tz=UTC');
  assert.deepEqual(ids(table.data), [own, shared].sort(), 'finished and cancelled tasks are not overdue');
  assert.deepEqual(ids(home.overdue.filter((row: any) => !row.is_subtask)), ids(table.data));
  // My Tasks lists no subtasks, so Home tells them apart and still shows them.
  assert.deepEqual(ids(home.overdue.filter((row: any) => row.is_subtask)), [part]);
  assert.equal(table.total, 2);
});

test('a subtask is a task of its own to a guest who may not see its parent, on Home and in the list its link opens', async () => {
  const guest = randomUUID();
  await person(guest, 'guest');
  try {
    const theirs = await task({ assignee: guest });
    const [alone, part] = [await task({ assignee: guest, due: -1, parent: await task({ assignee: other }) }), await task({ assignee: guest, due: -1, parent: theirs })];
    const goneParent = await task({ assignee: other });
    const left = await task({ assignee: guest, due: -1, parent: goneParent });
    await c.query('UPDATE tasks SET is_deleted=true WHERE id=$1', [goneParent]);
    const home = await read('/dashboard?tz=UTC', guest);
    assert.deepEqual(ids(home.overdue.filter((row: any) => !row.is_subtask)), [alone, left].sort());
    assert.deepEqual(ids(home.overdue.filter((row: any) => row.is_subtask)), [part]);
    assert.equal(home.my_work.some((row: any) => 'parent_task_id' in row), false);
    const table = await read('/tasks/table?mine=true&due=overdue&tz=UTC', guest);
    assert.deepEqual([ids(table.data), table.total], [[alone, left].sort(), 2]);
    const list = await read('/tasks/my', guest);
    assert.deepEqual(ids(list), [theirs, alone, left].sort());
    assert.deepEqual([...list, ...table.data].filter((row: any) => row.parent_task_id !== null), []);
  } finally {
    await c.query('DELETE FROM tasks WHERE assignee_id=$1', [guest]);
    await c.query('DELETE FROM org_members WHERE user_id=$1', [guest]);
    await c.query('DELETE FROM users WHERE id=$1', [guest]);
  }
});

test('My Tasks in review is what Home counts as in review', async () => {
  const review = await task({ status: 'in_review' });
  const shared = await task({ status: 'in_review', assignee: other });
  await share(shared);
  await task({ status: 'in_review', parent: review });
  await task({ status: 'in_review', template: true });
  const home = await read('/dashboard?tz=UTC');
  const list = await read('/tasks/my');
  const counted = home.my_work.filter((row: any) => row.status === 'in_review' && !row.is_subtask);
  assert.deepEqual(ids(counted), ids(list.filter((row: any) => row.status === 'in_review')));
  assert.deepEqual(ids(counted), [review, shared].sort());
});

test('tasks with one priority and one due date stay in one order', async () => {
  const assignee = randomUUID();
  await person(assignee);
  try {
    const made = [];
    // Made in the opposite order of their ids.
    for (const id of Array.from({ length: 6 }, () => randomUUID()).sort().reverse()) {
      made.push(await task({ id, assignee, due: -1, status: 'in_progress' }));
    }
    const home = await read('/dashboard?tz=UTC', assignee);
    for (const list of ['my_work', 'overdue', 'in_progress']) {
      assert.deepEqual(home[list].map((row: { id: string }) => row.id), [...made].sort(), list);
    }
  } finally {
    await c.query('DELETE FROM tasks WHERE assignee_id=$1', [assignee]);
    await c.query('DELETE FROM org_members WHERE user_id=$1', [assignee]);
    await c.query('DELETE FROM users WHERE id=$1', [assignee]);
  }
});

test('the last week of the pace is the number of tasks shipped', async () => {
  const done = await task({ status: 'done' });
  const shipped = (ago: string) => c.query(`INSERT INTO task_activity(id,org_id,task_id,user_id,action,field,new_value,created_at)
    VALUES($1,$2,$3,$4,'status_changed','status','done',(now() at time zone 'utc') - $5::interval)`, [randomUUID(), org, done, me, ago]);
  for (const ago of ['1 second', '3 hours', '6 days 23 hours', '7 days 1 hour', '27 days 23 hours', '28 days 1 hour']) await shipped(ago);
  const insights = await read('/dashboard/my-insights');
  assert.equal(insights.activity.tasks_completed, 3);
  assert.deepEqual(insights.pace.map((week: { completed: number }) => week.completed), [1, 0, 1, 3]);
});

test('a finished or cancelled task is overdue in no group and no query, but for who asks for that status', async () => {
  const assignee = randomUUID();
  await person(assignee);
  try {
    const [open, done, cancelled] = [await task({ assignee, due: -1 }), await task({ assignee, due: -1, status: 'done' }), await task({ assignee, due: -1, status: 'cancelled' })];
    const today = await task({ assignee, due: 0 });
    // The groups in the order of their names: Earlier, Overdue, Today.
    const { data } = await read(`/tasks/table?project_id=${project}&assignee=${assignee}&tz=UTC&group=due_date:asc&sort=number:asc:last`, assignee);
    assert.deepEqual(data.map((row: { id: string }) => row.id), [done, cancelled, open, today]);
    const query = async (statuses?: string[]) => ids(await queryCompactTasks({ due: 'overdue', assignee_ids: [assignee], statuses }, { orgId: org, userId: assignee }));
    assert.deepEqual(await query(), [open]);
    assert.deepEqual(await query(['done']), [done]);
    assert.deepEqual(await query(['todo', 'cancelled']), [open, cancelled].sort());
  } finally {
    await c.query('DELETE FROM tasks WHERE assignee_id=$1', [assignee]);
    await c.query('DELETE FROM org_members WHERE user_id=$1', [assignee]);
    await c.query('DELETE FROM users WHERE id=$1', [assignee]);
  }
});

test('Home counts each visible project assignment once, including a second assignee', async () => {
  const stats = async () => (await read('/dashboard?tz=UTC')).projects.find((p: { id: string }) => p.id === project);
  const before = await stats();
  await task();
  await share(await task({ assignee: other }));
  const both = await task();
  await share(both); // Both primary and additional, with another person sharing the same task.
  await c.query('INSERT INTO task_assignees(id,task_id,user_id) VALUES($1,$2,$3)', [randomUUID(), both, other]);
  const hidden = await task({ assignee: other });
  await c.query(`UPDATE tasks SET metadata = '{"visibility":"restricted"}' WHERE id = $1`, [hidden]);
  const after = await stats();
  assert.equal(after.total_tasks, before.total_tasks + 3);
  assert.equal(after.my_tasks, before.my_tasks + 3);
  assert.equal(after.done_tasks, before.done_tasks);
});

test('Home project counts on 3,000 tasks with 1,000 shared assignments', async (t) => {
  const id = randomUUID();
  await c.query("INSERT INTO projects(id,org_id,name,prefix) VALUES($1,$2,'Counts','CNT')", [id, org]);
  await c.query(`INSERT INTO tasks(id, org_id, project_id, number, title, status, assignee_id, created_by)
    SELECT gen_random_uuid()::text, $1, $2, n, 'Count ' || n, 'done',
      CASE WHEN n % 3 = 1 THEN $3::text ELSE $4::text END, $4
    FROM generate_series(1, 3000) AS series(n)`, [org, id, me, other]);
  await c.query(`INSERT INTO task_assignees(id, task_id, user_id)
    SELECT gen_random_uuid()::text, id, $1 FROM tasks WHERE project_id = $2 AND number % 3 = 2`, [me, id]);
  const row = (await read('/dashboard?tz=UTC')).projects.find((p: { id: string }) => p.id === id);
  assert.deepEqual([row.total_tasks, row.done_tasks, row.my_tasks], [3000, 3000, 2000]);

  // Same visible tasks and counts with either the per-task lookup or the filtered join.
  await c.query('SET jit = off');
  const session = drizzle(c);
  const count = (joined: boolean) => {
    const mine = joined ? sql`${tasks.assignee_id} = ${me} OR ${taskAssignees.task_id} IS NOT NULL` : assignedToUserSql(me);
    const query = session.select({
      project_id: tasks.project_id,
      total: sql<number>`count(*)::int`,
      done: sql<number>`(count(*) filter (where ${tasks.status} = 'done'))::int`,
      mine: sql<number>`(count(*) filter (where ${mine}))::int`,
    }).from(tasks);
    const source = joined
      ? query.leftJoin(taskAssignees, and(eq(taskAssignees.task_id, tasks.id), eq(taskAssignees.user_id, me)))
      : query;
    return source.where(and(
      sql`${tasks.project_id} = any(${sql.param([id])}::text[])`,
      eq(tasks.org_id, org), eq(tasks.is_deleted, false), visibleTaskSql(me, undefined, org),
    )).groupBy(tasks.project_id);
  };
  await count(false);
  await count(true);
  const spy = t.mock.method(c, 'query');
  const samples = { exists: [] as number[], joined: [] as number[] };
  for (let i = 0; i < 20; i++) {
    for (const joined of i % 2 ? [true, false] : [false, true]) {
      const calls = spy.mock.callCount();
      const start = performance.now();
      const rows = await count(joined);
      samples[joined ? 'joined' : 'exists'].push(performance.now() - start);
      assert.equal(spy.mock.callCount() - calls, 1);
      assert.deepEqual(rows, [{ project_id: id, total: 3000, done: 3000, mine: 2000 }]);
    }
  }
  spy.mock.restore();
  for (const [label, times] of Object.entries(samples)) {
    times.sort((a, b) => a - b);
    const median = (times[9]! + times[10]!) / 2;
    t.diagnostic(`Home 3000 tasks, ${label}: 20 statements, median ${median.toFixed(2)} ms, p95 ${times[18]!.toFixed(2)} ms`);
  }
});

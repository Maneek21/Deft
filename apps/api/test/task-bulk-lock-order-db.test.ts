/**
 * Two bulk edits that share tasks lock them in the same order, so one waits for
 * the other instead of both waiting for each other.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/task-bulk-lock-order-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { Hono } from 'hono';
import { closeDb } from '../src/lib/db.js';
import { bulkUpdateTasks } from '../src/lib/task-bulk-update.js';
import { taskRoutes } from '../src/routes/tasks.js';

const connect = async () => {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  return client;
};
const org = randomUUID(), owner = randomUUID(), project = randomUUID(), member = randomUUID();
// Stored newest id first, so the order on disk is not the order of the ids.
const ids = Array.from({ length: 6 }, () => randomUUID()).sort().reverse();
let c: pg.Client;

before(async () => {
  c = await connect();
  await c.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1)', [org]);
  await c.query(`INSERT INTO users(id,email,name) VALUES($1,$1||'@bulk.test',$1)`, [owner]);
  await c.query(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'owner',true)`, [randomUUID(), org, owner]);
  await c.query(`INSERT INTO users(id,email,name) VALUES($1,$1||'@bulk.test',$1)`, [member]);
  await c.query(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)`, [randomUUID(), org, member]);
  await c.query(`INSERT INTO projects(id,org_id,name,prefix) VALUES($1,$2,$1,'BLK')`, [project, org]);
  for (const [index, id] of ids.entries()) {
    await c.query(`INSERT INTO tasks(id,org_id,project_id,number,title,status,created_by) VALUES($1,$2,$3,$4,'Task','todo',$5)`, [id, org, project, index + 1, owner]);
  }
});
after(async () => {
  for (const table of ['task_activity', 'tasks', 'projects', 'org_members']) await c.query(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
  await c.query('DELETE FROM orgs WHERE id=$1', [org]);
  await c.query('DELETE FROM users WHERE id=ANY($1)', [[owner, member]]);
  await c.end();
  await closeDb();
});

test('a bulk edit that has to wait holds no task that comes later', async () => {
  const other = await connect();
  const watcher = await connect();
  try {
    await other.query('BEGIN');
    await other.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE', [ids.at(-1)]);
    const edit = bulkUpdateTasks({ task_ids: ids, updates: { priority: 'p1' } }, { orgId: org, userId: owner });
    let waiting = 0;
    for (let tries = 0; tries < 200 && !waiting; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      waiting = (await watcher.query(`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE 'select %from "tasks"%for update%'`)).rows[0].n;
    }
    assert.equal(waiting, 1, 'the edit waits for the task with the lowest id');
    const free = await watcher.query('SELECT id FROM tasks WHERE org_id=$1 FOR UPDATE SKIP LOCKED', [org]);
    assert.equal(free.rowCount, ids.length - 1, 'every later task is still free for the other edit');
    await other.query('COMMIT');
    assert.equal((await edit).updated, ids.length);
  } finally {
    await other.end();
    await watcher.end();
  }
});

const app = new Hono();
app.use('*', async (ctx, next) => { ctx.set('user' as never, { id: member, org_id: org, role: 'member' } as never); await next(); });
app.route('/tasks', taskRoutes);
const ask = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(`/tasks${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json() as any };
};
let number = 100;
/** Three tasks that the member made, and one of the owner's that is theirs as its assignee. */
const fresh = async (parent?: string, id = randomUUID()) => {
  await c.query(`INSERT INTO tasks(id,org_id,project_id,number,title,status,priority,created_by,parent_task_id) VALUES($1,$2,$3,$4,'Task','todo','p2',$5,$6)`, [id, org, project, number += 1, member, parent ?? null]);
  return id;
};
const theirs = async () => {
  const made = [await fresh(), await fresh(), await fresh()];
  await c.query('UPDATE tasks SET created_by=$2, assignee_id=$3 WHERE id=$1', [made[2], owner, member]);
  return made;
};
/** Another connection holds all of `held` and makes `change`; it is saved once the request waits. */
const during = async (held: string[], change: [string, unknown[]], request: () => ReturnType<typeof ask>) => {
  const other = await connect();
  try {
    await other.query('BEGIN');
    const { pid } = (await other.query('SELECT pg_backend_pid() AS pid')).rows[0];
    await other.query('SELECT id FROM tasks WHERE id=ANY($1) ORDER BY id FOR UPDATE', [held]);
    await other.query(...change);
    let answered = false;
    const answer = request().finally(() => { answered = true; });
    for (let i = 0; i < 400 && !answered; i += 1) {
      if ((await c.query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rowCount) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await other.query('COMMIT');
    return await answer;
  } finally {
    await other.end();
  }
};
const now = async (made: string[]) => {
  const rows = (await c.query('SELECT id, priority, is_deleted FROM tasks WHERE id=ANY($1)', [made])).rows;
  return made.map((id) => { const row = rows.find((task) => task.id === id)!; return row.is_deleted ? 'deleted' : row.priority; });
};
const lines = async (id: string) => (await c.query('SELECT 1 FROM task_activity WHERE task_id=$1', [id])).rowCount;
const REMOVE: [string, unknown[]] = [`UPDATE org_members SET is_active=false WHERE user_id=$1`, [member]];
const DELETE_PROJECT: [string, unknown[]] = ['UPDATE projects SET is_deleted=true WHERE id=$1', [project]];
const restore = async () => {
  await c.query('UPDATE org_members SET is_active=true WHERE user_id=$1', [member]);
  await c.query('UPDATE projects SET is_deleted=false WHERE id=$1', [project]);
};

test('a change of many leaves out what is not theirs any more by the time it holds the tasks', async () => {
  const change = (made: string[]) => () => ask('PATCH', '/bulk', { task_ids: made, updates: { priority: 'p0' } });
  try {
    const closed = await theirs();
    const some = await during(closed, [`UPDATE tasks SET assignee_id=NULL, metadata='{"visibility":"restricted"}' WHERE id=$1`, [closed[2]]], change(closed));
    assert.deepEqual([some.status, some.body.updated, some.body.updated_ids.sort()], [200, 2, closed.slice(0, 2).sort()]);
    assert.deepEqual([await now(closed), await lines(closed[2]!)], [['p0', 'p0', 'p2'], 0]);

    const left = await theirs();
    const none = await during(left, REMOVE, change(left));
    assert.deepEqual([none.status, none.body.updated], [200, 0]);
    assert.deepEqual(await now(left), ['p2', 'p2', 'p2']);
    await restore();

    const away = await theirs();
    const refused = await during(away, DELETE_PROJECT, change(away));
    assert.deepEqual([refused.status, refused.body.code], [409, 'PROJECT_DELETED']);
    assert.deepEqual(await now(away), ['p2', 'p2', 'p2']);
  } finally { await restore(); }
});

test('what may not be deleted any more by the time it is held stays, with its subtasks', async () => {
  const several = (made: string[]) => () => ask('POST', '/bulk-delete', { task_ids: made });
  const one = (id: string) => () => ask('DELETE', `/${id}`);
  // Somebody else has it now: still to be read, no more to be deleted.
  const handOver = (id: string): [string, unknown[]] => ['UPDATE tasks SET assignee_id=$2 WHERE id=$1', [id, owner]];
  try {
    const made = await theirs();
    const part = await fresh(made[2]);
    const some = await during(made, handOver(made[2]!), several(made));
    assert.deepEqual([some.status, some.body], [200, { success: true, deleted: 2, deleted_ids: made.slice(0, 2) }]);
    assert.deepEqual([await now(made), await lines(made[2]!), await lines(part)], [['deleted', 'deleted', 'p2'], 0, 0]);
    assert.equal((await c.query('SELECT parent_task_id FROM tasks WHERE id=$1', [part])).rows[0].parent_task_id, made[2]);

    const alone = (await theirs())[2]!;
    const lost = await during([alone], handOver(alone), one(alone));
    assert.deepEqual([lost.status, lost.body.code, await now([alone])], [404, 'NOT_FOUND', ['p2']]);

    for (const [change, status, codes] of [[REMOVE, 404, ['TASK_NOT_FOUND', 'NOT_FOUND']], [DELETE_PROJECT, 409, ['PROJECT_DELETED', 'PROJECT_DELETED']]] as const) {
      const [a, b, d] = await theirs();
      const both = await during([a!, b!], change, several([a!, b!]));
      await restore();
      const single = await during([d!], change, one(d!));
      await restore();
      assert.deepEqual([both.status, both.body.code, single.status, single.body.code], [status, codes[0], status, codes[1]]);
      assert.deepEqual(await now([a!, b!, d!]), ['p2', 'p2', 'p2']);
    }
  } finally { await restore(); }
});

test('deleting a task and changing it with its subtasks wait for each other', async () => {
  for (let round = 0; round < 25; round += 1) {
    const [low, high] = [randomUUID(), randomUUID()].sort() as [string, string];
    const parent = await fresh(undefined, high);
    const part = await fresh(parent, low);
    const answers = await Promise.all([ask('DELETE', `/${parent}`), ask('PATCH', '/bulk', { task_ids: [part, parent], updates: { priority: round % 2 ? 'p0' : 'p1' } })]);
    // The change of both may come after the deletion was seen.
    assert.ok(answers[0]!.status === 200 && [200, 404].includes(answers[1]!.status), JSON.stringify(answers));
  }
});

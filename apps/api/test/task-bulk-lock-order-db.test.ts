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
import { closeDb } from '../src/lib/db.js';
import { bulkUpdateTasks } from '../src/lib/task-bulk-update.js';

const connect = async () => {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  return client;
};
const org = randomUUID(), owner = randomUUID(), project = randomUUID();
// Stored newest id first, so the order on disk is not the order of the ids.
const ids = Array.from({ length: 6 }, () => randomUUID()).sort().reverse();
let c: pg.Client;

before(async () => {
  c = await connect();
  await c.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1)', [org]);
  await c.query(`INSERT INTO users(id,email,name) VALUES($1,$1||'@bulk.test',$1)`, [owner]);
  await c.query(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'owner',true)`, [randomUUID(), org, owner]);
  await c.query(`INSERT INTO projects(id,org_id,name,prefix) VALUES($1,$2,$1,'BLK')`, [project, org]);
  for (const [index, id] of ids.entries()) {
    await c.query(`INSERT INTO tasks(id,org_id,project_id,number,title,status,created_by) VALUES($1,$2,$3,$4,'Task','todo',$5)`, [id, org, project, index + 1, owner]);
  }
});
after(async () => {
  for (const table of ['task_activity', 'tasks', 'projects', 'org_members']) await c.query(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
  await c.query('DELETE FROM orgs WHERE id=$1', [org]);
  await c.query('DELETE FROM users WHERE id=$1', [owner]);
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

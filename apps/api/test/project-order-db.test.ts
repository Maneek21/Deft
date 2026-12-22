/**
 * Home lists the projects in the order of the side menu, and that order holds:
 * a project that was changed keeps its place, on both.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/project-order-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { dashboardRoutes } from '../src/routes/dashboard.js';
import { projectRoutes } from '../src/routes/projects.js';

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const org = randomUUID(), owner = randomUUID();
const project: Record<string, string> = { First: randomUUID(), Second: randomUUID(), Third: randomUUID(), Fourth: randomUUID() };

before(async () => {
  await c.connect();
  await c.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1)', [org]);
  await c.query(`INSERT INTO users(id,email,name) VALUES($1,$1||'@order.test',$1)`, [owner]);
  await c.query(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'owner',true)`, [randomUUID(), org, owner]);
  // Written in another order than they were made in.
  for (const [name, day] of [['Third', 3], ['First', 1], ['Fourth', 4], ['Second', 2]] as const) {
    await c.query(`INSERT INTO projects(id,org_id,name,prefix,created_at) VALUES($1,$2,$3,$4,$5)`,
      [project[name], org, name, name.slice(0, 3).toUpperCase(), `2026-12-0${day} 09:00`]);
  }
});
after(async () => {
  for (const sql of ['DELETE FROM projects WHERE org_id=$1', 'DELETE FROM org_members WHERE org_id=$1', 'DELETE FROM orgs WHERE id=$1']) {
    await c.query(sql, [org]).catch(() => undefined);
  }
  await c.query('DELETE FROM users WHERE id=$1', [owner]).catch(() => undefined);
  await c.end();
  await closeDb();
});

async function read(path: string): Promise<any> {
  const app = new Hono();
  app.use('*', async (ctx, next) => {
    ctx.set('user' as never, { id: owner, org_id: org, email: `${owner}@order.test`, role: 'owner', sid: 's' } as never);
    await next();
  });
  app.route('/projects', projectRoutes);
  app.route('/dashboard', dashboardRoutes);
  const res = await app.request(path);
  assert.equal(res.status, 200, path);
  return res.json();
}
const names = (rows: Array<{ name: string }>) => rows.map((row) => row.name);
const ORDER = ['First', 'Second', 'Third', 'Fourth'];

test('Home and the side menu show the projects oldest first, also after one of them was changed', async () => {
  assert.deepEqual(names(await read('/projects')), ORDER);
  assert.deepEqual(names((await read('/dashboard')).projects), ORDER);
  await c.query(`UPDATE projects SET color='#123456', task_counter=9 WHERE id=$1`, [project.First]);
  await c.query(`UPDATE projects SET is_archived=true WHERE id=$1`, [project.Third]);
  await c.query(`UPDATE projects SET is_archived=false WHERE id=$1`, [project.Third]);
  assert.deepEqual(names(await read('/projects')), ORDER);
  assert.deepEqual(names((await read('/dashboard')).projects), ORDER);
});

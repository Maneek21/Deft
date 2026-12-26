/**
 * A project's tasks are listed in the order they were made while nobody has
 * dragged them; and the list of deleted projects
 * names each one's lead, who may restore it.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/project-paste-restore-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { projectRoutes } from '../src/routes/projects.js';
import { taskRoutes } from '../src/routes/tasks.js';

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const org = randomUUID(), other = randomUUID(), lead = randomUUID(), guest = randomUUID(), project = randomUUID(), foreign = randomUUID();

before(async () => {
  await c.connect();
  await c.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1),($2,$2,$2)', [org, other]);
  await c.query(`INSERT INTO users(id,email,name) VALUES($1,$1||'@paste.test',$1)`, [lead]);
  await c.query(`INSERT INTO users(id,email,name) VALUES($1,$1||'@paste.test',$1)`, [guest]);
  await c.query(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true),($4,$2,$5,'guest',true)`, [randomUUID(), org, lead, randomUUID(), guest]);
  await c.query(`INSERT INTO projects(id,org_id,name,prefix,lead_id) VALUES($1,$2,'Paste','PST',$3)`, [project, org, lead]);
  await c.query(`INSERT INTO projects(id,org_id,name,prefix,is_deleted,deleted_at) VALUES($1,$2,'Elsewhere','ELS',true,now())`, [foreign, other]);
});
after(async () => {
  for (const sql of ['DELETE FROM job_queue WHERE payload->>\'orgId\'=$1', 'DELETE FROM native_create_requests WHERE org_id=$1', 'DELETE FROM task_activity WHERE org_id=$1',
    'DELETE FROM tasks WHERE org_id=$1', 'DELETE FROM projects WHERE org_id=$1', 'DELETE FROM org_members WHERE org_id=$1', 'DELETE FROM orgs WHERE id=$1']) {
    for (const id of [org, other]) await c.query(sql, [id]).catch(() => undefined);
  }
  await c.query('DELETE FROM users WHERE id=ANY($1)', [[lead, guest]]).catch(() => undefined);
  await c.end();
  await closeDb();
});

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}, viewer = { id: lead, role: 'member' }) {
  const app = new Hono();
  app.use('*', async (ctx, next) => {
    ctx.set('user' as never, { ...viewer, org_id: org, email: `${viewer.id}@paste.test`, sid: 's' } as never);
    await next();
  });
  app.route('/projects', projectRoutes);
  app.route('/tasks', taskRoutes);
  const res = await app.request(path.startsWith('/tasks/') ? path : `/projects${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } }) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

test('tasks made one after the other are listed in the order of their numbers', async () => {
  const titles = Array.from({ length: 12 }, (_, i) => `Line ${i + 1}`);
  for (const title of titles) assert.equal((await call('POST', `/${project}/tasks`, { title }, { 'Idempotency-Key': `paste-${title.replace(' ', '-')}` })).status, 201);
  assert.equal((await call('POST', `/${project}/tasks`, { title: 'Line 3' }, { 'Idempotency-Key': 'paste-Line-3' })).status, 201, 'the same request again');
  // Rows that share a place, written in another order than their numbers.
  for (const number of [103, 101, 102]) {
    await c.query(`INSERT INTO tasks(id,org_id,project_id,number,title,created_by,sort_order) VALUES($1,$2,$3,$4,$5,$6,50)`, [randomUUID(), org, project, number, `Later ${number}`, lead]);
  }
  // One was dragged to the top: the others keep their order.
  await c.query('UPDATE tasks SET sort_order=-1 WHERE project_id=$1 AND number=103', [project]);
  for (const path of [`/${project}/tasks`, `/tasks/project/${project}`]) {
    const listed = await call('GET', path);
    assert.deepEqual(listed.body.map((task: { title: string }) => task.title), ['Later 103', ...titles, 'Later 101', 'Later 102'], path);
  }
});

test('a deleted project is listed with its lead, for this workspace only', async () => {
  assert.equal((await call('DELETE', `/${project}`)).status, 204);
  const { body } = await call('GET', '/recently-deleted');
  assert.deepEqual(body.map((row: { id: string; lead_id: string | null }) => [row.id, row.lead_id]), [[project, lead]]);
  // A guest is told of the projects they lead only, and by no lead: they cannot restore one.
  const asGuest = () => call('GET', '/recently-deleted', undefined, {}, { id: guest, role: 'guest' });
  assert.deepEqual((await asGuest()).body, []);
  await c.query('UPDATE projects SET lead_id=$2 WHERE id=$1', [project, guest]);
  assert.deepEqual((await asGuest()).body.map((row: { id: string; lead_id: string | null }) => [row.id, row.lead_id]), [[project, null]]);
  await c.query('UPDATE projects SET lead_id=$2 WHERE id=$1', [project, lead]);
  assert.equal((await call('POST', `/${project}/restore`, {})).status, 200);
});

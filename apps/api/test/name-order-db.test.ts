// Lists sorted by name go by the first 100 characters, then by id
// (lib/name-order.ts): labels, channels to join, task templates, subtasks,
// the task table and its pages.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Hono } from 'hono';
import { closeDb } from '../src/lib/db.js';
import { queryCompactTasks } from '../src/lib/task-compact-query.js';
import { spaceRoutes } from '../src/routes/spaces.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const c = new pg.Client({ connectionString: url ?? undefined });
const run = randomUUID().slice(0, 8);
const org = randomUUID(), user = randomUUID(), project = randomUUID(), parent = randomUUID();
const start = `name ${run} `.padEnd(100, 'x');
// In id order the endings go the other way, so only the id can put them in this order.
const names = [`${start} c`, `${start} b`, `${start} a`];
const idOf = (kind: number, at: number) => `${run}-0000-4000-8${kind}00-00000000000${at}`;

const app = new Hono();
app.use('*', async (ctx, next) => { ctx.set('user', { id: user, org_id: org, email: 'x', name: 'x', role: 'owner' } as never); await next(); });
app.route('/api/tasks', taskRoutes);
app.route('/api/spaces', spaceRoutes);
const get = async (path: string) => {
  const res = await app.request(path);
  assert.equal(res.status, 200, path);
  return res.json();
};

before(async () => {
  if (skip) return;
  await c.connect();
  await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Name Order', $2)`, [org, `name-order-${run}`]);
  await c.query(`INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, 'Olive', 'hash')`, [user, `no-${run}@test.local`]);
  await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'owner', true)`, [org, user]);
  await c.query(`INSERT INTO projects (id, org_id, name, prefix, task_counter) VALUES ($1, $2, 'names', 'NAM', 100)`, [project, org]);
  const task = (id: string, number: number, title: string, under: string | null, template: boolean) => c.query(
    `INSERT INTO tasks (id, org_id, project_id, number, title, created_by, status, parent_task_id, is_template) VALUES ($1, $2, $3, $4, $5, $6, 'todo', $7, $8)`,
    [id, org, project, number, title, user, under, template]);
  await task(parent, 1, 'a parent', null, false);
  for (const [at, name] of names.entries()) {
    await c.query(`INSERT INTO labels (id, org_id, name, color) VALUES ($1, $2, $3, '#112233')`, [idOf(1, at), org, name]);
    await c.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'public', $4)`, [idOf(2, at), org, name, user]);
    await task(idOf(3, at), 10 + at, name, parent, false);
    await task(idOf(4, at), 20 + at, name, null, true);
    await task(idOf(5, at), 30 + at, name, null, false);
  }
});

after(async () => {
  if (skip) return;
  for (const table of ['tasks', 'labels', 'spaces', 'projects', 'org_members']) await c.query(`DELETE FROM ${table} WHERE org_id = $1`, [org]);
  await c.query('DELETE FROM users WHERE id = $1', [user]);
  await c.query('DELETE FROM orgs WHERE id = $1', [org]);
  await c.end();
  await closeDb();
});

test('lists sorted by name go by its first characters, then by id', { skip }, async () => {
  const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id);
  const expected = (kind: number) => names.map((_, at) => idOf(kind, at));
  assert.deepEqual(ids(await get('/api/tasks/labels')), expected(1));
  assert.deepEqual(ids((await get('/api/spaces/browse')).spaces), expected(2));
  assert.deepEqual(ids((await get(`/api/tasks/${parent}/subtree`)).subtasks), expected(3));
  assert.deepEqual(ids((await get('/api/tasks/templates')).templates), expected(4));
});

test('the task table sorted by title gives every task once over its pages', { skip }, async () => {
  const seen: string[] = [];
  let cursor = '';
  do {
    const page = await get(`/api/tasks/table?project_id=${project}&sort=title:asc:last&page_size=1${cursor}`);
    seen.push(...page.data.map((task: { id: string }) => task.id));
    cursor = page.next_cursor ? `&cursor=${encodeURIComponent(page.next_cursor)}` : '';
  } while (cursor && seen.length < 10);
  assert.deepEqual(seen, [parent, ...names.map((_, at) => idOf(5, at))]);
});

test('sorted by a name whose capitals PostgreSQL and JavaScript lower differently, the table gives every task once', { skip }, async () => {
  // A capital sigma at the end of a word, a dotted capital I, and a cut that makes a sigma the last letter.
  const capitals = ['ΟΔΟΣ', 'ΟΔΟΣ', 'İZMİR', `${'Α'.repeat(99)}ΣΑ`, `${'Α'.repeat(99)}ΣΒ`];
  const ids: string[] = [];
  for (const [at, name] of capitals.entries()) {
    const [person, folder, label, task] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    ids.push(task);
    await c.query(`INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, $3, 'hash')`, [person, `no-${run}-${at}@test.local`, name]);
    await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'member', true)`, [org, person]);
    await c.query(`INSERT INTO projects (id, org_id, name, prefix, task_counter) VALUES ($1, $2, $3, $4, 1)`, [folder, org, name, `CA${at}`]);
    await c.query(`INSERT INTO labels (id, org_id, name, color) VALUES ($1, $2, $3, '#112233')`, [label, org, `${name}${at === 1 ? ' ' : ''}`]);
    await c.query(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, assignee_id, status) VALUES ($1, $2, $3, 1, $4, $5, $6, 'in_review')`, [task, org, folder, name, user, person]);
    await c.query(`INSERT INTO task_labels (task_id, label_id) VALUES ($1, $2)`, [task, label]);
    // Everybody's own task, with the same second person: one list over five projects.
    await c.query(`INSERT INTO task_assignees (id, task_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [task, user]);
  }
  try {
    for (const field of ['title', 'assignee', 'labels', 'project']) for (const direction of ['asc', 'desc']) {
      const seen: string[] = [];
      let cursor = '';
      do {
        const page = await get(`/api/tasks/table?mine=true&status=in_review&sort=${field}:${direction}:last&page_size=1${cursor}`);
        seen.push(...page.data.map((task: { id: string }) => task.id));
        assert.ok(!('name_cursor_values' in page.data[0]));
        cursor = page.next_cursor ? `&cursor=${encodeURIComponent(page.next_cursor)}` : '';
      } while (cursor && seen.length < 10);
      assert.deepEqual([...seen].sort(), [...ids].sort(), `${field} ${direction}`);
    }
  } finally {
    for (const table of ['task_labels', 'task_assignees']) await c.query(`DELETE FROM ${table} WHERE task_id = ANY($1)`, [ids]);
    await c.query('DELETE FROM tasks WHERE id = ANY($1)', [ids]);
    await c.query('DELETE FROM org_members WHERE org_id = $1 AND user_id <> $2', [org, user]);
    await c.query('DELETE FROM users WHERE email LIKE $1', [`no-${run}-_@test.local`]);
  }
});

test('a task view and an agent’s task list sorted by title go by it too', { skip }, async () => {
  const rows = await queryCompactTasks({ project_id: project, sort: { field: 'title', direction: 'asc' } }, { orgId: org, userId: user });
  assert.deepEqual(rows.map((row) => row.id).filter((id) => id.includes('-8500-')), names.map((_, at) => idOf(5, at)));
});

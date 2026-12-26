// Putting the same label on a task twice, or linking two tasks twice the same
// way, says it is there already and stores nothing more, for a person and for
// Defty. Defty's label counts as done.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Hono } from 'hono';
import { closeDb } from '../src/lib/db.js';
import { executeActionDirect } from '../src/lib/agent-actions.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const c = new pg.Client({ connectionString: url ?? undefined });
const run = randomUUID().slice(0, 8);
const [org, person, project, first, second, label] = Array.from({ length: 6 }, () => randomUUID()) as [string, string, string, string, string, string];

const app = new Hono();
app.use('*', async (ctx, next) => {
  ctx.set('user', { id: person, org_id: org, email: `tw-${run}@test.local`, sid: 's', role: 'member' } as never);
  await next();
});
app.route('/api/tasks', taskRoutes);
const post = (path: string, body: unknown) => app.request(`/api/tasks/${first}${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const count = async (table: 'task_labels' | 'task_relationships', column: string) =>
  Number((await c.query(`SELECT count(*) FROM ${table} WHERE ${column} = $1`, [first])).rows[0].count);

before(async () => {
  if (skip) return;
  await c.connect();
  await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Twice', $2)`, [org, `twice-${run}`]);
  await c.query(`INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, 'Pat', 'hash')`, [person, `tw-${run}@test.local`]);
  await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'member', true)`, [org, person]);
  await c.query(`INSERT INTO projects (id, org_id, name, prefix, task_counter) VALUES ($1, $2, 'Twice', 'TWI', 10)`, [project, org]);
  for (const [number, task] of [first, second].entries()) {
    await c.query(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, status) VALUES ($1, $2, $3, $4, 'twice', $5, 'todo')`, [task, org, project, number + 1, person]);
  }
  await c.query(`INSERT INTO labels (id, org_id, name, color) VALUES ($1, $2, 'Twice', '#112233')`, [label, org]);
});

after(async () => {
  if (skip) return;
  for (const text of [
    'DELETE FROM job_queue WHERE org_id = $1', 'DELETE FROM task_activity WHERE org_id = $1', 'DELETE FROM agent_actions WHERE org_id = $1', 'DELETE FROM audit_log WHERE org_id = $1',
    'DELETE FROM task_labels WHERE label_id IN (SELECT id FROM labels WHERE org_id = $1)', 'DELETE FROM labels WHERE org_id = $1',
    'DELETE FROM task_relationships WHERE source_task_id IN (SELECT id FROM tasks WHERE org_id = $1)',
    'DELETE FROM tasks WHERE org_id = $1', 'DELETE FROM projects WHERE org_id = $1', 'DELETE FROM org_members WHERE org_id = $1',
  ]) await c.query(text, [org]).catch(() => {});
  await c.query('DELETE FROM users WHERE id = $1', [person]).catch(() => {});
  await c.query('DELETE FROM orgs WHERE id = $1', [org]).catch(() => {});
  await c.end();
  await closeDb();
});

test('the same label twice', { skip }, async () => {
  assert.equal((await post('/labels', { label_id: label })).status, 201);
  const again = await post('/labels', { label_id: label });
  assert.deepEqual([again.status, await again.json()], [409, { error: 'Label already attached', code: 'CONFLICT' }]);
  const defty = await executeActionDirect('add_label', { task_identifier: first, label_name: 'twice' }, org, person, null, 'auto');
  assert.ok(defty.success, defty.error ?? '');
  assert.equal(await count('task_labels', 'task_id'), 1);
});

test('the same link twice', { skip }, async () => {
  const link = { target_task_id: second, type: 'blocks' };
  const both = await Promise.all([post('/dependencies', link), post('/dependencies', link)]);
  assert.deepEqual(both.map((answer) => answer.status).sort(), [201, 409], 'also when both are sent at once');
  assert.deepEqual(await both.find((answer) => answer.status === 409)!.json(), { error: 'Dependency already exists', code: 'CONFLICT' });
  const defty = await executeActionDirect('add_dependency', { source_task_identifier: first, target_task_identifier: second, type: 'blocks' }, org, person, null, 'auto');
  assert.deepEqual([defty.success, defty.error], [false, 'Dependency already exists']);
  assert.equal(await count('task_relationships', 'source_task_id'), 1);
  // Another kind of link between the same two is a link of its own.
  assert.equal((await post('/dependencies', { target_task_id: second, type: 'relates_to' })).status, 201);
});

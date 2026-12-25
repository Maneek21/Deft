// Deleting a task keeps its subtasks: each becomes a task of its own in the
// list of its project, also one that the person deleting may not see.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { and, eq, inArray } from 'drizzle-orm';
import { orgMembers, orgs, projects, taskActivity, tasks, users } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { projectRoutes } from '../src/routes/projects.js';
import { taskRoutes } from '../src/routes/tasks.js';

const run = randomUUID().slice(0, 8);
const org = randomUUID(), otherOrg = randomUUID(), maker = randomUUID(), colleague = randomUUID();
const project = randomUUID(), otherProject = randomUUID();
const app = new Hono();
let number = 0;

before(async () => {
  await db.insert(orgs).values([org, otherOrg].map((id, i) => ({ id, name: 'Subtasks', slug: `subtasks-${i}-${run}` })));
  await db.insert(users).values([maker, colleague].map((id) => ({ id, name: `Person ${id.slice(0, 4)}`, email: `${id}@test.local` })));
  await db.insert(orgMembers).values([maker, colleague].map((id) => ({ org_id: org, user_id: id, role: 'member' as const })));
  await db.insert(projects).values([[project, org, 'SUB'], [otherProject, otherOrg, 'OTH']].map(([id, org_id, prefix]) => ({ id: id!, org_id: org_id!, name: prefix!, prefix: prefix!, created_by: maker })));
  app.use('*', async (c, next) => {
    c.set('user', { id: c.req.header('x-test-user') ?? maker, org_id: org, email: 'm@test.local', role: 'member' });
    await next();
  });
  app.route('/tasks', taskRoutes);
  app.route('/projects', projectRoutes);
});
after(async () => {
  for (const table of [taskActivity, tasks, projects, orgMembers]) await db.delete(table).where(inArray(table.org_id, [org, otherOrg]));
  await db.delete(orgs).where(inArray(orgs.id, [org, otherOrg]));
  await db.delete(users).where(inArray(users.id, [maker, colleague]));
  await closeDb();
});

const make = async (title: string, extra: Partial<typeof tasks.$inferInsert> = {}) => {
  const id = randomUUID();
  await db.insert(tasks).values({ id, org_id: org, project_id: project, number: ++number, title, created_by: maker, ...extra });
  return id;
};
const listed = async (user = maker): Promise<string[]> => {
  const res = await app.request(`/projects/${project}/tasks`, { headers: { 'x-test-user': user } });
  assert.equal(res.status, 200);
  return (await res.json() as Array<{ id: string }>).map((row) => row.id);
};
const row = async (id: string) => (await db.select().from(tasks).where(eq(tasks.id, id)))[0]!;
const history = async (id: string) => (await db.select({ action: taskActivity.action }).from(taskActivity)
  .where(and(eq(taskActivity.task_id, id), eq(taskActivity.org_id, org)))).map((line) => line.action);

test('the subtasks of a deleted task are in the list of the project from then on, each only for who may see it', async () => {
  const parent = await make('Errand');
  const child = await make('Buy tape', { parent_task_id: parent });
  const hidden = await make('Quiet errand', { parent_task_id: parent, created_by: colleague, metadata: { visibility: 'restricted' } });
  const gone = await make('Deleted before', { parent_task_id: parent, is_deleted: true });
  const elsewhere = await make('Another workspace', { parent_task_id: parent, org_id: otherOrg, project_id: otherProject });
  assert.equal((await listed()).includes(child), false);

  assert.equal((await app.request(`/tasks/${parent}`, { method: 'DELETE' })).status, 200);
  const mine = await listed();
  assert.deepEqual([parent, child, hidden, gone].map((id) => mine.includes(id)), [false, true, false, false]);
  assert.equal((await listed(colleague)).includes(hidden), true);
  assert.equal((await row(gone)).is_deleted, true);
  assert.equal((await row(elsewhere)).parent_task_id, parent, 'another workspace is left alone');
  assert.deepEqual([await history(parent), await history(child)], [['deleted'], ['parent_deleted']]);
});

test('several tasks deleted together keep the subtasks that are not among them', async () => {
  const first = await make('First'), second = await make('Second');
  const kept = await make('Kept', { parent_task_id: first });
  const chosen = await make('Chosen too', { parent_task_id: second });
  const res = await app.request('/tasks/bulk-delete', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ task_ids: [first, second, chosen] }),
  });
  assert.equal(res.status, 200);
  const shown = await listed();
  assert.deepEqual([first, second, chosen, kept].map((id) => shown.includes(id)), [false, false, false, true]);
  assert.deepEqual([(await row(chosen)).is_deleted, (await row(kept)).is_deleted], [true, false]);
  assert.deepEqual(await history(chosen), ['deleted']);
});

test('a task that may not be deleted keeps its subtasks where they are', async () => {
  const parent = await make('Not yours');
  const child = await make('Part of it', { parent_task_id: parent });
  assert.equal((await app.request(`/tasks/${parent}`, { method: 'DELETE', headers: { 'x-test-user': colleague } })).status, 403);
  assert.equal((await row(child)).parent_task_id, parent);
});

/**
 * What a task waits for is read once for a list, however many tasks the list has and however the planner joins: right
 * after an import it does not know yet how many tasks a workspace has, and takes a long list for one row.
 *
 * Run: DEFT_TEST_DATABASE_URL=postgres://…/deft_test npx tsx --test test/task-links-read-once-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { projectRoutes } from '../src/routes/projects.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
const TASKS = 30;
const LINKS = 1_000;
const run = randomUUID().slice(0, 8);
const project = randomUUID();
const elsewhere = randomUUID();
let fx: DrivesFixture;

/** `count` tasks of `project`, each waiting for the one before it. */
async function chain(projectId: string, mark: string, count: number) {
  const { client, orgId, people: { member } } = fx;
  await client.query(`INSERT INTO tasks(id,org_id,project_id,number,title,created_by,assignee_id,status,sort_order)
    SELECT $1 || '-' || n, $2, $3, n, 'Task ' || n, $4, $4, 'todo', n FROM generate_series(1, $5::int) n`, [`${mark}-${run}`, orgId, projectId, member, count]);
  await client.query(`INSERT INTO task_relationships(id,source_task_id,target_task_id,type)
    SELECT $1 || '-l' || n, $1 || '-' || (n - 1), $1 || '-' || n, 'blocks' FROM generate_series(2, $2::int) n`, [`${mark}-${run}`, count]);
}

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('links-once', { routes: [{ path: '/api/projects', app: projectRoutes }, { path: '/api/tasks', app: taskRoutes }] });
  await fx.client.query("INSERT INTO projects(id, org_id, name, prefix) VALUES ($1,$3,'List','LNK'), ($2,$3,'Away','AWL')", [project, elsewhere, fx.orgId]);
  await chain(elsewhere, 'away', LINKS + 1);
  await chain(project, 'here', TASKS);
});

after(async () => {
  if (!skip) {
    await fx.client.query('DELETE FROM task_relationships WHERE id LIKE $1 OR id LIKE $2', [`away-${run}-l%`, `here-${run}-l%`]);
    await fx.client.query('DELETE FROM tasks WHERE project_id = ANY($1::text[])', [[project, elsewhere]]);
    await fx.client.query('DELETE FROM projects WHERE id = ANY($1::text[])', [[project, elsewhere]]);
    await fx.teardown();
  }
  await closeDb();
});

type Plan = { 'Relation Name'?: string; 'Actual Loops': number; 'Actual Rows': number; Plans?: Plan[]; [key: string]: unknown };
/** How many rows of a table a statement looks at. */
function rowsRead(node: Plan, table: string): number {
  const own = node['Relation Name'] === table
    ? node['Actual Loops'] * (node['Actual Rows'] + Number(node['Rows Removed by Filter'] ?? 0) + Number(node['Rows Removed by Join Filter'] ?? 0)) : 0;
  return own + (node.Plans ?? []).reduce((sum, child) => sum + rowsRead(child, table), 0);
}

for (const [name, path, listed] of [
  ['a project', `/api/projects/${project}/tasks`, TASKS],
  ['one task of a project', `/api/projects/${project}/tasks?ids=here-${run}-7`, 1],
  ['my tasks', `/api/tasks/my?ids=here-${run}-7,here-${run}-8`, 2],
] as const) {
  test(`the links table is read once for ${name}`, { skip, timeout: 60_000 }, async (t) => {
    const query = t.mock.method(pg.Client.prototype, 'query');
    const res = await fx.request(fx.people.member, 'GET', path);
    const said = query.mock.calls.filter((call) => call.this !== fx.client).map((call) => {
      const asked = call.arguments[0] as unknown as string | { text: string; values?: unknown[] };
      return typeof asked === 'string' ? { text: asked, values: call.arguments[1] as unknown as unknown[] } : { text: asked.text, values: asked.values ?? (call.arguments[1] as unknown as unknown[]) };
    }).filter(({ text }) => text.includes('task_relationships'));
    query.mock.restore();
    assert.equal(res.status, 200);
    const rows = await res.json() as Array<{ id: string; blockers: Array<{ id: string; key: string; open: boolean }> }>;
    assert.equal(rows.length, listed);
    for (const row of rows) {
      const n = Number(row.id.split('-').at(-1));
      assert.deepEqual(row.blockers, n === 1 ? [] : [{ id: `here-${run}-${n - 1}`, key: `LNK-${n - 1}`, open: true }]);
    }
    assert.equal(said.length, 1, 'one statement asks for the links');
    // One snapshot, and the planner at its worst: a list it takes for one row is joined row by row.
    await fx.client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    let held = 0;
    let links = 0;
    let tasks = 0;
    try {
      for (const setting of ['enable_hashjoin', 'enable_mergejoin', 'enable_material', 'enable_memoize']) await fx.client.query(`SET LOCAL ${setting} = off`);
      held = (await fx.client.query('SELECT count(*)::int AS n FROM task_relationships')).rows[0].n;
      const plan = await fx.client.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${said[0]!.text}`, said[0]!.values);
      const root = plan.rows[0]['QUERY PLAN'][0].Plan as Plan;
      [links, tasks] = [rowsRead(root, 'task_relationships'), rowsRead(root, 'tasks')];
    } finally {
      await fx.client.query('ROLLBACK');
    }
    t.diagnostic(`${links} of ${held} links looked at, and ${tasks} tasks`);
    // Twice: a large table is read by several workers, and their numbers are rounded.
    assert.ok(links <= 2 * held, `${links} links looked at, the table has ${held}`);
    assert.ok(tasks <= 2 * listed, `${tasks} tasks looked at for a list of ${listed}`);
  });
}

test('a task of another workspace is not told what it waits for', { skip }, async () => {
  const { client, people: { member } } = fx;
  const [otherOrg, stray] = [randomUUID(), `here-${run}-99`];
  await client.query("INSERT INTO orgs(id, name, slug) VALUES ($1, 'Other', $1)", [otherOrg]);
  try {
    // Nothing in Deft writes such a row: its project is of one workspace, the task itself of another.
    await client.query(`INSERT INTO tasks(id,org_id,project_id,number,title,created_by,status,sort_order) VALUES ($1,$2,$3,99,'Stray',$4,'todo',99)`, [stray, otherOrg, project, member]);
    await client.query("INSERT INTO task_relationships(id,source_task_id,target_task_id,type) VALUES ($1,$2,$3,'blocks')", [`${stray}-l`, `here-${run}-1`, stray]);
    const res = await fx.request(member, 'GET', `/api/projects/${project}/tasks`);
    const row = (await res.json() as Array<{ id: string; blockers: unknown[] }>).find((task) => task.id === stray);
    assert.deepEqual(row?.blockers ?? [], []);
  } finally {
    await client.query('DELETE FROM task_relationships WHERE target_task_id = $1', [stray]);
    await client.query('DELETE FROM tasks WHERE id = $1', [stray]);
    await client.query('DELETE FROM orgs WHERE id = $1', [otherOrg]);
  }
});

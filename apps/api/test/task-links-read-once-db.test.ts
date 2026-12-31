/**
 * The links between tasks are read once for a list, and once for each end by the undo of an import, however many tasks
 * there are and however the planner joins: right after an import it does not know yet how many tasks a workspace has,
 * and takes a long list for one row.
 *
 * Run: DEFT_TEST_DATABASE_URL=postgres://…/deft_test npx tsx --test test/task-links-read-once-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test, type TestContext } from 'node:test';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { undoTaskImport } from '../src/lib/task-imports.js';
import { projectRoutes } from '../src/routes/projects.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
const TASKS = 30;
const LINKS = 1_000;
/** The task of the project that a guest may not see. */
const KEPT = 5;
const run = randomUUID().slice(0, 8);
const project = randomUUID();
const elsewhere = randomUUID();
const brought = randomUUID();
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
  await fx.client.query("INSERT INTO projects(id, org_id, name, prefix) VALUES ($1,$4,'List','LNK'), ($2,$4,'Away','AWL'), ($3,$4,'File','FIL')", [project, elsewhere, brought, fx.orgId]);
  await chain(elsewhere, 'away', LINKS + 1);
  await chain(project, 'here', TASKS);
  await chain(brought, 'file', TASKS);
  // The guest is in the room the project belongs to, and one of its tasks is kept from them.
  await fx.client.query('INSERT INTO project_spaces(id, project_id, space_id) VALUES ($1, $1, $2)', [project, fx.spaces.team]);
  await fx.client.query(`UPDATE tasks SET metadata = '{"visibility":"restricted"}' WHERE id = $1`, [`here-${run}-${KEPT}`]);
});

after(async () => {
  if (!skip) {
    await fx.client.query('DELETE FROM task_relationships WHERE id LIKE ANY($1::text[])', [[`away-${run}-l%`, `here-${run}-l%`, `file-${run}-l%`]]);
    await fx.client.query('DELETE FROM task_imports WHERE project_id = $1', [brought]);
    await fx.client.query('DELETE FROM task_activity WHERE task_id LIKE $1', [`file-${run}-%`]);
    await fx.client.query('DELETE FROM tasks WHERE project_id = ANY($1::text[])', [[project, elsewhere, brought]]);
    await fx.client.query('DELETE FROM project_spaces WHERE id = $1', [project]);
    await fx.client.query('DELETE FROM projects WHERE id = ANY($1::text[])', [[project, elsewhere, brought]]);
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

type Said = { text: string; values: unknown[] | undefined };
/** What `work` answers, and the statements about links that Deft sent for it. */
async function heard<T>(t: TestContext, work: () => Promise<T>): Promise<{ answer: T; said: Said[] }> {
  const query = t.mock.method(pg.Client.prototype, 'query');
  try {
    const answer = await work();
    const said = query.mock.calls.filter((call) => call.this !== fx.client).map((call): Said => {
      const asked = call.arguments[0] as unknown as string | { text: string; values?: unknown[] };
      const values = call.arguments[1] as unknown as unknown[] | undefined;
      return typeof asked === 'string' ? { text: asked, values } : { text: asked.text, values: asked.values ?? values };
    });
    return { answer, said: said.filter(({ text }) => text.includes('task_relationships')) };
  } finally {
    query.mock.restore();
  }
}

/** The rows a statement looks at with the planner at its worst: a list it takes for one row is joined row by row. */
async function atWorst(t: TestContext, { text, values }: Said): Promise<{ held: number; links: number; all: number; tasks: number }> {
  // One snapshot: other tests write links too.
  await fx.client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  try {
    for (const setting of ['enable_hashjoin', 'enable_mergejoin', 'enable_material', 'enable_memoize']) await fx.client.query(`SET LOCAL ${setting} = off`);
    const count = (await fx.client.query('SELECT (SELECT count(*) FROM task_relationships) AS links, (SELECT count(*) FROM tasks) AS tasks')).rows[0];
    const [held, all] = [Number(count.links), Number(count.tasks)];
    const plan = await fx.client.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, values);
    const root = plan.rows[0]['QUERY PLAN'][0].Plan as Plan;
    const [links, tasks] = [rowsRead(root, 'task_relationships'), rowsRead(root, 'tasks')];
    t.diagnostic(`${links} of ${held} links looked at, and ${tasks} tasks`);
    return { held, links, all, tasks };
  } finally {
    await fx.client.query('ROLLBACK');
  }
}

for (const [name, path, listed, reader] of [
  ['a project', `/api/projects/${project}/tasks`, TASKS, 'member'],
  ['a project a guest reads', `/api/projects/${project}/tasks`, TASKS - 1, 'guest'],
  ['one task of a project', `/api/projects/${project}/tasks?ids=here-${run}-7`, 1, 'member'],
  ['my tasks', `/api/tasks/my?ids=here-${run}-7,here-${run}-8`, 2, 'member'],
] as const) {
  test(`the links table is read once for ${name}`, { skip, timeout: 60_000 }, async (t) => {
    const { answer: res, said } = await heard(t, () => fx.request(fx.people[reader], 'GET', path));
    assert.equal(res.status, 200);
    const rows = await res.json() as Array<{ id: string; blockers: Array<{ id: string; key: string; open: boolean }> }>;
    assert.equal(rows.length, listed);
    for (const row of rows) {
      const n = Number(row.id.split('-').at(-1));
      const told = n > 1 && !(reader === 'guest' && n - 1 === KEPT);
      assert.deepEqual(row.blockers, !told ? [] : [{ id: `here-${run}-${n - 1}`, key: `LNK-${n - 1}`, open: true }]);
    }
    assert.equal(said.length, 1, 'one statement asks for the links');
    const { held, links, tasks } = await atWorst(t, said[0]!);
    // Twice: a large table is read by several workers, and their numbers are rounded.
    assert.ok(links <= 2 * held, `${links} links looked at, the table has ${held}`);
    assert.ok(tasks <= 2 * listed, `${tasks} tasks looked at for a list of ${listed}`);
  });
}

test('the undo of an import reads links and subtasks once, and keeps the tasks that have one', { skip, timeout: 60_000 }, async (t) => {
  const { client, orgId, people: { member } } = fx;
  const [importId, alone, parent] = [randomUUID(), `file-${run}-98`, `file-${run}-99`];
  for (const [task, n] of [[alone, 98], [parent, 99]]) await client.query("INSERT INTO tasks(id,org_id,project_id,number,title,created_by,status,sort_order) VALUES ($1,$2,$3,$4::int,'Task',$5,'todo',$4::int)", [task, orgId, brought, n, member]);
  // As the import made them: written at its time, each with one line of history.
  await client.query("INSERT INTO task_activity(id,org_id,task_id,user_id,action) SELECT id || '-a', org_id, id, created_by, 'created' FROM tasks WHERE project_id = $1", [brought]);
  await client.query(`INSERT INTO task_imports(id,org_id,project_id,created_by,file_name,task_count,made,imported_at)
    SELECT $1, $2, $3, $4, 'tasks.csv', count(*), jsonb_agg(jsonb_build_object('id', id, 'label_ids', '[]'::jsonb, 'assignee_ids', '[]'::jsonb)), now() FROM tasks WHERE project_id = $3`, [importId, orgId, brought, member]);
  await client.query('UPDATE tasks SET updated_at = i.imported_at FROM task_imports i WHERE i.id = $1 AND tasks.project_id = i.project_id', [importId]);
  await client.query('UPDATE tasks SET parent_task_id = $1 WHERE id = $2', [parent, `away-${run}-1`]);
  const { said } = await heard(t, () => undoTaskImport({ orgId, userId: member }, importId));
  const left = (await client.query('SELECT id FROM tasks WHERE project_id = $1 AND is_deleted = false', [brought])).rows;
  assert.equal(left.length, TASKS + 1);
  assert.ok(!left.some((task) => task.id === alone));
  assert.equal(said.length, 1, 'one statement asks for the links');
  const { held, links, all, tasks } = await atWorst(t, said[0]!);
  // Once for each end of a link.
  assert.ok(links <= 4 * held, `${links} links looked at, the table has ${held}`);
  assert.ok(tasks <= 4 * all, `${tasks} tasks looked at, the table has ${all}`);
});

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

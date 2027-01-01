/**
 * Loading additional assignees for a list of tasks reads the asked junction rows
 * once and looks each task up by id alone, however many tasks exist in the
 * workspace and however the planner joins when table statistics are absent.
 *
 * Run: DEFT_TEST_DATABASE_URL=postgres://.../deft_test npx tsx --test test/task-additional-assignees-plan-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test, type TestContext } from 'node:test';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { projectRoutes } from '../src/routes/projects.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
const TASKS = 30;
const EXTRA_TASKS = 1_000;
const HIDDEN_NUM = 5;
const run = randomUUID().slice(0, 8);
const project = randomUUID();
const elsewhere = randomUUID();
let fx: DrivesFixture;

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('coasgn-plan', {
    routes: [
      { path: '/api/projects', app: projectRoutes },
      { path: '/api/tasks', app: taskRoutes },
    ],
  });
  const { client, orgId, people: { owner, member, guest } } = fx;
  await client.query(
    "INSERT INTO projects(id, org_id, name, prefix) VALUES ($1, $3, 'Listed', 'LST'), ($2, $3, 'Away', 'AWY')",
    [project, elsewhere, orgId],
  );
  // Link the listed project to the team room so guest can read its unrestricted tasks.
  await client.query(
    'INSERT INTO project_spaces(id, project_id, space_id) VALUES ($1, $1, $2)',
    [project, fx.spaces.team],
  );

  // Many tasks and co-assignees in another project so a per-row scan stands out clearly.
  await client.query(
    `INSERT INTO tasks(id, org_id, project_id, number, title, created_by, assignee_id, status, sort_order)
     SELECT $1 || '-a' || n, $2, $3, n, 'Away ' || n, $4, $4, 'todo', n
     FROM generate_series(1, $5::int) n`,
    [run, orgId, elsewhere, member, EXTRA_TASKS],
  );
  await client.query(
    `INSERT INTO task_assignees(id, task_id, user_id)
     SELECT $1 || '-taa' || n, $1 || '-a' || n, $2
     FROM generate_series(1, $3::int) n`,
    [run, owner, EXTRA_TASKS],
  );

  // Listed tasks, each with owner as primary and member as co-assignee.
  await client.query(
    `INSERT INTO tasks(id, org_id, project_id, number, title, created_by, assignee_id, status, sort_order)
     SELECT $1 || '-h' || n, $2, $3, n, 'Here ' || n, $4, $4, 'todo', n
     FROM generate_series(1, $5::int) n`,
    [run, orgId, project, owner, TASKS],
  );
  await client.query(
    `INSERT INTO task_assignees(id, task_id, user_id)
     SELECT $1 || '-ta' || n, $1 || '-h' || n, $2
     FROM generate_series(1, $3::int) n`,
    [run, member, TASKS],
  );
  // One restricted task hidden from guest.
  await client.query(
    `UPDATE tasks SET metadata = '{"visibility":"restricted"}' WHERE id = $1`,
    [`${run}-h${HIDDEN_NUM}`],
  );
  // Old fixtures can leave a large primary index costed for only a few rows.
  // Refresh task estimates without changing the estimates for the assignments.
  await client.query('ANALYZE tasks (id)');
  // Ensure guest shares the team room with member so member's name is visible to guest.
  await client.query(
    `INSERT INTO space_members(id, space_id, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
    [`${run}-sm`, fx.spaces.team, guest],
  );
});

after(async () => {
  if (!skip) {
    await fx.client.query('DELETE FROM task_assignees WHERE id LIKE $1', [`${run}-ta%`]);
    await fx.client.query('DELETE FROM tasks WHERE project_id = ANY($1::text[])', [[project, elsewhere]]);
    await fx.client.query('DELETE FROM project_spaces WHERE id = $1', [project]);
    await fx.client.query('DELETE FROM projects WHERE id = ANY($1::text[])', [[project, elsewhere]]);
    await fx.teardown();
  }
  await closeDb();
});

type Plan = { 'Relation Name'?: string; 'Actual Loops': number; 'Actual Rows': number; Plans?: Plan[]; [prop: string]: unknown };

function rowsRead(node: Plan, table: string): number {
  const own = node['Relation Name'] === table
    ? node['Actual Loops'] * (node['Actual Rows'] + Number(node['Rows Removed by Filter'] ?? 0) + Number(node['Rows Removed by Join Filter'] ?? 0))
    : 0;
  return own + (node.Plans ?? []).reduce((sum, child) => sum + rowsRead(child, table), 0);
}

type Said = { text: string; values: unknown[] | undefined };

async function heard<T>(t: TestContext, work: () => Promise<T>): Promise<{ answer: T; said: Said[] }> {
  const query = t.mock.method(pg.Client.prototype, 'query');
  try {
    const answer = await work();
    const said = query.mock.calls.filter((call) => call.this !== fx.client).map((call): Said => {
      const asked = call.arguments[0] as unknown as string | { text: string; values?: unknown[] };
      const values = call.arguments[1] as unknown as unknown[] | undefined;
      return typeof asked === 'string' ? { text: asked, values } : { text: asked.text, values: asked.values ?? values };
    });
    return { answer, said: said.filter(({ text }) => /candidate_links\s+as\s+materialized/i.test(text)) };
  } finally {
    query.mock.restore();
  }
}

async function atWorst(t: TestContext, { text, values }: Said): Promise<{ heldTasks: number; tasksRead: number; heldLinks: number; linksRead: number }> {
  await fx.client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  try {
    for (const setting of ['enable_hashjoin', 'enable_mergejoin', 'enable_material', 'enable_memoize']) {
      await fx.client.query(`SET LOCAL ${setting} = off`);
    }
    const counts = (await fx.client.query(
      'SELECT (SELECT count(*) FROM tasks) AS tasks, (SELECT count(*) FROM task_assignees) AS links',
    )).rows[0];
    const heldTasks = Number(counts.tasks);
    const heldLinks = Number(counts.links);
    const plan = await fx.client.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, values);
    const root = plan.rows[0]['QUERY PLAN'][0].Plan as Plan;
    const tasksRead = rowsRead(root, 'tasks');
    const linksRead = rowsRead(root, 'task_assignees');
    t.diagnostic(`${tasksRead} of ${heldTasks} tasks read, ${linksRead} of ${heldLinks} task_assignees read`);
    return { heldTasks, tasksRead, heldLinks, linksRead };
  } finally {
    await fx.client.query('ROLLBACK');
  }
}

for (const [label, path, listed, reader] of [
  ['a project for a member', `/api/projects/${project}/tasks`, TASKS, 'member'],
  ['a project for a guest', `/api/projects/${project}/tasks`, TASKS - 1, 'guest'],
  ['a single task by id', `/api/projects/${project}/tasks?ids=${run}-h7`, 1, 'member'],
] as const) {
  test(`additional assignees look each task up once for ${label}`, { skip, timeout: 60_000 }, async (t) => {
    const { answer: res, said } = await heard(t, () => fx.request(fx.people[reader], 'GET', path));
    assert.equal(res.status, 200);
    const rows = await res.json() as Array<{ id: string; additional_assignees: Array<{ user_id: string }> }>;
    assert.equal(rows.length, listed);
    for (const row of rows) {
      assert.deepEqual(row.additional_assignees.map((p) => p.user_id), [fx.people.member]);
    }
    assert.equal(said.length, 1, 'one batch statement loads additional assignees');
    const { tasksRead, heldLinks, linksRead } = await atWorst(t, said[0]!);
    assert.ok(tasksRead <= 2 * listed, `${tasksRead} tasks looked at for a list of ${listed}`);
    assert.ok(linksRead <= 2 * heldLinks, `${linksRead} task_assignees looked at, table has ${heldLinks}`);
  });
}

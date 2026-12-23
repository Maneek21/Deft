/**
 * The task lists a page reads: GET /api/projects/:id/tasks, /api/tasks/my and /api/tasks/table, with and
 * without the descriptions (`?without=description`).
 *
 * Run: DEFT_TEST_DATABASE_URL=postgres://…/deft_test npx tsx --test test/task-list-fields-db.test.ts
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
const [project, elsewhere] = [randomUUID(), randomUUID()];
const T = { open: randomUUID(), other: randomUUID(), secret: randomUUID(), child: randomUUID(), secretChild: randomUUID(), away: randomUUID() };
let fx: DrivesFixture;

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('task-list', { routes: [{ path: '/api/projects', app: projectRoutes }, { path: '/api/tasks', app: taskRoutes }] });
  const { client, orgId, people: { member, member2 } } = fx;
  await client.query("INSERT INTO projects(id, org_id, name, prefix) VALUES ($1,$3,'List','LST'), ($2,$3,'Away','AWY')", [project, elsewhere, orgId]);
  await client.query('INSERT INTO project_spaces(id,project_id,space_id) VALUES ($1,$2,$3)', [randomUUID(), project, fx.spaces.team]);
  const add = (id: string, n: number, title: string, more: { parent?: string; restricted?: boolean; assignee?: string; project?: string } = {}) => client.query(
    `INSERT INTO tasks(id,org_id,project_id,number,title,description,created_by,assignee_id,status,parent_task_id,metadata,sort_order)
     VALUES ($1,$2,$3,$4::int,$5,$6,$7,$8,'todo',$9,$10,$4::int)`,
    [id, orgId, more.project ?? project, n, title, `<p>About ${title}</p>`, member2, more.assignee ?? null, more.parent ?? null, more.restricted ? '{"visibility":"restricted"}' : null]);
  await add(T.open, 1, 'Open', { assignee: member });
  await add(T.other, 2, 'Other', { assignee: member });
  await add(T.secret, 3, 'Secret', { restricted: true });
  await add(T.child, 4, 'Child', { parent: T.open });
  await add(T.secretChild, 5, 'Secret child', { parent: T.other, restricted: true });
  await add(T.away, 6, 'Away', { project: elsewhere, assignee: member });
});

after(async () => {
  if (!skip) {
    for (const table of ['tasks', 'project_spaces']) await fx.client.query(`DELETE FROM ${table} WHERE project_id = ANY($1::text[])`, [[project, elsewhere]]);
    await fx.client.query('DELETE FROM projects WHERE id = ANY($1::text[])', [[project, elsewhere]]);
    await fx.teardown();
  }
  await closeDb();
});

type Row = Record<string, unknown>;
const read = async (user: string, path: string) => {
  const res = await fx.request(user, 'GET', path);
  assert.equal(res.status, 200, path);
  const body = await res.json() as Row[] | { data: Row[] };
  return Array.isArray(body) ? body : body.data;
};
const LISTS = [`/api/projects/${project}/tasks`, '/api/tasks/my', `/api/tasks/table?project_id=${project}`];
const ask = (path: string, query: string) => `${path}${path.includes('?') ? '&' : '?'}${query}`;

test('a list asked without descriptions is the same list without them, and does not read them', { skip }, async (t) => {
  const { member } = fx.people;
  for (const path of LISTS) {
    const full = await read(member, path);
    assert.ok(full.length >= 2 && full.every((row) => String(row.description).startsWith('<p>About ')), path);
    const query = t.mock.method(pg.Client.prototype, 'query');
    const short = await read(member, ask(path, 'without=description'));
    const said = query.mock.calls.map((call) => { const q = call.arguments[0] as string | { text: string }; return typeof q === 'string' ? q : q.text; }).join('\n');
    query.mock.restore();
    assert.deepEqual(short, full.map(({ description: _description, ...row }) => row), path);
    assert.doesNotMatch(said, /"tasks"\."description"/, path);
    assert.deepEqual(await read(member, ask(path, 'without=something')), full, `${path}: an unknown value changes nothing`);
  }
});

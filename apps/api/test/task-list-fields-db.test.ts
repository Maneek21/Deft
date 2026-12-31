/**
 * The task lists a page reads: GET /api/projects/:id/tasks, /api/tasks/my and /api/tasks/table, without the
 * descriptions (`?without=description`) and only for changed tasks (`?ids=`).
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
const ids = (rows: Row[]) => rows.map((row) => row.id).sort();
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

test('only the rows of the tasks asked for, and a parent for its subtask', { skip }, async () => {
  const { member, member2, guest } = fx.people;
  const path = LISTS[0]!;
  const whole = new Map((await read(member2, path)).map((row) => [row.id, row]));
  assert.deepEqual(await read(member2, ask(path, `ids=${T.open}`)), [whole.get(T.open)], 'the row is the one the whole list has');
  assert.deepEqual(ids(await read(member2, ask(path, `ids=${T.open},${T.secret},${T.open}`))), [T.open, T.secret].sort());
  for (const user of [member, member2, guest]) assert.deepEqual(ids(await read(user, ask(path, `ids=${T.child}`))), [T.open]);
  assert.deepEqual(await read(member2, ask(path, `ids=${T.away},${randomUUID()}`)), [], 'not of this project');
  assert.deepEqual(ids(await read(member, ask('/api/tasks/my', `ids=${T.away},${T.child},${T.secret}`))), [T.away, T.open].sort());
});

test('a deleted subtask and a template do not lead to their parent', { skip }, async () => {
  const { member, member2 } = fx.people;
  for (const flag of ['is_deleted', 'is_template']) {
    await fx.client.query(`UPDATE tasks SET ${flag} = true WHERE id = $1`, [T.child]);
    try {
      assert.deepEqual(await read(member2, ask(LISTS[0]!, `ids=${T.child}`)), [], flag);
      assert.deepEqual(await read(member, ask('/api/tasks/my', `ids=${T.child}`)), [], flag);
    } finally {
      await fx.client.query(`UPDATE tasks SET ${flag} = false WHERE id = $1`, [T.child]);
    }
  }
  assert.deepEqual(ids(await read(member2, ask(LISTS[0]!, `ids=${T.child}`))), [T.open]);
});

test('a task hidden from the reader is not answered, nor the parent of a hidden subtask', { skip }, async () => {
  const { member, member2, guest, outsider } = fx.people;
  const path = LISTS[0]!;
  for (const user of [member, guest]) {
    assert.deepEqual(await read(user, ask(path, `ids=${T.secret}`)), []);
    assert.deepEqual(await read(user, ask(path, `ids=${T.secretChild}`)), []);
  }
  assert.deepEqual(ids(await read(member2, ask(path, `ids=${T.secretChild}`))), [T.other]);
  assert.equal((await fx.request(outsider, 'GET', ask(path, `ids=${T.open}`))).status, 404);
  assert.equal((await fx.request(guest, 'GET', `/api/projects/${elsewhere}/tasks?ids=${T.away}`)).status, 404);
});

test('ids that name no task, or more than 50, are refused', { skip }, async () => {
  for (const path of LISTS.slice(0, 2)) for (const value of ['', ',', Array.from({ length: 51 }, randomUUID).join(',')]) {
    const res = await fx.request(fx.people.member, 'GET', ask(path, `ids=${value}`));
    assert.deepEqual([res.status, (await res.json() as Row).code], [400, 'VALIDATION_ERROR']);
  }
});

test('the lists say what a task waits for, as far as the reader sees it, and whether it repeats', { skip }, async () => {
  const { client, people: { member, member2 } } = fx;
  const links = [[T.away, T.open], [T.secret, T.open], [T.other, T.open]].map(([from, to]) => ({ id: randomUUID(), from, to }));
  for (const { id, from, to } of links) await client.query("INSERT INTO task_relationships(id, source_task_id, target_task_id, type) VALUES ($1,$2,$3,'blocks')", [id, from, to]);
  links.push({ id: randomUUID(), from: T.other, to: T.away });
  await client.query("INSERT INTO task_relationships(id, source_task_id, target_task_id, type) VALUES ($1,$2,$3,'relates_to')", [links[3]!.id, T.other, T.away]);
  try {
    await client.query("UPDATE tasks SET recurrence = 'weekly' WHERE id = $1", [T.open]);
    await client.query("UPDATE tasks SET status = 'done' WHERE id = $1", [T.other]);
    const byKey = (row: Row) => [...row.blockers as Array<{ key: string }>].sort((a, b) => a.key.localeCompare(b.key));
    const seen = [{ id: T.away, key: 'AWY-6', open: true }, { id: T.other, key: 'LST-2', open: false }];
    for (const path of LISTS.slice(0, 2)) {
      const rows = new Map((await read(member, path)).map((row) => [row.id, row]));
      assert.deepEqual([rows.get(T.open)!.recurrence, byKey(rows.get(T.open)!)], ['weekly', seen], path);
      assert.deepEqual([rows.get(T.other)!.recurrence, rows.get(T.other)!.blockers], [null, []], path);
    }
    const author = (await read(member2, LISTS[0]!)).find((row) => row.id === T.open)!;
    assert.deepEqual(byKey(author).map((task) => task.key), ['AWY-6', 'LST-2', 'LST-3'], 'who sees the restricted task is told of it');
  } finally {
    await client.query('DELETE FROM task_relationships WHERE id = ANY($1::text[])', [links.map((link) => link.id)]);
    await client.query("UPDATE tasks SET recurrence = NULL, status = 'todo' WHERE id = ANY($1::text[])", [[T.open, T.other]]);
  }
});

test('a guest is told nothing of a task another one waits for in a project they do not see', { skip }, async () => {
  const { client, people: { guest, member } } = fx;
  const link = randomUUID();
  await client.query("INSERT INTO task_relationships(id, source_task_id, target_task_id, type) VALUES ($1,$2,$3,'blocks')", [link, T.away, T.open]);
  try {
    const row = async (user: string) => (await read(user, LISTS[0]!)).find((task) => task.id === T.open)!;
    assert.deepEqual((await row(member)).blockers, [{ id: T.away, key: 'AWY-6', open: true }]);
    assert.deepEqual((await row(guest)).blockers, [], 'nor that there is one');
    const paths = [LISTS[0]!, ask(LISTS[0]!, `ids=${T.open}`), LISTS[2]!, `/api/tasks/${T.open}`, `/api/tasks/${T.open}/dependencies`];
    for (const path of paths) {
      const res = await fx.request(guest, 'GET', path);
      assert.equal(res.status, 200, path);
      const said = await res.text();
      for (const secret of ['AWY', 'Away', T.away, link]) assert.ok(!said.includes(secret), `${path}: ${secret}`);
    }
    const links = await (await fx.request(guest, 'GET', paths[4]!)).json();
    assert.deepEqual(links, { blocks: [], blocked_by: [], relates_to: [], duplicates: [], duplicated_by: [] });
  } finally {
    await client.query('DELETE FROM task_relationships WHERE id = $1', [link]);
  }
});

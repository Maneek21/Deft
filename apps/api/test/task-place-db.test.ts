/**
 * The place of a task in its column: a new one goes to the end, and a drop between two tasks that share a place holds.
 *
 * Run: DEFT_TEST_DATABASE_URL=postgres://…/deft_test npx tsx --test test/task-place-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { closeDb } from '../src/lib/db.js';
import { projectRoutes } from '../src/routes/projects.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
const [project, elsewhere] = [randomUUID(), randomUUID()];
let fx: DrivesFixture;

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('task-place', { routes: [{ path: '/api/projects', app: projectRoutes }, { path: '/api/tasks', app: taskRoutes }] });
  await fx.client.query("INSERT INTO projects(id, org_id, name, prefix) VALUES ($1,$3,'Place','PLC'), ($2,$3,'Away','AWP')", [project, elsewhere, fx.orgId]);
});
const clear = async () => {
  const mine = 'SELECT id FROM tasks WHERE project_id = ANY($1::text[])';
  for (const query of [`DELETE FROM task_activity WHERE task_id IN (${mine})`, 'DELETE FROM tasks WHERE project_id = ANY($1::text[])']) await fx.client.query(query, [[project, elsewhere]]);
};
beforeEach(async () => { if (!skip) await clear(); });
after(async () => {
  if (!skip) {
    await clear();
    await fx.client.query('DELETE FROM native_create_requests WHERE org_id = $1', [fx.orgId]);
    await fx.client.query('DELETE FROM projects WHERE id = ANY($1::text[])', [[project, elsewhere]]);
    await fx.teardown();
  }
  await closeDb();
});

type Row = { id: string; title: string; sort_order: number; updated_at: string; status: string };
/** Tasks as they were made before each had a place: all of them at 0, unless one is given. */
async function add(titles: string[], more: { place?: number; status?: string; restricted?: boolean; project?: string } = {}) {
  const ids: Record<string, string> = {};
  for (const title of titles) {
    ids[title] = randomUUID();
    await fx.client.query(
      `INSERT INTO tasks(id,org_id,project_id,number,title,created_by,status,sort_order,metadata)
       VALUES ($1,$2,$3,(SELECT COALESCE(MAX(number),0)+1 FROM tasks WHERE project_id=$3),$4,$5,$6,$7,$8)`,
      [ids[title], fx.orgId, more.project ?? project, title, fx.people.member2, more.status ?? 'todo', more.place ?? 0, more.restricted ? '{"visibility":"restricted"}' : null]);
  }
  return ids;
}
const all = async (status = 'todo'): Promise<Row[]> => (await fx.client.query('SELECT id, title, sort_order, updated_at, status FROM tasks WHERE project_id=$1 AND status=$2 ORDER BY sort_order, number', [project, status])).rows;
const order = async (status?: string) => (await all(status)).map((row) => row.title).join(' ');
const drop = async (id: string, body: Record<string, unknown>, who = fx.people.member) => {
  const res = await fx.request(who, 'PATCH', `/api/tasks/${id}`, body);
  return { status: res.status, body: await res.json() as Row & { code?: string; moved?: Array<{ id: string; sort_order: number }> } };
};

test('a new task and a copy go to the end of their project, each with a place of its own', { skip }, async () => {
  await add(['old', 'older']);
  await add(['last'], { place: 1500 });
  await add(['far'], { place: 9000, project: elsewhere });
  const make = async (title: string) => {
    const res = await fx.request(fx.people.member, 'POST', `/api/projects/${project}/tasks`, { title, status: 'todo' });
    assert.equal(res.status, 201);
    return await res.json() as Row;
  };
  const first = await make('one');
  await Promise.all(['two', 'three', 'four'].map(make));
  assert.equal(first.sort_order, 1501);
  const rows = await all();
  assert.deepEqual(rows.slice(0, 4).map((row) => row.title), ['old', 'older', 'last', 'one']);
  assert.deepEqual(rows.slice(4).map((row) => row.sort_order), [1502, 1503, 1504]);
  const copy = await fx.request(fx.people.member, 'POST', `/api/tasks/${first.id}/duplicate`);
  assert.equal((await copy.json() as Row).sort_order, 1505);
});

test('a card dropped between two that share a place stays there, and only the ones in the way move on', { skip }, async () => {
  const ids = await add(['a', 'b', 'c', 'd']);
  Object.assign(ids, await add(['own'], { place: 700 }), await add(['top'], { place: -1000 }));
  const before = await all();
  const { status, body } = await drop(ids.d!, { after_task_id: ids.a, expected_updated_at: before.find((row) => row.id === ids.d)!.updated_at });
  assert.equal(status, 200);
  assert.equal(await order(), 'top a d b c own');
  const rows = new Map((await all()).map((row) => [row.id, row]));
  assert.deepEqual([rows.get(ids.top!)!.sort_order, rows.get(ids.own!)!.sort_order, rows.get(ids.a!)!.sort_order], [-1000, 700, 0], 'a place somebody chose stays');
  assert.equal(body.sort_order, rows.get(ids.d!)!.sort_order);
  assert.deepEqual(body.moved!.map((row) => [row.id, row.sort_order]), ['b', 'c'].map((name) => [ids[name], rows.get(ids[name]!)!.sort_order]));
  for (const name of ['b', 'c', 'own']) assert.deepEqual(rows.get(ids[name]!)!.updated_at, before.find((row) => row.id === ids[name])!.updated_at, `${name} is not newer than an open copy of it`);
  // And again between the same two: now there is room.
  const second = await drop(ids.c!, { after_task_id: ids.a });
  assert.equal(second.body.moved, undefined);
  assert.equal(await order(), 'top a c d b own');
});

test('a drop into another column takes the status and the place in one change', { skip }, async () => {
  const ids = { ...await add(['x', 'y', 'z'], { status: 'in_progress' }), ...await add(['a', 'b']) };
  assert.equal((await drop(ids.a, { status: 'in_progress', after_task_id: ids.y })).status, 200);
  assert.deepEqual([await order('in_progress'), await order()], ['x y a z', 'b']);
});

test('drops at the same moment each find their place', { skip }, async () => {
  const ids = await add(['a', 'b', 'c', 'd', 'e', 'f']);
  const answers = await Promise.all(['c', 'd', 'e', 'f'].map((name) => drop(ids[name]!, { after_task_id: ids.a })));
  assert.deepEqual(answers.map((answer) => answer.status), [200, 200, 200, 200]);
  const rows = await all();
  assert.deepEqual([rows[0]!.title, rows.at(-1)!.title], ['a', 'b']);
  assert.equal(new Set(rows.map((row) => row.sort_order)).size, 6);
});

test('a task this person does not see keeps its order and is not named', { skip }, async () => {
  const ids = { ...await add(['a']), ...await add(['secret'], { restricted: true }), ...await add(['b', 'c']) };
  const { status, body } = await drop(ids.c!, { after_task_id: ids.a });
  assert.equal(status, 200);
  assert.equal(await order(), 'a c secret b');
  assert.deepEqual(body.moved!.map((row) => row.id), [ids.b]);
  const refused = await drop(ids.c!, { after_task_id: ids.secret });
  assert.deepEqual([refused.status, refused.body.code], [409, 'TASK_STALE'], 'it answers as one that is not there');
});

test('a drop after a task that is not in that column changes nothing', { skip }, async () => {
  const ids = { ...await add(['a', 'b']), ...await add(['done'], { status: 'done' }), ...await add(['far'], { project: elsewhere }) };
  for (const after of [ids.done, ids.far, ids.b, randomUUID()]) {
    const { status, body } = await drop(ids.b!, { status: 'todo', after_task_id: after });
    assert.deepEqual([status, body.code], [409, 'TASK_STALE']);
  }
  const outsider = await drop(ids.b!, { after_task_id: ids.a }, fx.people.outsider);
  assert.equal(outsider.status, 404);
  assert.equal((await drop(ids.b!, { after_task_id: 7 })).status, 400);
  assert.deepEqual((await all()).map((row) => row.sort_order), [0, 0]);
});

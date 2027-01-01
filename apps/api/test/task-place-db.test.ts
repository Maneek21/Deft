/**
 * The place of a task in its column: a new one goes to the end, and a drop between two tasks that share a place holds.
 *
 * Run: DEFT_TEST_DATABASE_URL=postgres://…/deft_test npx tsx --test test/task-place-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { projectRoutes } from '../src/routes/projects.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { taskTemplateRoutes } from '../src/routes/task-templates.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
const [project, elsewhere] = [randomUUID(), randomUUID()];
let fx: DrivesFixture;

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('task-place', { routes: [{ path: '/api/projects', app: projectRoutes }, { path: '/api/tasks', app: taskRoutes }, { path: '/api/projects', app: taskTemplateRoutes }] });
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

test('a move waits for the row and counts only for the column the task still stands in', { skip }, async () => {
  const holder = new pg.Client({ connectionString: safeTestDatabaseUrl()! });
  await holder.connect();
  try {
    /** `body` is sent while somebody else moves the task to In review. */
    const during = async (body: (ids: Record<string, string>) => Record<string, unknown>) => {
      await clear();
      const ids = { ...await add(['a', 'b', 'c']), ...await add(['x', 'y'], { status: 'in_progress' }) };
      await holder.query('BEGIN');
      await holder.query("UPDATE tasks SET status = 'in_review' WHERE id = $1", [ids.c]);
      const answer = drop(ids.c!, body(ids));
      for (let tries = 0; ; tries += 1) {
        const { rows } = await fx.client.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [(holder as unknown as { processID: number }).processID]);
        if (rows.length > 0) break;
        assert.ok(tries < 500, 'the move waits for the task');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await holder.query('COMMIT');
      return answer;
    };
    for (const more of [{}, { status: 'todo' }]) {
      const { status, body } = await during((ids) => ({ ...more, after_task_id: ids.a }));
      assert.deepEqual([status, body.code], [409, 'TASK_STALE']);
      assert.deepEqual((await all()).map((row) => row.sort_order), [0, 0]);
      assert.deepEqual((await all('in_review')).map((row) => [row.title, row.sort_order]), [['c', 0]]);
    }
    assert.equal((await during((ids) => ({ status: 'in_progress', after_task_id: ids.x }))).status, 200);
    assert.equal(await order('in_progress'), 'x c y', 'a status in the change says which column is meant');
  } finally {
    await holder.end();
  }
});

test('a subtask gets no place between the cards of the board', { skip }, async () => {
  const ids = { ...await add(['a', 'b', 'child']), ...await add(['x', 'y'], { status: 'in_progress' }) };
  await fx.client.query('UPDATE tasks SET parent_task_id = $1 WHERE id = $2', [ids.b, ids.child]);
  for (const change of [{ after_task_id: ids.a }, { status: 'in_progress', after_task_id: ids.x }]) {
    const { status, body } = await drop(ids.child!, change);
    assert.deepEqual([status, body.code], [409, 'TASK_STALE']);
  }
  assert.deepEqual([...await all(), ...await all('in_progress')].map((row) => row.sort_order), [0, 0, 0, 0, 0]);
});

test('a new task comes after the last one also where places are very large', { skip }, async () => {
  for (const place of [2 ** 24, 2 ** 25 + 4, 3_000_000_512, 3.4028234663852886e38]) {
    await clear();
    await add(['last'], { place });
    const made: number[] = [];
    for (const title of ['one', 'two', 'three']) {
      const res = await fx.request(fx.people.member, 'POST', `/api/projects/${project}/tasks`, { title, status: 'todo' });
      assert.equal(res.status, 201, String(place));
      made.push((await res.json() as Row).sort_order);
    }
    if (place > 1e38) continue; // Nothing larger can be kept.
    assert.equal(await order(), 'last one two three', String(place));
    assert.equal(new Set((await all()).map((row) => row.sort_order)).size, 4, `${place}: ${made.join(' ')}`);
  }
});

test('a template applied twice puts its tasks after the last one of the project, in its own order', { skip }, async () => {
  const template = randomUUID();
  await fx.client.query("INSERT INTO task_templates(id, org_id, name, slug, source, tasks) VALUES ($1,$2,'Twice',$3,'org',$4)", [template, fx.orgId, `twice-${template}`,
    JSON.stringify([{ title: 'A', status: 'todo', subtasks: [{ title: 'A1', status: 'todo' }, { title: 'A2', status: 'todo' }] }, { title: 'B', status: 'todo' }, { title: 'C', status: 'todo' }])]);
  try {
    for (const place of [5000, 2 ** 24]) {
      await clear();
      await add(['old'], { place });
      for (let time = 0; time < 2; time += 1) {
        const res = await fx.request(fx.people.member, 'POST', `/api/projects/${project}/apply-template`, { template_id: template });
        assert.equal(res.status, 201);
      }
      assert.equal(await order(), 'old A A1 A2 B C A A1 A2 B C');
      assert.equal(new Set((await all()).map((row) => row.sort_order)).size, 11);
    }
  } finally {
    await clear();
    await fx.client.query('DELETE FROM task_templates WHERE id = $1', [template]);
  }
});

test('duplicating a task preserves its estimation without changing other duplicate fields', { skip }, async () => {
  const createSized = await fx.request(fx.people.member, 'POST', `/api/projects/${project}/tasks`, {
    title: 'Sized task',
    description: 'Keep details',
    priority: 'p1',
    status: 'in_progress',
  });
  assert.equal(createSized.status, 201);
  const created = await createSized.json() as { id: string };
  const patchSized = await fx.request(fx.people.member, 'PATCH', `/api/tasks/${created.id}`, { estimation: 'm' });
  assert.equal(patchSized.status, 200);
  const sized = await patchSized.json() as { id: string; estimation: string | null };
  assert.equal(sized.estimation, 'm');

  const dupSizedRes = await fx.request(fx.people.member, 'POST', `/api/tasks/${sized.id}/duplicate`);
  assert.equal(dupSizedRes.status, 201);
  const dupSized = await dupSizedRes.json() as { id: string; title: string; status: string; priority: string; description: string | null; estimation: string | null };
  assert.equal(dupSized.title, 'Sized task (copy)');
  assert.equal(dupSized.status, 'backlog');
  assert.equal(dupSized.priority, 'p1');
  assert.equal(dupSized.description, 'Keep details');
  assert.equal(dupSized.estimation, 'm');

  const { rows: [dbSized] } = await fx.client.query('SELECT estimation FROM tasks WHERE id = $1', [dupSized.id]);
  assert.equal(dbSized?.estimation, 'm');

  const createUnsized = await fx.request(fx.people.member, 'POST', `/api/projects/${project}/tasks`, {
    title: 'Unsized task',
    status: 'todo',
  });
  assert.equal(createUnsized.status, 201);
  const unsized = await createUnsized.json() as { id: string };
  const dupUnsizedRes = await fx.request(fx.people.member, 'POST', `/api/tasks/${unsized.id}/duplicate`);
  assert.equal(dupUnsizedRes.status, 201);
  const dupUnsized = await dupUnsizedRes.json() as { id: string; estimation: string | null };
  assert.equal(dupUnsized.estimation, null);
});

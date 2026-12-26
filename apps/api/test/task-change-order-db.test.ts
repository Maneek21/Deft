// Of two changes that one person makes of a field in one browser, the later one counts, in whatever order they arrive.
import { before, after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Hono } from 'hono';
import { taskRoutes } from '../src/routes/tasks.js';
import { createTaskChangeOrder, orderedThings } from '../src/lib/task-change-order.js';

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const run = randomUUID().slice(0, 8);
const org = randomUUID(), project = randomUUID(), room = randomUUID();
const mara = randomUUID(), jonas = randomUUID(), outsider = randomUUID();
let task = randomUUID();

const app = new Hono();
app.use('*', async (ctx, next) => {
  ctx.set('user' as never, { id: ctx.req.header('x-user'), org_id: ctx.req.header('x-org') ?? org, role: 'member' } as never);
  await next();
});
app.route('/api/tasks', taskRoutes);

const send = async (user: string, path: string, body: unknown, headers = {}) => {
  const res = await app.request(`/api/tasks/${path}`, { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-user': user, ...headers }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
};
const patch = (user: string, body: unknown) => send(user, task, body);
const order = (at: number, browser = 'browser-1') => ({ order: { browser, at } });
const held = async (id = task) => (await c.query('SELECT * FROM tasks WHERE id = $1', [id])).rows[0];
const lines = async () => (await c.query('SELECT field FROM task_activity WHERE task_id = $1', [task])).rows.length;
const addTask = async (id: string, number: number) => c.query(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, status, priority, assignee_id, due_date, metadata)
  VALUES ($1, $2, $3, $4, 'Trim', $5, 'todo', 'p2', $5, '2026-12-24', '{"paper":"Coated"}')`, [id, org, project, number, mara]);

before(async () => {
  await c.connect();
  await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Change Order', $2)`, [org, `change-order-${run}`]);
  for (const [id, name] of [[mara, 'Mara'], [jonas, 'Jonas'], [outsider, 'Olga']]) {
    await c.query(`INSERT INTO users (id, email, name, kind, is_agent, password_hash) VALUES ($1, $2, $3, 'human', false, 'hash')`, [id, `${id}@test.local`, name]);
    if (id !== outsider) await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'member', true)`, [org, id]);
  }
  await c.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'room', 'public', $3)`, [room, org, mara]);
  await c.query(`INSERT INTO projects (id, org_id, name, prefix, task_counter) VALUES ($1, $2, 'Press', $3, 1)`, [project, org, `O${run.slice(0, 4).toUpperCase()}`]);
  await c.query(`INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)`, [project, room]);
});
let number = 0;
beforeEach(async () => { task = randomUUID(); await addTask(task, number += 1); });
after(async () => {
  await c.query('DELETE FROM job_queue WHERE org_id = $1', [org]).catch(() => {});
  await c.query('DELETE FROM task_activity WHERE org_id = $1', [org]);
  await c.query('DELETE FROM notifications WHERE org_id = $1', [org]);
  await c.query('DELETE FROM task_labels WHERE label_id IN (SELECT id FROM labels WHERE org_id = $1)', [org]);
  await c.query('DELETE FROM tasks WHERE org_id = $1', [org]);
  await c.query('DELETE FROM labels WHERE org_id = $1', [org]);
  await c.end();
});

/** A field, the value it has, and another one. */
const DAY = '2026-12-24T00:00:00.000Z';
const FIELDS: Array<[string, unknown, unknown]> = [
  ['title', 'Trim', 'Fold'], ['status', 'todo', 'backlog'], ['assignee_id', mara, jonas], ['due_date', DAY, '2027-01-02'], ['paper', 'Coated', 'Matt'],
];
const change = (field: string, value: unknown, expects: unknown[]) => (field === 'paper'
  ? { metadata: { paper: value }, expected: { metadata: { paper: expects } } } : { [field]: value, expected: { [field]: expects } });
const value = async (field: string) => { const row = await held(); return field === 'paper' ? row.metadata.paper : row[field] instanceof Date ? row[field].toISOString() : row[field]; };

for (const [field, was, other] of FIELDS) {
  test(`${field}: a change that arrives after it was changed back is not written`, async () => {
    const back = await patch(mara, { ...change(field, was, [was, other]), ...order(2) });
    assert.ok(back.status === 200 || back.body.code === 'NO_CHANGE', JSON.stringify(back.body));
    const before = await lines();
    const late = await patch(mara, { ...change(field, other, [was]), ...order(1) });
    assert.deepEqual([late.status, late.body.code], [409, 'CHANGED_LATER']);
    assert.equal(await value(field), was);
    assert.equal(await lines(), before);
    // What is chosen next is written.
    assert.equal((await patch(mara, { ...change(field, other, [was]), ...order(3) })).status, 200);
  });

  test(`${field}: in the order they were made both are written, and the same one twice is no refusal`, async () => {
    assert.equal((await patch(mara, { ...change(field, other, [was]), ...order(1) })).status, 200);
    assert.equal((await patch(mara, { ...change(field, was, [other]), ...order(2) })).status, 200);
    const twice = await patch(mara, { ...change(field, was, [other]), ...order(2) });
    assert.ok(twice.status === 200 || twice.body.code === 'NO_CHANGE');
    assert.equal(await value(field), was);
  });

  test(`${field}: a newer value of somebody else stays, whatever comes first`, async () => {
    const theirs = field === 'due_date' ? '2027-03-03T00:00:00.000Z' : field === 'status' ? 'cancelled' : field === 'assignee_id' ? null : 'Theirs';
    const { expected: _any, ...put } = change(field, theirs, []) as any;
    for (const steps of [['back', 'theirs', 'late'], ['theirs', 'back', 'late'], ['theirs', 'late', 'back']]) {
      await c.query('DELETE FROM task_activity WHERE task_id = $1', [task]);
      await c.query('DELETE FROM tasks WHERE id = $1', [task]);
      await addTask(task = randomUUID(), number += 1);
      for (const step of steps) {
        if (step === 'theirs') assert.equal((await patch(jonas, { ...put, ...order(0, 'browser-2') })).status, 200);
        else await patch(mara, step === 'back' ? { ...change(field, was, [was, other]), ...order(2) } : { ...change(field, other, [was]), ...order(1) });
      }
      assert.equal(await value(field), theirs, steps.join(', '));
    }
  });
}

test('both waiting for the row at once: the later one counts, also when it is served first', { timeout: 20_000 }, async () => {
  for (const first of ['back', 'late']) {
    await c.query(`UPDATE tasks SET status = 'todo' WHERE id = $1`, [task]);
    const at = first === 'back' ? 10 : 20;
    const requests = { back: { status: 'todo', expected: { status: ['todo', 'backlog'] }, ...order(at + 2) }, late: { status: 'backlog', expected: { status: ['todo'] }, ...order(at + 1) } };
    await c.query('BEGIN');
    await c.query('SELECT 1 FROM tasks WHERE id = $1 FOR UPDATE', [task]);
    /** Until so many requests stand behind this lock, one after the other. */
    const waits = async (count: number) => {
      for (;;) {
        await c.query('SELECT pg_stat_clear_snapshot()');
        const { rows } = await c.query(`WITH first AS (SELECT pid FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid)))
          SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid IN (SELECT pid FROM first) OR pg_blocking_pids(pid) && ARRAY(SELECT pid FROM first)`);
        if (rows[0].n >= count) return;
      }
    };
    const answers = [patch(mara, requests[first as 'back' | 'late'])];
    await waits(1);
    answers.push(patch(mara, requests[first === 'back' ? 'late' : 'back']));
    await waits(2);
    await c.query('COMMIT');
    await Promise.all(answers);
    assert.equal((await held()).status, 'todo', `${first} first`);
  }
});

test('of a change of several fields only what is outdated is left out', async () => {
  assert.equal((await patch(mara, { title: 'Trim', expected: { title: ['Trim'] }, ...order(5) })).body.code, 'NO_CHANGE');
  const late = await patch(mara, { title: 'Fold', priority: 'p0', metadata: { paper: 'Matt' }, expected: { title: ['Trim'], priority: ['p2'] }, ...order(4) });
  assert.equal(late.status, 200);
  const now = await held();
  assert.deepEqual([now.title, now.priority, now.metadata.paper], ['Trim', 'p0', 'Matt']);
  assert.equal(late.body.title, 'Trim');
});

test('the answer names what was sent and held already, and only that', async () => {
  // Somebody else chose the same meanwhile.
  assert.equal((await patch(jonas, { assignee_id: jonas, metadata: { paper: 'Matt' } })).status, 200);
  const late = (body: object, at: number) => patch(mara, { ...body, ...order(at) });
  const assignee = await late({ assignee_id: jonas, expected: { assignee_id: [mara] } }, 1);
  assert.deepEqual([assignee.status, assignee.body.assignee_id, assignee.body.unchanged_fields], [200, jonas, ['assignee_id']]);
  const paper = await late({ metadata: { paper: 'Matt' }, expected: { metadata: { paper: ['Coated'] } } }, 1);
  assert.deepEqual([paper.status, paper.body.metadata.paper, paper.body.unchanged_fields], [200, 'Matt', ['metadata.paper']]);
  const both = await late({ priority: 'p0', title: 'Trim', metadata: { paper: 'Matt', inks: 4 } }, 2);
  assert.deepEqual([both.status, both.body.priority, both.body.unchanged_fields], [200, 'p0', ['title', 'metadata.paper']]);
  for (const [field, other] of [['assignee_id', { assignee_id: mara }], ['paper', { metadata: { paper: 'Coated' } }]] as const) {
    const written = await late(other, 3);
    assert.deepEqual([written.status, 'unchanged_fields' in written.body], [200, false], field);
  }
});

test('the answer also names what was left out because it was changed later', async () => {
  await patch(mara, { title: 'Trim', ...order(5) });
  assert.equal((await patch(jonas, { title: 'Bind' })).status, 200);
  const late = await patch(mara, { title: 'Fold', priority: 'p0', ...order(4) });
  assert.deepEqual([late.status, late.body.title, late.body.priority, late.body.unchanged_fields], [200, 'Bind', 'p0', ['title']]);
});

test('the assignee, the project and a field sent again are answered as ever', async () => {
  const again = await patch(mara, { assignee_id: mara });
  assert.deepEqual([again.status, again.body.assignee_id, 'unchanged_fields' in again.body], [200, mara, false]);
  const paper = await patch(mara, { metadata: { paper: 'Coated' } });
  assert.deepEqual([paper.status, 'unchanged_fields' in paper.body], [200, false]);
  for (const extra of [{}, order(1)]) {
    const same = await patch(mara, { project_id: project, ...extra });
    assert.deepEqual([same.status, same.body.code], [400, 'NO_CHANGE']);
  }
});

test('a change without its place in the order works as ever, and so does one of another person, browser or task', async () => {
  await patch(mara, { status: 'todo', expected: { status: ['todo'] }, ...order(9) });
  const another = randomUUID();
  await addTask(another, number += 1);
  assert.equal((await send(mara, another, { status: 'done', ...order(1) })).status, 200);
  for (const [who, extra] of [[mara, {}], [jonas, order(1)], [mara, order(1, 'browser-2')]] as const) {
    assert.equal((await patch(who, { status: 'done', expected: { status: ['todo'] }, ...extra })).status, 200);
    await c.query(`UPDATE tasks SET status = 'todo' WHERE id = $1`, [task]);
  }
  const plain = await patch(mara, { title: 'Trim' });
  assert.deepEqual([plain.status, plain.body.code], [400, 'NO_CHANGE']);
  assert.equal((await patch(mara, { title: 'X', order: { browser: 'b', at: -1 } })).status, 400);
});

test('nothing is noted of a refused change', async () => {
  assert.equal((await patch(mara, { title: 'Fold', expected: { title: ['Other'] }, ...order(8) })).body.code, 'FIELD_CHANGED');
  assert.equal((await patch(mara, { title: 'Fold', expected_updated_at: '2020-01-01T00:00:00.000Z', ...order(8) })).body.code, 'TASK_STALE');
  assert.equal((await patch(mara, { assignee_id: outsider, expected: { assignee_id: [mara] }, ...order(8) })).status >= 400, true);
  assert.equal((await patch(mara, { title: 'Bind', expected: { title: ['Trim'] }, ...order(7) })).status, 200);
});

test('the order opens nothing: a stranger and a person who was removed still find no task', async () => {
  assert.equal((await patch(outsider, { title: 'X', ...order(1) })).status, 404);
  await patch(jonas, { title: 'Trim', ...order(5) });
  await c.query(`UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2`, [org, jonas]);
  try {
    assert.equal((await patch(jonas, { title: 'X', ...order(4) })).status, 404);
    assert.equal((await patch(jonas, { title: 'X', ...order(6) })).status, 404);
  } finally { await c.query(`UPDATE org_members SET is_active = true WHERE org_id = $1 AND user_id = $2`, [org, jonas]); }
  assert.equal((await held()).title, 'Trim');
});

test('a change of several tasks has its place in the same order', async () => {
  const another = randomUUID();
  await addTask(another, number += 1);
  const bulk = (at: number, status: string, ids = [task, another]) => send(mara, 'bulk', { task_ids: ids, updates: { status }, ...order(at) });
  // Nothing to change, and still the last word.
  assert.deepEqual([(await bulk(5, 'todo', [task])).body.updated, (await patch(mara, { status: 'done', expected: { status: ['todo'] }, ...order(4) })).body.code], [0, 'CHANGED_LATER']);
  // Late itself, it leaves out just the task that was changed since.
  assert.deepEqual((await bulk(4, 'done')).body.updated_ids, [another]);
  assert.deepEqual([(await held()).status, (await held(another)).status], ['todo', 'done']);
});

test('of a change of several tasks only what is outdated is left out, for each task by itself', async () => {
  const [second, third] = [randomUUID(), randomUUID()];
  for (const id of [second, third]) await addTask(id, number += 1);
  const label = randomUUID();
  await c.query(`INSERT INTO labels (id, org_id, name, color) VALUES ($1, $2, $3, '#123456')`, [label, org, `Rush ${label.slice(0, 4)}`]);
  await c.query(`UPDATE tasks SET recurrence = 'weekly' WHERE id = $1`, [task]);
  // Of the first the status was chosen later, of the second the assignee, the priority and the date, of the third nothing.
  await patch(mara, { status: 'in_progress', ...order(9) });
  await send(mara, second, { assignee_id: mara, priority: 'p3', due_date: '2027-05-05', ...order(9) });
  await c.query('DELETE FROM task_activity WHERE org_id = $1', [org]);
  const before = (await c.query('SELECT count(*)::int AS n FROM tasks WHERE org_id = $1', [org])).rows[0].n;
  const updates = { status: 'done', priority: 'p0', assignee_id: jonas, due_date: '2027-01-02', add_label_ids: [label] };
  const answer = await send(mara, 'bulk', { task_ids: [task, second, third], updates, ...order(5) });
  assert.deepEqual([answer.status, answer.body.updated], [200, 3]);
  const now = async (id: string) => { const row = await held(id); return [row.status, row.priority, row.assignee_id, row.due_date.toISOString().slice(0, 10)]; };
  assert.deepEqual(await now(task), ['in_progress', 'p0', jonas, '2027-01-02']);
  assert.deepEqual(await now(second), ['done', 'p3', mara, '2027-05-05']);
  assert.deepEqual(await now(third), ['done', 'p0', jonas, '2027-01-02']);
  const history = async (id: string) => (await c.query('SELECT field FROM task_activity WHERE task_id = $1 ORDER BY field', [id])).rows.map((row) => row.field);
  assert.deepEqual(await history(task), ['assignee_id', 'due_date', 'labels', 'priority']);
  assert.deepEqual(await history(second), ['labels', 'status']);
  assert.deepEqual(await history(third), ['assignee_id', 'due_date', 'labels', 'priority', 'status']);
  // The repeating one is not finished, so it has no next one.
  assert.equal((await c.query('SELECT count(*)::int AS n FROM tasks WHERE org_id = $1', [org])).rows[0].n, before);
  await c.query('UPDATE tasks SET recurrence = NULL WHERE id = $1', [task]);
  // One of which nothing is left is not touched; with a label something is.
  const { add_label_ids: _label, ...fields } = updates;
  await send(mara, third, { status: 'in_progress', priority: 'p2', assignee_id: mara, due_date: '2026-12-24', ...order(12) });
  assert.deepEqual((await send(mara, 'bulk', { task_ids: [task, third], updates: fields, ...order(11) })).body.updated_ids, [task]);
  assert.deepEqual((await send(mara, 'bulk', { task_ids: [third], updates: { ...fields, remove_label_ids: [label] }, ...order(11) })).body.updated_ids, [third]);
  assert.deepEqual([await now(third), (await c.query('SELECT 1 FROM task_labels WHERE task_id = $1', [third])).rows.length], [['in_progress', 'p2', mara, '2026-12-24'], 0]);
});

test('a status that was chosen later refuses no change of several tasks', async () => {
  await patch(mara, { status: 'done', ...order(9) });
  // What the project does not allow from there is not asked for any more.
  const answer = await send(mara, 'bulk', { task_ids: [task], updates: { status: 'backlog', priority: 'p0' }, ...order(5) });
  assert.deepEqual([answer.status, (await held()).status, (await held()).priority], [200, 'done', 'p0']);
});

test('two changes of the same tasks at once: of each field the later one counts, whichever is first', { timeout: 20_000 }, async () => {
  for (const first of ['older', 'newer']) {
    const ids = [randomUUID(), randomUUID()].sort();
    for (const id of ids) await addTask(id, number += 1);
    const requests: Record<string, object> = {
      older: { task_ids: ids, updates: { status: 'done', priority: 'p0', estimation: 'l' }, ...order(1) },
      newer: { task_ids: [...ids].reverse(), updates: { status: 'in_progress', priority: 'p3' }, ...order(2) },
    };
    await c.query('BEGIN');
    await c.query('SELECT 1 FROM tasks WHERE id = ANY($1) FOR UPDATE', [ids]);
    const waits = async (count: number) => {
      for (;;) {
        await c.query('SELECT pg_stat_clear_snapshot()');
        const { rows } = await c.query(`WITH first AS (SELECT pid FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid)))
          SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid IN (SELECT pid FROM first) OR pg_blocking_pids(pid) && ARRAY(SELECT pid FROM first)`);
        if (rows[0].n >= count) return;
      }
    };
    const answers = [send(mara, 'bulk', requests[first])];
    await waits(1);
    answers.push(send(mara, 'bulk', requests[first === 'older' ? 'newer' : 'older']));
    await waits(2);
    await c.query('COMMIT');
    assert.deepEqual((await Promise.all(answers)).map(({ status }) => status), [200, 200]);
    for (const id of ids) {
      const row = await held(id);
      assert.deepEqual([row.status, row.priority, row.estimation], ['in_progress', 'p3', 'l'], `${first} first`);
    }
  }
});

test('what is kept is bounded and forgotten after some minutes', () => {
  let now = 1_000;
  const kept = createTaskChangeOrder({ most: 3, keptMs: 100, now: () => now });
  const who = { orgId: 'o', userId: 'u' }, at = (n: number) => ({ browser: 'b', at: n });
  for (const id of ['t1', 't2', 't3', 't4']) kept.note(who, at(5), id, ['status']);
  assert.equal(kept.size(), 3);
  assert.deepEqual(['t1', 't2', 't4'].map((id) => kept.later(who, at(4), id, ['status', 'title']).size), [0, 1, 1]);
  // An older one that was saved all the same takes nothing back.
  kept.note(who, at(3), 't4', ['status']);
  assert.equal(kept.later(who, at(4), 't4', ['status']).size, 1);
  now += 100;
  assert.equal(kept.later(who, at(4), 't4', ['status']).size, 0);
  kept.note(who, at(6), 't9', ['status']);
  assert.equal(kept.size(), 1);
  assert.deepEqual(orderedThings({ status: 'done', metadata: { stage: 'a', ['x'.repeat(201)]: 'b' } }), ['status', 'metadata.stage']);
});

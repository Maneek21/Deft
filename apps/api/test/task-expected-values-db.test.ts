// A change of a task that names the values its field may hold (`expected`) is
// written only while the field holds one of them, or the new value already.
import { before, after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Hono } from 'hono';
import { taskRoutes } from '../src/routes/tasks.js';

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const run = randomUUID().slice(0, 8);
const org = randomUUID(), project = randomUUID(), room = randomUUID(), task = randomUUID();
const mara = randomUUID(), jonas = randomUUID(), outsider = randomUUID();

const app = new Hono();
app.use('*', async (ctx, next) => {
  ctx.set('user' as never, { id: ctx.req.header('x-user'), org_id: org, role: 'member' } as never);
  await next();
});
app.route('/api/tasks', taskRoutes);

const patch = async (user: string, body: unknown) => {
  const res = await app.request(`/api/tasks/${task}`, { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-user': user }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
};
const held = async () => (await c.query('SELECT * FROM tasks WHERE id = $1', [task])).rows[0];
const history = async () => (await c.query('SELECT field, old_value, new_value FROM task_activity WHERE task_id = $1 ORDER BY created_at', [task])).rows;

before(async () => {
  await c.connect();
  await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Expected Values', $2)`, [org, `expected-values-${run}`]);
  for (const [id, name] of [[mara, 'Mara'], [jonas, 'Jonas'], [outsider, 'Olga']]) {
    await c.query(`INSERT INTO users (id, email, name, kind, is_agent, password_hash) VALUES ($1, $2, $3, 'human', false, 'hash')`, [id, `${id}@test.local`, name]);
    await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'member', true)`, [org, id]);
  }
  await c.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'room', 'public', $3)`, [room, org, mara]);
  await c.query(`INSERT INTO projects (id, org_id, name, prefix, task_counter) VALUES ($1, $2, 'Press', $3, 1)`, [project, org, `E${run.slice(0, 4).toUpperCase()}`]);
  await c.query(`INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)`, [project, room]);
});
beforeEach(async () => {
  await c.query('DELETE FROM task_activity WHERE task_id = $1', [task]);
  await c.query('DELETE FROM tasks WHERE id = $1', [task]);
  await c.query(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, status, priority, metadata) VALUES ($1, $2, $3, 1, 'Trim', $4, 'todo', 'p2', '{"paper":"Coated","copies":200}')`, [task, org, project, mara]);
});
after(async () => {
  await c.query('DELETE FROM job_queue WHERE org_id = $1', [org]).catch(() => {});
  await c.query('DELETE FROM task_activity WHERE org_id = $1', [org]);
  await c.query('DELETE FROM tasks WHERE org_id = $1', [org]);
  await c.end();
});

test('a change that arrives after a newer one of the same field is refused and changes nothing', async () => {
  assert.equal((await patch(mara, { title: 'Second', expected: { title: ['Trim', 'First'] } })).status, 200);
  const late = await patch(mara, { title: 'First', expected: { title: ['Trim'] } });
  assert.deepEqual([late.status, late.body.code, late.body.current], [409, 'FIELD_CHANGED', { title: 'Second' }]);
  assert.equal(typeof late.body.error, 'string');
  assert.equal((await held()).title, 'Second');
  assert.deepEqual((await history()).map((row) => row.new_value), ['Second']);
});

test('the same after a reload, and from a second tab that shows an older value', async () => {
  // The new page knows nothing of the change that is still on its way.
  assert.equal((await patch(mara, { status: 'done', expected: { status: ['todo'] } })).status, 200);
  for (const status of ['in_progress', 'cancelled']) {
    const late = await patch(mara, { status, expected: { status: ['todo'] } });
    assert.deepEqual([late.status, late.body.current], [409, { status: 'done' }], status);
  }
  assert.equal((await held()).status, 'done');
});

test('a change of another field does not refuse this one, and one of the same field does', async () => {
  assert.equal((await patch(jonas, { priority: 'p0' })).status, 200);
  assert.equal((await patch(mara, { title: 'Mine', expected: { title: ['Trim'] } })).status, 200);
  const refused = await patch(jonas, { title: 'His', priority: 'p1', expected: { title: ['Trim'], priority: ['p0'] } });
  assert.deepEqual([refused.status, refused.body.current], [409, { title: 'Mine' }]);
  const now = await held();
  assert.deepEqual([now.title, now.priority], ['Mine', 'p0'], 'nothing at all of a refused change is written');
});

test('every field with one value is compared as it is written', async () => {
  const day = '2026-12-24';
  const steps: Array<[string, unknown, unknown, unknown]> = [
    // field, what it holds, the new value, what somebody else puts there
    ['status', 'todo', 'in_progress', 'in_review'], ['priority', 'p2', 'p1', 'p3'], ['assignee_id', null, mara, jonas],
    ['due_date', null, day, '2027-01-02'], ['start_date', null, day, '2027-01-02'], ['estimation', null, 's', 'xl'], ['recurrence', null, 'weekly', 'daily'],
  ];
  for (const [field, before, next, other] of steps) {
    assert.equal((await patch(mara, { [field]: next, expected: { [field]: [before] } })).status, 200, field);
    // A date comes back as a time of day; both name the same day.
    if (field.endsWith('_date')) assert.equal((await patch(mara, { [field]: null, expected: { [field]: [`${day}T00:00:00.000Z`] } })).status, 200, field);
    assert.equal((await patch(jonas, { [field]: other })).status, 200, field);
    const late = await patch(mara, { [field]: next, expected: { [field]: [before ?? ({ due_date: '2025-01-01', start_date: '2025-01-01', recurrence: 'monthly' }[field] ?? 'none')] } });
    assert.deepEqual([late.status, late.body.code], [409, 'FIELD_CHANGED'], field);
    assert.deepEqual(Object.keys(late.body.current), [field]);
  }
});

test('a change to what the field holds already is no refusal, whatever is expected', async () => {
  const same = await patch(mara, { title: 'Trim', expected: { title: ['Something'] } });
  assert.equal(same.body.code, 'NO_CHANGE');
});

test('one field of the project is compared on its own, and what the server keeps for itself is not told', async () => {
  await c.query(`UPDATE tasks SET metadata = metadata || '{"_agent_assignment_revision_id":"kept"}' WHERE id = $1`, [task]);
  assert.equal((await patch(jonas, { metadata: { copies: 350 } })).status, 200);
  assert.equal((await patch(mara, { metadata: { paper: 'Glossy' }, expected: { metadata: { paper: ['Coated'] } } })).status, 200);
  const late = await patch(jonas, { metadata: { paper: 'Matt', ink: 'Blue' }, expected: { metadata: { paper: ['Coated'], ink: [null] } } });
  assert.deepEqual([late.status, late.body.current], [409, { metadata: { paper: 'Glossy' } }]);
  const asked = await patch(mara, { metadata: { _agent_assignment_revision_id: 'x' }, expected: { metadata: { _agent_assignment_revision_id: ['y'] } } });
  assert.ok(!JSON.stringify(asked.body).includes('kept'));
  assert.deepEqual((await held()).metadata, { paper: 'Glossy', copies: 350, _agent_assignment_revision_id: 'kept' });
});

test('of two changes at the same time one is written, and the same change twice is one line of the history', async () => {
  for (let round = 0; round < 15; round += 1) {
    await c.query(`UPDATE tasks SET title = 'Trim' WHERE id = $1`, [task]);
    await c.query('DELETE FROM task_activity WHERE task_id = $1', [task]);
    const [one, two] = await Promise.all([patch(mara, { title: 'A', expected: { title: ['Trim'] } }), patch(jonas, { title: 'B', expected: { title: ['Trim'] } })]);
    assert.deepEqual([one.status, two.status].sort(), [200, 409]);
    const [won, lost] = one.status === 200 ? ['A', two] : ['B', one];
    assert.equal((await held()).title, won);
    assert.deepEqual(lost.body.current, { title: won });
    assert.deepEqual(await history(), [{ field: 'title', old_value: 'Trim', new_value: won }]);
  }
  await c.query('DELETE FROM task_activity WHERE task_id = $1', [task]);
  const twice = await Promise.all([1, 2].map(() => patch(mara, { priority: 'p0', expected: { priority: ['p2'] } })));
  assert.ok(twice.every(({ status, body }) => status === 200 || body.code === 'NO_CHANGE'));
  assert.equal((await history()).length, 1);
});

test('a page\'s own changes that arrive in another order end on the last one', async () => {
  // Made in the order A, B, C; each knows the ones before it.
  const sent = [['A', ['Trim']], ['B', ['Trim', 'A']], ['C', ['Trim', 'A', 'B']]] as const;
  for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
    await c.query(`UPDATE tasks SET title = 'Trim' WHERE id = $1`, [task]);
    for (const at of order) await patch(mara, { title: sent[at]![0], expected: { title: sent[at]![1] } });
    assert.equal((await held()).title, 'C', order.join());
  }
});

test('somebody who may not see the task is told nothing of it', async () => {
  await c.query(`UPDATE tasks SET metadata = $2 WHERE id = $1`, [task, JSON.stringify({ visibility: 'restricted', visible_user_ids: [jonas] })]);
  const hidden = await patch(outsider, { title: 'X', expected: { title: ['Y'] } });
  assert.deepEqual([hidden.status, hidden.body], [404, { error: 'Task not found', code: 'NOT_FOUND' }]);
  const seen = await patch(jonas, { title: 'X', expected: { title: ['Y'] } });
  assert.deepEqual([seen.status, seen.body.current], [409, { title: 'Trim' }]);
});

test('without expected values a change is written as before, and wrong ones are refused as input', async () => {
  assert.equal((await patch(jonas, { title: 'His' })).status, 200);
  assert.equal((await patch(mara, { title: 'Mine' })).status, 200);
  for (const expected of [{}, { title: ['Mine'], metadata: {} }, { description: ['x'] }, { title: [] }, { priority: ['p2'] }, { title: 'Mine' }, { metadata: { paper: ['Coated'] } }]) {
    const wrong = await patch(mara, { title: 'New', expected });
    assert.deepEqual([wrong.status, wrong.body.code], [400, 'VALIDATION_ERROR'], JSON.stringify(expected));
  }
  assert.equal((await held()).title, 'Mine');
  // Neither a date, nor a priority, nor a repeat; and a name that every object has is no field that is changed.
  for (const body of [
    { due_date: null, expected: { due_date: ['soon'] } }, { start_date: null, expected: { start_date: [null, '2026-13-45'] } },
    { priority: 'p1', expected: { priority: ['urgent'] } }, { recurrence: null, expected: { recurrence: ['yearly'] } },
    { metadata: { paper: 'Matt' }, expected: { metadata: { toString: ['x'] } } },
    // Its own dates come first, whatever the field holds.
    { due_date: 'soon', expected: { due_date: ['2020-01-01'] } }, { start_date: 'soon', title: 'New', expected: { title: ['Other'] } },
  ]) {
    const wrong = await patch(mara, body);
    assert.deepEqual([wrong.status, wrong.body.code], [400, 'VALIDATION_ERROR'], JSON.stringify(body));
  }
  // An empty text is no date, as in the change itself.
  assert.equal((await patch(mara, { due_date: '2026-12-24', expected: { due_date: [''] } })).status, 200);
});

/** Another connection holds what `sql` takes, until the request waits for it; then `change` is kept. */
const between = async (hold: [string, unknown[]], change: [string, unknown[]], request: () => ReturnType<typeof patch>) => {
  const other = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await other.connect();
  try {
    await other.query('BEGIN');
    await other.query(...hold);
    await other.query(...change);
    const { pid } = (await other.query('SELECT pg_backend_pid() AS pid')).rows[0];
    let answered = false;
    const answer = request().finally(() => { answered = true; });
    for (let i = 0; i < 400 && !answered; i += 1) {
      if ((await c.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid])).rowCount) break;
      await new Promise((resolve) => { setTimeout(resolve, 10); });
    }
    await other.query('COMMIT');
    return await answer;
  } finally { await other.end(); }
};
const TASK_ROW: [string, unknown[]] = ['SELECT id FROM tasks WHERE id = $1 FOR UPDATE', [task]];

test('a change back to the earlier value beside another change is written, not taken for no change', async () => {
  for (const [field, before, other] of [['title', 'Trim', 'First'], ['status', 'done', 'in_progress'], ['priority', 'p2', 'p0'], ['assignee_id', mara, jonas], ['assignee_id', null, jonas]] as const) {
    await c.query(`UPDATE tasks SET ${field} = $2 WHERE id = $1`, [task, before]);
    await c.query('DELETE FROM task_activity WHERE task_id = $1', [task]);
    const back = () => patch(mara, { [field]: before, expected: { [field]: [before, other] } });
    const answer = await between(TASK_ROW, [`UPDATE tasks SET ${field} = $2 WHERE id = $1`, [task, other]], back);
    assert.equal(answer.status, 200, `${field}: ${JSON.stringify(answer.body)}`);
    assert.equal((await held())[field], before, field);
    assert.deepEqual(await history(), [{ field, old_value: other, new_value: before }]);
    // With nothing beside it there is nothing to write.
    const same = await back();
    assert.ok(same.status === 200 || same.body.code === 'NO_CHANGE');
    assert.equal((await history()).length, 1, field);
  }
});

test('under lock, cancelled -> todo succeeds while cancelled -> done is still refused', { timeout: 20_000 }, async () => {
  const resumed = await between(
    TASK_ROW,
    ["UPDATE tasks SET status = 'cancelled' WHERE id = $1", [task]],
    () => patch(mara, { status: 'todo', expected: { status: ['todo', 'cancelled'] } }),
  );
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  assert.equal((await held()).status, 'todo');
  assert.deepEqual(await history(), [{ field: 'status', old_value: 'cancelled', new_value: 'todo' }]);

  await c.query(`UPDATE tasks SET status = 'done' WHERE id = $1`, [task]);
  await c.query('DELETE FROM task_activity WHERE task_id = $1', [task]);
  const refused = await between(
    TASK_ROW,
    ["UPDATE tasks SET status = 'cancelled' WHERE id = $1", [task]],
    () => patch(mara, { status: 'done', expected: { status: ['done', 'cancelled'] } }),
  );
  assert.deepEqual(
    [refused.status, refused.body.code, refused.body.current_status, refused.body.allowed_next_statuses],
    [400, 'INVALID_TRANSITION', 'cancelled', ['backlog', 'todo', 'in_progress']],
  );
  assert.equal((await held()).status, 'cancelled');
  assert.deepEqual(await history(), []);
});

test('PATCH and bulk update allow returning to todo and resuming cancelled work without breaking illegal-batch rollback', { timeout: 20_000 }, async () => {
  for (const [from, to] of [
    ['in_progress', 'todo'],
    ['in_review', 'todo'],
    ['done', 'todo'],
    ['cancelled', 'todo'],
    ['cancelled', 'in_progress'],
  ] as const) {
    await c.query(`UPDATE tasks SET status = $2, recurrence = 'weekly', due_date = '2026-12-24' WHERE id = $1`, [task, from]);
    await c.query('DELETE FROM task_activity WHERE task_id = $1', [task]);
    const moved = await patch(mara, { status: to });
    assert.equal(moved.status, 200, `${from} -> ${to}: ${JSON.stringify(moved.body)}`);
    assert.equal((await held()).status, to, `${from} -> ${to}`);
    assert.deepEqual(await history(), [{ field: 'status', old_value: from, new_value: to }], `${from} -> ${to}`);
  }
  assert.equal((await c.query('SELECT count(*)::int AS n FROM tasks WHERE recurrence_source_id = $1', [task])).rows[0].n, 0, 'reopening creates no successor');

  for (const [from, to, allowed] of [
    ['cancelled', 'done', ['backlog', 'todo', 'in_progress']],
    ['cancelled', 'in_review', ['backlog', 'todo', 'in_progress']],
    ['done', 'cancelled', ['in_progress', 'backlog', 'todo']],
    ['backlog', 'in_review', ['todo', 'in_progress', 'done', 'cancelled']],
    ['todo', 'in_review', ['in_progress', 'done', 'backlog', 'cancelled']],
  ] as const) {
    await c.query(`UPDATE tasks SET status = $2 WHERE id = $1`, [task, from]);
    await c.query('DELETE FROM task_activity WHERE task_id = $1', [task]);
    const refused = await patch(mara, { status: to });
    assert.deepEqual(
      [refused.status, refused.body.code, refused.body.current_status, refused.body.allowed_next_statuses],
      [400, 'INVALID_TRANSITION', from, [...allowed]],
      `${from} -> ${to}`,
    );
    assert.equal((await held()).status, from, `${from} -> ${to}`);
    assert.deepEqual(await history(), [], `${from} -> ${to}`);
  }

  const bulk = async (body: unknown) => {
    const res = await app.request('/api/tasks/bulk', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-user': mara },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as any };
  };
  const extra = randomUUID();
  await c.query(
    `INSERT INTO tasks (id, org_id, project_id, number, title, created_by, status, priority, recurrence, due_date)
     VALUES ($1, $2, $3, 2, 'Bind', $4, 'cancelled', 'p2', 'weekly', '2026-12-24')`,
    [extra, org, project, mara],
  );
  try {
    await c.query(`UPDATE tasks SET status = 'done', recurrence = 'weekly', due_date = '2026-12-24' WHERE id = $1`, [task]);
    await c.query('DELETE FROM task_activity WHERE task_id = ANY($1::text[])', [[task, extra]]);
    const reopened = await bulk({ task_ids: [task, extra], updates: { status: 'todo' } });
    assert.deepEqual([reopened.status, reopened.body.updated], [200, 2]);
    const statuses = (await c.query('SELECT id, status FROM tasks WHERE id = ANY($1::text[])', [[task, extra]])).rows;
    assert.deepEqual(
      Object.fromEntries(statuses.map((row: { id: string; status: string }) => [row.id, row.status])),
      { [task]: 'todo', [extra]: 'todo' },
    );
    const bulkHistory = (await c.query(
      'SELECT task_id, field, old_value, new_value FROM task_activity WHERE task_id = ANY($1::text[]) ORDER BY task_id',
      [[task, extra]],
    )).rows;
    assert.deepEqual(
      new Set(bulkHistory.map((row: { task_id: string; field: string; old_value: string; new_value: string }) => `${row.task_id}:${row.field}:${row.old_value}->${row.new_value}`)),
      new Set([`${task}:status:done->todo`, `${extra}:status:cancelled->todo`]),
    );
    assert.equal(
      (await c.query('SELECT count(*)::int AS n FROM tasks WHERE recurrence_source_id = ANY($1::text[])', [[task, extra]])).rows[0].n,
      0,
      'bulk reopen creates no recurring successor',
    );

    await c.query(`UPDATE tasks SET status = 'todo' WHERE id = $1`, [task]);
    await c.query(`UPDATE tasks SET status = 'cancelled' WHERE id = $1`, [extra]);
    await c.query('DELETE FROM task_activity WHERE task_id = ANY($1::text[])', [[task, extra]]);
    const badBatch = await bulk({ task_ids: [task, extra], updates: { status: 'done' } });
    assert.deepEqual([badBatch.status, badBatch.body.code], [400, 'INVALID_STATUS_TRANSITION']);
    const afterBad = (await c.query('SELECT id, status FROM tasks WHERE id = ANY($1::text[])', [[task, extra]])).rows;
    assert.deepEqual(
      Object.fromEntries(afterBad.map((row: { id: string; status: string }) => [row.id, row.status])),
      { [task]: 'todo', [extra]: 'cancelled' },
    );
    assert.equal(
      (await c.query('SELECT count(*)::int AS n FROM task_activity WHERE task_id = ANY($1::text[])', [[task, extra]])).rows[0].n,
      0,
    );
  } finally {
    await c.query('DELETE FROM task_activity WHERE task_id = $1', [extra]);
    await c.query('DELETE FROM tasks WHERE id = $1', [extra]);
  }
});

test('whoever loses the task before their change holds it changes nothing, and hears what they would of a task that is not there', async () => {
  const guest = randomUUID(), leaver = randomUUID();
  for (const [id, role] of [[guest, 'guest'], [leaver, 'member']]) {
    await c.query(`INSERT INTO users (id, email, name, kind, is_agent, password_hash) VALUES ($1, $2, 'Lena', 'human', false, 'hash')`, [id, `${id}@test.local`]);
    await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, true)`, [org, id, role]);
  }
  const closed = JSON.stringify({ visibility: 'restricted', visible_user_ids: [jonas] });
  const ways: Array<[string, string, [string, unknown[]], [string, unknown[]], Array<[string, unknown[]]>]> = [
    ['restricted', outsider, TASK_ROW, ['UPDATE tasks SET metadata = $2 WHERE id = $1', [task, closed]], [["UPDATE tasks SET metadata = '{}' WHERE id = $1", [task]]]],
    ['out of the room', guest, TASK_ROW, ['DELETE FROM space_members WHERE user_id = $1', [guest]], [["INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)", [room, guest]]]],
    ['removed', leaver, ['SELECT id FROM users WHERE id = $1 FOR UPDATE', [leaver]], ['UPDATE org_members SET is_active = false WHERE user_id = $1', [leaver]], [['UPDATE org_members SET is_active = true WHERE user_id = $1', [leaver]]]],
  ];
  const { updated_at: version } = await held();
  const changes: object[] = [
    { title: 'Mine' }, { due_date: '2026-12-24' }, { title: 'Mine', expected: { title: ['Trim'] } }, { title: 'Mine', expected: { title: ['Other', 'Trim'] }, status: 'done' },
    { description: '<p>Mine</p>', expected_updated_at: version.toISOString() }, { assignee_id: jonas }, { metadata: { paper: 'Matt' } }, { parent_task_id: null },
  ];
  for (const [way, person, hold, close, opens] of ways) for (const change of changes) {
    for (const open of opens) await c.query(...open);
    const was = await held();
    const answer = await between(hold, close, () => patch(person, change));
    assert.deepEqual([answer.status, answer.body], [404, { error: 'Task not found', code: 'NOT_FOUND' }], `${way}: ${JSON.stringify(change)}`);
    const { metadata: _before, ...rest } = was, { metadata: _now, ...now } = await held();
    assert.deepEqual(now, rest, way);
    assert.deepEqual(await history(), [], way);
  }
});

test('a change that waited while the project was deleted is refused and writes nothing', async () => {
  try {
    for (const change of [{ title: 'Mine' }, { status: 'done', expected: { status: ['todo'] } }]) {
      const answer = await between(TASK_ROW, ['UPDATE projects SET is_deleted = true WHERE id = $1', [project]], () => patch(mara, change));
      assert.deepEqual([answer.status, answer.body.code], [409, 'PROJECT_DELETED']);
      await c.query('UPDATE projects SET is_deleted = false WHERE id = $1', [project]);
      assert.deepEqual([(await held()).title, (await held()).status, await history()], ['Trim', 'todo', []]);
    }
  } finally {
    await c.query('UPDATE projects SET is_deleted = false WHERE id = $1', [project]);
  }
});

test('a deleted task is not found, before anything a change expects is compared', async () => {
  const { updated_at: version } = await held();
  await c.query('UPDATE tasks SET is_deleted = true WHERE id = $1', [task]);
  for (const change of [
    { title: 'Mine' }, { title: 'Mine', expected: { title: ['Other'] } }, { title: 'Mine', expected_updated_at: '2020-01-01T00:00:00.000Z' },
    { title: 'Mine', expected_updated_at: version.toISOString() }, { title: 'Trim' }, { metadata: { visibility: 'restricted' } },
  ]) {
    const answer = await patch(mara, change);
    assert.deepEqual([answer.status, answer.body], [404, { error: 'Task not found', code: 'NOT_FOUND' }], JSON.stringify(change));
  }
});

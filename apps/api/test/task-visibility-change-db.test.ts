// Who may change who sees a task. A task's audience is set by
// metadata.visibility ('restricted') and metadata.visible_user_ids
// (lib/task-visibility.ts). PATCH /api/tasks/:id merges metadata, so anyone
// who could see a task could widen it to the whole workspace, name more
// people, or clear its metadata. Changing those two keys now needs the task's
// creator, its project's lead, or a workspace owner or admin; anyone else gets
// 403 and the task is unchanged. Other metadata (custom fields) is unchanged.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Hono } from 'hono';
import { taskRoutes } from '../src/routes/tasks.js';

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const run = randomUUID().slice(0, 8);
const org = randomUUID();
const owner = randomUUID(), admin = randomUUID(), creator = randomUUID(), lead = randomUUID();
const named = randomUUID(), assignee = randomUUID(), member = randomUUID(), guest = randomUUID();
const people: Array<[string, string, string]> = [
  [owner, 'Vera Owner', 'owner'],
  [admin, 'Vic Admin', 'admin'],
  [creator, 'Cleo Creator', 'member'],
  [lead, 'Lars Lead', 'member'],
  [named, 'Nia Named', 'member'],
  [assignee, 'Abe Assignee', 'member'],
  [member, 'Mae Member', 'member'],
  [guest, 'Gil Guest', 'guest'],
];
const roleOf = (id: string) => people.find(([p]) => p === id)![2];
const room = randomUUID(), project = randomUUID();
const prefix = `V${run.slice(0, 4).toUpperCase()}`;
let counter = 0;
let seeded = false;

/** A task created by `creator` in the lead's project; restricted tasks name `named`, `admin` and `guest`. */
async function task(restricted: boolean, extra: Record<string, unknown> = {}) {
  const id = randomUUID();
  counter += 1;
  const metadata = restricted
    ? { visibility: 'restricted', visible_user_ids: [named, admin, guest], ...extra }
    : (Object.keys(extra).length ? extra : null);
  await c.query(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, assignee_id, metadata, status)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'todo')`,
  [id, org, project, counter, `Harbor crane check ${counter}`, creator, assignee, metadata === null ? null : JSON.stringify(metadata)]);
  return id;
}
async function metadataOf(id: string) {
  return (await c.query('SELECT metadata FROM tasks WHERE id = $1', [id])).rows[0].metadata as Record<string, unknown> | null;
}

function app(viewer: string) {
  const hono = new Hono();
  hono.use('*', async (ctx, next) => {
    // A guest's session claims 'member': only org_members makes them a guest.
    const role = roleOf(viewer);
    ctx.set('user', { id: viewer, org_id: org, email: `tvc-${run}@test.local`, sid: 's', role: role === 'guest' ? 'member' : role } as never);
    await next();
  });
  hono.route('/api/tasks', taskRoutes);
  return hono;
}
async function patch(viewer: string, id: string, body: unknown) {
  const res = await app(viewer).request(`/api/tasks/${id}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.status, body: json };
}

before(async () => {
  await c.connect();
  await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Task audience', $2)`, [org, `task-audience-${run}`]);
  seeded = true;
  for (const [id, name, role] of people) {
    await c.query(`INSERT INTO users (id, email, name, kind, is_agent, password_hash) VALUES ($1, $2, $3, 'human', false, 'hash')`,
      [id, `tvc-${run}-${id.slice(0, 6)}@test.local`, `${name} ${run}`]);
    await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, true)`, [org, id, role]);
  }
  await c.query(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'Harbor ops', 'private', $3)`, [room, org, owner]);
  for (const [id] of people) {
    await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [room, id]);
  }
  await c.query(`INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter) VALUES ($1, $2, 'Harbor ops', $3, $4, 100)`,
    [project, org, prefix, lead]);
  await c.query(`INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)`, [project, room]);
});

after(async () => {
  if (seeded) {
    for (const table of ['notifications', 'attention_events', 'attention_items', 'job_queue', 'task_activity', 'task_comments', 'agent_nudges']) {
      await c.query(`DELETE FROM ${table} WHERE org_id = $1`, [org]).catch(() => {});
    }
    await c.query('DELETE FROM idempotency_keys WHERE user_id = ANY($1::text[])', [people.map(([id]) => id)]).catch(() => {});
    for (const table of ['task_labels', 'task_watchers', 'task_assignees']) {
      await c.query(`DELETE FROM ${table} WHERE task_id IN (SELECT id FROM tasks WHERE org_id = $1)`, [org]);
    }
    await c.query('DELETE FROM tasks WHERE org_id = $1', [org]);
    await c.query('DELETE FROM project_spaces WHERE project_id = $1', [project]);
    await c.query('DELETE FROM projects WHERE org_id = $1', [org]);
    await c.query('DELETE FROM messages WHERE org_id = $1', [org]);
    await c.query('DELETE FROM space_members WHERE space_id = $1', [room]);
    await c.query('DELETE FROM spaces WHERE org_id = $1', [org]);
    await c.query('DELETE FROM org_members WHERE org_id = $1', [org]);
    await c.query('DELETE FROM orgs WHERE id = $1', [org]);
    await c.query('DELETE FROM users WHERE id = ANY($1::text[])', [people.map(([id]) => id)]);
  }
  await c.end();
});

const WIDENINGS: Array<[string, unknown]> = [
  ['made open to the workspace', { metadata: { visibility: 'org' } }],
  ['shown to one more person', { metadata: { visible_user_ids: [named, admin, guest, member] } }],
  ['metadata cleared', { metadata: null }],
  ['restriction key removed by an empty value', { metadata: { visibility: null } }],
];

test('someone a restricted task names, but who did not create it or lead its project, cannot change who sees it', async () => {
  for (const viewer of [named, assignee, guest]) {
    for (const [what, body] of WIDENINGS) {
      const id = await task(true);
      const before = await metadataOf(id);
      const answer = await patch(viewer, id, body);
      assert.equal(answer.status, 403, `${roleOf(viewer)} ${viewer === assignee ? '(assignee)' : ''}: ${what}: ${JSON.stringify(answer.body)}`);
      assert.equal(answer.body?.code, 'FORBIDDEN');
      assert.deepEqual(await metadataOf(id), before, `${what}: the task keeps its audience`);
    }
  }
});

test('someone a restricted task names cannot narrow who sees it', async () => {
  const id = await task(true);
  const answer = await patch(named, id, { metadata: { visible_user_ids: [named] } });
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.equal(answer.body?.code, 'FORBIDDEN');
  assert.deepEqual((await metadataOf(id))?.visible_user_ids, [named, admin, guest], 'the others still see it');
});

test('a list in any form but distinct strings counts as a change, so it needs the same people', async () => {
  const id = await task(true);
  const people = [named, admin, guest];
  for (const viewers of [
    [...people].sort().join('\n'),
    [...people].sort().join(','),
    [...people, 42],
    [...people, null],
    [...people, named],
    Object.fromEntries(people.map((p) => [p, true])),
    null,
  ]) {
    const answer = await patch(assignee, id, { metadata: { visible_user_ids: viewers } });
    assert.equal(answer.status, 403, `${JSON.stringify(viewers)}: ${JSON.stringify(answer.body)}`);
  }
  assert.deepEqual((await metadataOf(id))?.visible_user_ids, people, 'the named people still see it');
  const reordered = await patch(assignee, id, { metadata: { visible_user_ids: [guest, named, admin] } });
  assert.equal(reordered.status, 200, `the same people in another order: ${JSON.stringify(reordered.body)}`);
  const creatorFixes = await task(true);
  const fixed = await patch(creator, creatorFixes, { metadata: { visible_user_ids: [...people, 42] } });
  assert.equal(fixed.status, 200, `the creator may write any form: ${JSON.stringify(fixed.body)}`);
  const afterOdd = await patch(named, creatorFixes, { metadata: { berth: 'B9' } });
  assert.equal(afterOdd.status, 403, `a task whose list is not distinct strings takes no edit of its metadata from others: ${JSON.stringify(afterOdd.body)}`);
});

test('a member who did not create an open task cannot restrict it', async () => {
  const id = await task(false);
  const answer = await patch(member, id, { metadata: { visibility: 'restricted', visible_user_ids: [member] } });
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.equal(await metadataOf(id), null);
});

test('the creator, the project lead, and an owner or admin who can see the task may change who sees it', async () => {
  for (const viewer of [creator, lead, admin]) {
    const id = await task(true);
    const answer = await patch(viewer, id, { metadata: { visible_user_ids: [named, admin, guest, member] } });
    assert.equal(answer.status, 200, `${roleOf(viewer)}: ${JSON.stringify(answer.body)}`);
    assert.deepEqual((await metadataOf(id))?.visible_user_ids, [named, admin, guest, member]);
  }
  for (const viewer of [creator, lead, owner, admin]) {
    const open = await task(false);
    const restricted = await patch(viewer, open, { metadata: { visibility: 'restricted', visible_user_ids: [named] } });
    assert.equal(restricted.status, 200, `${roleOf(viewer)} restricts: ${JSON.stringify(restricted.body)}`);
  }
  const id = await task(true);
  const widened = await patch(creator, id, { metadata: { visibility: 'org' } });
  assert.equal(widened.status, 200, JSON.stringify(widened.body));
  assert.equal((await metadataOf(id))?.visibility, 'org');
});

test('an edit that waits on a change of who sees the task does not undo it', async () => {
  const id = await task(false, { berth: 'B1' });
  const holder = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await holder.connect();
  try {
    const pid = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
    // The creator restricts the task; the change is not committed yet.
    await holder.query('BEGIN');
    await holder.query('UPDATE tasks SET metadata = $2 WHERE id = $1',
      [id, JSON.stringify({ berth: 'B1', visibility: 'restricted', visible_user_ids: [named] })]);
    // A member who read the open task edits a custom field meanwhile.
    let settled = false;
    const pending = patch(member, id, { metadata: { berth: 'B2' } }).finally(() => { settled = true; });
    for (let i = 0; i < 800 && !settled; i += 1) {
      const { rows } = await c.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid]);
      if (rows[0].n > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await holder.query('COMMIT');
    const answer = await pending;
    const after = await metadataOf(id);
    assert.equal(after?.visibility, 'restricted', `the restriction stands: ${JSON.stringify(answer.body)}`);
    assert.deepEqual(after?.visible_user_ids, [named]);
    if (answer.status === 200) assert.equal(after?.berth, 'B2', 'the field edit lands on the restricted task');
  } finally {
    await holder.query('ROLLBACK').catch(() => {});
    await holder.end();
  }
});

/** Another connection makes `change` and saves it once the request waits for it. */
async function during(change: Array<[string, unknown[]]>, request: () => ReturnType<typeof patch>) {
  const holder = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await holder.connect();
  try {
    const pid = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
    await holder.query('BEGIN');
    for (const step of change) await holder.query(...step);
    let settled = false;
    const pending = request().finally(() => { settled = true; });
    for (let i = 0; i < 800 && !settled; i += 1) {
      if ((await c.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid])).rowCount) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await holder.query('COMMIT');
    return await pending;
  } finally {
    await holder.end();
  }
}

test('who sees a task stays as it is when the role that allowed the change was taken away while it waited', async () => {
  for (const [person, take, back] of [
    [admin, [`UPDATE org_members SET role = 'member' WHERE org_id = $1 AND user_id = $2`, [org, admin]], [`UPDATE org_members SET role = 'admin' WHERE org_id = $1 AND user_id = $2`, [org, admin]]],
    [lead, ['UPDATE projects SET lead_id = NULL WHERE id = $1', [project]], ['UPDATE projects SET lead_id = $2 WHERE id = $1', [project, lead]]],
  ] as Array<[string, [string, unknown[]], [string, unknown[]]]>) {
    const id = await task(false);
    try {
      const answer = await during([['SELECT id FROM users WHERE id = $1 FOR UPDATE', [person]], ['SELECT id FROM tasks WHERE id = $1 FOR UPDATE', [id]], take],
        () => patch(person, id, { metadata: { visibility: 'restricted', visible_user_ids: [person] } }));
      assert.deepEqual([answer.status, answer.body?.code], [403, 'FORBIDDEN'], roleOf(person));
      assert.equal(await metadataOf(id), null);
    } finally {
      await c.query(...back);
    }
  }
});

test('someone who may not change who sees a task hears that before anything is compared', async () => {
  const id = await task(true);
  const change = { metadata: { visibility: 'org' } };
  const compared = [{ expected_updated_at: '2020-01-01T00:00:00.000Z' }, { expected: { metadata: { visibility: ['org'] } } }];
  for (const [viewer, codes] of [[named, [[403, 'FORBIDDEN'], [403, 'FORBIDDEN']]], [creator, [[409, 'TASK_STALE'], [409, 'FIELD_CHANGED']]]] as const) {
    for (const [at, expected] of compared.entries()) {
      const answer = await patch(viewer, id, { ...change, ...expected });
      assert.deepEqual([answer.status, answer.body?.code], codes[at], roleOf(viewer));
    }
  }
  // Restricted while the change waited: the same answer, not what is there now.
  const open = await task(false);
  const { updated_at: version } = (await c.query('SELECT updated_at FROM tasks WHERE id = $1', [open])).rows[0];
  const answer = await during([['UPDATE tasks SET metadata = $2, updated_at = now() WHERE id = $1', [open, JSON.stringify({ visibility: 'restricted', visible_user_ids: [named] })]]],
    () => patch(named, open, { metadata: { visibility: 'org' }, expected_updated_at: version.toISOString() }));
  assert.deepEqual([answer.status, answer.body?.code], [403, 'FORBIDDEN']);
});

test('other metadata, and a value sent unchanged, are still anyone\'s to edit', async () => {
  const id = await task(true, { berth: 'B4' });
  const field = await patch(named, id, { metadata: { berth: 'B6' } });
  assert.equal(field.status, 200, JSON.stringify(field.body));
  const after = await metadataOf(id);
  assert.equal(after?.berth, 'B6');
  assert.equal(after?.visibility, 'restricted');
  assert.deepEqual(after?.visible_user_ids, [named, admin, guest]);
  const same = await patch(named, id, { metadata: { visibility: 'restricted', visible_user_ids: [named, admin, guest] } });
  assert.equal(same.status, 200, `the same audience sent again: ${JSON.stringify(same.body)}`);
  const open = await task(false);
  const status = await patch(member, open, { status: 'in_progress', metadata: { berth: 'B2' } });
  assert.equal(status.status, 200, JSON.stringify(status.body));
});

test('watching follows the task through restriction and reopening', async () => {
  const id = await task(false);
  const path = '/api/tasks/' + id;
  const readers = [creator, lead, assignee, named, owner];
  for (const viewer of [...readers, member]) assert.equal((await app(viewer).request(path + '/watch', { method: 'POST' })).status, 200);
  await c.query('INSERT INTO task_assignees (id, task_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), id, owner]);
  const watchers = async () => {
    const res = await app(creator).request(path + '/watchers');
    assert.equal(res.status, 200);
    return (await res.json() as { watchers: { user_id: string; id: string }[] }).watchers.sort((a, b) => a.user_id.localeCompare(b.user_id));
  };
  const original = await watchers();
  assert.equal(original.length, readers.length + 1);
  const check = async (open: boolean) => {
    for (const suffix of ['', '/activity', '/comments', '/attachments', '/watchers']) {
      assert.equal((await app(member).request(path + suffix)).status, open ? 200 : 404, suffix);
    }
    for (const list of ['/api/tasks/project/' + project, '/api/tasks/search?q=Harbor']) {
      const res = await app(member).request(list);
      assert.equal(res.status, 200);
      assert.equal((await res.text()).includes(id), open, list);
    }
    for (const reader of readers) assert.equal((await app(reader).request(path)).status, 200, roleOf(reader));
    assert.deepEqual(await watchers(), original.filter(row => open || row.user_id !== member));
  };
  await check(true);
  assert.equal((await patch(creator, id, { metadata: { visibility: 'restricted', visible_user_ids: [named] } })).status, 200);
  await check(false);
  assert.equal((await patch(creator, id, { metadata: { visibility: 'org' } })).status, 200);
  await check(true);
});

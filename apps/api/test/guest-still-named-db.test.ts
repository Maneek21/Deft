// Before somebody takes a guest out of a room they are told which tasks the
// guest goes on seeing, because the tasks name them (lib/guest-still-named.ts).
// The list is what the guest can really open afterwards, it holds only what
// the asker can open, and it changes nothing.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Hono } from 'hono';
import { closeDb } from '../src/lib/db.js';
import { spaceRoutes } from '../src/routes/spaces.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const c = new pg.Client({ connectionString: url ?? undefined });
const run = randomUUID().slice(0, 8);
const id = () => randomUUID();
const org = id();
const owner = id(), admin = id(), maker = id(), member = id(), guest = id(), guest2 = id();
const people: Array<[string, string, string]> = [[owner, 'Olive', 'owner'], [admin, 'Ada', 'admin'], [maker, 'Mo', 'member'], [member, 'Mel', 'member'], [guest, 'Gus', 'guest'], [guest2, 'Gil', 'guest']];
const room = id(), secondRoom = id(), general = id();
/** `linked` belongs to both rooms, `apart` to none, `led` is led by the guest, `secretLed` by the other guest. */
const P = { linked: id(), apart: id(), deleted: id(), led: id() };
const T = {
  assigned: id(), second: id(), created: id(), viewer: id(), apart: id(), hidden: id(),
  watched: id(), others: id(), deleted: id(), projectDeleted: id(), inLed: id(),
};
type Task = keyof typeof T;

before(async () => {
  if (skip) return;
  await c.connect();
  const q = (text: string, values: unknown[]) => c.query(text, values);
  await q(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Still Named', $2)`, [org, `still-named-${run}`]);
  for (const [person, name, role] of people) {
    await q(`INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, $3, 'hash')`, [person, `sn-${run}-${person}@test.local`, name]);
    await q(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, true)`, [org, person, role]);
  }
  await q(`INSERT INTO spaces (id, org_id, name, type, created_by, is_default) VALUES ($1, $4, 'client', 'private', $5, false), ($2, $4, 'client two', 'private', $5, false), ($3, $4, 'general', 'public', NULL, true)`,
    [room, secondRoom, general, org, maker]);
  for (const [space, person] of [[room, guest], [room, guest2], [room, maker], [room, member], [secondRoom, guest], [secondRoom, maker], [general, guest], [general, owner], [general, admin]]) {
    await q(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [space, person]);
  }
  for (const [n, [key, project]] of Object.entries(P).entries()) {
    await q(`INSERT INTO projects (id, org_id, name, prefix, task_counter, is_deleted, lead_id) VALUES ($1, $2, $3, $4, 100, $5, $6)`,
      [project, org, `Project ${key}`, `S${'ABCD'[n]}`, key === 'deleted', key === 'led' ? guest : null]);
  }
  for (const space of [room, secondRoom]) await q(`INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)`, [P.linked, space]);
  const task = (key: Task, project: string, more: { assignee?: string; creator?: string; metadata?: object; deleted?: boolean } = {}) => q(
    `INSERT INTO tasks (id, org_id, project_id, number, title, created_by, assignee_id, status, metadata, is_deleted) VALUES ($1, $2, $3, $4, $5, $6, $7, 'todo', $8, $9)`,
    [T[key], org, project, Object.keys(T).indexOf(key) + 1, `task ${key}`, more.creator ?? maker, more.assignee ?? null, JSON.stringify(more.metadata ?? {}), more.deleted ?? false]);
  await task('assigned', P.linked, { assignee: guest });
  await task('second', P.linked);
  await q(`INSERT INTO task_assignees (id, task_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [T.second, guest]);
  await task('created', P.linked, { creator: guest, assignee: guest });
  await task('viewer', P.linked, { metadata: { visibility: 'restricted', visible_user_ids: [guest] } });
  await task('apart', P.apart, { assignee: guest });
  // Names the guest, and neither the room's maker nor a project they lead.
  await task('hidden', P.apart, { assignee: guest, creator: member, metadata: { visibility: 'restricted' } });
  await task('watched', P.linked);
  await q(`INSERT INTO task_watchers (id, task_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [T.watched, guest]);
  await task('others', P.linked, { assignee: member });
  await task('deleted', P.linked, { assignee: guest, deleted: true });
  await task('projectDeleted', P.deleted, { assignee: guest });
  await task('inLed', P.led);
});

after(async () => {
  if (skip) return;
  const inOrg = (table: string, column: string, of: string) => `DELETE FROM ${table} WHERE ${column} IN (SELECT id FROM ${of} WHERE org_id = $1)`;
  for (const text of [
    'DELETE FROM job_queue WHERE org_id = $1', 'DELETE FROM notifications WHERE org_id = $1', 'DELETE FROM audit_log WHERE org_id = $1',
    inOrg('task_assignees', 'task_id', 'tasks'), inOrg('task_watchers', 'task_id', 'tasks'), 'DELETE FROM tasks WHERE org_id = $1',
    inOrg('project_spaces', 'project_id', 'projects'), 'DELETE FROM projects WHERE org_id = $1',
    inOrg('space_members', 'space_id', 'spaces'), 'DELETE FROM spaces WHERE org_id = $1', 'DELETE FROM org_members WHERE org_id = $1',
  ]) await c.query(text, [org]).catch(() => {});
  await c.query('DELETE FROM users WHERE id = ANY($1::text[])', [people.map(([person]) => person)]).catch(() => {});
  await c.query('DELETE FROM orgs WHERE id = $1', [org]).catch(() => {});
  await c.end();
  await closeDb();
});

async function call(person: string, path: string, method = 'GET') {
  const app = new Hono();
  app.use('*', async (ctx, next) => {
    // A session's claim: only org_members says who is a guest.
    ctx.set('user', { id: person, org_id: org, email: 'x@test.local', sid: 's', role: 'member' } as never);
    await next();
  });
  app.route('/api/spaces', spaceRoutes);
  app.route('/api/tasks', taskRoutes);
  const response = await app.request(path, { method });
  return { status: response.status, body: await response.json() as any };
}
const asked = (person: string, who: string, space = room) => call(person, `/api/spaces/${space}/members/${who}/still-named`);
const keys = (rows: Array<{ id: string }>) => (Object.keys(T) as Task[]).filter((key) => rows.some((row) => row.id === T[key])).sort();
const opens = async (person: string) => {
  const open: Task[] = [];
  for (const key of Object.keys(T) as Task[]) if ((await call(person, `/api/tasks/${T[key]}`)).status === 200) open.push(key);
  return open.sort();
};

test('the tasks that name the guest are listed with why, and only those the asker can open', { skip }, async () => {
  const { status, body } = await asked(maker, guest);
  assert.equal(status, 200);
  assert.deepEqual(keys(body.tasks), ['apart', 'assigned', 'created', 'second', 'viewer']);
  assert.equal(body.task_count, 5);
  const why = (key: Task) => body.tasks.find((row: { id: string }) => row.id === T[key]).named_as;
  assert.deepEqual([why('assigned'), why('second'), why('created'), why('viewer')], [['assigned'], ['assigned'], ['assigned', 'created'], ['viewer']]);
  assert.deepEqual(body.tasks.find((row: { id: string }) => row.id === T.assigned), { id: T.assigned, ref: 'SA-1', title: 'task assigned', named_as: ['assigned'] });
  assert.deepEqual([body.projects, body.project_count], [[{ id: P.led, name: 'Project led' }], 1]);
  assert.equal(body.hidden, true, 'one more names them, which the asker can’t open');
  assert.ok(!JSON.stringify(body).includes(T.hidden) && !JSON.stringify(body).includes('task hidden'));
});

test('a guest nothing names: an empty answer', { skip }, async () => {
  assert.deepEqual((await asked(maker, guest2)).body, { tasks: [], task_count: 0, projects: [], project_count: 0, hidden: false });
});

test('a task of a deleted project, which the guest can still open, is neither listed nor kept quiet', { skip }, async () => {
  await c.query(`INSERT INTO task_assignees (id, task_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [T.projectDeleted, guest2]);
  try {
    assert.ok((await opens(guest2)).includes('projectDeleted'));
    assert.deepEqual((await asked(maker, guest2)).body, { tasks: [], task_count: 0, projects: [], project_count: 0, hidden: true });
  } finally {
    await c.query('DELETE FROM task_assignees WHERE task_id = $1 AND user_id = $2', [T.projectDeleted, guest2]);
  }
});

test('someone who is no guest: an empty answer, whatever names them', { skip }, async () => {
  assert.deepEqual((await asked(maker, member)).body, { tasks: [], task_count: 0, projects: [], project_count: 0, hidden: false });
});

test('only who may take the guest out is told', { skip }, async () => {
  for (const person of [member, owner, admin, guest, guest2]) {
    const { status, body } = await asked(person, guest);
    assert.equal(status, 403, person);
    assert.deepEqual(Object.keys(body).sort(), ['code', 'error']);
  }
  assert.equal((await asked(maker, owner)).status, 404, 'not in the room');
  assert.equal((await asked(maker, guest, id())).status, 403, 'no such room');
  // Nobody made the general room any more: an owner takes guests out of it, an admin does not.
  assert.equal((await asked(owner, guest, general)).status, 200);
  assert.equal((await asked(admin, guest, general)).status, 403);
});

test('what the guest opens after leaving every room is what was listed, and no task was changed', { skip }, async () => {
  const rows = async () => (await c.query('SELECT id, assignee_id, created_by, metadata, updated_at FROM tasks WHERE org_id = $1 ORDER BY id', [org])).rows;
  const start = await rows();
  const said = (await asked(maker, guest)).body;
  assert.equal((await call(maker, `/api/spaces/${room}/members/${guest}`, 'DELETE')).status, 200);
  // Still in the second room, which has the same project.
  assert.ok((await opens(guest)).includes('others'));
  assert.deepEqual(keys((await asked(maker, guest, secondRoom)).body.tasks), keys(said.tasks), 'the same list from the other room');
  assert.equal((await call(maker, `/api/spaces/${secondRoom}/members/${guest}`, 'DELETE')).status, 200);
  assert.equal((await call(owner, `/api/spaces/${general}/members/${guest}`, 'DELETE')).status, 200);
  // The one kept from the asker, and the task of the project they lead.
  const open = (await opens(guest)).filter((key) => key !== 'projectDeleted');
  assert.deepEqual(open, [...keys(said.tasks), 'hidden', 'inLed'].sort());
  assert.deepEqual(await rows(), start);
});

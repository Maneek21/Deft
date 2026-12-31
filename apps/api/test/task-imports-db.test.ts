// Importing tasks from a CSV (lib/task-imports.ts): who may, what is made, once
// and all or nothing, one notice for each person, and undo for a day.
// Run: DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/task-imports-db.test.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { after, before, beforeEach, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { closeDb } from '../src/lib/db.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { auditRoutes } from '../src/routes/audit.js';
import { registerUploadLimits } from '../src/middleware/rate-limit.js';
import { OWN_EXPORT_HEADERS } from '../src/lib/task-csv.js';
import { taskImportRoutes } from '../src/routes/task-imports.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { setupSocket } from '../src/socket.js';

const { io: connectSocket } = createRequire(new URL('../../web/package.json', import.meta.url))('socket.io-client');

const DATABASE_URL = safeTestDatabaseUrl();
if (!DATABASE_URL) throw new Error('This test needs a disposable DEFT_TEST_DATABASE_URL');

const c = new pg.Client({ connectionString: DATABASE_URL });
const q = async (text: string, values: unknown[] = []) => (await c.query(text, values)).rows;
const org = randomUUID(), otherOrg = randomUUID();
const id = () => randomUUID();
const P = { owner: id(), admin: id(), member: id(), second: id(), guest: id(), left: id(), agent: id(), outsider: id(), employeeUser: id() };
const tag = org.slice(0, 6);
const room = id(), memberRoom = id();
const project = id(), guestProject = id(), seenProject = id(), otherProject = id(), goneProject = id();
let count = 0;

function as(userId: string, orgId = org) {
  const app = new Hono();
  app.use('*', async (ctx, next) => { ctx.set('user', { id: userId, org_id: orgId, email: 'x@test.local', sid: 's', role: 'owner' } as never); await next(); });
  app.route('/api/task-imports', taskImportRoutes);
  app.route('/api/tasks', taskRoutes);
  app.route('/api/audit', auditRoutes);
  return app;
}
type Options = Record<string, unknown>;
const form = (csv: string | Uint8Array, options: Options, digest?: string) => {
  const body = new FormData();
  body.set('file', new File([typeof csv === 'string' ? csv : new Uint8Array(csv)], 'tasks.csv', { type: 'text/csv' }));
  body.set('options', JSON.stringify(options));
  if (digest) body.set('digest', digest);
  return body;
};
async function check(user: string, csv: string | Uint8Array, options: Options = { project_id: project }, orgId = org) {
  const res = await as(user, orgId).request('/api/task-imports/check', { method: 'POST', body: form(csv, options) });
  return { status: res.status, body: await res.json() as any };
}
async function send(user: string, csv: string, options: Options, digest: string, key: string = id(), orgId = org) {
  const res = await as(user, orgId).request('/api/task-imports', { method: 'POST', body: form(csv, options, digest), headers: { 'Idempotency-Key': key } });
  return { status: res.status, body: await res.json() as any };
}
/** Checks and imports. */
async function bring(user: string, csv: string, options: Options = { project_id: project }, key?: string) {
  const checked = await check(user, csv, options);
  assert.equal(checked.status, 200, JSON.stringify(checked.body));
  return send(user, csv, options, checked.body.digest, key);
}
const undo = async (user: string, importId: string, orgId = org) => {
  const res = await as(user, orgId).request(`/api/task-imports/${importId}/undo`, { method: 'POST' });
  return { status: res.status, body: await res.json() as any };
};
const live = (where = project) => q('SELECT * FROM tasks WHERE project_id = $1 AND is_deleted = false ORDER BY number', [where]);
const total = async () => Number((await q('SELECT count(*) FROM tasks WHERE org_id = ANY($1::text[])', [[org, otherOrg]]))[0].count);

before(async () => {
  await c.connect();
  await q(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Imports', $2), ($3, 'Elsewhere', $4)`, [org, `imports-${tag}`, otherOrg, `imports-x-${tag}`]);
  const people: Array<[string, string, string | null, string, string]> = [
    [P.owner, 'Olive Owner', 'owner', 'human', org], [P.admin, 'Ada Admin', 'admin', 'human', org], [P.member, 'Mo Member', 'member', 'human', org],
    [P.second, 'Zoë Second', 'member', 'human', org], [P.guest, 'Gus Guest', 'guest', 'human', org], [P.left, 'Lee Left', 'member', 'human', org],
    [P.agent, 'Rob Agent', 'member', 'agent', org], [P.employeeUser, 'Emp Loyee', 'member', 'human', org], [P.outsider, 'Otto Outsider', 'owner', 'human', otherOrg],
  ];
  for (const [who, name, role, kind, where] of people) {
    await q(`INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, $3, $4, $5)`, [who, `${name.split(' ')[0]!.normalize('NFKD').replace(/[^a-zA-Z]/g, '').toLowerCase()}-${tag}@test.local`, name, kind, kind === 'agent']);
    await q(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, $4)`, [where, who, role, who !== P.left]);
  }
  await q(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, expertise_description, system_prompt, created_by) VALUES ($1, $2, $3, 'Emp Loyee', $4, 'custom', 'x', 'x', $5)`, [id(), org, P.employeeUser, `emp-${tag}`, P.owner]);
  await q(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $3, 'shared', 'private', $4), ($2, $3, 'members', 'public', $4)`, [room, memberRoom, org, P.owner]);
  for (const [where, who] of [[room, P.guest], [room, P.member], [memberRoom, P.member], [memberRoom, P.second], [room, P.left]]) await q(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [where, who]);
  for (const [where, name, prefix, own, gone] of [[project, 'Launch', 'IMA', org, false], [guestProject, 'Shared', 'IMB', org, false], [seenProject, 'Seen', 'IMC', org, false], [goneProject, 'Gone', 'IMD', org, true], [otherProject, 'Other', 'IMA', otherOrg, false]]) {
    await q(`INSERT INTO projects (id, org_id, name, prefix, is_deleted) VALUES ($1, $2, $3, $4, $5)`, [where, own, name, prefix, gone]);
  }
  await q(`INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)`, [guestProject, room]);
});

async function clear() {
  for (const table of ['notifications', 'attention_events', 'attention_items', 'task_imports', 'native_create_requests', 'audit_log', 'task_activity', 'task_comments', 'job_queue']) {
    await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [[org, otherOrg]]).catch((error) => { if (error.code !== '42P01' && error.code !== '42703') throw error; });
  }
  for (const table of ['task_labels', 'task_assignees']) await q(`DELETE FROM ${table} WHERE task_id IN (SELECT id FROM tasks WHERE org_id = $1)`, [org]);
  await q(`DELETE FROM task_relationships WHERE source_task_id IN (SELECT id FROM tasks WHERE org_id = $1)`, [org]);
  await q(`DELETE FROM tasks WHERE org_id = ANY($1::text[])`, [[org, otherOrg]]);
  await q(`DELETE FROM labels WHERE org_id = $1`, [org]);
}
beforeEach(clear);
after(async () => {
  await clear();
  await q(`DELETE FROM project_spaces WHERE project_id = $1`, [guestProject]);
  await q(`DELETE FROM projects WHERE org_id = ANY($1::text[])`, [[org, otherOrg]]);
  await q(`DELETE FROM space_members WHERE space_id = ANY($1::text[])`, [[room, memberRoom]]);
  await q(`DELETE FROM spaces WHERE org_id = $1`, [org]);
  await q(`DELETE FROM agent_employees WHERE org_id = $1`, [org]);
  await q(`DELETE FROM org_members WHERE org_id = ANY($1::text[])`, [[org, otherOrg]]);
  await q(`DELETE FROM orgs WHERE id = ANY($1::text[])`, [[org, otherOrg]]);
  await q(`DELETE FROM users WHERE id = ANY($1::text[])`, [Object.values(P)]);
  await c.end();
  await closeDb();
});

const FULL = [
  'Key,Title,Description,Status,Priority,Assignee,Other assignees,Start date,Due date,Estimate,Labels,Parent key',
  'A-1,Plan,"First line\nsecond",In Progress,High,Zoë Second,"Olive Owner, Mo Member",2026-01-02,2026-01-05,m,"Site, Copy",',
  'A-2,Draft,,Done,low,ZOE SECOND,,,,,site,A-1',
  'A-3,Ship,,to do,,nobody here,,,,,,',
].join('\n');

test('a file becomes tasks: every field, numbers in a row, a subtask, labels once, one entry of history each', async () => {
  await q(`INSERT INTO labels (id, org_id, name, color) VALUES ($1, $2, 'SITE', '#000000')`, [id(), org]);
  await q(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by) VALUES ($1, $2, $3, 7, 'Older', $4)`, [id(), org, project, P.owner]);
  const checked = await check(P.member, FULL);
  assert.deepEqual(checked.body.counts, { rows: 3, tasks: 3, subtasks: 1, assigned: 2, existing: 0, left_out: 0, new_labels: 1 });
  assert.deepEqual(checked.body.people.map((p: any) => [p.value, p.to]), [['Zoë Second', P.second], ['Olive Owner', P.owner], ['Mo Member', P.member], ['ZOE SECOND', P.second], ['nobody here', null]]);
  assert.deepEqual(checked.body.preview[1], { line: 4, title: 'Draft', has_description: false, status: 'done', priority: 'p3', assignee: 'Zoë Second', other_assignees: [], start_date: null, due_date: null, estimate: null, labels: ['site'], parent: 'Plan' });
  assert.equal(await total(), 1, 'a check writes nothing');

  const made = await send(P.member, FULL, { project_id: project }, checked.body.digest);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.import.task_count, 3);
  assert.deepEqual(made.body.import.project, { id: project, name: 'Launch', prefix: 'IMA' });
  const [, plan, draft, ship] = await live();
  assert.deepEqual([plan.number, draft.number, ship.number], [8, 9, 10]);
  assert.deepEqual([plan.title, plan.description, plan.status, plan.priority, plan.assignee_id, plan.estimation, plan.created_by], ['Plan', '<p>First line<br>second</p>', 'in_progress', 'p1', P.second, 'm', P.member]);
  assert.equal(new Date(plan.due_date).getDate(), 5);
  assert.deepEqual([draft.parent_task_id, draft.assignee_id, ship.assignee_id, ship.status, ship.priority], [plan.id, P.second, null, 'todo', 'p2']);
  assert.ok(plan.sort_order < draft.sort_order && draft.sort_order < ship.sort_order);
  assert.deepEqual((await q(`SELECT user_id FROM task_assignees WHERE task_id = $1 ORDER BY user_id`, [plan.id])).map((r) => r.user_id), [P.owner, P.member].sort());
  assert.deepEqual((await q(`SELECT name FROM labels WHERE org_id = $1 ORDER BY name`, [org])).map((r) => r.name).sort(), ['Copy', 'SITE']);
  assert.equal((await q(`SELECT count(*)::int n FROM task_labels WHERE task_id = ANY($1)`, [[plan.id, draft.id]]))[0].n, 3);
  assert.deepEqual((await q(`SELECT action, user_id FROM task_activity WHERE org_id = $1`, [org])).map((r) => [r.action, r.user_id]), Array(3).fill(['created', P.member]));
  assert.equal((await q(`SELECT task_counter FROM projects WHERE id = $1`, [project]))[0].task_counter, 10);
  const next = await as(P.member).request(`/api/tasks/project/${project}`, { method: 'POST', body: JSON.stringify({ title: 'After' }) });
  assert.equal((await next.json() as any).number, 11);
});

test('who may: owner, admin, member, and a guest only where they may add tasks', async () => {
  const csv = 'Title\nOne';
  for (const who of [P.owner, P.admin, P.member]) {
    count += 1;
    assert.equal((await bring(who, `Title\nBy ${count}`)).status, 201);
  }
  assert.equal((await bring(P.guest, csv, { project_id: guestProject })).status, 201);
  const before = await total();
  // The guest sees this project through one task, and may add none.
  await q(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, assignee_id) VALUES ($1, $2, $3, 1, 'Theirs', $4, $5)`, [id(), org, seenProject, P.owner, P.guest]);
  const refusals: Array<[string, Options, string, number, string]> = [
    [P.guest, { project_id: project }, org, 404, 'NOT_FOUND'],
    [P.guest, { project_id: seenProject }, org, 403, 'FORBIDDEN'],
    [P.guest, { new_project: { name: 'Mine', prefix: 'GUE' } }, org, 403, 'FORBIDDEN'],
    [P.left, { project_id: guestProject }, org, 403, 'ORG_MEMBERSHIP_INACTIVE'],
    [P.left, { new_project: { name: 'Mine', prefix: 'GUE' } }, org, 403, 'ORG_MEMBERSHIP_INACTIVE'],
    [P.outsider, { project_id: project }, org, 403, 'ORG_MEMBERSHIP_INACTIVE'],
    [P.outsider, { project_id: project }, otherOrg, 404, 'NOT_FOUND'],
    [P.member, { project_id: otherProject }, org, 404, 'NOT_FOUND'],
    [P.member, { project_id: goneProject }, org, 409, 'PROJECT_DELETED'],
  ];
  for (const [who, options, where, status, code] of refusals) {
    const checked = await check(who, csv, options, where);
    assert.deepEqual([checked.status, checked.body.code], [status, code], JSON.stringify(options));
    const sent = await send(who, csv, options, 'a'.repeat(64), id(), where);
    assert.deepEqual([sent.status, sent.body.code], [status, code], JSON.stringify(options));
  }
  assert.equal(await total(), before + 1);
  assert.equal((await q(`SELECT count(*)::int n FROM projects WHERE prefix = 'GUE'`))[0].n, 0);
});

test('an agent key and no key at all are turned away', async () => {
  const app = new Hono();
  app.use('/api/*', authMiddleware);
  app.route('/api/task-imports', taskImportRoutes);
  for (const headers of [{}, { Authorization: 'Bearer deft_agent_0123456789abcdef' }] as Array<Record<string, string>>) {
    for (const [path, method] of [['', 'GET'], ['', 'POST'], ['/check', 'POST'], ['/x/undo', 'POST']]) {
      assert.equal((await app.request(`/api/task-imports${path}`, { method, headers })).status, 401);
    }
  }
});

test('people: active members the importer can see, never an agent', async () => {
  const csv = `Title,Assignee\nA,Lee Left\nB,Rob Agent\nC,Emp Loyee\nD,Otto Outsider\nE,mo-${tag}@test.local\nF,"Ada Admin, Zoë Second"`;
  const seen = await check(P.member, csv);
  assert.deepEqual(seen.body.people.map((p: any) => p.to), [null, null, null, null, P.member, P.admin, P.second]);
  assert.deepEqual(seen.body.members.map((m: any) => m.name), ['Ada Admin', 'Gus Guest', 'Mo Member', 'Olive Owner', 'Zoë Second']);
  for (const to of [P.left, P.agent, P.employeeUser, P.outsider]) {
    const chosen = await check(P.member, csv, { project_id: project, people: [{ value: 'Lee Left', to }] });
    assert.deepEqual([chosen.status, chosen.body.code], [400, 'INVALID_ASSIGNEE']);
  }
  // A guest is offered, and matched with, only the people of their rooms, and no email but their own.
  const guest = await check(P.guest, `${csv}\nG,Mo Member`, { project_id: guestProject });
  assert.deepEqual(guest.body.members.map((m: any) => m.name), ['Gus Guest', 'Mo Member']);
  assert.deepEqual(guest.body.people.filter((p: any) => p.to).map((p: any) => p.value), ['Mo Member']);
  // Two people of one name: nobody, until one is chosen.
  await q(`UPDATE users SET name = 'Ada Admin' WHERE id = $1`, [P.second]);
  assert.equal((await check(P.member, 'Title,Assignee\nA,Ada Admin')).body.people[0].to, null);
  await q(`UPDATE users SET name = 'Zoë Second' WHERE id = $1`, [P.second]);
});

test('a name that is nobody here, or more than one person, is told with its line until someone answers it', async () => {
  await q(`UPDATE users SET name = 'Ada Admin' WHERE id = $1`, [P.second]);
  try {
    const csv = 'Title,Assignee,Other assignees\nA,Sam Lee,"Mo Member, Kim Poe"\nB,Ada Admin,\nC,Mo Member,\nD,,Rob Agent';
    const open = await check(P.member, csv);
    assert.deepEqual(open.body.problems, [
      { line: 2, title: 'A', left_out: false, messages: ['“Sam Lee” isn’t someone you can assign here. The task comes in without them.', '“Kim Poe” isn’t someone you can assign here. The task comes in without them.'] },
      { line: 3, title: 'B', left_out: false, messages: ['More than one person here is called “Ada Admin”. The task comes in without them.'] },
      { line: 5, title: 'D', left_out: false, messages: ['“Rob Agent” isn’t someone you can assign here. The task comes in without them.'] },
    ]);
    const answered = await check(P.member, csv, { project_id: project, people: [{ value: 'Sam Lee', to: null }, { value: 'Kim Poe', to: P.owner }, { value: 'Ada Admin', to: P.admin }] });
    assert.deepEqual(answered.body.problems.map((p: any) => p.line), [5]);
    // Deft's own export goes to the check at once.
    const own = await check(P.member, `${OWN_EXPORT_HEADERS.join(',')}\nX-1,Old,,Done,P1,Sam Lee,,,,,,,,,,`);
    assert.deepEqual([own.body.own_export, own.body.missing, own.body.problems.map((p: any) => p.line)], [true, [], [2]]);
    assert.match(own.body.problems[0].messages[0], /“Sam Lee”/);
  } finally {
    await q(`UPDATE users SET name = 'Zoë Second' WHERE id = $1`, [P.second]);
  }
});

test('a task takes 20 labels and 20 other people, and the rest are named', async () => {
  const crowd = Array.from({ length: 23 }, (_, i) => ({ id: id(), name: `Crowd ${String.fromCharCode(65 + i)}` }));
  for (const one of crowd) {
    await q(`INSERT INTO users (id, email, name) VALUES ($1, $2, $3)`, [one.id, `${one.id}@test.local`, one.name]);
    await q(`INSERT INTO org_members (id, org_id, user_id, role) VALUES (gen_random_uuid()::text, $1, $2, 'member')`, [org, one.id]);
  }
  try {
    const csv = `Title,Labels,Assignee,Other assignees\nMany,"${Array.from({ length: 22 }, (_, i) => `L${i + 1}`).join(',')}",Mo Member,"${crowd.map((one) => one.name).join(',')}"\nFew,L1,,`;
    const { body } = await check(P.member, csv);
    assert.deepEqual(body.problems.map((p: any) => [p.line, p.messages]), [[2, ['A task takes up to 20 other assignees. Left out: Crowd U, Crowd V, Crowd W.', 'A task takes up to 20 labels. Left out: L21, L22.']]]);
    assert.equal(body.counts.new_labels, 20);
    assert.equal((await bring(P.member, csv)).status, 201);
    const [many] = await live();
    assert.equal((await q(`SELECT count(*)::int n FROM task_labels WHERE task_id = $1`, [many.id]))[0].n, 20);
    assert.equal((await q(`SELECT count(*)::int n FROM task_assignees WHERE task_id = $1`, [many.id]))[0].n, 20);
    assert.equal((await q(`SELECT count(*)::int n FROM notifications WHERE org_id = $1`, [org]))[0].n, 20);
  } finally {
    await clear();
    const ids = [crowd.map((one) => one.id)];
    await q(`DELETE FROM org_members WHERE user_id = ANY($1::text[])`, ids);
    await q(`DELETE FROM users WHERE id = ANY($1::text[])`, ids);
  }
});

test('who may add tasks is asked before the file is read, for a check and for an import', async () => {
  const broken = 'Title\n"never closed';
  for (const options of [{ project_id: project }, { new_project: { name: 'Mine', prefix: 'GUE' } }]) {
    const status = 'project_id' in options ? 404 : 403;
    assert.equal((await check(P.guest, broken, options)).status, status);
    assert.equal((await send(P.guest, broken, options, 'a'.repeat(64))).status, status);
  }
  assert.equal((await send(P.member, broken, { project_id: project }, 'a'.repeat(64))).body.code, 'FILE_UNREADABLE');
});

test('checks and imports share the upload limit; the list and an undo do not count', async () => {
  const app = new Hono();
  registerUploadLimits(app);
  app.all('*', (ctx) => ctx.text('ok'));
  const call = async (path: string, method = 'POST') => (await app.fetch(new Request(`http://test${path}`, { method }), { incoming: { socket: { remoteAddress: '192.0.2.77' } } }));
  const limited = async (path: string, method?: string) => (await call(path, method)).headers.has('ratelimit');
  assert.deepEqual([await limited('/api/task-imports'), await limited('/api/task-imports/check')], [true, true]);
  assert.deepEqual([await limited('/api/task-imports', 'GET'), await limited('/api/task-imports/x/undo')], [false, false]);
});

test('an unknown status has to be chosen, and an unclear date asked for', async () => {
  const csv = 'Title,Status,Due date\nA,Waiting,03/04/2026\nB,,\nC,Done,';
  const open = await check(P.member, csv);
  assert.deepEqual(open.body.missing, ['statuses', 'dates']);
  assert.deepEqual(open.body.statuses, [{ value: 'Waiting', count: 1, to: null }, { value: '', count: 1, to: 'backlog' }, { value: 'Done', count: 1, to: 'done' }]);
  assert.equal(open.body.dates.ask, '03/04/2026');
  assert.deepEqual((await send(P.member, csv, { project_id: project }, open.body.digest)).body.code, 'IMPORT_NOT_READY');
  assert.equal(await total(), 0);
  const made = await bring(P.member, csv, { project_id: project, statuses: [{ value: 'Waiting', to: 'in_review' }, { value: 'Done', to: 'cancelled' }], date_order: 'dmy' });
  assert.equal(made.status, 201);
  assert.deepEqual((await live()).map((t) => t.status), ['in_review', 'backlog', 'cancelled']);
  assert.equal((await q(`SELECT due_date::text d FROM tasks WHERE title = 'A' AND org_id = $1`, [org]))[0].d, '2026-04-03 00:00:00');
  const untitled = await check(P.member, 'Foo,Bar\n1,2');
  assert.deepEqual([untitled.body.missing, untitled.body.counts.tasks], [['title'], 0]);
  assert.equal((await check(P.member, 'Foo,Bar\n1,2', { project_id: project, columns: ['description', 'title'] })).body.preview[0].title, '2');
  for (const columns of [['title'], ['title', 'title'], ['title', 'nope']]) assert.equal((await check(P.member, 'Foo,Bar\n1,2', { project_id: project, columns })).status, 400);
});

test('every row with a problem is named with its line, and only what is wrong is left out', async () => {
  const csv = ['Key,Title,Due date,Parent key', '1,"Two\nlines",2026-01-01,', '2,,2026-01-01,', '3,Bad date,soon,', '4,Lost,,99', '5,Child,,1', '6,Grandchild,,5', '7,Self,,7', '8,Ring a,,9', '9,Ring b,,8', '10,Orphan,,2'].join('\n');
  const { body } = await check(P.member, csv);
  assert.deepEqual(body.problems.map((p: any) => [p.line, p.left_out]), [[4, true], [5, false], [6, false], [8, false], [9, false], [10, false], [11, false], [12, false]]);
  assert.equal(body.preview[0].title, 'Two lines');
  assert.match(body.problems[1].messages[0], /“soon” is not a date/);
  assert.equal(body.preview.find((t: any) => t.title === 'Grandchild').parent, 'Two lines');
  assert.deepEqual(body.preview.filter((t: any) => ['Lost', 'Self', 'Ring a', 'Ring b', 'Orphan'].includes(t.title)).map((t: any) => t.parent), Array(5).fill(null));
  assert.equal((await bring(P.member, csv)).body.import.task_count, 9);
  assert.equal((await q(`SELECT count(*)::int n FROM tasks c JOIN tasks p ON p.id = c.parent_task_id WHERE c.org_id = $1 AND p.parent_task_id IS NOT NULL`, [org]))[0].n, 0);
});

test('when the top of three levels is skipped, the lowest goes under the one between them', async () => {
  await q(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by) VALUES ($1, $2, $3, 1, 'Top', $4)`, [id(), org, project, P.owner]);
  const { body } = await check(P.member, 'Key,Title,Parent key\n1,Top,\n2,Middle,1\n3,Low,2');
  assert.deepEqual(body.preview.map((t: any) => [t.title, t.parent]), [['Middle', null], ['Low', 'Middle']]);
  assert.deepEqual(body.problems.map((p: any) => p.line), [3]);
});

test('labels: too many new ones are refused, and imports at the same time make each once', async () => {
  const many = await check(P.member, `Title,Labels\n${Array.from({ length: 501 }, (_, i) => `T${i},L${i}`).join('\n')}`);
  assert.deepEqual([many.status, many.body.code], [400, 'TOO_MANY_LABELS']);
  const csvs = [[project, 'Title,Labels\nA,Same'], [seenProject, 'Title,Labels\nB,Same'], [guestProject, 'Title,Labels\nC,same']] as const;
  const digests = await Promise.all(csvs.map(async ([where, csv]) => (await check(P.member, csv, { project_id: where })).body.digest));
  const made = await Promise.all(csvs.map(([where, csv], at) => send(P.member, csv, { project_id: where }, digests[at])));
  // The ones that came later find the label there, which is what they would have shown had they been checked now.
  assert.deepEqual(made.map((r) => r.status), [201, 201, 201], JSON.stringify(made.map((r) => r.body)));
  assert.equal((await q(`SELECT count(*)::int n FROM labels WHERE org_id = $1`, [org]))[0].n, 1);
  assert.equal((await q(`SELECT count(*)::int n FROM task_labels l JOIN tasks t ON t.id = l.task_id WHERE t.org_id = $1`, [org]))[0].n, 3);
});

test('a title that is there already is skipped unless chosen; a hidden one is never told', async () => {
  await q(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by) VALUES ($1, $2, $3, 1, 'Write  Brief', $4)`, [id(), org, project, P.owner]);
  await q(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, metadata) VALUES ($1, $2, $3, 2, 'Secret', $4, '{"visibility":"restricted"}')`, [id(), org, project, P.owner]);
  const csv = 'Title\nwrite brief\nSecret\nNew';
  const first = await check(P.member, csv);
  assert.deepEqual(first.body.existing, [{ line: 2, title: 'write brief' }]);
  assert.equal(first.body.counts.tasks, 2);
  assert.equal((await check(P.member, csv, { project_id: project, skip_existing: false })).body.counts.tasks, 3);
  assert.equal((await check(P.owner, csv)).body.counts.tasks, 1);
  await q(`UPDATE tasks SET is_deleted = true WHERE org_id = $1`, [org]);
  assert.equal((await check(P.member, csv)).body.counts.tasks, 3);
});

test('sent twice, at once or after a lost answer, it is imported once', async () => {
  const csv = 'Title,Assignee\nA,Zoë Second\nB,Zoë Second';
  const { digest } = (await check(P.member, csv)).body;
  const key = id();
  const both = await Promise.all([1, 2, 3].map(() => send(P.member, csv, { project_id: project }, digest, key)));
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 200, 201]);
  assert.equal(new Set(both.map((r) => r.body.import.id)).size, 1);
  assert.equal((await send(P.member, csv, { project_id: project }, digest, key)).status, 200);
  assert.equal((await live()).length, 2);
  assert.equal((await q(`SELECT count(*)::int n FROM notifications WHERE org_id = $1`, [org]))[0].n, 1);
  assert.equal((await send(P.member, `${csv}\nC,`, { project_id: project }, digest, key)).body.code, 'IDEMPOTENCY_CONFLICT');
  // Another key for the same check: the titles are there now, so it is no longer what was checked.
  assert.deepEqual([(await send(P.member, csv, { project_id: project }, digest)).body.code, (await live()).length], ['IMPORT_CHANGED', 2]);
  // Someone else's key is not this person's import.
  assert.equal((await send(P.second, csv, { project_id: project }, digest, key)).body.code, 'IMPORT_CHANGED');
  for (const [d, headers] of [[digest, {}], ['nope', { 'Idempotency-Key': id() }]] as Array<[string, Record<string, string>]>) {
    assert.equal((await as(P.member).request('/api/task-imports', { method: 'POST', body: form(csv, { project_id: project }, d), headers })).status, 400);
  }
});

test('all or nothing: a failure at the last step leaves no task, label, project or number behind', async () => {
  await q(`CREATE OR REPLACE FUNCTION imports_test_stop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action = 'tasks_imported' THEN RAISE EXCEPTION 'stop'; END IF; RETURN NEW; END $$`);
  await q(`CREATE TRIGGER imports_test_stop BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION imports_test_stop()`);
  try {
    const made = await bring(P.member, 'Title,Labels\nA,Fresh', { new_project: { name: 'Halfway', prefix: 'HLF' } });
    assert.deepEqual([made.status, made.body.code], [500, 'INTERNAL_ERROR']);
  } finally {
    await q(`DROP TRIGGER imports_test_stop ON audit_log`);
    await q(`DROP FUNCTION imports_test_stop()`);
  }
  assert.equal(await total(), 0);
  assert.equal((await q(`SELECT (SELECT count(*) FROM labels WHERE org_id = $1)::int + (SELECT count(*) FROM projects WHERE org_id = $1 AND prefix = 'HLF')::int + (SELECT count(*) FROM native_create_requests WHERE org_id = $1)::int n`, [org]))[0].n, 0);
});

test('a new project is made with the import, and its prefix has to be free', async () => {
  const options = { new_project: { name: 'Fresh', prefix: 'fre' } };
  const made = await bring(P.member, 'Title\nA', options);
  assert.equal(made.status, 201);
  assert.equal(made.body.import.project.prefix, 'FRE');
  assert.deepEqual((await live(made.body.import.project.id)).map((t) => t.number), [1]);
  assert.equal((await check(P.member, 'Title\nA', options)).body.code, 'PREFIX_EXISTS');
  assert.equal((await check(P.member, 'Title\nA', { ...options, project_id: project })).status, 400);
  await q(`DELETE FROM task_imports WHERE org_id = $1`, [org]);
  await clear();
  await q(`DELETE FROM projects WHERE prefix = 'FRE' AND org_id = $1`, [org]);
});

test('the name of a new project is trimmed and at most 120 characters, its prefix two to six letters or digits', async () => {
  const made = (name: string, prefix: string) => check(P.member, 'Title\nA', { new_project: { name, prefix } });
  for (const [name, prefix] of [['   ', 'ABC'], ['x'.repeat(121), 'ABC'], ['A', 'A'], ['A', 'A-B'], ['A', 'ABCDEFG'], ['A', ' A '], ['A', 'ДОМ']] as const) {
    const refused = await made(name, prefix);
    assert.deepEqual([refused.status, refused.body.code], [400, 'VALIDATION_ERROR'], `${name.slice(0, 5)} ${prefix}`);
  }
  assert.equal((await made(` ${'x'.repeat(120)} `, ' q4 ')).status, 200);
  const done = await bring(P.member, 'Title\nA', { new_project: { name: '  Trimmed  ', prefix: ' tr1 ' } });
  assert.deepEqual([done.body.import.project.name, done.body.import.project.prefix], ['Trimmed', 'TR1']);
  await clear();
  await q(`DELETE FROM projects WHERE prefix = 'TR1' AND org_id = $1`, [org]);
});

test('no notice for an import that did not happen, and the same answer again sends none', async () => {
  const csv = 'Title,Assignee\nA,Zoë Second';
  await q(`CREATE OR REPLACE FUNCTION imports_test_stop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action = 'tasks_imported' THEN RAISE EXCEPTION 'stop'; END IF; RETURN NEW; END $$`);
  await q(`CREATE TRIGGER imports_test_stop BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION imports_test_stop()`);
  try { assert.equal((await bring(P.member, csv)).status, 500); } finally {
    await q(`DROP TRIGGER imports_test_stop ON audit_log`);
    await q(`DROP FUNCTION imports_test_stop()`);
  }
  assert.equal((await q(`SELECT count(*)::int n FROM notifications WHERE org_id = $1`, [org]))[0].n, 0);
  // Notices that cannot be written leave the import as it is.
  await q(`CREATE OR REPLACE FUNCTION imports_test_quiet() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.metadata ? 'import_id' THEN RAISE EXCEPTION 'quiet'; END IF; RETURN NEW; END $$`);
  await q(`CREATE TRIGGER imports_test_quiet BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION imports_test_quiet()`);
  try { assert.equal((await bring(P.member, csv)).status, 201); } finally {
    await q(`DROP TRIGGER imports_test_quiet ON notifications`);
    await q(`DROP FUNCTION imports_test_quiet()`);
  }
  assert.equal((await live()).length, 1);
});

test('one notice for each person, none for the importer, and no work for rules, agents or jobs', async () => {
  const csv = 'Title,Assignee,Other assignees\nA,Zoë Second,Olive Owner\nB,Zoë Second,Mo Member\nC,Mo Member,Zoë Second';
  await bring(P.member, csv);
  const told = await q(`SELECT user_id, title, body, link FROM notifications WHERE org_id = $1 ORDER BY title`, [org]);
  assert.equal(told.length, 2);
  const first = (await live())[0];
  assert.deepEqual(told.find((n) => n.user_id === P.second), { user_id: P.second, title: 'Mo Member assigned you 3 tasks', body: 'Imported into Launch', link: '/tasks?view=my' });
  assert.deepEqual(told.find((n) => n.user_id === P.owner), { user_id: P.owner, title: `Mo Member assigned you IMA-${first.number}`, body: 'A', link: `/tasks?task=IMA-${first.number}` });
  assert.equal((await q(`SELECT count(*)::int n FROM agent_actions WHERE org_id = $1`, [org]))[0].n, 0);
  assert.deepEqual((await q(`SELECT name FROM job_queue WHERE org_id = $1`, [org]).catch(() => [])).map((j) => j.name).filter((n) => /duplicate|workflow|agent|mention/.test(n)), []);
});

test('text of the file stays text: no markup, no formula and no mention', async () => {
  const token = `[[deft:person:${P.second}]]`;
  const csv = `Title,Description,Labels\n"<img src=x onerror=alert(1)> ${token}","<p>Hi <b>all</b></p>\n<script>alert(1)</script> ${token} <@${P.second}|Zoë> @Zoë",<b>\n'=1+1,,`;
  await bring(P.member, csv);
  const [task, formula] = await live();
  assert.equal(task.title.replace('\u2060', ''), `<img src=x onerror=alert(1)> ${token}`);
  assert.ok(!task.title.includes('[[deft:'));
  assert.ok(!task.description.includes('[[deft:') && !/<(?!\/?p>|br>)/.test(task.description), task.description);
  assert.match(task.description, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.equal(formula.title, "'=1+1");
  assert.equal((await q(`SELECT count(*)::int n FROM notifications WHERE org_id = $1`, [org]))[0].n, 0);
  assert.equal((await q(`SELECT count(*)::int n FROM native_mention_deliveries WHERE org_id = $1`, [org]).catch(() => [{ n: 0 }]))[0].n, 0);
});

test('open boards hear once of an import and once of its undo; a guest hears only of tasks they may see', async () => {
  const server = createServer();
  const sockets = setupSocket(server, {
    verifyAccess: async (token: string) => ({ id: token, org_id: org, email: 'x@test.local', sid: `sid-${token}`, exp: Math.floor(Date.now() / 1000) + 600 }) as never,
    recordLastSeen: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const heard: Record<string, Array<[string, any]>> = {};
  const clients = [];
  try {
    for (const who of [P.second, P.guest]) {
      const client = connectSocket(`http://127.0.0.1:${(server.address() as { port: number }).port}`, { auth: { token: who }, transports: ['websocket'], reconnection: false });
      clients.push(client);
      heard[who] = [];
      client.onAny((event: string, data: unknown) => { if (event.startsWith('task:')) heard[who]!.push([event, data]); });
      await new Promise((resolve, reject) => { client.once('presence:init', resolve); client.once('connect_error', reject); });
    }
    const done = (await bring(P.member, 'Title,Assignee\nA,Zoë Second\nB,Gus Guest\nC,')).body.import;
    await undo(P.member, done.id);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const ids = (await q(`SELECT id, title FROM tasks WHERE project_id = $1 ORDER BY number`, [project]));
    const all = { task_ids: ids.map((t) => t.id), project_id: project };
    assert.deepEqual(heard[P.second], [['task:created', all], ['task:deleted', { ...all, task_ids: heard[P.second]![1]![1].task_ids }]]);
    assert.deepEqual([...heard[P.second]![1]![1].task_ids].sort(), [...all.task_ids].sort());
    const theirs = { task_ids: [ids.find((t) => t.title === 'B')!.id], project_id: project };
    assert.deepEqual(heard[P.guest], [['task:created', theirs], ['task:deleted', theirs]]);
  } finally {
    for (const client of clients) client.close();
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
  }
});

test('undo: the importer, owners and admins, for a day, once', async () => {
  const done = (await bring(P.member, 'Title,Assignee\nA,Zoë Second\nB,')).body.import;
  const listed = async (who: string, where = org) => ((await (await as(who, where).request('/api/task-imports')).json()) as any).imports?.map((i: any) => [i.id, i.importer]);
  assert.deepEqual(await listed(P.member), [[done.id, null]]);
  assert.deepEqual(await listed(P.owner), [[done.id, 'Mo Member']]);
  assert.deepEqual([await listed(P.second), await listed(P.guest), await listed(P.outsider, otherOrg), await listed(P.left)], [[], [], [], undefined]);
  for (const [who, where, status] of [[P.second, org, 404], [P.guest, org, 404], [P.left, org, 403], [P.outsider, otherOrg, 404], [P.outsider, org, 403]] as const) {
    assert.equal((await undo(who, done.id, where)).status, status);
  }
  assert.equal((await live()).length, 2);
  const both = await Promise.all([undo(P.admin, done.id), undo(P.member, done.id)]);
  assert.deepEqual(both.map((r) => [r.status, r.body.import.undone]), Array(2).fill([200, { removed: 2, kept: 0, kept_tasks: [] }]));
  assert.equal((await live()).length, 0);
  assert.equal((await q(`SELECT count(*)::int n FROM task_activity WHERE org_id = $1 AND action = 'deleted'`, [org]))[0].n, 2);
  assert.equal((await q(`SELECT is_read FROM notifications WHERE org_id = $1`, [org]))[0].is_read, true);
  assert.deepEqual(await listed(P.member), []);

  const old = (await bring(P.member, 'Title\nC')).body.import;
  await q(`UPDATE tasks SET updated_at = updated_at - interval '25 hours' WHERE org_id = $1`, [org]);
  await q(`UPDATE task_imports SET imported_at = imported_at - interval '25 hours' WHERE id = $1`, [old.id]);
  assert.deepEqual([(await undo(P.owner, old.id)).body.code, (await listed(P.owner))], ['UNDO_EXPIRED', []]);
  const events = ((await (await as(P.owner).request('/api/audit?entity_type=task_import')).json()) as any);
  const rows = events as any[];
  assert.deepEqual(rows.map((e) => e.action).sort(), ['task_import_undone', 'tasks_imported', 'tasks_imported']);
  assert.equal(rows.find((e) => e.action === 'task_import_undone').after_state.removed_count, 2);
});

test('undo keeps every task that somebody changed, however they did, and counts it', async () => {
  const names = ['Title edit', 'Comment', 'Label off', 'Label on', 'Person off', 'Person on', 'Reaction', 'New subtask', 'Link', 'Parent', 'Child', 'Deleted', 'Left alone', 'Quiet parent', 'Quiet child'];
  const csv = `Title,Labels,Other assignees,Parent key\n${names.map((n) => `${n},${n === 'Label off' ? 'Gone' : ''},${n === 'Person off' ? 'Olive Owner' : ''},${n === 'Child' ? 'Parent' : n === 'Quiet child' ? 'Quiet parent' : ''}`).join('\n')}`;
  const done = (await bring(P.member, csv)).body.import;
  const T = Object.fromEntries((await live()).map((t) => [t.title, t.id]));
  const app = as(P.second);
  const call = async (method: string, path: string, body?: unknown) => { const r = await app.request(`/api/tasks/${path}`, { method, body: body ? JSON.stringify(body) : undefined }); assert.ok(r.ok, `${method} ${path} ${r.status} ${await r.text()}`); };
  const label = id();
  await q(`INSERT INTO labels (id, org_id, name, color) VALUES ($1, $2, 'Later', '#000000')`, [label, org]);
  const [gone] = await q(`SELECT label_id FROM task_labels WHERE task_id = $1`, [T['Label off']]);
  await call('PATCH', T['Title edit'], { title: 'Edited' });
  await call('POST', `${T.Comment}/comments`, { content: 'hello' });
  await call('DELETE', `${T['Label off']}/labels/${gone.label_id}`);
  await call('POST', `${T['Label on']}/labels`, { label_id: label });
  await call('DELETE', `${T['Person off']}/assignees/${P.owner}`);
  await call('POST', `${T['Person on']}/assignees`, { user_id: P.owner });
  await call('POST', `${T.Reaction}/reactions`, { emoji: '👍' });
  await call('POST', `project/${project}`, { title: 'Under', parent_task_id: T['New subtask'] });
  await call('POST', `${T.Link}/dependencies`, { target_task_id: T['Label on'], type: 'relates_to' });
  await call('PATCH', T.Child, { status: 'todo' });
  assert.ok((await as(P.member).request(`/api/tasks/${T.Deleted}`, { method: 'DELETE' })).ok);
  const undone = await undo(P.member, done.id);
  assert.equal(undone.status, 200, JSON.stringify(undone.body));
  assert.deepEqual((await live()).map((t) => t.title).sort(), ['Child', 'Comment', 'Edited', 'Label off', 'Label on', 'Link', 'New subtask', 'Parent', 'Person off', 'Person on', 'Reaction', 'Under']);
  assert.deepEqual([undone.body.import.undone.removed, undone.body.import.undone.kept], [3, 11]);
  assert.equal(undone.body.import.undone.kept_tasks.length, 11);
});

test('undo keeps a task that somebody watches, links, tags, records on or names, and only inside the workspace', async () => {
  const names = ['Watched', 'Linked to', 'Linked from', 'Tagged', 'Clip', 'Related to', 'Related from', 'Named', 'Cited', 'Signed', 'Sent on', 'Elsewhere', 'Alone'];
  const done = (await bring(P.member, `Title\n${names.join('\n')}`)).body.import;
  const T = Object.fromEntries((await live()).map((t) => [t.title, t.id]));
  assert.ok((await as(P.second).request(`/api/tasks/${T.Watched}/watch`, { method: 'POST' })).ok);
  const edge = (where: string, from: [string, string], to: [string, string]) => q(`INSERT INTO cross_references (id, org_id, source_type, source_id, target_type, target_id, created_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7)`, [id(), where, ...from, ...to, P.owner]);
  await edge(org, ['message', id()], ['task', T['Linked to']]);
  await edge(org, ['task', T['Linked from']], ['decision', id()]);
  await edge(otherOrg, ['message', id()], ['task', T.Elsewhere]);
  const tagId = id();
  await q(`INSERT INTO tags (id, org_id, name) VALUES ($1, $2, 'later')`, [tagId, org]);
  await q(`INSERT INTO entity_tags (id, org_id, tag_id, entity_type, entity_id) VALUES ($1, $2, $3, 'task', $4)`, [id(), org, tagId, T.Tagged]);
  await q(`INSERT INTO clips (id, org_id, context_type, context_id, created_by, file_key) VALUES ($1, $2, 'task', $3, $4, 'k')`, [id(), org, T.Clip, P.owner]);
  const relation = async (source: string, target: string) => {
    const set = id();
    await q(`INSERT INTO resource_relation_sets (id, org_id, source_provider_kind, source_provider_instance_id, source_resource_type, source_resource_id, relation_key, updated_by_actor_type, updated_by_actor_id)
      VALUES ($1, $2, 'core', 'tasks', 'task', $3, 'about', 'human', $4)`, [set, org, source, P.owner]);
    await q(`INSERT INTO resource_relation_edges (id, org_id, relation_set_id, target_provider_kind, target_provider_instance_id, target_resource_type, target_resource_id, position, created_by_actor_type, created_by_actor_id)
      VALUES ($1, $2, $3, 'core', 'tasks', 'task', $4, 0, 'human', $5)`, [id(), org, set, target, P.owner]);
  };
  await relation(T['Related from'], T['Related to']);
  await q(`INSERT INTO native_reference_states (id, org_id, source_kind, source_id, content_hash, current_refs) VALUES ($1, $2, 'message', $3, 'h', $4)`,
    [id(), org, id(), JSON.stringify([{ schema_version: '1', resource_type: 'task', resource_id: T.Named, provider: { kind: 'core', provider_instance_id: 'tasks' } }])]);
  const page = id();
  await q(`INSERT INTO wiki_pages (id, org_id, title, slug, content, type) VALUES ($1, $2, 'Page', $3, '', 'concept')`, [page, org, `p-${tag}`]);
  await q(`INSERT INTO wiki_citations (id, org_id, page_id, source_type, source_id) VALUES ($1, $2, $3, 'task', $4)`, [id(), org, page, T.Cited]);
  await q(`INSERT INTO task_sign_offs (id, org_id, task_id, asked_by, person_id, version) VALUES ($1, $2, $3, $4, $4, 'v')`, [id(), org, T.Signed, P.owner]);
  const rule = id();
  await q(`INSERT INTO workflow_rules (id, org_id, name, trigger_type, trigger_config, action_type, action_config, created_by) VALUES ($1, $2, 'Tell', 'task.assigned', '{}', 'send_to_address', '{}', $3)`, [rule, org, P.owner]);
  await q(`INSERT INTO workflow_web_sends (id, org_id, rule_id, task_id, event_id, kind, event_at) VALUES ($1, $2, $3, $4, 'e', 'task.assigned', now())`, [id(), org, rule, T['Sent on']]);
  try {
    const undone = await undo(P.member, done.id);
    assert.deepEqual([undone.body.import.undone.removed, undone.body.import.undone.kept], [2, 11]);
    assert.deepEqual(undone.body.import.undone.kept_tasks.map((t: { title: string }) => t.title), names.slice(0, 11));
    assert.deepEqual((await live()).map((t) => t.title), names.slice(0, 11));
  } finally {
    for (const table of ['resource_relation_edges', 'resource_relation_sets', 'native_reference_states', 'entity_tags', 'tags', 'clips', 'cross_references', 'wiki_citations', 'wiki_pages', 'task_sign_offs', 'workflow_rules']) await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [[org, otherOrg]]);
    await q(`DELETE FROM task_watchers WHERE task_id = ANY($1::text[])`, [Object.values(T)]);
  }
});

test('an undo that keeps some tasks clears the notices of the removed ones, and leaves those of the kept ones', async () => {
  const done = (await bring(P.member, 'Title,Assignee\nA,Zoë Second\nB,Olive Owner\nC,Ada Admin\nD,Ada Admin')).body.import;
  const T = Object.fromEntries((await live()).map((t) => [t.title, t.id]));
  const other = id();
  await q(`INSERT INTO notifications (id, org_id, user_id, type, title, metadata) VALUES ($1, $2, $3, 'task_updated', 'Moved', $4)`, [other, org, P.guest, JSON.stringify({ task_id: T.A })]);
  for (const title of ['B', 'C']) assert.ok((await as(P.second).request(`/api/tasks/${T[title]}/comments`, { method: 'POST', body: JSON.stringify({ content: 'mine' }) })).ok);
  await q(`DELETE FROM notifications WHERE org_id = $1 AND metadata->>'import_id' IS NULL AND id <> $2`, [org, other]);
  const undone = await undo(P.member, done.id);
  assert.deepEqual([undone.body.import.undone.removed, undone.body.import.undone.kept], [2, 2]);
  assert.deepEqual(undone.body.import.undone.kept_tasks.map((t: { title: string }) => t.title), ['B', 'C']);
  const read = Object.fromEntries((await q(`SELECT user_id, is_read FROM notifications WHERE org_id = $1`, [org])).map((n) => [n.user_id, n.is_read]));
  assert.deepEqual(read, { [P.second]: true, [P.owner]: false, [P.admin]: false, [P.guest]: true });
  const items = Object.fromEntries((await q(`SELECT i.user_id, i.state FROM attention_items i WHERE i.org_id = $1 AND i.kind = 'task_assigned'`, [org])).map((i) => [i.user_id, i.state]));
  assert.deepEqual(items, { [P.second]: 'resolved', [P.owner]: 'open_unseen', [P.admin]: 'open_unseen' });
});

test('a thousand rows, and the limits of a file', async () => {
  const csv = `Key,Title,Description,Labels,Assignee,Parent key\n${Array.from({ length: 1000 }, (_, i) => `K-${i},Task ${i},"${'text '.repeat(40)}","L${i % 30},M",Zoë Second,${i % 10 ? `K-${i - (i % 10)}` : ''}`).join('\n')}`;
  const started = Date.now();
  const made = await bring(P.member, csv);
  assert.equal(made.body.import.task_count, 1000);
  assert.ok(Date.now() - started < 15_000);
  assert.deepEqual((await undo(P.member, made.body.import.id)).body.import.undone, { removed: 1000, kept: 0, kept_tasks: [] });
  assert.equal((await check(P.member, `${csv}\nK-x,One more,,,,`)).body.code, 'FILE_TOO_LONG');
  const large = await check(P.member, `Title\n${'x'.repeat(5 * 1024 * 1024)}`);
  assert.deepEqual([large.status, large.body.code], [413, 'FILE_TOO_LARGE']);
  const huge = await check(P.member, `Title\n${'x'.repeat(8 * 1024 * 1024)}`);
  assert.deepEqual([huge.status, huge.body.code], [413, 'FILE_TOO_LARGE']);
});

test('the tasks of a file keep its order after a task whose place is very large', async () => {
  await q(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, sort_order) VALUES ($1, $2, $3, 7, 'Older', $4, 16777216)`, [id(), org, project, P.owner]);
  const checked = await check(P.member, FULL);
  assert.equal((await send(P.member, FULL, { project_id: project }, checked.body.digest)).status, 201);
  const rows = await q(`SELECT title, sort_order FROM tasks WHERE project_id = $1 ORDER BY sort_order, number`, [project]);
  assert.deepEqual(rows.map((row) => row.title), ['Older', 'Plan', 'Draft', 'Ship']);
  assert.equal(new Set(rows.map((row) => row.sort_order)).size, 4);
});

test('undo does not keep an imported task for a deleted subtask', async () => {
  const done = (await bring(P.member, 'Title\nParent')).body.import;
  const [parentTask] = await live();
  await q(
    `INSERT INTO tasks (id, org_id, project_id, number, title, created_by, parent_task_id, is_deleted)
     VALUES ($1, $2, $3, 99, 'Gone child', $4, $5, true)`,
    [id(), org, project, P.second, parentTask.id],
  );
  const undone = await undo(P.member, done.id);
  assert.equal(undone.status, 200, JSON.stringify(undone.body));
  assert.deepEqual(undone.body.import.undone, { removed: 1, kept: 0, kept_tasks: [] });
  assert.deepEqual(await live(), []);
});

test('undo does not keep an imported task for a subtask of another workspace', async () => {
  const done = (await bring(P.member, 'Title\nParent')).body.import;
  const [parentTask] = await live();
  await q(
    `INSERT INTO tasks (id, org_id, project_id, number, title, created_by, parent_task_id, is_deleted)
     VALUES ($1, $2, $3, 99, 'Foreign child', $4, $5, false)`,
    [id(), otherOrg, otherProject, P.outsider, parentTask.id],
  );
  const undone = await undo(P.member, done.id);
  assert.equal(undone.status, 200, JSON.stringify(undone.body));
  assert.deepEqual(undone.body.import.undone, { removed: 1, kept: 0, kept_tasks: [] });
  assert.deepEqual(await live(), []);
});

test('undo keeps tasks linked via the wiki-links route or legacy workspace links, ignores other workspaces, and serializes with linking', async () => {
  const names = ['Via route', 'Old live', 'Old deleted', 'Other org stamped', 'Other org null', 'Untouched'];
  const done = (await bring(P.member, `Title\n${names.join('\n')}`)).body.import;
  const T = Object.fromEntries((await live()).map((t) => [t.title, t.id]));
  const ownPage = id(), deletedOwnPage = id(), foreignPage = id();
  const ownSlug = `own-${tag}-${id().slice(0, 6)}`;
  const deletedSlug = `del-${tag}-${id().slice(0, 6)}`;
  const foreignSlug = `for-${tag}-${id().slice(0, 6)}`;
  await q(
    `INSERT INTO wiki_pages (id, org_id, scope, title, slug, content, type, is_deleted) VALUES
      ($1, $4, 'org', 'Own', $6, '', 'concept', false),
      ($2, $4, 'org', 'Deleted Own', $7, '', 'concept', true),
      ($3, $5, 'org', 'Foreign', $8, '', 'concept', false)`,
    [ownPage, deletedOwnPage, foreignPage, org, otherOrg, ownSlug, deletedSlug, foreignSlug],
  );
  try {
    // Real wiki-links route stamps org_id and keeps the task on undo.
    const linked = await as(P.member).request(`/api/tasks/${T['Via route']}/wiki-links`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slug: ownSlug }),
    });
    assert.equal(linked.status, 200, await linked.text());
    const [stamped] = await q(`SELECT org_id FROM wiki_citations WHERE source_type = 'task' AND source_id = $1 AND page_id = $2`, [T['Via route'], ownPage]);
    assert.equal(stamped?.org_id, org);

    // Older rows without org_id count when their page belongs to this workspace (even if deleted), never for another workspace.
    await q(`INSERT INTO wiki_citations (id, org_id, page_id, source_type, source_id) VALUES ($1, NULL, $2, 'task', $3)`, [id(), ownPage, T['Old live']]);
    await q(`INSERT INTO wiki_citations (id, org_id, page_id, source_type, source_id) VALUES ($1, NULL, $2, 'task', $3)`, [id(), deletedOwnPage, T['Old deleted']]);
    await q(`INSERT INTO wiki_citations (id, org_id, page_id, source_type, source_id) VALUES ($1, $2, $3, 'task', $4)`, [id(), otherOrg, foreignPage, T['Other org stamped']]);
    await q(`INSERT INTO wiki_citations (id, org_id, page_id, source_type, source_id) VALUES ($1, NULL, $2, 'task', $3)`, [id(), foreignPage, T['Other org null']]);

    const undone = await undo(P.member, done.id);
    assert.equal(undone.status, 200, JSON.stringify(undone.body));
    assert.deepEqual([undone.body.import.undone.removed, undone.body.import.undone.kept], [3, 3]);
    assert.deepEqual((await live()).map((t) => t.title), ['Via route', 'Old live', 'Old deleted']);

    // Deterministic crossing: if a task is held and deleted while wiki-links waits, wiki-links refuses with 404 and leaves no citation.
    const racedImport = (await bring(P.member, 'Title\nHeld task')).body.import;
    const heldTask = (await live()).find((t) => t.title === 'Held task')!;
    const holder = new pg.Client({ connectionString: DATABASE_URL });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      const [{ pid }] = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
      await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE', [heldTask.id]);
      const linking = as(P.member).request(`/api/tasks/${heldTask.id}/wiki-links`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ slug: ownSlug }),
      });
      let blocked = false;
      for (let tries = 0; tries < 100; tries += 1) {
        const [waiter] = await q('SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid]);
        if (waiter.n > 0) { blocked = true; break; }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(blocked, true, 'wiki-links waits on the task row lock');
      await holder.query('UPDATE tasks SET is_deleted = true WHERE id = $1', [heldTask.id]);
      await holder.query('COMMIT');
      const linkRes = await linking;
      assert.equal(linkRes.status, 404);
      assert.deepEqual(await linkRes.json(), { error: 'Task not found', code: 'NOT_FOUND' });
      const orphans = await q(`SELECT id FROM wiki_citations WHERE source_type = 'task' AND source_id = $1`, [heldTask.id]);
      assert.equal(orphans.length, 0);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
    assert.equal((await undo(P.member, racedImport.id)).status, 200);

    // Concurrent link and undo never leave a citation on a deleted task or drop a linked task.
    for (let round = 0; round < 6; round += 1) {
      const imp = (await bring(P.member, `Title\nRace ${round}`)).body.import;
      const task = (await live()).find((t) => t.title === `Race ${round}`)!;
      const doLink = () => as(P.member).request(`/api/tasks/${task.id}/wiki-links`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ slug: ownSlug }),
      });
      const doUndo = () => undo(P.member, imp.id);
      const [linkRes, undoRes] = round % 2 === 0
        ? await Promise.all([doLink(), doUndo()])
        : await Promise.all([new Promise<Response>((r) => setTimeout(() => r(doLink()), 2)), doUndo()]);
      assert.equal(undoRes.status, 200);
      assert.ok([200, 404].includes(linkRes.status), `unexpected link status ${linkRes.status}`);
      const [row] = await q('SELECT is_deleted FROM tasks WHERE id = $1', [task.id]);
      const links = await q(`SELECT id FROM wiki_citations WHERE source_type = 'task' AND source_id = $1`, [task.id]);
      if (linkRes.status === 200) {
        assert.equal(row.is_deleted, false, 'winning link keeps the task');
        assert.equal(links.length, 1);
      } else {
        assert.equal(row.is_deleted, true, 'winning undo removes the task');
        assert.equal(links.length, 0);
      }
    }
  } finally {
    await q(`DELETE FROM wiki_citations WHERE page_id = ANY($1::text[])`, [[ownPage, deletedOwnPage, foreignPage]]);
    await q(`DELETE FROM wiki_pages WHERE id = ANY($1::text[])`, [[ownPage, deletedOwnPage, foreignPage]]);
  }
});

test('undo names kept tasks under the asker rights, repeats identically, handles older imports, and caps at 50', async () => {
  const done = (await bring(P.member, 'Title\nAlpha\nBeta\nSecret\nGone')).body.import;
  const rows = await live();
  const byTitle = Object.fromEntries(rows.map((t) => [t.title, t]));
  for (const title of ['Alpha', 'Beta']) {
    const res = await as(P.second).request(`/api/tasks/${byTitle[title].id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'todo' }),
    });
    assert.equal(res.status, 200);
  }
  await q(
    `UPDATE tasks SET created_by = $1, assignee_id = $1, metadata = '{"visibility":"restricted"}'::jsonb, updated_at = updated_at + interval '1 second' WHERE id = $2`,
    [P.owner, byTitle.Secret.id],
  );

  const expectedVisible = [
    { key: `IMA-${byTitle.Alpha.number}`, title: 'Alpha' },
    { key: `IMA-${byTitle.Beta.number}`, title: 'Beta' },
  ];
  const expectedAll = [...expectedVisible, { key: `IMA-${byTitle.Secret.number}`, title: 'Secret' }];

  const first = await undo(P.member, done.id);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.import.undone, { removed: 1, kept: 3, kept_tasks: expectedVisible });

  // Asking again returns the same answer; an owner who can see the restricted task gets its name too.
  const again = await undo(P.member, done.id);
  assert.deepEqual(again.body.import.undone, { removed: 1, kept: 3, kept_tasks: expectedVisible });
  const asOwner = await undo(P.owner, done.id);
  assert.deepEqual(asOwner.body.import.undone, { removed: 1, kept: 3, kept_tasks: expectedAll });

  // Names are read under the asker's present rights.
  await q(
    `UPDATE tasks SET created_by = $1, assignee_id = $1, metadata = '{"visibility":"restricted"}'::jsonb WHERE id = $2`,
    [P.owner, byTitle.Beta.id],
  );
  const later = await undo(P.member, done.id);
  assert.deepEqual(later.body.import.undone, { removed: 1, kept: 3, kept_tasks: [expectedVisible[0]] });

  // An older undone import without kept marks in made keeps only the number.
  await q(`UPDATE task_imports SET made = (SELECT jsonb_agg(e - 'kept') FROM jsonb_array_elements(made) e) WHERE id = $1`, [done.id]);
  const legacy = await undo(P.owner, done.id);
  assert.deepEqual(legacy.body.import.undone, { removed: 1, kept: 3, kept_tasks: [] });

  // At most 50 kept task names are returned; the full count stays.
  const csv53 = `Title\n${Array.from({ length: 53 }, (_, i) => `Kept ${i + 1}`).join('\n')}`;
  const big = (await bring(P.member, csv53)).body.import;
  await q(`UPDATE tasks SET updated_at = updated_at + interval '1 second' WHERE project_id = $1 AND is_deleted = false`, [project]);
  const bigUndone = await undo(P.member, big.id);
  assert.equal(bigUndone.status, 200);
  assert.equal(bigUndone.body.import.undone.removed, 0);
  assert.equal(bigUndone.body.import.undone.kept, 53);
  assert.equal(bigUndone.body.import.undone.kept_tasks.length, 50);
  assert.equal(bigUndone.body.import.undone.kept_tasks[0].title, 'Kept 1');
  assert.equal(bigUndone.body.import.undone.kept_tasks[49].title, 'Kept 50');
});

test('somebody removed from the workspace while their undo waits is told no title', async () => {
  const done = (await bring(P.member, 'Title\nQuiet harbour')).body.import;
  await q(`UPDATE tasks SET updated_at = updated_at + interval '1 second' WHERE project_id = $1 AND is_deleted = false`, [project]);
  assert.deepEqual((await undo(P.member, done.id)).body.import.undone.kept_tasks.map((t: { title: string }) => t.title), ['Quiet harbour']);
  const holder = new pg.Client({ connectionString: DATABASE_URL });
  await holder.connect();
  try {
    await holder.query('BEGIN');
    const [{ pid }] = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
    await holder.query('SELECT id FROM task_imports WHERE id = $1 FOR UPDATE', [done.id]);
    const asking = undo(P.member, done.id);
    let blocked = false;
    for (let tries = 0; tries < 100 && !blocked; tries += 1) {
      blocked = (await q('SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid]))[0].n > 0;
      if (!blocked) await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(blocked, true, 'the undo waits for the import');
    await holder.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [org, P.member]);
    await holder.query('COMMIT');
    assert.equal(JSON.stringify((await asking).body).includes('Quiet harbour'), false);
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
    await q('UPDATE org_members SET is_active = true WHERE org_id = $1 AND user_id = $2', [org, P.member]);
  }
});

/**
 * Live task views inside documents (drives S4): `POST /api/task-views/rows`
 * (routes/task-views.ts) answers the rows of a document's `taskView` for the
 * person viewing it, through the task list query and task visibility. The
 * document itself stores only the view's settings: no task title or project
 * name reaches its stored text, markdown or export.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/task-views-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { jsonToMarkdown, jsonToText } from '@deft/doc-schema';
import { closeDb } from '../src/lib/db.js';
import { documentRoutes } from '../src/routes/documents.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

/** The route; null before S4 (a RED run answers 404). */
const taskViews = await import('../src/routes/task-views.js').catch(() => null) as null | { taskViewRoutes: any };

const skip = !safeTestDatabaseUrl();
const SKIP = 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
let fx: DrivesFixture;

type Json = Parameters<typeof jsonToText>[0];

/** Projects: `shared` is linked to the team chat (the guest is in it); `apart` and `hidden` are linked to nothing. */
const project = { shared: randomUUID(), apart: randomUUID(), hidden: randomUUID(), foreign: randomUUID() };
const names = { shared: `Launch plan ${randomUUID().slice(0, 6)}`, apart: `Payroll ${randomUUID().slice(0, 6)}`, hidden: `Secret merger ${randomUUID().slice(0, 6)}` };
const label = { mine: randomUUID(), foreign: randomUUID() };
const task: Record<string, string> = {};
const titles: Record<string, string> = {};

async function json(res: Response): Promise<any> {
  const text = await res.text();
  try { return JSON.parse(text); } catch { return text; }
}

async function call(userId: string, method: string, path: string, body: unknown, status: number): Promise<any> {
  const res = await fx.request(userId, method, path, body);
  const parsed = await json(res);
  assert.equal(res.status, status, `${method} ${path}: ${JSON.stringify(parsed)}`);
  return parsed;
}

const config = (overrides: Record<string, unknown> = {}) => ({
  v: 1,
  project_id: null,
  filters: {},
  sort: { by: 'priority', dir: 'asc' },
  columns: ['status', 'assignee', 'priority', 'due_date', 'project'],
  limit: 50,
  ...overrides,
});

async function rowsFor(userId: string, overrides: Record<string, unknown> = {}): Promise<any[]> {
  const body = await call(userId, 'POST', '/api/task-views/rows', { config: config(overrides) }, 200);
  assert.ok(Array.isArray(body.rows), JSON.stringify(body));
  return body.rows;
}

const ids = (rows: any[]) => rows.map((row) => row.id).sort();
const sorted = (values: string[]) => [...values].sort();

async function insertTask(key: string, i: { project: string; number: number; priority?: string; status?: string; assignee?: string | null;
  createdBy?: string; restrictedTo?: string[] }) {
  const id = randomUUID();
  task[key] = id;
  titles[key] = `Task ${key} ${randomUUID().slice(0, 6)}`;
  const metadata = i.restrictedTo ? { visibility: 'restricted', visible_user_ids: i.restrictedTo } : {};
  await fx.client.query(`INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, assignee_id, created_by, metadata)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
  [id, fx.orgId, i.project, i.number, titles[key], i.status ?? 'todo', i.priority ?? 'p2', i.assignee ?? null,
    i.createdBy ?? fx.people.owner, JSON.stringify(metadata)]);
}

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('task-views', {
    routes: [
      { path: '/api/documents', app: documentRoutes },
      ...(taskViews ? [{ path: '/api/task-views', app: taskViews.taskViewRoutes }] : []),
    ],
  });
  const { owner, member, member2, guest, admin, outsider } = fx.people;
  // Distinct by their first letter after TV.
  const prefix = (letter: string) => `TV${letter}${randomUUID().replace(/[^a-f]/g, '').slice(0, 4).toUpperCase()}`;
  for (const [key, id, letter] of [['shared', project.shared, 'A'], ['apart', project.apart, 'B'], ['hidden', project.hidden, 'C']] as const) {
    await fx.client.query(`INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter) VALUES ($1, $2, $3, $4, $5, 10)`,
      [id, fx.orgId, names[key], prefix(letter), owner]);
  }
  await fx.client.query(`INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter) VALUES ($1, $2, 'Elsewhere', $3, $4, 10)`,
    [project.foreign, fx.otherOrgId, prefix('D'), outsider]);
  await fx.client.query(`INSERT INTO project_spaces (id, project_id, space_id) VALUES ($1, $2, $3)`, [randomUUID(), project.shared, fx.spaces.team]);
  await fx.client.query(`INSERT INTO labels (id, org_id, name, color) VALUES ($1, $2, 'Bug', '#f00'), ($3, $4, 'Other', '#0f0')`,
    [label.mine, fx.orgId, label.foreign, fx.otherOrgId]);

  // The shared project: open tasks for the member and member2, one for the admin (who shares no chat with
  // the guest), one restricted to member2, and one done.
  await insertTask('memberOpen', { project: project.shared, number: 1, priority: 'p1', assignee: member });
  await insertTask('member2Open', { project: project.shared, number: 2, priority: 'p0', assignee: member2 });
  await insertTask('adminOpen', { project: project.shared, number: 3, priority: 'p3', assignee: admin });
  await insertTask('restricted', { project: project.shared, number: 4, priority: 'p2', assignee: member2, restrictedTo: [member2] });
  await insertTask('done', { project: project.shared, number: 5, status: 'done', assignee: member });
  // A project the guest has no link to: one task names the guest, one doesn't.
  await insertTask('apartForGuest', { project: project.apart, number: 1, assignee: guest });
  await insertTask('apartOther', { project: project.apart, number: 2, assignee: member });
  // A project the guest can't see at all.
  await insertTask('hiddenTask', { project: project.hidden, number: 1, assignee: member });
  await fx.client.query(`INSERT INTO task_labels (task_id, label_id) VALUES ($1, $2)`, [task.memberOpen, label.mine]);
});

after(async () => {
  if (skip) return;
  if (fx) {
    const orgs = [fx.orgId, fx.otherOrgId];
    const q = (statement: string) => fx.client.query(statement, [orgs]);
    await q('DELETE FROM task_labels WHERE task_id IN (SELECT id FROM tasks WHERE org_id = ANY($1::text[]))');
    await q('DELETE FROM task_activity WHERE task_id IN (SELECT id FROM tasks WHERE org_id = ANY($1::text[]))');
    await q('DELETE FROM tasks WHERE org_id = ANY($1::text[])');
    await q('DELETE FROM labels WHERE org_id = ANY($1::text[])');
    await q('DELETE FROM project_spaces WHERE project_id IN (SELECT id FROM projects WHERE org_id = ANY($1::text[]))');
    await q('DELETE FROM projects WHERE org_id = ANY($1::text[])');
    await fx.teardown();
  }
  await closeDb();
});

test('two people viewing the same task view see only the tasks each can see', async (t) => {
  if (skip) return t.skip(SKIP);
  const { member, member2 } = fx.people;
  const view = { project_id: project.shared };
  const memberRows = await rowsFor(member, view);
  const member2Rows = await rowsFor(member2, view);
  assert.deepEqual(ids(memberRows), sorted([task.memberOpen, task.member2Open, task.adminOpen, task.done]));
  assert.deepEqual(ids(member2Rows), sorted([task.memberOpen, task.member2Open, task.adminOpen, task.restricted, task.done]));
  assert.ok(!JSON.stringify(memberRows).includes(titles.restricted), 'a restricted task is not named to someone it hides from');

  // Sorted by priority, highest first, with each row's shape.
  assert.deepEqual(member2Rows.slice(0, 2).map((row) => row.id), [task.member2Open, task.memberOpen]);
  const row = memberRows.find((r) => r.id === task.memberOpen);
  assert.equal(row.title, titles.memberOpen);
  assert.match(row.key, /^TVA[A-F]{0,4}-1$/);
  assert.equal(row.status, 'todo');
  assert.equal(row.priority, 'p1');
  assert.equal(row.due_date, null);
  assert.deepEqual(row.assignee, { id: member, name: 'member' });
  assert.equal(row.assignee_hidden, false);
  assert.deepEqual(row.project, { id: project.shared, name: names.shared });

  // Filters narrow the same rows for both.
  const open = await rowsFor(member2, { ...view, filters: { status: ['todo'], priority: ['p0', 'p1'] } });
  assert.deepEqual(ids(open), sorted([task.memberOpen, task.member2Open]));
  const labelled = await rowsFor(member, { ...view, filters: { label_ids: [label.mine] } });
  assert.deepEqual(ids(labelled), [task.memberOpen]);
  const limited = await rowsFor(member2, { ...view, limit: 2 });
  assert.equal(limited.length, 2);
});

test("a guest's task view shows only tasks of projects they belong to or that name them", async (t) => {
  if (skip) return t.skip(SKIP);
  const { guest, admin } = fx.people;
  const everything = await rowsFor(guest);
  assert.deepEqual(ids(everything), sorted([task.memberOpen, task.member2Open, task.adminOpen, task.done, task.apartForGuest]));
  const serialized = JSON.stringify(everything);
  for (const key of ['restricted', 'apartOther', 'hiddenTask']) assert.ok(!serialized.includes(titles[key]), `no ${key}`);
  assert.ok(!serialized.includes(names.hidden), 'no unseen project name');

  // A person the guest shares no chat with is not named.
  const adminRow = everything.find((row) => row.id === task.adminOpen);
  assert.equal(adminRow.assignee, null);
  assert.equal(adminRow.assignee_hidden, true, 'someone is assigned, unnamed');
  assert.ok(!serialized.includes(admin));

  // A project the guest isn't connected to answers like one with no tasks: same shape, no rows, no name.
  for (const projectId of [project.hidden, project.foreign, randomUUID()]) {
    const body = await call(guest, 'POST', '/api/task-views/rows', { config: config({ project_id: projectId }) }, 200);
    assert.deepEqual(body, { rows: [] });
  }
  // Filtering by a person the guest can't see answers no rows either.
  assert.deepEqual(await rowsFor(guest, { filters: { assignee: admin } }), []);
  // The project they're named in shows only the task that names them.
  assert.deepEqual(ids(await rowsFor(guest, { project_id: project.apart })), [task.apartForGuest]);
});

test("assignee 'me' resolves per viewer", async (t) => {
  if (skip) return t.skip(SKIP);
  const { member, member2, guest } = fx.people;
  const mine = { project_id: null, filters: { assignee: 'me', status: ['backlog', 'todo', 'in_progress', 'in_review'] } };
  assert.deepEqual(ids(await rowsFor(member, mine)), sorted([task.memberOpen, task.apartOther, task.hiddenTask]));
  assert.deepEqual(ids(await rowsFor(member2, mine)), sorted([task.member2Open, task.restricted]));
  assert.deepEqual(ids(await rowsFor(guest, mine)), [task.apartForGuest]);
  // A named person is the same for everyone who can see them.
  assert.deepEqual(ids(await rowsFor(member, { project_id: project.shared, filters: { assignee: member2 } })), [task.member2Open]);
});

test('a label or project of another workspace answers no rows, and a bad config is refused', async (t) => {
  if (skip) return t.skip(SKIP);
  const { member } = fx.people;
  assert.deepEqual(await rowsFor(member, { filters: { label_ids: [label.foreign] } }), []);
  assert.deepEqual(await rowsFor(member, { filters: { label_ids: [label.mine, randomUUID()] } }), []);
  const foreign = await call(member, 'POST', '/api/task-views/rows', { config: config({ project_id: project.foreign }) }, 200);
  assert.deepEqual(foreign, { rows: [] });
  for (const bad of [{}, { config: null }, { config: config({ limit: 51 }) }, { config: config({ columns: ['title'] }) }, { config: config({ v: 2 }) }]) {
    const refused = await call(member, 'POST', '/api/task-views/rows', bad, 400);
    assert.equal(refused.code, 'VALIDATION_ERROR');
    assert.equal(typeof refused.error, 'string');
  }
  const res = await fx.requestRaw(member, 'POST', '/api/task-views/rows', '{not json');
  assert.equal(res.status, 400);
  assert.equal((await json(res)).code, 'VALIDATION_ERROR');
});

test('a document holding a task view stores no task title or project name in its text', async (t) => {
  if (skip) return t.skip(SKIP);
  const { member } = fx.people;
  const content = {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'This week' }] },
      { type: 'taskView', attrs: { config: config({ project_id: project.shared, filters: { assignee: 'me' } }) } },
    ],
  } as Json;
  const created = (await call(member, 'POST', '/api/documents', { drive_id: fx.workspaceDriveId, title: 'Plan', json: content }, 201)).document;
  const { rows: [stored] } = await fx.client.query('SELECT content_json, content_text FROM documents WHERE id = $1', [created.id]);
  const forms = [stored.content_text as string, JSON.stringify(stored.content_json), jsonToText(stored.content_json), jsonToMarkdown(stored.content_json)];
  for (const form of forms) {
    for (const title of Object.values(titles)) assert.ok(!form.includes(title), `no task title in ${form.slice(0, 80)}`);
    for (const name of Object.values(names)) assert.ok(!form.includes(name), 'no project name');
  }
  assert.equal(stored.content_text, 'This week');
  const view = stored.content_json.content.find((node: any) => node.type === 'taskView');
  assert.equal(view.attrs.config.project_id, project.shared, 'the node keeps its settings');
});

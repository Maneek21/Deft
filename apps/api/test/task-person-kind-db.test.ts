/**
 * Every name a task shows says what kind of account it is (170).
 *
 * The task screens draw people and agents differently. The lists of people and
 * agents to choose from leave out an agent that is paused or removed, so they
 * cannot say who an old comment is from. The kind therefore comes with the
 * name itself: `assignee_kind`, `creator_kind`, `author_kind`, `user_kind`, and
 * `kind` inside the assignee and creator objects. An agent stays an agent when
 * it is paused and when it is removed, while active co-assignee lists return
 * only live org members and active agents. A guest gets the same rows as before,
 * and no kind where the name is withheld.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/task-person-kind-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { closeDb } from '../src/lib/db.js';
import { crossReferenceRoutes } from '../src/routes/cross-references.js';
import { projectRoutes } from '../src/routes/projects.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const skip = !safeTestDatabaseUrl();
type Who = 'person' | 'active' | 'paused' | 'removed';
const WHO: Who[] = ['person', 'active', 'paused', 'removed'];
const KIND: Record<Who, string> = { person: 'human', active: 'agent', paused: 'agent', removed: 'agent' };

let fx: DrivesFixture;
const projectId = randomUUID();
/** A task each of them holds, under one task that all of them worked on. */
const held = {} as Record<Who, string>;
const ids = {} as Record<Who, string>;
const shared = randomUUID();
const unassigned = randomUUID();

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('task-person-kind', {
    routes: [{ path: '/api/tasks', app: taskRoutes }, { path: '/api/projects', app: projectRoutes }, { path: '/api', app: crossReferenceRoutes }],
  });
  const q = (text: string, values: unknown[]) => fx.client.query(text, values);
  const employees = { active: randomUUID(), paused: randomUUID(), removed: randomUUID() };
  ids.person = fx.people.member;
  for (const key of ['active', 'paused', 'removed'] as const) ids[key] = await fx.addPerson({ kind: 'agent', agentEmployeeId: employees[key] });
  // As the agent pages leave them: paused keeps the account, removed ends it.
  await q('UPDATE agent_employees SET is_active = false WHERE id = $1', [employees.paused]);
  await q('UPDATE agent_employees SET is_active = false, is_deleted = true, deleted_at = now() WHERE id = $1', [employees.removed]);
  await q('UPDATE users SET is_agent = false WHERE id = $1', [ids.removed]);
  await q('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [fx.orgId, ids.removed]);

  const prefix = `K${randomUUID().replace(/[^a-f]/g, '').slice(0, 4).toUpperCase()}`;
  await q('INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter) VALUES ($1, $2, $3, $4, $5, 20)',
    [projectId, fx.orgId, `Kinds ${prefix}`, prefix, fx.people.owner]);
  // The guest is in the team space, so the guest sees this project's tasks.
  await q('INSERT INTO project_spaces (id, project_id, space_id) VALUES ($1, $2, $3)', [randomUUID(), projectId, fx.spaces.team]);
  let number = 1;
  const addTask = (id: string, title: string, assignee: string | null, createdBy: string, parent: string | null = null) => q(
    `INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, assignee_id, created_by, parent_task_id)
      VALUES ($1, $2, $3, $4, $5, 'todo', 'p2', $6, $7, $8)`, [id, fx.orgId, projectId, number++, title, assignee, createdBy, parent]);
  await addTask(unassigned, 'Nobody has it', null, fx.people.owner);
  await addTask(shared, 'Everybody worked on it', null, fx.people.owner);
  for (const who of WHO) {
    held[who] = randomUUID();
    const message = randomUUID();
    await addTask(held[who], `Held by ${who}`, ids[who], ids[who]);
    await addTask(randomUUID(), `Subtask of ${who}`, ids[who], fx.people.owner, shared);
    await q('INSERT INTO task_assignees (id, task_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), shared, ids[who]]);
    await q('INSERT INTO task_watchers (id, task_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), shared, ids[who]]);
    await q('INSERT INTO task_comments (id, org_id, task_id, user_id, content) VALUES ($1, $2, $3, $4, $5)',
      [randomUUID(), fx.orgId, shared, ids[who], `A comment from ${who}`]);
    await q(`INSERT INTO task_activity (id, org_id, task_id, user_id, action) VALUES ($1, $2, $3, $4, 'commented')`,
      [randomUUID(), fx.orgId, shared, ids[who]]);
    await q('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)',
      [message, fx.orgId, fx.spaces.team, ids[who], `A message from ${who}`]);
    await q('UPDATE tasks SET source_message_id = $1 WHERE id = $2', [message, held[who]]);
    await q(`INSERT INTO cross_references (id, org_id, source_type, source_id, target_type, target_id, created_by)
      VALUES ($1, $2, 'message', $3, 'task', $4, $5)`, [randomUUID(), fx.orgId, message, shared, ids[who]]);
  }
});

after(async () => {
  if (!skip && fx) {
    const inProject = 'SELECT id FROM tasks WHERE project_id = $1';
    await fx.client.query('DELETE FROM cross_references WHERE org_id = $1', [fx.orgId]);
    for (const table of ['task_comments', 'task_activity', 'task_assignees', 'task_watchers']) {
      await fx.client.query(`DELETE FROM ${table} WHERE task_id IN (${inProject})`, [projectId]);
    }
    await fx.client.query('DELETE FROM tasks WHERE project_id = $1 AND parent_task_id IS NOT NULL', [projectId]);
    await fx.client.query('DELETE FROM tasks WHERE project_id = $1', [projectId]);
    await fx.client.query('DELETE FROM messages WHERE org_id = $1', [fx.orgId]);
    await fx.client.query('DELETE FROM project_spaces WHERE project_id = $1', [projectId]);
    await fx.client.query('DELETE FROM projects WHERE id = $1', [projectId]);
    await fx.teardown();
  }
  await closeDb();
});

async function get(viewer: string, path: string): Promise<any> {
  const response = await fx.request(viewer, 'GET', path);
  const text = await response.text();
  assert.equal(response.status, 200, `${path}: ${text}`);
  return JSON.parse(text);
}

/** The kind beside each person's name in `rows`. */
const kinds = (rows: any[], idKey: string, kindKey: string) => Object.fromEntries(WHO.map((who) => [
  who, rows.find((row) => row[idKey] === ids[who])?.[kindKey],
]));

test('each list of tasks says what kind of account holds a task, also when the agent is paused or removed', { skip }, async () => {
  const lists: Array<[string, (body: any) => any[]]> = [
    [`/api/projects/${projectId}/tasks`, (body) => body],
    [`/api/tasks/project/${projectId}`, (body) => body],
    [`/api/tasks/table?project_id=${projectId}`, (body) => body.data],
  ];
  for (const [path, rowsOf] of lists) {
    const rows = rowsOf(await get(fx.people.member, path));
    assert.deepEqual(kinds(rows, 'assignee_id', 'assignee_kind'), KIND, path);
    const nobody = rows.find((row) => row.id === unassigned);
    assert.equal(nobody.assignee_name, null, path);
    assert.equal(nobody.assignee_kind, null, path);
  }
});

test('an open task says it for its assignee, its creator and the message it came from', { skip }, async () => {
  for (const who of WHO) {
    const task = await get(fx.people.member, `/api/tasks/${held[who]}`);
    assert.deepEqual([task.assignee.kind, task.assignee_kind, task.creator.kind, task.creator_kind, task.source_message.author_kind],
      Array(5).fill(KIND[who]), who);
  }
  const nobody = await get(fx.people.member, `/api/tasks/${unassigned}`);
  assert.equal(nobody.assignee, null);
  assert.equal(nobody.assignee_kind, null);
});

test('so do its subtasks, comments, activity, active assignees, watchers and references', { skip }, async () => {
  const at = (path: string) => get(fx.people.member, `/api/tasks/${shared}${path}`);
  assert.deepEqual(kinds((await at('')).subtasks, 'assignee_id', 'assignee_kind'), KIND, 'subtasks');
  assert.deepEqual(kinds(await at('/comments'), 'user_id', 'user_kind'), KIND, 'comments');
  const { assignees } = await at('/assignees');
  assert.equal(assignees.length, 2, 'assignees exclude paused and removed agents');
  assert.deepEqual(kinds(assignees, 'user_id', 'user_kind'), { person: 'human', active: 'agent', paused: undefined, removed: undefined }, 'assignees');
  assert.equal(assignees.some((row: any) => row.user_id === ids.paused || row.user_id === ids.removed), false, 'no paused or removed agent ids in assignees');
  assert.deepEqual(kinds((await at('/watchers')).watchers, 'user_id', 'user_kind'), KIND, 'watchers');
  const activity = await at('/activity');
  assert.deepEqual(kinds(Array.isArray(activity) ? activity : activity.activity, 'user_id', 'user_kind'), KIND, 'activity');
  const { references } = await at('/references');
  assert.equal(references.length, WHO.length);
  for (const who of WHO) {
    assert.equal(references.find((row: any) => row.message_preview === `A message from ${who}`).author_kind, KIND[who], `reference from ${who}`);
  }
});

test('a guest still gets the same rows, and no kind where a name is withheld', { skip }, async () => {
  const { guest, member } = fx.people;
  const idsOf = (rows: any[]) => rows.map((row) => row.id).sort();
  const both = async (path: string) => [await get(guest, path), await get(member, path)];

  const [guestTasks, memberTasks] = await both(`/api/projects/${projectId}/tasks`);
  assert.deepEqual(idsOf(guestTasks), idsOf(memberTasks));
  assert.deepEqual(kinds(guestTasks, 'assignee_id', 'assignee_kind'), KIND);
  const [guestComments, memberComments] = await both(`/api/tasks/${shared}/comments`);
  assert.deepEqual(idsOf(guestComments), idsOf(memberComments));

  const [guestRefs, memberRefs] = (await both(`/api/tasks/${shared}/references`)).map((body) => body.references);
  assert.deepEqual(idsOf(guestRefs), idsOf(memberRefs));
  for (const row of guestRefs) assert.equal(row.author_kind === null, row.author_name === null, 'the kind goes where the name goes');
  // A removed agent is in nobody's channel any more, so a guest is not told who it was.
  assert.equal(guestRefs.find((row: any) => row.message_preview === 'A message from removed').author_kind, null);
});

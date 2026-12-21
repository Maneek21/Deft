/**
 * A deleted project takes no more work: no new task, no change to a task in
 * it and no next copy of a repeating one, from the screens, the API or a
 * connected AI app. Every refusal is the same plain sentence.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/deleted-project-tasks-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { projectRoutes } from '../src/routes/projects.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { taskTemplateRoutes } from '../src/routes/task-templates.js';
import { uploadRoutes } from '../src/routes/upload.js';
import {
  humanCommentOnTask,
  humanTaskBulkUpdate,
  humanTaskCreate,
  humanTaskTransition,
  humanTaskUpdate,
  type HumanToolContext,
} from '../src/lib/mcp-tools/human.js';
import { spawnNextRecurringTaskIfNeeded } from '../src/lib/task-recurrence-service.js';
import { closeTasksForMergedPR } from '../src/workers/github-sync.js';

const SENTENCE = "This project has been deleted. Its tasks can't be changed, and no new ones can be added.";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const org = randomUUID(), owner = randomUUID(), guest = randomUUID();
const live = randomUUID(), gone = randomUUID(), label = randomUUID(), template = randomUUID();
const liveTask = randomUUID(), goneTask = randomUUID(), otherGoneTask = randomUUID(), repeating = randomUUID();
const relation = randomUUID();
const ctx = { org_id: org, user_id: owner, scopes: ['read:workspace', 'write:tasks'] } as unknown as HumanToolContext;

before(async () => {
  await c.connect();
  await c.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1)', [org]);
  for (const [id, role] of [[owner, 'owner'], [guest, 'guest']]) {
    await c.query(`INSERT INTO users(id,email,name) VALUES($1,$1||'@deleted.test',$1)`, [id]);
    await c.query(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,true)`, [randomUUID(), org, id, role]);
  }
  await c.query(`INSERT INTO projects(id,org_id,name,prefix,task_counter) VALUES($1,$2,'Live','LIV',10)`, [live, org]);
  await c.query(`INSERT INTO projects(id,org_id,name,prefix,task_counter,is_deleted,deleted_at) VALUES($1,$2,'Gone','GON',10,true,now())`, [gone, org]);
  await c.query(`INSERT INTO labels(id,org_id,name,color) VALUES($1,$2,'late','#888888')`, [label, org]);
  await c.query(`INSERT INTO task_templates(id,org_id,name,slug,tasks) VALUES($1,$2,'Launch','launch-'||$1,$3)`,
    [template, org, JSON.stringify([{ title: 'First step' }])]);
  const add = (id: string, project: string, number: number, recurrence: string | null = null) => c.query(
    `INSERT INTO tasks(id,org_id,project_id,number,title,status,created_by,due_date,recurrence)
     VALUES($1,$2,$3,$4,'Send the report','in_progress',$5,'2027-03-15',$6)`, [id, org, project, number, owner, recurrence]);
  await add(liveTask, live, 1);
  await add(goneTask, gone, 1);
  await add(otherGoneTask, gone, 2);
  await add(repeating, gone, 3, 'weekly');
  await c.query(`INSERT INTO task_relationships(id,source_task_id,target_task_id,type) VALUES($1,$2,$3,'blocks')`, [relation, goneTask, otherGoneTask]);
});
after(async () => {
  for (const sql of [
    'DELETE FROM task_relationships WHERE source_task_id IN (SELECT id FROM tasks WHERE org_id=$1)',
    'DELETE FROM task_comments WHERE org_id=$1', 'DELETE FROM task_activity WHERE org_id=$1',
    'DELETE FROM task_labels WHERE task_id IN (SELECT id FROM tasks WHERE org_id=$1)',
    'DELETE FROM task_watchers WHERE task_id IN (SELECT id FROM tasks WHERE org_id=$1)',
    'DELETE FROM task_assignees WHERE task_id IN (SELECT id FROM tasks WHERE org_id=$1)',
    'DELETE FROM task_reactions WHERE task_id IN (SELECT id FROM tasks WHERE org_id=$1)',
    'DELETE FROM task_attachments WHERE org_id=$1', 'DELETE FROM files WHERE org_id=$1',
    'DELETE FROM job_queue WHERE org_id=$1', 'DELETE FROM native_create_requests WHERE org_id=$1',
    'DELETE FROM mcp_idempotency_keys WHERE org_id=$1',
    'DELETE FROM tasks WHERE org_id=$1', 'DELETE FROM labels WHERE org_id=$1', 'DELETE FROM task_templates WHERE org_id=$1',
    'DELETE FROM projects WHERE org_id=$1', 'DELETE FROM org_members WHERE org_id=$1', 'DELETE FROM orgs WHERE id=$1',
  ]) await c.query(sql, [org]).catch(() => undefined);
  await c.query('DELETE FROM users WHERE id=ANY($1)', [[owner, guest]]).catch(() => undefined);
  await c.end();
  await closeDb();
});

function app(user = owner, role = 'owner') {
  const hono = new Hono();
  hono.use('*', async (request, next) => {
    request.set('user' as never, { id: user, org_id: org, email: `${user}@deleted.test`, role, sid: 's' } as never);
    await next();
  });
  hono.route('/tasks', taskRoutes);
  hono.route('/projects', projectRoutes);
  hono.route('/projects', taskTemplateRoutes);
  hono.route('/upload', uploadRoutes);
  return hono;
}
async function call(method: string, path: string, body?: unknown, options: { as?: string; key?: string } = {}) {
  const res = await app(options.as ?? owner, options.as ? 'member' : 'owner').request(path, {
    method,
    headers: { 'content-type': 'application/json', ...(options.key ? { 'Idempotency-Key': options.key } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}
const refused = { status: 409, body: { error: SENTENCE, code: 'PROJECT_DELETED' } };
/** Everything a write could have left behind in the deleted project. */
async function goneState() {
  const { rows: [row] } = await c.query(`SELECT
    (SELECT json_agg(t ORDER BY t.number) FROM (SELECT number, title, status, priority, description, is_deleted, assignee_id, updated_at FROM tasks WHERE project_id=$1) t) AS tasks,
    (SELECT count(*)::int FROM task_comments WHERE org_id=$2) AS comments,
    (SELECT count(*)::int FROM task_labels WHERE task_id=ANY($3)) AS labels,
    (SELECT count(*)::int FROM task_watchers WHERE task_id=ANY($3)) AS watchers,
    (SELECT count(*)::int FROM task_assignees WHERE task_id=ANY($3)) AS assignees,
    (SELECT count(*)::int FROM task_reactions WHERE task_id=ANY($3)) AS reactions,
    (SELECT count(*)::int FROM task_relationships WHERE source_task_id=ANY($3)) AS relations,
    (SELECT count(*)::int FROM task_attachments WHERE task_id=ANY($3)) AS files,
    (SELECT task_counter FROM projects WHERE id=$1) AS counter`, [gone, org, [goneTask, otherGoneTask, repeating]]);
  return row;
}

test('a new task in a deleted project is refused on every address that makes one', async () => {
  const before = await goneState();
  assert.deepEqual(await call('POST', `/projects/${gone}/tasks`, { title: 'New' }), refused);
  assert.deepEqual(await call('POST', '/tasks', { title: 'New', project_id: gone }), refused);
  assert.deepEqual(await call('POST', `/tasks/project/${gone}`, { title: 'New' }), refused);
  assert.deepEqual(await call('POST', `/tasks/${goneTask}/duplicate`), refused);
  assert.deepEqual(await call('POST', `/projects/${gone}/apply-template`, { template_id: template }), refused);
  assert.deepEqual(await goneState(), before);
});

test('a change to a task in a deleted project is refused, whatever the change is', async () => {
  const before = await goneState();
  for (const [method, path, body] of [
    ['PATCH', '', { status: 'done' }],
    ['PATCH', '', { title: 'Renamed' }],
    ['PATCH', '', { description: '<p>New words</p>' }],
    ['PATCH', '', { sort_order: 4 }],
    ['DELETE', '', undefined],
    ['POST', '/comments', { content: 'Still here?' }],
    ['POST', '/labels', { label_id: label }],
    ['DELETE', `/labels/${label}`, undefined],
    ['POST', '/watch', {}],
    ['DELETE', '/watch', undefined],
    ['POST', '/assignees', { user_id: owner }],
    ['DELETE', `/assignees/${owner}`, undefined],
    ['POST', '/dependencies', { target_task_id: liveTask, type: 'blocks' }],
    ['DELETE', `/dependencies/${relation}`, undefined],
    ['POST', '/reactions', { emoji: '👍' }],
    ['POST', '/agent-handoff', {}],
  ] as const) {
    assert.deepEqual(await call(method, `/tasks/${goneTask}${path}`, body), refused, `${method} ${path || '/'} ${JSON.stringify(body)}`);
  }
  assert.deepEqual(await call('PATCH', '/tasks/bulk', { task_ids: [liveTask, goneTask], updates: { priority: 'p0' } }), refused);
  assert.deepEqual(await call('POST', '/tasks/bulk-delete', { task_ids: [goneTask] }), refused);
  const form = new FormData();
  form.set('file', new File(['notes'], 'notes.txt', { type: 'text/plain' }));
  const upload = await app().request(`/upload?task_id=${goneTask}`, { method: 'POST', body: form });
  assert.deepEqual({ status: upload.status, body: await upload.json() }, refused);
  assert.deepEqual(await goneState(), before);
  const { rows: [untouched] } = await c.query('SELECT priority FROM tasks WHERE id=$1', [liveTask]);
  assert.equal(untouched.priority, 'p2', 'a refused group changes none of its tasks');
});

test('someone who may not see the task still gets "Task not found", not the reason', async () => {
  const res = await call('PATCH', `/tasks/${goneTask}`, { title: 'Peek' }, { as: guest });
  assert.deepEqual(res, { status: 404, body: { error: 'Task not found', code: 'NOT_FOUND' } });
});

test('reading a task of a deleted project still works', async () => {
  const res = await call('GET', `/tasks/${goneTask}`);
  assert.equal(res.status, 200);
  assert.equal(res.body.id, goneTask);
});

test('closing a repeating task in a deleted project makes no next copy', async () => {
  assert.deepEqual(await call('PATCH', `/tasks/${repeating}`, { status: 'done' }), refused);
  // A close that was already under way when the project was deleted.
  const result = await spawnNextRecurringTaskIfNeeded({
    task: { id: repeating, created_by: owner, metadata: null, recurrence: 'weekly' }, nextStatus: 'done', actorUserId: owner,
  });
  assert.deepEqual(result, { created: false, nextTaskId: null });
  const { rows } = await c.query('SELECT id FROM tasks WHERE recurrence_source_id=$1', [repeating]);
  assert.equal(rows.length, 0);
});

test('a connected AI app gets the same sentence', async () => {
  const before = await goneState();
  for (const [name, run] of [
    ['task_create', () => humanTaskCreate({ title: 'New', project_id: gone } as never, ctx)],
    ['task_update', () => humanTaskUpdate({ task_id: goneTask, patch: { title: 'Renamed' } }, ctx)],
    ['task_transition', () => humanTaskTransition({ task_id: goneTask, status: 'done' }, ctx)],
    ['comment_on_task', () => humanCommentOnTask({ task_id: goneTask, content: 'Still here?' }, ctx)],
    ['task_bulk_update', () => humanTaskBulkUpdate({ task_ids: [goneTask], updates: { priority: 'p0' } }, ctx)],
  ] as const) {
    const result = await run() as { isError?: boolean; content: Array<{ text?: string }> };
    assert.equal(result.isError, true, name);
    assert.match(result.content[0]!.text ?? '', new RegExp(SENTENCE.replace(/[.]/g, '\\.')), name);
  }
  assert.deepEqual(await goneState(), before);
});

test('a merged pull request leaves the tasks of a deleted project alone', async () => {
  const before = await goneState();
  const result = await closeTasksForMergedPR({ org_id: org, pr_number: 7, title: 'GON-2 LIV-1 Ship it', body: null, url: null } as never);
  assert.deepEqual(result.closed_task_ids, [liveTask]);
  assert.deepEqual((await goneState()).tasks, before.tasks);
});

test('a task sent twice before the project was deleted still answers with that task', async () => {
  const key = randomUUID();
  const first = await call('POST', `/projects/${live}/tasks`, { title: 'Sent twice' }, { key });
  assert.equal(first.status, 201);
  await c.query('UPDATE projects SET is_deleted=true, deleted_at=now() WHERE id=$1', [live]);
  const again = await call('POST', `/projects/${live}/tasks`, { title: 'Sent twice' }, { key });
  assert.deepEqual([again.status, again.body.id], [201, first.body.id]);
  assert.deepEqual(await call('POST', `/projects/${live}/tasks`, { title: 'Another' }, { key: randomUUID() }), refused);
  await c.query('UPDATE projects SET is_deleted=false, deleted_at=null WHERE id=$1', [live]);
  assert.equal((await call('POST', `/projects/${live}/tasks`, { title: 'After it is restored' })).status, 201);
});

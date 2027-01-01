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
import { tagRoutes } from '../src/routes/tags.js';
import { executeAction } from '../src/lib/agent-actions.js';
import { persistTaskAssignmentRevision } from '../src/lib/task-assignment-revision.js';
import { checkUndo } from '../src/lib/agent-action-receipts.js';
import { postProactiveAgentComment } from '../src/workers/handlers/nudge-check.js';
import { handleWorkflowExecute } from '../src/workers/handlers/workflow-execute.js';
import { closeDb, db } from '../src/lib/db.js';
import { projectRoutes } from '../src/routes/projects.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { taskTemplateRoutes } from '../src/routes/task-templates.js';
import { fileServingRoutes, uploadRoutes } from '../src/routes/upload.js';
import {
  humanCommentOnTask,
  humanListMyTasks,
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
    'DELETE FROM workflow_runs WHERE rule_id IN (SELECT id FROM workflow_rules WHERE org_id=$1)',
    'DELETE FROM workflow_rules WHERE org_id=$1',
    'DELETE FROM entity_tags WHERE org_id=$1', 'DELETE FROM tags WHERE org_id=$1',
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
  hono.route('/tags', tagRoutes);
  hono.route('/tasks', taskRoutes);
  hono.route('/projects', projectRoutes);
  hono.route('/projects', taskTemplateRoutes);
  hono.route('/upload', uploadRoutes);
  hono.route('/files', fileServingRoutes);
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
    assert.ok(result.content[0]!.text?.includes(SENTENCE), name);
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

test('a live task cannot be made a child of a task in a deleted project', async () => {
  const child = { title: 'New part', parent_task_id: goneTask };
  for (const path of [`/projects/${live}/tasks`, `/tasks/project/${live}`, '/tasks']) {
    assert.deepEqual(await call('POST', path, { ...child, project_id: live }), refused, path);
  }
  assert.deepEqual(await call('PATCH', `/tasks/${liveTask}`, { parent_task_id: goneTask }), refused);
});

test('both ends of a dependency must allow changes, including when removing it', async () => {
  const path = `/tasks/${liveTask}/dependencies`;
  const id = randomUUID();
  await c.query("INSERT INTO task_relationships(id,source_task_id,target_task_id,type) VALUES($1,$2,$3,'blocks')", [id, goneTask, liveTask]);
  const remove = await call('DELETE', `${path}/${id}`);
  const add = await call('POST', path, { target_task_id: goneTask, type: 'relates_to' });
  assert.deepEqual([remove, add], [refused, refused]);
  assert.equal((await c.query('SELECT id FROM task_relationships WHERE id=$1', [id])).rowCount, 1);
});

test('tags cannot be applied or removed from a task in a deleted project', async () => {
  const tag = randomUUID();
  await c.query("INSERT INTO tags(id,org_id,name,color) VALUES($1,$2,'urgent','#ff0000')", [tag, org]);
  for (const method of ['POST', 'DELETE']) {
    assert.deepEqual(await call(method, `/tags/${tag}/apply`, { entity_type: 'task', entity_id: goneTask }), refused);
  }
});

test('assignment bookkeeping and undo follow the project through deletion and restoration', async () => {
  const id = randomUUID();
  await c.query(`INSERT INTO tasks(id,org_id,project_id,number,title,created_by)
    VALUES($1,$2,$3,9,'Unchanged',$4)`, [id, org, gone, owner]);
  const receipt = { id: randomUUID(), org_id: org, result: { task_id: id }, before_state: null, after_state: null };
  const revision = randomUUID();
  const stamp = async () => {
    await persistTaskAssignmentRevision({ taskId: id, orgId: org, assignmentRevisionId: revision });
    return (await c.query("SELECT metadata->>'_agent_assignment_revision_id' AS revision FROM tasks WHERE id=$1", [id])).rows[0].revision;
  };
  assert.equal((await checkUndo(db, 'create_task', receipt)).ok, false);
  assert.equal(await stamp(), null);
  await c.query('UPDATE projects SET is_deleted=false, deleted_at=null WHERE id=$1', [gone]);
  try {
    assert.equal((await checkUndo(db, 'create_task', receipt)).ok, true);
    assert.equal(await stamp(), revision);
  } finally {
    await c.query('UPDATE projects SET is_deleted=true, deleted_at=now() WHERE id=$1', [gone]);
  }
});

test('an undo, a queued rule and a reminder leave a deleted project alone', async () => {
  const workflow = randomUUID();
  await c.query(`INSERT INTO workflow_rules(id,org_id,name,trigger_type,trigger_config,action_type,action_config,created_by)
    VALUES($1,$2,'Reminder','task.status_changed','{}','add_comment','{"template":"hello"}',$3)`, [workflow, org, owner]);
  const undo = await checkUndo(db, 'create_task', { id: randomUUID(), org_id: org, result: { task_id: repeating }, before_state: null, after_state: null });
  const before = await goneState();
  await handleWorkflowExecute({ id: randomUUID(), name: 'workflow-execute', attempts: 1,
    data: { workflow_id: workflow, task_id: otherGoneTask, actor_user_id: owner, org_id: org } });
  await postProactiveAgentComment({ orgId: org, agentUserId: owner, taskId: repeating, body: 'Still working?' });
  assert.deepEqual([undo.ok, (await goneState()).comments], [false, before.comments]);
});

test('Defty checks project state on both task references and previously resolved ids', async () => {
  const before = await goneState();
  const unexpected: string[] = [];
  for (const [action, params] of [
    ['comment_on_task', { task_identifier: goneTask, content: 'Review this' }],
    ['set_priority', { task_identifier: 'GON-1', priority: 'p0' }],
    ['set_due_date', { task_identifier: goneTask, due_date: '2027-01-01' }],
    ['add_label', { task_identifier: goneTask, label_name: 'late' }],
    ['assign_task', { task_identifier: 'LIV-1', resolved_task_id: goneTask, assignee_name: owner }],
    ['update_task_status', { task_identifier: 'LIV-1', resolved_task_id: goneTask, new_status: 'todo' }],
    ['add_dependency', { source_task_identifier: liveTask, target_task_identifier: 'GON-1', type: 'blocks' }],
    ['remove_dependency', { source_task_identifier: goneTask, target_task_identifier: otherGoneTask, type: 'blocks' }],
  ] as const) {
    const result = await executeAction(randomUUID(), action, params, org, owner);
    if (result.success || !/task not found/i.test(result.error ?? '')) unexpected.push(action);
  }
  assert.deepEqual(unexpected, []);
  assert.deepEqual(await goneState(), before);
});

test('a task file cannot be discarded like a staged upload after project deletion', async () => {
  const file = randomUUID();
  await c.query(`INSERT INTO files(id,org_id,uploaded_by,filename,mime_type,size_bytes,storage_key)
    VALUES($1,$2,$3,'sample.txt','text/plain',10,$1)`, [file, org, owner]);
  await c.query('INSERT INTO task_attachments(org_id,task_id,file_id,position) VALUES($1,$2,$3,0)', [org, goneTask, file]);
  assert.equal((await call('DELETE', `/files/${file}`)).status, 404);
  assert.equal((await c.query('SELECT id FROM files WHERE id=$1', [file])).rowCount, 1);
});

test('a child can lose or replace a hidden or deleted parent without naming it', async () => {
  const child = randomUUID(), other = randomUUID(), hidden = randomUUID();
  await c.query(`INSERT INTO tasks(id,org_id,project_id,number,title,created_by)
    VALUES($1,$4,$5,80,'Visible child',$6),($2,$4,$5,81,'New parent',$6),($3,$4,$5,82,'Old parent',$7)`,
    [child, other, hidden, org, live, guest, owner]);
  for (const deleted of [false, true]) {
    await c.query('UPDATE tasks SET is_deleted=$1 WHERE id=$2', [deleted, hidden]);
    const as = deleted ? undefined : guest;
    for (const parent of [null, other]) {
      await c.query('UPDATE tasks SET parent_task_id=$1 WHERE id=$2', [hidden, child]);
      const result = await call('PATCH', `/tasks/${child}`, { parent_task_id: parent }, { as });
      assert.equal(result.status, 200);
      assert.equal(result.body.parent_task_id, parent);
      assert.equal(JSON.stringify(result.body).includes(hidden), false);
    }
    assert.equal((await call('PATCH', `/tasks/${child}`, { parent_task_id: hidden }, { as })).status, 404);
    const link = randomUUID();
    await c.query("INSERT INTO task_relationships(id,source_task_id,target_task_id,type) VALUES($1,$2,$3,'blocks')", [link, child, hidden]);
    assert.equal((await call('DELETE', `/tasks/${child}/dependencies/${link}`, undefined, { as })).status, 200);
    assert.equal((await c.query('SELECT 1 FROM task_relationships WHERE id=$1', [link])).rowCount, 0);
  }
  await c.query('UPDATE tasks SET parent_task_id=$1 WHERE id=$2', [goneTask, child]);
  assert.deepEqual(await call('PATCH', `/tasks/${child}`, { parent_task_id: null }), refused);
  assert.equal((await call('PATCH', `/tasks/${child}`, { parent_task_id: null }, { as: guest })).status, 200);
  assert.equal((await call('PATCH', `/tasks/${child}`, { parent_task_id: null }, { as: guest })).status, 200);
});

test('my assigned tasks exclude deleted projects before limiting and show plain descriptions', async () => {
  const ids = [randomUUID(), randomUUID()];
  await c.query(`INSERT INTO tasks(id,org_id,project_id,number,title,created_by,assignee_id,description,updated_at)
    VALUES($1,$3,$4,91,'Live',$6,$6,'<p>Use Array&lt;string&gt;<br>today</p>',now()),
          ($2,$3,$5,92,'Deleted',$6,$6,'Hidden',now() + interval '1 minute')`, [...ids, org, live, gone, owner]);
  const result = await humanListMyTasks({ limit: 1 }, { ...ctx, scopes: ['read:tasks'] } as HumanToolContext);
  const rows = JSON.parse(result.content[0]!.text!);
  assert.deepEqual(rows.map((row: { id: string; description: string }) => [row.id, row.description]), [[ids[0], 'Use Array<string>\ntoday']]);
});

test('task detail tells an editor when the project is still deleted', async () => {
  assert.equal((await call('GET', `/tasks/${goneTask}`)).body.project_deleted, true);
  assert.equal((await call('GET', `/tasks/${liveTask}`)).body.project_deleted, false);
});

test('duplicating a task while its project is being deleted returns PROJECT_DELETED', async () => {
  const racedProject = randomUUID(), racedTask = randomUUID();
  await c.query(`INSERT INTO projects(id,org_id,name,prefix,task_counter) VALUES($1,$2,'Raced','RCD',1)`, [racedProject, org]);
  await c.query(`INSERT INTO tasks(id,org_id,project_id,number,title,status,created_by) VALUES($1,$2,$3,1,'Race copy','todo',$4)`, [racedTask, org, racedProject, owner]);
  const holder = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await holder.connect();
  try {
    await holder.query('BEGIN');
    const [{ pid }] = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
    await holder.query('UPDATE projects SET is_deleted = true, deleted_at = now() WHERE id = $1', [racedProject]);
    const duplicating = call('POST', `/tasks/${racedTask}/duplicate`);
    let blocked = false;
    for (let tries = 0; tries < 100; tries += 1) {
      const { rows: [waiter] } = await c.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid]);
      if (waiter.n > 0) { blocked = true; break; }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(blocked, true, 'duplicate waits on the project row lock');
    await holder.query('COMMIT');
    assert.deepEqual(await duplicating, refused);
    const { rows } = await c.query('SELECT id FROM tasks WHERE project_id = $1', [racedProject]);
    assert.deepEqual(rows.map((r) => r.id), [racedTask]);
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
    await c.query('DELETE FROM task_activity WHERE task_id IN (SELECT id FROM tasks WHERE project_id = $1)', [racedProject]).catch(() => undefined);
    await c.query('DELETE FROM tasks WHERE project_id = $1', [racedProject]).catch(() => undefined);
    await c.query('DELETE FROM projects WHERE id = $1', [racedProject]).catch(() => undefined);
  }
});

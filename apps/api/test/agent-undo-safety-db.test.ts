/**
 * Undo never throws away later work. It is refused, and nothing changes, when
 * someone has worked on what the action made since, or an agent already has
 * it. The check, the change and the audit entry are one transaction, and the
 * people who saw the thing see it go.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import { agentActionReceipts, checkUndo } from '../src/lib/agent-action-receipts.js';
import { logAuditEvent } from '../src/lib/audit.js';
import { db } from '../src/lib/db.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { uploadRoutes } from '../src/routes/upload.js';
import { setupSocket } from '../src/socket.js';
import { durabilityDatabaseUrl, setupDurabilityFixture, type DurabilityFixture } from './fixtures/agent-action-durability-fixture.js';

const skip = { skip: !durabilityDatabaseUrl };
let f: DurabilityFixture;
let forge = '';
let events: Array<{ room: string; event: string; data: unknown }> = [];
let io: ReturnType<typeof setupSocket> | undefined;

before(async () => {
  if (!durabilityDatabaseUrl) return;
  f = await setupDurabilityFixture('US');
  forge = randomUUID();
  const employee = randomUUID();
  await f.client.query(`INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,'Forge','agent',true)`, [forge, `${forge}@example.test`]);
  await f.client.query(`INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)`, [randomUUID(), f.orgId, forge]);
  await f.client.query(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,trust_level,created_by,is_active,is_byoa)
    VALUES($1,$2,$3,'Forge',$4,'project_manager','test','conservative',$5,true,true)`, [employee, f.orgId, forge, `forge-${forge.slice(0, 8)}`, f.adminId]);
  await f.client.query('UPDATE users SET agent_employee_id=$2 WHERE id=$1', [forge, employee]);
  io = setupSocket(createServer());
  // Every event a room is sent, as the route sends it.
  io.to = ((room: string) => ({ emit: (event: string, data: unknown) => { events.push({ room, event, data }); return true; } })) as unknown as typeof io.to;
});

after(async () => {
  await new Promise<void>((resolve) => { if (io) void io.close(() => resolve()); else resolve(); });
  if (f) await f.teardown();
});

const undo = (id: string) => f.as(f.requesterId, `/api/agent/actions/${id}/undo`, { method: 'POST' });

/** The action is as it was: refused with the reason, not stamped, not logged, nothing sent, and its tasks and post still there. */
async function refused(id: string, reason: RegExp, kept: { tasks?: string[]; message?: string }, label: string) {
  events = [];
  const response = await undo(id);
  const body = await response.json() as { error: string; code: string };
  assert.equal(response.status, 409, `${label}: ${JSON.stringify(body)}`);
  assert.equal(body.code, 'UNDO_CONFLICT', label);
  assert.match(body.error, reason, label);
  const { rows: [action] } = await f.client.query('SELECT undone_at FROM agent_actions WHERE id=$1', [id]);
  assert.equal(action.undone_at, null, label);
  const { rows: [logged] } = await f.client.query(`SELECT count(*)::int AS n FROM audit_log WHERE org_id=$1 AND metadata->>'action_id'=$2`, [f.orgId, id]);
  assert.equal(logged.n, 0, label);
  assert.deepEqual(events, [], label);
  for (const task of kept.tasks ?? []) {
    assert.equal((await f.client.query('SELECT is_deleted FROM tasks WHERE id=$1', [task])).rows[0].is_deleted, false, label);
  }
  if (kept.message) assert.equal((await f.client.query('SELECT is_deleted FROM messages WHERE id=$1', [kept.message])).rows[0].is_deleted, false, label);
}

async function createdTask(title: string, assignee?: string) {
  const parent = await f.insertTask({ title, assigneeId: assignee });
  const child = await f.insertTask({ title: `${title}, part one`, parentId: parent });
  const id = await f.insertAction({
    action: 'create_task', params: { title }, result: { task_id: parent, subtasks: [{ id: child }] }, afterState: { id: parent, status: 'todo' },
  });
  return { id, parent, child, tasks: [parent, child] };
}

test('a created task somebody worked on since is not undone', skip, async () => {
  for (const which of ['parent', 'child'] as const) {
    const changed = await createdTask(`changed ${which}`);
    // Any later change moves updated_at, also one that writes no activity (repeat, dates, order, custom fields).
    await f.client.query(`UPDATE tasks SET recurrence='weekly', updated_at=created_at + interval '1 second' WHERE id=$1`, [changed[which]]);
    await refused(changed.id, /changed/i, changed, `the ${which} was changed`);

    const commented = await createdTask(`commented ${which}`);
    await f.client.query('INSERT INTO task_comments(id,org_id,task_id,user_id,content) VALUES($1,$2,$3,$4,$5)', [randomUUID(), f.orgId, commented[which], f.adminId, 'I am on it']);
    await refused(commented.id, /comment/i, commented, `the ${which} has a comment`);
  }
  const extended = await createdTask('extended');
  const added = await f.insertTask({ title: 'added by a person', parentId: extended.parent });
  await refused(extended.id, /subtask/i, { tasks: [...extended.tasks, added] }, 'a subtask was added');
});

/** The task and upload routes, as the person who asked. */
function route(method: string, path: string, body: unknown) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: f.requesterId, org_id: f.orgId, email: 'asha@example.test', role: 'member' } as never);
    await next();
  });
  app.route('/api/tasks', taskRoutes);
  app.route('/api/upload', uploadRoutes);
  return app.request(path, body instanceof FormData
    ? { method, body }
    : { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
}

test('a created task somebody added something to since is not undone', skip, async () => {
  const label = randomUUID();
  await f.client.query(`INSERT INTO labels(id,org_id,name,color) VALUES($1,$2,'Launch','#888888')`, [label, f.orgId]);
  const other = await f.insertTask({ title: 'another task' });
  const file = () => {
    const form = new FormData();
    form.set('file', new File(['notes'], 'notes.txt', { type: 'text/plain' }));
    return form;
  };
  type Made = Awaited<ReturnType<typeof createdTask>>;
  const additions: Record<string, (made: Made, on: string) => Response | Promise<Response>> = {
    label: (_made, on) => route('POST', `/api/tasks/${on}/labels`, { label_id: label }),
    'second assignee': (_made, on) => route('POST', `/api/tasks/${on}/assignees`, { user_id: f.adminId }),
    watcher: (_made, on) => route('POST', `/api/tasks/${on}/watch`, {}),
    file: (_made, on) => route('POST', `/api/upload?task_id=${on}`, file()),
    'dependency of another task': (_made, on) => route('POST', `/api/tasks/${other}/dependencies`, { target_task_id: on, type: 'blocks' }),
    'dependency on another task': (_made, on) => route('POST', `/api/tasks/${on}/dependencies`, { target_task_id: other, type: 'relates_to' }),
    'dependency between its own tasks': (made) => route('POST', `/api/tasks/${made.parent}/dependencies`, { target_task_id: made.child, type: 'relates_to' }),
  };
  const stored = async (statement: string, values: unknown[]) => { await f.client.query(statement, values); return new Response(null); };
  const linked = (on: string, id = randomUUID()) => stored(`INSERT INTO cross_references(id,org_id,source_type,source_id,target_type,target_id,created_by)
    VALUES($1,$2,'module_record',$3,'task',$4,$5)`, [id, f.orgId, `crm:contacts:${randomUUID()}`, on, f.adminId]);
  additions['app record'] = (_made, on) => linked(on);
  additions['file that only names the task'] = (_made, on) => stored(`INSERT INTO files(id,org_id,uploaded_by,filename,mime_type,size_bytes,storage_key,task_id)
    VALUES($1,$2,$3,'old.txt','text/plain',1,$4,$5)`, [randomUUID(), f.orgId, f.adminId, `old/${randomUUID()}`, on]);
  for (const [what, add] of Object.entries(additions)) {
    for (const which of ['parent', 'child'] as const) {
      const made = await createdTask(`${what} on the ${which}`);
      const response = await add(made, made[which]);
      assert.ok(response.ok, `${what}: ${response.status} ${await response.clone().text()}`);
      await refused(made.id, /added/i, made, `${what} on the ${which}`);
    }
  }
  // The record it was asked to link when it made the task is its own; a second one is not.
  for (const second of [true, false]) {
    const made = await createdTask(`with its own record${second ? ' and another' : ''}`);
    const edge = randomUUID();
    await linked(made.parent, edge);
    await f.client.query(`UPDATE agent_actions SET result=result || $2::jsonb WHERE id=$1`, [made.id, JSON.stringify({ linked_record: { edge_id: edge } })]);
    if (second) {
      await linked(made.parent);
      await refused(made.id, /added/i, made, 'a second record');
    } else assert.equal((await undo(made.id)).status, 200, 'its own record');
  }
  await f.client.query('DELETE FROM cross_references WHERE org_id=$1', [f.orgId]);
});

test('a change that does not move the time of a created task still stops its undo', skip, async () => {
  const moved = (id: string) => f.client.query('SELECT updated_at IS DISTINCT FROM created_at AS moved FROM tasks WHERE id=$1', [id]);
  const { executeAction } = await import('../src/lib/agent-actions.js');
  const { rows: [admin] } = await f.client.query('SELECT name FROM users WHERE id=$1', [f.adminId]);
  const key = async (id: string) => {
    const { rows: [task] } = await f.client.query('SELECT p.prefix, t.number FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=$1', [id]);
    return `${task.prefix}-${task.number}`;
  };
  // Defty's own tools write the task and its activity, and leave its time alone.
  const changes: Record<string, (task: string) => [string, Record<string, unknown>]> = {
    status: (task) => ['update_task_status', { task_identifier: task, new_status: 'in_progress' }],
    owner: (task) => ['assign_task', { task_identifier: task, assignee_name: admin.name }],
    date: (task) => ['set_due_date', { task_identifier: task, due_date: '2026-12-31' }],
    priority: (task) => ['set_priority', { task_identifier: task, priority: 'p1' }],
  };
  for (const [what, change] of Object.entries(changes)) {
    const made = await createdTask(`${what} set by Defty`);
    const [name, params] = change(await key(made.child));
    const done = await executeAction(await f.insertAction({ action: name, params, executed: false }), name, params, f.orgId, f.requesterId);
    assert.equal(done.success, true, `${what}: ${JSON.stringify(done)}`);
    await refused(made.id, /changed/i, made, `${what} set by Defty`);
  }
  // A part of it somebody deleted: an undo would count it as its own.
  const shrunk = await createdTask('with a part deleted');
  assert.ok((await route('DELETE', `/api/tasks/${shrunk.child}`, {})).ok);
  await refused(shrunk.id, /subtask/i, { tasks: [shrunk.parent] }, 'a subtask was deleted');
  // What the action wrote about its own tasks is not a later change.
  const untouched = await createdTask('untouched');
  await f.client.query(`INSERT INTO task_activity(id,org_id,task_id,user_id,action,agent_action_id) VALUES($1,$2,$3,$4,'assigned',$5)`,
    [randomUUID(), f.orgId, untouched.parent, f.requesterId, untouched.id]);
  assert.equal((await undo(untouched.id)).status, 200);
  for (const id of untouched.tasks) assert.equal((await moved(id)).rows[0].moved, true, 'an undo moves the time');
});

test('a dependency the action made itself does not stop its undo', skip, async () => {
  const made = await createdTask('with its own dependency');
  const second = await f.insertTask({ title: 'part two', parentId: made.parent });
  // One transaction makes them all, so they carry the same time.
  await f.client.query('UPDATE tasks SET created_at=$2, updated_at=$2 WHERE id=ANY($1::text[])', [[...made.tasks, second], '2026-12-14 10:00:00.123456']);
  await f.client.query(`INSERT INTO task_relationships(id,source_task_id,target_task_id,type,created_at) VALUES($1,$2,$3,'blocks',$4)`,
    [randomUUID(), made.child, second, '2026-12-14 10:00:00.123456']);
  await f.client.query('UPDATE agent_actions SET result=$2::jsonb WHERE id=$1', [made.id, JSON.stringify({ task_id: made.parent, subtasks: [{ id: made.child }, { id: second }] })]);
  assert.equal((await undo(made.id)).status, 200);
});

test('a status or assignee somebody changed since is not undone, also when it was put back', skip, async () => {
  const changed = async (kind: 'status' | 'assignee', activity?: false) => {
    const task = await f.insertTask({ title: `${kind} put back`, status: 'in_progress', assigneeId: f.requesterId });
    const id = await f.insertAction(kind === 'status'
      ? { action: 'update_task_status', params: {}, result: { task_id: task }, beforeState: { status: 'todo', task_id: task }, afterState: { status: 'in_progress', task_id: task }, activity }
      : { action: 'assign_task', params: {}, result: { task_id: task }, beforeState: { assignee_id: null, task_id: task }, afterState: { assignee_id: f.requesterId, task_id: task }, activity });
    return { id, task };
  };
  const current = async (task: string) => (await f.client.query('SELECT status, assignee_id FROM tasks WHERE id=$1', [task])).rows[0];
  for (const [kind, values] of [['status', ['done', 'in_progress']], ['assignee', [f.adminId, f.requesterId]]] as const) {
    const { id, task } = await changed(kind);
    for (const value of values) {
      const response = await route('PATCH', `/api/tasks/${task}`, { [kind === 'status' ? 'status' : 'assignee_id']: value });
      assert.equal(response.status, 200, await response.clone().text());
    }
    await refused(id, /since this action/i, { tasks: [task] }, `${kind} went away and came back`);
    assert.deepEqual(await current(task), { status: 'in_progress', assignee_id: f.requesterId });

    const unlisted = await changed(kind, false);
    await refused(unlisted.id, /did not record/i, { tasks: [unlisted.task] }, `${kind} without its activity`);

    const noOld = await changed(kind);
    await f.client.query(`UPDATE agent_actions SET before_state=before_state - $2 WHERE id=$1`, [noOld.id, kind === 'status' ? 'status' : 'assignee_id']);
    const unknown = await undo(noOld.id);
    assert.equal(unknown.status, 409, `${kind} without its old value`);
    assert.deepEqual(await current(noOld.task), { status: 'in_progress', assignee_id: f.requesterId });

    const gone = await changed(kind);
    await f.client.query('UPDATE tasks SET is_deleted=true WHERE id=$1', [gone.task]);
    const deleted = await undo(gone.id);
    assert.ok(deleted.status === 409 || deleted.status === 404, `${kind} of a deleted task: ${deleted.status}`);
    assert.deepEqual(await current(gone.task), { status: 'in_progress', assignee_id: f.requesterId });

    // Another field changed since is not this action's: the undo still works.
    const beside = await changed(kind);
    assert.equal((await route('PATCH', `/api/tasks/${beside.task}`, { priority: 'p0' })).status, 200);
    assert.equal((await undo(beside.id)).status, 200, `${kind} with only the priority changed`);
  }
});

test('a status undo holds the task for writing but allows a new child to reference it', skip, async () => {
  const task = await f.insertTask({ title: 'Parent', status: 'in_progress' });
  const result = { task_id: task };
  const beforeState = { ...result, status: 'done' };
  const afterState = { ...result, status: 'in_progress' };
  const id = await f.insertAction({ action: 'update_task_status', params: {}, result, beforeState, afterState });
  await db.transaction(async tx => {
    const checked = await checkUndo(tx, 'update_task_status', {
      id, org_id: f.orgId, result, before_state: beforeState, after_state: afterState,
    }, true);
    assert.equal(checked.ok, true);
    // The foreign key of a child takes KEY SHARE. A competing writer must still wait.
    const parent = await f.client.query('SELECT id FROM tasks WHERE org_id=$1 AND id=$2 FOR KEY SHARE NOWAIT', [f.orgId, task]);
    assert.equal(parent.rowCount, 1);
    await assert.rejects(f.client.query('SELECT id FROM tasks WHERE org_id=$1 AND id=$2 FOR NO KEY UPDATE NOWAIT', [f.orgId, task]),
      { code: '55P03' });
  });
});

test('an undo that waits for its task reads the project again once it has it', skip, async () => {
  const parts = { status: 'in_progress', assigneeId: f.requesterId };
  const status = await f.insertTask({ title: 'Status, project gone meanwhile', ...parts });
  const assigned = await f.insertTask({ title: 'Assignee, project gone meanwhile', ...parts });
  const made = await createdTask('Made, project gone meanwhile');
  const waits: Array<[string, string]> = [
    [await f.insertAction({ action: 'update_task_status', params: {}, result: { task_id: status }, beforeState: { status: 'todo', task_id: status }, afterState: { status: 'in_progress', task_id: status } }), status],
    [await f.insertAction({ action: 'assign_task', params: {}, result: { task_id: assigned }, beforeState: { assignee_id: null, task_id: assigned }, afterState: { assignee_id: f.requesterId, task_id: assigned } }), assigned],
    [made.id, made.parent],
  ];
  const { rows: [{ project_id: project }] } = await f.client.query('SELECT project_id FROM tasks WHERE id=$1', [status]);
  for (const [id, task] of waits) {
    await f.client.query('BEGIN');
    try {
      await f.client.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE', [task]);
      const waiting = undo(id);
      const until = Date.now() + 20_000;
      while ((await f.client.query(`SELECT 1 FROM pg_locks waiter
        WHERE NOT waiter.granted AND pg_backend_pid() = ANY(pg_blocking_pids(waiter.pid))
          AND EXISTS (SELECT 1 FROM pg_locks held WHERE held.pid = waiter.pid AND held.granted
            AND held.relation = 'tasks'::regclass AND held.mode = 'RowShareLock')`)).rowCount === 0) {
        assert.ok(Date.now() < until, 'the undo waits for the task');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await f.client.query('UPDATE projects SET is_deleted=true WHERE id=$1', [project]);
      await f.client.query('COMMIT');
      const response = await waiting;
      assert.equal(response.status, 409, await response.clone().text());
      const { rows: [after] } = await f.client.query(
        'SELECT t.status, t.assignee_id, t.is_deleted, a.undone_at FROM tasks t, agent_actions a WHERE t.id=$1 AND a.id=$2', [task, id]);
      assert.equal(after.undone_at, null);
      assert.equal(after.is_deleted, false);
      if (task !== made.parent) assert.deepEqual([after.status, after.assignee_id], ['in_progress', f.requesterId]);
    } finally {
      await f.client.query('ROLLBACK');
      await f.client.query('UPDATE projects SET is_deleted=false WHERE id=$1', [project]);
    }
    assert.equal((await undo(id)).status, 200, 'with the project back, the undo works');
  }
});

test('a done task that an agent took back, and that repeats since, has its next one when the step is undone, once', skip, async () => {
  // Above the numbers that the fixture gives by itself.
  await f.client.query('UPDATE projects SET task_counter=5000 WHERE org_id=$1', [f.orgId]);
  const takenBack = async (title: string) => {
    const task = await f.insertTask({ title, status: 'in_progress' });
    return { task, id: await f.insertAction({ action: 'update_task_status', params: {}, result: { task_id: task }, beforeState: { status: 'done', task_id: task }, afterState: { status: 'in_progress', task_id: task } }) };
  };
  const made = async (task: string) => (await f.client.query('SELECT title, status, recurrence FROM tasks WHERE recurrence_source_id=$1', [task])).rows;
  const repeats = await takenBack('Clean the press');
  assert.equal((await route('PATCH', `/api/tasks/${repeats.task}`, { recurrence: 'weekly' })).status, 200);
  events = [];
  const answers = await Promise.all([undo(repeats.id), undo(repeats.id)]);
  assert.deepEqual(answers.map((one) => one.status).sort(), [200, 400]);
  assert.equal((await f.client.query('SELECT status FROM tasks WHERE id=$1', [repeats.task])).rows[0].status, 'done');
  assert.deepEqual(await made(repeats.task), [{ title: 'Clean the press', status: 'todo', recurrence: 'weekly' }]);
  const [{ id: next, project_id }] = (await f.client.query('SELECT id, project_id FROM tasks WHERE recurrence_source_id=$1', [repeats.task])).rows;
  const told = events.filter((one) => one.event === 'task:created');
  assert.ok(told.length > 0, 'the open screens hear of the next one');
  for (const one of told) assert.deepEqual(one.data, { id: next, project_id });
  assert.equal(new Set(told.map((one) => one.room)).size, told.length, 'once each');

  // The next one was made when the task was done the first time.
  const before = await takenBack('Order paper');
  await f.client.query(`UPDATE tasks SET recurrence='weekly' WHERE id=$1`, [before.task]);
  const second = await f.insertTask({ title: 'Order paper' });
  await f.client.query(`UPDATE tasks SET recurrence='weekly', recurrence_source_id=$2 WHERE id=$1`, [second, before.task]);
  assert.equal((await undo(before.id)).status, 200);
  assert.equal((await made(before.task)).length, 1);

  const once = await takenBack('Just once');
  assert.equal((await undo(once.id)).status, 200);
  assert.deepEqual(await made(once.task), []);
});

test("only Defty's own finished action can be undone, and the check reads the row it holds", skip, async () => {
  const message = await f.insertMessage('From a connected agent');
  const id = await f.insertAction({ action: 'post_message', params: {}, result: { message_id: message, space_id: f.spaceId }, afterState: { message_id: message } });
  const { rows: [{ agent_employee_id: employee }] } = await f.client.query('SELECT agent_employee_id FROM users WHERE id=$1', [forge]);
  await f.client.query('UPDATE agent_actions SET agent_employee_id=$2 WHERE id=$1', [id, employee]);
  const response = await undo(id);
  assert.equal(response.status, 400, await response.clone().text());
  assert.equal((await response.json() as { code: string }).code, 'UNDO_UNSUPPORTED');
  assert.deepEqual((await f.client.query('SELECT a.undone_at, m.is_deleted FROM agent_actions a, messages m WHERE a.id=$1 AND m.id=$2', [id, message])).rows, [{ undone_at: null, is_deleted: false }]);

  // The action fails while the undo waits for its row: the undo sees that, not what it read before.
  const post = await f.insertMessage('Still being written down');
  const late = await f.insertAction({ action: 'post_message', params: {}, result: { message_id: post, space_id: f.spaceId }, afterState: { message_id: post } });
  await f.client.query('BEGIN');
  await f.client.query(`UPDATE agent_actions SET error='It did not work' WHERE id=$1`, [late]);
  const waiting = undo(late);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await f.client.query('COMMIT');
  const refusedLate = await waiting;
  assert.equal(refusedLate.status, 409, await refusedLate.clone().text());
  assert.equal((await refusedLate.json() as { code: string }).code, 'UNDO_NOT_APPLICABLE');
  assert.equal((await f.client.query('SELECT is_deleted FROM messages WHERE id=$1', [post])).rows[0].is_deleted, false);
});

test('an action that finishes while its undo waits is undone only by someone who may open what it made', skip, async () => {
  const hidden = randomUUID();
  await f.client.query(`INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'hidden','private',$3)`, [hidden, f.orgId, f.requesterId]);
  await f.client.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), hidden, f.requesterId]);
  const post = randomUUID();
  await f.client.query(`INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'Between us')`, [post, f.orgId, hidden, f.requesterId]);
  try {
    const id = await f.insertAction({ action: 'post_message', params: {}, executed: false });
    await f.client.query('BEGIN');
    await f.client.query('UPDATE agent_actions SET result=$2::jsonb, after_state=$3::jsonb, executed_at=now() WHERE id=$1',
      [id, JSON.stringify({ message_id: post, space_id: hidden }), JSON.stringify({ message_id: post })]);
    const waiting = f.as(f.adminId, `/api/agent/actions/${id}/undo`, { method: 'POST' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await f.client.query('COMMIT');
    const answer = await waiting;
    assert.equal(answer.status, 404, await answer.clone().text());
    assert.deepEqual((await f.client.query('SELECT a.undone_at, m.is_deleted FROM agent_actions a, messages m WHERE a.id=$1 AND m.id=$2', [id, post])).rows,
      [{ undone_at: null, is_deleted: false }]);
    assert.equal((await undo(id)).status, 200, 'the person who can open the room');
  } finally {
    await f.client.query('DELETE FROM space_members WHERE space_id=$1', [hidden]);
  }
});

test('a refusal names an agent only for a task this person can open', skip, async () => {
  const created = await createdTask('with a part out of sight');
  await f.client.query(`UPDATE tasks SET assignee_id=$2, created_by=$3, metadata='{"visibility":"restricted"}' WHERE id=$1`, [created.child, forge, f.adminId]);
  // The project's lead opens all of its tasks, so this person is not the lead here.
  await f.client.query('UPDATE projects SET lead_id=NULL WHERE org_id=$1', [f.orgId]);
  try {
    await refused(created.id, /^Already handed to an agent\.$/, created, 'a part out of sight');
  } finally {
    await f.client.query('UPDATE projects SET lead_id=$2 WHERE org_id=$1', [f.orgId, f.requesterId]);
  }
  await refused(created.id, /^Already handed to Forge\.$/, created, 'the same part, for the lead who opens it');
  // A recorded id that is no part of the task says nothing about who has that task, and stays.
  const [task, other] = [await f.insertTask({ title: 'on its own' }), await f.insertTask({ title: 'not its part', assigneeId: forge })];
  const id = await f.insertAction({ action: 'create_task', params: {}, result: { task_id: task, subtasks: [{ id: other }] }, afterState: { id: task, status: 'todo' } });
  const answer = await undo(id);
  assert.equal(answer.status, 200, await answer.clone().text());
  assert.equal((await f.client.query('SELECT is_deleted FROM tasks WHERE id=$1', [other])).rows[0].is_deleted, false);
});

test('a refusal names nobody once the task the agent had is deleted', skip, async () => {
  const created = await createdTask('with a deleted part');
  await f.client.query('UPDATE tasks SET assignee_id=$2, is_deleted=true WHERE id=$1', [created.child, forge]);
  await refused(created.id, /^Already handed to an agent\.$/, { tasks: [created.parent] }, 'a deleted part');
});

test('a refusal does not name an agent this person cannot see', skip, async () => {
  const created = await createdTask('for an agent out of sight', forge);
  await f.client.query(`UPDATE org_members SET role='guest' WHERE org_id=$1 AND user_id=$2`, [f.orgId, f.requesterId]);
  try {
    await refused(created.id, /^Already handed to an agent\.$/, created, 'an agent out of sight');
  } finally {
    await f.client.query(`UPDATE org_members SET role='member' WHERE org_id=$1 AND user_id=$2`, [f.orgId, f.requesterId]);
  }
});

test('a task an agent already has is not undone', skip, async () => {
  const created = await createdTask('for the agent', forge);
  await refused(created.id, /^Already handed to Forge\.$/, created, 'created for an agent');
  const task = await f.insertTask({ title: 'given to the agent', assigneeId: forge });
  const assigned = await f.insertAction({
    action: 'assign_task', params: { task_identifier: task }, result: { task_id: task },
    beforeState: { assignee_id: null, task_id: task }, afterState: { assignee_id: forge, task_id: task },
  });
  await refused(assigned, /^Already handed to Forge\.$/, { tasks: [task] }, 'assigned to an agent');
  // Its receipt says so too, and one given to a person says nothing.
  const own = await f.insertTask({ title: 'given to a person', assigneeId: f.adminId });
  const toPerson = await f.insertAction({
    action: 'assign_task', params: { task_identifier: own }, result: { task_id: own },
    beforeState: { assignee_id: null, task_id: own }, afterState: { assignee_id: f.adminId, task_id: own },
  });
  const receipts = await agentActionReceipts({ id: f.requesterId, org_id: f.orgId, role: 'member' }, [assigned, toPerson]);
  assert.equal(receipts.get(assigned)?.handed_to_name, 'Forge');
  assert.equal(receipts.get(assigned)?.can_undo, false);
  assert.equal(receipts.get(toPerson)?.handed_to_name, null);
  await f.client.query(`UPDATE tasks SET created_by=$2, metadata='{"visibility":"restricted"}' WHERE id=$1`, [task, f.adminId]);
  const handedTo = async (id: string) =>
    (await agentActionReceipts({ id: f.requesterId, org_id: f.orgId, role: 'member' }, [id])).get(id)?.handed_to_name;
  // The project's lead opens all of its tasks, so this person is not the lead here.
  await f.client.query('UPDATE projects SET lead_id=NULL WHERE org_id=$1', [f.orgId]);
  try {
    assert.equal(await handedTo(assigned), 'an agent', 'to someone who cannot open the task');
  } finally {
    await f.client.query('UPDATE projects SET lead_id=$2 WHERE org_id=$1', [f.orgId, f.requesterId]);
  }
  // A task made for someone says whom it was made for, not who has it today.
  const made = await f.insertTask({ title: 'made for a person', assigneeId: f.adminId });
  const forPerson = await f.insertAction({ action: 'create_task', params: { assignee_name: 'A person' }, result: { task_id: made }, afterState: { id: made, status: 'todo', assignee_id: f.adminId } });
  const second = await f.insertTask({ title: 'made for the agent', assigneeId: forge });
  const forAgent = await f.insertAction({ action: 'create_task', params: { assignee_name: 'Forge' }, result: { task_id: second }, afterState: { id: second, status: 'todo', assignee_id: forge } });
  await f.client.query('UPDATE tasks SET assignee_id=$2 WHERE id=$1', [made, forge]);
  await f.client.query('UPDATE tasks SET assignee_id=$2 WHERE id=$1', [second, f.adminId]);
  assert.equal(await handedTo(forPerson), null);
  assert.equal(await handedTo(forAgent), 'Forge');
  // Also when only a part of it went to an agent: that is why there is no Undo.
  const whole = await createdTask('made in two parts');
  const parts = (assignee: string) => f.client.query(`UPDATE agent_actions SET after_state=$2::jsonb WHERE id=$1`,
    [whole.id, JSON.stringify({ id: whole.parent, status: 'todo', assignee_id: f.adminId, subtasks: [{ id: whole.child, assignee_id: assignee }] })]);
  await parts(f.adminId);
  assert.equal(await handedTo(whole.id), null);
  await parts(forge);
  assert.equal(await handedTo(whole.id), 'Forge');
  await f.client.query('UPDATE tasks SET is_deleted=true WHERE id=$1', [second]);
  assert.equal(await handedTo(forAgent), 'an agent', 'once the task is deleted');
});

test('a post that was edited or answered is not undone', skip, async () => {
  const post = async (content: string) => {
    const message = await f.insertMessage(content);
    return { message, id: await f.insertAction({ action: 'post_message', params: { content }, result: { message_id: message, space_id: f.spaceId }, afterState: { message_id: message } }) };
  };
  const edited = await post('We launch on Thursday');
  await f.client.query('UPDATE messages SET edited_at=now() WHERE id=$1', [edited.message]);
  await refused(edited.id, /edited/i, edited, 'edited');
  const answered = await post('We launch on Friday');
  const reply = randomUUID();
  await f.client.query('INSERT INTO messages(id,org_id,space_id,user_id,content,parent_id) VALUES($1,$2,$3,$4,$5,$6)', [reply, f.orgId, f.spaceId, f.adminId, 'Great', answered.message]);
  await refused(answered.id, /replied|reply/i, answered, 'answered');
  // The reply is taken back: nothing is lost by undoing the post now.
  await f.client.query('UPDATE messages SET is_deleted=true WHERE id=$1', [reply]);
  assert.equal((await undo(answered.id)).status, 200);
});

test('an undo is logged with it, and everyone who saw the thing sees it go', skip, async () => {
  const entry = async (id: string) => (await f.client.query(
    `SELECT action, actor_id FROM audit_log WHERE org_id=$1 AND metadata->>'action_id'=$2`, [f.orgId, id])).rows;
  const room = `org:${f.orgId}`;

  events = [];
  const created = await createdTask('untouched');
  assert.equal((await undo(created.id)).status, 200);
  assert.deepEqual(await entry(created.id), [{ action: 'undo_create_task', actor_id: f.requesterId }]);
  assert.deepEqual(events.map((sent) => JSON.stringify(sent)).sort(),
    created.tasks.map((id) => JSON.stringify({ room, event: 'task:deleted', data: { id } })).sort());

  events = [];
  const task = await f.insertTask({ title: 'status', status: 'in_progress' });
  const status = await f.insertAction({
    action: 'update_task_status', params: {}, result: { task_id: task },
    beforeState: { status: 'todo', task_id: task }, afterState: { status: 'in_progress', task_id: task },
  });
  assert.equal((await undo(status)).status, 200);
  assert.deepEqual(await entry(status), [{ action: 'undo_update_task_status', actor_id: f.requesterId }]);
  assert.deepEqual(events, [{ room, event: 'task:updated', data: { id: task, changed_fields: ['status'] } }]);

  events = [];
  const message = await f.insertMessage('Posted too early');
  const posted = await f.insertAction({ action: 'post_message', params: {}, result: { message_id: message }, afterState: { message_id: message } });
  assert.equal((await undo(posted)).status, 200);
  assert.deepEqual(await entry(posted), [{ action: 'undo_post_message', actor_id: f.requesterId }]);
  assert.deepEqual(events, [{ room: `space:${f.spaceId}`, event: 'message:deleted', data: { id: message, space_id: f.spaceId } }]);
});

test("an audit entry written in a caller's transaction goes with it, or stops it", skip, async () => {
  const entry = { orgId: f.orgId, actorType: 'user' as const, actorId: f.requesterId, action: 'undo_test', entityType: 'task', entityId: randomUUID() };
  await assert.rejects(db.transaction(async (tx) => { await logAuditEvent(entry, tx); throw new Error('taken back'); }), /taken back/);
  const { rows } = await f.client.query('SELECT id FROM audit_log WHERE org_id=$1 AND entity_id=$2', [f.orgId, entry.entityId]);
  assert.deepEqual(rows, []);
  await assert.rejects(db.transaction((tx) => logAuditEvent({ ...entry, action: null as unknown as string }, tx)), 'a failed entry is not swallowed inside a transaction');
});

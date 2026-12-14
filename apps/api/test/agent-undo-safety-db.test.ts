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
import { logAuditEvent } from '../src/lib/audit.js';
import { db } from '../src/lib/db.js';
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

test('a task an agent already has is not undone', skip, async () => {
  const created = await createdTask('for the agent', forge);
  await refused(created.id, /^Already handed to Forge\.$/, created, 'created for an agent');
  const task = await f.insertTask({ title: 'given to the agent', assigneeId: forge });
  const assigned = await f.insertAction({
    action: 'assign_task', params: { task_identifier: task }, result: { task_id: task },
    beforeState: { assignee_id: null, task_id: task }, afterState: { assignee_id: forge, task_id: task },
  });
  await refused(assigned, /^Already handed to Forge\.$/, { tasks: [task] }, 'assigned to an agent');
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

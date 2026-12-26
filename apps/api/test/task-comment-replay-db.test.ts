// A comment sent again with the same Idempotency-Key, because its first answer
// never arrived, is the comment that is already there: stored once, told once.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { serve, type ServerType } from '@hono/node-server';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Hono } from 'hono';
import { and, eq, inArray, notInArray, sql } from 'drizzle-orm';
import pg from 'pg';
import { agentChannelEvents, agentEmployees, jobQueue, nativeCreateRequests, notifications, orgMembers, orgs, projects, projectSpaces, spaceMembers, spaces, taskActivity, taskComments, tasks, users } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { taskRoutes } from '../src/routes/tasks.js';

const run = randomUUID().slice(0, 8);
const org = randomUUID(), writer = randomUUID(), assignee = randomUUID(), named = randomUUID(), guest = randomUUID();
const agentA = randomUUID(), agentB = randomUUID(), employeeA = randomUUID(), employeeB = randomUUID();
const room = randomUUID(), project = randomUUID(), task = randomUUID(), otherTask = randomUUID();
let server: ServerType;
let base = '';

before(async () => {
  await db.insert(orgs).values({ id: org, name: 'Comment replay', slug: `comment-replay-${run}` });
  await db.insert(users).values([[writer, 'Wren Writer'], [assignee, 'Asa Assigned'], [named, 'Nia Named'], [guest, 'Gil Guest']]
    .map(([id, name]) => ({ id: id!, name: name!, email: `${id}@test.local` })));
  await db.insert(orgMembers).values([writer, assignee, named].map((id) => ({ org_id: org, user_id: id, role: 'member' as const })));
  await db.insert(orgMembers).values({ org_id: org, user_id: guest, role: 'guest' });
  await db.insert(users).values([[agentA, 'Agent A'], [agentB, 'Agent B']].map(([id, name]) => ({ id: id!, name: name!, email: `${id}@test.local`, kind: 'agent' as const, is_agent: true })));
  await db.insert(orgMembers).values([agentA, agentB].map((id) => ({ org_id: org, user_id: id, role: 'member' as const })));
  await db.insert(agentEmployees).values([[employeeA, agentA, 'Agent A'], [employeeB, agentB, 'Agent B']].map(([id, userId, name]) => ({
    id: id!, org_id: org, user_id: userId!, name: name!, slug: `replay-${id}`, role: 'custom' as const, system_prompt: 'Test', is_byoa: true, is_active: true, runtime_kind: 'hermes', created_by: writer,
  })));
  await db.insert(projects).values({ id: project, org_id: org, name: 'Replay', prefix: 'CRP', created_by: writer });
  await db.insert(tasks).values([task, otherTask].map((id, i) => ({
    id, org_id: org, project_id: project, number: i + 1, title: `Task ${i + 1}`, created_by: writer, assignee_id: assignee,
  })));
  // The guest is in the project through its room.
  await db.insert(spaces).values({ id: room, org_id: org, name: 'Replay room', type: 'private', created_by: writer });
  await db.insert(projectSpaces).values({ project_id: project, space_id: room });
  await db.insert(spaceMembers).values({ space_id: room, user_id: guest });
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: c.req.header('x-test-user') ?? writer, org_id: org, email: 'writer@test.local', role: 'member' });
    // The change is made, and the connection ends before its answer.
    if (c.req.header('x-test-drop')) {
      await next();
      const { incoming } = c.env as { incoming: { socket: { destroy: () => void } } };
      incoming.socket.destroy();
      return;
    }
    await next();
  });
  app.route('/tasks', taskRoutes);
  await new Promise<void>((resolve) => { server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  server.close();
  await db.delete(jobQueue).where(sql`${jobQueue.data}->>'orgId' = ${org}`);
  await db.delete(projectSpaces).where(eq(projectSpaces.project_id, project));
  await db.delete(spaceMembers).where(eq(spaceMembers.space_id, room));
  await db.delete(spaces).where(eq(spaces.id, room));
  for (const table of [agentChannelEvents, agentEmployees, notifications, taskComments, taskActivity, tasks, projects, nativeCreateRequests, orgMembers]) await db.delete(table).where(eq(table.org_id, org));
  await db.delete(orgs).where(eq(orgs.id, org));
  await db.delete(users).where(inArray(users.id, [writer, assignee, named, guest, agentA, agentB]));
  await closeDb();
});

function send(taskId: string, content: string, key?: string, { drop = false, user = writer } = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${base}/tasks/${taskId}/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-user': user, ...(key ? { 'idempotency-key': key } : {}), ...(drop ? { 'x-test-drop': '1' } : {}) },
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(text) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(JSON.stringify({ content }));
  });
}
const stored = (content: string) => db.select({ id: taskComments.id }).from(taskComments)
  .where(and(eq(taskComments.org_id, org), eq(taskComments.content, content)));
const told = async (user: string) => (await db.select({ id: notifications.id }).from(notifications)
  .where(and(eq(notifications.org_id, org), eq(notifications.user_id, user)))).length;
const logged = async () => (await db.select({ id: taskActivity.id }).from(taskActivity)
  .where(and(eq(taskActivity.org_id, org), eq(taskActivity.action, 'commented')))).length;

test('a comment whose first answer is lost is stored once and told once, five times out of five', async () => {
  for (let round = 1; round <= 5; round += 1) {
    const content = `<p>@Nia Named round ${round}</p>`;
    const key = randomUUID();
    const before = { assignee: await told(assignee), named: await told(named), logged: await logged() };
    await assert.rejects(send(task, content, key, { drop: true }), 'the answer never arrives');
    assert.equal((await stored(content)).length, 1, 'the server kept it');
    const again = await send(task, content, key);
    assert.equal(again.status, 201);
    assert.equal(again.body.user_name, 'Wren Writer');
    const rows = await stored(content);
    assert.deepEqual(rows.map((row) => row.id), [again.body.id], `round ${round}: one comment`);
    assert.equal(await told(assignee), before.assignee + 1, `round ${round}: the assignee is told once`);
    assert.equal(await told(named), before.named + 1, `round ${round}: the named person is told once`);
    assert.equal(await logged(), before.logged + 1, `round ${round}: one line in the activity`);
  }
});

const noticesOf = async (taskId: string) => (await db.select({ user: notifications.user_id, type: notifications.type }).from(notifications)
  .where(sql`${notifications.metadata}->>'task_id' = ${taskId}`)).map((row) => `${row.type} ${row.user}`).sort();

test('a comment sent again after the server stopped tells everyone who was not told, once', async () => {
  for (const kept of [[], [assignee], [named]]) {
    const taskId = await makeTask({ assignee_id: assignee }), content = '<p>@Nia Named please look</p>', key = randomUUID();
    assert.equal((await send(taskId, content, key)).status, 201);
    const all = [`mention ${named}`, `task_updated ${assignee}`].sort();
    assert.deepEqual(await noticesOf(taskId), all);
    // As the server leaves it when it stops before these notices.
    await db.delete(notifications).where(and(sql`${notifications.metadata}->>'task_id' = ${taskId}`, notInArray(notifications.user_id, kept.length ? kept : [''])));
    await Promise.all(Array.from({ length: 4 }, () => send(taskId, content, key)));
    assert.deepEqual(await noticesOf(taskId), all);
    // Someone who gets the task later is not told of the comment before.
    await db.update(tasks).set({ assignee_id: named }).where(eq(tasks.id, taskId));
    assert.equal((await send(taskId, content, key)).status, 201);
    assert.deepEqual(await noticesOf(taskId), all);
  }
});

test('a comment sent again tells anew for a day only, by the clock of the database', async () => {
  const hours = (count: number) => sql`now() - make_interval(hours => ${count})`;
  for (const [age, again] of [[23, true], [25, false], [24 * 400, false]] as const) {
    const taskId = await makeTask({ assignee_id: agentB }), content = '<p>@Nia Named and @Agent A please look</p>', key = randomUUID();
    const { body } = await send(taskId, content, key);
    const all = { notices: await noticesOf(taskId), agents: (await heard(body.id, taskId)).agents.sort() };
    assert.deepEqual([all.notices.includes(`mention ${named}`), all.agents], [true, [employeeA, employeeB].sort()]);
    // The notices were read, and their time is over.
    await db.delete(notifications).where(sql`${notifications.metadata}->>'task_id' = ${taskId}`);
    await untold(body.id, taskId);
    await db.update(taskComments).set({ created_at: hours(age) }).where(eq(taskComments.id, body.id));
    const answer = await send(taskId, content, key);
    assert.deepEqual([answer.status, answer.body.id, answer.body.content, answer.body.user_name], [201, body.id, content, 'Wren Writer']);
    assert.equal((await stored(content)).filter((row) => row.id === body.id).length, 1);
    assert.deepEqual({ notices: await noticesOf(taskId), agents: (await heard(body.id, taskId)).agents.sort() }, again ? all : { notices: [], agents: [] }, `${age} hours old`);
  }
});

test('the same words written twice as two comments tell twice', async () => {
  const taskId = await makeTask({ assignee_id: assignee });
  for (let i = 0; i < 2; i += 1) assert.equal((await send(taskId, '<p>Ping</p>', randomUUID())).status, 201);
  assert.deepEqual(await noticesOf(taskId), [`task_updated ${assignee}`, `task_updated ${assignee}`]);
});

test('the same comment sent several times at once is one comment, told once', async () => {
  const content = '<p>All at once</p>', key = randomUUID();
  const before = await told(assignee);
  const answers = await Promise.all(Array.from({ length: 5 }, () => send(task, content, key)));
  assert.deepEqual([...new Set(answers.map((answer) => answer.status))], [201]);
  assert.equal(new Set(answers.map((answer) => answer.body.id)).size, 1);
  assert.equal((await stored(content)).length, 1);
  assert.equal(await told(assignee), before + 1);
});

test('a key is for one text of one person on one task, and a comment without a key is always new', async () => {
  const content = '<p>Same words</p>', key = randomUUID();
  const first = await send(task, content, key);
  const changed = await send(task, '<p>Other words</p>', key);
  assert.deepEqual([changed.status, changed.body.code], [409, 'IDEMPOTENCY_CONFLICT']);
  assert.notEqual((await send(otherTask, content, key)).body.id, first.body.id);
  assert.notEqual((await send(task, content, key, { user: named })).body.id, first.body.id);
  assert.equal((await send(task, content, 'bad key')).status, 400);
  const plain = [await send(task, content), await send(task, content)];
  assert.notEqual(plain[0]!.body.id, plain[1]!.body.id);
});

let number = 100;
const makeTask = async (extra: Partial<typeof tasks.$inferInsert> = {}) => {
  const id = randomUUID();
  await db.insert(tasks).values({ id, org_id: org, project_id: project, number: ++number, title: 'Open for now', created_by: writer, ...extra });
  return id;
};
const written = async (taskId: string) => ({
  comments: (await db.select({ id: taskComments.id }).from(taskComments).where(eq(taskComments.task_id, taskId))).length,
  lines: (await db.select({ id: taskActivity.id }).from(taskActivity).where(eq(taskActivity.task_id, taskId))).length,
  told: (await db.select({ id: notifications.id }).from(notifications).where(sql`${notifications.metadata}->>'task_id' = ${taskId}`)).length,
});
/** Sends while `change` is made but not yet saved, and saves it once the sending is on its way. */
async function sendDuring(change: string, taskId: string, content: string, key?: string, user = writer) {
  const other = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await other.connect();
  try {
    await other.query('BEGIN');
    await other.query(change, [taskId]);
    const sending = send(taskId, content, key, { user });
    await Promise.race([sending, new Promise((resolve) => setTimeout(resolve, 500))]);
    await other.query('COMMIT');
    return await sending;
  } finally {
    await other.end();
  }
}
const DELETE_TASK = 'UPDATE tasks SET is_deleted = true WHERE id = $1';
const RESTRICT_TASK = `UPDATE tasks SET metadata = '{"visibility":"restricted"}' WHERE id = $1`;

test('a comment on a deleted task is not found and writes nothing, new or sent again', async () => {
  for (const key of [undefined, randomUUID()]) {
    const gone = await makeTask();
    const answer = await sendDuring(DELETE_TASK, gone, '<p>Too late</p>', key);
    assert.deepEqual([answer.status, answer.body.code], [404, 'NOT_FOUND']);
    assert.deepEqual(await written(gone), { comments: 0, lines: 0, told: 0 });
    assert.equal((await send(gone, '<p>Too late</p>', key)).status, 404);
  }
  for (const during of [true, false]) {
    const gone = await makeTask({ assignee_id: assignee }), key = randomUUID();
    assert.equal((await send(gone, '<p>In time</p>', key)).status, 201);
    const before = await written(gone);
    if (!during) await db.update(tasks).set({ is_deleted: true }).where(eq(tasks.id, gone));
    const again = during ? await sendDuring(DELETE_TASK, gone, '<p>In time</p>', key) : await send(gone, '<p>In time</p>', key);
    assert.deepEqual([again.status, again.body.code], [404, 'NOT_FOUND']);
    assert.deepEqual(await written(gone), before);
  }
});

test('a comment by someone removed meanwhile, or in a project deleted meanwhile, writes nothing, new or sent again', async () => {
  const leaver = randomUUID(), otherProject = randomUUID();
  await db.insert(users).values({ id: leaver, name: 'Lea Leaver', email: `${leaver}@test.local` });
  await db.insert(orgMembers).values({ org_id: org, user_id: leaver, role: 'member' });
  await db.insert(projects).values({ id: otherProject, org_id: org, name: 'Goes', prefix: 'GOE', created_by: writer });
  const remove = `WITH gone AS (UPDATE org_members SET is_active = false WHERE user_id = '${leaver}' RETURNING user_id) UPDATE tasks SET sort_order = sort_order WHERE id = $1`;
  const deleteProject = `WITH gone AS (UPDATE projects SET is_deleted = true WHERE id = '${otherProject}' RETURNING id) UPDATE tasks SET sort_order = sort_order WHERE id = $1`;
  try {
    for (const [change, code, status] of [[remove, 'NOT_FOUND', 404], [deleteProject, 'PROJECT_DELETED', 409]] as const) for (const again of [false, true]) {
      await db.update(orgMembers).set({ is_active: true }).where(eq(orgMembers.user_id, leaver));
      await db.update(projects).set({ is_deleted: false }).where(eq(projects.id, otherProject));
      // Their name on the task alone does not open it to them any more.
      const taskId = await makeTask({ project_id: otherProject, assignee_id: leaver }), key = randomUUID();
      if (again) assert.equal((await send(taskId, '<p>In time</p>', key, { user: leaver })).status, 201);
      const before = await written(taskId);
      const answer = await sendDuring(change, taskId, '<p>In time</p>', key, leaver);
      assert.deepEqual([answer.status, answer.body.code], [status, code]);
      assert.deepEqual(await written(taskId), before);
    }
  } finally {
    await db.delete(nativeCreateRequests).where(eq(nativeCreateRequests.user_id, leaver));
    for (const table of [notifications, taskComments, taskActivity]) await db.delete(table).where(eq(table.org_id, org));
    await db.delete(tasks).where(eq(tasks.project_id, otherProject));
    await db.delete(projects).where(eq(projects.id, otherProject));
    await db.delete(orgMembers).where(eq(orgMembers.user_id, leaver));
    await db.delete(users).where(eq(users.id, leaver));
  }
});

test('a comment sent again by someone who can no longer open the task is not found', async () => {
  // A restricted task, saved while the comment is sent and before it.
  for (const during of [true, false]) {
    const closed = await makeTask(), key = randomUUID();
    assert.equal((await send(closed, '<p>Mine</p>', key, { user: named })).status, 201);
    const before = await written(closed);
    if (!during) await db.update(tasks).set({ metadata: { visibility: 'restricted' } }).where(eq(tasks.id, closed));
    const again = during ? await sendDuring(RESTRICT_TASK, closed, '<p>Mine</p>', key, named) : await send(closed, '<p>Mine</p>', key, { user: named });
    assert.deepEqual([again.status, again.body.code], [404, 'NOT_FOUND']);
    assert.equal((await send(closed, '<p>Another</p>', randomUUID(), { user: named })).status, 404);
    assert.deepEqual(await written(closed), before);
  }
  // A guest who left the room of the project.
  const shared = await makeTask(), key = randomUUID();
  assert.equal((await send(shared, '<p>From a guest</p>', key, { user: guest })).status, 201);
  const before = await written(shared);
  await db.delete(spaceMembers).where(and(eq(spaceMembers.space_id, room), eq(spaceMembers.user_id, guest)));
  assert.equal((await send(shared, '<p>From a guest</p>', key, { user: guest })).status, 404);
  assert.equal((await send(shared, '<p>From a guest</p>', undefined, { user: guest })).status, 404);
  assert.deepEqual(await written(shared), before);
});

const assign = async (taskId: string, to: string | null) => {
  const answer = await fetch(`${base}/tasks/${taskId}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ assignee_id: to }) });
  assert.equal(answer.status, 200, await answer.clone().text());
};
/** Who heard of the comment as the assignee of its task: the people, and the agents that were woken. */
const heard = async (commentId: string, taskId: string) => {
  const events = await db.select({ employee: agentChannelEvents.agent_employee_id }).from(agentChannelEvents)
    .where(and(eq(agentChannelEvents.org_id, org), eq(agentChannelEvents.kind, 'task.commented'), sql`${agentChannelEvents.payload}->>'comment_id' = ${commentId}`));
  const people = await db.select({ user: notifications.user_id }).from(notifications)
    .where(and(eq(notifications.type, 'task_updated'), sql`${notifications.metadata}->>'task_id' = ${taskId}`));
  return { agents: events.map((row) => row.employee), people: people.map((row) => row.user) };
};
/** As the server leaves it when it stops before it tells the assignee. */
const untold = async (commentId: string, taskId: string) => {
  await db.delete(agentChannelEvents).where(and(eq(agentChannelEvents.org_id, org), sql`${agentChannelEvents.payload}->>'comment_id' = ${commentId}`));
  await db.delete(notifications).where(and(eq(notifications.type, 'task_updated'), sql`${notifications.metadata}->>'task_id' = ${taskId}`));
};

for (const [name, from, to] of [
  ['one agent to another', agentA, agentB], ['nobody to a person', null, assignee], ['its writer to a person', writer, assignee], ['nobody to an agent', null, agentB], ['one person to another', named, assignee],
] as const) {
  test(`a comment sent again after its task went from ${name} says nothing of it to the new one`, async () => {
    for (const lost of [false, true]) {
      const taskId = await makeTask({ assignee_id: from }), key = randomUUID();
      const first = await send(taskId, '<p>Before you</p>', key);
      assert.equal(first.status, 201);
      if (lost) await untold(first.body.id, taskId);
      const before = await heard(first.body.id, taskId);
      if (!lost) assert.deepEqual(before.agents, from === agentA ? [employeeA] : []);
      await assign(taskId, to);
      for (let i = 0; i < 2; i += 1) assert.equal((await send(taskId, '<p>Before you</p>', key)).status, 201);
      assert.deepEqual(await heard(first.body.id, taskId), before);
      // The next comment is for the new one.
      const next = await send(taskId, '<p>For you</p>', randomUUID());
      const after = await heard(next.body.id, taskId);
      if (to === agentB) assert.deepEqual(after.agents, [employeeB]);
      else assert.equal(after.people.filter((id) => id === to).length, 1);
    }
  });
}

test('an agent that heard of a comment is not woken again by it, and no other one in its place', async () => {
  const taskId = await makeTask({ assignee_id: agentA }), key = randomUUID();
  const { body } = await send(taskId, '<p>Once</p>', key);
  assert.deepEqual((await heard(body.id, taskId)).agents, [employeeA]);
  await send(taskId, '<p>Once</p>', key);
  assert.deepEqual((await heard(body.id, taskId)).agents, [employeeA]);
  // A change of assignee that left no line in the activity.
  await db.update(tasks).set({ assignee_id: agentB }).where(eq(tasks.id, taskId));
  await send(taskId, '<p>Once</p>', key);
  assert.deepEqual((await heard(body.id, taskId)).agents, [employeeA]);
});

test('an assignee who was not told of a comment is told once when it is sent again', async () => {
  for (const to of [assignee, agentA]) {
    // Given to them before the comment, by a change of its own; other changes after it do not count.
    const taskId = await makeTask(), key = randomUUID();
    await assign(taskId, to);
    const { body } = await send(taskId, '<p>Still yours</p>', key);
    const all = await heard(body.id, taskId);
    assert.deepEqual(all, to === agentA ? { agents: [employeeA], people: [agentA] } : { agents: [], people: [assignee] });
    await untold(body.id, taskId);
    await db.insert(taskActivity).values([{ action: 'priority_changed', field: 'priority' }, { action: 'agent_handoff_queued', field: 'assignee_id' }].map((line) => ({ org_id: org, task_id: taskId, user_id: writer, ...line })));
    await Promise.all(Array.from({ length: 3 }, () => send(taskId, '<p>Still yours</p>', key)));
    assert.deepEqual(await heard(body.id, taskId), all);
  }
});

test('a named agent hears of a comment sent again also when the task has another assignee since', async () => {
  const taskId = await makeTask({ assignee_id: assignee }), key = randomUUID(), content = '<p>@Agent A please look</p>';
  const { body } = await send(taskId, content, key);
  assert.deepEqual((await heard(body.id, taskId)).agents, [employeeA]);
  await untold(body.id, taskId);
  await assign(taskId, agentB);
  await send(taskId, content, key);
  assert.deepEqual(await heard(body.id, taskId), { agents: [employeeA], people: [] });
});

test('the assignee hears of a comment sent again also when it names another agent, who heard of it', async () => {
  const taskId = await makeTask({ assignee_id: agentB }), key = randomUUID(), content = '<p>@Agent A please look</p>';
  const { body } = await send(taskId, content, key);
  const all = [employeeA, employeeB].sort();
  assert.deepEqual((await heard(body.id, taskId)).agents.sort(), all);
  await db.delete(agentChannelEvents).where(eq(agentChannelEvents.agent_employee_id, employeeB));
  await send(taskId, content, key);
  assert.deepEqual((await heard(body.id, taskId)).agents.sort(), all);
});

test('a comment that waited for a change of assignee comes after it, and is told to the new one when it is sent again', async () => {
  for (const to of [assignee, agentB]) {
    const taskId = await makeTask({ assignee_id: named }), key = randomUUID(), content = '<p>After the change</p>';
    const earlier = await send(taskId, '<p>Before the change</p>', randomUUID());
    const other = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await other.connect();
    let answer: Awaited<ReturnType<typeof send>>;
    try {
      const { rows: [{ pid }] } = await other.query('SELECT pg_backend_pid() AS pid');
      await other.query('BEGIN');
      await other.query('UPDATE tasks SET assignee_id = $2 WHERE id = $1', [taskId, to]);
      const sending = send(taskId, content, key);
      // Until the comment waits for this change.
      for (let waits = false; !waits;) {
        waits = (await db.execute(sql`select 1 from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid))`)).rows.length > 0;
      }
      await other.query(`INSERT INTO task_activity (id, org_id, task_id, user_id, action, field, old_value, new_value, created_at)
        VALUES ($1, $2, $3, $4, 'assigned', 'assignee_id', $5, $6, statement_timestamp())`, [randomUUID(), org, taskId, writer, named, to]);
      await other.query('COMMIT');
      answer = await sending;
    } finally {
      await other.end();
    }
    assert.equal(answer.status, 201);
    await untold(answer.body.id, taskId);
    assert.equal((await send(taskId, content, key)).status, 201);
    const again = await heard(answer.body.id, taskId);
    assert.deepEqual(again, to === agentB ? { agents: [employeeB], people: [agentB] } : { agents: [], people: [assignee] });
    const later = await send(taskId, '<p>Later</p>', randomUUID());
    const read = async (part: string) => await (await fetch(`${base}/tasks/${taskId}/${part}`)).json() as Array<{ id: string; action: string }>;
    assert.deepEqual((await read('comments')).map((row) => row.id), [earlier, answer, later].map(({ body }) => body.id));
    assert.deepEqual((await read('activity')).map((row) => row.action).reverse(), ['commented', 'assigned', 'commented', 'commented']);
  }
});

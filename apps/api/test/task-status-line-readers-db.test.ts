/**
 * The line about a task's new status is written in a linked room when everybody who reads the room can open the task.
 *
 * Run: pnpm --filter @deft/api test test/task-status-line-readers-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, beforeEach, test, type TestContext } from 'node:test';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { closeDb } from '../src/lib/db.js';
import { executeActionDirect } from '../src/lib/agent-actions.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { getIO, setupSocket } from '../src/socket.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let olive: string, mo: string, gus: string;

before(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Who reads the line');
  olive = await ws.person('Olive', 'owner');
  mo = await ws.person('Mo');
  gus = await ws.person('Gus', 'guest');
  await ws.task(olive); // makes the project
});
beforeEach(async () => { if (ws) await ws.run(sql`DELETE FROM project_spaces WHERE project_id = ${ws.projectId}`); });
after(async () => {
  if (ws) {
    await ws.run(sql`DELETE FROM project_spaces WHERE project_id = ${ws.projectId}`);
    await ws.drop();
  }
  await closeDb();
});

/** A room linked to the project. */
async function linked(type: 'public' | 'private', members: string[]): Promise<string> {
  const room = await ws.room(type, members);
  await ws.run(sql`INSERT INTO project_spaces (id, project_id, space_id) VALUES (${randomUUID()}, ${ws.projectId}, ${room})`);
  return room;
}
/** Changes the task as Olive. */
async function patch(id: string, body: Record<string, unknown>) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: olive, org_id: ws.orgId, email: `${olive}@test.invalid`, role: 'owner', sid: 's' });
    await next();
  });
  app.route('/', taskRoutes);
  const res = await app.request(`/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal(res.status, 200, await res.clone().text());
}
const lines = async (room: string) => (await ws.run(sql`SELECT content FROM messages WHERE space_id = ${room} ORDER BY created_at`)).rows.map((row) => row.content);
const line = async (id: string, status = 'done') => {
  const { rows: [row] } = await ws.run(sql`SELECT number FROM tasks WHERE id = ${id}`);
  return `Olive changed SHOP-${row!.number} status to ${status}`;
};
const history = async (id: string) => (await ws.run(sql`SELECT new_value FROM task_activity WHERE task_id = ${id} AND action = 'status_changed'`)).rows.map((row) => row.new_value);
/** The rooms a live message was sent to. */
function live(t: TestContext) {
  if (!getIO()) setupSocket(createServer());
  const rooms: string[] = [];
  t.mock.method(getIO()!, 'to', (room: string) => ({ emit: (event: string) => { if (event === 'message:new') rooms.push(room); return true; } }));
  return rooms;
}

test('a restricted task has no line in a room with a guest it does not name; an open one has', options, async (t) => {
  const sent = live(t);
  const room = await linked('private', [olive, gus]);
  const held = await ws.task(olive, { visibleTo: [] });
  await patch(held, { status: 'done' });
  assert.deepEqual([await lines(room), sent, await history(held)], [[], [], ['done']]);

  const open = await ws.task(olive);
  await patch(open, { status: 'done' });
  assert.deepEqual([await lines(room), sent, await history(open)], [[await line(open)], [`space:${room}`], ['done']]);
});

test('a guest the restricted task names reads the line, unless another reader may not', options, async () => {
  const both = await linked('private', [olive, gus]);
  const more = await linked('private', [olive, gus, mo]);
  const id = await ws.task(olive, { visibleTo: [gus] });
  await patch(id, { status: 'done' });
  assert.deepEqual([await lines(both), await lines(more), await history(id)], [[await line(id)], [], ['done']]);
});

test('everybody in the workspace reads a public room, whoever has joined', options, async () => {
  const room = await linked('public', [olive]);
  const held = await ws.task(olive, { visibleTo: [] });
  await patch(held, { status: 'done' });
  assert.deepEqual([await lines(room), await history(held)], [[], ['done']]);
  const open = await ws.task(olive);
  await patch(open, { status: 'done' });
  assert.deepEqual(await lines(room), [await line(open)]);
});

test('each of two linked rooms is asked for itself', options, async (t) => {
  const sent = live(t);
  const all = await linked('private', [olive, mo]);
  const some = await linked('private', [olive, mo, gus]);
  const id = await ws.task(olive, { visibleTo: [mo] });
  await patch(id, { status: 'todo' });
  assert.deepEqual([await lines(all), await lines(some)], [[await line(id, 'todo')], []]);
  assert.deepEqual([sent, await history(id)], [[`space:${all}`], ['todo']]);
});

test('the task counts as the same change leaves it', options, async () => {
  const room = await linked('private', [olive, mo]);
  const closing = await ws.task(olive);
  await patch(closing, { status: 'done', metadata: { visibility: 'restricted' } });
  assert.deepEqual([await lines(room), await history(closing)], [[], ['done']]);
  // Mo could open it only as its assignee.
  const handedOn = await ws.task(olive, { visibleTo: [], assigneeId: mo });
  await patch(handedOn, { status: 'done', assignee_id: olive });
  assert.deepEqual([await lines(room), await history(handedOn)], [[], ['done']]);
  const given = await ws.task(olive, { visibleTo: [] });
  await patch(given, { status: 'done', assignee_id: mo });
  assert.deepEqual([await lines(room), await history(given)], [[await line(given)], ['done']]);
});

test('an agent in a private room counts as a reader, limited to its projects', options, async () => {
  const agent = await ws.agent('Robin', olive);
  const room = await linked('private', [olive, agent.userId]);
  const open = await ws.task(olive);
  await patch(open, { status: 'done' });
  assert.deepEqual(await lines(room), [await line(open)]);
  await ws.run(sql`UPDATE agent_employees SET project_ids = ARRAY['another'] WHERE id = ${agent.id}`);
  const next = await ws.task(olive);
  await patch(next, { status: 'done' });
  assert.deepEqual(await lines(room), [await line(open)]);
});

test('a room nobody reads has no line', options, async () => {
  const room = await linked('private', []);
  const id = await ws.task(olive);
  await patch(id, { status: 'done' });
  assert.deepEqual([await lines(room), await history(id)], [[], ['done']]);
});

test('when the readers cannot be read, the change is saved and no line is written', options, async (t) => {
  const room = await linked('private', [olive]);
  const id = await ws.task(olive);
  // The question itself fails in the database, inside the change.
  const { default: pg } = await import('pg');
  const query = pg.Client.prototype.query as (...args: unknown[]) => unknown;
  let failed = 0;
  t.mock.method(pg.Client.prototype, 'query', function (this: unknown, ...args: any[]) {
    const text: string = typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '';
    if (text.includes('conv.id AS space_id')) {
      failed += 1;
      args[0] = typeof args[0] === 'string' ? 'SELECT 1/0' : Object.assign(args[0], { text: 'SELECT 1/0 WHERE $1::text <> $2::text' });
    }
    return query.apply(this, args);
  });
  await patch(id, { status: 'done' });
  t.mock.restoreAll();
  assert.equal(failed, 1);
  assert.deepEqual([await lines(room), await history(id)], [[], ['done']]);
  assert.equal((await ws.run(sql`SELECT status FROM tasks WHERE id = ${id}`)).rows[0]!.status, 'done');
});

test('a status change through the assistant asks the same', options, async (t) => {
  const sent = live(t);
  const all = await linked('private', [olive]);
  const some = await linked('private', [olive, gus]);
  for (const id of [await ws.task(olive, { visibleTo: [] }), await ws.task(olive)]) {
    const done = await executeActionDirect('update_task_status', { task_identifier: id, new_status: 'done' }, ws.orgId, olive, null, 'auto');
    assert.equal(done.success, true, JSON.stringify(done));
    assert.deepEqual(await history(id), ['done']);
  }
  assert.deepEqual([(await lines(all)).length, (await lines(some)).length], [2, 1]);
  assert.deepEqual(sent.sort(), [`space:${all}`, `space:${all}`, `space:${some}`].sort());
});

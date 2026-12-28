// Deleting a task keeps its subtasks: each becomes a task of its own in the
// list of its project, also one that the person deleting may not see.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { Hono } from 'hono';
import { and, eq, inArray, sql } from 'drizzle-orm';
import pg from 'pg';
import { orgMembers, orgs, projects, spaceMembers, spaces, taskActivity, tasks, users } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { setupSocket } from '../src/socket.js';
import { projectRoutes } from '../src/routes/projects.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { dashboardRoutes } from '../src/routes/dashboard.js';
import { executeToolCall } from '../src/lib/agent-context.js';
import { humanFetch } from '../src/lib/mcp-tools/human/domains/search.js';
import { humanTaskGet } from '../src/lib/mcp-tools/human/domains/tasks.js';

const { io: connectSocket } = createRequire(new URL('../../web/package.json', import.meta.url))('socket.io-client');
const run = randomUUID().slice(0, 8);
const org = randomUUID(), otherOrg = randomUUID(), maker = randomUUID(), colleague = randomUUID(), guest = randomUUID();
const project = randomUUID(), otherProject = randomUUID();
const app = new Hono();
let number = 0;

before(async () => {
  await db.insert(orgs).values([org, otherOrg].map((id, i) => ({ id, name: 'Subtasks', slug: `subtasks-${i}-${run}` })));
  await db.insert(users).values([maker, colleague, guest].map((id) => ({ id, name: `Person ${id.slice(0, 4)}`, email: `${id}@test.local` })));
  await db.insert(orgMembers).values([maker, colleague, guest].map((id) => ({ org_id: org, user_id: id, role: id === guest ? 'guest' as const : 'member' as const })));
  await db.insert(projects).values([[project, org, 'SUB'], [otherProject, otherOrg, 'OTH']].map(([id, org_id, prefix]) => ({ id: id!, org_id: org_id!, name: prefix!, prefix: prefix!, created_by: maker })));
  app.use('*', async (c, next) => {
    c.set('user', { id: c.req.header('x-test-user') ?? maker, org_id: org, email: 'm@test.local', role: 'member' });
    await next();
  });
  app.route('/tasks', taskRoutes);
  app.route('/projects', projectRoutes);
  app.route('/dashboard', dashboardRoutes);
});
after(async () => {
  for (const table of [taskActivity, tasks, projects, orgMembers]) await db.delete(table).where(inArray(table.org_id, [org, otherOrg]));
  await db.delete(spaceMembers).where(inArray(spaceMembers.user_id, [maker, colleague, guest]));
  await db.delete(spaces).where(eq(spaces.org_id, org));
  await db.delete(orgs).where(inArray(orgs.id, [org, otherOrg]));
  await db.delete(users).where(inArray(users.id, [maker, colleague, guest]));
  await closeDb();
});

const make = async (title: string, extra: Partial<typeof tasks.$inferInsert> = {}) => {
  const id = randomUUID();
  await db.insert(tasks).values({ id, org_id: org, project_id: project, number: ++number, title, created_by: maker, ...extra });
  return id;
};
const listed = async (user = maker): Promise<string[]> => {
  const res = await app.request(`/projects/${project}/tasks`, { headers: { 'x-test-user': user } });
  assert.equal(res.status, 200);
  return (await res.json() as Array<{ id: string }>).map((row) => row.id);
};
const row = async (id: string) => (await db.select().from(tasks).where(eq(tasks.id, id)))[0]!;
const history = async (id: string) => (await db.select({ action: taskActivity.action }).from(taskActivity)
  .where(and(eq(taskActivity.task_id, id), eq(taskActivity.org_id, org)))).map((line) => line.action);

test('the subtasks of a deleted task are in the list of the project from then on, each only for who may see it', async () => {
  const parent = await make('Errand');
  const child = await make('Buy tape', { parent_task_id: parent });
  const hidden = await make('Quiet errand', { parent_task_id: parent, created_by: colleague, metadata: { visibility: 'restricted' } });
  const gone = await make('Deleted before', { parent_task_id: parent, is_deleted: true });
  const elsewhere = await make('Another workspace', { parent_task_id: parent, org_id: otherOrg, project_id: otherProject });
  assert.equal((await listed()).includes(child), false);

  assert.equal((await app.request(`/tasks/${parent}`, { method: 'DELETE' })).status, 200);
  const mine = await listed();
  assert.deepEqual([parent, child, hidden, gone].map((id) => mine.includes(id)), [false, true, false, false]);
  assert.equal((await listed(colleague)).includes(hidden), true);
  assert.equal((await row(gone)).is_deleted, true);
  assert.equal((await row(elsewhere)).parent_task_id, parent, 'another workspace is left alone');
  assert.deepEqual([await history(parent), await history(child)], [['deleted'], ['parent_deleted']]);
});

test('a guest is not told that a task was part of another one, on the task page and in their own app', async () => {
  const parent = await make('Secret plan');
  const child = await make('Buy string', { parent_task_id: parent, assignee_id: guest });
  assert.equal((await app.request(`/tasks/${parent}`, { method: 'DELETE' })).status, 200);
  await db.insert(taskActivity).values({ org_id: org, task_id: child, user_id: maker, action: 'title_changed', field: 'title', old_value: 'Buy rope', new_value: 'Buy string' });
  for (const [person, actions] of [[guest, ['title_changed']], [colleague, ['title_changed', 'parent_deleted']]] as const) {
    const res = await app.request(`/tasks/${child}/activity`, { headers: { 'x-test-user': person } });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json() as Array<{ action: string }>).map((line) => line.action), actions);
    const answer = await humanTaskGet({ task_id: child }, { org_id: org, user_id: person, scopes: ['read:tasks'] } as any);
    const { recent_activity: recent } = JSON.parse((answer.content[0] as { text: string }).text) as { recent_activity: Array<{ action: string }> };
    assert.deepEqual(recent.map((line) => line.action), [...actions].reverse());
  }
});

test('a guest does not get the id of a task they may not see, as the parent of theirs or in its history', async () => {
  const parent = await make('Secret plan');
  const child = await make('Buy ribbon', { assignee_id: guest });
  const moved = await app.request(`/tasks/${child}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ parent_task_id: parent }) });
  assert.equal(moved.status, 200, await moved.clone().text());
  assert.deepEqual(await history(child), ['parent_changed']);
  for (const [person, knows] of [[guest, false], [colleague, true]] as const) {
    const ctx = { org_id: org, user_id: person, scopes: ['read:tasks'] } as any;
    const answers = [
      await (await app.request(`/tasks/${child}/activity`, { headers: { 'x-test-user': person } })).text(),
      await (await app.request(`/tasks/${child}`, { headers: { 'x-test-user': person } })).text(),
      ...[await humanFetch({ id: `task:${child}` }, ctx), await humanTaskGet({ task_id: child }, ctx)].map((answer) => (answer.content[0] as { text: string }).text),
    ];
    assert.deepEqual(answers.map((answer) => answer.includes(parent)), Array(4).fill(knows), person === guest ? 'the guest' : 'a member');
    assert.match(answers[2]!, /Buy ribbon/);
  }
});

test('neither Home nor Defty tells a guest that a task was part of another one, nor anyone where a guest reads the answer', async () => {
  const parent = await make('Quiet plan');
  const child = await make(`Buy glue ${run}`, { parent_task_id: parent, assignee_id: guest });
  const key = `SUB-${(await row(child)).number}`;
  assert.equal((await app.request(`/tasks/${parent}`, { method: 'DELETE' })).status, 200);

  const home = async (person: string) => {
    const res = await app.request('/dashboard', { headers: { 'x-test-user': person } });
    assert.equal(res.status, 200);
    return (await res.json() as { recent_activity: Array<{ task_id: string; action: string }> }).recent_activity.filter((line) => line.task_id === child).map((line) => line.action);
  };
  const room = async (type: 'public' | 'private', people: string[]) => {
    const id = randomUUID();
    await db.insert(spaces).values({ id, org_id: org, name: `glue-${id.slice(0, 8)}`, type, created_by: maker });
    await db.insert(spaceMembers).values(people.map((user_id) => ({ space_id: id, user_id })));
    return id;
  };
  const withGuest = await room('private', [maker, colleague, guest]), members = await room('private', [maker, colleague]);
  const says = async (tool: string, params: Record<string, unknown>, person: string, conversation?: string) => {
    const { result } = await executeToolCall(tool, params, org, person, conversation);
    assert.equal((result as { error?: string }).error, undefined, `${tool}: ${JSON.stringify(result)}`);
    return JSON.stringify(result).includes('parent_deleted');
  };
  assert.deepEqual([await home(guest), await home(colleague)], [[], ['parent_deleted']]);
  for (const [tool, params] of [['get_task_detail', { task_identifier: key }], ['get_project_progress', { project_name: 'SUB' }]] as const) {
    assert.deepEqual(
      [await says(tool, params, guest), await says(tool, params, colleague), await says(tool, params, colleague, members), await says(tool, params, colleague, withGuest)],
      [false, true, true, false], tool);
  }
  assert.equal(await says('get_user_activity', { user_name: `Person ${maker.slice(0, 4)}` }, colleague), true);
});

test('the open list of a guest reads a task again when its parent was deleted, and is not told why', async () => {
  const server = createServer();
  const exp = Math.floor(Date.now() / 1000) + 600;
  const sockets = setupSocket(server, {
    verifyAccess: async (id: string) => ({ id, org_id: org, email: `${id}@test.local`, sid: id, exp }) as any,
    requireMembership: async (_org: string, id: string) => ({ role: id === guest ? 'guest' : 'member' }) as any,
    getSpaceAccess: async () => undefined,
    recordLastSeen: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const clients: Array<{ close: () => void }> = [];
  const told = async (id: string) => {
    const client = connectSocket(`http://127.0.0.1:${(server.address() as { port: number }).port}`, { auth: { token: id }, transports: ['websocket'], reconnection: false });
    clients.push(client);
    const ready = new Promise((resolve) => client.once('presence:init', resolve));
    const heard = new Promise<unknown>((resolve) => client.once('task:bulk_updated', resolve));
    await ready;
    return { heard };
  };
  try {
    const parent = await make('Quiet plan too');
    const child = await make('Buy pins', { parent_task_id: parent, assignee_id: guest });
    const [forGuest, forMember] = [await told(guest), await told(colleague)];
    assert.equal((await app.request(`/tasks/${parent}`, { method: 'DELETE' })).status, 200);
    assert.deepEqual(await forGuest.heard, { task_ids: [child] });
    assert.deepEqual(await forMember.heard, { task_ids: [child], changed_fields: ['parent_task_id'] });
  } finally {
    for (const client of clients) client.close();
    await new Promise<void>((resolve) => { void sockets.close(() => resolve()); });
  }
});

test('several tasks deleted together keep the subtasks that are not among them', async () => {
  const first = await make('First'), second = await make('Second');
  const kept = await make('Kept', { parent_task_id: first });
  const chosen = await make('Chosen too', { parent_task_id: second });
  const res = await app.request('/tasks/bulk-delete', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ task_ids: [first, second, chosen] }),
  });
  assert.equal(res.status, 200);
  const shown = await listed();
  assert.deepEqual([first, second, chosen, kept].map((id) => shown.includes(id)), [false, false, false, true]);
  assert.deepEqual([(await row(chosen)).is_deleted, (await row(kept)).is_deleted], [true, false]);
  assert.deepEqual(await history(chosen), ['deleted']);
});

test('a task that may not be deleted keeps its subtasks where they are', async () => {
  const parent = await make('Not yours');
  const child = await make('Part of it', { parent_task_id: parent });
  assert.equal((await app.request(`/tasks/${parent}`, { method: 'DELETE', headers: { 'x-test-user': colleague } })).status, 403);
  assert.equal((await row(child)).parent_task_id, parent);
});

test('a subtask of a subtask stays under it when the task above both is deleted', async () => {
  const top = await make('Top'), middle = await make('Middle', { parent_task_id: top });
  const lowest = await make('Lowest', { parent_task_id: middle });
  assert.equal((await app.request(`/tasks/${top}`, { method: 'DELETE' })).status, 200);
  assert.deepEqual([(await row(middle)).parent_task_id, (await row(lowest)).parent_task_id], [null, middle]);
  assert.deepEqual([await history(middle), await history(lowest)], [['parent_deleted'], []]);
  const shown = await listed();
  assert.deepEqual([top, middle, lowest].map((id) => shown.includes(id)), [false, true, false], 'it is listed in the task it belongs to');
});

/** Asks to delete `ids` while `changes` are made but not yet saved, and saves them once the asking waits for them. */
async function deleteDuring(changes: Array<[text: string, id: string]>, ids: string[]) {
  const other = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await other.connect();
  try {
    const { rows: [{ pid }] } = await other.query('SELECT pg_backend_pid() AS pid');
    await other.query('BEGIN');
    for (const [text, id] of changes) await other.query(text, [id]);
    const asking = app.request('/tasks/bulk-delete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ task_ids: ids }) });
    for (let waits = false; !waits;) {
      waits = (await db.execute(sql`select 1 from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid))`)).rows.length > 0;
    }
    await other.query('COMMIT');
    const answer = await asking;
    return { status: answer.status, body: await answer.json() as Record<string, unknown> };
  } finally {
    await other.end();
  }
}
const GONE = 'UPDATE tasks SET is_deleted = true WHERE id = $1';
const CLOSED = `UPDATE tasks SET assignee_id = NULL, metadata = '{"visibility":"restricted"}' WHERE id = $1`;

test('several tasks deleted together: the answer names those that this deleted, and no other', async () => {
  const theirs = () => make('Of a colleague', { created_by: colleague, assignee_id: maker });
  const NOT_FOUND = { error: 'One or more tasks were not found or are not accessible', code: 'TASK_NOT_FOUND' };

  // One goes by somebody else, the other is closed to this person at the same moment.
  const gone = await make('Goes'), closed = await theirs();
  assert.deepEqual(await deleteDuring([[GONE, gone], [CLOSED, closed]], [gone, closed]), { status: 404, body: NOT_FOUND });
  assert.deepEqual([(await row(closed)).is_deleted, await history(gone), await history(closed)], [false, [], []]);

  const mine = await make('Mine'), closedToo = await theirs();
  assert.deepEqual(await deleteDuring([[CLOSED, closedToo]], [closedToo, mine]), { status: 200, body: { success: true, deleted: 1, deleted_ids: [mine] } });
  assert.deepEqual([(await row(mine)).is_deleted, (await row(closedToo)).is_deleted], [true, false]);

  const goneToo = await make('Goes too'), left = await make('Left');
  assert.deepEqual(await deleteDuring([[GONE, goneToo]], [goneToo, left]), { status: 200, body: { success: true, deleted: 1, deleted_ids: [left] } });
  assert.deepEqual([await history(goneToo), await history(left)], [[], ['deleted']]);
});

test('a task deleted twice at the same moment is told once, with its project', async () => {
  const told: string[] = [], places: unknown[] = [];
  const server = createServer();
  const sockets = setupSocket(server);
  const emit = sockets.sockets.adapter.broadcast;
  sockets.sockets.adapter.broadcast = function (packet, options) {
    const [event, payload] = packet.data as [string, { id: string; project_id?: string }];
    if (event === 'task:deleted') { told.push(payload.id); places.push(payload.project_id); }
    return emit.call(this, packet, options);
  };
  const first = await make('Deleted twice'), second = await make('Deleted once');
  const other = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await other.connect();
  try {
    await other.query('BEGIN');
    await other.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE', [first]);
    const alone = app.request(`/tasks/${first}`, { method: 'DELETE' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const together = app.request('/tasks/bulk-delete', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ task_ids: [first, second] }),
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await other.query('COMMIT');
    assert.deepEqual([(await alone).status, (await together).status], [200, 200]);
  } finally {
    await other.end();
    await new Promise<void>((resolve) => { void sockets.close(() => resolve()); });
  }
  assert.deepEqual(told.sort(), [first, second].sort());
  assert.deepEqual(places, [project, project]);
  assert.deepEqual(await history(first), ['deleted']);
});

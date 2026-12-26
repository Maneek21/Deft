/**
 * What one person, Defty or a connected app changes is told to the open screens of the others.
 *
 * Every event is read over real sockets: who hears it, how often, and that it carries ids only.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/live-changes-db.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import pg from 'pg';
import { setupSocket } from '../src/socket.js';
import { executeActionDirect } from '../src/lib/agent-actions.js';
import { executeTaskUpdate, messagePost } from '../src/lib/mcp-tools/writes.js';
import { humanCommentOnTask, humanTaskCreate, humanTaskTransition, humanTaskUpdate } from '../src/lib/mcp-tools/human/domains/tasks.js';
import { closeTasksForMergedPR } from '../src/workers/github-sync.js';
import { handleWorkflowExecute } from '../src/workers/handlers/workflow-execute.js';

const { io: connectSocket } = createRequire(new URL('../../web/package.json', import.meta.url))('socket.io-client');

const stamp = Date.now();
const ORG = `live-org-${stamp}`;
const MIRA = `live-mira-${stamp}`;
const JONAH = `live-jonah-${stamp}`;
/** Sees neither the project nor the private room. */
const GUEST = `live-guest-${stamp}`;
const PEOPLE = [MIRA, JONAH, GUEST];
const PROJECT = randomUUID();
const PREFIX = `L${String(stamp).slice(-5)}`;
const ROOM = randomUUID();
const exp = Math.floor(Date.now() / 1000) + 3600;

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
const q = (text: string, values: unknown[] = []) => pool.query(text, values);

type Heard = Array<{ event: string; data: any }>;
const heard: Record<string, Heard> = {};
const clients: any[] = [];
let stop = async () => {};

before(async () => {
  await q('INSERT INTO orgs (id, name, slug) VALUES ($1, $1, $1)', [ORG]);
  for (const id of PEOPLE) {
    await q('INSERT INTO users (id, email, name, is_agent) VALUES ($1, $2, $3, false)', [id, `${id}@test.local`, id.split('-')[1]]);
    await q('INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, true)', [ORG, id, id === GUEST ? 'guest' : 'member']);
  }
  await q("INSERT INTO projects (id, org_id, name, prefix, created_at, updated_at) VALUES ($1, $2, 'Harbor fair', $3, NOW(), NOW())", [PROJECT, ORG, PREFIX]);
  await q("INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'stage plan', 'private', $3)", [ROOM, ORG, MIRA]);
  for (const id of [MIRA, JONAH]) await q('INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)', [ROOM, id]);

  const server = createServer();
  const sockets = setupSocket(server, {
    // 'jonah:phone' is another window of the same person.
    verifyAccess: async (token: string) => ({ id: token.split(':')[0], org_id: ORG, email: 'x@test.local', sid: token, exp }) as any,
    recordLastSeen: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  for (const [name, token] of [['mira', MIRA], ['jonah', JONAH], ['phone', `${JONAH}:phone`], ['guest', GUEST]] as const) {
    const client = connectSocket(`http://127.0.0.1:${port}`, { auth: { token }, transports: ['websocket'], reconnection: false });
    clients.push(client);
    const events: Heard = heard[name] = [];
    client.onAny((event: string, data: unknown) => events.push({ event, data }));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no presence:init for ${name}`)), 5_000);
      client.once('presence:init', () => { clearTimeout(timer); resolve(); });
    });
    if (name !== 'guest') await new Promise<void>((resolve) => client.emit('space:join', ROOM, () => resolve()));
  }
  stop = async () => {
    for (const client of clients) client.close();
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
  };
});

after(async () => {
  await stop();
  await q('DELETE FROM orgs WHERE id = $1', [ORG]).catch(() => undefined);
  await pool.end();
});

const told = (name: string, event: string, match: (data: any) => boolean = () => true) =>
  heard[name]!.filter((one) => one.event === event && match(one.data)).map((one) => one.data);
async function waitFor(check: () => boolean, label: string) {
  const until = Date.now() + 5_000;
  while (!check() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(check(), `not heard: ${label}`);
}
/** Whatever was still on its way has come. */
const quiet = () => new Promise((resolve) => setTimeout(resolve, 250));

async function call(actor: string, method: string, path: string, body?: unknown) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: actor, org_id: ORG, email: `${actor}@test.local`, sid: `sid-${actor}`, role: actor === GUEST ? 'guest' : 'member' });
    await next();
  });
  app.route('/api/tasks', (await import('../src/routes/tasks.js')).taskRoutes);
  app.route('/api/upload', (await import('../src/routes/upload.js')).uploadRoutes);
  app.route('/api/spaces', (await import('../src/routes/spaces.js')).spaceRoutes);
  app.route('/api/messages', (await import('../src/routes/messages.js')).messageRoutes);
  app.route('/api/bookmarks', (await import('../src/routes/bookmarks.js')).bookmarkRoutes);
  const form = body instanceof FormData;
  const res = await app.request(path, {
    method,
    ...(body === undefined ? {} : form ? { body: body as FormData } : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
  const text = await res.text();
  return { status: res.status, json: (() => { try { return JSON.parse(text); } catch { return text; } })() as any, text };
}

const newTask = async (title: string) => {
  const made = await call(MIRA, 'POST', `/api/tasks/project/${PROJECT}`, { title });
  assert.equal(made.status, 201, made.text);
  await waitFor(() => told('jonah', 'task:created', (data) => data.id === made.json.id).length === 1, 'the new task');
  return made.json as { id: string; number: number };
};
const updates = (name: string, id: string, field: string) => told(name, 'task:updated', (data) => data.id === id && data.changed_fields?.includes(field));
const app = (user: string) => ({ org_id: ORG, user_id: user, role: 'member' as const, scopes: ['write:tasks', 'read:tasks'] });
const payload = (result: { content: Array<{ text?: string }>; isError?: boolean }) => {
  assert.ok(!result.isError, result.content[0]?.text);
  return JSON.parse(result.content[0]!.text!);
};

test('a status Defty sets is told to the open screens, once and only when it changed', async () => {
  const task = await newTask('Hang the banners');
  const move = () => executeActionDirect('update_task_status', { task_identifier: `${PREFIX}-${task.number}`, new_status: 'in_progress' }, ORG, MIRA, null, 'quick');
  const moved = await move();
  assert.equal(moved.success, true, moved.error);
  for (const name of ['mira', 'jonah']) await waitFor(() => updates(name, task.id, 'status').length === 1, `the status, by ${name}`);
  assert.deepEqual(updates('jonah', task.id, 'status'), [{ id: task.id, project_id: PROJECT, changed_fields: ['status'] }], 'ids and the name of the field');
  await move();
  await quiet();
  assert.equal(updates('jonah', task.id, 'status').length, 1, 'the same status again is no change');
  assert.equal(updates('guest', task.id, 'status').length, 0, 'a guest who may not see the task hears nothing');
});

test("a task made in a person's own app is on the open boards, and whoever it is for is told", async () => {
  const key = randomUUID();
  const make = () => humanTaskCreate({
    title: 'Order the lanterns', project_id: PROJECT, assignee_id: JONAH, idempotency_key: key,
    subtasks: [{ title: 'Count the hooks' }, { title: 'Ask for a quote', assignee_name: 'mira' }],
  }, app(MIRA));
  const made = payload(await make());
  const ids = [made.id, ...made.subtasks.map((one: { id: string }) => one.id)];
  assert.equal(ids.length, 3);
  for (const id of ids) await waitFor(() => told('jonah', 'task:created', (data) => data.id === id).length === 1, `task ${id}`);
  assert.deepEqual(told('jonah', 'task:created', (data) => data.id === made.id), [{ id: made.id, project_id: PROJECT }]);
  const notices = (name: string) => told(name, 'notification:new', (data) => ids.includes(data.metadata?.task_id));
  await waitFor(() => notices('jonah').length === 1, 'the notice');
  assert.equal(notices('jonah')[0].type, 'task_assigned');
  assert.equal(notices('jonah')[0].title, `mira assigned you ${PREFIX}-${made.number}`);
  assert.equal(notices('jonah')[0].body, 'Order the lanterns');
  await make();
  await quiet();
  assert.equal(told('jonah', 'task:created', (data) => data.id === made.id).length, 1, 'the same request again makes and says nothing');
  assert.equal(notices('jonah').length, 1);
  assert.equal(notices('mira').length, 0, 'nobody is told of their own task');
  assert.equal(told('guest', 'task:created').length, 0);
});

test('a new comment is told to the open task, whoever wrote it', async () => {
  const task = await newTask('Book the band');
  const comments = () => updates('jonah', task.id, 'comments');
  const typed = await call(MIRA, 'POST', `/api/tasks/${task.id}/comments`, { content: '<p>They want a deposit</p>' });
  assert.equal(typed.status, 201, typed.text);
  await waitFor(() => comments().length === 1, 'a typed comment');
  assert.deepEqual(comments()[0], { id: task.id, project_id: PROJECT, changed_fields: ['comments'] }, 'no text');

  payload(await humanCommentOnTask({ task_id: task.id, content: 'The deposit is **paid**' }, app(MIRA)));
  await waitFor(() => comments().length === 2, "a comment from a person's own app");

  const said = await executeActionDirect('comment_on_task', { task_identifier: `${PREFIX}-${task.number}`, content: 'Noted' }, ORG, MIRA, null, 'quick');
  assert.equal(said.success, true, said.error);
  await waitFor(() => comments().length === 3, 'a comment by Defty');

  await quiet();
  assert.equal(comments().length, 3, 'each once');
  assert.equal(updates('guest', task.id, 'comments').length, 0);
});

test('a file put on a task is told to the open task, as a removed one is', async () => {
  const task = await newTask('Print the map');
  const form = new FormData();
  form.set('file', new File(['north is up'], 'map.txt', { type: 'text/plain' }));
  const sent = await call(MIRA, 'POST', `/api/upload?task_id=${task.id}`, form);
  assert.equal(sent.status, 201, sent.text);
  await waitFor(() => updates('jonah', task.id, 'attachments').length === 1, 'the file');
  assert.deepEqual(updates('jonah', task.id, 'attachments'), [{ id: task.id, project_id: PROJECT, changed_fields: ['attachments'] }]);
  assert.equal(updates('guest', task.id, 'attachments').length, 0);
});

const post = async (actor: string, content: string, parent_id?: string) => {
  const sent = await call(actor, 'POST', `/api/messages/${ROOM}`, { content, ...(parent_id ? { parent_id } : {}) });
  assert.equal(sent.status, 201, sent.text);
  return sent.json as { id: string };
};

test("reading a room is told to the person's own windows only", async () => {
  const message = await post(MIRA, 'The stage is up');
  const read = (name: string) => told(name, 'space:read', (data) => data.space_id === ROOM);
  assert.equal((await call(JONAH, 'POST', `/api/spaces/${ROOM}/read`)).status, 200);
  await waitFor(() => read('phone').length === 1, 'the whole room');
  const next = await post(MIRA, 'The lights are up');
  assert.equal((await call(JONAH, 'POST', `/api/spaces/${ROOM}/read`, { through: next.id })).status, 200);
  await waitFor(() => read('phone').length === 2, 'read up to a message');
  // Read again with nothing new: the whole room, up to the same message, and up to an earlier one.
  for (const body of [undefined, { through: next.id }, { through: message.id }]) assert.equal((await call(JONAH, 'POST', `/api/spaces/${ROOM}/read`, body)).status, 200);
  assert.deepEqual(read('phone')[1], { space_id: ROOM });
  assert.equal((await call(GUEST, 'POST', `/api/spaces/${ROOM}/read`)).status, 403);
  await quiet();
  assert.equal(read('phone').length, 2, 'nothing new was read');
  for (const name of ['mira', 'guest']) assert.equal(read(name).length, 0, name);
});

test('a room with a new name is told to the people who can open it', async () => {
  const renamed = await call(MIRA, 'PATCH', `/api/spaces/${ROOM}`, { name: 'stage crew' });
  assert.equal(renamed.status, 200, renamed.text);
  await waitFor(() => told('jonah', 'space:updated').length === 1, 'the new name');
  assert.deepEqual(told('jonah', 'space:updated'), [{ id: ROOM }], 'only the id: the name is read through the list');
  assert.equal((await call(JONAH, 'PATCH', `/api/spaces/${ROOM}`, { name: 'mine' })).status, 403);
  assert.equal((await call(MIRA, 'PATCH', `/api/spaces/${ROOM}`, { name: 'stage crew' })).status, 200);
  await quiet();
  assert.equal(told('jonah', 'space:updated').length, 1, 'neither a refused change nor the same name again says anything');
  assert.equal(told('guest', 'space:updated').length, 0);
});

test("reading a thread is told to the person's own windows, with whether something in it is still unread", async () => {
  const root = await post(MIRA, 'Who brings the ladder?');
  const first = await post(MIRA, 'The tall one', root.id);
  const second = await post(MIRA, 'By noon', root.id);
  await post(JONAH, 'Thanks', root.id); // Their own reply is never unread to them.
  const read = (name: string) => told(name, 'thread:read', (data) => data.parent_id === root.id);
  for (const [body, unread] of [[{ through: first.id }, true], [{ through: second.id }, false], [undefined, false]] as const) {
    const before = read('phone').length;
    assert.equal((await call(JONAH, 'POST', `/api/messages/${root.id}/thread-read`, body)).status, 200);
    await waitFor(() => read('phone').length === before + 1, 'the thread');
    assert.deepEqual(read('phone').at(-1), { parent_id: root.id, space_id: ROOM, unread });
    const listed = (await call(JONAH, 'GET', `/api/messages/${ROOM}`)).json.messages.find((one: { id: string }) => one.id === root.id);
    assert.equal(listed.has_unread_thread_replies, unread, 'as the list says it');
  }
  await quiet();
  assert.equal(read('mira').length, 0);
});

test("saving a message and taking it out of Saved is told to the person's own windows", async () => {
  const message = await post(MIRA, 'Gate code changes on Friday');
  const saved = (name: string) => told(name, 'bookmark:changed', (data) => data.message_id === message.id).map((data) => data.saved);
  assert.equal((await call(JONAH, 'POST', '/api/bookmarks', { message_id: message.id, space_id: ROOM })).status, 201);
  assert.equal((await call(JONAH, 'DELETE', `/api/bookmarks/${message.id}`)).status, 200);
  await waitFor(() => saved('phone').length === 2, 'both changes');
  assert.deepEqual(saved('phone'), [true, false]);
  assert.equal((await call(JONAH, 'DELETE', `/api/bookmarks/${message.id}`)).status, 404);
  await quiet();
  assert.equal(saved('phone').length, 2, 'nothing changed the second time');
  assert.equal(saved('mira').length, 0);
});

let made: Promise<string> | undefined;
/** An agent employee in the room, made once. */
const agent = () => made ??= (async () => {
  const bot = `live-bot-${stamp}`;
  await q("INSERT INTO users (id, email, name, is_agent, kind) VALUES ($1, $2, 'Scout', true, 'agent')", [bot, `${bot}@test.local`]);
  await q("INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'member', true)", [ORG, bot]);
  await q('INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)', [ROOM, bot]);
  await q("INSERT INTO agent_employees (id, org_id, user_id, slug, name, role, system_prompt, created_by) VALUES ($1, $2, $1, $1, 'Scout', 'custom', '', $3)", [bot, ORG, MIRA]);
  return bot;
})();
const as = (bot: string) => ({ org_id: ORG, employee_id: bot, employee_slug: bot, trust_level: 'autonomous' }) as any;

test("a thread reply from an agent's older tool arrives whole, with the thread's new count", async () => {
  const bot = await agent();
  const root = await post(MIRA, 'Is the power on?');
  const answer = await messagePost({ caller_employee_slug: bot, space_id: ROOM, content: 'Yes, all three lines', parent_id: root.id },
    as(bot));
  const reply = payload(answer);
  await waitFor(() => told('jonah', 'thread:updated', (data) => data.parent_id === root.id).length === 1, 'the count');
  assert.equal(told('jonah', 'thread:updated', (data) => data.parent_id === root.id)[0].reply_count, 1);
  const [arrived, ...more] = told('jonah', 'message:new', (data) => data.id === reply.id);
  assert.equal(more.length, 0);
  assert.deepEqual([arrived.user_name, arrived.user_kind, arrived.content, arrived.reactions, 'user_avatar' in arrived], ['Scout', 'agent', 'Yes, all three lines', [], true]);
});

/** Every update of the task Jonah heard, once no more is coming. */
const allUpdates = async (id: string) => {
  await quiet();
  return told('jonah', 'task:updated', (data) => data.id === id);
};
const update = (id: string, ...changed_fields: string[]) => ({ id, project_id: PROJECT, changed_fields });

test("a task changed or moved on from a person's own app is told once, with what changed", async () => {
  const task = await newTask('Paint the gate');
  payload(await humanTaskUpdate({ task_id: task.id, patch: { title: 'Paint both gates', priority: 'p1' } }, app(MIRA)));
  const [first, ...more] = await allUpdates(task.id);
  assert.equal(more.length, 0);
  assert.deepEqual([first.id, first.project_id, [...first.changed_fields].sort()], [task.id, PROJECT, ['priority', 'title']]);
  payload(await humanTaskTransition({ task_id: task.id, status: 'in_progress' }, app(MIRA)));
  assert.deepEqual((await allUpdates(task.id)).slice(1), [update(task.id, 'status')]);
  payload(await humanTaskTransition({ task_id: task.id, status: 'in_progress' }, app(MIRA)));
  payload(await humanTaskUpdate({ task_id: task.id, patch: { title: 'Paint both gates' } }, app(MIRA)));
  assert.equal((await allUpdates(task.id)).length, 2, 'the same values again say nothing');
  assert.equal(updates('guest', task.id, 'status').length, 0);
});

test('a task an agent changes is told once, also when it changes the status and adds a comment', async () => {
  const ctx = as(await agent());
  const task = await newTask('Rent the tent');
  payload(await executeTaskUpdate({ caller_employee_slug: ctx.employee_slug, task_id: task.id, patch: { priority: 'p0' } }, ctx, { skipReceipt: true }));
  assert.deepEqual(await allUpdates(task.id), [update(task.id, 'priority')]);
  payload(await executeTaskUpdate({ caller_employee_slug: ctx.employee_slug, task_id: task.id, patch: { status: 'in_progress', comment: 'They can deliver' } }, ctx, { skipReceipt: true }));
  assert.deepEqual((await allUpdates(task.id)).slice(1), [update(task.id, 'status', 'comments')]);
  payload(await executeTaskUpdate({ caller_employee_slug: ctx.employee_slug, task_id: task.id, patch: { description: 'White, ten metres' } }, ctx, { skipReceipt: true }));
  assert.equal((await allUpdates(task.id)).length, 2, 'the text has its own event');
  assert.equal(told('jonah', 'task:description_changed', (data) => data.id === task.id).length, 1);
});

test('finishing a repeating task tells of the next one, once, whoever finishes it and wherever', async (t) => {
  const bot = as(await agent());
  const repeating = async (title: string) => {
    const task = await newTask(title);
    await q("UPDATE tasks SET recurrence = 'weekly', due_date = NOW(), status = 'in_progress' WHERE id = $1", [task.id]);
    return task;
  };
  const next = async (id: string) => (await q('SELECT id FROM tasks WHERE recurrence_source_id = $1', [id])).rows.map((row) => row.id as string);
  const status = (value: string) => ({ status: value });
  const ways: Array<[string, (task: { id: string; number: number }, to: string) => Promise<unknown>]> = [
    ['the task page', async (task, to) => { const res = await call(MIRA, 'PATCH', `/api/tasks/${task.id}`, status(to)); assert.equal(res.status, 200, res.text); }],
    ['many at once', async (task, to) => { const res = await call(MIRA, 'PATCH', '/api/tasks/bulk', { task_ids: [task.id], updates: status(to) }); assert.equal(res.status, 200, res.text); }],
    ['Defty', async (task, to) => { const done = await executeActionDirect('update_task_status', { task_identifier: `${PREFIX}-${task.number}`, new_status: to }, ORG, MIRA, null, 'quick'); assert.equal(done.success, true, done.error); }],
    ["a change from a person's own app", async (task, to) => { payload(await humanTaskUpdate({ task_id: task.id, patch: status(to) }, app(MIRA))); }],
    ["a move from a person's own app", async (task, to) => { payload(await humanTaskTransition({ task_id: task.id, status: to }, app(MIRA))); }],
    ['an agent', async (task, to) => { payload(await executeTaskUpdate({ caller_employee_slug: bot.employee_slug, task_id: task.id, patch: status(to) }, bot, { skipReceipt: true })); }],
  ];
  for (const [way, move] of ways) {
    const task = await repeating(`Water the plants, by ${way}`);
    const heardOf = (name: string, ids: string[]) => told(name, 'task:created', (data) => [data.id, ...(data.task_ids ?? [])].some((id) => ids.includes(id)));
    await move(task, 'done');
    const made = await next(task.id);
    assert.equal(made.length, 1, way);
    for (const name of ['mira', 'jonah']) await waitFor(() => heardOf(name, made).length === 1, `${way}, by ${name}`);
    const [event] = heardOf('jonah', made);
    assert.deepEqual([event.id ?? event.task_ids[0], event.project_id, Object.keys(event).length], [made[0], PROJECT, 2], `${way}: ids only`);
    // Opened and finished again: the next one is there already.
    const before = told('jonah', 'task:created').length;
    await move(task, 'in_progress');
    await move(task, 'done');
    await quiet();
    assert.deepEqual(await next(task.id), made, way);
    assert.equal(told('jonah', 'task:created').length, before, `${way}: nothing new, nothing told`);
    assert.equal(heardOf('guest', made).length, 0, `${way}: a guest who may not see it hears nothing`);
  }

  const merged = await repeating('Water the plants, by a merged change');
  const before = told('jonah', 'task:created').length;
  // A pull request names a task by letters only.
  await q("UPDATE projects SET prefix = 'LIVE' WHERE id = $1", [PROJECT]);
  t.after(() => q('UPDATE projects SET prefix = $2 WHERE id = $1', [PROJECT, PREFIX]));
  const close = () => closeTasksForMergedPR({ org_id: ORG, pr_number: 8, title: `LIVE-${merged.number} plants`, body: null, url: null } as any);
  assert.deepEqual((await close()).closed_task_ids, [merged.id]);
  const [made] = await next(merged.id);
  await waitFor(() => told('jonah', 'task:created', (data) => data.id === made).length === 1, 'the next one after a merged change');
  await close();
  await quiet();
  assert.equal(told('jonah', 'task:created').length, before + 1);
});

test('the next one of a restricted repeating task is told by its id alone, and to no guest', async () => {
  const task = await newTask('Agree the fee');
  await q("UPDATE tasks SET recurrence = 'weekly', due_date = NOW(), assignee_id = $2, metadata = jsonb_build_object('visibility', 'restricted', 'visible_user_ids', jsonb_build_array($2::text)) WHERE id = $1", [task.id, MIRA]);
  payload(await humanTaskTransition({ task_id: task.id, status: 'done' }, app(MIRA)));
  const [made] = (await q('SELECT id FROM tasks WHERE recurrence_source_id = $1', [task.id])).rows;
  await waitFor(() => told('mira', 'task:created', (data) => data.id === made.id).length === 1, 'the next one');
  assert.deepEqual(told('mira', 'task:created', (data) => data.id === made.id), [{ id: made.id, project_id: PROJECT }]);
  await quiet();
  assert.equal(told('guest', 'task:created', (data) => data.id === made.id).length, 0);
  assert.notEqual((await call(JONAH, 'GET', `/api/tasks/${made.id}`)).status, 200, 'whoever may not see it cannot read it');
});

test('what a rule does to a task is told once, and only what changed', async () => {
  const task = await newTask('Test the speakers');
  const [label, rule] = [randomUUID(), randomUUID()];
  await q("INSERT INTO labels (id, org_id, name, color) VALUES ($1, $2, 'sound', '#336699')", [label, ORG]);
  await q(`INSERT INTO workflow_rules (id, org_id, name, trigger_type, trigger_config, action_type, action_config, created_by)
    VALUES ($1, $2, 'sound', 'task.status_changed', '{}', 'assign_to', $3, $4)`, [rule, ORG, JSON.stringify({ actions: [{ kind: 'assign_to', user_id: JONAH }, { kind: 'add_label', label_id: label }, { kind: 'add_comment', template: 'Bring the long cable' }] }), MIRA]);
  const run = () => handleWorkflowExecute({ id: randomUUID(), name: 'workflow-execute', attempts: 0, data: { workflow_id: rule, task_id: task.id, actor_user_id: MIRA, org_id: ORG } } as any);
  await run();
  assert.deepEqual(await allUpdates(task.id), [update(task.id, 'assignee_id', 'labels', 'comments')]);
  await run();
  assert.deepEqual((await allUpdates(task.id)).slice(1), [update(task.id, 'comments')], 'it was assigned and labelled already');
});

test('a task closed by a merged pull request is told with its project', async (t) => {
  const task = await newTask('Fix the ticket page');
  // A pull request names a task by letters only.
  const prefix = 'LIVE';
  await q('UPDATE projects SET prefix = $2 WHERE id = $1', [PROJECT, prefix]);
  t.after(() => q('UPDATE projects SET prefix = $2 WHERE id = $1', [PROJECT, PREFIX]));
  await q("UPDATE tasks SET status = 'in_progress' WHERE id = $1", [task.id]);
  const closed = await closeTasksForMergedPR({ org_id: ORG, pr_number: 7, title: `${prefix}-${task.number} ticket page`, body: null, url: null } as any);
  assert.deepEqual(closed.closed_task_ids, [task.id]);
  assert.deepEqual(await allUpdates(task.id), [update(task.id, 'status', 'comments')]);
});

test('a notice that cannot be made for one new task leaves the others theirs', async () => {
  const blocked = `Blocked notice ${stamp}`;
  const name = `live_refuse_${stamp}`;
  await q(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`);
  await q(`CREATE TRIGGER ${name} BEFORE INSERT ON notifications FOR EACH ROW WHEN (NEW.body = '${blocked}') EXECUTE FUNCTION ${name}()`);
  try {
    const made = payload(await humanTaskCreate({ title: blocked, project_id: PROJECT, assignee_id: JONAH, subtasks: [{ title: 'Sweep the yard', assignee_name: 'jonah' }] }, app(MIRA)));
    await waitFor(() => told('jonah', 'notification:new', (data) => data.metadata?.task_id === made.subtasks[0].id).length === 1, 'the notice for the second task');
  } finally {
    await q(`DROP FUNCTION ${name}() CASCADE`);
  }
});

test('a new room is told to the people in it only', async () => {
  const make = async (body: unknown) => {
    const made = await call(MIRA, 'POST', '/api/spaces', body);
    assert.equal(made.status, 201, made.text);
    return made.json.id as string;
  };
  const open = await make({ name: 'lost and found', type: 'public' });
  const direct = await make({ name: 'dm', type: 'dm', user_ids: [JONAH] });
  const hears = (name: string, id: string) => told(name, 'space:created', (data) => data.id === id).length;
  for (const name of ['mira', 'jonah', 'phone']) await waitFor(() => hears(name, direct) === 1, `the direct chat, by ${name}`);
  await waitFor(() => hears('mira', open) === 1, 'the open room, by who made it');
  await quiet();
  assert.deepEqual([hears('jonah', open), hears('guest', open), hears('guest', direct)], [0, 0, 0]);

  // Taken out of the archive by writing to the same person again.
  await q('UPDATE spaces SET is_archived = true WHERE id = $1', [direct]);
  const again = await call(MIRA, 'POST', '/api/spaces', { name: 'dm', type: 'dm', user_ids: [JONAH] });
  assert.deepEqual([again.status, again.json.id], [200, direct]);
  await waitFor(() => hears('jonah', direct) === 2, 'the direct chat is back');
  assert.equal((await call(MIRA, 'POST', '/api/spaces', { name: 'dm', type: 'dm', user_ids: [JONAH] })).status, 200);
  await quiet();
  assert.equal(hears('jonah', direct), 2, 'it was there already');
});

test('a thread that was read stays read: its time covers the newest answer and never goes back', async () => {
  const root = await post(MIRA, 'Where do we park?');
  const reply = await post(MIRA, 'Behind the hall', root.id);
  // The database's clock can be a little ahead of this server's.
  await q("UPDATE messages SET created_at = created_at + interval '1 hour' WHERE id = $1", [reply.id]);
  const read = () => call(JONAH, 'POST', `/api/messages/${root.id}/thread-read`);
  const heardLast = () => told('phone', 'thread:read', (data) => data.parent_id === root.id).at(-1)?.unread;
  assert.equal((await read()).status, 200);
  await waitFor(() => heardLast() !== undefined, 'the thread');
  assert.equal(heardLast(), false);
  const at = async () => (await q('SELECT last_read_at::text AS at FROM thread_reads WHERE parent_message_id = $1 AND user_id = $2', [root.id, JONAH])).rows[0].at;
  await q("UPDATE thread_reads SET last_read_at = last_read_at + interval '1 hour' WHERE parent_message_id = $1 AND user_id = $2", [root.id, JONAH]);
  const before = await at();
  assert.equal((await read()).status, 200);
  assert.equal(await at(), before);
});

test('only answers of this workspace count at a thread', async () => {
  const root = await post(MIRA, 'Is the hall booked?');
  const other = `${ORG}-other`;
  await q('INSERT INTO orgs (id, name, slug) VALUES ($1, $1, $1)', [other]);
  const strayId = randomUUID();
  await q("INSERT INTO messages (id, org_id, space_id, user_id, content, parent_id) VALUES ($1, $2, $3, $4, 'stray', $5)", [strayId, other, ROOM, MIRA, root.id]);
  try {
    const bot = await agent();
    payload(await messagePost({ caller_employee_slug: bot, space_id: ROOM, content: 'Yes', parent_id: root.id }, as(bot)));
    await waitFor(() => told('jonah', 'thread:updated', (data) => data.parent_id === root.id).length === 1, 'the count');
    assert.equal(told('jonah', 'thread:updated', (data) => data.parent_id === root.id)[0].reply_count, 1);
    await q('DELETE FROM messages WHERE parent_id = $1 AND org_id = $2', [root.id, ORG]);
    assert.equal((await call(JONAH, 'POST', `/api/messages/${root.id}/thread-read`)).status, 200);
    await q("UPDATE messages SET created_at = created_at + interval '1 hour' WHERE id = $1", [strayId]);
    assert.equal((await call(JONAH, 'POST', `/api/messages/${root.id}/thread-read`)).status, 200);
    await waitFor(() => told('phone', 'thread:read', (data) => data.parent_id === root.id).length === 2, 'the thread');
    assert.equal(told('phone', 'thread:read', (data) => data.parent_id === root.id)[1].unread, false);
  } finally {
    await q('DELETE FROM messages WHERE id = $1', [strayId]);
    await q('DELETE FROM orgs WHERE id = $1', [other]);
  }
});

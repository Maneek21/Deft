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
import { messagePost } from '../src/lib/mcp-tools/writes.js';
import { humanCommentOnTask, humanTaskCreate } from '../src/lib/mcp-tools/human/domains/tasks.js';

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
  assert.equal((await call(JONAH, 'POST', `/api/spaces/${ROOM}/read`, { through: message.id })).status, 200);
  await waitFor(() => read('phone').length === 2, 'read up to a message');
  assert.deepEqual(read('phone')[1], { space_id: ROOM });
  assert.equal((await call(GUEST, 'POST', `/api/spaces/${ROOM}/read`)).status, 403);
  await quiet();
  for (const name of ['mira', 'guest']) assert.equal(read(name).length, 0, name);
});

test('a room with a new name is told to the people who can open it', async () => {
  const renamed = await call(MIRA, 'PATCH', `/api/spaces/${ROOM}`, { name: 'stage crew' });
  assert.equal(renamed.status, 200, renamed.text);
  await waitFor(() => told('jonah', 'space:updated').length === 1, 'the new name');
  assert.deepEqual(told('jonah', 'space:updated'), [{ id: ROOM }], 'only the id: the name is read through the list');
  assert.equal((await call(JONAH, 'PATCH', `/api/spaces/${ROOM}`, { name: 'mine' })).status, 403);
  await quiet();
  assert.equal(told('jonah', 'space:updated').length, 1, 'a refused change says nothing');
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

test("a thread reply from an agent's older tool arrives whole, with the thread's new count", async () => {
  const bot = `live-bot-${stamp}`;
  await q("INSERT INTO users (id, email, name, is_agent, kind) VALUES ($1, $2, 'Scout', true, 'agent')", [bot, `${bot}@test.local`]);
  await q("INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'member', true)", [ORG, bot]);
  await q('INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)', [ROOM, bot]);
  await q("INSERT INTO agent_employees (id, org_id, user_id, slug, name, role, system_prompt, created_by) VALUES ($1, $2, $1, $1, 'Scout', 'custom', '', $3)", [bot, ORG, MIRA]);
  const root = await post(MIRA, 'Is the power on?');
  const answer = await messagePost({ caller_employee_slug: bot, space_id: ROOM, content: 'Yes, all three lines', parent_id: root.id },
    { org_id: ORG, employee_id: bot, employee_slug: bot, trust_level: 'autonomous' } as any);
  const reply = payload(answer);
  await waitFor(() => told('jonah', 'thread:updated', (data) => data.parent_id === root.id).length === 1, 'the count');
  assert.equal(told('jonah', 'thread:updated', (data) => data.parent_id === root.id)[0].reply_count, 1);
  const [arrived, ...more] = told('jonah', 'message:new', (data) => data.id === reply.id);
  assert.equal(more.length, 0);
  assert.deepEqual([arrived.user_name, arrived.user_kind, arrived.content, arrived.reactions, 'user_avatar' in arrived], ['Scout', 'agent', 'Yes, all three lines', [], true]);
});

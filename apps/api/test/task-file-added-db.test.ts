/**
 * A file put on a task is told to the open screens of the task, as a removed one is.
 *
 * The event is read over real sockets: who hears it, how often, and that it carries ids only.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/task-file-added-db.test.ts
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { localFileStore } from '../src/lib/file-store.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { uploadRoutes } from '../src/routes/upload.js';
import { getIO, setupSocket } from '../src/socket.js';

const { io: connectSocket } = createRequire(new URL('../../web/package.json', import.meta.url))('socket.io-client');

const ORG = randomUUID(), OTHER_ORG = randomUUID();
/** `guest` is named on the shared task only; `stranger` is in another workspace. */
const people = { mira: randomUUID(), jonah: randomUUID(), guest: randomUUID(), stranger: randomUUID() };
type Person = keyof typeof people;
const roles: Record<Person, string> = { mira: 'member', jonah: 'member', guest: 'guest', stranger: 'owner' };
const orgOf = (name: Person) => name === 'stranger' ? OTHER_ORG : ORG;
const names = Object.keys(people) as Person[];
const PROJECT = randomUUID(), OPEN = randomUUID(), SHARED = randomUUID(), ROOM = randomUUID(), MESSAGE = randomUUID();
const DRIVE = randomUUID(), DOCUMENT = randomUUID();

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const q = (text: string, values: unknown[] = []) => pool.query(text, values);
const heard: Record<string, Array<{ event: string; data: any }>> = {};
/** What a screen does the moment it hears of something. */
let onHearing: ((name: Person, event: string) => void) | null = null;
let stop = async () => {};

before(async () => {
  for (const id of [ORG, OTHER_ORG]) await q('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1)', [id]);
  for (const name of names) {
    await q(`INSERT INTO users(id,email,name) VALUES($1,$1||'@added.test',$2)`, [people[name], name]);
    await q('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,true)', [randomUUID(), orgOf(name), people[name], roles[name]]);
  }
  await q(`INSERT INTO projects(id,org_id,name,prefix,task_counter) VALUES($1,$2,'Harbor fair','HAR',2)`, [PROJECT, ORG]);
  for (const [id, number, metadata] of [[OPEN, 1, null], [SHARED, 2, JSON.stringify({ visible_user_ids: [people.guest] })]] as const) {
    await q(`INSERT INTO tasks(id,org_id,project_id,number,title,status,created_by,metadata) VALUES($1,$2,$3,$4,'Print the map','todo',$5,$6)`,
      [id, ORG, PROJECT, number, people.mira, metadata]);
  }
  await q(`INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'Stage plan','private',$3)`, [ROOM, ORG, people.mira]);
  for (const name of ['mira', 'jonah'] as const) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), ROOM, people[name]]);
  await q(`INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'Here')`, [MESSAGE, ORG, ROOM, people.mira]);
  await q(`INSERT INTO drives(id,org_id,name,kind,created_by) VALUES($1,$2,'Plans','private',$3)`, [DRIVE, ORG, people.mira]);
  await q(`INSERT INTO drive_members(id,org_id,drive_id,principal_type,principal_id,role) VALUES($1,$2,$3,'user',$4,'full')`, [randomUUID(), ORG, DRIVE, people.mira]);
  await q(`INSERT INTO documents(id,org_id,drive_id,title,content_json,created_by) VALUES($1,$2,$3,'The plan','{"type":"doc","content":[]}',$4)`, [DOCUMENT, ORG, DRIVE, people.mira]);

  const server = createServer();
  const sockets = setupSocket(server, {
    verifyAccess: async (name: string) => ({ id: people[name as Person], org_id: orgOf(name as Person), email: 'x@added.test', sid: name, exp: Math.floor(Date.now() / 1000) + 3600 }) as any,
    recordLastSeen: () => {},
  } as any);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const clients = await Promise.all(names.map((name) => new Promise<any>((resolve, reject) => {
    const client = connectSocket(`http://127.0.0.1:${port}`, { auth: { token: name }, transports: ['websocket'], reconnection: false });
    const timer = setTimeout(() => reject(new Error(`${name} did not connect`)), 10_000);
    heard[name] = [];
    client.onAny((event: string, data: unknown) => { heard[name]!.push({ event, data }); onHearing?.(name, event); });
    client.once('presence:init', () => { clearTimeout(timer); resolve(client); });
  })));
  stop = async () => {
    for (const client of clients) client.close();
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
  };
});

after(async () => {
  await stop();
  for (const { storage_key: key } of (await q('SELECT storage_key FROM files WHERE org_id=$1', [ORG])).rows) await localFileStore.delete(key);
  for (const sql of [
    'DELETE FROM document_attachments WHERE org_id=$1', 'DELETE FROM message_attachments WHERE org_id=$1', 'DELETE FROM task_attachments WHERE org_id=$1', 'DELETE FROM files WHERE org_id=$1',
    'DELETE FROM documents WHERE org_id=$1', 'DELETE FROM drive_members WHERE org_id=$1', 'DELETE FROM drives WHERE org_id=$1',
    'DELETE FROM messages WHERE org_id=$1', 'DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', 'DELETE FROM spaces WHERE org_id=$1',
    'DELETE FROM task_activity WHERE org_id=$1', 'DELETE FROM tasks WHERE org_id=$1', 'DELETE FROM projects WHERE org_id=$1',
    'DELETE FROM org_members WHERE org_id=$1', 'DELETE FROM orgs WHERE id=$1',
  ]) for (const id of [ORG, OTHER_ORG]) await q(sql, [id]).catch(() => undefined);
  await q('DELETE FROM users WHERE id=ANY($1)', [Object.values(people)]).catch(() => undefined);
  await pool.end();
  await closeDb();
});

/** Whatever was still on its way has come. */
const quiet = () => new Promise((resolve) => setTimeout(resolve, 300));
beforeEach(async () => { await quiet(); for (const name of names) heard[name]!.length = 0; });
/** Everybody named has heard something, and whatever else was on its way has come. */
async function heardBy(...who: Person[]) {
  for (let i = 0; i < 500 && !who.every((name) => heard[name]!.length > 0); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  await quiet();
}

function app(as: Person) {
  const hono = new Hono();
  hono.use('*', async (request, next) => {
    request.set('user' as never, { id: people[as], org_id: orgOf(as), email: 'x@added.test', role: roles[as], sid: 's' } as never);
    await next();
  });
  hono.route('/tasks', taskRoutes);
  hono.route('/upload', uploadRoutes);
  return hono;
}
async function upload(as: Person, query = '') {
  const form = new FormData();
  form.set('file', new File(['north is up'], 'map.txt', { type: 'text/plain' }));
  const res = await app(as).request(`/upload${query}`, { method: 'POST', body: form });
  return { status: res.status, body: await res.json() as { id: string } };
}
const files = async (as: Person, task: string) => (await (await app(as).request(`/tasks/${task}/attachments`)).json() as Array<{ id: string }>).map(({ id }) => id);
/** Every task event each person heard. */
const told = () => Object.fromEntries(names.map((name) => [name, heard[name]!.filter(({ event }) => event.startsWith('task:'))]));
const added = (task: string) => [{ event: 'task:updated', data: { id: task, project_id: PROJECT, changed_fields: ['attachments'] } }];

test('a person with the task open is told of a new file, once; somebody who cannot open the task is not', async () => {
  let readAgain: Promise<string[]> | null = null;
  onHearing = (name, event) => { if (name === 'jonah' && event === 'task:updated') readAgain ??= files('jonah', OPEN); };
  const { status, body } = await upload('mira', `?task_id=${OPEN}`);
  assert.equal(status, 201);
  await heardBy('mira', 'jonah');
  onHearing = null;
  assert.deepEqual(told(), { mira: added(OPEN), jonah: added(OPEN), guest: [], stranger: [] });
  assert.deepEqual(await readAgain, [body.id], 'the file is there for a screen that reads the list at once');
});

test('the readers and the words are those of a removed file', async () => {
  const { body } = await upload('guest', `?task_id=${SHARED}`);
  await heardBy('mira', 'jonah', 'guest');
  const onAdding = told();
  assert.deepEqual(onAdding, { mira: added(SHARED), jonah: added(SHARED), guest: added(SHARED), stranger: [] });
  for (const name of names) heard[name]!.length = 0;
  assert.equal((await app('guest').request(`/tasks/${SHARED}/attachments/${body.id}`, { method: 'DELETE' })).status, 200);
  await heardBy('mira', 'jonah', 'guest');
  assert.deepEqual(told(), onAdding);
});

test('a file for a message or a document, one that is on nothing yet and a refused one tell nobody', async () => {
  for (const query of [`?message_id=${MESSAGE}`, `?document_id=${DOCUMENT}`, '']) assert.equal((await upload('mira', query)).status, 201, query);
  assert.equal((await upload('guest', `?task_id=${OPEN}`)).status, 404);
  assert.equal((await upload('stranger', `?task_id=${OPEN}`)).status, 404);
  await quiet();
  assert.deepEqual(Object.values(heard).flat(), []);
});

test('the file is on the task also when the screens cannot be told', async () => {
  const io = getIO()!, to = io.to;
  let tried = 0;
  io.to = (() => { tried += 1; throw new Error('the live connection is away'); }) as never;
  let sent: Awaited<ReturnType<typeof upload>>;
  try { sent = await upload('mira', `?task_id=${OPEN}`); } finally { io.to = to; }
  assert.deepEqual([sent.status, tried], [201, 1]);
  assert.ok((await files('jonah', OPEN)).includes(sent.body.id));
});

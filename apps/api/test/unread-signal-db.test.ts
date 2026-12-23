/**
 * A new top-level message reaches every active member of its room as
 * `message:unread` on their own channel, wherever they are in the app, with
 * ids only; nobody else hears of it.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/unread-signal-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb, db } from '../src/lib/db.js';
import { emitCurrentMessageToSpaceViewers, emitMessageToSpaceViewers } from '../src/lib/agent-message-run-details.js';
import { handleNativeMentionReconciliation } from '../src/lib/native-mentions.js';
import { bumpRealtimeAccessGeneration, setupSocket } from '../src/socket.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const { io: connectSocket } = createRequire(new URL('../../web/package.json', import.meta.url))('socket.io-client');

const url = safeTestDatabaseUrl();
const ORG = randomUUID();
const OTHER_ORG = randomUUID();
const U = { sender: randomUUID(), member: randomUUID(), guest: randomUUID(), outsider: randomUUID(), inactive: randomUUID(), removed: randomUUID(), agent: randomUUID() };
const ROOM = randomUUID();
const ARCHIVED = randomUUID();
const GROUP = randomUUID();
const CANARY = `CANARY-${randomUUID().slice(0, 8)}`;
let client: pg.Client | undefined;
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const q = (text: string, values: unknown[]) => client!.query(text, values);

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (error) { unavailable = String(error); return; }
  for (const org of [ORG, OTHER_ORG]) await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [org, 'Unread', `unread-${org}`]);
  for (const [name, id] of Object.entries(U)) {
    const kind = name === 'agent' ? 'agent' : 'human';
    await q('INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,$4,$5)', [id, `${id}@example.test`, `Unread ${name}`, kind, kind === 'agent']);
    await q('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,$5)', [randomUUID(), ORG, id, name === 'guest' ? 'guest' : 'member', name !== 'inactive']);
  }
  await q('INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)', [randomUUID(), OTHER_ORG, U.member, 'member']);
  for (const [id, archived] of [[ROOM, false], [ARCHIVED, true]] as const) {
    await q('INSERT INTO spaces(id,org_id,name,type,created_by,is_archived) VALUES($1,$2,$3,$4,$5,$6)', [id, ORG, `Unread ${id}`, 'private', U.sender, archived]);
    for (const [name, member] of Object.entries(U)) if (name !== 'outsider') await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), id, member]);
  }
  await q('INSERT INTO user_groups(id,org_id,name,handle,created_by) VALUES($1,$2,$3,$4,$5)', [GROUP, ORG, 'Crew', 'unread-crew', U.sender]);
  await q('INSERT INTO user_group_members(id,group_id,user_id) VALUES($1,$2,$3)', [randomUUID(), GROUP, U.guest]);
});

after(async () => {
  if (client) {
    const quiet = (text: string, values: unknown[]) => q(text, values).catch(() => undefined);
    await quiet('DELETE FROM user_group_members WHERE group_id = $1', [GROUP]);
    await quiet('DELETE FROM user_groups WHERE id = $1', [GROUP]);
    for (const table of ['notifications', 'message_classifications', 'job_queue']) await quiet(`DELETE FROM ${table} WHERE org_id = $1`, [ORG]);
    await quiet('DELETE FROM messages WHERE org_id = $1', [ORG]);
    await quiet('DELETE FROM space_members WHERE space_id = ANY($1)', [[ROOM, ARCHIVED]]);
    await quiet('DELETE FROM spaces WHERE org_id = $1', [ORG]);
    await quiet('DELETE FROM org_members WHERE org_id = ANY($1)', [[ORG, OTHER_ORG]]);
    await quiet('DELETE FROM users WHERE id = ANY($1)', [Object.values(U)]);
    await quiet('DELETE FROM orgs WHERE id = ANY($1)', [[ORG, OTHER_ORG]]);
    await client.end();
  }
  await closeDb();
});

async function harness() {
  const server = createServer();
  const io = setupSocket(server, {
    verifyAccess: async (token: string) => {
      const [uid, org] = token.split('|');
      return { id: uid, org_id: org, email: `${uid}@example.test`, sid: `ws-${token}`, exp: Math.floor(Date.now() / 1000) + 600 } as any;
    },
    requireMembership: async () => ({ role: 'member' }) as any,
    recordLastSeen: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const clients: any[] = [];
  const open = async (uid: string, org = ORG) => {
    const socket = connectSocket(`http://127.0.0.1:${port}`, { auth: { token: `${uid}|${org}` }, transports: ['websocket'], reconnection: false });
    clients.push(socket);
    const signals: any[] = [];
    const roomEvents: any[] = [];
    const references: any[] = [];
    socket.on('native-mention:changed', (data: unknown) => references.push(data));
    socket.on('message:unread', (data: unknown) => signals.push(data));
    socket.on('message:new', (data: unknown) => roomEvents.push(data));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('presence:init timed out')), 5_000);
      socket.once('presence:init', () => { clearTimeout(timer); resolve(); });
    });
    return { socket, signals, roomEvents, references };
  };
  return {
    io,
    open,
    close: async () => {
      for (const socket of clients) socket.close();
      await new Promise<void>((resolve) => io.close(() => resolve()));
    },
  };
}

async function store(content: string, { user = U.sender, room = ROOM, parent = null as string | null, metadata = null as unknown } = {}) {
  const id = randomUUID();
  await q('INSERT INTO messages(id,org_id,space_id,user_id,content,parent_id,metadata) VALUES($1,$2,$3,$4,$5,$6,$7)', [id, ORG, room, user, content, parent, metadata && JSON.stringify(metadata)]);
  return id;
}

/** What the realtime server was asked to send, once everything is sent. */
async function sent(id: string, { room = ROOM, event = 'message:new' } = {}) {
  const out: Array<{ to: string; event: string; payload: any }> = [];
  const io = setupSocket(createServer());
  io.to = ((to: string) => ({ emit: (name: string, payload: unknown) => { out.push({ to, event: name, payload }); } })) as any;
  await emitCurrentMessageToSpaceViewers({ to: io.to }, room, event, { id });
  await new Promise((resolve) => setTimeout(resolve, 150));
  return out;
}
const signalled = (out: Awaited<ReturnType<typeof sent>>) => out.filter((entry) => entry.event === 'message:unread');
const mentioned = (out: Awaited<ReturnType<typeof sent>>) => signalled(out).filter((entry) => entry.payload.has_mention).map((entry) => entry.to.split(':')[2]).sort();

async function waitFor(cond: () => boolean, label: string) {
  const deadline = Date.now() + 5_000;
  while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), `timed out: ${label}`);
}

test('a posted message reaches every active member who has not opened the room, ids only, and nobody else', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const realtime = await harness();
  try {
    const [member, guest, sender, outsider, inactive, removed, otherOrg] = await Promise.all([
      realtime.open(U.member), realtime.open(U.guest), realtime.open(U.sender), realtime.open(U.outsider), realtime.open(U.inactive), realtime.open(U.removed), realtime.open(U.member, OTHER_ORG),
    ]);
    // Removed from the room while the connection stays open.
    await q('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [ROOM, U.removed]);

    const app = new Hono();
    app.use('*', async (c, next) => { c.set('user', { id: U.sender, org_id: ORG, email: 'sender@example.test', sid: 's', role: 'member' } as any); await next(); });
    app.route('/api/messages', (await import('../src/routes/messages.js')).messageRoutes);
    const posted = await app.request(`/api/messages/${ROOM}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: `${CANARY} hello <@${U.guest}|Unread guest>` }) });
    assert.equal(posted.status, 201);
    const { id } = await posted.json() as { id: string };

    await waitFor(() => [member, guest, sender].every((tab) => tab.signals.length > 0), 'the members hear of it');
    await new Promise((r) => setTimeout(r, 150));
    const signal = { space_id: ROOM, message_id: id, user_id: U.sender, parent_id: null, has_mention: false };
    assert.deepEqual(member.signals, [signal]);
    assert.deepEqual(sender.signals, [signal]);
    assert.deepEqual(guest.signals, [{ ...signal, has_mention: true }]);
    for (const tab of [outsider, inactive, removed, otherOrg]) assert.deepEqual(tab.signals, []);
    for (const tab of [member, guest, sender, outsider]) assert.deepEqual(tab.roomEvents, [], 'the room event stays in the room');
  } finally {
    await realtime.close();
  }
});

test("a thread reply, an edit, a system note and an archived room's message are not announced; an agent's message is", async (t) => {
  if (unavailable) return t.skip(unavailable);
  const root = await store('root');
  assert.equal(signalled(await sent(root, { event: 'message:edited' })).length, 0);
  assert.equal(signalled(await sent(await store('reply', { parent: root }))).length, 0);
  assert.equal(signalled(await sent(await store('note', { metadata: { kind: 'system_note' } }))).length, 0);
  assert.equal(signalled(await sent(await store('old', { room: ARCHIVED }), { room: ARCHIVED })).length, 0);
  const out = await sent(await store(`${CANARY} done`, { user: U.agent, metadata: { is_agent_reply: true, tool_calls: [{ name: 'x', input: { secret: CANARY } }] } }));
  assert.deepEqual(signalled(out).map((entry) => entry.to).sort(), [U.sender, U.member, U.guest, U.agent].map((id) => `org-user:${ORG}:${id}`).sort());
  assert.doesNotMatch(JSON.stringify(signalled(out)), new RegExp(CANARY));
  assert.equal(out.filter((entry) => entry.event === 'message:new').length, 1, 'the room event goes out once, as before');
});

test('a mention is by name, by group or by @all from a full member', async (t) => {
  if (unavailable) return t.skip(unavailable);
  assert.deepEqual(mentioned(await sent(await store('hi'))), []);
  assert.deepEqual(mentioned(await sent(await store(`<@${U.member}|M> and <@${U.sender}|me>`))), [U.member]);
  assert.deepEqual(mentioned(await sent(await store('@unread-crew look'))), [U.guest]);
  assert.deepEqual(mentioned(await sent(await store('@all look'))), [U.member, U.guest].sort());
  assert.deepEqual(mentioned(await sent(await store('@all look', { user: U.guest }))), []);
  assert.deepEqual(mentioned(await sent(await store('@all look', { user: U.agent }))), []);
  assert.deepEqual(mentioned(await sent(await store('@here look'))), [], 'nobody is online');
});

test('one member query however many members, and read again when someone loses access meanwhile', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await store('@unread-crew count');
  const queries: string[] = [];
  const pool = (db as any).$client;
  const real = pool.query;
  let onMembers: (() => Promise<unknown>) | undefined;
  pool.query = async function (this: unknown, ...args: any[]) {
    const text = typeof args[0] === 'string' ? args[0] : args[0].text;
    const result = await real.apply(this, args);
    if (/from "space_members"/i.test(text)) { queries.push(text); const act = onMembers; onMembers = undefined; await act?.(); }
    return result;
  };
  try {
    assert.equal(signalled(await sent(id)).length, 4);
    assert.equal(queries.length, 1);
    queries.length = 0;
    onMembers = async () => {
      await q('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [ORG, U.guest]);
      bumpRealtimeAccessGeneration({ orgId: ORG, userId: U.guest, reason: 'org_membership_revoked' });
    };
    const out = signalled(await sent(id));
    assert.equal(queries.length, 2);
    assert.ok(!out.some((entry) => entry.to.endsWith(U.guest)), 'not the person who just left');
    assert.equal(out.length, 3);
  } finally {
    pool.query = real;
    await q('UPDATE org_members SET is_active = true WHERE org_id = $1 AND user_id = $2', [ORG, U.guest]);
  }
});

test("a failed member read does not touch the room's own event", async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await store('still delivered');
  const pool = (db as any).$client;
  const real = pool.query;
  pool.query = function (this: unknown, ...args: any[]) {
    const text = typeof args[0] === 'string' ? args[0] : args[0].text;
    return /from "space_members"/i.test(text) ? Promise.reject(new Error('down')) : real.apply(this, args);
  };
  try {
    const out: string[] = [];
    const io = setupSocket(createServer());
    io.to = (() => ({ emit: (name: string) => { out.push(name); } })) as any;
    await emitMessageToSpaceViewers(io as any, { orgId: ORG, spaceId: ROOM, event: 'message:new', message: { id, user_id: U.sender, metadata: null } });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(out, ['message:new']);
  } finally {
    pool.query = real;
  }
});

test('no code sends message:new past the shared sender', () => {
  const src = new URL('../src/', import.meta.url);
  const raw = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts') && /\.emit\(\s*['"]message:new/.test(readFileSync(new URL(file, src), 'utf8')));
  assert.deepEqual(raw, []);
});

test('a message that names a task tells its readers which one, so an open list of mentions reads again; nobody else hears', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const realtime = await harness();
  const [task, page] = [randomUUID(), randomUUID()];
  const names = (...tokens: string[]) => `${CANARY} see ${tokens.map((token) => `[[deft:${token}]]`).join(' ')}`;
  try {
    const [member, guest, outsider, inactive, otherOrg] = await Promise.all([
      realtime.open(U.member), realtime.open(U.guest), realtime.open(U.outsider), realtime.open(U.inactive), realtime.open(U.member, OTHER_ORG),
    ]);
    const parent = await store('A thread');
    const reply = await store(names(`person:${U.member}`, `task:${task}`), { parent });
    const follow = () => handleNativeMentionReconciliation({ orgId: ORG, source: { kind: 'message', id: reply } });
    await follow();
    await waitFor(() => [member, guest].every((tab) => tab.references.length === 1), 'the readers of the room hear of it');
    assert.deepEqual([member.references[0], guest.references[0]], [{ keys: [`task:${task}`] }, { keys: [`task:${task}`] }], 'its key only: no person, nothing of the text');

    // An edit tells of what it took out as well as of what it put in.
    await q('UPDATE messages SET content = $2 WHERE id = $1', [reply, names(`wiki_page:${page}`)]);
    await follow();
    await waitFor(() => member.references.length === 2, 'the edit is heard');
    assert.deepEqual([...member.references[1].keys].sort(), [`task:${task}`, `wiki_page:${page}`]);

    const plain = await store(names(`person:${U.guest}`));
    await handleNativeMentionReconciliation({ orgId: ORG, source: { kind: 'message', id: plain } });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(member.references.length, 2, 'a person alone is no entry of such a list');
    for (const tab of [outsider, inactive, otherOrg]) assert.deepEqual(tab.references, []);
  } finally {
    await q('DELETE FROM native_reference_states WHERE org_id = $1', [ORG]);
    await realtime.close();
  }
});

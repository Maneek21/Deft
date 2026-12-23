// One person at a time shares their screen in a call: the server holds who, only people in the call may start or stop
// it, and it ends when they stop, leave, lose the connection or a fifth person joins. Real sessions and memberships.
// Run: DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/huddle-screen-share-db.test.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { after, afterEach, before, test } from 'node:test';
import pg from 'pg';
import { getRoomBySpace, getScreenSharer } from '../src/huddle-rooms.js';
import { closeDb } from '../src/lib/db.js';
import { endOtherSignIns } from '../src/lib/sign-ins.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { evictActiveHuddleParticipants, setupSocket } from '../src/socket.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const { io: connect } = createRequire(new URL('../../web/package.json', import.meta.url))('socket.io-client');
const url = safeTestDatabaseUrl();
if (!url) throw new Error('This test needs a disposable DEFT_TEST_DATABASE_URL');
const c = new pg.Client({ connectionString: url });
const q = (text: string, values: unknown[] = []) => c.query(text, values);

const org = randomUUID(), otherOrg = randomUUID(), room = randomUUID();
const PEOPLE = {
  owner: ['Olive Owner', 'owner'], admin: ['Ada Admin', 'admin'], member: ['Mei Tan', 'member'], guest: ['Gus Guest', 'guest'],
  fifth: ['Finn Fifth', 'member'], notInRoom: ['Nora Notin', 'member'], outsider: ['Otto Outsider', 'owner'],
} as const;
type Who = keyof typeof PEOPLE;
const ids = Object.fromEntries(Object.keys(PEOPLE).map((key) => [key, randomUUID()])) as Record<Who, string>;

const server = createServer();
let sockets: ReturnType<typeof setupSocket>;
let address = '';
const open: any[] = [];

before(async () => {
  await c.connect();
  await q(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Screens', $2), ($3, 'Elsewhere', $4)`, [org, `screens-${org}`, otherOrg, `screens-${otherOrg}`]);
  for (const [key, [name, role]] of Object.entries(PEOPLE) as Array<[Who, readonly [string, string]]>) {
    await q(`INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, $3, 'human', false)`, [ids[key], `${ids[key]}@test.local`, name]);
    await q(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, true)`, [key === 'outsider' ? otherOrg : org, ids[key], role]);
  }
  await q(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'launch', 'private', $3)`, [room, org, ids.owner]);
  for (const key of ['owner', 'admin', 'member', 'guest', 'fifth'] as const) {
    await q(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [room, ids[key]]);
  }
  sockets = setupSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  for (const socket of open.splice(0)) socket.close();
  await until('everyone has gone', () => sockets.sockets.sockets.size === 0);
});

after(async () => {
  await new Promise<void>((resolve) => sockets.close(() => resolve()));
  await q('DELETE FROM notifications WHERE org_id = ANY($1::text[])', [[org, otherOrg]]).catch(() => {});
  await q('DELETE FROM space_members WHERE space_id = $1', [room]).catch(() => {});
  await q('DELETE FROM spaces WHERE id = $1', [room]).catch(() => {});
  await q('DELETE FROM org_members WHERE org_id = ANY($1::text[])', [[org, otherOrg]]).catch(() => {});
  await q('DELETE FROM users WHERE id = ANY($1::text[])', [Object.values(ids)]).catch(() => {});
  await q('DELETE FROM orgs WHERE id = ANY($1::text[])', [[org, otherOrg]]).catch(() => {});
  await c.end();
  await closeDb();
});

async function until(what: string, done: () => boolean) {
  const deadline = Date.now() + 5_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

type Page = { socket: any; heard: Array<{ event: string; data: any }>; screen: (sharing: unknown, huddleId?: string) => Promise<any>; next: (event: string) => Promise<any> };
const signIn = async (who: Who) => (await createWebSession({ id: ids[who], org_id: who === 'outsider' ? otherOrg : org, email: `${ids[who]}@test.local` })).accessToken;
/** `who` with Deft open. */
async function page(who: Who, token?: string): Promise<Page> {
  const socket = connect(address, { auth: { token: token ?? await signIn(who) }, transports: ['websocket'], reconnection: false, forceNew: true });
  open.push(socket);
  const heard: Page['heard'] = [];
  socket.onAny((event: string, data: any) => heard.push({ event, data }));
  await new Promise<void>((resolve, reject) => { socket.once('presence:init', () => resolve()); socket.once('connect_error', reject); });
  return {
    socket, heard,
    screen: (sharing, huddleId = call()) => socket.timeout(5_000).emitWithAck('huddle:screen', { huddle_id: huddleId, sharing }),
    next: (event) => new Promise((resolve) => socket.once(event, resolve)),
  };
}
const call = () => getRoomBySpace(room, org)?.id ?? randomUUID();
const sharer = () => getScreenSharer(call());
/** `who` in the call. The first one starts it. */
async function inCall(who: Who): Promise<Page & { joined: any }> {
  const one = await page(who);
  const joined = one.next('huddle:joined');
  if (getRoomBySpace(room, org)?.participants.size) one.socket.emit('huddle:join', { huddle_id: call() });
  else one.socket.emit('huddle:create', { space_id: room });
  return { ...one, joined: await joined };
}

for (const who of ['owner', 'admin', 'member', 'guest'] as const) {
  test(`${who} in the call shares and stops, and everyone in it is told`, async () => {
    const other = await inCall('fifth');
    assert.equal(other.joined.screen_sharer, null);
    const one = await inCall(who);
    let told = other.next('huddle:screen_changed');
    assert.deepEqual(await one.screen(true), { ok: true });
    assert.deepEqual(await told, { huddle_id: call(), user_id: ids[who] });
    assert.equal(sharer(), ids[who]);
    assert.deepEqual(await one.screen(true), { ok: true }, 'asking again changes nothing');
    told = other.next('huddle:screen_changed');
    assert.deepEqual(await one.screen(false), { ok: true });
    assert.deepEqual(await told, { huddle_id: call(), user_id: null });
    assert.equal(sharer(), null);
  });
}

test('of two who press at the same moment one shares, and the other reads who', async () => {
  const mei = await inCall('member');
  const ada = await inCall('admin');
  const answers = await Promise.all([mei.screen(true), ada.screen(true)]);
  assert.equal(answers.filter((answer) => answer.ok).length, 1);
  const refused = answers.find((answer) => !answer.ok);
  assert.deepEqual(refused, { error: `${answers[0].ok ? 'Mei' : 'Ada'} is sharing already`, code: 'SCREEN_TAKEN' });
  const second = answers[0].ok ? ada : mei;
  assert.deepEqual(await second.screen(false), { ok: true });
  assert.equal(sharer(), answers[0].ok ? ids.member : ids.admin, 'the second cannot stop the first');
});

test('stop after start, sent together, ends stopped', async () => {
  const mei = await inCall('member');
  await Promise.all([mei.screen(true), mei.screen(false)]);
  assert.equal(sharer(), null);
});

test('somebody who joins during it is told who shares, and people outside the call are not', async () => {
  const mei = await inCall('member');
  const beside = await page('guest');
  await beside.socket.timeout(5_000).emitWithAck('space:join', room);
  await mei.screen(true);
  const ada = await inCall('admin');
  assert.equal(ada.joined.screen_sharer, ids.member);
  const list = beside.next('huddle:snapshot');
  beside.socket.emit('huddle:list', {});
  assert.equal((await list).huddles.length, 1);
  assert.equal(JSON.stringify(beside.heard).includes('screen'), false);
});

test('it ends when the person leaves', async () => {
  const ada = await inCall('admin');
  const mei = await inCall('member');
  await mei.screen(true);
  const left = ada.next('huddle:user_left');
  mei.socket.emit('huddle:leave', { huddle_id: call() });
  assert.equal((await left).screen_sharer, null);
  assert.equal(sharer(), null);
  assert.deepEqual(await ada.screen(true), { ok: true }, 'free for the next');
});

test('it ends when the person loses the connection', async () => {
  const ada = await inCall('admin');
  const mei = await inCall('member');
  await mei.screen(true);
  const left = ada.next('huddle:user_left');
  mei.socket.close();
  assert.equal((await left).screen_sharer, null);
  assert.equal(sharer(), null);
});

test('it goes on when somebody else leaves', async () => {
  const mei = await inCall('member');
  const ada = await inCall('admin');
  await mei.screen(true);
  const left = mei.next('huddle:user_left');
  ada.socket.emit('huddle:leave', { huddle_id: call() });
  assert.equal((await left).screen_sharer, ids.member);
  assert.equal(sharer(), ids.member);
});

test('a person removed from the workspace stops sharing and cannot start again', async () => {
  const ada = await inCall('admin');
  const mei = await inCall('member');
  await mei.screen(true);
  const id = call();
  const session = await signIn('member');
  const left = ada.next('huddle:user_left');
  await q('UPDATE org_members SET is_active = false WHERE user_id = $1', [ids.member]);
  try {
    await evictActiveHuddleParticipants({ orgId: org, userId: ids.member, reason: 'org_membership_revoked' });
    assert.equal((await left).screen_sharer, null);
    assert.equal(getScreenSharer(id), null);
    await until('their page is disconnected', () => !mei.socket.connected);
    await assert.rejects(page('member', session), /Invalid token/);
  } finally {
    await q('UPDATE org_members SET is_active = true WHERE user_id = $1', [ids.member]);
  }
});

test('a sign-in ended from another browser ends the screen it shares and its place in the call, and the call goes on', async () => {
  const ada = await inCall('admin');
  const mei = await inCall('member');
  await mei.screen(true);
  await createWebSession({ id: ids.member, org_id: org, email: `${ids.member}@test.local` });
  const { rows: [here] } = await q('SELECT id FROM web_sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1', [ids.member]);
  const left = ada.next('huddle:user_left');
  assert.notEqual(await endOtherSignIns({ id: ids.member, org_id: org, sid: here.id }, undefined), 'signed_out');
  assert.equal((await left).screen_sharer, null);
  await until('their page is disconnected', () => !mei.socket.connected);
  assert.deepEqual([...getRoomBySpace(room, org)!.participants.keys()], [ids.admin]);
  assert.deepEqual(await ada.screen(true), { ok: true });
});

test('a person who loses the room stops sharing', async () => {
  const ada = await inCall('admin');
  const gus = await inCall('guest');
  await gus.screen(true);
  const left = ada.next('huddle:user_left');
  await evictActiveHuddleParticipants({ orgId: org, spaceId: room, userId: ids.guest, reason: 'space_membership_revoked' });
  assert.equal((await left).screen_sharer, null);
  assert.deepEqual(await gus.screen(true), { error: 'You are not an active participant in this huddle', code: 'NOT_PARTICIPANT' });
  assert.equal(sharer(), null);
});

test('four people may share, a fifth person ends it, and with five nobody can start', async () => {
  await inCall('owner');
  await inCall('admin');
  await inCall('guest');
  const mei = await inCall('member');
  assert.deepEqual(await mei.screen(true), { ok: true });
  const joined = mei.next('huddle:user_joined');
  const finn = await inCall('fifth');
  assert.equal((await joined).screen_sharer, null);
  assert.equal(finn.joined.screen_sharer, null);
  assert.deepEqual(await mei.screen(true), { error: 'Screen sharing works in calls of up to 4 people. This call has 5.', code: 'TOO_MANY_PEOPLE' });
  assert.equal(sharer(), null);
});

test('only somebody in the call can start it: not a member outside it, not another tab, not another workspace', async () => {
  const mei = await inCall('member');
  const refused = { error: 'You are not an active participant in this huddle', code: 'NOT_PARTICIPANT' };
  for (const who of ['admin', 'notInRoom', 'member'] as const) {
    const outside = await page(who);
    assert.deepEqual(await outside.screen(true), refused, who);
  }
  const outsider = await page('outsider');
  assert.deepEqual(await outsider.screen(true), { error: 'Huddle not found', code: 'ROOM_NOT_FOUND' });
  assert.equal(sharer(), null);
  await mei.screen(true);
  const tab = await page('member');
  assert.deepEqual(await tab.screen(false), refused, 'another tab of the same person cannot stop it');
  assert.deepEqual(await outsider.screen(false), { error: 'Huddle not found', code: 'ROOM_NOT_FOUND' });
  assert.equal(sharer(), ids.member);
});

test('an agent key opens no connection to share on', async () => {
  const socket = connect(address, { auth: { token: `deft_${'a'.repeat(40)}` }, transports: ['websocket'], reconnection: false, forceNew: true });
  open.push(socket);
  const error = await new Promise<Error>((resolve) => socket.once('connect_error', resolve));
  assert.equal(error.message, 'Invalid token');
});

test('a malformed request is refused, and one without an answer function does no harm', async () => {
  const mei = await inCall('member');
  for (const sharing of ['true', undefined, 1]) {
    assert.deepEqual(await mei.screen(sharing), { error: 'Invalid screen sharing request', code: 'INVALID_PAYLOAD' });
  }
  assert.equal((await mei.screen(true, 'nope')).code, 'INVALID_PAYLOAD');
  assert.equal(sharer(), null);
  mei.socket.emit('huddle:screen');
  mei.socket.emit('huddle:screen', { huddle_id: call(), sharing: true });
  await until('it is handled', () => sharer() === ids.member);
});

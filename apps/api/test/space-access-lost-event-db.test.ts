/**
 * W2-LIFE-003: a person who loses a space is told so at once over their own
 * realtime channel, so an open screen drops the room instead of keeping its
 * title, old messages and composer until a reload.
 *
 *   - removal by the room's creator and leaving send `space:access_lost`
 *     `{ space_id }` to every socket of that person in that org, and to nobody
 *     else; the event carries no content;
 *   - adding the person back sends them `space:member_joined`, the event a
 *     self-join already sends, so the room returns without a reload; the other
 *     members get no new event;
 *   - a member made a guest hears it for the general room, which they leave,
 *     before their connections are closed for the new role;
 *   - archiving keeps announcing `space:deleted` `{ id }` (the client treats it
 *     the same way), to the people who could open the room and nobody else.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/space-access-lost-event-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { getIO, setupSocket } from '../src/socket.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const { io: connectSocket } = createRequire(new URL('../../web/package.json', import.meta.url))('socket.io-client');

const url = safeTestDatabaseUrl();
const ORG = randomUUID();
const OTHER_ORG = randomUUID();
const U = { creator: randomUUID(), guest: randomUUID(), member: randomUUID(), leaver: randomUUID(), owner: randomUUID(), demoted: randomUUID() };
const roles: Record<string, 'owner' | 'member' | 'guest'> = { [U.owner]: 'owner', [U.demoted]: 'member', [U.creator]: 'member', [U.guest]: 'guest', [U.member]: 'member', [U.leaver]: 'member' };
const S = { priv: randomUUID(), other: randomUUID(), doomed: randomUUID(), general: randomUUID() };
const CANARY = `CANARY-ROOM-${randomUUID().slice(0, 8)}`;
let client: pg.Client | undefined;
let unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';

async function call(actor: string, method: string, path: string, body?: unknown) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: actor, org_id: ORG, email: `${actor}@example.test`, sid: `lost-${actor}`, role: roles[actor] } as any);
    await next();
  });
  app.route('/api/spaces', (await import('../src/routes/spaces.js')).spaceRoutes);
  app.route('/api/members', (await import('../src/routes/members.js')).memberRoutes);
  const response = await app.request(path, body === undefined
    ? { method }
    : { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  const text = await response.text();
  let json: any = text;
  try { json = JSON.parse(text); } catch { /* keep text */ }
  return { status: response.status, json, text };
}

before(async () => {
  if (unavailable) return;
  // Before any connection is open: loading them takes a slow computer longer than a connection waits for an answer.
  await Promise.all([import('../src/routes/spaces.js'), import('../src/routes/members.js')]);
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch (error) { unavailable = String(error); return; }
  const q = (text: string, values: unknown[]) => client!.query(text, values);
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [ORG, 'Access lost', `access-lost-${ORG}`]);
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [OTHER_ORG, 'Access lost other', `access-lost-${OTHER_ORG}`]);
  for (const [name, id] of Object.entries(U)) {
    await q('INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,$4,false)', [id, `${id}@example.test`, `Lost ${name}`, 'human']);
    await q('INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)', [randomUUID(), ORG, id, roles[id]]);
  }
  // The guest also belongs to another org: that session must hear nothing.
  await q('INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)', [randomUUID(), OTHER_ORG, U.guest, 'member']);
  const rooms: Array<[string, string[]]> = [
    [S.priv, [U.creator, U.guest, U.member]],
    [S.other, [U.creator, U.leaver, U.member]],
    [S.doomed, [U.creator, U.member]],
  ];
  for (const [id, members] of rooms) {
    await q('INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,$4,$5)', [id, ORG, `${CANARY} ${id}`, 'private', U.creator]);
    for (const member of members) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), id, member]);
    await q('INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,$5)', [randomUUID(), ORG, id, U.creator, `${CANARY} message`]);
  }
  await q("INSERT INTO spaces(id,org_id,name,type,is_default,created_by) VALUES($1,$2,'general','public',true,$3)", [S.general, ORG, U.owner]);
  for (const member of [U.owner, U.demoted, U.member]) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), S.general, member]);
});

after(async () => {
  if (client) {
    const q = (text: string, values: unknown[]) => client!.query(text, values).catch(() => undefined);
    await q('DELETE FROM audit_log WHERE org_id = $1', [ORG]);
    await q('DELETE FROM messages WHERE org_id = $1', [ORG]);
    await q('DELETE FROM space_members WHERE space_id = ANY($1)', [Object.values(S)]);
    await q('DELETE FROM spaces WHERE org_id = $1', [ORG]);
    await q('DELETE FROM org_members WHERE org_id = ANY($1)', [[ORG, OTHER_ORG]]);
    await q('DELETE FROM users WHERE id = ANY($1)', [Object.values(U)]);
    await q('DELETE FROM orgs WHERE id = ANY($1)', [[ORG, OTHER_ORG]]);
    await client.end();
  }
  await closeDb();
});

async function harness() {
  const server = createServer();
  const sockets = setupSocket(server, {
    verifyAccess: async (token: string) => {
      const [, uid, org] = token.split('|');
      return { id: uid, org_id: org || ORG, email: `${uid}@example.test`, sid: `ws-${token}`, exp: Math.floor(Date.now() / 1000) + 600 } as any;
    },
    requireMembership: async () => ({ role: 'member' }) as any,
    getSpaceAccess: async () => undefined,
    recordLastSeen: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const clients: any[] = [];
  const open = async (uid: string, org = ORG, tab = 'a') => {
    const socket = connectSocket(`http://127.0.0.1:${port}`, { auth: { token: `${tab}|${uid}|${org}` }, transports: ['websocket'], reconnection: false });
    clients.push(socket);
    const events: Array<{ event: string; data: any }> = [];
    socket.onAny((event: string, data: unknown) => events.push({ event, data }));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`presence:init timed out for ${uid}`)), 5_000);
      socket.once('presence:init', () => { clearTimeout(timer); resolve(); });
    });
    return { socket, events };
  };
  return {
    open,
    close: async () => {
      for (const socket of clients) socket.close();
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
    },
  };
}

const named = (events: Array<{ event: string; data: any }>, name: string) => events.filter((e) => e.event === name).map((e) => e.data);
const spaceEvents = (events: Array<{ event: string; data: any }>) => events.filter((e) => e.event.startsWith('space:'));

async function waitFor(cond: () => boolean, label: string) {
  const deadline = Date.now() + 5_000;
  while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), `timed out: ${label}`);
}

test('W2-LIFE-003: a removed guest hears space:access_lost on every tab, with the space id only; nobody else does', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const realtime = await harness();
  try {
    const guestTab = await realtime.open(U.guest);
    const guestOtherTab = await realtime.open(U.guest, ORG, 'b');
    const guestOtherOrg = await realtime.open(U.guest, OTHER_ORG);
    const creator = await realtime.open(U.creator);
    const member = await realtime.open(U.member);
    for (const tab of [guestTab, creator, member]) tab.socket.emit('space:join', S.priv);
    await new Promise((r) => setTimeout(r, 100));

    const removed = await call(U.creator, 'DELETE', `/api/spaces/${S.priv}/members/${U.guest}`);
    assert.equal(removed.status, 200, removed.text);
    await waitFor(() => named(guestTab.events, 'space:access_lost').length > 0 && named(guestOtherTab.events, 'space:access_lost').length > 0, 'guest access_lost');
    await new Promise((r) => setTimeout(r, 150));

    for (const tab of [guestTab, guestOtherTab]) {
      assert.deepEqual(named(tab.events, 'space:access_lost'), [{ space_id: S.priv }]);
      assert.doesNotMatch(JSON.stringify(spaceEvents(tab.events)), new RegExp(CANARY));
    }
    assert.deepEqual(named(guestOtherOrg.events, 'space:access_lost'), [], 'the guest session for another org hears nothing');
    assert.deepEqual(named(creator.events, 'space:access_lost'), [], 'the remover gets no access-lost event');
    assert.deepEqual(named(member.events, 'space:access_lost'), [], 'a remaining member gets no access-lost event');
    assert.equal((await call(U.guest, 'GET', `/api/spaces/${S.priv}`)).status, 403);

    // Re-adding: the guest hears the existing added event, and nobody else hears a new one.
    const before = { creator: spaceEvents(creator.events).length, member: spaceEvents(member.events).length };
    const added = await call(U.creator, 'POST', `/api/spaces/${S.priv}/members`, { user_id: U.guest });
    assert.equal(added.status, 201, added.text);
    await waitFor(() => named(guestTab.events, 'space:member_joined').length > 0, 'guest member_joined');
    await new Promise((r) => setTimeout(r, 150));
    assert.deepEqual(named(guestTab.events, 'space:member_joined'), [{ space_id: S.priv, user_id: U.guest }]);
    assert.deepEqual(named(guestOtherTab.events, 'space:member_joined'), [{ space_id: S.priv, user_id: U.guest }]);
    assert.deepEqual(named(guestOtherOrg.events, 'space:member_joined'), []);
    assert.equal(spaceEvents(creator.events).length, before.creator, 'the adder gets no new space event');
    assert.equal(spaceEvents(member.events).length, before.member, 'a remaining member gets no new space event');
    assert.equal((await call(U.guest, 'GET', `/api/spaces/${S.priv}`)).status, 200);
  } finally {
    await realtime.close();
  }
});

test('W2-LIFE-003: leaving a room sends space:access_lost to the leaver only', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const realtime = await harness();
  try {
    const leaver = await realtime.open(U.leaver);
    const member = await realtime.open(U.member);
    const left = await call(U.leaver, 'DELETE', `/api/spaces/${S.other}/members/me`);
    assert.equal(left.status, 200, left.text);
    await waitFor(() => named(leaver.events, 'space:access_lost').length > 0, 'leaver access_lost');
    await new Promise((r) => setTimeout(r, 150));
    assert.deepEqual(named(leaver.events, 'space:access_lost'), [{ space_id: S.other }]);
    assert.deepEqual(named(member.events, 'space:access_lost'), []);
  } finally {
    await realtime.close();
  }
});

test('a member made a guest hears that the general room is gone, on every tab, before the connection closes', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const realtime = await harness();
  try {
    const tabs = [await realtime.open(U.demoted), await realtime.open(U.demoted, ORG, 'b')];
    const member = await realtime.open(U.member);
    const changed = await call(U.owner, 'PATCH', `/api/members/${U.demoted}`, { role: 'guest' });
    assert.equal(changed.status, 200, changed.text);
    await waitFor(() => tabs.every((tab) => !tab.socket.connected), 'closed for the new role');
    for (const tab of tabs) assert.deepEqual(named(tab.events, 'space:access_lost'), [{ space_id: S.general }]);
    assert.deepEqual(named(member.events, 'space:access_lost'), []);
    assert.equal((await call(U.demoted, 'GET', `/api/spaces/${S.general}`)).status, 403);
  } finally {
    await realtime.close();
  }
});

test('W2-LIFE-003: archiving announces space:deleted with the id only', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const realtime = await harness();
  try {
    const member = await realtime.open(U.member);
    const outside = [await realtime.open(U.guest), await realtime.open(U.leaver), await realtime.open(U.guest, OTHER_ORG)];
    const archived = await call(U.creator, 'DELETE', `/api/spaces/${S.doomed}`);
    assert.equal(archived.status, 200, archived.text);
    await waitFor(() => named(member.events, 'space:deleted').length > 0, 'member space:deleted');
    // One that everyone gets, sent after it: what was on its way before it is there by then.
    getIO()!.to([`org:${ORG}`, `org:${OTHER_ORG}`]).emit('workspace:updated', { id: 'last' });
    for (const one of outside) {
      await waitFor(() => named(one.events, 'workspace:updated').length > 0, 'the last event');
      assert.deepEqual(named(one.events, 'space:deleted'), [], 'who was not in the room does not hear of it');
    }
    assert.deepEqual(named(member.events, 'space:deleted'), [{ id: S.doomed }]);
    assert.doesNotMatch(JSON.stringify(spaceEvents(member.events)), new RegExp(CANARY));
  } finally {
    await realtime.close();
  }
});

test('an archived channel: members who read it without being in it hear of it, guests who were not in it do not, and only once', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = randomUUID();
  await client!.query("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,$3,'public',$4)", [id, ORG, `${CANARY} open`, U.creator]);
  await client!.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), id, U.creator]);
  const realtime = await harness();
  try {
    const [reader, guest] = [await realtime.open(U.member), await realtime.open(U.guest)];
    const archive = async () => assert.equal((await call(U.creator, 'DELETE', `/api/spaces/${id}`)).status, 200);
    const last = async (one: typeof reader, marks: number) => {
      getIO()!.to(`org:${ORG}`).emit('workspace:updated', { id: 'last' });
      await waitFor(() => named(one.events, 'workspace:updated').length >= marks, 'the last event');
    };
    await Promise.all([archive(), archive()]);
    await waitFor(() => named(reader.events, 'space:deleted').length > 0, 'the reader hears of it');
    await archive();
    await last(guest, 1);
    await last(reader, 2);
    assert.deepEqual([named(reader.events, 'space:deleted'), named(guest.events, 'space:deleted')], [[{ id }], []]);
  } finally {
    await realtime.close();
  }
});

test('two people who add the same person at one moment: one adds them, the other hears that they are there', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const add = (actor: string) => call(actor, 'POST', `/api/spaces/${S.other}/members`, { user_id: U.owner });
  for (let round = 0; round < 5; round += 1) {
    await client!.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [S.other, U.owner]);
    const answers = await Promise.all([add(U.creator), add(U.member), add(U.creator)]);
    assert.deepEqual(answers.map((answer) => answer.status).sort(), [201, 409, 409], answers.map((answer) => answer.text).join());
  }
  await client!.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [S.other, U.owner]);
});

test('adding someone to a room runs again when the database ended it to resolve a deadlock', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const name = `add_once_${randomUUID().replaceAll('-', '')}`;
  await client!.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [S.general, U.guest]);
  await client!.query("DELETE FROM audit_log WHERE org_id = $1 AND action = 'general_guests.kept'", [ORG]);
  await client!.query(`CREATE SEQUENCE ${name}`);
  // The first try ends after both the membership row and the guest audit line were written; the sequence keeps its count across rollback.
  await client!.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF nextval('${name}') = 1 THEN RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01'; END IF; RETURN NEW; END $$`);
  await client!.query(`CREATE TRIGGER ${name} AFTER INSERT ON audit_log FOR EACH ROW
    WHEN (NEW.org_id = '${ORG}' AND NEW.action = 'general_guests.kept') EXECUTE FUNCTION ${name}()`);
  const realtime = await harness();
  try {
    const guestTab = await realtime.open(U.guest);
    const ownerTab = await realtime.open(U.owner);
    const added = await call(U.owner, 'POST', `/api/spaces/${S.general}/members`, { user_id: U.guest });
    assert.equal(added.status, 201, added.text);
    const runs = Number((await client!.query(`SELECT last_value::int AS runs FROM ${name}`)).rows[0]?.runs ?? 0);
    assert.ok(runs >= 2, `expected retry after deadlock, got ${runs} run(s)`);
    getIO()!.to(`org:${ORG}`).emit('workspace:updated', { id: 'last' });
    await waitFor(() => named(guestTab.events, 'workspace:updated').length > 0 && named(ownerTab.events, 'workspace:updated').length > 0, 'the last event');
    assert.deepEqual(named(guestTab.events, 'space:member_joined'), [{ space_id: S.general, user_id: U.guest }]);
    assert.deepEqual(named(ownerTab.events, 'space:member_joined'), []);
    const members = await client!.query('SELECT 1 FROM space_members WHERE space_id = $1 AND user_id = $2', [S.general, U.guest]);
    assert.equal(members.rows.length, 1, 'one membership row');
    const kept = await client!.query("SELECT 1 FROM audit_log WHERE org_id = $1 AND action = 'general_guests.kept'", [ORG]);
    assert.equal(kept.rows.length, 1, 'one audit entry');
    const notices = await client!.query('SELECT 1 FROM notifications WHERE org_id = $1 AND user_id = $2', [ORG, U.guest]);
    assert.equal(notices.rows.length, 0, 'no stray notification');
  } finally {
    await realtime.close();
    await client!.query(`DROP TRIGGER IF EXISTS ${name} ON audit_log`);
    await client!.query(`DROP FUNCTION IF EXISTS ${name}()`);
    await client!.query(`DROP SEQUENCE IF EXISTS ${name}`);
    await client!.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [S.general, U.guest]);
    await client!.query("DELETE FROM audit_log WHERE org_id = $1 AND action = 'general_guests.kept'", [ORG]);
  }
});

test('a retry after deadlock refuses an agent paused or restricted to its owner between attempts', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const agentUserId = randomUUID();
  const agentEmployeeId = randomUUID();
  const name = `add_agent_${randomUUID().replaceAll('-', '')}`;
  const gate = 710000000 + Math.floor(Math.random() * 1000000);
  await client!.query(
    'INSERT INTO users(id,email,name,kind,is_agent,agent_employee_id) VALUES($1,$2,$3,$4,true,$5)',
    [agentUserId, `${agentUserId}@example.test`, 'Retry Agent', 'agent', agentEmployeeId],
  );
  await client!.query(
    'INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)',
    [randomUUID(), ORG, agentUserId, 'member'],
  );
  await client!.query(
    `INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,trust_level,is_active,is_byoa,runtime_kind,created_by)
     VALUES($1,$2,$3,'Retry Agent',$4,'custom','Test.','conservative',true,true,'custom_mcp',$5)`,
    [agentEmployeeId, ORG, agentUserId, `retry-agent-${agentEmployeeId.slice(0, 8)}`, U.member],
  );
  await client!.query(`CREATE SEQUENCE ${name}`);
  await client!.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF nextval('${name}') = 1 THEN
      PERFORM pg_advisory_xact_lock(${gate});
      RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01';
    END IF;
    RETURN NEW;
  END $$`);
  await client!.query(`CREATE TRIGGER ${name} AFTER INSERT ON space_members FOR EACH ROW
    WHEN (NEW.space_id = '${S.other}' AND NEW.user_id = '${agentUserId}') EXECUTE FUNCTION ${name}()`);
  const waitForTrigger = async (label: string) => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const { rows: [row] } = await client!.query(`SELECT is_called FROM ${name}`);
      if (row?.is_called) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.fail(`timed out: ${label}`);
  };
  try {
    // 1. Agent is paused between attempt 1 and attempt 2 -> second attempt answers 404.
    await client!.query('SELECT pg_advisory_lock($1)', [gate]);
    const pausedAdd = call(U.creator, 'POST', `/api/spaces/${S.other}/members`, { user_id: agentUserId });
    await waitForTrigger('first attempt reached trigger');
    await client!.query('UPDATE agent_employees SET is_active = false WHERE id = $1', [agentEmployeeId]);
    await client!.query('SELECT pg_advisory_unlock($1)', [gate]);
    const pausedRes = await pausedAdd;
    assert.equal(pausedRes.status, 404, pausedRes.text);
    assert.equal(pausedRes.json.code, 'MEMBER_NOT_FOUND');
    assert.equal((await client!.query('SELECT 1 FROM space_members WHERE space_id = $1 AND user_id = $2', [S.other, agentUserId])).rows.length, 0);

    // 2. Agent becomes a personal agent owned by another member between attempt 1 and attempt 2 -> second attempt answers 403.
    await client!.query('UPDATE agent_employees SET is_active = true, runtime_kind = $2 WHERE id = $1', [agentEmployeeId, 'custom_mcp']);
    await client!.query(`SELECT setval('${name}', 1, false)`);
    await client!.query('SELECT pg_advisory_lock($1)', [gate]);
    const personalAdd = call(U.creator, 'POST', `/api/spaces/${S.other}/members`, { user_id: agentUserId });
    await waitForTrigger('first attempt reached trigger for personal agent check');
    await client!.query('UPDATE agent_employees SET runtime_kind = $2 WHERE id = $1', [agentEmployeeId, 'claude_code']);
    await client!.query('SELECT pg_advisory_unlock($1)', [gate]);
    const personalRes = await personalAdd;
    assert.equal(personalRes.status, 403, personalRes.text);
    assert.equal(personalRes.json.code, 'FORBIDDEN');
    assert.equal((await client!.query('SELECT 1 FROM space_members WHERE space_id = $1 AND user_id = $2', [S.other, agentUserId])).rows.length, 0);
  } finally {
    await client!.query('SELECT pg_advisory_unlock_all()').catch(() => undefined);
    await client!.query(`DROP TRIGGER IF EXISTS ${name} ON space_members`).catch(() => undefined);
    await client!.query(`DROP FUNCTION IF EXISTS ${name}()`).catch(() => undefined);
    await client!.query(`DROP SEQUENCE IF EXISTS ${name}`).catch(() => undefined);
    await client!.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [S.other, agentUserId]).catch(() => undefined);
    await client!.query('DELETE FROM agent_employees WHERE id = $1', [agentEmployeeId]).catch(() => undefined);
    await client!.query('DELETE FROM org_members WHERE org_id = $1 AND user_id = $2', [ORG, agentUserId]).catch(() => undefined);
    await client!.query('DELETE FROM users WHERE id = $1', [agentUserId]).catch(() => undefined);
  }
});

test('direct conversations refuse adding people for members, owners, guests, and agents, while outsiders hear 403 and the check runs inside the transaction', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const dmId = randomUUID();
  const groupDmId = randomUUID();
  const agentConvId = randomUUID();
  const mutableRoomId = randomUUID();
  const agentUserId = randomUUID();
  const agentEmployeeId = randomUUID();
  const unknownUserId = randomUUID();
  const expectedError = {
    error: "People can't be added to a direct conversation. Start a new group conversation with them instead.",
    code: 'CONVERSATION_PEOPLE_FIXED',
  };

  await client!.query(
    'INSERT INTO users(id,email,name,kind,is_agent,agent_employee_id) VALUES($1,$2,$3,$4,true,$5)',
    [agentUserId, `${agentUserId}@example.test`, 'DM Agent', 'agent', agentEmployeeId],
  );
  await client!.query(
    'INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)',
    [randomUUID(), ORG, agentUserId, 'member'],
  );
  await client!.query(
    `INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,trust_level,is_active,is_byoa,runtime_kind,created_by)
     VALUES($1,$2,$3,'DM Agent',$4,'custom','Test.','conservative',true,true,'custom_mcp',$5)`,
    [agentEmployeeId, ORG, agentUserId, `dm-agent-${agentEmployeeId.slice(0, 8)}`, U.owner],
  );
  await client!.query(
    `INSERT INTO spaces(id,org_id,name,type,is_default,created_by) VALUES
     ($1,$5,'direct','dm',false,$6),
     ($2,$5,'group direct','group_dm',false,$6),
     ($3,$5,'agent chat','agent_conversation',true,$6),
     ($4,$5,'normal room','private',false,$6)`,
    [dmId, groupDmId, agentConvId, mutableRoomId, ORG, U.owner],
  );
  for (const [spaceId, userId] of [
    [dmId, U.owner], [dmId, U.guest],
    [groupDmId, U.owner], [groupDmId, U.member], [groupDmId, U.guest],
    [agentConvId, U.owner], [agentConvId, agentUserId], [agentConvId, U.guest],
    [mutableRoomId, U.creator],
  ]) {
    await client!.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), spaceId, userId]);
  }

  const realtime = await harness();
  try {
    const targetTab = await realtime.open(U.member);
    const ownerTab = await realtime.open(U.owner);
    // Member, owner, and guest in dm / group_dm / agent_conversation all get 409 CONVERSATION_PEOPLE_FIXED — including for an agent or unknown user_id.
    for (const [spaceId, actor, target] of [
      [dmId, U.owner, U.member],
      [dmId, U.guest, U.member],
      [dmId, U.owner, agentUserId],
      [dmId, U.owner, unknownUserId],
      [groupDmId, U.owner, U.leaver],
      [groupDmId, U.member, U.leaver],
      [groupDmId, U.guest, U.leaver],
      [groupDmId, U.member, agentUserId],
      [groupDmId, U.guest, unknownUserId],
      [agentConvId, U.owner, U.member],
      [agentConvId, U.guest, U.member],
      [agentConvId, U.owner, unknownUserId],
    ] as const) {
      const res = await call(actor, 'POST', `/api/spaces/${spaceId}/members`, { user_id: target });
      assert.equal(res.status, 409, `${spaceId}/${actor}/${target}: ${res.text}`);
      assert.deepEqual(res.json, expectedError);
    }
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(named(targetTab.events, 'space:member_joined'), [], 'refused add emits no member_joined event');
    assert.deepEqual(named(ownerTab.events, 'space:member_joined'), [], 'refused add emits no event to existing members');
    assert.equal((await client!.query('SELECT 1 FROM space_members WHERE space_id = $1 AND user_id = $2', [agentConvId, U.member])).rows.length, 0);

    // Outsiders hear the same 403 FORBIDDEN as for any space they are not in.
    for (const spaceId of [dmId, groupDmId, agentConvId]) {
      const outside = await call(U.leaver, 'POST', `/api/spaces/${spaceId}/members`, { user_id: U.demoted });
      assert.equal(outside.status, 403, outside.text);
      assert.deepEqual(outside.json, { error: 'Not a member of this space', code: 'FORBIDDEN' });
    }

    // Normal room still allows adding a member.
    const addedNormal = await call(U.creator, 'POST', `/api/spaces/${mutableRoomId}/members`, { user_id: U.member });
    assert.equal(addedNormal.status, 201, addedNormal.text);

    // The locked check must see the current room type even when the first check saw a private channel.
    for (const fixedType of ['group_dm', 'agent_conversation'] as const) {
      await client!.query("UPDATE spaces SET type = 'private' WHERE id = $1", [mutableRoomId]);
      const lockKey = `deft-room-access:${ORG}:${U.owner}`;
      await client!.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [lockKey]);
      const inFlight = call(U.creator, 'POST', `/api/spaces/${mutableRoomId}/members`, { user_id: U.owner });
      const deadline = Date.now() + 5_000;
      let waitingOnLock = false;
      while (Date.now() < deadline) {
        const { rows } = await client!.query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted");
        if (rows.length > 0) {
          waitingOnLock = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(waitingOnLock, true, 'add-member transaction reached the room-access lock');
      await client!.query("UPDATE spaces SET type = $2 WHERE id = $1", [mutableRoomId, fixedType]);
      await client!.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockKey]);
      const raced = await inFlight;
      assert.equal(raced.status, 409, raced.text);
      assert.deepEqual(raced.json, expectedError);
      assert.equal((await client!.query('SELECT 1 FROM space_members WHERE space_id = $1 AND user_id = $2', [mutableRoomId, U.owner])).rows.length, 0);
    }
    const addAgent = await call(U.creator, 'POST', `/api/spaces/${mutableRoomId}/members`, { user_id: agentUserId });
    assert.equal(addAgent.status, 409, addAgent.text);
    assert.deepEqual(addAgent.json, expectedError);

    // Default-space auto-join (promoting a guest to member) joins public/private defaults but never fixed conversation types.
    const promotedGuestId = randomUUID();
    await client!.query('INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,$4,false)', [promotedGuestId, `${promotedGuestId}@example.test`, 'Promoted Guest', 'human']);
    await client!.query('INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,$4)', [randomUUID(), ORG, promotedGuestId, 'guest']);
    try {
      const promoted = await call(U.owner, 'PATCH', `/api/members/${promotedGuestId}`, { role: 'member' });
      assert.equal(promoted.status, 200, promoted.text);
      const joinedRows = await client!.query('SELECT space_id FROM space_members WHERE user_id = $1', [promotedGuestId]);
      const joinedIds = joinedRows.rows.map((r: { space_id: string }) => r.space_id);
      assert.ok(joinedIds.includes(S.general), 'promoted member joins default public space');
      assert.equal(joinedIds.includes(agentConvId), false, 'default-space auto-join must exclude agent_conversation');
    } finally {
      await client!.query('DELETE FROM space_members WHERE user_id = $1', [promotedGuestId]).catch(() => undefined);
      await client!.query('DELETE FROM org_members WHERE org_id = $1 AND user_id = $2', [ORG, promotedGuestId]).catch(() => undefined);
      await client!.query('DELETE FROM users WHERE id = $1', [promotedGuestId]).catch(() => undefined);
    }
  } finally {
    await realtime.close();
    await client!.query('SELECT pg_advisory_unlock_all()').catch(() => undefined);
    await client!.query('DELETE FROM space_members WHERE space_id = ANY($1)', [[dmId, groupDmId, agentConvId, mutableRoomId]]).catch(() => undefined);
    await client!.query('DELETE FROM spaces WHERE id = ANY($1)', [[dmId, groupDmId, agentConvId, mutableRoomId]]).catch(() => undefined);
    await client!.query('DELETE FROM agent_employees WHERE id = $1', [agentEmployeeId]).catch(() => undefined);
    await client!.query('DELETE FROM org_members WHERE org_id = $1 AND user_id = $2', [ORG, agentUserId]).catch(() => undefined);
    await client!.query('DELETE FROM users WHERE id = $1', [agentUserId]).catch(() => undefined);
  }
});

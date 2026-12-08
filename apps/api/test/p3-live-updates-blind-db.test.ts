/** Blind contract tests: authored from the work order and production code only. */
import assert from 'node:assert/strict';
import { randomUUID as nodeRandomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import test from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { db, closeDb } from '../src/lib/db.js';
import { setupSocket, emitTaskAgentProgress } from '../src/socket.js';
import { userStatusRoutes } from '../src/routes/user-status.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

type Data = Record<string, unknown>;
const randomUUID = (): string => nodeRandomUUID();
type Client = {
  id?: string;
  connected: boolean;
  onAny(listener: (event: string, data: Data) => void): void;
  once(event: string, listener: (...args: unknown[]) => void): void;
  close(): void;
};
type Peer = { client: Client; user: string; org: string; events: Array<{ event: string; data: Data }> };
const { io: connectSocket } = createRequire(new URL('../../web/package.json', import.meta.url))('socket.io-client') as {
  io(url: string, options: { auth: { token: string }; transports: string[]; reconnection: boolean }): Client;
};
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const url = safeTestDatabaseUrl();

test('P3 blind adversarial live audiences', { skip: !url && 'Requires a disposable DEFT_TEST_DATABASE_URL', timeout: 90_000 }, async (t) => {
  const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await c.connect();
  const org = randomUUID(), foreignOrg = randomUUID();
  const ids = {
    owner: randomUUID(), admin: randomUUID(), member: randomUUID(), reader: randomUUID(),
    guestReader: randomUUID(), guestShared: randomUUID(), guestArchived: randomUUID(),
    guestDm: randomUUID(), guestRemoved: randomUUID(), guestAlone: randomUUID(),
    inactiveHuman: randomUUID(), inactiveAgent: randomUUID(), removedMember: randomUUID(), outsider: randomUUID(),
  };
  type Name = keyof typeof ids;
  const roles = Object.fromEntries(Object.entries(ids).map(([name, id]) => [id,
    name === 'owner' ? 'owner' : name === 'admin' ? 'admin' : name.startsWith('guest') ? 'guest' : 'member',
  ]));
  const room = randomUUID(), archived = randomUUID(), dm = randomUUID(), removable = randomUUID();
  const project = randomUUID(), hiddenProject = randomUUID(), foreignProject = randomUUID();
  const restricted = randomUUID(), normal = randomUUID(), hidden = randomUUID(), deleted = randomUUID(), foreign = randomUUID();
  const peers: Peer[] = [];
  const server = createServer();
  const sockets = setupSocket(server, {
    verifyAccess: async (token: string) => {
      assert.ok(Object.values(ids).includes(token), 'only fixture identities may connect');
      return { id: token, org_id: token === ids.outsider ? foreignOrg : org,
        email: `${token}@example.test`, sid: token, jti: token, purpose: 'web-access' as const,
        role: 'member' as const, exp: Math.floor(Date.now() / 1000) + 600 };
    },
    // Keep real membership authentication; only JWT verification and last-seen writes are replaced.
    recordLastSeen: () => {},
  });
  t.after(async () => {
    for (const peer of peers) peer.client.close();
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
    // All fixture writes are committed, since realtime queries use another pool.
    try {
      await c.query('DELETE FROM task_watchers WHERE task_id IN (SELECT id FROM tasks WHERE org_id = ANY($1::text[]))', [[org, foreignOrg]]);
      await c.query('DELETE FROM task_assignees WHERE task_id IN (SELECT id FROM tasks WHERE org_id = ANY($1::text[]))', [[org, foreignOrg]]);
      await c.query('DELETE FROM tasks WHERE org_id = ANY($1::text[])', [[org, foreignOrg]]);
      await c.query('DELETE FROM project_spaces WHERE project_id = ANY($1::text[])', [[project, hiddenProject, foreignProject]]);
      await c.query('DELETE FROM projects WHERE org_id = ANY($1::text[])', [[org, foreignOrg]]);
      await c.query('DELETE FROM space_members WHERE space_id = ANY($1::text[])', [[room, archived, dm, removable]]);
      await c.query('DELETE FROM spaces WHERE org_id = ANY($1::text[])', [[org, foreignOrg]]);
      await c.query('DELETE FROM org_members WHERE org_id = ANY($1::text[])', [[org, foreignOrg]]);
      await c.query('DELETE FROM users WHERE id = ANY($1::text[])', [Object.values(ids)]);
      await c.query('DELETE FROM orgs WHERE id = ANY($1::text[])', [[org, foreignOrg]]);
    } finally {
      await c.end();
      await closeDb();
    }
  });
  for (const id of [org, foreignOrg]) {
    await c.query('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [id, 'P3 blind audience', `p3-blind-${id}`]);
  }
  for (const [name, id] of Object.entries(ids)) {
    const agent = name === 'inactiveAgent';
    await c.query('INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,$4,$5)',
      [id, `${id}@example.test`, name, agent ? 'agent' : 'human', agent]);
    await c.query('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,true)',
      [randomUUID(), name === 'outsider' ? foreignOrg : org, id, roles[id]]);
  }
  for (const [id, type, isArchived] of [[room, 'private', false], [archived, 'private', true], [dm, 'dm', false], [removable, 'private', false]] as const) {
    await c.query('INSERT INTO spaces(id,org_id,name,type,created_by,is_archived) VALUES($1,$2,$3,$4,$5,$6)',
      [id, org, `blind-${id}`, type, ids.reader, isArchived]);
  }
  for (const [space, users] of [
    [room, [ids.reader, ids.guestShared]], [archived, [ids.reader, ids.guestArchived]],
    [dm, [ids.reader, ids.guestDm]], [removable, [ids.reader, ids.guestRemoved]],
  ] as Array<[string, string[]]>) {
    for (const user of users) await c.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), space, user]);
  }
  for (const [id, scope] of [[project, org], [hiddenProject, org], [foreignProject, foreignOrg]]) {
    await c.query('INSERT INTO projects(id,org_id,name,prefix) VALUES($1,$2,$3,$4)',
      [id, scope, 'Blind project', `B${id!.replaceAll('-', '').slice(0, 8).toUpperCase()}`]);
  }
  await c.query('INSERT INTO project_spaces(id,project_id,space_id) VALUES($1,$2,$3)', [randomUUID(), project, room]);
  for (const [number, id, p, scope, metadata, isDeleted] of [
    [1, restricted, project, org, { visibility: 'restricted', visible_user_ids: [ids.guestReader] }, false],
    [2, normal, project, org, {}, false], [3, hidden, hiddenProject, org, {}, false],
    [4, deleted, project, org, { visible_user_ids: [ids.guestReader] }, true],
    [1, foreign, foreignProject, foreignOrg, {}, false],
  ] as Array<[number, string, string, string, Data, boolean]>) {
    await c.query(`INSERT INTO tasks(id,org_id,project_id,number,title,status,created_by,assignee_id,metadata,is_deleted)
      VALUES($1,$2,$3,$4,'CANARY-TASK','todo',$5,$5,$6,$7)`,
    [id, scope, p, number, scope === org ? ids.reader : ids.outsider, JSON.stringify(metadata), isDeleted]);
  }
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  async function open(name: Name): Promise<Peer> {
    const user = ids[name];
    const client = connectSocket(`http://127.0.0.1:${port}`, { auth: { token: user }, transports: ['websocket'], reconnection: false });
    const peer: Peer = { client, user, org: name === 'outsider' ? foreignOrg : org, events: [] };
    peers.push(peer);
    client.onAny((event, data) => { if (event === 'task:agent_progress' || event === 'user:status_changed') peer.events.push({ event, data }); });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`presence:init timeout: ${name}`)), 5000);
      client.once('presence:init', () => { clearTimeout(timer); resolve(); });
      client.once('connect_error', (error) => { clearTimeout(timer); reject(error); });
    });
    return peer;
  }
  const byName = {} as Record<Name, Peer>;
  for (const name of Object.keys(ids) as Name[]) byName[name] = await open(name);
  const readerTab = await open('reader');
  const aloneTab = await open('guestAlone');
  // Revoke durable access without disconnecting clients or updating their rooms.
  await c.query('UPDATE org_members SET is_active=false WHERE user_id = ANY($1::text[])', [[ids.inactiveHuman, ids.inactiveAgent]]);
  await c.query('DELETE FROM org_members WHERE user_id=$1', [ids.removedMember]);
  const excluded = new Set([ids.inactiveHuman, ids.inactiveAgent, ids.removedMember]);
  const activeMembers = new Set([ids.owner, ids.admin, ids.member, ids.reader]);
  const clear = () => { for (const peer of peers) peer.events.length = 0; };
  async function observe(action: () => unknown | Promise<unknown>, positive?: Peer) {
    clear();
    await action();
    if (positive) {
      const deadline = Date.now() + 4000;
      while (!positive.events.length && Date.now() < deadline) await delay(10);
      assert.ok(positive.events.length, 'authorized positive control must receive an event');
    }
    // Negative assertions also wait for the asynchronous DB audience decision.
    await delay(250);
  }
  function assertStatus(allowed: Set<string>, statusText: string | null, except?: string) {
    for (const peer of peers) {
      const expected = allowed.has(peer.user) && peer.client.id !== except;
      assert.equal(peer.events.length, expected ? 1 : 0, `status audience ${peer.user} tab ${peer.client.id}`);
      if (expected) {
        assert.equal(peer.events[0]!.event, 'user:status_changed');
        assert.equal(peer.events[0]!.data.status_text, statusText);
      }
    }
  }
  async function restStatus(actor: Name, method: 'PATCH' | 'DELETE', body?: Data) {
    const app = new Hono();
    app.use('*', async (ctx, next) => {
      ctx.set('user', { id: ids[actor], org_id: org, sid: ids[actor], email: `${ids[actor]}@example.test` });
      await next();
    });
    app.route('/api/users', userStatusRoutes);
    const response = await app.request('/api/users/status', { method,
      ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    assert.equal(response.status, 200);
  }
  const statusReaders = () => new Set([...activeMembers, ids.guestShared, ids.guestArchived, ids.guestDm, ids.guestRemoved]);
  await t.test('REST status set and clear reach archived/private/DM peers and both actor tabs', async () => {
    await observe(() => restStatus('reader', 'PATCH', { emoji: 'x', text: 'CANARY-STATUS' }), readerTab);
    assertStatus(statusReaders(), 'CANARY-STATUS');
    await observe(() => restStatus('reader', 'DELETE'), readerTab);
    assertStatus(statusReaders(), null);
  });
  await t.test('a guest with no shared space still receives status in both own tabs', async () => {
    const allowed = new Set([...activeMembers, ids.guestAlone]);
    await observe(() => restStatus('guestAlone', 'PATCH', { text: 'CANARY-SELF' }), aloneTab);
    assertStatus(allowed, 'CANARY-SELF');
    await observe(() => restStatus('guestAlone', 'DELETE'), aloneTab);
    assertStatus(allowed, null);
  });
  await t.test('raw status emit uses fresh space membership and honors socket exclusion', async () => {
    await c.query('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [removable, ids.guestRemoved]);
    const allowed = statusReaders();
    allowed.delete(ids.guestRemoved);
    await observe(() => sockets.to(`org:${org}`).except(byName.reader.client.id!).emit('user:status_changed',
      { user_id: ids.reader, status_text: 'CANARY-RAW' }), readerTab);
    assertStatus(allowed, 'CANARY-RAW', byName.reader.client.id);
    await observe(() => sockets.to(`org:${org}`).emit('user:status_changed', { user_id: ids.reader, status_text: null }), readerTab);
    assertStatus(allowed, null);
  });

  const payload = (taskId: string) => ({ task_id: taskId, agent_employee_id: ids.inactiveAgent,
    step_index: 2, total_steps: 5, status: 'failed', step_description: 'CANARY-SECRET-STEP', error: 'CANARY-SECRET-ERR',
    title: 'CANARY-EXTRA-TITLE', metadata: { secret: 'CANARY-NESTED' } });
  function assertProgress(taskId: string, readers: Set<string>, except?: string) {
    const full = payload(taskId);
    const neutral = { task_id: taskId, agent_employee_id: ids.inactiveAgent, step_index: 2, total_steps: 5, status: 'failed' };
    for (const peer of peers) {
      const addressed = peer.org === org && !excluded.has(peer.user) && peer.client.id !== except;
      const expected = addressed && (readers.has(peer.user) || activeMembers.has(peer.user));
      assert.equal(peer.events.length, expected ? 1 : 0, `progress audience ${peer.user} task ${taskId}`);
      if (!expected) continue;
      assert.equal(peer.events[0]!.event, 'task:agent_progress');
      const data = peer.events[0]!.data;
      if (readers.has(peer.user)) assert.deepEqual(data, full, 'readers retain description, error and full payload');
      else assert.deepEqual(data, neutral, 'nonreaders get exact neutral keys, without even null sensitive fields');
    }
  }
  for (const mode of ['helper', 'raw'] as const) {
    for (const [label, id, readers] of [
      ['restricted', restricted, new Set([ids.reader, ids.guestReader])],
      ['normal shared project', normal, new Set([...activeMembers, ids.guestShared])],
      ['normal unshared project', hidden, activeMembers],
      ['soft deleted', deleted, new Set<string>()],
      ['foreign org', foreign, new Set<string>()],
      ['unknown ID', randomUUID(), new Set<string>()],
    ] as Array<[string, string, Set<string>]>) {
      await t.test(`${mode}: ${label} separates neutral progress from readable details`, async () => {
        await observe(() => mode === 'helper' ? emitTaskAgentProgress(org, payload(id))
          : sockets.to(`org:${org}`).emit('task:agent_progress', payload(id)), byName.owner);
        assertProgress(id, readers);
      });
    }
  }
  await t.test('all direct restricted-task relationships grant details, without granting unnamed members details', async () => {
    for (const relation of ['creator', 'assignee', 'coassignee', 'watcher', 'named'] as const) {
      // Guest watchers alone do not count in visibleTaskSql's guest scope.
      const viewer = relation === 'watcher' ? ids.member : ids.guestReader;
      await c.query('UPDATE tasks SET created_by=$2, assignee_id=NULL, metadata=$3 WHERE id=$1',
        [restricted, ids.reader, JSON.stringify({ visibility: 'restricted' })]);
      if (relation === 'creator') await c.query('UPDATE tasks SET created_by=$2 WHERE id=$1', [restricted, viewer]);
      if (relation === 'assignee') await c.query('UPDATE tasks SET assignee_id=$2 WHERE id=$1', [restricted, viewer]);
      if (relation === 'named') await c.query('UPDATE tasks SET metadata=$2 WHERE id=$1',
        [restricted, JSON.stringify({ visibility: 'restricted', visible_user_ids: [viewer] })]);
      if (relation === 'coassignee' || relation === 'watcher') {
        const table = relation === 'watcher' ? 'task_watchers' : 'task_assignees';
        await c.query(`INSERT INTO ${table}(id,task_id,user_id) VALUES($1,$2,$3)`, [randomUUID(), restricted, viewer]);
      }
      try {
        await observe(() => emitTaskAgentProgress(org, payload(restricted)), byName.owner);
        const readers = new Set([ids.reader, viewer]);
        if (relation === 'creator') readers.delete(ids.reader);
        assertProgress(restricted, readers);
      } finally {
        await c.query('DELETE FROM task_watchers WHERE task_id=$1', [restricted]);
        await c.query('DELETE FROM task_assignees WHERE task_id=$1', [restricted]);
      }
    }
  });
  await t.test('raw and helper progress exclusion removes one tab, retaining the other', async () => {
    for (const mode of ['helper', 'raw']) {
      const except = byName.reader.client.id!;
      await observe(() => mode === 'helper' ? emitTaskAgentProgress(org, payload(normal), { except: new Set([except]) })
        : sockets.to(`org:${org}`).except(except).emit('task:agent_progress', payload(normal)), readerTab);
      assertProgress(normal, new Set([...activeMembers, ids.guestShared]), except);
    }
  });
  await t.test('unaddressed and malformed broadcasts fail closed', async () => {
    for (const [event, data] of [
      ['user:status_changed', { user_id: ids.reader, status_text: 'CANARY-GLOBAL' }],
      ['task:agent_progress', payload(normal)],
    ] as Array<[string, Data]>) {
      await observe(() => sockets.emit(event, data));
      assert.ok(peers.every((peer) => peer.events.length === 0), `${event} must not become a global broadcast`);
    }
    for (const data of [{}, { user_id: null }, { user_id: '' }]) {
      await observe(() => sockets.to(`org:${org}`).emit('user:status_changed', { ...data, status_text: 'CANARY-MISSING' }));
      assert.ok(peers.every((peer) => peer.events.length === 0), 'missing subject must fail closed');
    }
    await observe(() => sockets.to(`org:${org}`).emit('task:agent_progress', { status: 'failed', error: 'CANARY-NO-TASK' }));
    assert.ok(peers.every((peer) => peer.events.length === 0));
  });
  await t.test('foreign and nonexistent status subjects cannot be spoofed into an org audience', async () => {
    for (const subject of [ids.outsider, randomUUID()]) {
      await observe(() => sockets.to(`org:${org}`).emit('user:status_changed', { user_id: subject, status_text: 'CANARY-SPOOF' }));
      assert.ok(peers.every((peer) => peer.events.length === 0), 'subject must belong to addressed org');
    }
  });
  await t.test('multi-org status targeting cannot expose an Org A subject to Org B', async () => {
    await observe(() => sockets.to([`org:${org}`, `org:${foreignOrg}`]).emit('user:status_changed',
      { user_id: ids.reader, status_text: 'CANARY-MULTI' }), readerTab);
    const allowed = statusReaders();
    allowed.delete(ids.guestRemoved);
    assertStatus(allowed, 'CANARY-MULTI');
  });
  await t.test('multi-org progress targeting never upgrades a foreign task to readable detail', async () => {
    await observe(() => sockets.to([`org:${org}`, `org:${foreignOrg}`]).emit('task:agent_progress', payload(normal)), readerTab);
    const outsiderEvents = byName.outsider.events.splice(0);
    assert.equal(outsiderEvents.length, 1, 'addressed foreign member may receive neutral progress');
    assert.deepEqual(outsiderEvents[0]!.data, { task_id: normal, agent_employee_id: ids.inactiveAgent,
      step_index: 2, total_steps: 5, status: 'failed' });
    assertProgress(normal, new Set([...activeMembers, ids.guestShared]));
  });
  await t.test('excluding the org room does not fall back to broadcasting to other orgs', async () => {
    for (const event of ['user:status_changed', 'task:agent_progress']) {
      await observe(() => sockets.to(`org:${org}`).except(`org:${org}`).emit(event,
        event === 'user:status_changed' ? { user_id: ids.reader, status_text: 'CANARY-EXCLUDED' } : payload(normal)));
      assert.ok(peers.every((peer) => peer.events.length === 0), `${event}: an empty recipient set stays empty`);
    }
  });
  await t.test('SPEED1 query count stays constant with many tabs and distinct users', async (speed) => {
    for (let i = 0; i < 12; i++) await open(i % 2 ? 'guestShared' : 'reader');
    await delay(250); // Let initial presence queries finish before counting audience decisions.
    const spy = speed.mock.method(db, 'execute');
    for (const event of ['user:status_changed', 'task:agent_progress']) {
      const before = spy.mock.callCount();
      await observe(() => sockets.to(`org:${org}`).emit(event, event === 'user:status_changed'
        ? { user_id: ids.reader, status_text: 'CANARY-BATCH' } : payload(normal)), readerTab);
      assert.equal(spy.mock.callCount() - before, 1, `${event}: one batched audience query regardless of socket count`);
    }
  });
});

// Run through socket-revocation.test.ts. Refuse direct execution without the guard.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { after, test } from 'node:test';
import { once } from 'node:events';
import * as fake from './revocation-fakes.mjs';

if (!process.execArgv.includes('./revocation-guard.mjs')) throw new Error('Missing isolation');
const { Hono } = await import('hono');
const { memberRoutes } = await import('../../src/routes/members.ts');
const { spaceRoutes } = await import('../../src/routes/spaces.ts');
const { setupSocket, captureRealtimeAccessGeneration } = await import('../../src/socket.ts');
const calls = await import('../../src/huddle-rooms.ts');
const { io: connect } = createRequire(new URL('../../../web/package.json', import.meta.url))('socket.io-client');

const app = new Hono();
app.use('*', async (c, next) => {
  c.set('user', { org_id: 'org', id: c.req.path.endsWith('/me') ? 'target' : 'admin' });
  await next();
});
app.route('/members', memberRoutes);
app.route('/spaces', spaceRoutes);

const paths = {
  workspace: '/members/target',
  invite: '/members/invites/unaccepted',
  remove: '/spaces/one/members/target',
  leave: '/spaces/one/members/me',
  archive: '/spaces/one',
};

function gate() {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  return {
    entered: entered.promise,
    open: release.resolve,
    wait() { entered.resolve(); return release.promise; },
  };
}

function query(rows) {
  const chain = { then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject) };
  for (const method of ['where', 'innerJoin', 'limit', 'orderBy', 'groupBy', 'for', 'set', 'returning']) {
    chain[method] = () => chain;
  }
  return chain;
}

const join = (tab, room) => tab.client.timeout(3000).emitWithAck('space:join', room);
async function enterCall(tab, id) {
  const joined = once(tab.client, 'huddle:joined');
  tab.client.emit('huddle:join', { huddle_id: id });
  await joined;
}

async function scenario(kind, mode) {
  const workspace = kind === 'workspace' || kind === 'invite';
  const archive = kind === 'archive';
  const beforeCommit = gate(), committed = gate(), cleanup = gate();
  const lookup = gate(), callLookup = gate(), packet = gate();
  const sessions = new Map(), tabs = [];
  const call = crypto.randomUUID();
  let membership = 'original', transactionDone = false;
  const server = createServer();
  const io = setupSocket(server, {
    async verifyAccess(token) {
      const session = sessions.get(token);
      if (session.holdPacket) await packet.wait();
      if (session.revoked) throw new Error('ended');
      return session.user;
    },
    requireMembership: async () => ({ role: 'member' }),
    recordLastSeen() {},
    async getSpaceAccess(space_id, user) {
      const session = sessions.get(user.sid);
      const affected = space_id === 'one' && (user.id === 'target' || archive);
      const membership_id = affected ? membership : 'unaffected';
      if (affected && session.lookups.length) await session.lookups.shift().wait();
      return membership_id ? { membership_id, space_id, space_name: space_id, user_name: user.id } : undefined;
    },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  async function open(id = 'target', org_id = 'org') {
    const sid = crypto.randomUUID();
    const user = { id, org_id, sid, email: 'member@example.invalid', exp: Date.now() / 1000 + 300 };
    const client = connect(`http://127.0.0.1:${server.address().port}`, {
      auth: { token: sid }, transports: ['websocket'], forceNew: true, reconnection: false,
    });
    const tab = { user, client, messages: [], lost: [], lookups: [] };
    sessions.set(sid, tab);
    tabs.push(tab);
    await once(client, 'presence:init');
    tab.socket = io.sockets.sockets.get(client.id);
    tab.socket.onAnyOutgoing((event, data) => {
      if (event === 'message:new') tab.messages.push(data);
      if (event === 'space:access_lost') tab.lost.push(data.space_id);
    });
    return tab;
  }

  let response, checking, verifying;
  try {
    const a = await open(), b = await open(), peer = await open('peer'), other = await open('target', 'other');
    for (const tab of [a, b, peer]) {
      await join(tab, 'one');
      await join(tab, 'two');
    }
    await join(other, 'elsewhere');
    calls.reserveRoom(call, 'one', 'org', 'peer');
    await enterCall(peer, call);
    if (mode !== 'restore' || !workspace) await enterCall(a, call);

    // Only one tab's session is still listed as active in the database.
    // The second is waiting for its earlier disconnect.
    const rows = new Map([
      [fake.webSessions, [{ id: a.user.sid }]], [fake.spaces, [{ id: 'one', created_by: 'admin' }]],
      [fake.orgMembers, [{ role: 'member', is_active: true }]], [fake.invites, [{ token: 'invite' }]],
    ]);
    const database = {
      select: () => ({ from: table => query(rows.get(table) ?? []) }),
      execute: async () => ({ rows: [] }),
      update: () => query([]),
      delete: table => query(table === fake.spaceMembers && mode !== 'absent' ? [{ id: membership }] : []),
      async transaction(fn) {
        const result = await fn(database);
        await beforeCommit.wait();
        if (mode === 'rollback') throw new Error('rolled back');
        transactionDone = true;
        if (mode !== 'absent') membership = null;
        if (workspace) a.revoked = b.revoked = true;
        await committed.wait();
        return result;
      },
    };
    fake.fixture.db = database;
    fake.fixture.finish = async step => {
      assert.ok(transactionDone);
      if (step !== (workspace ? 'drives' : mode === 'documents' ? 'documents' : 'receipts')) return;
      await cleanup.wait();
      if (mode === 'failure') throw new Error('cleanup failed');
    };

    // An even earlier removal may still be returning from its own commit.
    if (mode === 'older-row') membership = 'intermediate';
    const generation = captureRealtimeAccessGeneration();
    response = app.request(paths[kind], { method: 'DELETE' });
    const reached = barrier => Promise.race([barrier.entered, response.then(r => assert.fail('early response ' + r.status))]);
    await reached(beforeCommit);
    assert.equal(captureRealtimeAccessGeneration(), generation);
    assert.ok(a.socket.rooms.has('space:one') && b.socket.rooms.has('space:one'));

    if (mode === 'pending') {
      // Both lookups captured the old membership and finish after revocation.
      b.lookups.push(lookup, callLookup);
      checking = join(b, 'one').catch(error => error);
      await lookup.entered;
      b.client.emit('huddle:join', { huddle_id: call });
      await callLookup.entered;
    }
    if (mode === 'late-read') {
      a.lookups.push(lookup);
      checking = join(a, 'one').catch(error => error);
      await lookup.entered;
    }
    if (mode === 'same-row') {
      // Reads begun after DELETE but before COMMIT still see the old row.
      await join(a, 'one');
      await enterCall(a, call);
    }
    if (mode === 'disconnect') {
      a.socket.disconnect = () => { throw new Error('disconnect failed'); };
    } else if (mode === 'adapter' && workspace) {
      io.sockets.adapter.disconnectSockets = () => { throw new Error('bulk disconnect failed'); };
    } else if (mode === 'adapter' || mode === 'call-adapter') {
      const leave = a.socket.leave.bind(a.socket);
      a.socket.leave = room => {
        if (room === (mode === 'adapter' ? 'space:one' : 'huddle:' + call)) throw new Error('leave failed');
        return leave(room);
      };
    }
    beforeCommit.open();
    if (mode === 'rollback' || mode === 'absent') {
      committed.open();
      cleanup.open();
      assert.equal((await response).status, mode === 'rollback' ? 500 : kind === 'leave' ? 403 : 404);
      assert.equal(captureRealtimeAccessGeneration(), generation);
      assert.ok(calls.isParticipant(call, 'target', a.socket.id));
      io.to('space:one').emit('message:new', 'one');
      for (const tab of [a, b]) assert.deepEqual(tab.messages, ['one']);
      return;
    }
    await reached(committed);
    let fresh;
    if (['restore', 'restore-call', 'late-read'].includes(mode)) {
      // A new grant completes before the old transaction returns to its handler.
      membership = 'replacement';
      fresh = workspace ? await open() : a;
      if (mode !== 'restore-call') await join(fresh, 'one');
      await enterCall(fresh, call);
      if (mode === 'late-read') {
        lookup.open();
        assert.equal(await checking, undefined);
      }
      fresh.holdPacket = true;
      verifying = join(fresh, 'three').catch(error => error);
      await packet.entered;
    }
    committed.open();
    await reached(cleanup);
    for (const room of ['one', 'two', 'elsewhere']) io.to('space:' + room).emit('message:new', room);
    io.to('org:org').emit('message:new', 'org');
    for (const tab of [a, b]) {
      if (tab === fresh) continue;
      const failedTab = mode.endsWith('adapter') && tab === a;
      const expected = workspace || failedTab ? [] : ['two', 'org'];
      assert.deepEqual(tab.messages, expected, 'old tab delivery during cleanup');
      if (workspace || failedTab) assert.equal(tab.socket.connected, false);
      else if (!archive) assert.deepEqual(tab.lost, ['one']);
    }
    assert.deepEqual(peer.messages, archive ? ['two', 'org'] : ['one', 'two', 'org']);
    assert.deepEqual(other.messages, ['elsewhere']);
    assert.equal(calls.isParticipant(call, 'peer'), !archive);
    if (fresh) {
      const expected = mode === 'restore-call' ? ['two', 'org'] : ['one', 'two', 'org'];
      assert.deepEqual(fresh.messages, workspace ? ['one', 'org'] : expected);
      assert.deepEqual(fresh.lost, []);
      assert.ok(calls.isParticipant(call, 'target', fresh.socket.id));
      packet.open();
      assert.equal(await verifying, undefined, 'valid packet completed');
      assert.ok(fresh.socket.connected && fresh.socket.rooms.has('space:three'));
    } else {
      assert.equal(calls.isParticipant(call, 'target'), false);
    }
    if (mode === 'pending') {
      const rejected = workspace ? undefined : once(b.client, 'huddle:error');
      lookup.open();
      callLookup.open();
      if (workspace) {
        assert.ok(await checking instanceof Error);
      } else {
        assert.equal(await checking, undefined);
        assert.equal((await rejected)[0].code, 'FORBIDDEN');
      }
      assert.ok(!b.socket.rooms.has('space:one') && !calls.isParticipant(call, 'target'));
    }
    if (!archive && !fresh) {
      membership = 'replacement';
      fresh = workspace ? await open() : b;
      await join(fresh, 'one');
      await enterCall(fresh, call);
    }
    cleanup.open();
    assert.equal((await response).status, mode === 'failure' && !workspace ? 500 : 200);
    if (fresh) {
      assert.ok(fresh.socket.connected);
      assert.equal(fresh.socket.rooms.has('space:one'), mode !== 'restore-call');
      assert.ok(calls.isParticipant(call, 'target', fresh.socket.id));
    }
  } finally {
    for (const barrier of [beforeCommit, committed, cleanup, lookup, callLookup, packet]) barrier.open();
    for (const tab of tabs) tab.client.close();
    await Promise.allSettled([response, checking, verifying]);
    calls.destroyRoom(call);
    await new Promise(resolve => io.close(resolve));
    delete fake.fixture.db;
    delete fake.fixture.finish;
  }
}

for (const kind of Object.keys(paths)) {
  const modes = ['pending', 'failure', 'rollback', 'adapter'];
  if (kind !== 'archive') modes.push('restore');
  if (['workspace', 'invite'].includes(kind)) modes.push('disconnect');
  if (['remove', 'leave'].includes(kind)) modes.push('absent', 'same-row', 'older-row', 'restore-call', 'late-read');
  if (['remove', 'leave', 'archive'].includes(kind)) modes.push('documents', 'call-adapter');
  for (const mode of modes) test(`${kind} / ${mode}`, () => scenario(kind, mode));
}
after(() => console.log('Finished route scenarios'));

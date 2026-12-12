// Run through socket-revocation.test.ts. Refuse direct execution without the guard.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { after, test } from 'node:test';
import { EventEmitter, once } from 'node:events';
import * as fake from './revocation-fakes.mjs';

if (!process.execArgv.includes('./revocation-guard.mjs')) throw new Error('Missing isolation');
const { Hono } = await import('hono');
const { memberRoutes } = await import('../../src/routes/members.ts');
const { spaceRoutes } = await import('../../src/routes/spaces.ts');
const { setupSocket, captureRealtimeAccessGeneration } = await import('../../src/socket.ts');
const calls = await import('../../src/huddle-rooms.ts');
const { subscribeToSpace, spaceJoined, watchCatchUp } = await import('../../../web/src/lib/space-socket.ts');
const { io: connect } = createRequire(new URL('../../../web/package.json', import.meta.url))('socket.io-client');

const app = new Hono();
app.use('*', async (c, next) => {
  c.set('user', { org_id: 'org', id: /\/(me|join)$/.test(c.req.path) ? 'target' : 'admin' });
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

// The same subscription and history watchers as the open chat and thread.
// Only the history reads are fake. Observe requests without answering them.
function openChat(tab, canRead, visit) {
  const requests = [], reads = [];
  const observe = (event, id) => requests.push([event, id]);
  tab.client.onAnyOutgoing(observe);
  const unsubscribe = subscribeToSpace(tab.client, 'one', tab.user.id);
  const ready = () => spaceJoined('one');
  const watches = ['space:one', 'thread:reply'].map(key => watchCatchUp(tab.client, key + visit, async () => {
    if (!canRead()) return 'failed';
    reads.push([key, tab.socket.rooms.has('space:one')]);
    return 'ok';
  }, ready));
  return {
    ready, reads, requests,
    async recovered() {
      await ready();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(reads, [['space:one', true], ['thread:reply', true]]);
      assert.deepEqual(requests, [['space:join', 'one']]);
    },
    dispose() {
      for (const watch of watches) watch.dispose();
      unsubscribe();
      tab.client.offAnyOutgoing(observe);
    },
  };
}

async function scenario(kind, mode) {
  const workspace = kind === 'workspace' || kind === 'invite';
  const archive = kind === 'archive';
  const early = mode === 'notice-early' || mode === 'self-join-early';
  const selfJoin = mode.startsWith('self-join');
  const restoredByNotice = early || ['notice', 'self-join', 'expired'].includes(mode);
  const useClient = restoredByNotice || mode === 'old-notice' || mode === 'denied';
  const delayedInsert = gate();
  const beforeCommit = gate(), committed = gate(), cleanup = gate();
  const lookup = gate(), callLookup = gate(), packet = gate(), initialization = gate();
  const sessions = new Map(), tabs = [];
  const call = crypto.randomUUID();
  let membership = 'original', transactionDone = false;
  const server = createServer();
  const io = setupSocket(server, {
    async verifyAccess(token) {
      const session = sessions.get(token);
      if (session.holdPacket) await packet.wait();
      if (session.revoked) throw new Error('ended');
      // Delay the *result* of the second successful session read.
      if (++session.checks === 2 && session.initializing) await initialization.wait();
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
  async function open(id = 'target', org_id = 'org', initializing = false) {
    const sid = crypto.randomUUID();
    const user = { id, org_id, sid, email: 'member@example.invalid', exp: Date.now() / 1000 + 300 };
    const client = connect(`http://127.0.0.1:${server.address().port}`, {
      auth: { token: sid }, transports: ['websocket'], forceNew: true, reconnection: false,
    });
    const tab = { user, client, messages: [], lost: [], rosters: [], ended: [], lookups: [], checks: 0, initializing };
    sessions.set(sid, tab);
    tabs.push(tab);
    tab.ready = once(client, 'presence:init');
    if (initializing) await Promise.all([once(client, 'connect'), initialization.entered]);
    else await tab.ready;
    tab.socket = io.sockets.sockets.get(client.id);
    tab.socket.onAnyOutgoing((event, data) => {
      if (event === 'message:new') tab.messages.push(data);
      if (event === 'space:access_lost') tab.lost.push(data.space_id);
      if (data?.participants || event === 'huddle:snapshot') tab.rosters.push([event, data.participants]);
      if (event === 'huddle:ended') tab.ended.push(data.huddle_id);
    });
    return tab;
  }

  let response, checking, verifying, addition, chat;
  try {
    const a = await open(), b = await open(), peer = await open('peer'), other = await open('target', 'other');
    for (const tab of [a, b, peer]) {
      if (tab === a && useClient) {
        chat = openChat(a, () => !!membership && !a.revoked, ':' + kind + ':' + mode);
        await chat.ready();
      } else await join(tab, 'one');
      await join(tab, 'two');
    }
    await join(other, 'elsewhere');
    calls.reserveRoom(call, 'one', 'org', 'peer');
    await enterCall(peer, call);
    if (!workspace || !['restore', 'initializing'].includes(mode)) await enterCall(a, call);
    if (chat) chat.requests.length = 0;

    let stale;
    if (workspace && (mode === 'initializing' || mode === 'rollback')) {
      stale = await open('target', 'org', true);
      assert.ok(stale.socket.rooms.has('web-session:' + stale.user.sid));
      assert.ok(!stale.socket.rooms.has('org-user:org:target'));
      // A separate revocation has committed but its disconnect has not run.
      stale.revoked = true;
    }

    // Only one of the target's old sessions is still listed as active.
    const rows = new Map([
      [fake.webSessions, [{ id: a.user.sid }]], [fake.spaces, [{ id: 'one', created_by: 'admin' }]],
      [fake.orgMembers, [{ role: 'member', is_active: true }]], [fake.invites, [{ token: 'invite' }]],
    ]);
    const database = {
      select: () => ({ from: table => query(rows.get(table) ?? []) }),
      execute: async () => ({ rows: [] }),
      update: () => query([]),
      insert(table) {
        assert.equal(table, fake.spaceMembers);
        const insert = {
          values: () => insert, onConflictDoNothing: () => insert,
          async returning() {
            if (mode === 'old-notice') await delayedInsert.wait();
            else membership = 'replacement';
            return [{ id: mode === 'old-notice' ? 'earlier' : membership }];
          },
        };
        return insert;
      },
      delete: table => query(table === fake.spaceMembers && mode !== 'absent' ? [{ id: membership }] : []),
      async transaction(fn) {
        if (transactionDone && selfJoin) return fn(database);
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
    const add = () => app.request('/spaces/one/members', {
      method: 'POST', body: JSON.stringify({ user_id: 'target' }),
    });
    if (mode === 'old-notice') {
      // A much earlier insert returns after a different row was removed.
      addition = add();
      await Promise.race([delayedInsert.entered, addition.then(() => assert.fail('expected delayed insert'))]);
    }
    const generation = captureRealtimeAccessGeneration();
    response = app.request(paths[kind], { method: 'DELETE' });
    const reached = barrier => Promise.race([barrier.entered, response.then(r => assert.fail('early response ' + r.status))]);
    await reached(beforeCommit);
    assert.equal(captureRealtimeAccessGeneration(), generation);
    assert.ok(a.socket.rooms.has('space:one') && b.socket.rooms.has('space:one'));

    if (stale) {
      // The under-lock snapshot is complete. Initialization finishes before
      // this removal returns and the tab is now a passive workspace listener.
      initialization.open();
      await stale.ready;
      assert.ok(stale.socket.rooms.has('org:org'));
    }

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
      assert.deepEqual(a.ended, []);
      io.to('space:one').emit('message:new', 'one');
      for (const tab of [a, b]) assert.deepEqual(tab.messages, ['one']);
      if (stale) assert.ok(stale.socket.connected, 'rollback has no local effects');
      return;
    }
    await reached(committed);
    let fresh;
    if (restoredByNotice || mode === 'old-notice') {
      const prior = chat.ready();
      a.holdPacket = !early;
      const added = once(a.client, 'space:member_joined');
      delayedInsert.open();
      addition ??= selfJoin ? app.request('/spaces/one/join', { method: 'POST' }) : add();
      assert.equal((await addition).status, selfJoin ? 200 : 201);
      assert.equal((await added)[0].space_id, 'one');
      assert.notEqual(chat.ready(), prior, 'the open chat requested a checked rejoin');
      if (early) {
        await chat.recovered();
        fresh = a;
      } else {
        await packet.entered;
        assert.deepEqual(chat.reads, []);
      }
    }
    if (['restore', 'restore-chat', 'restore-call', 'late-read', 'initializing'].includes(mode)) {
      // A new grant completes before the old transaction returns to its handler.
      membership = 'replacement';
      fresh = workspace ? await open() : a;
      if (mode !== 'restore-call') await join(fresh, 'one');
      if (mode !== 'restore-chat') await enterCall(fresh, call);
      if (mode === 'late-read') {
        lookup.open();
        assert.equal(await checking, undefined);
      }
      fresh.holdPacket = true;
      verifying = join(fresh, 'three').catch(error => error);
      await packet.entered;
    }
    // Count dispatches from the local cutoff, including events sent just
    // before a disconnect. Frames queued before this point aren't revocable.
    for (const tab of tabs) tab.rosters.length = 0;
    committed.open();
    await reached(cleanup);
    const keptCall = !!fresh && mode !== 'restore-chat' && !early;
    const remaining = [{ user_id: 'peer', user_name: 'peer', muted: false }];
    const changed = !archive && !keptCall;
    for (const tab of tabs) {
      const expected = [];
      if (changed && tab === peer) expected.push(['huddle:user_left', remaining]);
      if (changed && (tab === peer || tab === fresh)) expected.push(['huddle:updated', remaining]);
      assert.deepEqual(tab.rosters, expected, 'rosters at cutoff for tab ' + tabs.indexOf(tab));
    }
    if (!keptCall && mode !== 'call-adapter') assert.ok(a.ended.includes(call), 'direct termination');
    if (archive) assert.equal(calls.getRoom(call), undefined);
    for (const room of ['one', 'two', 'elsewhere']) io.to('space:' + room).emit('message:new', room);
    io.to('org:org').emit('message:new', 'org');
    if (stale) {
      assert.deepEqual(stale.messages, [], 'initializing session received workspace delivery');
      assert.equal(stale.socket.connected, false);
    }
    for (const tab of [a, b]) {
      if (tab === fresh) continue;
      const failedTab = mode.endsWith('adapter') && tab === a;
      const expected = workspace || failedTab ? [] : ['two', 'org'];
      assert.deepEqual(tab.messages, expected, 'old tab delivery during cleanup');
      if (workspace || failedTab) assert.equal(tab.socket.connected, false);
      else if (!archive) assert.deepEqual(tab.lost, restoredByNotice ? [] : ['one']);
    }
    assert.deepEqual(peer.messages, archive ? ['two', 'org'] : ['one', 'two', 'org']);
    assert.deepEqual(other.messages, ['elsewhere']);
    assert.equal(calls.isParticipant(call, 'peer'), !archive);
    if (fresh) {
      const expected = mode === 'restore-call' ? ['two', 'org'] : ['one', 'two', 'org'];
      assert.deepEqual(fresh.messages, workspace ? ['one', 'org'] : expected);
      assert.deepEqual(fresh.lost, []);
      assert.equal(calls.isParticipant(call, 'target', fresh.socket.id), keptCall);
      if (!early) {
        packet.open();
        assert.equal(await verifying, undefined, 'valid packet completed');
        assert.ok(fresh.socket.connected && fresh.socket.rooms.has('space:three'));
      }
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
    if (mode === 'old-notice' || mode === 'expired') {
      // Neither a delayed notice nor a genuine re-add overrides a denial.
      if (mode === 'expired') a.revoked = true;
      const closed = once(a.client, 'disconnect');
      packet.open();
      await closed;
      assert.deepEqual(chat.reads, []);
      assert.equal(a.socket.connected, false);
    } else if (mode === 'denied') {
      // Replay a stale addition after access has gone. A checked request
      // gets a terminal answer, never a subscription or a call.
      const added = once(a.client, 'space:member_joined');
      a.socket.emit('space:member_joined', { space_id: 'one', user_id: 'target' });
      await added;
      await chat.ready();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(chat.requests, [['space:join', 'one']]);
      assert.deepEqual(chat.reads, []);
      assert.ok(a.socket.connected && !a.socket.rooms.has('space:one'));
      assert.ok(!calls.isParticipant(call, 'target'));
    } else if (restoredByNotice && !early) {
      // Neither notice nor pending verification grants chat or call access.
      assert.ok(!a.socket.rooms.has('space:one'));
      packet.open();
      await chat.recovered();
      assert.ok(a.socket.connected && a.socket.rooms.has('space:one'));
      io.to('space:one').emit('message:new', 'after join');
      assert.deepEqual(a.messages, ['two', 'org', 'after join']);
      assert.deepEqual(b.messages, ['two', 'org']);
    }
    if (!archive && !fresh && !chat) {
      membership = 'replacement';
      fresh = workspace ? await open() : b;
      await join(fresh, 'one');
      await enterCall(fresh, call);
    }
    cleanup.open();
    assert.equal((await response).status, mode === 'failure' && !workspace ? 500 : 200);
    if (stale) {
      io.to('space:one').emit('message:new', 'chat after response');
      io.to('org:org').emit('message:new', 'workspace after response');
      for (const tab of [stale, a, b]) assert.deepEqual(tab.messages, []);
      assert.deepEqual(fresh.messages, ['one', 'org', 'chat after response', 'workspace after response']);
    }
    if (fresh) {
      assert.ok(fresh.socket.connected);
      assert.equal(fresh.socket.rooms.has('space:one'), mode !== 'restore-call');
      assert.equal(calls.isParticipant(call, 'target', fresh.socket.id), mode !== 'restore-chat' && !early);
    }
    if (chat) {
      assert.ok(!calls.isParticipant(call, 'target'));
      if (restoredByNotice && mode !== 'expired') {
        io.to('space:one').emit('message:new', 'live after response');
        assert.equal(a.messages.at(-1), 'live after response');
        assert.deepEqual(chat.requests, [['space:join', 'one']]);
      }
    }
  } finally {
    chat?.dispose();
    for (const barrier of [beforeCommit, committed, cleanup, lookup, callLookup, packet, initialization, delayedInsert]) barrier.open();
    for (const tab of tabs) tab.client.close();
    await Promise.allSettled([response, checking, verifying, addition]);
    calls.destroyRoom(call);
    await new Promise(resolve => io.close(resolve));
    delete fake.fixture.db;
    delete fake.fixture.finish;
  }
}

// Run the fake clock before opening transports so it cannot interfere with
// WebSocket close timers from earlier scenarios.
test('only the open chat for this member rejoins, and switching cancels its pending recovery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = new EventEmitter();
  client.connected = true;
  const sent = [], answers = [];
  client.on('space:join', (id, answer) => { sent.push(id); answers.push(answer); });
  const added = (space_id, user_id) => client.emit('space:member_joined', { space_id, user_id });
  const close = subscribeToSpace(client, 'one', 'me');
  answers.shift()();
  let reads = 0;
  const watch = watchCatchUp(client, 'thread:switch', async () => { reads++; return 'ok'; }, () => spaceJoined('one'));
  added('two', 'me');
  added('one', 'peer');
  client.emit('space:member_joined', null);
  assert.deepEqual(sent, ['one']);
  added('one', 'me');
  assert.deepEqual(sent, ['one', 'one']);
  await new Promise(resolve => setImmediate(resolve));
  watch.dispose();
  close();
  const closeNext = subscribeToSpace(client, 'two', 'me');
  added('one', 'me');
  answers.shift()({ retry: true });
  answers.shift()();
  t.mock.timers.tick(60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent, ['one', 'one', 'two']);
  assert.equal(reads, 0);
  closeNext();
  assert.equal(client.listenerCount('space:member_joined'), 0);
});

for (const kind of Object.keys(paths)) {
  const modes = ['pending', 'failure', 'rollback', 'adapter'];
  if (kind !== 'archive') modes.push('restore', 'restore-chat');
  if (['workspace', 'invite'].includes(kind)) modes.push('disconnect', 'initializing');
  if (['remove', 'leave'].includes(kind)) {
    modes.push('absent', 'same-row', 'older-row', 'restore-call', 'late-read', 'notice', 'self-join',
      'notice-early', 'self-join-early', 'old-notice', 'expired', 'denied');
  }
  if (['remove', 'leave', 'archive'].includes(kind)) modes.push('documents', 'call-adapter');
  for (const mode of modes) test(`${kind} / ${mode}`, () => scenario(kind, mode));
}
after(() => console.log('Finished route scenarios'));

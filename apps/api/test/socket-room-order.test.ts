/**
 * An open page joins and leaves rooms over its socket. What it asked for last
 * must be what holds, however long each packet's own access check takes. No
 * database: the checks are stand-ins held open by the test.
 *
 * Run: pnpm --filter @deft/api test test/socket-room-order.test.ts
 */
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as huddle from '../src/huddle-rooms.js';
import { bumpRealtimeAccessGeneration, connectedSessionIds, evictActiveHuddleParticipants, setupSocket, type SocketUser } from '../src/socket.js';

const { io: connect } = createRequire(new URL('../../web/package.json', import.meta.url))('socket.io-client');
const user: SocketUser = {
  id: 'room-order-user', email: 'room-order@deft.invalid', org_id: 'room-order-org', sid: 'room-order-session',
  exp: Math.floor(Date.now() / 1000) + 300,
};

type Held = { pass: () => void; fail: () => void; promise: Promise<void> };
function held(): Held {
  let pass!: () => void;
  let fail!: () => void;
  const promise = new Promise<void>((resolve, reject) => { pass = resolve; fail = () => reject(new Error('refused')); });
  promise.catch(() => {});
  return { pass, fail, promise };
}
async function until(what: string, done: () => boolean) {
  const deadline = Date.now() + 5_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

/** A connected page whose packets each wait for `packets[n]`, and whose room lookups wait for `rooms[n]`, when given. Lookups numbered in `refused` find no access. */
async function page({ packets = [], rooms = [], refused = [] }: { packets?: Held[]; rooms?: Held[]; refused?: number[] }) {
  const tabs = new Map<string, { orgId: string; ready: boolean }>();
  let packetChecks = 0;
  let roomChecks = 0;
  const server = createServer();
  const sockets = setupSocket(server, {
    verifyAccess: async (token) => {
      const tab = tabs.get(token)!;
      if (tab.ready) await packets[packetChecks++]?.promise;
      return { ...user, org_id: tab.orgId, sid: token } as any;
    },
    requireMembership: async () => ({ role: 'member' }) as any,
    getSpaceAccess: async (spaceId) => {
      const lookup = roomChecks++;
      await rooms[lookup]?.promise;
      if (refused.includes(lookup)) return undefined;
      return { space_id: spaceId, space_name: 'Room', user_name: 'Person' };
    },
    recordLastSeen: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  async function openTab(orgId: string) {
    const token = crypto.randomUUID();
    const tab = { orgId, ready: false };
    tabs.set(token, tab);
    const client = connect(`http://127.0.0.1:${(server.address() as { port: number }).port}`, {
      auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true,
    });
    await new Promise<void>((resolve) => client.once('presence:init', () => resolve()));
    tab.ready = true;
    return client;
  }
  const client = await openTab(user.org_id);
  return {
    client,
    openTab,
    packetChecks: () => packetChecks,
    roomChecks: () => roomChecks,
    inRoom: (room: string) => (sockets.sockets.adapter.rooms.get(`space:${room}`)?.size ?? 0) === 1,
    serverSocket: () => [...sockets.sockets.sockets.values()][0]!,
    online: () => sockets.sockets.sockets.size === 1,
    close: async () => {
      for (const one of [...packets, ...rooms]) one.pass();
      client.close();
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
    },
  };
}

/** Every order in which `count` checks can end. */
function orders(count: number): number[][] {
  if (count === 0) return [[]];
  return orders(count - 1).flatMap((rest) => Array.from({ length: count }, (_, at) => [...rest.slice(0, at), count - 1, ...rest.slice(at)]));
}

for (const [asked, stays] of [['join, leave, join', true], ['join, leave', false], ['leave, join', true]] as const) {
  const steps = asked.split(', ');
  for (const order of orders(steps.length)) {
    test(`${asked}: the page ends ${stays ? 'in' : 'out of'} the room when the checks end in the order ${order.map((at) => at + 1).join(', ')}`, async () => {
      const packets = steps.map(() => held());
      const run = await page({ packets });
      try {
        for (const step of steps) run.client.emit(`space:${step}`, 'one');
        await until('the packets arrive', () => run.packetChecks() === steps.length);
        for (const at of order) {
          packets[at]!.pass();
          await settle();
        }
        await until('every join is handled', () => run.roomChecks() === steps.filter((step) => step === 'join').length);
        await settle();
        assert.equal(run.inRoom('one'), stays);
      } finally {
        await run.close();
      }
    });
  }
}

test('join, leave: the page is out of the room when the room lookup ends after the leave', async () => {
  const rooms = [held()];
  const run = await page({ rooms });
  try {
    run.client.emit('space:join', 'one');
    run.client.emit('space:leave', 'one');
    run.client.emit('space:join', 'two');
    await until('the second room is joined', () => run.inRoom('two'));
    rooms[0]!.pass();
    await settle();
    assert.equal(run.inRoom('one'), false);
  } finally {
    await run.close();
  }
});

test('join, leave, join: the first lookup ending last changes nothing', async () => {
  const rooms = [held(), held()];
  const run = await page({ rooms });
  try {
    run.client.emit('space:join', 'one');
    run.client.emit('space:leave', 'one');
    run.client.emit('space:join', 'one');
    await until('both lookups start', () => run.roomChecks() === 2);
    rooms[1]!.pass();
    await until('the page is in the room', () => run.inRoom('one'));
    rooms[0]!.pass();
    await settle();
    assert.equal(run.inRoom('one'), true);
  } finally {
    await run.close();
  }
});

test('access that changes for someone else during the lookup does not keep the page out of the room', async () => {
  const rooms = [held()];
  const run = await page({ rooms });
  try {
    run.client.emit('space:join', 'one');
    await until('the lookup starts', () => run.roomChecks() === 1);
    bumpRealtimeAccessGeneration({ orgId: 'another-org', userId: 'someone-else', reason: 'org_role_changed' });
    rooms[0]!.pass();
    await until('the page is in the room', () => run.inRoom('one'));
    assert.equal(run.roomChecks(), 2, 'access is looked up again after the change');
  } finally {
    await run.close();
  }
});

/** Lets every lookup end while access changes elsewhere, until the page is answered. */
async function changeDuringEveryLookup(run: Awaited<ReturnType<typeof page>>, rooms: Held[], first: number, answered: () => boolean) {
  for (let lookup = first + 1; lookup <= rooms.length && !answered(); lookup += 1) {
    await until('a lookup starts', () => run.roomChecks() === lookup || answered());
    if (answered()) break;
    bumpRealtimeAccessGeneration({ orgId: 'another-org', userId: 'someone-else', reason: 'org_role_changed' });
    rooms[lookup - 1]!.pass();
    await settle();
  }
}

test('access that changes during every lookup: after a few lookups the page is told to try again, and stays connected', async () => {
  const rooms = Array.from({ length: 12 }, () => held());
  const run = await page({ rooms });
  try {
    let told: unknown[] | null = null;
    run.client.emit('space:join', 'one', (...reply: unknown[]) => { told = reply; });
    await changeDuringEveryLookup(run, rooms, 0, () => told !== null || !run.online());
    assert.deepEqual(told, [{ retry: true }]);
    assert.equal(run.roomChecks(), 5);
    assert.deepEqual([run.online(), run.inRoom('one')], [true, false]);
  } finally {
    await run.close();
  }
});

test('the page is told when its join has been handled, and is in the room by then', async () => {
  const rooms = [held()];
  const run = await page({ rooms });
  try {
    let inRoomWhenTold: boolean | null = null;
    run.client.emit('space:join', 'one', () => { inRoomWhenTold = run.inRoom('one'); });
    await until('the lookup starts', () => run.roomChecks() === 1);
    await settle();
    assert.equal(inRoomWhenTold, null);
    rooms[0]!.pass();
    await until('the page is told', () => inRoomWhenTold !== null);
    assert.equal(inRoomWhenTold, true);
  } finally {
    await run.close();
  }
});

test('a lookup that fails tells the page to try again, and the connection stays', async () => {
  const rooms = [held()];
  const run = await page({ rooms });
  try {
    let told: unknown[] | null = null;
    run.client.emit('space:join', 'one', (...reply: unknown[]) => { told = reply; });
    await until('the lookup starts', () => run.roomChecks() === 1);
    rooms[0]!.fail();
    await until('the page is told, or the connection ends', () => told !== null || !run.online());
    assert.deepEqual(told, [{ retry: true }]);
    assert.deepEqual([run.online(), run.inRoom('one')], [true, false]);
    run.client.emit('space:join', 'one');
    await until('the next try joins', () => run.inRoom('one'));
  } finally {
    await run.close();
  }
});

test('access refused is answered without a retry, and the connection stays', async () => {
  for (const changed of [false, true]) {
    const rooms = [held(), held()];
    const run = await page({ rooms, refused: [changed ? 1 : 0] });
    try {
      let told: unknown[] | null = null;
      run.client.emit('space:join', 'one', (...reply: unknown[]) => { told = reply; });
      await until('the lookup starts', () => run.roomChecks() === 1);
      // Access taken away during the lookup: the lookup made after it decides.
      if (changed) bumpRealtimeAccessGeneration({ orgId: user.org_id, spaceId: 'one', userId: user.id, reason: 'space_membership_revoked' });
      rooms[0]!.pass();
      rooms[1]!.pass();
      await until('the page is told', () => told !== null);
      assert.deepEqual(told, [], `changed: ${changed}`);
      assert.deepEqual([run.online(), run.inRoom('one')], [true, false], `changed: ${changed}`);
    } finally {
      await run.close();
    }
  }
});

test('a connection that ends during a chat lookup leaves nothing behind in the room', async () => {
  const rooms = [held()];
  const run = await page({ rooms });
  const left = run.serverSocket();
  try {
    run.client.emit('space:join', 'one');
    await until('the lookup starts', () => run.roomChecks() === 1);
    run.client.close();
    await until('the connection ends', () => !run.online());
    rooms[0]!.pass();
    await settle();
    assert.equal(left.nsp.adapter.rooms.has('space:one'), false);
  } finally {
    await run.close();
  }
});

test('a leave without a room is ignored', async () => {
  const run = await page({});
  try {
    run.client.emit('space:join', 'one');
    await until('the page is in the room', () => run.inRoom('one'));
    for (const target of [undefined, null, 7, '', {}, ['one'], 'x'.repeat(129)]) run.client.emit('space:leave', target);
    await until('the packets arrive', () => run.packetChecks() === 8);
    await settle();
    assert.deepEqual([run.online(), run.inRoom('one')], [true, true]);
  } finally {
    await run.close();
  }
});

test('a check that fails ends the connection at once, also for a request still waiting its turn', async () => {
  for (const failing of [0, 1]) {
    const packets = [held(), held()];
    const run = await page({ packets });
    try {
      run.client.emit('space:join', 'one');
      run.client.emit('space:leave', 'one');
      await until('two packets arrive', () => run.packetChecks() === 2);
      if (failing === 1) {
        bumpRealtimeAccessGeneration({ orgId: 'another-org', userId: user.id, reason: 'org_role_changed' });
      }
      packets[failing]!.fail();
      await until('the connection ends', () => !run.online());
      packets[1 - failing]!.pass();
      await settle();
      assert.equal(run.roomChecks(), 0, 'nothing is handled after that');
    } finally {
      await run.close();
    }
  }
});

test('a slow check holds up nothing but later requests for the same room', async () => {
  const packets = [held()];
  const run = await page({ packets });
  try {
    run.client.emit('space:join', 'one');
    await until('the slow packet arrives', () => run.packetChecks() === 1);
    run.client.emit('space:join', 'two');
    await until('another room is joined', () => run.inRoom('two'));
    const refused = new Promise<{ event: string }>((resolve) => run.client.once('huddle:error', resolve));
    run.client.emit('huddle:signal', { huddle_id: crypto.randomUUID(), target_user_id: 'nobody', signal_data: { type: 'offer' } });
    assert.equal((await refused).event, 'huddle:signal', 'call signalling is handled meanwhile');
    assert.equal(run.inRoom('one'), false);
    packets[0]!.pass();
    await until('the first room is joined', () => run.inRoom('one'));
  } finally {
    await run.close();
  }
});

test('a connection with far too many requests waiting is ended', async () => {
  const packets = [held()];
  const run = await page({ packets });
  try {
    for (let sent = 0; sent < 150; sent += 1) run.client.emit(sent % 2 ? 'space:leave' : 'space:join', 'one');
    await until('the requests arrive', () => run.packetChecks() === 150);
    await settle();
    assert.equal(run.online(), true);
    for (let sent = 0; sent < 100; sent += 1) run.client.emit('space:join', 'one');
    await until('the connection ends', () => !run.online());
    assert.ok(run.packetChecks() <= 200, `${run.packetChecks()} checks`);
  } finally {
    await run.close();
  }
});

async function call(run: Awaited<ReturnType<typeof page>>) {
  const id = crypto.randomUUID();
  huddle.reserveRoom(id, 'one', user.org_id, 'someone-else');
  huddle.addParticipant(id, { user_id: 'someone-else', user_name: 'Someone', muted: false, socket_id: 'elsewhere' });
  const errors: unknown[] = [];
  run.client.on('huddle:error', (error: unknown) => errors.push(error));
  return { id, errors, inCall: () => huddle.getParticipantList(id).some((person) => person.user_id === user.id) };
}

test('a call: leave then join again ends in the call when the check of the leave ends last', async () => {
  const packets = [held(), held(), held()];
  const run = await page({ packets });
  const room = await call(run);
  try {
    run.client.emit('huddle:join', { huddle_id: room.id });
    await until('the first join arrives', () => run.packetChecks() === 1);
    packets[0]!.pass();
    await until('the person is in the call', room.inCall);
    run.client.emit('huddle:leave', { huddle_id: room.id });
    run.client.emit('huddle:join', { huddle_id: room.id });
    await until('both arrive', () => run.packetChecks() === 3);
    packets[2]!.pass();
    await settle();
    packets[1]!.pass();
    await until('the second join is handled', () => run.roomChecks() === 2);
    await settle();
    assert.equal(room.inCall(), true);
    assert.deepEqual(room.errors, []);
  } finally {
    await run.close();
    huddle.destroyRoom(room.id);
  }
});

test('a call: join then leave ends out of the call when the lookup of the join ends last', async () => {
  const rooms = [held()];
  const run = await page({ rooms });
  const room = await call(run);
  try {
    run.client.emit('huddle:join', { huddle_id: room.id });
    run.client.emit('huddle:leave', { huddle_id: room.id });
    await until('the lookup starts', () => run.roomChecks() === 1);
    await settle();
    rooms[0]!.pass();
    await settle();
    assert.equal(room.inCall(), false);
    assert.deepEqual(room.errors, []);
  } finally {
    await run.close();
    huddle.destroyRoom(room.id);
  }
});

test('a call: a connection that ends during the lookup leaves nobody behind in the call', async () => {
  for (const request of ['huddle:join', 'huddle:create'] as const) {
    const rooms = [held()];
    const run = await page({ rooms });
    const room = request === 'huddle:join' ? await call(run) : null;
    const left = `left-${crypto.randomUUID()}`;
    try {
      run.client.emit(request, room ? { huddle_id: room.id } : { space_id: left });
      await until('the lookup starts', () => run.roomChecks() === 1);
      run.client.close();
      await until('the connection ends', () => !run.online());
      rooms[0]!.pass();
      await settle();
      if (room) assert.equal(room.inCall(), false, request);
      else assert.equal(huddle.getRoomBySpace(left, user.org_id), undefined, request);
    } finally {
      await run.close();
      if (room) huddle.destroyRoom(room.id);
    }
  }
});

test('a call stays up when the join of another chat fails or its access keeps changing', async () => {
  for (const failure of ['lookup fails', 'access keeps changing'] as const) {
    const rooms = Array.from({ length: 12 }, () => held());
    rooms[0]!.pass();
    const run = await page({ rooms });
    const room = await call(run);
    let ended = false;
    run.client.on('disconnect', () => { ended = true; });
    try {
      run.client.emit('huddle:join', { huddle_id: room.id });
      await until('the person is in the call', room.inCall);
      let told: unknown[] | null = null;
      run.client.emit('space:join', 'two', (...reply: unknown[]) => { told = reply; });
      await until('the chat lookup starts', () => run.roomChecks() === 2);
      if (failure === 'lookup fails') rooms[1]!.fail();
      else await changeDuringEveryLookup(run, rooms, 1, () => told !== null || ended);
      await until('the page is told, or the connection ends', () => told !== null || ended);
      await settle();
      assert.deepEqual([ended, run.online(), room.inCall()], [false, true, true], failure);
      assert.deepEqual(told, [{ retry: true }], failure);
      assert.deepEqual(room.errors, [], failure);
    } finally {
      await run.close();
      huddle.destroyRoom(room.id);
    }
  }
});

test('a call: a connection that ends while the call room is joined leaves nobody behind in the call', async () => {
  const run = await page({});
  const room = await call(run);
  const socket = run.serverSocket();
  const join = socket.join.bind(socket);
  // The connection ends in the step between joining the call room and being added to the call.
  socket.join = async (name: string | string[]) => {
    await join(name);
    if (String(name).startsWith('huddle:')) socket.disconnect(true);
  };
  try {
    run.client.emit('huddle:join', { huddle_id: room.id });
    await until('the connection ends', () => !run.online());
    await settle();
    assert.equal(room.inCall(), false);
  } finally {
    await run.close();
    huddle.destroyRoom(room.id);
  }
});

test('a change in another workspace during a packet check leaves the call and the chat join intact', async () => {
  const packets = [held(), held()];
  packets[0]!.pass();
  const run = await page({ packets });
  const room = await call(run);
  try {
    run.client.emit('huddle:join', { huddle_id: room.id });
    await until('joined the call', room.inCall);
    let reply: unknown[] | undefined;
    run.client.emit('space:join', 'two', (...args: unknown[]) => { reply = args; });
    await until('the chat packet is being checked', () => run.packetChecks() === 2);
    bumpRealtimeAccessGeneration({ orgId: 'another-org', userId: 'someone-else', reason: 'org_role_changed' });
    packets[1]!.pass();
    await until('the join is answered or the connection ends', () => !!reply || !run.online());
    assert.deepEqual([run.online(), room.inCall()], [true, true]);
    assert.deepEqual(reply, []);
    assert.equal(run.inRoom('two'), true);
    assert.equal(run.packetChecks(), 2);
    assert.equal(run.roomChecks(), 2);
  } finally {
    await run.close();
    huddle.destroyRoom(room.id);
  }
});

test('a verified join waiting behind a leave is discarded after a change here, even if another workspace changes next', async () => {
  const orgId = user.org_id;
  const userId = user.id;
  for (const scope of [
    { orgId, userId, reason: 'org_membership_revoked' },
    { orgId, userId, reason: 'org_role_changed' },
    { orgId, userId, spaceId: 'one', reason: 'space_membership_revoked' },
    { orgId, spaceId: 'one', reason: 'space_archived' },
  ] as const) {
    const packets = [held(), held(), held()];
    const run = await page({ packets });
    try {
      const second = await run.openTab(orgId);
      const elsewhere = await run.openTab('another-org');
      run.client.emit('space:leave', 'one');
      run.client.emit('space:join', 'one');
      await until('the ordered pair arrives', () => run.packetChecks() === 2);
      packets[1]!.pass();
      elsewhere.emit('space:join', 'two');
      await until('the other workspace packet arrives', () => run.packetChecks() === 3);
      assert.equal(run.roomChecks(), 0);

      // Invalidate before actual room cleanup. Losing a tab must not clear
      // the invalidation of another tab's packets.
      bumpRealtimeAccessGeneration(scope);
      second.close();
      await until('the second tab is gone', () => run.serverSocket().nsp.sockets.size === 2);
      bumpRealtimeAccessGeneration({ ...scope, orgId: 'third-org' });
      packets[0]!.pass();
      packets[2]!.pass();
      await until('the stale connection ends and the other finishes', () => !run.client.connected && run.inRoom('two'));
      assert.equal(run.roomChecks(), 1, scope.reason);
      assert.equal(run.inRoom('one'), false);
      assert.equal(elsewhere.connected, true);
      elsewhere.close();
    } finally {
      await run.close();
    }
  }
});

test('workspace removal ends the captured sessions and leaves a restored membership alone', async () => {
  const run = await page({});
  const room = await call(run);
  try {
    const otherTab = await run.openTab(user.org_id);
    const elsewhere = await run.openTab('another-org');
    const sessionIds = connectedSessionIds(user.org_id, user.id);
    assert.equal(sessionIds.size, 2);

    // A new session after the membership was restored won the race with
    // the old removal's post-commit handler.
    const restored = await run.openTab(user.org_id);
    await restored.timeout(5000).emitWithAck('space:join', 'one');
    restored.emit('huddle:join', { huddle_id: room.id });
    await until('the restored session joined the call', room.inCall);
    assert.equal(await evictActiveHuddleParticipants({
      orgId: user.org_id, userId: user.id, reason: 'org_membership_revoked', sessionIds,
    }), 0);
    await until('both old sessions ended', () => !run.client.connected && !otherTab.connected);
    assert.equal(room.inCall(), true);
    assert.equal(run.inRoom('one'), true);
    assert.equal(elsewhere.connected, true);
    assert.equal(restored.connected, true);
    restored.close();
    elsewhere.close();
  } finally {
    await run.close();
    huddle.destroyRoom(room.id);
  }
});

test('a pending call leave cannot delay space revocation or undo a later rejoin', async () => {
  const run = await page({});
  const room = await call(run);
  const leaving = held();
  try {
    const otherTab = await run.openTab(user.org_id);
    await run.client.timeout(5000).emitWithAck('space:join', 'one');
    await otherTab.timeout(5000).emitWithAck('space:join', 'one');
    await otherTab.timeout(5000).emitWithAck('space:join', 'two');
    run.client.emit('huddle:join', { huddle_id: room.id });
    await until('joined the call', room.inCall);

    const socket = run.serverSocket();
    const leave = socket.leave.bind(socket);
    socket.leave = (name) => {
      const result = leave(name);
      return name === `huddle:${room.id}` ? leaving.promise : result;
    };
    const eviction = evictActiveHuddleParticipants({
      orgId: user.org_id, userId: user.id, spaceId: 'one', reason: 'space_membership_revoked',
    });
    assert.equal(socket.nsp.adapter.rooms.has('space:one'), false, 'both tabs left before cleanup');
    assert.equal(run.inRoom('two'), true);
    assert.equal(room.inCall(), false);

    // The next access check grants membership again.
    await otherTab.timeout(5000).emitWithAck('space:join', 'one');
    leaving.pass();
    assert.equal(await eviction, 1);
    assert.equal(run.inRoom('one'), true);
    otherTab.close();
  } finally {
    leaving.pass();
    await run.close();
    huddle.destroyRoom(room.id);
  }
});

test('call signalling survives access changes elsewhere but stops on loss of the call space', async () => {
  const packets = [held(), held(), held()];
  packets[0]!.pass();
  const run = await page({ packets });
  const room = await call(run);
  try {
    run.client.emit('huddle:join', { huddle_id: room.id });
    await until('joined the call', room.inCall);
    const signal = { huddle_id: room.id, target_user_id: user.id, signal_data: { type: 'offer' } };
    let received = 0;
    run.client.on('huddle:signal', () => { received += 1; });
    run.client.emit('huddle:signal', signal);
    await until('the signal is being checked', () => run.packetChecks() === 2);
    for (let i = 0; i < 250; i++) {
      bumpRealtimeAccessGeneration({ orgId: `other-${i}`, userId: user.id, reason: 'org_role_changed' });
    }
    packets[1]!.pass();
    await until('the signal arrives', () => received === 1);
    assert.equal(run.packetChecks(), 2);
    assert.equal(room.inCall(), true);

    run.client.emit('huddle:signal', signal);
    await until('the next signal is being checked', () => run.packetChecks() === 3);
    await evictActiveHuddleParticipants({
      orgId: user.org_id, userId: user.id, spaceId: 'one', reason: 'space_membership_revoked',
    });
    assert.equal(room.inCall(), false);
    packets[2]!.pass();
    await until('the stale packet ends the connection', () => !run.client.connected);
    assert.equal(received, 1);
    assert.deepEqual(room.errors, []);
  } finally {
    await run.close();
    huddle.destroyRoom(room.id);
  }
});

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
import { bumpRealtimeAccessGeneration, setupSocket, type SocketUser } from '../src/socket.js';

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

/** A connected page whose packets each wait for `packets[n]`, and whose room lookups wait for `rooms[n]`, when given. */
async function page({ packets = [], rooms = [] }: { packets?: Held[]; rooms?: Held[] }) {
  let connected = false;
  let packetChecks = 0;
  let roomChecks = 0;
  const server = createServer();
  const sockets = setupSocket(server, {
    verifyAccess: async () => {
      if (connected) await packets[packetChecks++]?.promise;
      return user as any;
    },
    requireMembership: async () => ({ role: 'member' }) as any,
    getSpaceAccess: async (spaceId) => {
      await rooms[roomChecks++]?.promise;
      return { space_id: spaceId, space_name: 'Room', user_name: 'Person' };
    },
    recordLastSeen: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = connect(`http://127.0.0.1:${(server.address() as { port: number }).port}`, {
    auth: { token: 'test-token' }, transports: ['websocket'], reconnection: false,
  });
  await new Promise<void>((resolve) => client.once('presence:init', () => resolve()));
  connected = true;
  return {
    client,
    packetChecks: () => packetChecks,
    roomChecks: () => roomChecks,
    inRoom: (room: string) => (sockets.sockets.adapter.rooms.get(`space:${room}`)?.size ?? 0) === 1,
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

test('access that changes during every lookup ends the connection after a few lookups, as a failed lookup does', async () => {
  const rooms = Array.from({ length: 12 }, () => held());
  const run = await page({ rooms });
  try {
    let told = false;
    run.client.emit('space:join', 'one', () => { told = true; });
    for (let lookup = 1; lookup <= rooms.length && run.online(); lookup += 1) {
      await until('a lookup starts', () => run.roomChecks() === lookup || !run.online());
      if (!run.online()) break;
      bumpRealtimeAccessGeneration({ orgId: 'another-org', userId: 'someone-else', reason: 'org_role_changed' });
      rooms[lookup - 1]!.pass();
      await settle();
    }
    assert.equal(run.online(), false, 'the connection ends');
    assert.equal(run.roomChecks(), 5);
    assert.equal(told, false, 'the page is not told that it joined');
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

test('a lookup that fails ends the connection, so that the page connects and joins again', async () => {
  const rooms = [held()];
  const run = await page({ rooms });
  try {
    let told = false;
    run.client.emit('space:join', 'one', () => { told = true; });
    await until('the lookup starts', () => run.roomChecks() === 1);
    rooms[0]!.fail();
    await until('the connection ends', () => !run.online());
    await settle();
    assert.equal(told, false, 'the page is not told that it joined');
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

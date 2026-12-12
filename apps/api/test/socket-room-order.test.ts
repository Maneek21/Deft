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
import { setupSocket, type SocketUser } from '../src/socket.js';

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

test('join, leave, join: the page stays in the room when the check of the leave ends last', async () => {
  const packets = [held(), held(), held()];
  const run = await page({ packets });
  try {
    run.client.emit('space:join', 'one');
    run.client.emit('space:leave', 'one');
    run.client.emit('space:join', 'one');
    await until('three packets arrive', () => run.packetChecks() === 3);
    packets[0]!.pass();
    packets[2]!.pass();
    await settle();
    packets[1]!.pass();
    await settle();
    await until('the last join is handled', () => run.roomChecks() === 2);
    assert.equal(run.inRoom('one'), true);
  } finally {
    await run.close();
  }
});

test('join, leave: the page is out of the room when the check of the join ends last', async () => {
  const packets = [held(), held()];
  const run = await page({ packets });
  try {
    run.client.emit('space:join', 'one');
    run.client.emit('space:leave', 'one');
    await until('two packets arrive', () => run.packetChecks() === 2);
    packets[1]!.pass();
    await settle();
    packets[0]!.pass();
    await until('the join is handled', () => run.roomChecks() === 1);
    await settle();
    assert.equal(run.inRoom('one'), false);
  } finally {
    await run.close();
  }
});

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

test('a packet whose check fails ends the connection, and nothing sent after it is handled', async () => {
  const packets = [held(), held()];
  const run = await page({ packets });
  try {
    run.client.emit('space:join', 'one');
    run.client.emit('space:join', 'two');
    await until('two packets arrive', () => run.packetChecks() === 2);
    packets[1]!.pass();
    await settle();
    packets[0]!.fail();
    await until('the connection ends', () => !run.online());
    await settle();
    assert.equal(run.roomChecks(), 0);
  } finally {
    await run.close();
  }
});

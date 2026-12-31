/**
 * Regression tests (non-DB) for AG BUGFIX clips/attention/socket batch:
 * - M-18: huddle:create post-socket.join disconnect rollback & huddle:join/huddle:leave race during await socket.join
 * - L-1.7: PATCH /api/users/dnd boolean Zod validation
 * - L-1.8: POST /api/attention/mark-all-seen lane Zod validation
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { Hono } from 'hono';
import * as huddle from '../src/huddle-rooms.js';
import { setupSocket, type SocketUser } from '../src/socket.js';
import { userStatusRoutes } from '../src/routes/user-status.js';
import { attentionRoutes } from '../src/routes/attention.js';

const { io: connect } = createRequire(new URL('../../web/package.json', import.meta.url))('socket.io-client');

type Held = { pass: () => void; fail: () => void; promise: Promise<void> };
function held(): Held {
  let pass!: () => void;
  let fail!: () => void;
  const promise = new Promise<void>((resolve, reject) => {
    pass = resolve;
    fail = () => reject(new Error('refused'));
  });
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

async function createSocketFixture() {
  const orgId = `ag-bugfix-org-${crypto.randomUUID()}`;
  const usersByToken = new Map<string, SocketUser>();
  const server = createServer();
  const sockets = setupSocket(server, {
    verifyAccess: async (token) => usersByToken.get(token) as any,
    requireMembership: async () => ({ role: 'member' }) as any,
    getSpaceAccess: async (spaceId, u) => ({ space_id: spaceId, space_name: 'Room', user_name: u.email }),
    recordLastSeen: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const clients: Array<{ close: () => void }> = [];

  async function connectUser(userId: string) {
    const token = crypto.randomUUID();
    const user: SocketUser = {
      id: userId,
      email: `${userId}@deft.invalid`,
      org_id: orgId,
      sid: token,
      exp: Math.floor(Date.now() / 1000) + 300,
    };
    usersByToken.set(token, user);
    const client = connect(`http://127.0.0.1:${port}`, {
      auth: { token },
      transports: ['websocket'],
      reconnection: false,
      forceNew: true,
    });
    clients.push(client);
    await new Promise<void>((resolve) => client.once('presence:init', () => resolve()));
    const serverSocket = [...sockets.sockets.sockets.values()].find((s) => (s as any).user?.sid === token)!;
    return { user, client, serverSocket };
  }

  return {
    orgId,
    sockets,
    connectUser,
    close: async () => {
      for (const client of clients) client.close();
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
    },
  };
}

test('M-18 Race A: huddle:create disconnect during await socket.join rolls back room without broadcasting huddle:started', async () => {
  const fx = await createSocketFixture();
  const spaceId = `space-${crypto.randomUUID()}`;
  const creator = await fx.connectUser(`creator-${crypto.randomUUID()}`);
  const observer = await fx.connectUser(`observer-${crypto.randomUUID()}`);
  const startedEvents: unknown[] = [];

  try {
    // Observer joins the space room to listen for huddle:started broadcasts.
    await new Promise<void>((resolve) => {
      observer.client.emit('space:join', spaceId, () => resolve());
    });
    observer.client.on('huddle:started', (payload: unknown) => startedEvents.push(payload));

    const joinGate = held();
    let joinEntered = false;
    const origJoin = creator.serverSocket.join.bind(creator.serverSocket);
    creator.serverSocket.join = async (name: string | string[]) => {
      if (typeof name === 'string' && name.startsWith('huddle:')) {
        joinEntered = true;
        creator.serverSocket.disconnect(true);
        await joinGate.promise;
        return;
      }
      await origJoin(name);
    };

    creator.client.emit('huddle:create', { space_id: spaceId });
    await until('creator enters socket.join for huddle room', () => joinEntered);
    await until('creator socket disconnects', () => !creator.serverSocket.connected);
    joinGate.pass();
    await settle();

    assert.deepEqual(startedEvents, [], 'must not broadcast huddle:started for a disconnected creator');
    assert.equal(huddle.getRoomBySpace(spaceId, fx.orgId), undefined, 'must not leave a ghost room in grace period');
  } finally {
    const leftover = huddle.getRoomBySpace(spaceId, fx.orgId);
    if (leftover) huddle.destroyRoom(leftover.id);
    await fx.close();
  }
});

test('M-18 Race B: huddle:join followed by huddle:leave during await socket.join leaves user out of call with zero errors', async () => {
  const fx = await createSocketFixture();
  const spaceId = `space-${crypto.randomUUID()}`;
  const joiner = await fx.connectUser(`joiner-${crypto.randomUUID()}`);
  const roomId = crypto.randomUUID();
  huddle.createRoom(roomId, spaceId, fx.orgId, 'host-user');
  const errors: unknown[] = [];
  const joinedEvents: unknown[] = [];

  try {
    joiner.client.on('huddle:error', (err: unknown) => errors.push(err));
    joiner.client.on('huddle:joined', (payload: unknown) => joinedEvents.push(payload));

    const joinGate = held();
    let joinStarted = false;
    const origJoin = joiner.serverSocket.join.bind(joiner.serverSocket);
    joiner.serverSocket.join = async (name: string | string[]) => {
      if (name === `huddle:${roomId}`) {
        joinStarted = true;
        await joinGate.promise;
      }
      await origJoin(name);
    };

    joiner.client.emit('huddle:join', { huddle_id: roomId });
    await until('joiner reaches await socket.join', () => joinStarted);

    joiner.client.emit('huddle:leave', { huddle_id: roomId });
    await settle();

    joinGate.pass();
    await settle();

    assert.deepEqual(errors, [], 'huddle:leave during socket.join must not emit NOT_PARTICIPANT');
    assert.deepEqual(joinedEvents, [], 'cancelled huddle:join must not emit huddle:joined');
    assert.equal(huddle.isParticipant(roomId, joiner.user.id), false, 'user must end out of the huddle');
    assert.equal(joiner.serverSocket.rooms.has(`huddle:${roomId}`), false, 'socket must leave the huddle room');
  } finally {
    huddle.destroyRoom(roomId);
    await fx.close();
  }
});

test('M-18 Race B variant: huddle:join -> huddle:leave -> huddle:join does not let cancelled first join evict second join from room', async () => {
  const fx = await createSocketFixture();
  const spaceId = `space-${crypto.randomUUID()}`;
  const joiner = await fx.connectUser(`rejoiner-${crypto.randomUUID()}`);
  const roomId = crypto.randomUUID();
  huddle.createRoom(roomId, spaceId, fx.orgId, 'host-user');
  const errors: unknown[] = [];

  try {
    joiner.client.on('huddle:error', (err: unknown) => errors.push(err));

    const firstJoinGate = held();
    let joinCalls = 0;
    const origJoin = joiner.serverSocket.join.bind(joiner.serverSocket);
    joiner.serverSocket.join = async (name: string | string[]) => {
      if (name === `huddle:${roomId}`) {
        joinCalls += 1;
        if (joinCalls === 1) await firstJoinGate.promise;
      }
      await origJoin(name);
    };

    joiner.client.emit('huddle:join', { huddle_id: roomId });
    await until('first join reaches socket.join', () => joinCalls === 1);

    joiner.client.emit('huddle:leave', { huddle_id: roomId });
    joiner.client.emit('huddle:join', { huddle_id: roomId });
    await until('second join adds participant', () => huddle.isParticipant(roomId, joiner.user.id, joiner.serverSocket.id));

    firstJoinGate.pass();
    await settle();

    assert.deepEqual(errors, []);
    assert.equal(huddle.isParticipant(roomId, joiner.user.id, joiner.serverSocket.id), true);
    assert.equal(joiner.serverSocket.rooms.has(`huddle:${roomId}`), true, 'cancelled first join must not leave the room after second join');
  } finally {
    huddle.destroyRoom(roomId);
    await fx.close();
  }
});

test('L-1.7: PATCH /api/users/dnd rejects non-boolean enabled values and malformed JSON with 400 VALIDATION_ERROR', async () => {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: 'u1', org_id: 'o1', role: 'member' } as never);
    await next();
  });
  app.route('/api/users', userStatusRoutes);

  for (const rawBody of [
    JSON.stringify({ enabled: 'false' }),
    JSON.stringify({ enabled: 'true' }),
    JSON.stringify({ enabled: 0 }),
    JSON.stringify({ enabled: 1 }),
    JSON.stringify({ enabled: null }),
    JSON.stringify({}),
    '{not-json',
  ]) {
    const res = await app.request('/api/users/dnd', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: rawBody,
    });
    assert.equal(res.status, 400, `expected 400 for body ${rawBody}`);
    const body = await res.json() as { error: string; code: string };
    assert.equal(body.code, 'VALIDATION_ERROR');
  }
});

test('L-1.8: POST /api/attention/mark-all-seen rejects invalid lane values and malformed JSON with 400 VALIDATION_ERROR', async () => {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: 'u1', org_id: 'o1', role: 'member' } as never);
    await next();
  });
  app.route('/api/attention', attentionRoutes);

  for (const rawBody of [
    JSON.stringify({ lane: 'bogus-lane' }),
    JSON.stringify({ lane: '' }),
    JSON.stringify({ lane: 123 }),
    JSON.stringify({ lane: false }),
    JSON.stringify({ lane: ['needs_you'] }),
    '{not-json',
  ]) {
    const res = await app.request('/api/attention/mark-all-seen', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: rawBody,
    });
    assert.equal(res.status, 400, `expected 400 for body ${rawBody}`);
    const body = await res.json() as { error: string; code: string };
    assert.equal(body.code, 'VALIDATION_ERROR');
  }
});

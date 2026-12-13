import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bumpRealtimeAccessGeneration, setupSocket, type SocketUser } from '../src/socket.js';

const { io: connect } = createRequire(new URL('../../web/package.json', import.meta.url))('socket.io-client');
const user: SocketUser = {
  id: 'socket-ready-user',
  email: 'socket-ready@deft.invalid',
  org_id: 'socket-ready-org',
  sid: 'socket-ready-session',
  exp: Math.floor(Date.now() / 1000) + 300,
};

async function directWebSocketConnection(origin?: string) {
  const server = createServer();
  let verifications = 0;
  const sockets = setupSocket(server, {
    verifyAccess: async (token) => {
      assert.equal(token, 'test-token');
      verifications += 1;
      return user as any;
    },
    requireMembership: async () => ({ role: 'member' }) as any,
    getSpaceAccess: async () => undefined,
    recordLastSeen: () => {},
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const client = connect(`http://127.0.0.1:${(server.address() as { port: number }).port}`, {
    auth: { token: 'test-token' }, transports: ['websocket'], reconnection: false,
    ...(origin === undefined ? {} : { extraHeaders: { Origin: origin } }),
  });
  try {
    const connected = await new Promise<boolean>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('direct WebSocket connection timed out')), 5000);
      client.once('connect', () => { clearTimeout(timer); resolve(true); });
      client.once('connect_error', () => { clearTimeout(timer); resolve(false); });
    });
    if (connected) assert.equal(client.io.engine.transport.name, 'websocket');
    return { connected, verifications };
  } finally {
    client.close();
    await new Promise<void>(resolve => sockets.close(() => resolve()));
  }
}

test('hosted direct WebSocket handshakes reject excluded browser origins before authentication', async (t) => {
  const previousMode = process.env.DEFT_HOSTED;
  const previousUrl = process.env.NEXT_PUBLIC_APP_URL;
  t.after(() => {
    if (previousMode === undefined) delete process.env.DEFT_HOSTED; else process.env.DEFT_HOSTED = previousMode;
    if (previousUrl === undefined) delete process.env.NEXT_PUBLIC_APP_URL; else process.env.NEXT_PUBLIC_APP_URL = previousUrl;
  });
  process.env.DEFT_HOSTED = 'true';
  process.env.NEXT_PUBLIC_APP_URL = 'https://cell.example.test/';
  assert.equal((await directWebSocketConnection('https://cell.example.test')).connected, true);
  for (const origin of ['http://localhost:3000', 'http://127.0.0.1:3000', 'https://foreign.example.test', 'null']) {
    assert.deepEqual(await directWebSocketConnection(origin), { connected: false, verifications: 0 }, origin);
  }
  assert.equal((await directWebSocketConnection()).connected, true, 'non-browser clients retain token authentication');
  delete process.env.NEXT_PUBLIC_APP_URL;
  assert.deepEqual(await directWebSocketConnection('https://cell.example.test'), { connected: false, verifications: 0 });
});

test('self-hosted direct WebSocket origin behaviour is preserved', async (t) => {
  const previousMode = process.env.DEFT_HOSTED;
  t.after(() => { if (previousMode === undefined) delete process.env.DEFT_HOSTED; else process.env.DEFT_HOSTED = previousMode; });
  for (const mode of [undefined, 'false']) {
    if (mode === undefined) delete process.env.DEFT_HOSTED; else process.env.DEFT_HOSTED = mode;
    for (const origin of ['http://localhost:3000', 'https://foreign.example.test', undefined]) {
      assert.equal((await directWebSocketConnection(origin)).connected, true);
    }
  }
});

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function once(socket: any, event: string, timeoutMs = 5_000) {
  return new Promise<any>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Socket ${event} timed out`)), timeoutMs);
    socket.once(event, (value: unknown) => { clearTimeout(timer); resolve(value); });
  });
}

async function fixture(secondVerification: Promise<void>, thirdVerification: Promise<void> = Promise.resolve()) {
  let verificationCount = 0;
  let spaceAccessChecks = 0;
  const ingress = deferred();
  const server = createServer();
  const sockets = setupSocket(server, {
    verifyAccess: async () => {
      verificationCount += 1;
      if (verificationCount === 2) await secondVerification;
      if (verificationCount === 3) await thirdVerification;
      return user as any;
    },
    requireMembership: async () => ({ role: 'member' }) as any,
    getSpaceAccess: async (spaceId) => {
      spaceAccessChecks += 1;
      return { space_id: spaceId, space_name: 'Ready room', user_name: 'Ready user' };
    },
    recordLastSeen: () => {},
    onPacketIngress: () => ingress.resolve(),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const client = connect(`http://127.0.0.1:${port}`, {
    auth: { token: 'test-token' }, transports: ['websocket'], reconnection: false,
  });
  return {
    client, sockets,
    spaceAccessChecks: () => spaceAccessChecks,
    ingress: ingress.promise,
    close: async () => {
      client.close();
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
    },
  };
}

test('space join emitted on connect waits for initialization and receives room traffic', async () => {
  const verification = deferred();
  const run = await fixture(verification.promise);
  try {
    const connected = once(run.client, 'connect');
    run.client.on('connect', () => run.client.emit('space:join', 'early-room'));
    await connected;
    await run.ingress;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(run.spaceAccessChecks(), 0, 'early packet must wait for the second access verification');
    const serverSocket = [...run.sockets.sockets.sockets.values()][0];
    assert.deepEqual(
      [...serverSocket.rooms].filter((room) => room !== serverSocket.id),
      ['web-session:socket-ready-session'],
      'sensitive rooms must remain unavailable before the second verification',
    );

    verification.resolve();
    const received = once(run.client, 'readiness:probe');
    const deadline = Date.now() + 5_000;
    while ((run.sockets.sockets.adapter.rooms.get('space:early-room')?.size ?? 0) === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(run.spaceAccessChecks(), 1, 'queued join must dispatch after handler registration');
    assert.equal(run.sockets.sockets.adapter.rooms.get('space:early-room')?.size, 1);
    run.sockets.to('space:early-room').emit('readiness:probe', { ok: true });
    assert.deepEqual(await received, { ok: true });
  } finally {
    verification.resolve();
    await run.close();
  }
});

test('failed second verification never dispatches an early space join', async () => {
  const verification = deferred();
  const run = await fixture(verification.promise);
  try {
    const connected = once(run.client, 'connect');
    run.client.on('connect', () => run.client.emit('space:join', 'forbidden-room'));
    await connected;
    await run.ingress;
    await new Promise((resolve) => setImmediate(resolve));
    const serverSocket = [...run.sockets.sockets.sockets.values()][0];
    assert.equal(serverSocket.rooms.has('org:socket-ready-org'), false);
    assert.equal(serverSocket.rooms.has('user:socket-ready-user'), false);
    assert.equal(serverSocket.rooms.has('org-user:socket-ready-org:socket-ready-user'), false);
    const disconnected = once(run.client, 'disconnect');
    verification.reject(new Error('revoked during initialization'));
    assert.equal(await disconnected, 'io server disconnect');
    assert.equal(run.spaceAccessChecks(), 0);
    assert.equal(run.sockets.sockets.adapter.rooms.get('space:forbidden-room')?.size ?? 0, 0);
  } finally {
    verification.resolve();
    await run.close();
  }
});

test('disconnect during per-packet verification prevents space join dispatch', async () => {
  const packetVerification = deferred();
  const run = await fixture(Promise.resolve(), packetVerification.promise);
  try {
    await once(run.client, 'connect');
    run.client.emit('space:join', 'disconnected-room');
    await run.ingress;
    run.client.close();
    const deadline = Date.now() + 5_000;
    while (run.sockets.sockets.sockets.size > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(run.sockets.sockets.sockets.size, 0, 'server must observe disconnect before verification resumes');
    packetVerification.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(run.spaceAccessChecks(), 0);
    assert.equal(run.sockets.sockets.adapter.rooms.get('space:disconnected-room')?.size ?? 0, 0);
  } finally {
    packetVerification.resolve();
    await run.close();
  }
});

/** A connected client whose channel checks are answered by `check`, in order. */
async function joiningClient(check: (attempt: number) => Promise<unknown>) {
  const server = createServer();
  let checks = 0;
  const sockets = setupSocket(server, {
    verifyAccess: async () => user as any,
    requireMembership: async () => ({ role: 'member' }) as any,
    getSpaceAccess: async () => check(++checks) as any,
    recordLastSeen: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = connect(`http://127.0.0.1:${(server.address() as { port: number }).port}`, {
    auth: { token: 'test-token' }, transports: ['websocket'], reconnection: false,
  });
  await once(client, 'connect');
  const inRoom = () => (sockets.sockets.adapter.rooms.get('space:room')?.size ?? 0) === 1;
  return {
    client, inRoom, checks: () => checks,
    joined: async (ms = 5_000) => {
      const deadline = Date.now() + ms;
      while (!inRoom() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
      return inRoom();
    },
    close: async () => {
      client.close();
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
    },
  };
}
const roomAccess = { space_id: 'room', space_name: 'Room', user_name: 'Ready user' };
const someoneElseLeaves = () => bumpRealtimeAccessGeneration({
  orgId: 'another-org', spaceId: 'another-room', userId: 'someone-else', reason: 'space_membership_revoked',
});

test('opening a channel while someone else loses access somewhere still joins it', async () => {
  const run = await joiningClient(async (attempt) => {
    if (attempt === 1) someoneElseLeaves();
    return roomAccess;
  });
  try {
    run.client.emit('space:join', 'room');
    assert.equal(await run.joined(), true);
    assert.equal(run.checks(), 2, 'access is checked again after the change, never assumed');
  } finally { await run.close(); }
});

test('a channel check that fails once asks the client to retry and then joins', async () => {
  const run = await joiningClient(async (attempt) => {
    if (attempt === 1) throw new Error('database unavailable');
    return roomAccess;
  });
  try {
    const first = await run.client.timeout(3_000).emitWithAck('space:join', 'room');
    assert.deepEqual(first, { retry: true });
    assert.equal(run.inRoom(), false);
    const second = await run.client.timeout(3_000).emitWithAck('space:join', 'room');
    assert.equal(second, undefined);
    assert.equal(await run.joined(), true);
  } finally { await run.close(); }
});

test('a refused channel is not joined or asked again, also when access ends during the check', async () => {
  for (const check of [
    async () => undefined,
    async (attempt: number) => { if (attempt > 1) return undefined; someoneElseLeaves(); return roomAccess; },
  ]) {
    const run = await joiningClient(check);
    try {
      const reply = await run.client.timeout(3_000).emitWithAck('space:join', 'room');
      assert.equal(reply, undefined);
      assert.equal(await run.joined(300), false);
      assert.ok(run.checks() <= 2);
    } finally { await run.close(); }
  }
});

test('a channel left while its check is pending or failing is not joined or retried', async () => {
  const hold = deferred();
  const run = await joiningClient(async (attempt) => {
    if (attempt === 1) {
      await hold.promise;
      throw new Error('database unavailable');
    }
    return roomAccess;
  });
  try {
    const reply = run.client.timeout(3_000).emitWithAck('space:join', 'room');
    while (run.checks() === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    run.client.emit('space:leave', 'room');
    await new Promise((resolve) => setTimeout(resolve, 20));
    hold.resolve();
    assert.equal(await reply, undefined);
    assert.equal(await run.joined(300), false);
    assert.equal(run.checks(), 1);
  } finally {
    hold.resolve();
    await run.close();
  }
});

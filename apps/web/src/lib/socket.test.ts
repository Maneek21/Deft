import test from 'node:test';
import assert from 'node:assert/strict';
import type { Socket } from 'socket.io-client';
import { api } from './api';
import { disconnectSocket, getSocket, prepareSocketForUse, reconnectAfterRefusal } from './socket';

function socketHarness(active: boolean, token = 'old-token') {
  let connectCalls = 0;
  const socket = {
    active,
    auth: { token },
    connect() {
      connectCalls += 1;
      return socket;
    },
  } as unknown as Socket;

  return {
    socket,
    get connectCalls() {
      return connectCalls;
    },
  };
}

test('a connection the server refuses for now is tried again, and only then', async () => {
  // Socket.IO retries a lost connection by itself, never one the server refused.
  const pause = () => new Promise((resolve) => setTimeout(resolve, 20));
  const refused = socketHarness(false);
  reconnectAfterRefusal(refused.socket, 'Workspace access changed; reconnect', () => true, 5);
  await pause();
  assert.equal(refused.connectCalls, 1);

  const lost = socketHarness(true);
  reconnectAfterRefusal(lost.socket, 'websocket error', () => true, 5);
  const signedOut = socketHarness(false);
  reconnectAfterRefusal(signedOut.socket, 'Authentication required', () => true, 5);
  const replaced = socketHarness(false);
  reconnectAfterRefusal(replaced.socket, 'Workspace access changed; reconnect', () => false, 5);
  await pause();
  assert.deepEqual([lost.connectCalls, signedOut.connectCalls, replaced.connectCalls], [0, 0, 0]);
});

test('a lost connection is retried for as long as the page is open', () => {
  try {
    const socket = getSocket('token');
    assert.equal(socket.io.reconnection(), true);
    assert.equal(socket.io.reconnectionAttempts(), Infinity);
  } finally { disconnectSocket(); }
});

test('updates auth without interrupting an active reconnect cycle', () => {
  const harness = socketHarness(true);

  const result = prepareSocketForUse(harness.socket, 'fresh-token');

  assert.equal(result, harness.socket);
  assert.deepEqual(harness.socket.auth, { token: 'fresh-token' });
  assert.equal(harness.connectCalls, 0);
});

test('restarts an inactive socket with the latest token', () => {
  const harness = socketHarness(false);

  prepareSocketForUse(harness.socket, 'replacement-token');

  assert.deepEqual(harness.socket.auth, { token: 'replacement-token' });
  assert.equal(harness.connectCalls, 1);
});

const token = (who: string, jti: string) => `h.${btoa(JSON.stringify({ id: who, org_id: 'org', sid: `${who}-1`, jti }))}.s`;

/** A page signed in as `ana`, whose connection the server refuses for its token; `renew` is what storage holds then. */
async function refusedSocket(t: test.TestContext, renew: (jti: string) => string, answer: () => Response = () => new Response(JSON.stringify({ accessToken: renew('access-2'), refreshToken: renew('refresh-2') }))) {
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  const sent: Array<[string, Record<string, unknown>]> = [];
  const originals = ['window', 'localStorage', 'fetch', 'navigator'].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: storage, PushManager: class {} } });
  let subscription: object | null = { endpoint: 'https://push.example.test/1', unsubscribe: async () => { subscription = null; return true; } };
  const registration = { pushManager: { getSubscription: async () => subscription }, getNotifications: async () => [] };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { serviceWorker: { getRegistration: async () => registration } } });
  Object.defineProperty(globalThis, 'fetch', { configurable: true, value: async (input: unknown, init: RequestInit) => { sent.push([new URL(String(input)).pathname, JSON.parse(String(init.body))]); return answer(); } });
  t.after(() => {
    disconnectSocket();
    for (const [name, descriptor] of originals) if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete (globalThis as Record<string, unknown>)[name];
  });
  t.mock.method(console, 'warn', () => {});
  api.setTokens(token('ana', 'access-1'), token('ana', 'refresh-1'));
  const socket = getSocket(token('ana', 'access-1'));
  socket.disconnect(); // no server here: what it does next is counted
  const connect = t.mock.method(socket, 'connect', () => socket);
  // Another window has stored this by now.
  storage.setItem('deft-access-token', renew('access-1'));
  storage.setItem('deft-refresh-token', renew('refresh-1'));
  for (const listener of socket.listeners('connect_error')) await listener(new Error('Invalid token'));
  await new Promise((resolve) => setTimeout(resolve, 50));
  return { socket, connects: () => connect.mock.callCount(), sent, subscribed: () => subscription !== null };
}

test('a refused connection goes on with a renewed token of its own session', async (t) => {
  const { socket, connects } = await refusedSocket(t, (jti) => token('ana', jti));
  assert.equal(connects(), 1);
  assert.deepEqual(socket.auth, { token: token('ana', 'access-2') });
});

test('an open page whose sign-in was ended on another device ends the notifications of its browser, on the server too', async (t) => {
  const { connects, sent, subscribed } = await refusedSocket(t, (jti) => token('ana', jti), () => Response.json({ code: 'INVALID_TOKEN' }, { status: 401 }));
  assert.equal(connects(), 0);
  assert.equal(subscribed(), false);
  const [path, body] = sent.at(-1)!;
  assert.equal(path, '/api/auth/logout');
  assert.equal(body.refreshToken, token('ana', 'refresh-1'));
  assert.match(String(body.endpoint_hash), /^[0-9a-f]{64}$/);
});

for (const [what, status] of [['a server that cannot answer now', 503], ['a refusal of something in between', 403]] as const) {
  test(`${what} ends no notifications`, async (t) => {
    const { sent, subscribed } = await refusedSocket(t, (jti) => token('ana', jti), () => new Response('{}', { status }));
    assert.equal(subscribed(), true);
    assert.deepEqual(sent.map(([path]) => path), ['/api/auth/refresh']);
  });
}

test('a refused connection never goes on as someone else; theirs opens by itself', async (t) => {
  const { socket, connects, subscribed } = await refusedSocket(t, (jti) => token('ben', jti));
  assert.equal(connects(), 0);
  assert.deepEqual(socket.auth, { token: token('ana', 'access-1') });
  assert.equal(socket.active, false);
  assert.equal(subscribed(), true, 'the next person’s page decides about that');
  const theirs = getSocket(token('ben', 'access-2'));
  assert.notEqual(theirs, socket);
  assert.equal(theirs.active, true);
  assert.deepEqual(theirs.auth, { token: token('ben', 'access-2') });
});

test('a connection is handed only to the session it was opened for', () => {
  try {
    const first = getSocket(token('ana', 'access-1'));
    assert.equal(getSocket(token('ana', 'access-2')), first, 'a renewed token keeps it');
    const second = getSocket(token('ben', 'access-1'));
    assert.notEqual(second, first);
    assert.equal(first.active, false, 'the one before is closed');
    assert.deepEqual(first.auth, { token: token('ana', 'access-2') });
  } finally { disconnectSocket(); }
});

test('an older token never ends the connection of the session that is stored now', async (t) => {
  const { socket } = await refusedSocket(t, (jti) => token('ben', jti));
  const theirs = getSocket(token('ben', 'access-1'));
  assert.notEqual(theirs, socket);
  assert.equal(getSocket(token('ana', 'access-1')), theirs);
  assert.equal(theirs.active, true);
  assert.deepEqual(theirs.auth, { token: token('ben', 'access-1') });
});

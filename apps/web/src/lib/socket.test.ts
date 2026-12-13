import test from 'node:test';
import assert from 'node:assert/strict';
import type { Socket } from 'socket.io-client';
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

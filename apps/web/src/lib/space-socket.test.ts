import test from 'node:test';
import assert from 'node:assert/strict';
import { subscribeToSpace } from './space-socket';

function socketHarness(connected: boolean) {
  const emitted: Array<[string, ...unknown[]]> = [];
  const listeners = new Map<string, Set<() => void>>();
  return {
    socket: {
      connected,
      emit(event: string, ...args: unknown[]) {
        emitted.push([event, ...args]);
      },
      on(event: string, listener: () => void) {
        const handlers = listeners.get(event) ?? new Set();
        handlers.add(listener);
        listeners.set(event, handlers);
      },
      off(event: string, listener: () => void) {
        listeners.get(event)?.delete(listener);
      },
    },
    emitted,
    fire(event: string) {
      for (const listener of listeners.get(event) ?? []) listener();
    },
  };
}

test('joins immediately and rejoins after reconnect', async () => {
  const harness = socketHarness(true);
  const unsubscribe = subscribeToSpace(harness.socket, 'space-1');

  harness.fire('connect');
  assert.deepEqual(harness.emitted, [
    ['space:join', 'space-1'],
    ['space:join', 'space-1'],
  ]);

  unsubscribe();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(harness.emitted.at(-1), ['space:leave', 'space-1']);
});

test('a channel that is opened again at once is never left', async () => {
  // The server checks each request on its own, so a leave can be handled after the join sent behind it.
  const harness = socketHarness(true);
  subscribeToSpace(harness.socket, 'space-3')();
  const stay = subscribeToSpace(harness.socket, 'space-3');
  const other = subscribeToSpace(harness.socket, 'space-4');
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(harness.emitted.some(([event]) => event === 'space:leave'), false);

  stay();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(harness.emitted.at(-1), ['space:leave', 'space-3']);
  other();
});

test('waits for connect before joining a disconnected socket', () => {
  const harness = socketHarness(false);
  subscribeToSpace(harness.socket, 'space-2');

  assert.deepEqual(harness.emitted, []);
  harness.fire('connect');
  assert.deepEqual(harness.emitted, [['space:join', 'space-2']]);
});

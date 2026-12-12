import test from 'node:test';
import assert from 'node:assert/strict';
import { spaceJoined, subscribeToSpace, watchCatchUp } from './space-socket';

function socketHarness(connected: boolean) {
  const emitted: Array<[string, ...unknown[]]> = [];
  const answers: Array<(reply?: unknown) => void> = [];
  const listeners = new Map<string, Set<() => void>>();
  return {
    answers,
    socket: {
      connected,
      emit(event: string, ...args: unknown[]) {
        emitted.push([event, ...args.filter((arg) => typeof arg !== 'function')]);
        answers.push(...args.filter((arg): arg is (reply?: unknown) => void => typeof arg === 'function'));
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
      // As Socket.IO does: `connected` changes before the listeners run.
      if (event === 'connect' || event === 'disconnect') this.socket.connected = event === 'connect';
      for (const listener of listeners.get(event) ?? []) listener();
    },
  };
}

test('joins immediately and rejoins after reconnect', () => {
  const harness = socketHarness(true);
  const unsubscribe = subscribeToSpace(harness.socket, 'space-1');

  harness.fire('connect');
  assert.deepEqual(harness.emitted, [
    ['space:join', 'space-1'],
    ['space:join', 'space-1'],
  ]);

  for (const answer of harness.answers) answer();
  unsubscribe();
  assert.deepEqual(harness.emitted.at(-1), ['space:leave', 'space-1']);
});

test('waits for connect before joining a disconnected socket', () => {
  const harness = socketHarness(false);
  subscribeToSpace(harness.socket, 'space-2');

  assert.deepEqual(harness.emitted, []);
  harness.fire('connect');
  assert.deepEqual(harness.emitted, [['space:join', 'space-2']]);
  harness.answers[0]!();
});

const flush = () => new Promise((resolve) => setImmediate(resolve));

test('after a reconnect the page reads what it missed only once it has joined again', async () => {
  const harness = socketHarness(true);
  const unsubscribe = subscribeToSpace(harness.socket, 'space-3');
  harness.answers.shift()!();
  let room = 0;
  let thread = 0;
  const watchRoom = watchCatchUp(harness.socket, 'space:space-3', async () => { room += 1; return 'ok'; }, () => spaceJoined('space-3'));
  const watchThread = watchCatchUp(harness.socket, 'thread:in-space-3', async () => { thread += 1; return 'ok'; }, () => spaceJoined('space-3'));
  harness.fire('disconnect');
  harness.fire('connect');
  await flush();
  assert.deepEqual([room, thread], [0, 0], 'a message sent now would reach neither the read nor the page');
  harness.answers.shift()!();
  await flush();
  assert.deepEqual([room, thread], [1, 1]);
  watchRoom.dispose();
  watchThread.dispose();
  unsubscribe();
});

test('a watcher registered before the join still waits for it', async () => {
  const harness = socketHarness(false);
  let runs = 0;
  const watch = watchCatchUp(harness.socket, 'thread:early', async () => { runs += 1; return 'ok'; }, () => spaceJoined('space-4'));
  const unsubscribe = subscribeToSpace(harness.socket, 'space-4');
  harness.fire('connect');
  await flush();
  assert.equal(runs, 0);
  harness.answers.shift()!();
  await flush();
  assert.equal(runs, 1);
  watch.dispose();
  unsubscribe();
});

test('a page that has moved on does not read for the conversation it left', async () => {
  const harness = socketHarness(false);
  let runs = 0;
  const unsubscribe = subscribeToSpace(harness.socket, 'space-5');
  const watch = watchCatchUp(harness.socket, 'space:space-5', async () => { runs += 1; return 'ok'; }, () => spaceJoined('space-5'));
  harness.fire('connect');
  await flush();
  watch.dispose();
  unsubscribe();
  harness.answers.shift()!();
  await flush();
  assert.equal(runs, 0);
});

test('a Retry while the connection is down does not replace the read after the reconnect', async () => {
  const harness = socketHarness(true);
  const unsubscribe = subscribeToSpace(harness.socket, 'space-6');
  harness.answers.shift()!();
  let runs = 0;
  const watch = watchCatchUp(harness.socket, 'space:space-6', async () => { runs += 1; return 'ok'; }, () => spaceJoined('space-6'));
  harness.fire('disconnect');
  assert.equal(await watch.retry(), 'ok');
  assert.equal(runs, 1);
  harness.fire('connect');
  harness.answers.shift()!();
  await flush();
  assert.equal(runs, 2, 'what was sent between the Retry and the reconnect is read');
  watch.dispose();
  unsubscribe();
});

test('a join confirmed late: the page reads after five seconds, and once more when it is confirmed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const harness = socketHarness(false);
  let runs = 0;
  const unsubscribe = subscribeToSpace(harness.socket, 'space-7');
  const watch = watchCatchUp(harness.socket, 'space:space-7', async () => { runs += 1; return 'ok'; }, () => spaceJoined('space-7'));
  harness.fire('connect');
  await flush();
  assert.equal(runs, 0);
  t.mock.timers.tick(5_000);
  await flush();
  assert.equal(runs, 1, 'the page does not wait any longer');
  harness.answers.shift()!();
  await flush();
  assert.equal(runs, 2);
  harness.fire('connect');
  harness.answers.shift()!();
  await flush();
  assert.equal(runs, 2, 'nothing is left to read');
  watch.dispose();
  unsubscribe();
});

test('a join the server could not finish is sent again, more slowly each time, and what was missed is read once it is joined', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const harness = socketHarness(true);
  const unsubscribe = subscribeToSpace(harness.socket, 'space-8');
  const other = subscribeToSpace(harness.socket, 'space-9');
  harness.answers.splice(1, 1)[0]!();
  let runs = 0;
  let otherRuns = 0;
  const watch = watchCatchUp(harness.socket, 'space:space-8', async () => { runs += 1; return 'ok'; }, () => spaceJoined('space-8'));
  const watchOther = watchCatchUp(harness.socket, 'space:space-9', async () => { otherRuns += 1; return 'ok'; }, () => spaceJoined('space-9'));
  const joins = () => harness.emitted.filter(([event, id]) => event === 'space:join' && id === 'space-8').length;
  harness.answers.shift()!({ retry: true });
  await flush();
  assert.equal(joins(), 1, 'not sent again at once');
  t.mock.timers.tick(1_000);
  assert.equal(joins(), 2);
  harness.answers.shift()!({ retry: true });
  t.mock.timers.tick(1_000);
  assert.equal(joins(), 2, 'waits longer the second time');
  t.mock.timers.tick(1_000);
  assert.equal(joins(), 3);
  await flush();
  assert.equal(runs, 0, 'nothing is read before the join');
  harness.answers.shift()!();
  await flush();
  assert.deepEqual([runs, otherRuns], [1, 0], 'the conversation that was not joined is read, and only that one');
  t.mock.timers.tick(60_000);
  assert.equal(joins(), 3, 'nothing more is sent once joined');
  watch.dispose();
  watchOther.dispose();
  other();
  unsubscribe();
});

test('a thread opened while a join waits to be sent again is read once it is joined', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const harness = socketHarness(true);
  const unsubscribe = subscribeToSpace(harness.socket, 'space-11');
  const other = subscribeToSpace(harness.socket, 'space-12');
  harness.answers.splice(1, 1)[0]!();
  let room = 0;
  let thread = 0;
  let otherThread = 0;
  const watchRoom = watchCatchUp(harness.socket, 'space:space-11', async () => { room += 1; return 'ok'; }, () => spaceJoined('space-11'));
  harness.answers.shift()!({ retry: true });
  await flush();
  const watchThread = watchCatchUp(harness.socket, 'thread:in-space-11', async () => { thread += 1; return 'ok'; }, () => spaceJoined('space-11'));
  const watchOther = watchCatchUp(harness.socket, 'thread:in-space-12', async () => { otherThread += 1; return 'ok'; }, () => spaceJoined('space-12'));
  await flush();
  assert.deepEqual([room, thread], [0, 0], 'nothing is read before the join');
  t.mock.timers.tick(1_000);
  harness.answers.shift()!();
  await flush();
  assert.deepEqual([room, thread, otherThread], [1, 1, 0], 'the thread is read too, and the thread in the other conversation is not');
  const watchLater = watchCatchUp(harness.socket, 'thread:later-in-space-11', async () => { thread += 1; return 'ok'; }, () => spaceJoined('space-11'));
  await flush();
  assert.equal(thread, 1, 'a thread opened after the join has nothing to catch up');
  watchLater.dispose();
  watchRoom.dispose();
  watchThread.dispose();
  watchOther.dispose();
  other();
  unsubscribe();
});

test('a thread closed while its join waits to be sent again does not read', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const harness = socketHarness(true);
  const unsubscribe = subscribeToSpace(harness.socket, 'space-13');
  harness.answers.shift()!({ retry: true });
  let thread = 0;
  const watchThread = watchCatchUp(harness.socket, 'thread:closed-in-space-13', async () => { thread += 1; return 'ok'; }, () => spaceJoined('space-13'));
  await flush();
  watchThread.dispose();
  t.mock.timers.tick(1_000);
  harness.answers.shift()!();
  await flush();
  assert.equal(thread, 0);
  unsubscribe();
});

test('a thread opened after the delayed join was replaced does not wait for the old one', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const harness = socketHarness(true);
  const unsubscribe = subscribeToSpace(harness.socket, 'space-14');
  harness.answers.shift()!({ retry: true });
  harness.fire('disconnect');
  harness.fire('connect');
  let thread = 0;
  const watchThread = watchCatchUp(harness.socket, 'thread:in-space-14', async () => { thread += 1; return 'ok'; }, () => spaceJoined('space-14'));
  harness.answers.shift()!();
  await flush();
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(thread, 0, 'the join sent on connect was not delayed');
  watchThread.dispose();
  unsubscribe();
});

test('a join waiting to be sent again is dropped when the page moves on or connects again', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const harness = socketHarness(true);
  const joins = () => harness.emitted.filter(([event]) => event === 'space:join').length;
  let unsubscribe = subscribeToSpace(harness.socket, 'space-10');
  harness.answers.shift()!({ retry: true });
  unsubscribe();
  t.mock.timers.tick(60_000);
  assert.equal(joins(), 1, 'the page moved on');

  unsubscribe = subscribeToSpace(harness.socket, 'space-10');
  harness.answers.shift()!({ retry: true });
  harness.fire('disconnect');
  harness.fire('connect');
  assert.equal(joins(), 3, 'joined again on connect');
  t.mock.timers.tick(60_000);
  assert.equal(joins(), 3, 'and only then');
  harness.answers.shift()!();
  unsubscribe();
});

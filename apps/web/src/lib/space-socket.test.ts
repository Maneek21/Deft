import test from 'node:test';
import assert from 'node:assert/strict';
import type { MemberJoinedEvent } from './public-spaces';
import { openingJoinHandled, spaceJoined, subscribeToSpace, watchCatchUp, type CatchUpResult } from './space-socket';

type Listener = (event?: MemberJoinedEvent) => void;

function socketHarness(connected: boolean) {
  const emitted: Array<[string, ...unknown[]]> = [];
  const answers: Array<(reply?: unknown) => void> = [];
  const listeners = new Map<string, Set<Listener>>();
  return {
    answers,
    socket: {
      connected,
      emit(event: string, ...args: unknown[]) {
        emitted.push([event, ...args.filter((arg) => typeof arg !== 'function')]);
        answers.push(...args.filter((arg): arg is (reply?: unknown) => void => typeof arg === 'function'));
      },
      on(event: string, listener: Listener) {
        const handlers = listeners.get(event) ?? new Set();
        handlers.add(listener);
        listeners.set(event, handlers);
      },
      off(event: string, listener: Listener) {
        listeners.get(event)?.delete(listener);
      },
    },
    emitted,
    fire(event: string, payload?: MemberJoinedEvent) {
      // As Socket.IO does: `connected` changes before the listeners run.
      if (event === 'connect' || event === 'disconnect') this.socket.connected = event === 'connect';
      for (const listener of [...(listeners.get(event) ?? [])]) listener(payload);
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

test('a thread opened after the delayed join was replaced catches up once on the reconnect join and does not wait for the old one', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const harness = socketHarness(true);
  const unsubscribe = subscribeToSpace(harness.socket, 'space-14');
  harness.answers.shift()!({ retry: true });
  harness.fire('disconnect');
  harness.fire('connect');
  const thread = conversation();
  const watchThread = watchCatchUp(harness.socket, 'thread:in-space-14', thread.catchUp, () => spaceJoined('space-14'));
  await flush();
  assert.equal(thread.state.reads, 0, 'waits for the pending reconnect join');
  thread.stored.push('intervening reply');
  harness.answers.shift()!();
  await flush();
  assert.equal(thread.state.reads, 1, 'catches up once the reconnect join is handled');
  assert.ok(thread.shown.has('intervening reply'));
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(thread.state.reads, 1, 'the old delayed join does not trigger another read');
  const afterAck = watchCatchUp(harness.socket, 'thread:after-ack-in-space-14', thread.catchUp, () => spaceJoined('space-14'));
  await flush();
  assert.equal(thread.state.reads, 1, 'a thread opened after the reconnect join acks has nothing to catch up');
  afterAck.dispose();
  watchThread.dispose();
  unsubscribe();
});

test('a thread opened during reconnect before the join ack catches up once joined and receives intervening replies', async () => {
  const harness = socketHarness(true);
  const unsubscribe = subscribeToSpace(harness.socket, 'space-15');
  harness.answers.shift()!();
  const room = conversation();
  const watchRoom = watchCatchUp(harness.socket, 'space:space-15', room.catchUp, () => spaceJoined('space-15'));

  harness.fire('disconnect');
  harness.fire('connect');
  const thread = conversation();
  await thread.catchUp();
  const watchThread = watchCatchUp(harness.socket, 'thread:opened-mid-reconnect', thread.catchUp, () => spaceJoined('space-15'));
  await flush();
  assert.deepEqual([room.state.reads, thread.state.reads], [0, 1], 'neither catches up before the reconnect join acks');

  thread.stored.push('reply before join ack');
  harness.answers.shift()!();
  await flush();
  assert.deepEqual([room.state.reads, thread.state.reads], [1, 2], 'both room and new thread catch up once');
  assert.ok(thread.shown.has('reply before join ack'));

  watchThread.dispose();
  watchRoom.dispose();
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

// A conversation on the server and what the page shows of it. A read sees what
// was stored when it started; while `holding`, reads stay open until released.
function conversation() {
  const stored: string[] = [];
  const shown = new Set<string>();
  const held: Array<() => void> = [];
  const state = { reads: 0, holding: false, results: [] as CatchUpResult[] };
  const catchUp = async (): Promise<CatchUpResult> => {
    state.reads += 1;
    const seen = [...stored];
    const result = state.results.shift() ?? 'ok';
    if (state.holding) await new Promise<void>((resolve) => held.push(resolve));
    if (result === 'ok') for (const id of seen) shown.add(id);
    return result;
  };
  return { stored, shown, held, state, catchUp, release: () => held.splice(0).forEach((resolve) => resolve()) };
}

test('a connected first join fills the gap after the chat and thread snapshots exactly once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const harness = socketHarness(true);
  const room = conversation();
  const thread = conversation();
  const ready = () => spaceJoined('opening');
  // The thread can mount before the room effect. Its first response is slow.
  thread.state.holding = true;
  const initial = thread.catchUp();
  const watchThread = watchCatchUp(harness.socket, 'thread:early-open', thread.catchUp, ready);
  await room.catchUp();
  const unsubscribe = subscribeToSpace(harness.socket, 'opening');
  const watchRoom = watchCatchUp(harness.socket, 'space:opening', room.catchUp, ready);
  await flush();
  t.mock.timers.tick(10);
  room.stored.push('chat row');
  thread.stored.push('reply');
  thread.state.holding = false;
  await flush();
  const reads = () => [room.state.reads, thread.state.reads];
  assert.deepEqual(reads(), [1, 1]);
  t.mock.timers.tick(10);
  harness.answers.shift()!();
  await flush();
  t.mock.timers.tick(12);
  thread.release();
  await initial;
  assert.deepEqual([...room.shown, ...thread.shown], ['chat row', 'reply']);
  assert.deepEqual(reads(), [2, 2]);
  const later = watchCatchUp(harness.socket, 'thread:after-open', thread.catchUp, ready);
  await nothingLeftToRead(t, harness, reads, [2, 2]);
  later.dispose();
  watchThread.dispose();
  watchRoom.dispose();
  unsubscribe();
});

test('a thread opened during an ordinary join has a bounded wait and follows a late answer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const harness = socketHarness(true);
  const unsubscribe = subscribeToSpace(harness.socket, 'slow-open');
  const thread = conversation();
  const closed = conversation();
  const ready = () => spaceJoined('slow-open');
  await flush();
  const open = watchCatchUp(harness.socket, 'thread:slow-open', thread.catchUp, ready);
  const gone = watchCatchUp(harness.socket, 'thread:closed-open', closed.catchUp, ready);
  await flush();
  gone.dispose();
  t.mock.timers.tick(4_900);
  harness.answers.shift()!({ retry: true });
  await flush();
  assert.equal(thread.state.reads, 0);
  t.mock.timers.tick(100);
  await flush();
  assert.equal(thread.state.reads, 1);
  thread.stored.push('reply after the deadline');
  t.mock.timers.tick(900);
  harness.answers.shift()!();
  await flush();
  assert.ok(thread.shown.has('reply after the deadline'));
  await nothingLeftToRead(t, harness, () => [thread.state.reads, closed.state.reads], [2, 0]);
  open.dispose();
  unsubscribe();
});

// The chat and an open thread, with an older read of each still in flight.
async function chatWithReadsInFlight(spaceId: string, userId: string) {
  const harness = socketHarness(true);
  const unsubscribe = subscribeToSpace(harness.socket, spaceId, userId);
  harness.answers.shift()!();
  const room = conversation();
  const thread = conversation();
  const watchRoom = watchCatchUp(harness.socket, `space:${spaceId}`, room.catchUp, () => spaceJoined(spaceId));
  const watchThread = watchCatchUp(harness.socket, `thread:in-${spaceId}`, thread.catchUp, () => spaceJoined(spaceId));
  room.state.holding = true;
  thread.state.holding = true;
  harness.fire('disconnect');
  harness.fire('connect');
  harness.answers.shift()!();
  await flush();
  assert.deepEqual([room.state.reads, thread.state.reads], [1, 1], 'the older reads are in flight');
  room.state.holding = false;
  thread.state.holding = false;
  const joins = () => harness.emitted.filter(([event, id]) => event === 'space:join' && id === spaceId).length;
  const close = () => {
    watchRoom.dispose();
    watchThread.dispose();
    unsubscribe();
  };
  return { harness, room, thread, watchRoom, watchThread, joins, close };
}

test('an older read ending while a newer join is delayed does not cancel the read after that join', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { harness, room, thread, joins, close } = await chatWithReadsInFlight('space-20', 'user-20');
  const joinsBefore = joins();
  harness.fire('space:member_joined', { space_id: 'space-20', user_id: 'user-20' });
  assert.equal(joins(), joinsBefore + 1, 'added back: a new checked join, without a disconnect');
  room.release();
  thread.release();
  await flush();
  t.mock.timers.tick(5_000);
  await flush();
  assert.deepEqual([room.state.reads, thread.state.reads], [2, 2], 'read anyway after five seconds');
  // Sent after that read and before the join is handled: no live event reaches the page.
  room.stored.push('missed');
  thread.stored.push('missed');
  harness.answers.shift()!();
  await flush();
  assert.ok(room.shown.has('missed'), 'the chat catches up once the join is handled');
  assert.ok(thread.shown.has('missed'), 'the open thread catches up once the join is handled');
  assert.deepEqual([room.state.reads, thread.state.reads], [3, 3]);
  harness.fire('connect');
  harness.answers.shift()!();
  await flush();
  t.mock.timers.tick(60_000);
  await flush();
  assert.deepEqual([room.state.reads, thread.state.reads], [3, 3], 'nothing is left to read');
  close();
});

test('a newer join handled quickly is read after, and the older read ending later changes nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { harness, room, thread, close } = await chatWithReadsInFlight('space-21', 'user-21');
  harness.fire('space:member_joined', { space_id: 'space-21', user_id: 'user-21' });
  room.stored.push('before-join');
  thread.stored.push('before-join');
  harness.answers.shift()!();
  await flush();
  assert.deepEqual([room.state.reads, thread.state.reads], [2, 2]);
  assert.ok(room.shown.has('before-join') && thread.shown.has('before-join'));
  room.release();
  thread.release();
  await flush();
  t.mock.timers.tick(60_000);
  harness.fire('connect');
  harness.answers.shift()!();
  await flush();
  assert.deepEqual([room.state.reads, thread.state.reads], [2, 2], 'no fallback or extra read');
  close();
});

test('a timer left from a replaced reconnect does not read again after the newer catch-up', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const harness = socketHarness(true);
  const unsubscribe = subscribeToSpace(harness.socket, 'space-22');
  harness.answers.shift()!();
  const room = conversation();
  const thread = conversation();
  const watchRoom = watchCatchUp(harness.socket, 'space:space-22', room.catchUp, () => spaceJoined('space-22'));
  const watchThread = watchCatchUp(harness.socket, 'thread:in-space-22', thread.catchUp, () => spaceJoined('space-22'));
  harness.fire('disconnect');
  harness.fire('connect');
  await flush();
  t.mock.timers.tick(2_000);
  harness.fire('disconnect');
  harness.fire('connect');
  await flush();
  const replaced = harness.answers.shift()!;
  harness.answers.shift()!();
  await flush();
  assert.deepEqual([room.state.reads, thread.state.reads], [1, 1], 'read once the newer join is handled');
  t.mock.timers.tick(3_000);
  await flush();
  assert.deepEqual([room.state.reads, thread.state.reads], [1, 1], 'the older wait ends without a read');
  replaced();
  t.mock.timers.tick(60_000);
  await flush();
  assert.deepEqual([room.state.reads, thread.state.reads], [1, 1]);
  watchRoom.dispose();
  watchThread.dispose();
  unsubscribe();
});

test('a Retry during a delayed join that the server asks to resend reads once, then again after the join', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { harness, room, thread, watchRoom, joins, close } = await chatWithReadsInFlight('space-23', 'user-23');
  harness.fire('space:member_joined', { space_id: 'space-23', user_id: 'user-23' });
  harness.answers.shift()!({ retry: true });
  room.release();
  thread.release();
  await flush();
  const sent = joins();
  t.mock.timers.tick(1_000);
  assert.equal(joins(), sent + 1, 'the join is sent again');
  let retried: CatchUpResult | undefined;
  void watchRoom.retry().then((result) => { retried = result; });
  await flush();
  t.mock.timers.tick(4_000);
  await flush();
  assert.deepEqual([room.state.reads, thread.state.reads], [2, 2], 'both read once, five seconds after the join was sent');
  assert.equal(retried, 'ok', 'the Retry keeps the deadline of the same join');
  t.mock.timers.tick(1_000);
  await flush();
  assert.equal(room.state.reads, 2, 'and does not read again later');
  room.stored.push('missed');
  thread.stored.push('missed');
  harness.answers.shift()!();
  await flush();
  assert.ok(room.shown.has('missed') && thread.shown.has('missed'), 'both catch up once the join is handled');
  assert.deepEqual([room.state.reads, thread.state.reads], [3, 3]);
  close();
});

test('a chat closed or switched while a newer join is delayed does not read for it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { harness, room, thread, close } = await chatWithReadsInFlight('space-24', 'user-24');
  harness.fire('space:member_joined', { space_id: 'space-24', user_id: 'user-24' });
  close();
  const unsubscribeNext = subscribeToSpace(harness.socket, 'space-25', 'user-24');
  const next = conversation();
  const watchNext = watchCatchUp(harness.socket, 'space:space-25', next.catchUp, () => spaceJoined('space-25'));
  room.release();
  thread.release();
  await flush();
  harness.answers.shift()!();
  await flush();
  assert.deepEqual([room.state.reads, thread.state.reads, next.state.reads], [1, 1, 0], 'the old answer does not read either chat');
  harness.answers.shift()!();
  await flush();
  t.mock.timers.tick(60_000);
  await flush();
  assert.deepEqual([room.state.reads, thread.state.reads, next.state.reads], [1, 1, 1], 'only the newly joined chat catches up');
  watchNext.dispose();
  unsubscribeNext();
});

// The chat and an open thread right after a reconnect whose join is not answered yet.
async function reconnectedWithoutAnswer(spaceId: string) {
  const harness = socketHarness(true);
  const unsubscribe = subscribeToSpace(harness.socket, spaceId);
  harness.answers.shift()!();
  const room = conversation();
  const thread = conversation();
  const watchRoom = watchCatchUp(harness.socket, `space:${spaceId}`, room.catchUp, () => spaceJoined(spaceId));
  const watchThread = watchCatchUp(harness.socket, `thread:in-${spaceId}`, thread.catchUp, () => spaceJoined(spaceId));
  harness.fire('disconnect');
  harness.fire('connect');
  await flush();
  const reads = () => [room.state.reads, thread.state.reads];
  const joins = () => harness.emitted.filter(([event, id]) => event === 'space:join' && id === spaceId).length;
  const close = () => {
    watchRoom.dispose();
    watchThread.dispose();
    unsubscribe();
  };
  return { harness, room, thread, watchRoom, watchThread, reads, joins, close };
}

async function nothingLeftToRead(
  t: { mock: { timers: { tick: (ms: number) => void } } },
  harness: ReturnType<typeof socketHarness>,
  reads: () => number[],
  expected: number[],
) {
  t.mock.timers.tick(60_000);
  await flush();
  harness.fire('connect');
  harness.answers.shift()!();
  await flush();
  assert.deepEqual(reads(), expected, 'nothing is left to read');
}

test('a Retry just before the five seconds end does not push back the read on the same join', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { harness, room, thread, watchRoom, watchThread, reads, close } = await reconnectedWithoutAnswer('space-30');
  t.mock.timers.tick(4_900);
  await flush();
  const settled: CatchUpResult[] = [];
  void watchRoom.retry().then((result) => { settled.push(result); });
  void watchThread.retry().then((result) => { settled.push(result); });
  await flush();
  assert.deepEqual(reads(), [0, 0]);
  t.mock.timers.tick(100);
  await flush();
  assert.deepEqual(reads(), [1, 1], 'read five seconds after the reconnect, as without the Retry');
  assert.deepEqual(settled, ['ok', 'ok']);
  room.stored.push('missed');
  thread.stored.push('missed');
  harness.answers.shift()!();
  await flush();
  assert.deepEqual(reads(), [2, 2]);
  assert.ok(room.shown.has('missed') && thread.shown.has('missed'), 'both catch up once the join is handled');
  await nothingLeftToRead(t, harness, reads, [2, 2]);
  close();
});

test('a resend asked for just before the five seconds end does not push back the read', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { harness, room, thread, reads, joins, close } = await reconnectedWithoutAnswer('space-31');
  t.mock.timers.tick(4_900);
  harness.answers.shift()!({ retry: true });
  await flush();
  assert.deepEqual(reads(), [0, 0]);
  t.mock.timers.tick(100);
  await flush();
  assert.deepEqual(reads(), [1, 1], 'read five seconds after the reconnect');
  const sent = joins();
  t.mock.timers.tick(900);
  assert.equal(joins(), sent + 1, 'the join is sent again');
  room.stored.push('missed');
  thread.stored.push('missed');
  harness.answers.shift()!();
  await flush();
  assert.deepEqual(reads(), [2, 2], 'and read once more after it is handled');
  assert.ok(room.shown.has('missed') && thread.shown.has('missed'));
  await nothingLeftToRead(t, harness, reads, [2, 2]);
  close();
});

test('Retry clicked again and again on a join that is never answered still reads, and every Retry settles', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { harness, watchRoom, watchThread, reads, close } = await reconnectedWithoutAnswer('space-32');
  let settled = 0;
  for (let click = 1; click <= 6; click += 1) {
    t.mock.timers.tick(4_900);
    await flush();
    for (const watch of [watchRoom, watchThread]) void watch.retry().then(() => { settled += 1; });
    await flush();
    if (click === 1) assert.deepEqual(reads(), [0, 0]);
  }
  t.mock.timers.tick(100);
  await flush();
  assert.equal(settled, 12, 'no Retry is left waiting');
  assert.deepEqual(reads(), [6, 6], 'read at five seconds, then on each later Retry without a new wait');
  harness.answers.shift()!();
  await flush();
  assert.deepEqual(reads(), [7, 7], 'one read each once the join is handled');
  await nothingLeftToRead(t, harness, reads, [7, 7]);
  close();
});

test('a new join after another reconnect gets its own five seconds, and the old wait does not read', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { harness, reads, close } = await reconnectedWithoutAnswer('space-33');
  t.mock.timers.tick(4_900);
  harness.fire('disconnect');
  harness.fire('connect');
  await flush();
  t.mock.timers.tick(4_999);
  await flush();
  assert.deepEqual(reads(), [0, 0], 'the replaced wait ends without a read');
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(reads(), [1, 1], 'read five seconds after the new join');
  harness.answers.shift()!(); // the replaced join, answered late
  await flush();
  assert.deepEqual(reads(), [1, 1]);
  harness.answers.shift()!();
  await flush();
  assert.deepEqual(reads(), [2, 2]);
  await nothingLeftToRead(t, harness, reads, [2, 2]);
  close();
});

test('a Retry replaced by a newer read that fails gets that failure, without a read of its own', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { harness, room, thread, watchRoom, reads, close } = await reconnectedWithoutAnswer('space-34');
  room.state.results.push('failed');
  thread.state.results.push('failed');
  t.mock.timers.tick(4_800);
  let retried: CatchUpResult | undefined;
  void watchRoom.retry().then((result) => { retried = result; });
  await flush();
  t.mock.timers.tick(100);
  harness.answers.shift()!({ retry: true }); // starts a newer read of the same join
  await flush();
  t.mock.timers.tick(100);
  await flush();
  assert.deepEqual(reads(), [1, 1], 'one read each at five seconds');
  assert.equal(retried, 'failed');
  t.mock.timers.tick(10_000);
  await flush();
  assert.deepEqual(reads(), [1, 1], 'no later read for the replaced Retry');
  room.stored.push('missed');
  thread.stored.push('missed');
  harness.answers.shift()!();
  await flush();
  assert.deepEqual(reads(), [2, 2], 'the failure is read again once the join is handled');
  assert.ok(room.shown.has('missed') && thread.shown.has('missed'));
  await nothingLeftToRead(t, harness, reads, [2, 2]);
  close();
});

test('an opening chat waits for its join, and the read that follows the join has started by then', async () => {
  const harness = socketHarness(true);
  let opened = false;
  // The chat's own load runs before the join is asked for, in the same commit.
  const opening = openingJoinHandled(harness.socket, 'opening-1').then(() => { opened = true; });
  const unsubscribe = subscribeToSpace(harness.socket, 'opening-1');
  let reads = 0;
  const watch = watchCatchUp(harness.socket, 'space:opening-1', async () => { reads++; return 'ok'; }, () => spaceJoined('opening-1'));
  await flush();
  assert.equal(opened, false, 'not before the join is handled');
  harness.answers.shift()!();
  await opening;
  assert.equal(reads, 1);
  watch.dispose();
  unsubscribe();
  await openingJoinHandled(socketHarness(false).socket, 'opening-1');
  await openingJoinHandled(harness.socket, 'never-joined');
});

test('an opening chat does not wait for a slow join', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const harness = socketHarness(true);
  const unsubscribe = subscribeToSpace(harness.socket, 'opening-2');
  let opened = false;
  void openingJoinHandled(harness.socket, 'opening-2').then(() => { opened = true; });
  await flush();
  t.mock.timers.tick(499);
  await flush();
  assert.equal(opened, false);
  t.mock.timers.tick(1);
  await flush();
  t.mock.timers.tick(0);
  await flush();
  assert.equal(opened, true);
  unsubscribe();
});

// The 170 retest fixes (piece 25): Home shows the server's plain-text preview as it is, a quick round of DMs never shows
// "Could not load approvals.", a human is never called an agent, "1 link", "Knowledge pages", and spinners stand
// still under reduced motion. Pure: no browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getEventListeners } from 'node:events';
import {
  RoomApprovalsReadAborted, isAbortedRead, isRateLimitedRead, markRoomApprovalsStale, noteRoomApprovalEventsDown,
  noteRoomApprovalEventsReady, readRoomApprovals, resetRoomApprovalsReads, watchRoomApprovalsCatchUp,
  roomApprovalsErrorRetry, roomApprovalsReadError, shownRoomApprovalsError, watchRoomApprovals, type Clock,
} from '@/lib/room-approvals-read';
import { ROOM_PENDING_APPROVALS_EVENT_DELAY_MS, roomPendingApprovalsRequest, scheduleRoomPendingApprovalsRefresh } from '@/hooks/use-room-pending-approvals-refresh';
import { api } from '@/lib/api';
import { memberIdentityLine } from '@/lib/member-identity';
import { linkCountLabel } from '@/components/wiki-marks';
import { css } from './theme-tokens';

const SRC = fileURLToPath(new URL('../', import.meta.url));
const source = (relative: string) => readFileSync(join(SRC, relative), 'utf8').replace(/\r\n/g, '\n');

// ───── Q01: Home's Unread preview is the server's plain text, shown as it is ─────

test('Q01: the Unread card shows last_message as sent, with no second cleaning on the client', () => {
  const card = source('app/(app)/dashboard/widgets/unread.tsx');
  assert.ok(card.includes('{s.last_message}'));
  assert.doesNotMatch(card, /attention-preview|attentionPreview|unreadPreview|htmlToText|stripHtml|dangerouslySetInnerHTML/);
  // The client's guesses at markup cut by the server are gone: one cleaner, the server's (lib/message-preview-text.ts).
  const preview = source('lib/attention-preview.ts');
  assert.doesNotMatch(preview, /dropCutMarkup|unreadPreview/);
});

// ───── Q06: one read per conversation, cancelled on a switch, a 429 retried once quietly ─────

function fakeClock() {
  let now = 0;
  let timers: { at: number; run: () => void }[] = [];
  let watchers: (() => void)[] = [];
  let isHidden = false;
  const clock: Clock & {
    advance: (ms: number) => Promise<void>; pendingTimers: () => number; pendingWatchers: () => number;
    hide: () => void; show: () => Promise<void>;
  } = {
    now: () => now,
    set: (run, ms) => { const timer = { at: now + ms, run }; timers.push(timer); return timer; },
    clear: (timer) => { timers = timers.filter((t) => t !== timer); },
    hidden: () => isHidden,
    onVisible: (run) => { watchers.push(run); return () => { watchers = watchers.filter((w) => w !== run); }; },
    random: () => 0.5,
    async advance(ms) {
      now += ms;
      const dueTimers = timers.filter((t) => t.at <= now);
      timers = timers.filter((t) => t.at > now);
      dueTimers.forEach((t) => t.run());
      for (let i = 0; i < 60; i++) await Promise.resolve();
    },
    pendingTimers: () => timers.length,
    pendingWatchers: () => watchers.length,
    hide: () => { isHidden = true; },
    async show() {
      isHidden = false;
      const due = watchers;
      watchers = [];
      due.forEach((run) => run());
      for (let i = 0; i < 60; i++) await Promise.resolve();
    },
  };
  return clock;
}
const limited = (seconds: string) => roomApprovalsReadError({ status: 429, headers: new Headers({ 'Retry-After': seconds }) }, 'pending actions');
const room = (id: string) => `/api/agent/actions/pending-by-space?space_id=${id}`;

test('Q06: two quick switches make one read per conversation in flight, and cancel the older ones', async () => {
  const clock = fakeClock();
  resetRoomApprovalsReads(clock);
  const calls: string[] = [];
  const signals: Record<string, AbortSignal> = {};
  // A read that never answers on its own: only its cancel ends it.
  const hanging = (key: string) => (signal: AbortSignal) => { calls.push(key); signals[key] = signal; return new Promise<never>(() => {}); };
  const [A, B, C] = [room('defty'), room('scout'), room('forge')];
  let leave = watchRoomApprovals(A, clock);
  const a = readRoomApprovals(A, hanging(A), clock);
  // Defty → Scout → Forge, faster than a read answers.
  leave(); leave = watchRoomApprovals(B, clock);
  const b = readRoomApprovals(B, hanging(B), clock);
  leave(); leave = watchRoomApprovals(C, clock);
  const c = readRoomApprovals(C, hanging(C), clock);
  // Forge asked again meanwhile (its thread panel, a focus): the same read.
  assert.equal(readRoomApprovals(C, hanging(C), clock), c);
  await clock.advance(0);
  assert.deepEqual(calls, [A, B, C], 'one request per conversation');
  await assert.rejects(a, (error) => isAbortedRead(error));
  await assert.rejects(b, (error) => isAbortedRead(error));
  assert.equal(signals[A]!.aborted, true, 'the request itself is aborted');
  assert.equal(signals[B]!.aborted, true);
  assert.equal(signals[C]!.aborted, false, 'the conversation on screen keeps its read');
  // A view that comes straight back (React remounting the room) keeps the read.
  leave(); leave = watchRoomApprovals(C, clock);
  await clock.advance(0);
  assert.equal(signals[C]!.aborted, false);
  leave();
  await clock.advance(0);
  assert.equal(signals[C]!.aborted, true);
  await assert.rejects(c, (error) => isAbortedRead(error));
  resetRoomApprovalsReads(clock);
});

test('Q06: a 429 with Retry-After is read again once, quietly, after that delay with back-off, and no error is shown', async () => {
  const clock = fakeClock();
  resetRoomApprovalsReads(clock);
  const answers: Array<() => Promise<string>> = [() => Promise.reject(limited('3')), () => Promise.resolve('cards')];
  let calls = 0;
  let failed: unknown = null;
  const read = readRoomApprovals(room('scout'), () => { calls += 1; return answers.shift()!(); }, clock);
  read.catch((error) => { failed = error; });
  await clock.advance(0);
  assert.equal(calls, 1);
  await clock.advance(3_000);
  assert.equal(calls, 1, 'not before Retry-After');
  assert.equal(failed, null, 'nothing reached the list meanwhile');
  // Back-off: Retry-After plus a spread (half a second here), so limited tabs do not come back together.
  await clock.advance(500);
  assert.equal(calls, 2);
  assert.equal(await read, 'cards');
  assert.equal(failed, null, 'the list never saw an error');
  // Other rooms asked for inside the Retry-After waited for it too, then read once.
  resetRoomApprovalsReads(clock);
});

test('Q06: a 429 whose quiet retry also fails shows the error, with Retry', async () => {
  const clock = fakeClock();
  resetRoomApprovalsReads(clock);
  let calls = 0;
  const read = readRoomApprovals(room('jonah'), () => { calls += 1; return Promise.reject(limited('2')); }, clock);
  read.catch(() => undefined);
  await clock.advance(0);
  assert.equal(calls, 1);
  // Retry-After (2 s) plus the spread (half a second).
  await clock.advance(2_500);
  assert.equal(calls, 2, 'one quiet retry');
  await clock.advance(60_000);
  assert.equal(calls, 2, 'and no more from the read itself');
  const error = await read.then(() => null, (e: unknown) => e);
  assert.ok(isRateLimitedRead(error));
  assert.equal(shownRoomApprovalsError(error), error, 'the list shows it');
  // SWR keeps reading it on its own, after the Retry-After, and the room shows Retry meanwhile.
  roomApprovalsErrorRetry(error as Error, room('jonah'), { isVisible: () => true }, () => undefined, { retryCount: 1, dedupe: true }, clock);
  assert.equal(clock.pendingTimers(), 1);
  const chat = source('components/space-chat.tsx');
  assert.match(chat, /\{pendingActionsError && \(\s*<ChatLoadError\s+message="Could not load approvals\."\s+onRetry=/);
  resetRoomApprovalsReads(clock);
});

test('Q06: a cancelled read never shows an error, and is not retried', async () => {
  const clock = fakeClock();
  resetRoomApprovalsReads(clock);
  let calls = 0;
  const key = room('scout');
  const leave = watchRoomApprovals(key, clock);
  // Refused once, then the person moves on during the quiet wait.
  const read = readRoomApprovals(key, () => { calls += 1; return Promise.reject(limited('5')); }, clock);
  read.catch(() => undefined);
  await clock.advance(1_000);
  leave();
  await clock.advance(10_000);
  assert.equal(calls, 1, 'the quiet retry was cancelled with its room');
  const error = await read.then(() => null, (e: unknown) => e);
  assert.ok(error instanceof RoomApprovalsReadAborted);
  assert.equal(isRateLimitedRead(error), false);
  assert.equal(shownRoomApprovalsError(error), undefined, 'no "Could not load approvals."');
  roomApprovalsErrorRetry(error as Error, key, { isVisible: () => true }, () => undefined, { retryCount: 1, dedupe: true }, clock);
  assert.equal(clock.pendingTimers(), 0, 'and no retry for a room nobody shows');
  // Both lists, in the channel and its thread panel, are read through the hook that hides it and cancels on a switch.
  const hook = source('hooks/use-room-receipts.ts');
  assert.ok(hook.includes('error: shownRoomApprovalsError(error)'));
  assert.equal((hook.match(/useRoomApprovalsView\(key\);/g) ?? []).length, 2, 'pending list and receipts');
  assert.equal((hook.match(/roomPendingApprovalsRequest\(url, undefined, signal\)/g) ?? []).length, 2);
  resetRoomApprovalsReads(clock);
});

// ───── Q06, round 2: no lost event, no superseded error, no hidden-tab read, nothing left behind ─────

/** Every abort signal the read module listens on during `run`, to check each is let go afterwards. */
async function watchingAbortListeners<T>(run: () => Promise<T>): Promise<{ result: T; signals: Set<AbortSignal> }> {
  const signals = new Set<AbortSignal>();
  const original = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (this: EventTarget, type: string, ...rest: unknown[]) {
    if (this instanceof AbortSignal && type === 'abort') signals.add(this);
    return (original as (...args: unknown[]) => void).call(this, type, ...rest);
  } as typeof original;
  try {
    return { result: await run(), signals };
  } finally {
    EventTarget.prototype.addEventListener = original;
  }
}
const abortListeners = (signals: Set<AbortSignal>) => [...signals].reduce((sum, signal) => sum + getEventListeners(signal, 'abort').length, 0);

/** A read the test answers by hand, and the count of reads sent. */
function heldReads<T>() {
  const held: Array<{ resolve: (value: T) => void; reject: (error: unknown) => void }> = [];
  let sent = 0;
  return {
    read: () => { sent += 1; return new Promise<T>((resolve, reject) => { held.push({ resolve, reject }); }); },
    answer: (at: number, value: T) => held[at]!.resolve(value),
    refuse: (at: number, error: unknown) => held[at]!.reject(error),
    sent: () => sent,
  };
}

for (const [what, before, after] of [
  ['an approval arriving', [] as string[], ['card']],
  ['an approval resolved elsewhere', ['card'], [] as string[]],
] as const) {
  test(`Q06 (round 2): ${what} during a poll held open through the event timer shows at once, not at the next poll`, async () => {
    const clock = fakeClock();
    resetRoomApprovalsReads(clock);
    const key = room(`lost-event-${after.length}`);
    const reads = heldReads<readonly string[]>();
    const shown: Array<readonly string[]> = [];
    // What a socket event does (useRoomPendingApprovalsRefresh): SWR's mutate of the key, here its fetcher.
    const event = () => scheduleRoomPendingApprovalsRefresh(key, () => readRoomApprovals(key, reads.read, clock).then((list) => { shown.push(list); }), { set: clock.set });
    // 0 ms: an approval event; its re-read is due at 750 ms.
    event();
    await clock.advance(500);
    // 500 ms: the 30-second poll sends a read, which the server answers slowly, with the list as it was.
    const poll = readRoomApprovals(key, reads.read, clock);
    await clock.advance(0);
    assert.equal(reads.sent(), 1);
    // 600 ms: the event that matters arrives; it joins the re-read due at 750 ms.
    await clock.advance(100);
    event();
    // 750 ms: the re-read. The poll's read went out before the event, so it cannot answer it: one more read follows it.
    await clock.advance(ROOM_PENDING_APPROVALS_EVENT_DELAY_MS - 600);
    assert.equal(reads.sent(), 1, 'never two reads of one list at once');
    reads.answer(0, before);
    await clock.advance(0);
    assert.equal(reads.sent(), 2, 'the fresh read, right after the poll');
    reads.answer(1, after);
    await clock.advance(0);
    assert.deepEqual(shown, [after], 'the event shows the list after it');
    assert.deepEqual(await poll, after, 'and the poll\'s caller gets that list too, never the one from before');
    assert.equal(reads.sent(), 2, 'with no third read');
    resetRoomApprovalsReads(clock);
  });
}

test('Q06 (round 3): a poll refused while a newer read follows sends no retry of its own; the newer read is the one retry, and both callers get the card', async () => {
  const clock = fakeClock();
  resetRoomApprovalsReads(clock);
  const key = room('refused-poll');
  const reads = heldReads<readonly string[]>();
  const shown: Array<readonly string[]> = [];
  const failed: unknown[] = [];
  const timers = { set: clock.set, clear: clock.clear };
  const event = () => scheduleRoomPendingApprovalsRefresh(key, () => readRoomApprovals(key, reads.read, clock).then((list) => { shown.push(list); }, (error) => { failed.push(error); }), timers);
  // 0 ms: the poll goes out. 100 ms: an approval event. 750 ms: its re-read follows the poll.
  const poll = readRoomApprovals(key, reads.read, clock);
  poll.catch((error) => { failed.push(error); });
  await clock.advance(0);
  await clock.advance(100);
  event();
  await clock.advance(650);
  assert.equal(reads.sent(), 1);
  // 850 ms: the poll is refused, Retry-After 2 s.
  await clock.advance(100);
  reads.refuse(0, limited('2'));
  await clock.advance(0);
  // The one retry goes out after Retry-After plus the spread (half a second here): at 3,350 ms, once.
  await clock.advance(2_000);
  assert.equal(reads.sent(), 1, 'nothing inside the Retry-After');
  await clock.advance(499);
  assert.equal(reads.sent(), 1);
  await clock.advance(1);
  assert.equal(reads.sent(), 2, 'one retry, sent by the newer read');
  reads.answer(1, ['card']);
  await clock.advance(0);
  assert.deepEqual(await poll, ['card'], 'the poll\'s caller gets the card');
  assert.deepEqual(shown, [['card']], 'and so does the event\'s');
  assert.deepEqual(failed, [], 'no "Could not load approvals."');
  await clock.advance(60_000);
  assert.equal(reads.sent(), 2, 'two requests in all');
  resetRoomApprovalsReads(clock);
});

test('Q06 (round 3): an event before the quiet retry goes out joins it; one after it was sent gets one more read', async () => {
  const clock = fakeClock();
  resetRoomApprovalsReads(clock);
  const key = room('retry-then-event');
  const reads = heldReads<readonly string[]>();
  const poll = readRoomApprovals(key, reads.read, clock);
  await clock.advance(0);
  reads.refuse(0, limited('2'));
  await clock.advance(0);
  // Waiting for its retry: an event now joins it, since the retry is a fresh read.
  await clock.advance(1_000);
  markRoomApprovalsStale(key);
  assert.equal(readRoomApprovals(key, reads.read, clock), poll);
  await clock.advance(1_500);
  assert.equal(reads.sent(), 2, 'the retry, at Retry-After plus the spread');
  // An event after the retry went out: the retry cannot answer it, so one more read follows.
  markRoomApprovalsStale(key);
  const fresh = readRoomApprovals(key, reads.read, clock);
  reads.answer(1, ['old']);
  await clock.advance(0);
  assert.equal(reads.sent(), 3);
  reads.answer(2, ['card']);
  await clock.advance(0);
  assert.deepEqual(await poll, ['card']);
  assert.deepEqual(await fresh, ['card']);
  await clock.advance(60_000);
  assert.equal(reads.sent(), 3);
  resetRoomApprovalsReads(clock);
});

test('Q06 (round 3): events in a hidden tab, through the scheduler: one read per list on return, none again 750 ms later', async () => {
  const clock = fakeClock();
  resetRoomApprovalsReads(clock);
  const lists = [room('hidden-scheduler'), '/api/agent/actions/settled-by-space?space_id=hidden-scheduler'];
  const calls: string[] = [];
  const timers = { set: clock.set, clear: clock.clear };
  const event = () => {
    for (const key of lists) scheduleRoomPendingApprovalsRefresh(key, () => readRoomApprovals(key, async () => { calls.push(key); return key; }, clock), timers);
  };
  clock.hide();
  event();
  // 750 ms: the re-reads start, and wait for the tab.
  await clock.advance(ROOM_PENDING_APPROVALS_EVENT_DELAY_MS);
  // 1,000 ms: another event while they wait.
  await clock.advance(250);
  event();
  // 2,000 ms: shown again. Each list is read once, after both events.
  await clock.advance(1_000);
  assert.deepEqual(calls, []);
  await clock.show();
  assert.deepEqual([...calls].sort(), [...lists].sort());
  // Past the next 750 ms window and well beyond: no second round, since that read covered both events.
  await clock.advance(ROOM_PENDING_APPROVALS_EVENT_DELAY_MS);
  await clock.advance(30_000);
  assert.deepEqual([...calls].sort(), [...lists].sort(), 'one read per list on return');
  assert.equal(clock.pendingTimers(), 0, 'and the scheduler holds nothing');
  // An event after that read went out still gets its own re-read.
  event();
  await clock.advance(ROOM_PENDING_APPROVALS_EVENT_DELAY_MS);
  assert.equal(calls.length, 4);
  resetRoomApprovalsReads(clock);
});

/** A socket the catch-up's marks listen on: connected or not, and the events the test sends it. */
function catchUpSocket() {
  const listeners = new Map<string, Set<(event?: { space_id?: unknown; user_id?: unknown }) => void>>();
  return {
    connected: true,
    on(event: string, listener: (event?: { space_id?: unknown; user_id?: unknown }) => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(listener);
    },
    off(event: string, listener: (event?: { space_id?: unknown; user_id?: unknown }) => void) {
      listeners.get(event)?.delete(listener);
    },
    emit(event: string, payload: { space_id?: unknown; user_id?: unknown }) {
      for (const listener of listeners.get(event) ?? []) listener(payload);
    },
    listening: (event: string) => listeners.get(event)?.size ?? 0,
  };
}

/**
 * One switch to the room `key`: SWR's mount read goes out at once and is held; `between` runs while it is out; then
 * the join's catch-up marks the list (components/space-chat.tsx) and runs SWR's mutate, here its fetcher. The mount
 * read answers `before`, any read after it `after`. Returns the requests sent and what both callers got.
 */
async function switchWithCatchUp(
  clock: ReturnType<typeof fakeClock>, key: string, between: () => Promise<void> | void, mark: () => void,
  before: readonly string[], after: readonly string[],
) {
  const reads = heldReads<readonly string[]>();
  const mount = readRoomApprovals(key, reads.read, clock);
  await clock.advance(0);
  await between();
  await clock.advance(10);
  mark();
  const caughtUp = readRoomApprovals(key, reads.read, clock);
  reads.answer(0, before);
  await clock.advance(0);
  if (reads.sent() > 1) reads.answer(1, after);
  await clock.advance(0);
  const got = [await mount, await caughtUp];
  await clock.advance(60_000);
  return { sent: reads.sent(), got };
}

for (const [what, before, after] of [
  ['an approval raised', [] as string[], ['card']],
  ['an approval decided', ['card'], [] as string[]],
] as const) {
  test(`Q06 (round 4): a read sent after CONNECT but before the server joined the viewer's event room never answers the catch-up (${what} in the gap)`, async () => {
    const clock = fakeClock();
    resetRoomApprovalsReads(clock);
    // A ready connection, then a reconnect: CONNECT arrives at 10 ms, which is not readiness (lib/socket.ts).
    noteRoomApprovalEventsReady(clock.now());
    await clock.advance(10);
    noteRoomApprovalEventsDown();
    const socket = catchUpSocket();
    const marks = watchRoomApprovalsCatchUp(socket, 'gap', 'me');
    // 15 ms: the room's read goes out; the server reads the list, then the approval changes while the
    // viewer's event room is not joined yet, so its event never arrives. 25 ms: presence:init, then the join's ack.
    await clock.advance(5);
    const result = await switchWithCatchUp(clock, room(`gap-${after.length}`), async () => {
      await clock.advance(10);
      noteRoomApprovalEventsReady(clock.now());
    }, () => marks.mark([room(`gap-${after.length}`)]), before, after);
    assert.equal(result.sent, 2, 'a fresh read follows the one from before readiness');
    assert.deepEqual(result.got, [after, after], 'and both callers get the list after the change');
    marks.dispose();
    resetRoomApprovalsReads(clock);
  });
}

test('Q06 (round 4): until presence:init every catch-up reads afresh, so a readiness that never comes costs a read, never a stale list', async () => {
  const clock = fakeClock();
  resetRoomApprovalsReads(clock);
  noteRoomApprovalEventsDown();
  const socket = catchUpSocket();
  const marks = watchRoomApprovalsCatchUp(socket, 'never-ready', 'me');
  const key = room('never-ready');
  const result = await switchWithCatchUp(clock, key, () => clock.advance(10), () => marks.mark([key]), [], ['card']);
  assert.equal(result.sent, 2);
  assert.deepEqual(result.got, [['card'], ['card']]);
  marks.dispose();
  resetRoomApprovalsReads(clock);
});

test('Q06 (round 4): a disconnect ends readiness: a read from before it, or sent while the socket was down, never answers a catch-up', async () => {
  const clock = fakeClock();
  resetRoomApprovalsReads(clock);
  const socket = catchUpSocket();
  const marks = watchRoomApprovalsCatchUp(socket, 'down', 'me');
  noteRoomApprovalEventsReady(clock.now());
  await clock.advance(10);
  // A read out on the ready connection, then the socket drops; a catch-up while it is down (its Retry) reads afresh.
  const before = room('down-before');
  const first = await switchWithCatchUp(clock, before, () => {
    noteRoomApprovalEventsDown();
    socket.connected = false;
  }, () => marks.mark([before]), [], ['card']);
  assert.equal(first.sent, 2, 'the catch-up while disconnected does not join the read');
  assert.deepEqual(first.got, [['card'], ['card']]);
  // A read sent while the socket is down; then it connects and is ready again, and the join's catch-up runs.
  const during = room('down-during');
  const second = await switchWithCatchUp(clock, during, async () => {
    await clock.advance(10);
    socket.connected = true;
    noteRoomApprovalEventsDown();
    await clock.advance(10);
    noteRoomApprovalEventsReady(clock.now());
  }, () => marks.mark([during]), [], ['card']);
  assert.equal(second.sent, 2, 'a read sent while disconnected is followed after the reconnect');
  assert.deepEqual(second.got, [['card'], ['card']]);
  marks.dispose();
  resetRoomApprovalsReads(clock);
});

test('Q06 (round 4): on a ready connection a plain switch reads each list once; a re-add or the Retry reads afresh', async () => {
  const clock = fakeClock();
  resetRoomApprovalsReads(clock);
  const socket = catchUpSocket();
  const marks = watchRoomApprovalsCatchUp(socket, 'live', 'me');
  noteRoomApprovalEventsReady(clock.now());
  await clock.advance(10);
  // A plain switch: the join's catch-up joins this switch's own read, which went out after readiness.
  const plain = room('live-plain');
  const switched = await switchWithCatchUp(clock, plain, () => undefined, () => marks.mark([plain]), ['card'], ['card']);
  assert.equal(switched.sent, 1, 'one read per list on a switch');
  assert.deepEqual(switched.got, [['card'], ['card']]);
  // Someone else's re-add, or one to another conversation, changes nothing here.
  const other = room('live-other');
  const unrelated = await switchWithCatchUp(clock, other, () => {
    socket.emit('space:member_joined', { space_id: 'live', user_id: 'someone-else' });
    socket.emit('space:member_joined', { space_id: 'elsewhere', user_id: 'me' });
  }, () => marks.mark([other]), ['card'], ['card']);
  assert.equal(unrelated.sent, 1);
  // The viewer added to this conversation again on a live socket: a read sent before that never answers its catch-up.
  const readded = room('live-readded');
  const afterAdd = await switchWithCatchUp(clock, readded, () => {
    socket.emit('space:member_joined', { space_id: 'live', user_id: 'me' });
  }, () => marks.mark([readded]), [], ['card']);
  assert.equal(afterAdd.sent, 2, 'a re-add forces a fresh read');
  assert.deepEqual(afterAdd.got, [['card'], ['card']]);
  // The catch-up's Retry.
  const retried = room('live-retry');
  const onRetry = await switchWithCatchUp(clock, retried, () => marks.force(), () => marks.mark([retried]), [], ['card']);
  assert.equal(onRetry.sent, 2, 'the Retry forces a fresh read');
  // Each force is used once: the next plain switch reads once again.
  const next = room('live-next');
  assert.equal((await switchWithCatchUp(clock, next, () => undefined, () => marks.mark([next]), ['card'], ['card'])).sent, 1);
  marks.dispose();
  assert.equal(socket.listening('space:member_joined'), 0, 'and it lets go of its listener');
  resetRoomApprovalsReads(clock);
});

test('Q06 (round 4): the catch-up marks through watchRoomApprovalsCatchUp, and the socket stamps readiness at presence:init, not at connect', () => {
  const chat = source('components/space-chat.tsx');
  const effect = chat.slice(chat.indexOf('const approvalsCatchUp = watchRoomApprovalsCatchUp('), chat.indexOf('}, [spaceId, sessionCacheScope, user?.id', chat.indexOf('const approvalsCatchUp = watchRoomApprovalsCatchUp(')));
  assert.match(effect, /^const approvalsCatchUp = watchRoomApprovalsCatchUp\(socket, spaceId, user\?\.id\);/);
  const catchUp = effect.slice(effect.indexOf('const catchUp = async'), effect.indexOf('const catchUpWatch'));
  assert.match(catchUp, /approvalsCatchUp\.mark\(approvalKeys\);\s*for \(const key of approvalKeys\) void swrMutate\(key\)/);
  assert.doesNotMatch(catchUp, /markRoomApprovalsStale(AfterOutage)?\(/, 'every catch-up mark goes through the one helper');
  assert.match(effect, /const retryCatchUp = \(\) => \{\s*approvalsCatchUp\.force\(\);\s*return catchUpWatch\.retry\(\);\s*\};\s*catchUpRetryRef\.current = retryCatchUp;/);
  assert.match(effect, /approvalsCatchUp\.dispose\(\);/);
  const socket = source('lib/socket.ts');
  const on = (event: string) => {
    const at = socket.indexOf(`createdSocket.on('${event}'`);
    return socket.slice(at, socket.indexOf('\n  });', at));
  };
  assert.match(on('connect'), /noteRoomApprovalEventsDown\(\);[\s\S]*notifyConnectionChange\(true\)/, 'CONNECT is not readiness');
  assert.doesNotMatch(on('connect'), /noteRoomApprovalEventsReady/);
  assert.match(on('presence:init'), /noteRoomApprovalEventsReady\(\);/);
  assert.match(on('disconnect'), /noteRoomApprovalEventsDown\(\);/);
  const logout = socket.slice(socket.indexOf('export function disconnectSocket'));
  assert.match(logout, /noteRoomApprovalEventsDown\(\);/);
});

test('Q06 (round 4): a re-read whose 750 ms timer fires after the watchdog, in a tab shown again, reads once on return and not again', async () => {
  const clock = fakeClock();
  resetRoomApprovalsReads(clock);
  const lists = [room('watchdog-hidden'), '/api/agent/actions/settled-by-space?space_id=watchdog-hidden'];
  const calls: Array<[string, number]> = [];
  const timers = { set: clock.set, clear: clock.clear };
  const event = () => {
    for (const key of lists) scheduleRoomPendingApprovalsRefresh(key, () => readRoomApprovals(key, async () => { calls.push([key, clock.now()]); return key; }, clock), timers);
  };
  clock.hide();
  event();
  await clock.advance(1_000);
  event();
  // 30,750 ms: the watchdog lets the room go while its read still waits for the tab; the queued re-read is due at 31,500.
  await clock.advance(29_750);
  assert.equal(calls.length, 0, 'nothing read while hidden');
  // 31,000 ms: shown. One read per list.
  await clock.advance(250);
  await clock.show();
  assert.deepEqual(calls.map(([key, at]) => `${key}@${at}`).sort(), lists.map((key) => `${key}@31000`).sort());
  // 31,500 ms: that re-read finds both events covered and reads nothing.
  await clock.advance(500);
  await clock.advance(60_000);
  assert.equal(calls.length, 2, 'none at 31,500 ms, nor after');
  assert.equal(clock.pendingTimers(), 0);
  resetRoomApprovalsReads(clock);
});

for (const [when, expected] of [[2_300, 2], [2_600, 3]] as const) {
  test(`Q06 (round 4): through the scheduler, an event at ${when} ms after a 429 at 0 ${expected === 2 ? 'is covered by the retry at 2,500 ms: no read at 3,050 ms' : 'arrives after the retry went out: one more read'}; the card stays`, async () => {
    const clock = fakeClock();
    resetRoomApprovalsReads(clock);
    const key = room(`retry-covers-${when}`);
    const reads = heldReads<readonly string[]>();
    const shown: Array<readonly string[]> = [];
    const failed: unknown[] = [];
    const timers = { set: clock.set, clear: clock.clear };
    // 0 ms: the room's read is refused, Retry-After 2: its one quiet retry is due at 2,500 ms (with the spread).
    const poll = readRoomApprovals(key, reads.read, clock);
    poll.then((list) => { shown.push(list); }, (error) => { failed.push(error); });
    await clock.advance(0);
    reads.refuse(0, limited('2'));
    await clock.advance(0);
    const event = () => scheduleRoomPendingApprovalsRefresh(key, () => readRoomApprovals(key, reads.read, clock).then((list) => { shown.push(list); }, (error) => { failed.push(error); }), timers);
    if (when < 2_500) {
      await clock.advance(when);
      event();
      await clock.advance(2_500 - when);
      assert.equal(reads.sent(), 2, 'the retry, which covers the event before it');
      reads.answer(1, ['card']);
      await clock.advance(0);
    } else {
      await clock.advance(2_500);
      assert.equal(reads.sent(), 2);
      await clock.advance(when - 2_500);
      event();
      await clock.advance(100);
      reads.answer(1, ['card']);
      await clock.advance(0);
    }
    // The event's re-read is due 750 ms after it.
    await clock.advance(when + ROOM_PENDING_APPROVALS_EVENT_DELAY_MS - clock.now());
    assert.equal(reads.sent(), expected);
    if (expected === 3) {
      reads.answer(2, ['card']);
      await clock.advance(0);
    }
    await clock.advance(60_000);
    assert.equal(reads.sent(), expected, `${expected} requests in all`);
    assert.deepEqual(failed, [], 'no "Could not load approvals."');
    assert.ok(shown.length > 0 && shown.every((list) => list.length === 1 && list[0] === 'card'), 'the card stays');
    resetRoomApprovalsReads(clock);
  });
}

test('Q06 (round 2): a decision marks the list stale, so a read already out is followed, not joined', async () => {
  const clock = fakeClock();
  resetRoomApprovalsReads(clock);
  const key = room('decided');
  const reads = heldReads<string>();
  const first = readRoomApprovals(key, reads.read, clock);
  await clock.advance(0);
  // Not stale: an ask joins the read out (a focus, the thread panel).
  assert.equal(readRoomApprovals(key, reads.read, clock), first);
  // The person decides; the room re-reads (space-chat refreshApprovals marks the lists first).
  markRoomApprovalsStale(key);
  const fresh = readRoomApprovals(key, reads.read, clock);
  assert.notEqual(fresh, first);
  assert.equal(readRoomApprovals(key, reads.read, clock), fresh, 'asks meanwhile join the read that follows');
  reads.answer(0, 'before the decision');
  await clock.advance(0);
  reads.answer(1, 'after the decision');
  await clock.advance(0);
  assert.equal(await first, 'after the decision');
  assert.equal(await fresh, 'after the decision');
  assert.equal(reads.sent(), 2);
  // Keys that are not room lists are left alone.
  markRoomApprovalsStale('/api/agent/actions/pending');
  resetRoomApprovalsReads(clock);
});

test('Q06 (round 2): a read replaced by a newer one settles with the newer answer: no error, no empty flash, SWR\'s retry kept', async () => {
  const clock = fakeClock();
  resetRoomApprovalsReads(clock);
  const key = room('first-open');
  const reads = heldReads<Record<string, string[]>>();
  let failed: unknown = null;
  // The room's first open: SWR's read goes out; nothing is shown yet.
  const opening = readRoomApprovals(key, reads.read, clock);
  opening.catch((error) => { failed = error; });
  await clock.advance(0);
  // A retry SWR has waiting for the key (an earlier failure) must survive.
  roomApprovalsErrorRetry(limited('3') as Error, key, { isVisible: () => true }, () => undefined, { retryCount: 1, dedupe: true }, clock);
  const retriesBefore = clock.pendingTimers();
  // An event replaces the read: the newer one follows it.
  markRoomApprovalsStale(key);
  const replacing = readRoomApprovals(key, reads.read, clock);
  reads.answer(0, {});
  await clock.advance(0);
  assert.equal(failed, null, 'the first open never saw an aborted read (SWR would cache it as "loaded, nothing waiting")');
  reads.answer(1, { m1: ['card'] });
  await clock.advance(0);
  assert.deepEqual(await opening, { m1: ['card'] }, 'the first open shows the newer answer');
  assert.deepEqual(await replacing, { m1: ['card'] });
  assert.equal(clock.pendingTimers(), retriesBefore, 'SWR\'s waiting retry was not cleared by an aborted read');
  resetRoomApprovalsReads(clock);
});

test('Q06 (round 2): without AbortSignal.any a room read still cancels and times out, and lets go of every listener', async (t) => {
  const any = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
  Object.defineProperty(AbortSignal, 'any', { configurable: true, value: undefined });
  t.after(() => { if (any) Object.defineProperty(AbortSignal, 'any', any); });
  for (const outcome of ['success', 'failure', 'cancel', 'timeout'] as const) {
    const cancel = new AbortController();
    const timeout = new AbortController();
    const timeoutMock = t.mock.method(AbortSignal, 'timeout', () => timeout.signal);
    const fetchMock = t.mock.method(api, 'fetch', (_url: string, init: RequestInit) => {
      assert.equal(getEventListeners(cancel.signal, 'abort').length, 1, `${outcome}: joined to the cancel`);
      assert.equal(getEventListeners(timeout.signal, 'abort').length, 1, `${outcome}: joined to the timeout`);
      if (outcome === 'success') return Promise.resolve(new Response('[{"id":"a1"}]', { status: 200 }));
      if (outcome === 'failure') return Promise.resolve(new Response('{"error":"slow down"}', { status: 429, headers: { 'Retry-After': '2' } }));
      return new Promise<Response>((_resolve, reject) => { init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true }); });
    });
    const request = roomPendingApprovalsRequest(room('old-browser'), 1_000, cancel.signal);
    if (outcome === 'cancel') cancel.abort(new Error('cancel'));
    if (outcome === 'timeout') timeout.abort(new Error('timeout'));
    if (outcome === 'success') assert.deepEqual(await (await request).json(), [{ id: 'a1' }]);
    else if (outcome === 'failure') {
      const response = await request;
      assert.equal(response.status, 429);
      assert.equal(response.headers.get('Retry-After'), '2');
    } else await assert.rejects(request, { message: outcome });
    assert.equal(getEventListeners(cancel.signal, 'abort').length, 0, `${outcome}: the cancel's listener removed`);
    assert.equal(getEventListeners(timeout.signal, 'abort').length, 0, `${outcome}: the timeout's listener removed`);
    fetchMock.mock.restore();
    timeoutMock.mock.restore();
  }
  // The fallback is the one every request uses (lib/api.ts), not a copy.
  const hook = source('hooks/use-room-pending-approvals-refresh.ts');
  assert.match(hook, /import \{ requestSignal \} from '@\/lib\/request-signal';/);
  assert.match(source('lib/api.ts'), /import \{ requestSignal \} from '\.\/request-signal';/, 'the API client uses the same one');
  assert.doesNotMatch(hook, /AbortSignal\.any\(/, 'no call of its own');
});

test('Q06 (round 2): in a hidden tab no read runs, fresh or after a wait; events coalesce, and on return each room list is read once', async () => {
  const clock = fakeClock();
  resetRoomApprovalsReads(clock);
  const pending = room('hidden');
  const settled = '/api/agent/actions/settled-by-space?space_id=hidden';
  const calls: string[] = [];
  const reader = (key: string, answer: string) => () => { calls.push(key); return Promise.resolve(answer); };
  // A 429 a while ago started a cooldown, which has long passed.
  const refused = readRoomApprovals(pending, () => { calls.push('refused'); return Promise.reject(limited('2')); }, clock);
  refused.catch(() => undefined);
  await clock.advance(0);
  await clock.advance(10_000);
  calls.length = 0;
  assert.equal(await refused.then(() => 'read', () => 'failed'), 'failed');
  // The tab is hidden; approval events keep arriving, past any cooldown.
  clock.hide();
  const asked: Promise<string>[] = [];
  for (let n = 0; n < 3; n++) {
    markRoomApprovalsStale(pending);
    markRoomApprovalsStale(settled);
    asked.push(readRoomApprovals(pending, reader(pending, `pending ${n}`), clock), readRoomApprovals(settled, reader(settled, `settled ${n}`), clock));
    await clock.advance(20_000);
  }
  assert.deepEqual(calls, [], 'nothing read while nobody can see the tab');
  // Shown again: one read of each list, and every ask gets it.
  await clock.show();
  assert.deepEqual(calls.sort(), [pending, settled].sort());
  assert.deepEqual(await Promise.all(asked), ['pending 0', 'settled 0', 'pending 0', 'settled 0', 'pending 0', 'settled 0']);
  assert.equal(clock.pendingWatchers(), 0);
  resetRoomApprovalsReads(clock);
});

test('Q06 (round 2): a room let go leaves no timer and no listener: not a Retry-After wait, not a hidden-tab wait, not a finished read', async () => {
  const clock = fakeClock();
  resetRoomApprovalsReads(clock);
  const { signals } = await watchingAbortListeners(async () => {
    // A finished read lets go of its listener at once.
    const done = room('done');
    const leaveDone = watchRoomApprovals(done, clock);
    assert.equal(await readRoomApprovals(done, async () => 'ok', clock), 'ok');
    leaveDone();
    await clock.advance(0);
    // A room refused (its quiet retry waiting a minute), and another waiting out that cooldown.
    const [scout, forge] = [room('scout-wait'), room('forge-wait')];
    const leaveScout = watchRoomApprovals(scout, clock);
    const leaveForge = watchRoomApprovals(forge, clock);
    readRoomApprovals(scout, () => Promise.reject(limited('60')), clock).catch(() => undefined);
    await clock.advance(0);
    readRoomApprovals(forge, async () => 'never', clock).catch(() => undefined);
    await clock.advance(0);
    assert.equal(clock.pendingTimers(), 2, 'the quiet retry and the cooldown wait');
    leaveScout();
    leaveForge();
    await clock.advance(0); // the 0 ms leave: a view that came straight back would have kept the reads
    assert.equal(clock.pendingTimers(), 0, 'every wait\'s timer cleared at once, not left to run out the minute');
    // A read waiting for a hidden tab.
    resetRoomApprovalsReads(clock);
    clock.hide();
    const jonah = room('jonah-hidden');
    const leaveJonah = watchRoomApprovals(jonah, clock);
    readRoomApprovals(jonah, async () => 'never', clock).catch(() => undefined);
    await clock.advance(0);
    assert.equal(clock.pendingWatchers(), 1);
    leaveJonah();
    await clock.advance(0);
    assert.equal(clock.pendingWatchers(), 0, 'its visibility listener removed');
    assert.equal(clock.pendingTimers(), 0);
    // An approval event in the hidden tab: the scheduler's re-read waits for the tab, with its watchdog set.
    const eventRoom = room('event-hidden');
    const leaveEvent = watchRoomApprovals(eventRoom, clock);
    scheduleRoomPendingApprovalsRefresh(eventRoom, () => readRoomApprovals(eventRoom, async () => 'never', clock), { set: clock.set, clear: clock.clear });
    await clock.advance(ROOM_PENDING_APPROVALS_EVENT_DELAY_MS);
    assert.equal(clock.pendingTimers(), 1, 'the scheduler\'s watchdog');
    assert.equal(clock.pendingWatchers(), 1);
    leaveEvent();
    await clock.advance(0);
    assert.equal(clock.pendingTimers(), 0, 'the watchdog cleared with the cancelled re-read, not left to fire at 30 s');
    assert.equal(clock.pendingWatchers(), 0);
    await clock.show();
  });
  assert.ok(signals.size >= 3, `the reads' signals were listened on (${signals.size})`);
  assert.equal(abortListeners(signals), 0, 'and no abort listener is left on any of them');
  resetRoomApprovalsReads(clock);
});

test('Q06 (round 2): the page\'s own visibility wait removes its listener when it ends or is cancelled', async () => {
  // The default clock in a page: a hidden read listens for visibilitychange and stops listening after.
  const listeners = new Set<() => void>();
  let state: 'hidden' | 'visible' = 'hidden';
  const fakeDocument = {
    get visibilityState() { return state; },
    addEventListener: (_type: string, run: () => void) => { listeners.add(run); },
    removeEventListener: (_type: string, run: () => void) => { listeners.delete(run); },
  };
  const realDocument = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = fakeDocument;
  try {
    resetRoomApprovalsReads();
    const key = room('page-hidden');
    let calls = 0;
    const read = readRoomApprovals(key, async () => { calls += 1; return 'shown'; });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(calls, 0);
    assert.equal(listeners.size, 1);
    state = 'visible';
    [...listeners].forEach((run) => run());
    assert.equal(await read, 'shown');
    assert.equal(listeners.size, 0, 'removed once shown');
    // Cancelled while hidden: removed too.
    state = 'hidden';
    const leave = watchRoomApprovals(key);
    readRoomApprovals(key, async () => 'never').catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(listeners.size, 1);
    leave();
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(listeners.size, 0, 'removed on cancel');
  } finally {
    (globalThis as { document?: unknown }).document = realDocument;
    resetRoomApprovalsReads();
  }
});

// ───── N01: a human is never labelled an agent ─────

test('N01: with the email hidden a human shows their role or nothing, never "Agent employee"; an agent keeps its label', () => {
  for (const role of ['owner', 'admin', 'member', 'guest']) {
    const line = memberIdentityLine({ email: null, kind: 'human', role });
    assert.equal(line, role[0]!.toUpperCase() + role.slice(1));
    assert.notEqual(line, 'Agent employee');
  }
  assert.equal(memberIdentityLine({ email: '', kind: 'human', role: '' }), '');
  assert.equal(memberIdentityLine({ email: null, kind: 'human', role: 'something-new' }), '');
  assert.equal(memberIdentityLine({ email: 'kai@example.test', kind: 'human', role: 'admin' }), 'kai@example.test');
  assert.equal(memberIdentityLine({ email: null, kind: 'agent', role: 'member' }), 'Agent employee');
  const people = source('app/(app)/settings/members/page.tsx');
  assert.ok(people.includes('{memberIdentityLine(detail.member)}'));
  assert.ok(!people.includes("detail.member.email || 'Agent employee'"), 'the old fallback is gone');
});

// ───── N02 and N03: the words ─────

test('N02: Knowledge → Pages says "1 link" and "2 links"', () => {
  assert.equal(linkCountLabel(1), '1 link');
  assert.equal(linkCountLabel(2), '2 links');
  assert.equal(linkCountLabel(12), '12 links');
  const knowledge = source('app/(app)/knowledge/page.tsx');
  assert.ok(knowledge.includes('{linkCountLabel(entry.link_count)}'));
  assert.doesNotMatch(knowledge, /\{entry\.link_count\} links/);
});

test('N03: People detail calls the metric "Knowledge pages", as the navigation does', () => {
  const people = source('app/(app)/settings/members/page.tsx');
  assert.ok(people.includes('label="Knowledge pages"'));
  assert.ok(!people.includes('Wiki pages'));
});

test('N03 (round 2): the Teams settings page says "Knowledge pages" too', () => {
  const teams = source('app/(app)/settings/teams/page.tsx');
  assert.ok(teams.includes('label="Knowledge pages"'));
  assert.ok(!teams.includes('Wiki pages'));
});

// ───── N04: every spinner stands still under reduced motion ─────

/** Every source file of the app, tests aside. */
function appFiles(dir = SRC): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'ui-tests' || name === 'node_modules' ? [] : appFiles(path);
    return /\.(tsx?|css)$/.test(name) && !/\.test\./.test(name) ? [path] : [];
  });
}

test('N04: under reduced motion every spinner is a still icon: .animate-spin and the busy ring both stop', () => {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const reduced = [...plain.matchAll(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/g)].map((m) => m[1]!).join('\n');
  assert.match(reduced, /\.animate-spin \{ animation: none; \}/, 'the spin utility stops');
  assert.match(reduced, /\[aria-busy="true"\]::before \{ animation: none; \}/, 'the busy ring stops');
  // The rule is unlayered, so it wins over Tailwind's utilities layer.
  const spinRule = plain.indexOf('.animate-spin { animation: none; }');
  const before = plain.slice(0, spinRule);
  const depth = (before.match(/\{/g) ?? []).length - (before.match(/\}/g) ?? []).length;
  assert.equal(depth, 1, 'inside its @media only, not inside an @layer');
  // The only turning keyframe is the busy ring's, and only the busy-ring selectors use it.
  const turning = [...plain.matchAll(/@keyframes ([\w-]+) \{[^}]*rotate/g)].map((m) => m[1]);
  assert.deepEqual(turning, ['deft-busy']);
  // Every spinner in the app is one of the two: an `animate-spin` class (stopped above) or a busy ring. None turns by
  // an inline animation, an arbitrary animate-[…spin…] class or its own keyframes, which the rule would not reach.
  const spinners: string[] = [];
  for (const file of appFiles()) {
    const text = readFileSync(file, 'utf8');
    if (/\.css$/.test(file)) continue;
    assert.doesNotMatch(text, /animate-\[[^\]]*(spin|rotate)/, file);
    assert.doesNotMatch(text, /animation(Name)?\s*:\s*['"`][^'"`]*(spin|rotate|deft-busy)/, file);
    for (const [at, line] of text.split('\n').entries()) if (/\banimate-spin\b/.test(line)) spinners.push(`${file.slice(SRC.length)}:${at + 1}`);
  }
  assert.ok(spinners.length > 50, `${spinners.length} spinners found`);
});

test('N04 (round 2): a page that is only a spinner while it loads says so in words, and is marked busy', () => {
  for (const [file, words] of [
    ['app/(app)/dashboard/page.tsx', 'Loading Home…'],
    ['app/(app)/settings/ai/page.tsx', 'Loading AI settings…'],
    ['app/(app)/settings/library/page.tsx', 'Loading skills…'],
    ['app/(app)/settings/library/page.tsx', 'Loading templates…'],
  ] as const) {
    const text = source(file);
    const at = text.indexOf(words);
    assert.ok(at > 0, `${file}: "${words}"`);
    const block = text.slice(text.lastIndexOf('<div role="status" aria-busy="true"', at), at);
    assert.ok(block.length > 0 && block.length < 400, `${file}: "${words}" sits in a busy status`);
    assert.match(block, /<Loader2 size=\{20\} aria-hidden="true" className="animate-spin/, `${file}: beside its (still) spinner`);
  }
  // Calendar's Sync now: disabled is not enough to see; the label changes and the button is marked busy.
  const calendar = source('app/(app)/settings/calendar/page.tsx');
  assert.match(calendar, /disabled=\{syncing\}\s+aria-busy=\{syncing\}/);
  assert.ok(calendar.includes("{syncing ? 'Syncing…' : 'Sync now'}"));
});

test('N04: the Knowledge loading spinner keeps its status words while it stands still', () => {
  const knowledge = source('app/(app)/knowledge/page.tsx');
  const spinner = knowledge.slice(knowledge.indexOf('const spinner = (label: string) => ('), knowledge.indexOf('const spinner = (label: string) => (') + 300);
  assert.match(spinner, /role="status" aria-label=\{label\}/);
  assert.match(spinner, /<Loader2 [^>]*className="animate-spin"/);
});

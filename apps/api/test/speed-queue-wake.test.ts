// Job queue wake-up (pure part): the worker wakes on the queue's LISTEN
// channel and at the one next moment its empty claims report per queue, with
// a fixed 10 s fallback poll, instead of polling every queue every second. No
// database: a fake table, a fake database clock, a fake listen connection, a
// fake claim (which reports like dequeueJob) and fake timers drive every case.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  QUEUE_WAKE_CHANNEL,
  QueuePollDispatcher,
  QueueWaker,
  parseQueueWakePayload,
  reportQueueNext,
  resolveQueueWakeConfig,
  type QueueWakeListenClient,
  type QueueWakeTimers,
} from '../src/lib/queue-wake.js';
import {
  APP_DATABASE_POOL_BUDGET,
  APP_DATABASE_POOL_MAX_CONNECTIONS,
  QUEUE_WAKE_LISTENER_CONNECTIONS,
} from '../src/lib/app-database-pool-budget.js';

const QUEUES = ['agent-jobs', 'scheduled-jobs'] as const;
/** The database clock runs this far ahead of the timer clock. */
const DB_AHEAD_MS = 1_700_000_000_000;

/** Fake clock: timers fire only when the test advances time. */
function fakeTimers() {
  let now = 0;
  let nextId = 1;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const timers: QueueWakeTimers = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      pending.set(id, { at: now + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout: (handle) => { pending.delete(handle as number); },
  };
  async function advance(ms: number): Promise<void> {
    const until = now + ms;
    for (;;) {
      let first: [number, { at: number; fn: () => void }] | undefined;
      for (const entry of pending) if (entry[1].at <= until && (!first || entry[1].at < first[1].at)) first = entry;
      if (!first) break;
      pending.delete(first[0]);
      now = first[1].at;
      first[1].fn();
      await flush();
    }
    now = until;
    await flush();
  }
  return { timers, advance, pendingCount: () => pending.size, now: () => now };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

/**
 * A fake job table and database clock shared by every connection of a test.
 * `run` rows are pending run times, `lease` rows are running lease ends; a
 * claim that finds nothing reports what dequeueJob's statement computes:
 * min(now + 10 s, nearest future run time, nearest future lease end).
 */
function makeWorld() {
  const clock = fakeTimers();
  const table: Array<{ queue: string; due: number; kind: 'run' | 'lease'; id?: string }> = [];
  const dbNow = () => DB_AHEAD_MS + clock.now();
  /** Run time `ms` from now on the database clock. */
  const inMs = (ms: number) => dbNow() + ms;
  const nextFor = (queue: string) => {
    const now = dbNow();
    let next = now + 10_000;
    for (const row of table) if (row.queue === queue && row.due > now && row.due < next) next = row.due;
    return next;
  };
  return { clock, table, dbNow, inMs, nextFor };
}
type World = ReturnType<typeof makeWorld>;

type FakeClient = QueueWakeListenClient & {
  queries: Array<{ text: string; values?: unknown[] }>;
  released: Array<Error | true>;
  /** Deliver a notice for a moment (database epoch ms). */
  notifyAt(queue: string, dueMs: number, channel?: string): void;
  notifyRaw(payload: string, channel?: string): void;
  lose(error?: Error): void;
};

function fakeClient(world: World, opts?: { failListen?: boolean }): FakeClient {
  void world;
  let onNotification: ((payload: string | undefined, channel: string) => void) | undefined;
  let onLost: ((error?: Error) => void) | undefined;
  const client: FakeClient = {
    queries: [],
    released: [],
    async query(text, values) {
      client.queries.push({ text, values });
      if (text.startsWith('LISTEN') && opts?.failListen) throw new Error('listen failed');
      return { rows: [] };
    },
    onNotification(listener) { onNotification = listener; },
    onLost(listener) { onLost = listener; },
    release(reason) { client.released.push(reason); },
    notifyAt(queue, dueMs, channel = QUEUE_WAKE_CHANNEL) { onNotification?.(`${queue}:${dueMs}`, channel); },
    notifyRaw(payload, channel = QUEUE_WAKE_CHANNEL) { onNotification?.(payload, channel); },
    lose(error) { onLost?.(error); },
  };
  return client;
}

function harness(world: World, options?: {
  clients?: Array<FakeClient | Error | Promise<FakeClient>>;
  fallbackMs?: number;
  disconnectedPollMs?: number;
  /** A poll request throws (the dispatch itself fails) while this says so. */
  throwPoll?: (queue: string, reason: string) => boolean;
  /** Claims report nothing (a poll that stopped at capacity, or failed). */
  silent?: boolean;
}) {
  const { clock } = world;
  const polls: Array<{ queue: string; at: number; reason: string }> = [];
  const clients = [...(options?.clients ?? [fakeClient(world)])];
  /** While set, claim reports wait here (a poll still in flight). */
  const heldReports: Array<() => void> = [];
  let holdReports = false;
  let connects = 0;
  const waker = new QueueWaker({
    queues: QUEUES,
    connect: async () => {
      connects += 1;
      const next = clients.shift() ?? fakeClient(world);
      if (next instanceof Error) throw next;
      return next;
    },
    poll: (queue, reason) => {
      polls.push({ queue, at: clock.now(), reason });
      if (options?.throwPoll?.(queue, reason)) throw new Error('dispatch failed');
      if (options?.silent) return;
      // The claim runs later (fire and forget): its empty result reports the
      // queue's nearest moment from the table as it is when the claim runs.
      const claim = () => reportQueueNext(queue, world.nextFor(queue), world.dbNow());
      if (holdReports) heldReports.push(claim);
      else void Promise.resolve().then(claim);
    },
    fallbackMs: options?.fallbackMs ?? 10_000,
    disconnectedPollMs: options?.disconnectedPollMs ?? 1_000,
    reconnectMinMs: 1_000,
    reconnectMaxMs: 8_000,
    deadlineSlackMs: 15,
    deadlineResolutionMs: 50,
    timers: clock.timers,
  });
  return {
    waker, clock, polls, connects: () => connects, heldReports,
    holdReports: (on: boolean) => { holdReports = on; },
  };
}

const pollsOf = (polls: Array<{ queue: string; reason: string }>, queue: string, reason?: string) =>
  polls.filter((poll) => poll.queue === queue && (!reason || poll.reason === reason)).length;
const pollTimes = (polls: Array<{ queue: string; reason: string; at: number }>, queue: string, reason: string) =>
  polls.filter((poll) => poll.queue === queue && poll.reason === reason).map((poll) => poll.at);
const deadlinePollTimes = (polls: Array<{ queue: string; reason: string; at: number }>, queue: string) =>
  pollTimes(polls, queue, 'deadline');

test('payloads carry the queue (which may contain a colon) and an epoch moment in ms', () => {
  assert.deepEqual(parseQueueWakePayload('agent-jobs:1700000000123'), { queue: 'agent-jobs', dueMs: 1_700_000_000_123 });
  assert.deepEqual(parseQueueWakePayload('queue-reliability:abc:1500'), { queue: 'queue-reliability:abc', dueMs: 1500 });
  assert.equal(parseQueueWakePayload(undefined), null);
  assert.equal(parseQueueWakePayload('agent-jobs'), null);
  assert.equal(parseQueueWakePayload(':10'), null);
  assert.equal(parseQueueWakePayload('agent-jobs:-1'), null);
  assert.equal(parseQueueWakePayload('agent-jobs:soon'), null);
});

test('payloads of a reply lease carry its job id; a lease end of 0 is a release', () => {
  assert.deepEqual(parseQueueWakePayload('agent-jobs:1700000000123@5d3c-11ef'),
    { queue: 'agent-jobs', dueMs: 1_700_000_000_123, leaseId: '5d3c-11ef' });
  assert.deepEqual(parseQueueWakePayload('queue-reliability:abc:0@job-1'), { queue: 'queue-reliability:abc', dueMs: 0, leaseId: 'job-1' });
  assert.equal(parseQueueWakePayload('agent-jobs:12@'), null);
  assert.equal(parseQueueWakePayload('agent-jobs:@job-1'), null);
  assert.equal(parseQueueWakePayload('agent-jobs:12@a@b'), null);
  assert.equal(parseQueueWakePayload('agent-jobs:12@a:b'), null);
  assert.equal('leaseId' in parseQueueWakePayload('agent-jobs:12')!, false, 'a run time has no lease id');
});

test('config: wake is on by default with a 10 s fallback, 1 s while disconnected', () => {
  assert.deepEqual(resolveQueueWakeConfig({}), { enabled: true, fallbackMs: 10_000, disconnectedPollMs: 1_000 });
});

test('config: an explicit poll interval is kept as the fallback in every state', () => {
  assert.deepEqual(resolveQueueWakeConfig({ DEFT_WORKER_POLL_INTERVAL_MS: '250' }),
    { enabled: true, fallbackMs: 250, disconnectedPollMs: 250 });
  assert.deepEqual(resolveQueueWakeConfig({ DEFT_WORKER_POLL_INTERVAL_MS: '5000' }),
    { enabled: true, fallbackMs: 5_000, disconnectedPollMs: 5_000 });
});

test('config: DEFT_WORKER_QUEUE_WAKE=off turns the listener off (fixed polling as before)', () => {
  for (const value of ['off', 'OFF', '0', 'false', 'no']) {
    assert.equal(resolveQueueWakeConfig({ DEFT_WORKER_QUEUE_WAKE: value }).enabled, false, value);
  }
  assert.equal(resolveQueueWakeConfig({ DEFT_WORKER_QUEUE_WAKE: 'on' }).enabled, true);
});

test('config: the fallback stays under the 15 s worker heartbeat and above zero', () => {
  assert.equal(resolveQueueWakeConfig({ DEFT_WORKER_FALLBACK_POLL_MS: '60000' }).fallbackMs, 12_000);
  assert.equal(resolveQueueWakeConfig({ DEFT_WORKER_FALLBACK_POLL_MS: '3000' }).fallbackMs, 3_000);
  assert.equal(resolveQueueWakeConfig({ DEFT_WORKER_FALLBACK_POLL_MS: 'nope' }).fallbackMs, 10_000);
  assert.equal(resolveQueueWakeConfig({ DEFT_WORKER_FALLBACK_POLL_MS: '0' }).fallbackMs, 10_000);
});

test('pool budget: the LISTEN connection is one of the ordinary pool, totals unchanged', () => {
  assert.equal(APP_DATABASE_POOL_MAX_CONNECTIONS, 18, 'no added pool capacity');
  assert.equal(APP_DATABASE_POOL_BUDGET.ordinary, 4, 'the ordinary pool is not grown for the listener');
  assert.deepEqual(QUEUE_WAKE_LISTENER_CONNECTIONS, { pool: 'ordinary', connections: 1 });
  assert.ok(APP_DATABASE_POOL_BUDGET.ordinary - QUEUE_WAKE_LISTENER_CONNECTIONS.connections >= 3,
    'three ordinary connections stay free for queries');
});


// ─── The waker: one next check per queue, only ever brought earlier; a fixed
// fallback; the 1 s loop while not listening. ───

test('start polls every queue at once, LISTENs, then polls again; the listener sends nothing else', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start();
  assert.equal(pollsOf(polls, 'agent-jobs', 'start'), 1);
  assert.equal(pollsOf(polls, 'scheduled-jobs', 'start'), 1);
  await flush();
  assert.equal(waker.state, 'listening');
  assert.deepEqual(client.queries.map((q) => q.text), [`LISTEN ${QUEUE_WAKE_CHANNEL}`], 'no read of its own: the claims report');
  assert.equal(pollsOf(polls, 'agent-jobs', 'listen'), 1, 'work committed before LISTEN is claimed');
  assert.equal(pollsOf(polls, 'scheduled-jobs', 'listen'), 1);
  await clock.advance(60_000);
  assert.deepEqual(client.queries.map((q) => q.text), [`LISTEN ${QUEUE_WAKE_CHANNEL}`]);
  await waker.stop();
});

test('a due notice polls only its own queue, at once', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  client.notifyAt('agent-jobs', world.dbNow() - 5);
  assert.deepEqual(polls.map((poll) => [poll.queue, poll.reason]), [['agent-jobs', 'notify']]);
  client.notifyAt('other-queue', world.dbNow());
  client.notifyAt('agent-jobs', world.dbNow(), 'some_other_channel');
  client.notifyRaw('garbage');
  assert.equal(polls.length, 1, 'foreign queues, channels and bad payloads are ignored');
  await waker.stop();
});

test('REGRESSION 1: a job due 1 s after its write, committed 2 s later, is polled at once on delivery', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  const runAt = world.inMs(1_000); // written now, its transaction commits at 2 s
  await clock.advance(2_000);
  client.notifyAt('agent-jobs', runAt);
  assert.deepEqual(polls.map((poll) => [poll.queue, poll.reason, poll.at]), [['agent-jobs', 'notify', 2_000]]);
  await waker.stop();
});

test('REGRESSION 1: the clock offset comes from each claim report, so a database clock far ahead changes nothing', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  client.notifyAt('agent-jobs', world.inMs(5_000));
  assert.equal(polls.length, 0, 'a future run time is not polled early');
  await clock.advance(4_999);
  assert.equal(pollsOf(polls, 'agent-jobs', 'deadline'), 0, 'never early');
  await clock.advance(101);
  assert.deepEqual(deadlinePollTimes(polls, 'agent-jobs'), [5_050], '5 000 + 15 slack, rounded up to 50');
  await waker.stop();
});

test('a notice before any claim report (no clock offset yet) polls at once; the claim reports the moment', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock, holdReports, heldReports } = harness(world, { clients: [client] });
  holdReports(true); // the start and listen claims have not answered yet
  waker.start(); await flush(); polls.length = 0;
  world.table.push({ queue: 'agent-jobs', due: world.inMs(3_000), kind: 'run' });
  client.notifyAt('agent-jobs', world.inMs(3_000));
  assert.deepEqual(polls.map((poll) => [poll.queue, poll.reason]), [['agent-jobs', 'notify']], 'no offset: poll, never guess');
  holdReports(false);
  for (const report of heldReports.splice(0)) report();
  await clock.advance(3_100);
  assert.deepEqual(deadlinePollTimes(polls, 'agent-jobs'), [3_050], 'the reported run time is checked once, not early');
  await waker.stop();
});

test('one next check per queue: notices and reports only bring it earlier, never later', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  client.notifyAt('agent-jobs', world.inMs(5_000));
  assert.equal(waker.nextCheck('agent-jobs'), 5_050);
  client.notifyAt('agent-jobs', world.inMs(7_000));
  reportQueueNext('agent-jobs', world.inMs(8_000), world.dbNow());
  assert.equal(waker.nextCheck('agent-jobs'), 5_050, 'later moments never move it');
  client.notifyAt('agent-jobs', world.inMs(3_000));
  assert.equal(waker.nextCheck('agent-jobs'), 3_050, 'an earlier moment does');
  client.notifyAt('agent-jobs', world.inMs(3_010));
  assert.equal(waker.nextCheck('agent-jobs'), 3_050, 'moments 10 ms apart share one poll');
  assert.equal(waker.nextCheck('scheduled-jobs'), null, 'queues are independent');
  await clock.advance(3_050);
  assert.deepEqual(deadlinePollTimes(polls, 'agent-jobs'), [3_050]);
  await waker.stop();
});

test('a wake delivered while a poll is in flight is never erased by that poll\'s older report', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock, holdReports, heldReports } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  holdReports(true);
  client.notifyAt('agent-jobs', world.dbNow()); // a due job: poll, its claim is in flight
  assert.equal(heldReports.length, 1);
  // Its snapshot was taken before a second job (due at +2 s) committed; that
  // job's notice arrives while the claim is still running.
  client.notifyAt('agent-jobs', world.inMs(2_000));
  assert.equal(waker.nextCheck('agent-jobs'), 2_050);
  // The in-flight claim now answers with what its snapshot saw: nothing soon.
  heldReports.shift()!();
  holdReports(false);
  assert.equal(waker.nextCheck('agent-jobs'), 2_050, 'the report did not erase the notice');
  await clock.advance(2_100);
  assert.deepEqual(deadlinePollTimes(polls, 'agent-jobs'), [2_050]);
  await waker.stop();
});

test('a check that fires is spent; the claim it causes reports the next one (a renewal costs one poll at the old end)', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const lease = { queue: 'agent-jobs', due: world.inMs(4_000), kind: 'lease' as const, id: 'holder' };
  world.table.push(lease);
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  assert.equal(waker.nextCheck('agent-jobs'), 4_050, 'the live lease end reported by the start claim');
  await clock.advance(2_000);
  lease.due = world.inMs(5_000); // renewed at 2 s to 7 s: no notice is sent
  await clock.advance(2_100);
  assert.deepEqual(deadlinePollTimes(polls, 'agent-jobs'), [4_050]);
  assert.equal(waker.nextCheck('agent-jobs'), 7_050, 'the claim at the old end reported the renewed end');
  await clock.advance(3_000);
  assert.deepEqual(deadlinePollTimes(polls, 'agent-jobs'), [4_050, 7_050], 'woken at the renewed end');
  await waker.stop();
});

test('reclaim at a shorter lease: the new attempt\'s nearer end is checked; the old longer end cannot delay it', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const lease = { queue: 'agent-jobs', due: world.inMs(8_000), kind: 'lease' as const, id: 'job' };
  world.table.push(lease);
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  assert.equal(waker.nextCheck('agent-jobs'), 8_050);
  // Reclaimed at 1 s with a 2 s lease: the reclaiming claim's own final empty claim reports it.
  await clock.advance(1_000);
  lease.due = world.inMs(2_000);
  reportQueueNext('agent-jobs', world.nextFor('agent-jobs'), world.dbNow());
  // A stale view of the old attempt's end (an old writer's notice) arrives late.
  client.notifyRaw(`agent-jobs:${DB_AHEAD_MS + 8_000}~job`);
  assert.equal(waker.nextCheck('agent-jobs'), 3_050);
  await clock.advance(2_100);
  assert.deepEqual(deadlinePollTimes(polls, 'agent-jobs'), [3_050]);
  await waker.stop();
});

test('future jobs with no further notice: the claims keep reporting them until they are due (beyond the 10 s cap)', async () => {
  const world = makeWorld();
  world.table.push({ queue: 'scheduled-jobs', due: world.inMs(25_000), kind: 'run' });
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start(); await flush();
  await clock.advance(30_000);
  assert.deepEqual(deadlinePollTimes(polls, 'scheduled-jobs'), [25_050], 'checked once, at its run time, never before');
  assert.deepEqual(pollTimes(polls, 'scheduled-jobs', 'fallback'), [10_000, 20_000, 30_000]);
  assert.deepEqual(deadlinePollTimes(polls, 'agent-jobs'), [], 'the 10 s cap adds no poll of its own');
  await waker.stop();
});

test('no busy loop: a stale lease or a due job that stays blocked is never reported, so it costs only the fallback', async () => {
  const world = makeWorld();
  // Both moments already passed and the rows stay (a lease left by a dead
  // worker; a due reply its space still blocks): the claim's `> now()`
  // filters leave them out.
  world.table.push({ queue: 'agent-jobs', due: world.dbNow() - 1, kind: 'lease' });
  world.table.push({ queue: 'agent-jobs', due: world.dbNow() - 1, kind: 'run' });
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  await clock.advance(60_000);
  assert.equal(pollsOf(polls, 'agent-jobs'), 6, 'six fallback polls a minute, nothing more');
  assert.equal(pollsOf(polls, 'agent-jobs', 'fallback'), 6);
  await waker.stop();
});

test('fallback while listening: one poll per queue per fallback interval, on a fixed schedule from start', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  await clock.advance(60_000);
  assert.deepEqual(pollTimes(polls, 'agent-jobs', 'fallback'), [10_000, 20_000, 30_000, 40_000, 50_000, 60_000]);
  assert.equal(pollsOf(polls, 'scheduled-jobs', 'fallback'), 6);
  assert.equal(polls.length, 12, 'idle minute: 12 claim statements, no deadline polls');
  assert.equal(client.queries.length, 1, 'the listener itself sends nothing while idle');
  await waker.stop();
});

test('steady idle statements stay at most 24/min (80% under 120/min); measured: 12/min, 90% fewer', async () => {
  // Old loop: 2 queues x 60 polls/min = 120 claims/min. Gate: 20% of it = 24/min.
  // Now: 2 queues x 6 fallback polls/min = 12/min; the waker itself sends no
  // statement (no reads, the claims report) and LISTEN is once per connect.
  const oldPerMinute = QUEUES.length * (60_000 / 1_000);
  assert.equal(oldPerMinute, 120);
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  const queriesBefore = client.queries.length;
  await clock.advance(60 * 60_000);
  const statements = polls.length + client.queries.length - queriesBefore;
  const perMinute = statements / 60;
  console.log(`[speed-queue-wake] idle: ${perMinute}/min vs ${oldPerMinute}/min (${(100 * (1 - perMinute / oldPerMinute)).toFixed(0)}% fewer)`);
  assert.equal(perMinute, 12);
  assert.ok(perMinute <= oldPerMinute * 0.2);
  await waker.stop();
});

test('fixed fallback: a listener lost at 9.9 s with its reconnect held still polls at 10.0 s, not 10.9 s', async () => {
  const world = makeWorld();
  let resolveReconnect!: (client: FakeClient) => void;
  const held = new Promise<FakeClient>((resolve) => { resolveReconnect = resolve; });
  const first = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [first, held] });
  waker.start(); await flush(); polls.length = 0;
  await clock.advance(9_900);
  first.lose(new Error('terminated'));
  assert.equal(waker.state, 'disconnected');
  await clock.advance(100);
  assert.deepEqual(polls.map((poll) => [poll.queue, poll.reason, poll.at]),
    [['agent-jobs', 'fallback', 10_000], ['scheduled-jobs', 'fallback', 10_000]], 'next check at 10.0 s');
  await clock.advance(900);
  assert.equal(pollsOf(polls, 'agent-jobs', 'fallback'), 2, 'and the 1 s loop while down: 10.9 s');
  assert.deepEqual(pollTimes(polls, 'agent-jobs', 'fallback'), [10_000, 10_900]);
  // The reconnect itself is held (connect started at 10.9 s and has not returned).
  await clock.advance(9_100);
  assert.equal(waker.state, 'disconnected');
  assert.ok(pollTimes(polls, 'agent-jobs', 'fallback').includes(20_000), 'the fixed schedule still holds at 20 s');
  resolveReconnect(fakeClient(world));
  await flush();
  assert.equal(waker.state, 'listening');
  polls.length = 0;
  await clock.advance(10_000);
  assert.deepEqual(pollTimes(polls, 'agent-jobs', 'fallback'), [30_000], 'not reset by the reconnect');
  await waker.stop();
});

test('fixed fallback: notices, reports and polls never postpone it', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  for (let at = 500; at < 10_000; at += 500) {
    await clock.advance(500);
    client.notifyAt('agent-jobs', world.dbNow());
    reportQueueNext('agent-jobs', world.inMs(9_000), world.dbNow());
  }
  await clock.advance(500);
  assert.deepEqual(pollTimes(polls, 'agent-jobs', 'fallback'), [10_000]);
  assert.deepEqual(pollTimes(polls, 'scheduled-jobs', 'fallback'), [10_000]);
  await waker.stop();
});

test('fixed fallback survives an exception thrown while dispatching a poll', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const warn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  try {
    let failing = true;
    const { waker, polls, clock } = harness(world, { clients: [client], throwPoll: () => failing });
    waker.start(); await flush();
    assert.equal(waker.state, 'listening', 'a throwing start poll does not stop LISTEN');
    client.notifyAt('agent-jobs', world.dbNow()); // throws inside the notice handler too
    await clock.advance(30_000);
    assert.deepEqual(pollTimes(polls, 'agent-jobs', 'fallback'), [10_000, 20_000, 30_000], 'every fallback still fires');
    assert.deepEqual(pollTimes(polls, 'scheduled-jobs', 'fallback'), [10_000, 20_000, 30_000],
      'a throw for one queue does not skip the other');
    failing = false;
    polls.length = 0;
    await clock.advance(10_000);
    assert.deepEqual(polls.map((poll) => [poll.queue, poll.reason]), [['agent-jobs', 'fallback'], ['scheduled-jobs', 'fallback']]);
    assert.ok(warnings.some((line) => line.includes('could not be dispatched')));
    await waker.stop();
  } finally {
    console.warn = warn;
  }
});

test('connect failures retry with growing, capped backoff and poll every second meanwhile', async () => {
  const world = makeWorld();
  const { waker, polls, clock, connects } = harness(world, {
    clients: [new Error('down'), new Error('down'), new Error('down'), new Error('down'), new Error('down'), fakeClient(world)],
  });
  waker.start(); await flush();
  assert.equal(connects(), 1);
  assert.equal(waker.state, 'disconnected');
  polls.length = 0;
  await clock.advance(1_000);
  assert.equal(connects(), 2);
  await clock.advance(2_000);
  assert.equal(connects(), 3);
  await clock.advance(4_000);
  assert.equal(connects(), 4);
  await clock.advance(8_000);
  assert.equal(connects(), 5);
  await clock.advance(7_999);
  assert.equal(connects(), 5, 'capped at 8 s');
  await clock.advance(1);
  assert.equal(connects(), 6);
  assert.equal(waker.state, 'listening');
  const times = pollTimes(polls, 'agent-jobs', 'fallback');
  for (let at = 1_000; at <= 22_000; at += 1_000) assert.ok(times.includes(at), `polled at ${at} while down (${times})`);
  await waker.stop();
});

test('reconnect: a lost listener is destroyed, polling drops to 1 s, LISTEN then one poll per queue', async () => {
  const world = makeWorld();
  const first = fakeClient(world);
  const second = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [first, second] });
  waker.start(); await flush();
  const lostWith = new Error('terminated');
  first.lose(lostWith);
  assert.deepEqual(first.released, [lostWith], 'the broken connection is destroyed, not reused');
  assert.equal(waker.state, 'disconnected');
  polls.length = 0;
  await clock.advance(999);
  assert.equal(pollsOf(polls, 'agent-jobs', 'fallback'), 0);
  await clock.advance(1);
  assert.equal(waker.state, 'listening', 'reconnected after 1 s');
  assert.equal(pollsOf(polls, 'agent-jobs', 'fallback'), 1, 'polled at 1 s while disconnected');
  assert.equal(pollsOf(polls, 'agent-jobs', 'listen'), 1, 'anything sent while down is claimed on reconnect');
  assert.equal(second.queries[0]!.text, `LISTEN ${QUEUE_WAKE_CHANNEL}`);
  polls.length = 0;
  await clock.advance(5_000);
  assert.equal(pollsOf(polls, 'agent-jobs', 'fallback'), 0, 'listening again: the 1 s loop stopped');
  first.lose(new Error('late event from the old connection'));
  assert.equal(waker.state, 'listening', 'events from a replaced connection are ignored');
  await waker.stop();
});

test('reconnect: the listen poll\'s claims report each queue\'s nearest moment again', async () => {
  const world = makeWorld();
  const first = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [first, fakeClient(world)] });
  waker.start(); await flush();
  first.lose(new Error('terminated'));
  // Written while down, its notice lost: a job due at 4 s.
  world.table.push({ queue: 'scheduled-jobs', due: world.inMs(4_000), kind: 'run' });
  await clock.advance(1_000); // reconnects; the listen claim reports it
  assert.equal(waker.nextCheck('scheduled-jobs'), 4_050);
  await clock.advance(3_100);
  assert.deepEqual(deadlinePollTimes(polls, 'scheduled-jobs'), [4_050]);
  await waker.stop();
});

test('a failing LISTEN counts as a lost connection and retries', async () => {
  const world = makeWorld();
  const bad = fakeClient(world, { failListen: true });
  const { waker, clock, connects } = harness(world, { clients: [bad, fakeClient(world)] });
  waker.start(); await flush();
  assert.equal(waker.state, 'disconnected');
  assert.equal(bad.released.length, 1);
  await clock.advance(1_000);
  assert.equal(connects(), 2);
  assert.equal(waker.state, 'listening');
  await waker.stop();
});

test('stop destroys the listener, cancels every timer, ignores later reports and polls nothing more', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start(); await flush();
  client.notifyAt('agent-jobs', world.inMs(5_000));
  await waker.stop();
  assert.deepEqual(client.released, [true]);
  assert.equal(waker.state, 'stopped');
  assert.equal(clock.pendingCount(), 0, 'no timers left');
  polls.length = 0;
  client.notifyAt('agent-jobs', world.dbNow());
  reportQueueNext('agent-jobs', world.inMs(1_000), world.dbNow());
  assert.equal(waker.nextCheck('agent-jobs'), null);
  await clock.advance(60_000);
  assert.equal(polls.length, 0);
});

test('a connect that finishes after stop is released at once', async () => {
  const world = makeWorld();
  let resolveConnect!: (client: QueueWakeListenClient) => void;
  const client = fakeClient(world);
  const waker = new QueueWaker({
    queues: QUEUES,
    connect: () => new Promise((resolve) => { resolveConnect = resolve; }),
    poll: () => undefined,
    fallbackMs: 10_000,
    disconnectedPollMs: 1_000,
    timers: world.clock.timers,
  });
  waker.start();
  await waker.stop();
  resolveConnect(client);
  await flush();
  assert.deepEqual(client.released, [true]);
  assert.equal(client.queries.length, 0, 'nothing runs on it');
});

test('clock: an empty claim answered 3 s late, after another queue\'s fresher sample, never moves the offset; a future notice polls on time', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client], silent: true });
  waker.start(); await flush();
  // Queue A's claim is sent at 0; the database samples its clock at once,
  // but the answer reaches the worker only at 3 s.
  const sampledA = world.dbNow();
  const sentA = clock.now();
  await clock.advance(1_000);
  // Queue B's claim is sent at 1 s and answered at once: the fresher sample.
  const sentB = clock.now();
  reportQueueNext('scheduled-jobs', null, world.dbNow(), { sentAt: sentB, receivedAt: clock.now() });
  await clock.advance(2_000);
  reportQueueNext('agent-jobs', null, sampledA, { sentAt: sentA, receivedAt: clock.now() });
  polls.length = 0;
  // A future notice (run time 2 s ahead) must be checked at 5 s, within 100 ms.
  client.notifyAt('agent-jobs', world.inMs(2_000));
  await clock.advance(6_000);
  const times = deadlinePollTimes(polls, 'agent-jobs');
  assert.equal(times.length, 1, `one check (${times})`);
  assert.ok(times[0]! >= 5_000 && times[0]! <= 5_100, `checked at ${times[0]} ms, not 3 s late, never early`);
  await waker.stop();
});

test('clock: a report maps its own next moment with its own bounds (never early), and a strictly newer send replaces the offset', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client], silent: true });
  waker.start(); await flush();
  const sent = clock.now();
  const sampled = world.dbNow();
  await clock.advance(400); // the answer takes 400 ms
  reportQueueNext('agent-jobs', sampled + 1_000, sampled, { sentAt: sent, receivedAt: clock.now() });
  // Its own bounds: the moment is at least 1 000 ms after the send (0), at
  // most after the receipt (400). Never early: not before 1 000.
  const at = waker.nextCheck('agent-jobs')!;
  assert.ok(at >= 1_000 && at <= 1_500, `next check at ${at}`);
  await clock.advance(1_200);
  assert.ok(deadlinePollTimes(polls, 'agent-jobs').every((t) => t >= 1_000));
  // An older send answered later never replaces a newer one; an equal send neither.
  const freshSent = clock.now();
  reportQueueNext('scheduled-jobs', null, world.dbNow(), { sentAt: freshSent, receivedAt: freshSent });
  reportQueueNext('scheduled-jobs', null, world.dbNow() - 900, { sentAt: freshSent, receivedAt: freshSent });
  reportQueueNext('scheduled-jobs', null, world.dbNow() - 900, { sentAt: freshSent - 1, receivedAt: freshSent });
  polls.length = 0;
  client.notifyAt('scheduled-jobs', world.inMs(1_000));
  await clock.advance(1_200);
  const times = deadlinePollTimes(polls, 'scheduled-jobs');
  assert.ok(times.length === 1 && times[0]! >= clock.now() - 1_200 + 1_000 && times[0]! <= clock.now() - 1_200 + 1_100,
    `fresh offset kept (${times})`);
  await waker.stop();
});

test('due-now: a notice for a job due when written polls at once even when the clock sample was taken late (proof of the deadline path)', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls } = harness(world, { clients: [client], silent: true });
  waker.start(); await flush();
  // The claim report's clock was sampled 20 ms before it reached the worker:
  // the measured offset is 20 ms short (a lower bound, as it must be).
  reportQueueNext('agent-jobs', null, world.dbNow() - 20);
  polls.length = 0;
  // Proof: the job's run time is the database clock at write, delivered at
  // once. The offset is short by 20 ms, so it maps to the future and takes
  // the run-time path (a timer, rounded up) instead of polling.
  client.notifyAt('agent-jobs', world.dbNow());
  assert.equal(pollsOf(polls, 'agent-jobs', 'notify'), 0, 'cause: a zero-delay job looks briefly future');
  assert.notEqual(waker.nextCheck('agent-jobs'), null, 'cause: armed as a run time');
  // The writer knows the row is due: the notice says so, and polls at once.
  client.notifyRaw(`agent-jobs:${world.dbNow()}!`);
  assert.deepEqual(polls.map((poll) => [poll.queue, poll.reason]), [['agent-jobs', 'notify']]);
  await waker.stop();
});

test('same-space release: the due-now wake a release sends polls at once; a release with no waiter sends nothing', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  client.notifyRaw(`agent-jobs:${world.dbNow()}!`); // queueWakeReplyRelease: a waiter was visible
  assert.deepEqual(polls.map((poll) => [poll.queue, poll.reason]), [['agent-jobs', 'notify']]);
  await waker.stop();
});

test('mixed versions: notices from the previous writers only bring a check earlier, or poll when they say a waiter is due', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  client.notifyRaw(`agent-jobs:${world.inMs(6_000)}@H`); // an old claim's lease end
  client.notifyRaw(`agent-jobs:${world.inMs(4_000)}~H`); // an old waiter's view of it
  assert.equal(waker.nextCheck('agent-jobs'), 4_050, 'both are plain moments here');
  client.notifyRaw('agent-jobs:0@H'); // an old release with no waiter: nothing, and the moment stays
  assert.equal(polls.length, 0);
  assert.equal(waker.nextCheck('agent-jobs'), 4_050);
  client.notifyRaw('agent-jobs:0!@H'); // an old release that saw a waiter
  assert.deepEqual(polls.map((poll) => [poll.queue, poll.reason]), [['agent-jobs', 'notify']]);
  await clock.advance(10_000);
  assert.ok(deadlinePollTimes(polls, 'agent-jobs').length <= 1, 'one check per queue, never a list of moments');
  await waker.stop();
});

// ─── Poll dispatch: one poll per queue in flight, coalesced wakes, and a
// transient claim failure retried after 1 s (wake mode), logged once. ───

function dispatchWorld(opts?: { retry?: boolean }) {
  const clock = fakeTimers();
  const inFlight = new Map<string, Promise<void>>();
  const logs: string[] = [];
  const runs: Array<{ queue: string; retry: boolean; at: number }> = [];
  /** Each run takes the next outcome; default: succeed at once. */
  const outcomes: Array<'fail' | 'ok' | 'hold'> = [];
  const holds: Array<() => void> = [];
  let running = true;
  const dispatcher = new QueuePollDispatcher<string>({
    inFlight,
    run: (queue, retry) => {
      runs.push({ queue, retry, at: clock.now() });
      const outcome = outcomes.shift() ?? 'ok';
      if (outcome === 'fail') return Promise.reject(new Error('connection refused'));
      if (outcome === 'hold') return new Promise<void>((resolve) => holds.push(resolve));
      return Promise.resolve();
    },
    isRunning: () => running,
    retryOnFailure: () => opts?.retry ?? true,
    timers: clock.timers,
    onFailing: (queue) => logs.push(`failing ${queue}`),
    onRecovered: (queue) => logs.push(`recovered ${queue}`),
  });
  return { clock, inFlight, logs, runs, outcomes, holds, dispatcher, stopRunning: () => { running = false; } };
}

test('poll failure: retried after 1 s, logged once per failure streak, recovery logged once', async () => {
  const w = dispatchWorld();
  w.outcomes.push('fail', 'fail', 'fail', 'ok');
  w.dispatcher.dispatch('agent-jobs', true);
  await flush();
  assert.deepEqual(w.runs.map((r) => [r.at, r.retry]), [[0, false]]);
  assert.deepEqual(w.logs, ['failing agent-jobs']);
  assert.equal(w.inFlight.size, 0, 'a failed poll is not left in flight');
  await w.clock.advance(999);
  assert.equal(w.runs.length, 1, 'no retry before 1 s');
  await w.clock.advance(1);
  await w.clock.advance(2_000);
  assert.deepEqual(w.runs.map((r) => [r.at, r.retry]), [[0, false], [1_000, true], [2_000, true], [3_000, true]]);
  assert.deepEqual(w.logs, ['failing agent-jobs', 'recovered agent-jobs'], 'one line per streak, not per failure');
  await w.clock.advance(10_000);
  assert.equal(w.runs.length, 4, 'no retry after recovery');
  assert.equal(w.clock.pendingCount(), 0);
  // A new streak logs again.
  w.outcomes.push('fail');
  w.dispatcher.dispatch('agent-jobs', true);
  await flush();
  assert.deepEqual(w.logs.slice(2), ['failing agent-jobs']);
});

test('poll failure: one retry timer per queue however many polls fail; other wakes (fallback) still poll', async () => {
  const w = dispatchWorld();
  w.outcomes.push('fail', 'fail', 'fail');
  w.dispatcher.dispatch('agent-jobs', true); // fails at 0, retry armed for 1000
  await flush();
  await w.clock.advance(300);
  w.dispatcher.dispatch('agent-jobs', true); // a fallback or notice wake still polls, and fails
  await flush();
  await w.clock.advance(300);
  w.dispatcher.dispatch('agent-jobs', true);
  await flush();
  assert.deepEqual(w.runs.map((r) => r.at), [0, 300, 600], 'wakes during a failure streak still poll');
  assert.equal(w.clock.pendingCount(), 1, 'still one retry timer, not one per failure');
  assert.deepEqual(w.logs, ['failing agent-jobs']);
  await w.clock.advance(400);
  assert.deepEqual(w.runs.map((r) => [r.at, r.retry]).slice(3), [[1_000, true]], 'the single retry runs on time');
  assert.deepEqual(w.logs, ['failing agent-jobs', 'recovered agent-jobs']);
});

test('poll failure: a success from any wake ends the streak and cancels the retry', async () => {
  const w = dispatchWorld();
  w.outcomes.push('fail', 'ok');
  w.dispatcher.dispatch('agent-jobs', true);
  await flush();
  await w.clock.advance(200);
  w.dispatcher.dispatch('agent-jobs', true);
  await flush();
  assert.equal(w.clock.pendingCount(), 0, 'the retry is cancelled');
  await w.clock.advance(5_000);
  assert.equal(w.runs.length, 2);
  assert.deepEqual(w.logs, ['failing agent-jobs', 'recovered agent-jobs']);
});

test('poll dispatch: a wake during an in-flight poll runs once more after it; the fixed loop keeps its skip', async () => {
  const w = dispatchWorld();
  w.outcomes.push('hold');
  w.dispatcher.dispatch('agent-jobs', true);
  w.dispatcher.dispatch('agent-jobs', true);
  w.dispatcher.dispatch('agent-jobs', true);
  w.dispatcher.dispatch('agent-jobs', false);
  assert.equal(w.runs.length, 1);
  w.holds.shift()!();
  await flush();
  assert.equal(w.runs.length, 2, 'coalesced: one more poll, not three');
  await flush();
  assert.equal(w.runs.length, 2);
  const fixed = dispatchWorld();
  fixed.outcomes.push('hold');
  fixed.dispatcher.dispatch('scheduled-jobs', false);
  fixed.dispatcher.dispatch('scheduled-jobs', false);
  fixed.holds.shift()!();
  await flush();
  assert.equal(fixed.runs.length, 1, 'a fixed-loop tick during a poll is skipped, as before');
});

test('poll failure: the fixed 1 s loop (no listener) is not given a second timer, but still logs once', async () => {
  const w = dispatchWorld({ retry: false });
  w.outcomes.push('fail', 'fail');
  w.dispatcher.dispatch('agent-jobs', false);
  await flush();
  w.dispatcher.dispatch('agent-jobs', false);
  await flush();
  assert.equal(w.clock.pendingCount(), 0);
  assert.deepEqual(w.logs, ['failing agent-jobs']);
});

test('poll failure: stop clears the retry timer; nothing polls after stop', async () => {
  const w = dispatchWorld();
  w.outcomes.push('fail');
  w.dispatcher.dispatch('agent-jobs', true);
  await flush();
  assert.equal(w.clock.pendingCount(), 1);
  w.stopRunning();
  w.dispatcher.stop();
  assert.equal(w.clock.pendingCount(), 0, 'the retry timer is cleared');
  await w.clock.advance(5_000);
  assert.equal(w.runs.length, 1);
  w.dispatcher.dispatch('agent-jobs', true);
  assert.equal(w.runs.length, 1, 'stopped: no poll');
  // A failure that lands after stop arms nothing.
  const late = dispatchWorld();
  late.outcomes.push('hold');
  late.dispatcher.dispatch('agent-jobs', true);
  late.stopRunning();
  late.dispatcher.stop();
  late.holds.shift()!();
  await flush();
  assert.equal(late.clock.pendingCount(), 0);
});

test('capacity: a poll that stopped at capacity polls again when a slot frees; otherwise a freed slot polls nothing', async () => {
  const clock = fakeTimers();
  const inFlight = new Map<string, Promise<void>>();
  const runs: number[] = [];
  const full: boolean[] = [];
  const dispatcher = new QueuePollDispatcher<string>({
    inFlight,
    run: async () => { runs.push(clock.now()); return full.shift() ?? false; },
    isRunning: () => true, retryOnFailure: () => true, timers: clock.timers,
  });
  dispatcher.dispatch('agent-jobs', true);
  await flush();
  dispatcher.released('agent-jobs');
  await flush();
  assert.equal(runs.length, 1, 'not at capacity: a freed slot relies on wakes and the fallback');
  full.push(true);
  dispatcher.dispatch('agent-jobs', true); // a wake that lands at capacity
  await flush();
  assert.equal(runs.length, 2);
  dispatcher.released('scheduled-jobs');
  await flush();
  assert.equal(runs.length, 2, 'another queue freeing a slot does not poll this one');
  dispatcher.released('agent-jobs');
  await flush();
  assert.equal(runs.length, 3, 'work may wait: the freed slot polls at once');
  dispatcher.released('agent-jobs');
  await flush();
  assert.equal(runs.length, 3, 'that poll was not at capacity: the next freed slot polls nothing');
  assert.equal(clock.pendingCount(), 0, 'no timer involved');
});

test('capacity: slots freed while a poll is in flight coalesce into one more poll; stop forgets capacity', async () => {
  const clock = fakeTimers();
  const inFlight = new Map<string, Promise<void>>();
  const holds: Array<(full: boolean) => void> = [];
  let runs = 0;
  let running = true;
  const dispatcher = new QueuePollDispatcher<string>({
    inFlight,
    run: () => { runs += 1; return new Promise<boolean>((resolve) => holds.push(resolve)); },
    isRunning: () => running, retryOnFailure: () => true, timers: clock.timers,
  });
  dispatcher.dispatch('agent-jobs', true);
  holds.shift()!(true); // stopped at capacity
  await flush();
  dispatcher.released('agent-jobs'); // polls
  await flush();
  assert.equal(runs, 2);
  dispatcher.released('agent-jobs');
  dispatcher.dispatch('agent-jobs', true);
  dispatcher.dispatch('agent-jobs', true);
  holds.shift()!(true);
  await flush();
  assert.equal(runs, 3, 'one more poll after the in-flight one, not one per wake');
  holds.shift()!(true);
  await flush();
  dispatcher.stop();
  running = false;
  dispatcher.released('agent-jobs');
  await flush();
  assert.equal(runs, 3, 'stopped: nothing');
});

test('capacity: a slot freed before the poll that filled it has finished still polls once it reports capacity', async () => {
  const clock = fakeTimers();
  const inFlight = new Map<string, Promise<void>>();
  const holds: Array<(full: boolean) => void> = [];
  let runs = 0;
  const dispatcher = new QueuePollDispatcher<string>({
    inFlight,
    run: () => { runs += 1; return new Promise<boolean>((resolve) => holds.push(resolve)); },
    isRunning: () => true, retryOnFailure: () => true, timers: clock.timers,
  });
  dispatcher.dispatch('agent-jobs', true);
  dispatcher.released('agent-jobs'); // a job it claimed finished before the poll returned
  holds.shift()!(true); // the poll then reports it stopped at capacity
  await flush();
  assert.equal(runs, 2, 'the freed slot is not lost: one more poll');
  holds.shift()!(false);
  await flush();
  dispatcher.dispatch('agent-jobs', true);
  dispatcher.released('agent-jobs'); // freed during a poll that does not stop at capacity
  holds.shift()!(false);
  await flush();
  assert.equal(runs, 3, 'not at capacity: no extra poll');
  assert.equal(clock.pendingCount(), 0, 'no timer involved');
});


// ─── The sending side and the claim's report (source checks: this file runs
// without a database; speed-queue-wake-db.test.ts runs the statements). ───

const sourceOf = (file: string) => readFileSync(new URL(`../src/lib/${file}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const functionBody = (source: string, header: string) => {
  const start = source.indexOf(header);
  assert.ok(start >= 0, header);
  return source.slice(start, source.indexOf('\n}\n', start));
};

test('claim report: dequeueJob computes the queue\'s next moment in its own claim statement, only when nothing was claimed', () => {
  const body = functionBody(sourceOf('queues.ts'), 'export async function dequeueJob(');
  assert.equal(body.match(/\.execute\(/g)?.length, 1, 'one statement per claim, as before: no extra read');
  assert.match(body, /FROM \(SELECT 1\) AS one LEFT JOIN claimed ON true/, 'an empty claim still returns one row');
  assert.match(body, /CASE WHEN claimed\.id IS NULL THEN ceil\(extract\(epoch FROM LEAST\(/);
  assert.match(body, /WHERE status = 'pending' AND queue = \$\{queueName\} AND run_at > now\(\)/, 'future run times only');
  assert.match(body, /WHERE status = 'running' AND queue = \$\{queueName\} AND lock_expires_at > now\(\)/, 'live lease ends only');
  assert.match(body, /now\(\) \+ interval '10 seconds'/, 'at most 10 s ahead');
  assert.match(body, /clock_timestamp\(\)/, 'the database clock, read last in the statement (a lower bound at receipt)');
  assert.match(body, /reportQueueNext\(queueName,/);
  assert.match(body, /const sentAt = performance\.now\(\);\s+const result = await db\.execute\(/, 'send time taken right before the statement');
  assert.match(body, /`\);\s+const receivedAt = performance\.now\(\);/, 'receive time right after it');
  assert.match(body, /\{ sentAt, receivedAt \}/, 'both passed with the report');
  assert.match(body, /return null;\n  \}/, 'an empty claim still returns null');
});

test('writers: no holder hints and no lease notices; a renewal is the plain statement again', () => {
  const helpers = sourceOf('queue-wake-sql.ts');
  const queues = sourceOf('queues.ts');
  for (const gone of ['queueWakeHolderLease', 'queueWakeReplyLease', "'~'", "'@'"]) {
    assert.equal(helpers.includes(gone), false, `queue-wake-sql.ts: ${gone}`);
    assert.equal(queues.includes(gone), false, `queues.ts: ${gone}`);
  }
  const renew = functionBody(queues, 'export async function renewJobLease(');
  assert.doesNotMatch(renew, /queueWake|pg_notify/, 'a renewal sends nothing: the next empty claim reports the new end');
  assert.match(renew, /RETURNING id\n/);
});

test('writer SQL: due-now marker on run times; a release sends a due-now wake only when a waiter of its space is visible', () => {
  const helpers = sourceOf('queue-wake-sql.ts');
  assert.match(functionBody(helpers, 'export function queueWakeNotify('),
    /CASE WHEN \(\$\{at\}\)::timestamptz <= now\(\) THEN '!' ELSE '' END/, 'a run time due at write says so');
  const release = functionBody(helpers, 'export function queueWakeReplyRelease(');
  assert.match(release, /queueWakeNotify\(sql`\$\{row\}\.queue`, sql`now\(\)`\)/, 'the wake is a due-now notice');
  assert.match(release, /WHERE EXISTS \(/, 'sent only when a waiter is visible');
  assert.match(release, /waiting\.run_at <= now\(\)/, 'only a due waiter');
  assert.match(release, /waiting\.data->>'spaceId' = \$\{row\}\.data->>'spaceId'/, 'of the same space');
  assert.match(release, /\$\{row\}\.name = 'agent-reply'/, 'nothing for any other job');
});

test('payloads: a run time due when written says so (!); the previous writers\' lease forms still parse', () => {
  assert.deepEqual(parseQueueWakePayload('agent-jobs:1700000000123!'), { queue: 'agent-jobs', dueMs: 1_700_000_000_123, dueNow: true });
  assert.deepEqual(parseQueueWakePayload('agent-jobs:1700000000123~job-1'),
    { queue: 'agent-jobs', dueMs: 1_700_000_000_123, leaseId: 'job-1', hint: true });
  assert.deepEqual(parseQueueWakePayload('agent-jobs:0!@H'), { queue: 'agent-jobs', dueMs: 0, dueNow: true, leaseId: 'H' });
  assert.equal(parseQueueWakePayload('agent-jobs:0~job-1'), null);
  assert.equal(parseQueueWakePayload('agent-jobs:12!!'), null);
  assert.equal(parseQueueWakePayload('agent-jobs:12~'), null);
  assert.equal(parseQueueWakePayload('agent-jobs:12@a~b'), null);
});

test('dispatcher: a slot freed in the microtask after the poll settles is not lost', async () => {
  const clock = fakeTimers();
  const inFlight = new Map<string, Promise<void>>();
  const holds: Array<(full: boolean) => void> = [];
  let runs = 0;
  const dispatcher = new QueuePollDispatcher<string>({
    inFlight,
    run: () => { runs += 1; return new Promise<boolean>((resolve) => holds.push(resolve)); },
    isRunning: () => true, retryOnFailure: () => true, timers: clock.timers,
  });
  dispatcher.dispatch('agent-jobs', true);
  holds.shift()!(true); // stopped at capacity
  void Promise.resolve().then(() => dispatcher.released('agent-jobs')); // a job finishes in the next microtask
  await flush();
  assert.equal(runs, 2, 'the freed slot polls');
  holds.shift()!(false);
  await flush();
  assert.equal(inFlight.size, 0);
  assert.equal(clock.pendingCount(), 0);
});

test('dispatcher stop: a poll that settles after stop logs nothing, arms nothing and leaves no capacity or streak behind', async () => {
  const clock = fakeTimers();
  const inFlight = new Map<string, Promise<void>>();
  const settle: Array<{ resolve(full: boolean): void; reject(error: Error): void }> = [];
  const logs: string[] = [];
  let runs = 0;
  let running = true;
  const dispatcher = new QueuePollDispatcher<string>({
    inFlight,
    run: () => { runs += 1; return new Promise<boolean>((resolve, reject) => settle.push({ resolve, reject })); },
    isRunning: () => running, retryOnFailure: () => true, timers: clock.timers,
    onFailing: (queue) => logs.push(`failing ${queue}`),
    onRecovered: (queue) => logs.push(`recovered ${queue}`),
  });
  dispatcher.dispatch('agent-jobs', true);
  dispatcher.dispatch('scheduled-jobs', true);
  running = false;
  dispatcher.stop();
  settle.shift()!.reject(new Error('connection lost'));
  settle.shift()!.resolve(true);
  await flush();
  assert.deepEqual(logs, [], 'no failure logged after stop');
  assert.equal(clock.pendingCount(), 0, 'no retry armed after stop');
  assert.equal(inFlight.size, 0);
  running = true; // started again
  dispatcher.released('scheduled-jobs');
  await flush();
  assert.equal(runs, 2, 'a capacity mark from before stop polls nothing');
  dispatcher.dispatch('agent-jobs', true);
  settle.shift()!.resolve(false);
  await flush();
  assert.deepEqual(logs, [], 'no recovery line: no streak survived stop');
});

/** Frozen copy of the payload parser of the previous release (657878eed), for mixed versions. */
function parseQueueWakePayloadV657878e(payload: string | undefined): { queue: string; dueMs: number; leaseId?: string } | null {
  if (!payload) return null;
  const at = payload.lastIndexOf(':');
  if (at <= 0) return null;
  const match = /^(\d{1,15})(?:@([A-Za-z0-9-]{1,64}))?$/.exec(payload.slice(at + 1));
  if (!match) return null;
  const notice: { queue: string; dueMs: number; leaseId?: string } = { queue: payload.slice(0, at), dueMs: Number(match[1]) };
  if (match[2] !== undefined) notice.leaseId = match[2];
  return notice;
}

/** What this release's writers send: a future run time, or one due when written. */
const NEW_PAYLOADS = ['agent-jobs:1700000000123', 'agent-jobs:1700000000123!', 'scheduled-jobs:1700000000123!'];
/** What the previous release's writers sent (657878eed). */
const OLD_PAYLOADS = ['agent-jobs:1700000000123', 'scheduled-jobs:1700000000123@5d3c-11ef', 'agent-jobs:0@5d3c-11ef',
  'queue-reliability:abc:1500'];

test('mixed versions: the previous worker reads a new future run time as before and ignores a due-now one (no throw), so its 10 s fallback claims it', () => {
  assert.deepEqual(parseQueueWakePayloadV657878e(NEW_PAYLOADS[0]), { queue: 'agent-jobs', dueMs: 1_700_000_000_123 });
  for (const payload of NEW_PAYLOADS.slice(1)) assert.equal(parseQueueWakePayloadV657878e(payload), null, payload);
});

test('mixed versions: this worker reads every notice the previous writers send exactly as the previous worker did', () => {
  for (const payload of OLD_PAYLOADS) assert.deepEqual(parseQueueWakePayload(payload), parseQueueWakePayloadV657878e(payload), payload);
});

test('payload size: the largest notice for the real queues is far under the 8000-byte NOTIFY limit; the writer guards the rest', () => {
  const queues = readFileSync(new URL('../src/lib/queues.ts', import.meta.url), 'utf8');
  const block = queues.slice(queues.indexOf('export const QUEUE_NAMES'), queues.indexOf('} as const;'));
  const names = [...block.matchAll(/:\s*'([^']+)'/g)].map((m) => m[1]!);
  assert.deepEqual(names.sort(), ['agent-jobs', 'scheduled-jobs']);
  const shapes = names.flatMap((queue) => [`${queue}:${'9'.repeat(15)}`, `${queue}:${'9'.repeat(15)}!`]);
  const largest = Math.max(...shapes.map((shape) => Buffer.byteLength(shape, 'utf8')));
  console.log(`[speed-queue-wake] largest notice payload: ${largest} bytes (limit 7999)`);
  assert.equal(largest, 'scheduled-jobs'.length + 1 + 15 + 1);
  for (const shape of shapes) assert.ok(parseQueueWakePayload(shape), shape);
  const helpers = readFileSync(new URL('../src/lib/queue-wake-sql.ts', import.meta.url), 'utf8');
  assert.match(helpers, /octet_length\(\$\{payload\}\) < 8000/, 'an oversized payload is not sent (the fallback claims the job)');
});

test('poll failure then recovery: the retry claims a job that became due during the gap, with no notice and no fallback', async () => {
  const world = makeWorld();
  const clock = world.clock;
  const table: Array<{ id: string; dueAt: number; claimed: boolean }> = [];
  const claims: Array<{ id: string; at: number; retry: boolean }> = [];
  let failing = true;
  const inFlight = new Map<string, Promise<void>>();
  const dispatcher = new QueuePollDispatcher<string>({
    inFlight,
    run: async (queue, retry) => {
      if (failing) throw new Error('connection refused');
      for (const job of table) {
        if (!job.claimed && job.dueAt <= clock.now()) { job.claimed = true; claims.push({ id: job.id, at: clock.now(), retry }); }
      }
    },
    isRunning: () => true,
    retryOnFailure: () => true,
    timers: clock.timers,
  });
  dispatcher.dispatch('agent-jobs', true); // the poll fails at 0
  await flush();
  // During the gap: the database comes back, and a job becomes due whose
  // notice the worker never hears (written while the poll was failing).
  await clock.advance(400);
  failing = false;
  table.push({ id: 'gap-job', dueAt: 500, claimed: false });
  await clock.advance(700);
  assert.deepEqual(claims, [{ id: 'gap-job', at: 1_000, retry: true }], 'the 1 s retry claimed it');
});

// ─── Every app writer that makes a job claimable sends its wake in the same
// statement or transaction. Any new write site fails here until it is wired
// (or listed with the reason it needs no wake). ───

test('writers: every job_queue write in the API sends a wake, or is listed with the reason it needs none', async () => {
  const { readFileSync, readdirSync, statSync } = await import('node:fs');
  const { join, relative } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = fileURLToPath(new URL('../src', import.meta.url));
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name)) files.push(path);
    }
  };
  walk(root);
  const WRITE = /\b(?:INSERT\s+INTO|UPDATE)\s+(?:public\.)?job_queue\b|\.(?:insert|update)\(jobQueue\)/g;
  const WAKE = /\b(?:notifyQueueWake|queueWakeNotify|queueWakeReplyRelease|queueWakeReturning)\(/;
  const found: Record<string, string[]> = {};
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    const sites = [...text.matchAll(WRITE)].map((match) => match.index!);
    if (sites.length === 0) continue;
    const key = relative(root, file).split('\\').join('/');
    found[key] = sites.map((at, index) => {
      // The wake must follow the write, before the next write site.
      const until = index + 1 < sites.length ? sites[index + 1]! : text.length;
      return WAKE.test(text.slice(at, until)) ? 'wake' : 'none';
    });
  }
  const expected: Record<string, string[]> = {
    // queues.ts: enqueue, re-arm, claim (makes nothing pending; an empty claim reports the queue's next
    // moment instead), renewal (makes nothing pending; the next empty claim reports the new end),
    // complete (due-now wake for a visible same-space waiter), fail (retry run time), defer, cron,
    // stale recovery; prune is a DELETE.
    'lib/queues.ts': ['wake', 'wake', 'none', 'none', 'wake', 'wake', 'wake', 'wake', 'wake'],
    // progress data on its own running row (no run time changes), then insert and LEAST(run_at).
    'lib/app-automation-scan-progress.ts': ['none', 'wake', 'wake'],
    // cron insert, then progress data on its own running row.
    'lib/app-resource-sync-scanner.ts': ['wake', 'none'],
    'lib/chat-observation.ts': ['wake'],
    // outbox insert, completion of the outbox job (settles), reschedule, sent copy, reconcile.
    'lib/email-outbox-store.ts': ['wake', 'none', 'wake', 'wake', 'wake'],
  };
  assert.deepEqual(found, expected);
});

test('writers: Drizzle writers send their notice inside the write statement (RETURNING), not as an extra statement', async () => {
  const { readFileSync } = await import('node:fs');
  for (const file of ['chat-observation.ts', 'app-automation-scan-progress.ts', 'email-outbox-store.ts']) {
    const text = readFileSync(new URL(`../src/lib/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(text, /notifyQueueWake\(/, `${file}: no separate notify statement`);
    assert.match(text, /queueWakeReturning\(\)/, `${file}: the notice rides in RETURNING`);
  }
});

test('worker loop: a finished job polls its queue only when its last poll stopped at capacity', async () => {
  const { readFileSync } = await import('node:fs');
  const worker = readFileSync(new URL('../src/workers/index.ts', import.meta.url), 'utf8');
  const launch = worker.slice(worker.indexOf('function launchClaimedGroup'), worker.indexOf('async function pollQueueBatch'));
  assert.match(launch, /pollDispatcher\.released\(queueName\)/);
  assert.doesNotMatch(launch, /dispatchPoll\(/, 'no unconditional poll on every completion');
  const batch = worker.slice(worker.indexOf('async function pollQueueBatch'), worker.indexOf('export async function _processDequeuedJobForTest'));
  assert.match(batch, /Promise<boolean>/, 'the claim loop reports whether it stopped at capacity');
});

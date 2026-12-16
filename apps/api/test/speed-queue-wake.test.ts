// Job queue wake-up (pure part): the worker wakes on the queue's LISTEN
// channel and on known claimable moments, with a slow fallback poll, instead
// of polling every queue every second. No database: a fake table, a fake
// database clock, a fake listen connection and fake timers drive every case.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  QUEUE_WAKE_CHANNEL,
  QUEUE_WAKE_UPCOMING_SQL,
  QueuePollDispatcher,
  QueueWaker,
  parseQueueWakePayload,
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

/** A fake job table and database clock shared by every connection of a test. */
function makeWorld() {
  const clock = fakeTimers();
  const table: Array<{ queue: string; due: number; kind: 'run' | 'lease'; id?: string }> = [];
  const dbNow = () => DB_AHEAD_MS + clock.now();
  /** Run time `ms` from now on the database clock. */
  const inMs = (ms: number) => dbNow() + ms;
  return { clock, table, dbNow, inMs };
}
type World = ReturnType<typeof makeWorld>;

type FakeClient = QueueWakeListenClient & {
  queries: Array<{ text: string; values?: unknown[] }>;
  released: Array<Error | true>;
  /** Deliver a notice for a moment (database epoch ms). */
  notifyAt(queue: string, dueMs: number, channel?: string): void;
  notifyRaw(payload: string, channel?: string): void;
  lose(error?: Error): void;
  /** While set, upcoming reads (computed when sent) wait until released. */
  hold: boolean;
  held: Array<() => void>;
  reads: number;
  readsInFlight: number;
  maxReadsInFlight: number;
};

function fakeClient(world: World, opts?: { failListen?: boolean }): FakeClient {
  let onNotification: ((payload: string | undefined, channel: string) => void) | undefined;
  let onLost: ((error?: Error) => void) | undefined;
  const client: FakeClient = {
    queries: [],
    released: [],
    async query(text, values) {
      client.queries.push({ text, values });
      if (text.startsWith('LISTEN') && opts?.failListen) throw new Error('listen failed');
      if (text !== QUEUE_WAKE_UPCOMING_SQL) return { rows: [] };
      // What the SQL returns: per queue the next `limit` run times after now,
      // plus every live lease row, and the database clock on every row.
      const wanted = (values?.[0] as string[]) ?? [];
      const limit = Number(values?.[1]);
      const now = world.dbNow();
      const rows: Array<Record<string, unknown>> = [];
      for (const queue of wanted) {
        const runs = world.table.filter((r) => r.queue === queue && r.kind === 'run' && r.due > now)
          .sort((a, b) => a.due - b.due).slice(0, limit);
        const leases = world.table.filter((r) => r.queue === queue && r.kind === 'lease' && r.due > now);
        for (const r of [...runs, ...leases]) {
          rows.push({ db_now_ms: String(now), queue, due_ms: String(r.due), kind: r.kind, lease_id: r.kind === 'lease' ? r.id ?? null : null });
        }
      }
      if (rows.length === 0) rows.push({ db_now_ms: String(now), queue: null, due_ms: null, kind: null });
      client.reads += 1;
      client.readsInFlight += 1;
      client.maxReadsInFlight = Math.max(client.maxReadsInFlight, client.readsInFlight);
      try {
        if (client.hold) await new Promise<void>((resolve) => client.held.push(resolve));
      } finally {
        client.readsInFlight -= 1;
      }
      return { rows };
    },
    onNotification(listener) { onNotification = listener; },
    onLost(listener) { onLost = listener; },
    release(reason) { client.released.push(reason); },
    notifyAt(queue, dueMs, channel = QUEUE_WAKE_CHANNEL) { onNotification?.(`${queue}:${dueMs}`, channel); },
    notifyRaw(payload, channel = QUEUE_WAKE_CHANNEL) { onNotification?.(payload, channel); },
    lose(error) { onLost?.(error); },
    hold: false,
    held: [],
    reads: 0,
    readsInFlight: 0,
    maxReadsInFlight: 0,
  };
  return client;
}

function harness(world: World, options?: {
  clients?: Array<FakeClient | Error>;
  fallbackMs?: number;
  disconnectedPollMs?: number;
  maxDeadlinesPerQueue?: number;
  resyncMs?: number;
}) {
  const { clock } = world;
  const polls: Array<{ queue: string; at: number; reason: string }> = [];
  const clients = [...(options?.clients ?? [fakeClient(world)])];
  let connects = 0;
  const waker = new QueueWaker({
    queues: QUEUES,
    connect: async () => {
      connects += 1;
      const next = clients.shift() ?? fakeClient(world);
      if (next instanceof Error) throw next;
      return next;
    },
    poll: (queue, reason) => { polls.push({ queue, at: clock.now(), reason }); },
    fallbackMs: options?.fallbackMs ?? 10_000,
    disconnectedPollMs: options?.disconnectedPollMs ?? 1_000,
    reconnectMinMs: 1_000,
    reconnectMaxMs: 8_000,
    maxDeadlinesPerQueue: options?.maxDeadlinesPerQueue,
    deadlineSlackMs: 15,
    deadlineResolutionMs: 50,
    resyncMs: options?.resyncMs,
    timers: clock.timers,
  });
  return { waker, clock, polls, connects: () => connects };
}

const pollsOf = (polls: Array<{ queue: string; reason: string }>, queue: string, reason?: string) =>
  polls.filter((poll) => poll.queue === queue && (!reason || poll.reason === reason)).length;
const deadlinePollTimes = (polls: Array<{ queue: string; reason: string; at: number }>, queue: string) =>
  polls.filter((poll) => poll.queue === queue && poll.reason === 'deadline').map((poll) => poll.at);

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

test('start polls every queue at once, LISTENs, reads upcoming moments, then polls again', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls } = harness(world, { clients: [client] });
  waker.start();
  assert.equal(pollsOf(polls, 'agent-jobs', 'start'), 1);
  assert.equal(pollsOf(polls, 'scheduled-jobs', 'start'), 1);
  await flush();
  assert.equal(waker.state, 'listening');
  assert.equal(client.queries[0]!.text, `LISTEN ${QUEUE_WAKE_CHANNEL}`);
  assert.equal(client.queries[1]!.text, QUEUE_WAKE_UPCOMING_SQL);
  assert.deepEqual(client.queries[1]!.values, [[...QUEUES], 256]);
  assert.equal(pollsOf(polls, 'agent-jobs', 'listen'), 1, 'work committed before LISTEN is claimed');
  assert.equal(pollsOf(polls, 'scheduled-jobs', 'listen'), 1);
  await waker.stop();
});

test('a due notice polls only its own queue, at once', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  client.notifyAt('agent-jobs', world.dbNow());
  assert.deepEqual(polls.map((poll) => [poll.queue, poll.reason]), [['agent-jobs', 'notify']]);
  client.notifyAt('scheduled-jobs', world.dbNow(), 'some_other_channel');
  client.notifyAt('unknown-queue', world.dbNow());
  client.notifyRaw('garbage');
  assert.equal(polls.length, 1, 'other channels, unknown queues and bad payloads are ignored');
  await waker.stop();
});

test('REGRESSION 1: a job due 1 s after its write, committed 2 s later, is polled at once on delivery', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  const due = world.inMs(1_000); // the writer's run_at, inside its transaction
  await clock.advance(2_000); // the transaction is held 2 s, then commits
  client.notifyAt('agent-jobs', due);
  assert.deepEqual(polls.map((poll) => [poll.reason, poll.at]), [['notify', 2_000]],
    'polled the moment the notice arrived, not a full delay later');
  assert.deepEqual(waker.pendingDeadlines('agent-jobs'), []);
  await waker.stop();
});

test('REGRESSION 1: the clock offset is measured, so a database clock far ahead changes nothing', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  await clock.advance(500);
  client.notifyAt('agent-jobs', world.inMs(1_500)); // due at timer-clock 2 000
  await clock.advance(1_499);
  assert.equal(pollsOf(polls, 'agent-jobs', 'deadline'), 0, 'never early');
  await clock.advance(100);
  const [at] = deadlinePollTimes(polls, 'agent-jobs');
  assert.ok(at !== undefined && at >= 2_000 && at < 2_100, `deadline poll at ${at}`);
  await waker.stop();
});

test('notices that arrive before the first read are kept and armed with the measured offset', async () => {
  const world = makeWorld();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const client = fakeClient(world);
  const query = client.query.bind(client);
  client.query = async (text, values) => {
    if (text === QUEUE_WAKE_UPCOMING_SQL) await gate;
    return query(text, values);
  };
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start(); await flush();
  client.notifyAt('agent-jobs', world.inMs(800));
  client.notifyAt('scheduled-jobs', world.inMs(0));
  release(); await flush();
  assert.equal(pollsOf(polls, 'scheduled-jobs', 'notify'), 1, 'already due: polled');
  await clock.advance(900);
  assert.equal(pollsOf(polls, 'agent-jobs', 'deadline'), 1, 'future: armed');
  await waker.stop();
});

test('an earlier moment that arrives later still fires first; moments 10 ms apart share one poll', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  client.notifyAt('agent-jobs', world.inMs(60_000));
  client.notifyAt('agent-jobs', world.inMs(1_000));
  client.notifyAt('agent-jobs', world.inMs(1_010));
  await clock.advance(1_100);
  assert.equal(pollsOf(polls, 'agent-jobs', 'deadline'), 1);
  assert.equal(waker.pendingDeadlines('agent-jobs').length, 1, 'the 60 s moment is still armed');
  await waker.stop();
});

test('moments read on connect are armed (jobs already in the table with a future run time)', async () => {
  const world = makeWorld();
  world.table.push({ queue: 'scheduled-jobs', due: world.inMs(4_000), kind: 'run' });
  world.table.push({ queue: 'agent-jobs', due: world.inMs(700), kind: 'run' });
  const { waker, polls, clock } = harness(world);
  waker.start(); await flush(); polls.length = 0;
  await clock.advance(800);
  assert.equal(pollsOf(polls, 'agent-jobs', 'deadline'), 1);
  await clock.advance(3_300);
  assert.equal(pollsOf(polls, 'scheduled-jobs', 'deadline'), 1);
  await waker.stop();
});

test('REGRESSION 2: a reply held by a running reply wakes at the lease expiry read at startup', async () => {
  const world = makeWorld();
  world.table.push({ queue: 'agent-jobs', due: world.inMs(45_000), kind: 'lease' });
  const { waker, polls, clock } = harness(world);
  waker.start(); await flush(); polls.length = 0;
  await clock.advance(44_990);
  assert.equal(pollsOf(polls, 'agent-jobs', 'deadline'), 0, 'not before the lease ends');
  await clock.advance(100);
  const times = deadlinePollTimes(polls, 'agent-jobs');
  assert.ok(times.length === 1 && times[0]! >= 45_000 && times[0]! < 45_100, `lease-end poll at ${times}`);
  await waker.stop();
});

test('REGRESSION 2: a renewal notice moves the wake to the new lease end', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  client.notifyAt('agent-jobs', world.inMs(60_000)); // enqueue of a waiting reply: holder lease end
  await clock.advance(20_000);
  client.notifyAt('agent-jobs', world.inMs(60_000)); // renewal at 20 s: new end 80 s
  await clock.advance(40_100);
  assert.deepEqual(deadlinePollTimes(polls, 'agent-jobs').length, 1, 'the old lease end polls once');
  await clock.advance(20_000);
  const times = deadlinePollTimes(polls, 'agent-jobs');
  assert.equal(times.length, 2);
  assert.ok(times[1]! >= 80_000 && times[1]! < 80_100, `renewed lease end polled at ${times[1]}`);
  await waker.stop();
});

test('REGRESSION 3: after a read is cut, a far-future notice cannot hide the run times past the cut', async () => {
  const world = makeWorld();
  for (const ms of [1_000, 2_000, 3_000]) world.table.push({ queue: 'agent-jobs', due: world.inMs(ms), kind: 'run' });
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client], maxDeadlinesPerQueue: 2 });
  waker.start(); await flush();
  await clock.advance(1_100);
  world.table.push({ queue: 'agent-jobs', due: world.inMs(58_900), kind: 'run' });
  client.notifyAt('agent-jobs', world.inMs(58_900));
  await clock.advance(2_000);
  const times = deadlinePollTimes(polls, 'agent-jobs');
  assert.ok(times.some((at) => at >= 3_000 && at < 3_100), `the 3 s run was polled (deadline polls at ${times})`);
  await clock.advance(57_100);
  assert.ok(deadlinePollTimes(polls, 'agent-jobs').some((at) => at >= 60_000 && at < 60_100), 'and the far one too');
  await waker.stop();
});

test('REGRESSION 3: many jobs at the same moment past the read limit do not hide later run times', async () => {
  const world = makeWorld();
  for (let i = 0; i < 5; i += 1) world.table.push({ queue: 'agent-jobs', due: world.inMs(1_000), kind: 'run' });
  world.table.push({ queue: 'agent-jobs', due: world.inMs(2_000), kind: 'run' });
  world.table.push({ queue: 'agent-jobs', due: world.inMs(2_020), kind: 'run' });
  world.table.push({ queue: 'agent-jobs', due: world.inMs(5_000), kind: 'run' });
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client], maxDeadlinesPerQueue: 3 });
  waker.start(); await flush();
  assert.equal(waker.pendingDeadlines('agent-jobs').length, 1, 'three equal run times: one moment');
  assert.notEqual(waker.horizon('agent-jobs'), null, 'the read was cut');
  await clock.advance(6_000);
  const times = deadlinePollTimes(polls, 'agent-jobs');
  for (const due of [1_000, 2_000, 5_000]) {
    assert.ok(times.some((at) => at >= due && at < due + 100), `run time ${due} polled (deadline polls at ${times})`);
  }
  const reads = client.queries.filter((query) => query.text === QUEUE_WAKE_UPCOMING_SQL);
  assert.ok(reads.length >= 2 && reads.length <= 4, `re-read only at horizons (${reads.length} reads)`);
  await waker.stop();
});

test('REGRESSION 3: a horizon re-read is followed by a poll, for run times that passed during the read', async () => {
  const world = makeWorld();
  for (const ms of [1_000, 2_000, 2_030]) world.table.push({ queue: 'agent-jobs', due: world.inMs(ms), kind: 'run' });
  const client = fakeClient(world);
  const order: string[] = [];
  const query = client.query.bind(client);
  client.query = async (text, values) => {
    if (text === QUEUE_WAKE_UPCOMING_SQL) order.push('read');
    return query(text, values);
  };
  const clock = world.clock;
  const waker = new QueueWaker({
    queues: ['agent-jobs'], connect: async () => client,
    poll: (_queue, reason) => { if (reason === 'deadline') order.push(`poll@${clock.now()}`); },
    fallbackMs: 10_000, disconnectedPollMs: 1_000, maxDeadlinesPerQueue: 2, deadlineSlackMs: 15, deadlineResolutionMs: 50,
    timers: clock.timers,
  });
  waker.start(); await flush();
  await clock.advance(2_100);
  assert.deepEqual(order, ['read', 'poll@1050', 'poll@2050', 'read', 'poll@2050'],
    'the horizon (2 s) polls, re-reads, then polls again at once');
  await waker.stop();
});

test('REGRESSION 3: notices beyond the cap lower the horizon and are recovered by the next read', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client], maxDeadlinesPerQueue: 2 });
  waker.start(); await flush();
  for (const ms of [3_000, 1_000, 2_000, 4_000]) {
    world.table.push({ queue: 'agent-jobs', due: world.inMs(ms), kind: 'run' });
    client.notifyAt('agent-jobs', world.inMs(ms));
  }
  assert.equal(waker.pendingDeadlines('agent-jobs').length, 2, 'memory stays capped');
  await clock.advance(4_200);
  const times = deadlinePollTimes(polls, 'agent-jobs');
  for (const due of [1_000, 2_000, 3_000, 4_000]) {
    assert.ok(times.some((at) => at >= due && at < due + 100), `run time ${due} polled (deadline polls at ${times})`);
  }
  await waker.stop();
});

test('REGRESSION 3: a reconnect re-reads with a fresh horizon; nothing cut before it is lost', async () => {
  const world = makeWorld();
  for (const ms of [1_000, 2_000, 3_000, 4_000]) world.table.push({ queue: 'scheduled-jobs', due: world.inMs(ms), kind: 'run' });
  const first = fakeClient(world);
  const second = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [first, second], maxDeadlinesPerQueue: 2 });
  waker.start(); await flush();
  await clock.advance(500);
  first.lose(new Error('gone'));
  await clock.advance(1_000); // reconnects at 1.5 s
  assert.equal(waker.state, 'listening');
  await clock.advance(3_000);
  const times = deadlinePollTimes(polls, 'scheduled-jobs');
  for (const due of [2_000, 3_000, 4_000]) {
    assert.ok(times.some((at) => at >= due && at < due + 100), `run time ${due} polled (deadline polls at ${times})`);
  }
  await waker.stop();
});

test('reply leases by job: a renewal replaces the lease end it moved, so the reply costs one poll, at its real end', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  client.notifyRaw(`agent-jobs:${world.inMs(1_000)}@reply-1`);
  await clock.advance(500);
  client.notifyRaw(`agent-jobs:${world.inMs(1_500)}@reply-1`); // renewed: now ends at 2 s
  assert.equal(waker.pendingLeases(), 1);
  await clock.advance(1_600);
  assert.deepEqual(deadlinePollTimes(polls, 'agent-jobs'), [2_050], 'no poll at the replaced end (1 s)');
  assert.equal(waker.pendingLeases(), 0);
  await waker.stop();
});

test('reply leases by job: a release cancels the lease end; a lease never released still polls at its end', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  client.notifyRaw(`agent-jobs:${world.inMs(1_000)}@reply-1`);
  client.notifyRaw(`agent-jobs:${world.inMs(1_200)}@reply-2`);
  await clock.advance(300);
  client.notifyRaw('agent-jobs:0@reply-1'); // completed
  assert.equal(waker.pendingLeases(), 1);
  await clock.advance(2_000);
  assert.deepEqual(deadlinePollTimes(polls, 'agent-jobs'), [1_250], 'only the lease that was never released polls');
  client.notifyRaw('agent-jobs:0@unknown'); // a release for a lease never heard: nothing happens
  await clock.advance(1_000);
  assert.equal(polls.length, 1);
  await waker.stop();
});

test('reply leases by job: a lease read at connect is cancelled by its release', async () => {
  const world = makeWorld();
  world.table.push({ queue: 'agent-jobs', due: world.inMs(1_000), kind: 'lease', id: 'reply-1' });
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  assert.equal(waker.pendingAdvisory(), 1, 'a read\'s lease row is an advisory check');
  client.notifyRaw('agent-jobs:0@reply-1');
  await clock.advance(2_000);
  assert.equal(deadlinePollTimes(polls, 'agent-jobs').length, 0);
  await waker.stop();
});

test('reply leases by job: an expired lease end polls at once; leases are not kept across a reconnect', async () => {
  const world = makeWorld();
  const first = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [first] });
  waker.start(); await flush(); polls.length = 0;
  first.notifyRaw(`agent-jobs:${world.inMs(-5)}@reply-1`);
  assert.deepEqual(polls.map((poll) => poll.reason), ['notify']);
  first.notifyRaw(`agent-jobs:${world.inMs(5_000)}@reply-2`);
  assert.equal(waker.pendingLeases(), 1);
  first.lose(new Error('gone'));
  await clock.advance(1_000); // reconnects; the read returns no held lease
  assert.equal(waker.state, 'listening');
  assert.equal(waker.pendingLeases(), 0, 'only what the reconnect read returns is kept');
  await waker.stop();
});

test('reads are serialized per listener: simultaneous horizons and a resync never overlap, and coalesce', async () => {
  const world = makeWorld();
  for (const queue of QUEUES) {
    for (const ms of [1_000, 2_000, 3_000]) world.table.push({ queue, due: world.inMs(ms), kind: 'run' });
  }
  const client = fakeClient(world);
  const clock = world.clock;
  const polls: Array<{ queue: string; at: number; reason: string }> = [];
  const waker = new QueueWaker({
    queues: QUEUES, connect: async () => client,
    poll: (queue, reason) => polls.push({ queue, at: clock.now(), reason }),
    fallbackMs: 60_000, disconnectedPollMs: 60_000, maxDeadlinesPerQueue: 2, deadlineSlackMs: 15, deadlineResolutionMs: 50,
    resyncMs: 2_050, timers: clock.timers,
  });
  waker.start(); await flush();
  assert.equal(waker.state, 'listening');
  assert.equal(waker.horizon('agent-jobs'), 2_050);
  assert.equal(waker.horizon('scheduled-jobs'), 2_050);
  const readsBefore = client.reads;
  client.hold = true;
  // Both horizons and the resync come due at 2050.
  await clock.advance(2_100);
  assert.equal(client.maxReadsInFlight, 1, 'never two reads at once on the listener');
  assert.equal(client.reads - readsBefore, 1, 'the horizons and the resync share one read');
  assert.equal(pollsOf(polls.filter((poll) => poll.at > 2_050), 'agent-jobs', 'deadline'), 0, 'post-read polls wait for the read');
  // Another horizon or resync while the read is in flight is queued, not sent.
  client.notifyAt('agent-jobs', world.inMs(100));
  await clock.advance(2_050);
  assert.equal(client.readsInFlight, 1);
  client.hold = false;
  client.held.shift()!();
  await flush(); await flush();
  assert.equal(client.maxReadsInFlight, 1, 'the queued read ran after the first, not beside it');
  for (const queue of QUEUES) {
    assert.ok(polls.some((poll) => poll.queue === queue && poll.reason === 'deadline' && poll.at >= 4_150),
      `${queue}: the post-read poll is kept`);
  }
  const times = (queue: string) => polls.filter((poll) => poll.queue === queue && poll.reason === 'deadline').map((poll) => poll.at);
  for (const queue of QUEUES) {
    assert.ok(times(queue).some((at) => at >= 3_000), `${queue}: the run time past the cut (3 s) was polled (${times(queue)})`);
  }
  await waker.stop();
});

test('reads are per listener: an old read left hanging by a lost connection never blocks the new one', async () => {
  const world = makeWorld();
  for (const ms of [1_000, 2_000, 3_000]) world.table.push({ queue: 'agent-jobs', due: world.inMs(ms), kind: 'run' });
  const first = fakeClient(world);
  const second = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [first, second], maxDeadlinesPerQueue: 2 });
  waker.start(); await flush();
  first.hold = true;
  await clock.advance(2_100); // the horizon (2050) read hangs on the first listener
  assert.equal(first.readsInFlight, 1);
  first.lose(new Error('gone'));
  // The second listener has its own horizon over fresh rows.
  // At 5-8 s from the start of the test (the clock is now at 2.1 s).
  const fromStart = (ms: number) => world.dbNow() - world.clock.now() + ms;
  for (const ms of [5_000, 6_000, 7_000, 8_000]) world.table.push({ queue: 'agent-jobs', due: fromStart(ms), kind: 'run' });
  await clock.advance(1_000); // reconnects
  assert.equal(waker.state, 'listening');
  const secondHorizon = waker.horizon('agent-jobs');
  assert.ok(secondHorizon !== null, 'the new read was cut too');
  const readsBefore = second.reads;
  await clock.advance(secondHorizon! - clock.now() + 50);
  assert.equal(second.reads - readsBefore, 1, 'the new horizon is read on the new listener');
  // The old read resolves late: nothing of it is applied or polled.
  const pollsBefore = polls.length;
  first.held.shift()!();
  await flush(); await flush();
  assert.equal(polls.length, pollsBefore, 'the stale read neither applies moments nor polls');
  await clock.advance(5_000);
  const times = deadlinePollTimes(polls, 'agent-jobs');
  for (const due of [5_000, 6_000, 7_000, 8_000]) {
    assert.ok(times.some((at) => at >= due && at < due + 100), `run time ${due} polled (deadline polls at ${times})`);
  }
  assert.equal(second.maxReadsInFlight, 1);
  await waker.stop();
});

test('fallback while listening: one poll per queue per fallback interval, no busy spin', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  await clock.advance(60_000);
  assert.equal(pollsOf(polls, 'agent-jobs', 'fallback'), 6);
  assert.equal(pollsOf(polls, 'scheduled-jobs', 'fallback'), 6);
  assert.equal(polls.length, 12, 'idle minute: 12 claim statements');
  assert.equal(client.queries.length, 2, 'the listener itself sends nothing while idle');
  await waker.stop();
});

test('steady idle statements, waker reads included, stay at most 24/min (80% under 120/min)', async () => {
  const oldPerMinute = QUEUES.length * (60_000 / 1_000);
  assert.equal(oldPerMinute, 120);
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  const readsBefore = client.queries.length;
  await clock.advance(60 * 60_000);
  const statements = polls.length + client.queries.length - readsBefore;
  const perMinute = statements / 60;
  assert.ok(client.queries.length - readsBefore >= 6, 'the clock resync reads ran (every 10 min)');
  assert.ok(perMinute <= 24, `${perMinute}/min`);
  assert.ok(perMinute <= oldPerMinute * 0.2);
  await waker.stop();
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
  const fast = polls.filter((poll) => poll.reason === 'fallback' && poll.queue === 'agent-jobs').length;
  assert.ok(fast >= 22, `disconnected: 1 s polling kept due accuracy (${fast} polls in 23 s)`);
  await waker.stop();
});

test('reconnect: a lost listener is destroyed, polling drops to 1 s, LISTEN and moments are restored', async () => {
  const world = makeWorld();
  world.table.push({ queue: 'scheduled-jobs', due: world.inMs(5_000), kind: 'run' });
  const first = fakeClient(world);
  const second = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [first, second] });
  waker.start(); await flush();
  first.notifyAt('agent-jobs', world.inMs(30_000)); // its row was claimed meanwhile: not in the table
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
  assert.deepEqual(waker.pendingDeadlines('agent-jobs'), [], 'moments are re-read, not carried over');
  assert.equal(waker.pendingDeadlines('scheduled-jobs').length, 1);
  first.lose(new Error('late event from the old connection'));
  assert.equal(waker.state, 'listening', 'events from a replaced connection are ignored');
  await waker.stop();
});

test('a failing LISTEN or read counts as a lost connection and retries', async () => {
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

test('stop destroys the listener, cancels every timer and polls nothing more', async () => {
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

test('REGRESSION 2 (SQL side): enqueue, retry, deferral and re-arm send another holder\'s lease; a reply claim or renewal always sends its own', async () => {
  const { readFileSync } = await import('node:fs');
  const queues = readFileSync(new URL('../src/lib/queues.ts', import.meta.url), 'utf8');
  const body = (from: string, to: string) => queues.slice(queues.indexOf(from), queues.indexOf(to));
  assert.match(body('export async function enqueue(', 'export async function enqueueOrRearmFailed'), /queueWakeHolderLease\(sql`queued`\)/);
  assert.match(body('export async function enqueueOrRearmFailed', 'export async function dequeueJob'), /queueWakeHolderLease\(sql`rearmed`\)/);
  assert.match(body('export async function failJob', 'async function noticeFailedAgentReply'), /queueWakeHolderLease\(sql`settled`\)/);
  assert.match(body('export async function deferJob', 'export async function ensureCronJob'), /queueWakeHolderLease\(sql`deferred`\)/);
  // A claim or renewal always sends a reply's lease end: a waiter still
  // uncommitted when the claim or renewal ran is invisible to it, and the
  // claim or renewal is invisible to that waiter's enqueue (two transactions).
  assert.match(body('export async function dequeueJob', 'export async function renewJobLease'), /queueWakeReplyLease\(sql`claimed`\)/);
  assert.match(body('export async function renewJobLease', 'export async function completeJob'), /queueWakeReplyLease\(sql`renewed`\)/);
  const helpers = readFileSync(new URL('../src/lib/queue-wake-sql.ts', import.meta.url), 'utf8');
  const start = helpers.indexOf('export function queueWakeReplyLease');
  assert.ok(start >= 0, 'queueWakeReplyLease exists');
  const reply = helpers.slice(start).split(/\r?\n\}\r?\n/)[0]!;
  assert.doesNotMatch(reply, /EXISTS|waiting\./, 'the lease end is sent without looking for a waiter');
  assert.match(reply, /lock_expires_at/);
  assert.doesNotMatch(queues, /queueWakeLeaseRenewed/, 'no claim or renewal depends on a visible waiter');
  const holder = helpers.slice(helpers.indexOf('export function queueWakeHolderLease')).split(/\r?\n\}\r?\n/)[0]!;
  assert.match(holder, /holder\.id <> \$\{row\}\.id/, 'a retried or deferred reply never sends its own old lease');
  assert.match(QUEUE_WAKE_UPCOMING_SQL, /holder\.lock_expires_at/, 'the startup and reconnect read includes holder leases');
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

test('payloads: a run time due when written says so (!); a waiter\'s view of a holder\'s lease is a hint (~)', () => {
  assert.deepEqual(parseQueueWakePayload('agent-jobs:1700000000123!'), { queue: 'agent-jobs', dueMs: 1_700_000_000_123, dueNow: true });
  assert.deepEqual(parseQueueWakePayload('agent-jobs:1700000000123~job-1'),
    { queue: 'agent-jobs', dueMs: 1_700_000_000_123, leaseId: 'job-1', hint: true });
  assert.equal(parseQueueWakePayload('agent-jobs:0~job-1'), null, 'only the holder itself releases');
  assert.equal(parseQueueWakePayload('agent-jobs:12!!'), null);
  assert.equal(parseQueueWakePayload('agent-jobs:12~'), null);
  assert.equal(parseQueueWakePayload('agent-jobs:12@a~b'), null);
});

test('writer SQL: due-now marker on run times, hint marker on a waiter\'s holder lease, plain @ only from the holder', () => {
  const source = readFileSync(new URL('../src/lib/queue-wake-sql.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const fn = (name: string) => {
    const start = source.indexOf(`export function ${name}(`);
    assert.ok(start >= 0, name);
    return source.slice(start, source.indexOf('\n}\n', start));
  };
  assert.match(fn('queueWakeNotify'), /CASE WHEN \(\$\{at\}\)::timestamptz <= now\(\) THEN '!' ELSE '' END/,
    'a run time due at write says so');
  assert.match(fn('queueWakeHolderLease'), /queueWakeNotify\(sql`holder\.queue`, sql`holder\.lock_expires_at`, sql`holder\.id`, '~'\)/,
    'a waiter sends the holder lease as a hint');
  assert.match(fn('queueWakeReplyLease'), /queueWakeNotify\(sql`\$\{row\}\.queue`, sql`\$\{row\}\.lock_expires_at`, sql`\$\{row\}\.id`\)/,
    'the holder sends its own lease end (@)');
});

test('due-now: a notice for a job due when written polls at once even when the clock sample was taken late (proof of the deadline path)', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  client.hold = true; // the first read's clock sample is taken, then delivered 20 ms later
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start();
  await flush();
  await clock.advance(20);
  client.hold = false;
  client.held.shift()!();
  await flush();
  assert.equal(waker.state, 'listening');
  polls.length = 0;
  // Proof: the job's run time is the database clock at write, delivered at
  // once. The offset is short by the read's 20 ms, so it maps to the future
  // and takes the run-time path (a timer, rounded up) instead of polling.
  client.notifyAt('agent-jobs', world.dbNow());
  assert.equal(pollsOf(polls, 'agent-jobs', 'notify'), 0, 'cause: a zero-delay job looks briefly future');
  assert.equal(waker.pendingDeadlines('agent-jobs').length, 1, 'cause: armed as a run time');
  // The writer knows the row is due: the notice says so, and polls at once.
  client.notifyRaw(`agent-jobs:${world.dbNow()}!`);
  assert.deepEqual(polls.map((poll) => [poll.queue, poll.reason]), [['agent-jobs', 'notify']]);
  await waker.stop();
});

test('stale holder hints: a waiter\'s older view of a lease never replaces a renewal (future or passed)', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  const t1 = world.inMs(3_000);
  const t2 = world.inMs(4_000);
  client.notifyRaw(`agent-jobs:${t1}@H`); // the claim
  client.notifyRaw(`agent-jobs:${t2}@H`); // the renewal, which commits first
  client.notifyRaw(`agent-jobs:${t1}~H`); // the waiter, which read the old end, commits later
  assert.equal(waker.pendingLeases(), 1);
  await clock.advance(3_500);
  assert.equal(pollsOf(polls, 'agent-jobs', 'deadline'), 0, 'no poll at the stale end while the holder holds');
  client.notifyRaw(`agent-jobs:${t1}~H`); // the stale view again, now passed
  assert.equal(polls.length, 0, 'a passed stale view polls nothing');
  await clock.advance(600);
  assert.deepEqual(polls.map((poll) => [poll.queue, poll.reason]), [['agent-jobs', 'deadline']], 'woken at the renewed end');
  await waker.stop();
});

test('holder hints: a hint is a lease end when the holder\'s own notice was missed; it never revives a released holder', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  client.notifyRaw(`agent-jobs:${world.inMs(1_000)}~H`); // only the waiter's view of H
  assert.equal(waker.pendingLeases(), 0, 'not a lease end: only the holder sets one');
  assert.equal(waker.pendingAdvisory(), 1, 'an advisory check at its view of H\'s end');
  await clock.advance(1_100);
  assert.deepEqual(polls.map((poll) => poll.reason), ['deadline'], 'polled when it ends');
  polls.length = 0;
  const end = world.inMs(2_000);
  client.notifyRaw(`agent-jobs:${end}@R`);
  client.notifyRaw('agent-jobs:0@R'); // R finished
  client.notifyRaw(`agent-jobs:${end}~R`); // a waiter that read R running commits after
  assert.equal(waker.pendingLeases(), 0, 'a released holder is not revived by a later hint');
  await clock.advance(2_500);
  assert.equal(polls.length, 0, 'nothing at its old end');
  client.notifyRaw(`agent-jobs:${world.inMs(1_000)}@R`); // R reclaimed: a new attempt
  client.notifyRaw(`agent-jobs:${world.inMs(1_000)}~R`); // a waiter of the new attempt
  assert.equal(waker.pendingLeases(), 1, 'a new claim of the same job is tracked again');
  await waker.stop();
});

test('settlement race: a waiter committed between the holder\'s settling statement and its commit is woken by the release', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  const end = world.inMs(30_000);
  client.notifyRaw(`agent-jobs:${end}@H`); // H claimed
  client.notifyRaw(`agent-jobs:${world.dbNow()}!`); // the waiter commits first: polls, still blocked by H
  client.notifyRaw(`agent-jobs:${end}~H`); // its view of H: a reply waits for H
  polls.length = 0;
  client.notifyRaw('agent-jobs:0@H'); // H commits: its statement did not see the waiter
  assert.deepEqual(polls.map((poll) => [poll.queue, poll.reason]), [['agent-jobs', 'notify']], 'the space is free: poll now');
  assert.equal(waker.pendingLeases(), 0);
  // The other order: H commits first, then the waiter (its own notice polls).
  polls.length = 0;
  client.notifyRaw(`agent-jobs:${end}@K`);
  client.notifyRaw('agent-jobs:0@K');
  assert.equal(polls.length, 0, 'no reply was known to wait: a release polls nothing');
  client.notifyRaw(`agent-jobs:${world.dbNow()}!`);
  client.notifyRaw(`agent-jobs:${end}~K`);
  assert.deepEqual(polls.map((poll) => poll.reason), ['notify'], 'the waiter\'s own notice, once');
  assert.equal(waker.pendingLeases(), 0);
  await waker.stop();
});

test('a read in flight never replaces a renewal or revives a release that arrived while it ran', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client], resyncMs: 1_000 });
  waker.start(); await flush(); polls.length = 0;
  const h = { queue: 'agent-jobs', kind: 'lease' as const, id: 'H', due: world.inMs(4_000) };
  const r = { queue: 'agent-jobs', kind: 'lease' as const, id: 'R', due: world.inMs(4_000) };
  world.table.push(h, r);
  client.hold = true;
  await clock.advance(1_000); // the resync read is sent: H and R end 3 s from now
  assert.equal(client.held.length, 1);
  h.due = world.inMs(5_000);
  client.notifyRaw(`agent-jobs:${h.due}@H`); // H renewed after the read's snapshot
  world.table.splice(world.table.indexOf(r), 1);
  client.notifyRaw('agent-jobs:0@R'); // R finished after the read's snapshot
  client.hold = false;
  client.held.shift()!();
  await flush();
  assert.equal(waker.pendingLeases(), 1, 'only H, at its renewed end');
  await clock.advance(4_900); // past the snapshot's end (4 000), short of the renewed end (6 000)
  assert.equal(pollsOf(polls, 'agent-jobs', 'deadline'), 0, 'nothing at the snapshot\'s old end');
  await clock.advance(200);
  assert.equal(pollsOf(polls, 'agent-jobs', 'deadline'), 1, 'woken at the renewed end');
  await waker.stop();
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

const NEW_ONLY_PAYLOADS = ['agent-jobs:1700000000123!', 'agent-jobs:1700000000123~5d3c-11ef', 'agent-jobs:0!@5d3c-11ef'];
const SHARED_PAYLOADS = ['agent-jobs:1700000000123', 'scheduled-jobs:1700000000123@5d3c-11ef', 'agent-jobs:0@5d3c-11ef',
  'queue-reliability:abc:1500'];

test('mixed versions: the previous worker ignores every new notice shape (no throw), so its 10 s fallback claims those jobs', () => {
  for (const payload of NEW_ONLY_PAYLOADS) assert.equal(parseQueueWakePayloadV657878e(payload), null, payload);
});

test('mixed versions: this worker reads every notice the previous writers send exactly as the previous worker did', () => {
  for (const payload of SHARED_PAYLOADS) assert.deepEqual(parseQueueWakePayload(payload), parseQueueWakePayloadV657878e(payload), payload);
});

test('payload size: the largest notice for the real queues and job ids is far under the 8000-byte NOTIFY limit; the writer guards the rest', () => {
  const queues = readFileSync(new URL('../src/lib/queues.ts', import.meta.url), 'utf8');
  const block = queues.slice(queues.indexOf('export const QUEUE_NAMES'), queues.indexOf('} as const;'));
  const names = [...block.matchAll(/:\s*'([^']+)'/g)].map((m) => m[1]!);
  assert.deepEqual(names.sort(), ['agent-jobs', 'scheduled-jobs']);
  const id = 'a'.repeat(64); // the longest id a notice carries (longer ids are sent without one)
  const shapes = names.flatMap((queue) => [`${queue}:${'9'.repeat(15)}!`, `${queue}:${'9'.repeat(15)}@${id}`,
    `${queue}:${'9'.repeat(15)}~${id}`, `${queue}:0!@${id}`]);
  const largest = Math.max(...shapes.map((shape) => Buffer.byteLength(shape, 'utf8')));
  console.log(`[speed-queue-wake] largest notice payload: ${largest} bytes (limit 7999)`);
  assert.equal(largest, 'scheduled-jobs'.length + 1 + 15 + 1 + 64);
  assert.ok(largest < 200);
  for (const shape of shapes) assert.ok(parseQueueWakePayload(shape), shape);
  assert.equal(parseQueueWakePayload(`agent-jobs:12@${'a'.repeat(65)}`), null, 'a longer id is never sent with the id');
  const helpers = readFileSync(new URL('../src/lib/queue-wake-sql.ts', import.meta.url), 'utf8');
  assert.match(helpers, /octet_length\(\$\{payload\}\) < 8000/, 'an oversized payload is not sent (the fallback claims the job)');
  assert.match(helpers, /\^\[A-Za-z0-9-\]\{1,64\}\$/, 'an id the worker cannot read is not sent as one');
});

test('payloads: a release that saw a waiting reply carries the wake itself (0!@id)', async () => {
  assert.deepEqual(parseQueueWakePayload('agent-jobs:0!@H'), { queue: 'agent-jobs', dueMs: 0, dueNow: true, leaseId: 'H' });
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  client.notifyRaw(`agent-jobs:${world.inMs(30_000)}@H`);
  client.notifyRaw('agent-jobs:0!@H');
  assert.deepEqual(polls.map((poll) => [poll.queue, poll.reason]), [['agent-jobs', 'notify']], 'one poll, not two');
  assert.equal(waker.pendingLeases(), 0);
  await waker.stop();
});

test('reclaim at a shorter lease: a stale hint of the old attempt never moves the new attempt\'s end later', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  client.notifyRaw(`agent-jobs:${world.inMs(30_000)}@A`); // attempt 1, 30 s
  client.notifyRaw('agent-jobs:0@A'); // deferred / released
  client.notifyRaw(`agent-jobs:${world.inMs(5_000)}@A`); // attempt 2 of the same job, shorter
  client.notifyRaw(`agent-jobs:${world.inMs(30_000)}~A`); // a waiter that read attempt 1 commits late
  await clock.advance(5_100);
  assert.deepEqual(deadlinePollTimes(polls, 'agent-jobs'), [5_050], 'woken at the new attempt\'s end');
  await waker.stop();
});

test('reclaim at a shorter lease: a read that ran across it never moves the new attempt\'s end later', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client], resyncMs: 1_000 });
  waker.start(); await flush(); polls.length = 0;
  const a = { queue: 'agent-jobs', kind: 'lease' as const, id: 'A', due: world.inMs(30_000) };
  world.table.push(a);
  client.notifyRaw(`agent-jobs:${a.due}@A`);
  client.hold = true;
  await clock.advance(1_000); // the resync read is sent: A ends at 30 s
  client.notifyRaw('agent-jobs:0@A');
  a.due = world.inMs(4_000); // reclaimed: ends at 5 s
  client.notifyRaw(`agent-jobs:${a.due}@A`);
  client.hold = false;
  client.held.shift()!();
  await flush();
  await clock.advance(4_100);
  assert.deepEqual(deadlinePollTimes(polls, 'agent-jobs'), [5_050], 'woken at the new attempt\'s end');
  await waker.stop();
});

test('an earlier advisory check (a read\'s old view) never loses the holder\'s later end', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  world.table.push({ queue: 'agent-jobs', kind: 'lease', id: 'H', due: world.inMs(1_000) });
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0; // the connect read saw H ending at 1 s
  client.notifyRaw(`agent-jobs:${world.inMs(3_000)}@H`); // its renewal
  await clock.advance(3_100);
  assert.deepEqual(deadlinePollTimes(polls, 'agent-jobs'), [1_050, 3_050], 'the advisory check, then the true end');
  await waker.stop();
});

test('horizon: run times cut while a read was in flight are not forgotten when that read returns', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client], resyncMs: 3_000, maxDeadlinesPerQueue: 2 });
  waker.start(); await flush(); polls.length = 0;
  client.hold = true;
  await clock.advance(3_000); // a resync read is sent: its snapshot is empty
  const due = [world.inMs(1_000), world.inMs(2_000), world.inMs(3_000)];
  for (const at of due) {
    world.table.push({ queue: 'agent-jobs', kind: 'run', due: at });
    client.notifyAt('agent-jobs', at); // three committed while it runs; the third is cut
  }
  assert.equal(waker.horizon('agent-jobs'), 5_050);
  client.hold = false;
  client.held.shift()!();
  await flush();
  assert.equal(waker.horizon('agent-jobs'), 5_050, 'the cut is kept');
  await clock.advance(3_100);
  assert.deepEqual([...new Set(deadlinePollTimes(polls, 'agent-jobs'))], [4_050, 5_050, 6_050],
    'every run time polls, the third after its refill');
  await clock.advance(4_000);
  assert.ok(pollsOf(polls, 'agent-jobs', 'fallback') >= 1, 'and the fallback polls whatever the moments say');
  await waker.stop();
});

test('bounded: notices before the first read are bounded; past the bound a second read covers them', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  client.hold = true;
  const { waker, polls, clock } = harness(world, { clients: [client], maxDeadlinesPerQueue: 2 });
  waker.start();
  await flush();
  for (let i = 1; i <= 6; i += 1) {
    const at = world.inMs(i * 1_000);
    world.table.push({ queue: 'agent-jobs', kind: 'run', due: at });
    client.notifyAt('agent-jobs', at);
  }
  client.hold = false;
  client.held.shift()!();
  await flush();
  assert.equal(client.reads, 2, 'past the bound, the notices are dropped and the queues read again');
  polls.length = 0;
  await clock.advance(6_100);
  assert.deepEqual([...new Set(deadlinePollTimes(polls, 'agent-jobs'))], [1_050, 2_050, 3_050, 4_050, 5_050, 6_050], 'none lost');
  await waker.stop();
});

test('bounded: a tiny cap loses no job and no fallback; reads, leases and waiting marks stay bounded', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  for (let i = 0; i < 6; i += 1) world.table.push({ queue: 'agent-jobs', kind: 'lease', id: `R${i}`, due: world.inMs(2_000 + i * 100) });
  const { waker, polls, clock } = harness(world, { clients: [client], maxDeadlinesPerQueue: 1 });
  waker.start(); await flush(); polls.length = 0;
  assert.ok(waker.pendingDeadlines('agent-jobs').length <= 1, 'a read of many leases is bounded');
  for (let i = 0; i < 6; i += 1) client.notifyRaw(`agent-jobs:${world.inMs(5_000 + i * 100)}@H${i}`);
  assert.ok(waker.pendingLeases() <= 2, 'lease ends bounded');
  for (let i = 0; i < 6; i += 1) client.notifyRaw(`agent-jobs:${world.inMs(5_000 + i * 100)}~H${i}`);
  for (let i = 0; i < 6; i += 1) client.notifyRaw(`agent-jobs:0@H${i}`);
  assert.ok(pollsOf(polls, 'agent-jobs', 'notify') <= 6);
  await clock.advance(10_000);
  assert.ok(pollsOf(polls, 'agent-jobs', 'fallback') >= 1, 'every waiter is checked within the 10 s fallback');
  assert.ok(waker.pendingLeases() <= 2);
  await waker.stop();
});

test('shorter renewal: a stale hint or read of the longer end never moves the renewed end later', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client], resyncMs: 1_000 });
  waker.start(); await flush(); polls.length = 0;
  const h = { queue: 'agent-jobs', kind: 'lease' as const, id: 'H', due: world.inMs(30_000) };
  world.table.push(h);
  client.notifyRaw(`agent-jobs:${h.due}@H`); // claimed for 30 s
  client.hold = true;
  await clock.advance(1_000); // a resync read is sent: H ends at 30 s
  h.due = world.inMs(4_000);
  client.notifyRaw(`agent-jobs:${h.due}@H`); // renewed shorter: ends at 5 s
  client.notifyRaw(`agent-jobs:${world.inMs(29_000)}~H`); // a waiter that read the 30 s end commits late
  client.hold = false;
  client.held.shift()!();
  await flush();
  await clock.advance(4_100);
  assert.deepEqual(deadlinePollTimes(polls, 'agent-jobs'), [5_050], 'woken at the renewed end');
  await waker.stop();
});

test('horizon moving forward: a stale far read never moves a nearer cut later, nor loses a dropped run time', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client], resyncMs: 3_000, maxDeadlinesPerQueue: 2 });
  waker.start(); await flush(); polls.length = 0;
  for (const ms of [20_000, 20_100, 20_200]) world.table.push({ queue: 'agent-jobs', kind: 'run', due: world.inMs(ms) });
  client.hold = true;
  await clock.advance(3_000); // the resync read is sent: full, far and clustered (H_far at 20 100)
  const near = [world.inMs(500), world.inMs(1_000), world.inMs(1_500)];
  for (const at of near) {
    world.table.push({ queue: 'agent-jobs', kind: 'run', due: at });
    client.notifyAt('agent-jobs', at); // nearer, while it runs: the third is cut, H_near at 4 050
  }
  assert.equal(waker.horizon('agent-jobs'), 4_050);
  await clock.advance(600); // the first fires: the list has room again
  assert.deepEqual(deadlinePollTimes(polls, 'agent-jobs'), [3_550]);
  client.hold = false;
  client.held.shift()!(); // the stale read returns with H_far
  await flush();
  assert.equal(waker.horizon('agent-jobs'), 4_050, 'H_near is not moved later');
  await clock.advance(1_100);
  assert.deepEqual([...new Set(deadlinePollTimes(polls, 'agent-jobs'))], [3_550, 4_050, 4_550],
    'the dropped run time is read again at H_near and polled');
  await waker.stop();
});

test('an expired holder lease on arrival polls at once, and a later stale view of it adds nothing', async () => {
  const world = makeWorld();
  const client = fakeClient(world);
  const { waker, polls, clock } = harness(world, { clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  client.notifyRaw(`agent-jobs:${world.inMs(-10)}@H`);
  assert.deepEqual(polls.map((poll) => poll.reason), ['notify'], 'expired on arrival: claim now');
  client.notifyRaw(`agent-jobs:${world.inMs(-20)}~H`);
  await clock.advance(1_000);
  assert.equal(polls.length, 1);
  assert.equal(waker.pendingLeases() + waker.pendingAdvisory(), 0);
  await waker.stop();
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
  const WAKE = /\b(?:notifyQueueWake|queueWakeNotify|queueWakeReplyLease|queueWakeReplyRelease|queueWakeReturning)\(/;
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
    // queues.ts: enqueue, re-arm, claim (reply lease), renewal (reply lease), complete (reply release and
    // a same-space waiter), fail (retry run time), defer, cron, stale recovery; prune is a DELETE.
    'lib/queues.ts': ['wake', 'wake', 'wake', 'wake', 'wake', 'wake', 'wake', 'wake', 'wake'],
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

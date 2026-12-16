// Job queue wake-up (pure part): the worker wakes on the queue's LISTEN
// channel and on known claimable moments, with a slow fallback poll, instead
// of polling every queue every second. No database: a fake table, a fake
// database clock, a fake listen connection and fake timers drive every case.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  QUEUE_WAKE_CHANNEL,
  QUEUE_WAKE_UPCOMING_SQL,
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
  const table: Array<{ queue: string; due: number; kind: 'run' | 'lease' }> = [];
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
        for (const r of [...runs, ...leases]) rows.push({ db_now_ms: String(now), queue, due_ms: String(r.due), kind: r.kind });
      }
      if (rows.length === 0) rows.push({ db_now_ms: String(now), queue: null, due_ms: null, kind: null });
      return { rows };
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
  clients?: Array<FakeClient | Error>;
  fallbackMs?: number;
  disconnectedPollMs?: number;
  maxDeadlinesPerQueue?: number;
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

test('REGRESSION 2 (SQL side): enqueue, retry, deferral and re-arm send the holder lease; claim and renewal send the new end', async () => {
  const { readFileSync } = await import('node:fs');
  const queues = readFileSync(new URL('../src/lib/queues.ts', import.meta.url), 'utf8');
  const body = (from: string, to: string) => queues.slice(queues.indexOf(from), queues.indexOf(to));
  assert.match(body('export async function enqueue(', 'export async function enqueueOrRearmFailed'), /queueWakeHolderLease\(sql`queued`\)/);
  assert.match(body('export async function enqueueOrRearmFailed', 'export async function dequeueJob'), /queueWakeHolderLease\(sql`rearmed`\)/);
  assert.match(body('export async function failJob', 'async function noticeFailedAgentReply'), /queueWakeHolderLease\(sql`settled`\)/);
  assert.match(body('export async function deferJob', 'export async function ensureCronJob'), /queueWakeHolderLease\(sql`deferred`\)/);
  assert.match(body('export async function renewJobLease', 'export async function completeJob'), /queueWakeLeaseRenewed\(sql`renewed`\)/);
  // Two replies already pending when the first is claimed: neither enqueue saw
  // a holder, so the claim itself sends the new lease end (only when a reply
  // waits, and inside the claim statement: no extra idle statement).
  assert.match(body('export async function dequeueJob', 'export async function renewJobLease'), /queueWakeLeaseRenewed\(sql`claimed`\)/);
  assert.match(QUEUE_WAKE_UPCOMING_SQL, /holder\.lock_expires_at/, 'the startup and reconnect read includes holder leases');
});

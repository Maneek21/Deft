// Job queue wake-up (pure part): the worker wakes on the queue's LISTEN
// channel and on known run times, with a slow fallback poll, instead of
// polling every queue every second. No database: a fake listen connection
// and fake timers drive every case.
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

type FakeClient = QueueWakeListenClient & {
  queries: Array<{ text: string; values?: unknown[] }>;
  released: Array<Error | true>;
  notify(payload: string, channel?: string): void;
  lose(error?: Error): void;
};

function fakeClient(upcoming: Array<{ queue: string; delay_ms: number | string }> = [], opts?: { failListen?: boolean }): FakeClient {
  let onNotification: ((payload: string | undefined, channel: string) => void) | undefined;
  let onLost: ((error?: Error) => void) | undefined;
  const client: FakeClient = {
    queries: [],
    released: [],
    async query(text, values) {
      client.queries.push({ text, values });
      if (text.startsWith('LISTEN') && opts?.failListen) throw new Error('listen failed');
      if (text === QUEUE_WAKE_UPCOMING_SQL) {
        const wanted = new Set((values?.[0] as string[]) ?? []);
        return { rows: upcoming.filter((row) => wanted.has(row.queue)) };
      }
      return { rows: [] };
    },
    onNotification(listener) { onNotification = listener; },
    onLost(listener) { onLost = listener; },
    release(reason) { client.released.push(reason); },
    notify(payload, channel = QUEUE_WAKE_CHANNEL) { onNotification?.(payload, channel); },
    lose(error) { onLost?.(error); },
  };
  return client;
}

function harness(options?: {
  clients?: Array<FakeClient | Error>;
  fallbackMs?: number;
  disconnectedPollMs?: number;
  maxDeadlinesPerQueue?: number;
}) {
  const clock = fakeTimers();
  const polls: Array<{ queue: string; at: number; reason: string }> = [];
  const clients = [...(options?.clients ?? [fakeClient()])];
  const handed: FakeClient[] = [];
  let connects = 0;
  const waker = new QueueWaker({
    queues: QUEUES,
    connect: async () => {
      connects += 1;
      const next = clients.shift() ?? fakeClient();
      if (next instanceof Error) throw next;
      handed.push(next);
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
  return { waker, clock, polls, handed, connects: () => connects };
}

const pollsOf = (polls: Array<{ queue: string; reason: string }>, queue: string, reason?: string) =>
  polls.filter((poll) => poll.queue === queue && (!reason || poll.reason === reason)).length;

test('payloads carry the queue (which may contain a colon) and a whole delay in ms', () => {
  assert.deepEqual(parseQueueWakePayload('agent-jobs:0'), { queue: 'agent-jobs', delayMs: 0 });
  assert.deepEqual(parseQueueWakePayload('queue-reliability:abc:1500'), { queue: 'queue-reliability:abc', delayMs: 1500 });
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

test('start polls every queue at once, LISTENs, reads upcoming run times, then polls again', async () => {
  const client = fakeClient();
  const { waker, polls } = harness({ clients: [client] });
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

test('a due notification polls only its own queue, at once', async () => {
  const client = fakeClient();
  const { waker, polls } = harness({ clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  client.notify('agent-jobs:0');
  assert.deepEqual(polls.map((poll) => [poll.queue, poll.reason]), [['agent-jobs', 'notify']]);
  client.notify('scheduled-jobs:3', 'some_other_channel');
  client.notify('unknown-queue:0');
  client.notify('garbage');
  assert.equal(polls.length, 1, 'other channels, unknown queues and bad payloads are ignored');
  await waker.stop();
});

test('explicit deadline: a delayed job polls at its run time, never before, within 1 s', async () => {
  const client = fakeClient();
  const { waker, polls, clock } = harness({ clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  client.notify('scheduled-jobs:2500');
  await clock.advance(2_499);
  assert.equal(pollsOf(polls, 'scheduled-jobs', 'deadline'), 0, 'never early');
  await clock.advance(100);
  assert.equal(pollsOf(polls, 'scheduled-jobs', 'deadline'), 1, 'on time: within slack plus rounding');
  const late = polls.find((poll) => poll.reason === 'deadline')!.at - 2_500;
  assert.ok(late >= 0 && late < 100, `deadline poll ${late} ms after due`);
  assert.equal(pollsOf(polls, 'agent-jobs'), 0);
  await waker.stop();
});

test('an earlier deadline that arrives later still fires first; same-moment deadlines share one poll', async () => {
  const client = fakeClient();
  const { waker, polls, clock } = harness({ clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  client.notify('agent-jobs:60000');
  client.notify('agent-jobs:1000');
  client.notify('agent-jobs:1010');
  await clock.advance(1_100);
  assert.equal(pollsOf(polls, 'agent-jobs', 'deadline'), 1, 'two run times 10 ms apart: one poll');
  assert.deepEqual(waker.pendingDeadlines('agent-jobs').length, 1, 'the 60 s run time is still armed');
  await waker.stop();
});

test('deadlines read on connect are armed (jobs already in the table with a future run time)', async () => {
  const client = fakeClient([
    { queue: 'scheduled-jobs', delay_ms: '4000' },
    { queue: 'agent-jobs', delay_ms: 700 },
  ]);
  const { waker, polls, clock } = harness({ clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  await clock.advance(800);
  assert.equal(pollsOf(polls, 'agent-jobs', 'deadline'), 1);
  await clock.advance(3_300);
  assert.equal(pollsOf(polls, 'scheduled-jobs', 'deadline'), 1);
  await waker.stop();
});

test('a capped deadline list re-reads upcoming run times when it drains', async () => {
  const client = fakeClient();
  const { waker, polls, clock } = harness({ clients: [client], maxDeadlinesPerQueue: 2 });
  waker.start(); await flush();
  client.notify('agent-jobs:1000');
  client.notify('agent-jobs:2000');
  client.notify('agent-jobs:3000');
  assert.equal(waker.pendingDeadlines('agent-jobs').length, 2);
  const before = client.queries.filter((query) => query.text === QUEUE_WAKE_UPCOMING_SQL).length;
  await clock.advance(1_100);
  assert.equal(client.queries.filter((query) => query.text === QUEUE_WAKE_UPCOMING_SQL).length, before,
    'no re-read while the list still holds a run time');
  await clock.advance(1_000);
  const reads = client.queries.filter((query) => query.text === QUEUE_WAKE_UPCOMING_SQL);
  assert.equal(reads.length, before + 1, 'drained after truncation: one re-read');
  assert.deepEqual(reads.at(-1)!.values, [['agent-jobs'], 2]);
  assert.ok(pollsOf(polls, 'agent-jobs', 'deadline') >= 2);
  await waker.stop();
});

test('fallback while listening: one poll per queue per fallback interval, no busy spin', async () => {
  const client = fakeClient();
  const { waker, polls, clock } = harness({ clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  await clock.advance(60_000);
  assert.equal(pollsOf(polls, 'agent-jobs', 'fallback'), 6);
  assert.equal(pollsOf(polls, 'scheduled-jobs', 'fallback'), 6);
  assert.equal(polls.length, 12, 'idle minute: 12 claim statements');
  assert.equal(client.queries.length, 2, 'the listener itself sends nothing while idle');
  await waker.stop();
});

test('steady idle claim statements drop by at least 80% against the 1 s loop (120/min)', async () => {
  const oldPerMinute = QUEUES.length * (60_000 / 1_000);
  assert.equal(oldPerMinute, 120);
  const client = fakeClient();
  const { waker, polls, clock } = harness({ clients: [client] });
  waker.start(); await flush(); polls.length = 0;
  await clock.advance(10 * 60_000);
  const newPerMinute = (polls.length + client.queries.length - 2) / 10;
  assert.ok(newPerMinute <= oldPerMinute * 0.2, `${newPerMinute}/min is not 80% under ${oldPerMinute}/min`);
  await waker.stop();
});

test('connect failures retry with growing, capped backoff and poll every second meanwhile', async () => {
  const { waker, polls, clock, connects } = harness({
    clients: [new Error('down'), new Error('down'), new Error('down'), new Error('down'), new Error('down'), fakeClient()],
  });
  waker.start(); await flush();
  assert.equal(connects(), 1);
  assert.equal(waker.state, 'disconnected');
  polls.length = 0;
  await clock.advance(1_000); // retry 2 after 1 s
  assert.equal(connects(), 2);
  await clock.advance(2_000); // retry 3 after 2 s
  assert.equal(connects(), 3);
  await clock.advance(4_000); // retry 4 after 4 s
  assert.equal(connects(), 4);
  await clock.advance(8_000); // retry 5 after 8 s (cap)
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

test('reconnect: a lost listener is destroyed, polling drops to 1 s, LISTEN and run times are restored', async () => {
  const first = fakeClient();
  const second = fakeClient([{ queue: 'scheduled-jobs', delay_ms: 5_000 }]);
  const { waker, polls, clock } = harness({ clients: [first, second] });
  waker.start(); await flush();
  first.notify('agent-jobs:30000');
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
  assert.deepEqual(waker.pendingDeadlines('agent-jobs'), [], 'run times are re-read, not carried over');
  assert.equal(waker.pendingDeadlines('scheduled-jobs').length, 1);
  first.lose(new Error('late event from the old connection'));
  assert.equal(waker.state, 'listening', 'events from a replaced connection are ignored');
  await waker.stop();
});

test('a failing LISTEN or run-time read counts as a lost connection and retries', async () => {
  const bad = fakeClient([], { failListen: true });
  const good = fakeClient();
  const { waker, clock, connects } = harness({ clients: [bad, good] });
  waker.start(); await flush();
  assert.equal(waker.state, 'disconnected');
  assert.equal(bad.released.length, 1);
  await clock.advance(1_000);
  assert.equal(connects(), 2);
  assert.equal(waker.state, 'listening');
  await waker.stop();
});

test('stop destroys the listener, cancels every timer and polls nothing more', async () => {
  const client = fakeClient();
  const { waker, polls, clock } = harness({ clients: [client] });
  waker.start(); await flush();
  client.notify('agent-jobs:5000');
  await waker.stop();
  assert.deepEqual(client.released, [true]);
  assert.equal(waker.state, 'stopped');
  assert.equal(clock.pendingCount(), 0, 'no timers left');
  polls.length = 0;
  client.notify('agent-jobs:0');
  await clock.advance(60_000);
  assert.equal(polls.length, 0);
});

test('a connect that finishes after stop is released at once', async () => {
  const clock = fakeTimers();
  let resolveConnect!: (client: QueueWakeListenClient) => void;
  const client = fakeClient();
  const waker = new QueueWaker({
    queues: QUEUES,
    connect: () => new Promise((resolve) => { resolveConnect = resolve; }),
    poll: () => undefined,
    fallbackMs: 10_000,
    disconnectedPollMs: 1_000,
    timers: clock.timers,
  });
  waker.start();
  await waker.stop();
  resolveConnect(client);
  await flush();
  assert.deepEqual(client.released, [true]);
  assert.equal(client.queries.length, 0, 'nothing runs on it');
});

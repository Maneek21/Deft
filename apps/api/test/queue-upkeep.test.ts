// The worker's fallback poll as one look at every queue (lib/queue-wake.ts
// QueueFallbackLook). No database: a fake job table, clock and timers.
// Run: pnpm --filter @deft/api exec tsx --test test/queue-upkeep.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  QUEUE_WAKE_CHANNEL,
  QueueFallbackLook,
  QueueWaker,
  reportQueueNext,
  type QueueWakeListenClient,
} from '../src/lib/queue-wake.js';

const QUEUES = ['agent-jobs', 'scheduled-jobs'] as const;
const DB_AHEAD_MS = 1_700_000_000_000;
const flush = async () => { for (let i = 0; i < 40; i += 1) await Promise.resolve(); };

function clock() {
  let now = 0;
  let nextId = 1;
  const pending = new Map<number, { at: number; fn: () => void }>();
  return {
    timers: {
      now: () => now,
      setTimeout: (fn: () => void, ms: number) => { pending.set(nextId, { at: now + Math.max(0, ms), fn }); return nextId++; },
      clearTimeout: (id: unknown) => { pending.delete(id as number); },
    },
    now: () => now,
    async advance(ms: number) {
      const until = now + ms;
      for (;;) {
        const first = [...pending].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!first) break;
        pending.delete(first[0]);
        now = first[1].at;
        first[1].fn();
        await flush();
      }
      now = until;
      await flush();
    },
  };
}

/** A worker's waker and look over a fake job table; a claim takes every due job of its queue. */
function rig() {
  const time = clock();
  const jobs: Array<{ id: string; queue: string; due: number }> = [];
  const claimed: Array<{ id: string; at: number }> = [];
  const count = { looks: 0, claims: 0, pings: 0 };
  let failing = false;
  let hear: (payload: string | undefined, channel: string) => void = () => undefined;
  const report = (queue: string) => {
    const next = jobs.filter((job) => job.queue === queue && job.due > time.now()).map((job) => job.due);
    reportQueueNext(queue, DB_AHEAD_MS + Math.min(time.now() + 10_000, ...next), DB_AHEAD_MS + time.now());
  };
  const claim = async (queue: string) => {
    count.claims += 1;
    if (failing) return;
    for (const job of jobs.filter((row) => row.queue === queue && row.due <= time.now())) {
      jobs.splice(jobs.indexOf(job), 1);
      claimed.push({ id: job.id, at: time.now() });
    }
    report(queue);
  };
  const look = new QueueFallbackLook<string>({
    look: async (queues) => {
      count.looks += 1;
      if (failing) throw new Error('database gone');
      const due = queues.filter((queue) => jobs.some((job) => job.queue === queue && job.due <= time.now()));
      for (const queue of queues) if (!due.includes(queue)) report(queue);
      return due;
    },
    poll: (queue) => { void claim(queue); },
    busy: () => false,
    isRunning: () => true,
  });
  const client: QueueWakeListenClient = {
    query: async () => ({ rows: [] }),
    onNotification: (listener) => { hear = listener; },
    onLost: () => undefined,
    release: () => undefined,
    selfPing: { channel: 'ping', send: async (token) => { count.pings += 1; hear(token, 'ping'); } },
  };
  const waker = new QueueWaker({
    queues: QUEUES, connect: async () => client, poll: (queue) => { void claim(queue); },
    pollTogether: (queues) => look.run(queues), fallbackMs: 10_000, disconnectedPollMs: 1_000, timers: time.timers,
  });
  return {
    time, jobs, claimed, count, waker, fail: (on: boolean) => { failing = on; },
    notify: (queue: string, due: number) => hear(`${queue}:${DB_AHEAD_MS + due}`, QUEUE_WAKE_CHANNEL),
  };
}

test('an idle hour costs one look every 10 s for all queues and no claims', async () => {
  const { waker, time, count } = rig();
  waker.start(); await flush();
  Object.assign(count, { looks: 0, claims: 0, pings: 0 });
  await time.advance(60 * 60_000);
  assert.deepEqual(count, { looks: 360, claims: 0, pings: 120 });
  await waker.stop();
});

test('a due job whose notice was lost is claimed by the next fallback, within 10 s', async () => {
  const { waker, time, jobs, claimed } = rig();
  waker.start(); await flush();
  await time.advance(12_345);
  jobs.push({ id: 'lost', queue: 'scheduled-jobs', due: 0 });
  await time.advance(10_000);
  assert.deepEqual(claimed, [{ id: 'lost', at: 20_000 }]);
  await waker.stop();
});

test('future run times are met from the looks alone, and an earlier job added while waiting is met too', async () => {
  const { waker, time, jobs, claimed, notify } = rig();
  jobs.push({ id: 'digest', queue: 'scheduled-jobs', due: 47_300 });
  waker.start(); await flush();
  await time.advance(15_000);
  jobs.push({ id: 'unannounced', queue: 'scheduled-jobs', due: 33_300 });
  await time.advance(7_000);
  jobs.push({ id: 'announced', queue: 'scheduled-jobs', due: 23_300 });
  notify('scheduled-jobs', 23_300);
  await time.advance(40_000);
  assert.deepEqual(claimed.map((job) => job.id), ['announced', 'unannounced', 'digest']);
  for (const [index, due] of [23_300, 33_300, 47_300].entries()) {
    const late = claimed[index]!.at - due;
    assert.ok(late >= 0 && late <= 100, `claimed ${late} ms after its run time`);
  }
  await waker.stop();
});

test('after a database interruption the next look claims what became due in it', async () => {
  const { waker, time, jobs, claimed, fail, count } = rig();
  jobs.push({ id: 'reminder', queue: 'scheduled-jobs', due: 25_000 });
  waker.start(); await flush();
  await time.advance(15_000);
  fail(true);
  count.claims = 0;
  await time.advance(20_000);
  assert.ok(count.claims >= 4, 'a failed look polls every queue');
  fail(false);
  await time.advance(5_000);
  assert.deepEqual(claimed, [{ id: 'reminder', at: 40_000 }]);
  await waker.stop();
});

test('a look polls only due queues; busy queues are polled directly; a failed look polls all', async () => {
  const polled: string[] = [];
  const looked: string[][] = [];
  const busy = new Set<string>();
  let answer: () => Promise<string[]> = async () => ['b'];
  let alive = 0;
  const look = new QueueFallbackLook<string>({
    look: async (queues) => { looked.push([...queues]); return answer(); },
    poll: (queue) => { polled.push(queue); }, busy: (queue) => busy.has(queue), isRunning: () => true, onLooked: () => { alive += 1; },
  });
  look.run(['a', 'b']); await flush();
  assert.deepEqual([polled, looked, alive], [['b'], [['a', 'b']], 1]);
  busy.add('a'); polled.length = 0; looked.length = 0;
  look.run(['a', 'b']); await flush();
  assert.deepEqual([polled, looked], [['a', 'b'], [['b']]]);
  busy.add('b'); polled.length = 0; looked.length = 0; alive = 0;
  look.run(['a', 'b']); await flush();
  assert.deepEqual([polled, looked, alive], [['a', 'b'], [], 0], 'at capacity nothing is asked and nothing counts as a heartbeat');
  busy.clear(); polled.length = 0;
  answer = async () => { throw new Error('database gone'); };
  look.run(['a', 'b']); await flush();
  assert.deepEqual([polled, alive], [['a', 'b'], 0]);
});

test('a fallback during a look looks once more after it; nothing is polled after stop', async () => {
  let running = true;
  const polled: string[] = [];
  const answers: Array<(due: string[]) => void> = [];
  const tracked: Array<Promise<void>> = [];
  const look = new QueueFallbackLook<string>({
    look: () => new Promise((resolve) => { answers.push(resolve); }),
    poll: (queue) => { polled.push(queue); }, busy: () => false, isRunning: () => running, track: (one) => { tracked.push(one); },
  });
  look.run(['a']); look.run(['a']); look.run(['a']);
  assert.equal(answers.length, 1);
  answers[0]!([]); await flush();
  assert.equal(answers.length, 2, 'the job may have been committed after the first look read');
  running = false;
  answers[1]!(['a']); await Promise.all(tracked);
  look.run(['a']); await flush();
  assert.deepEqual([polled, answers.length], [[], 2]);
});

// Job queue wake-up against PostgreSQL (CI). Proves, on identical fixtures:
// - every writer sends its wake notice only when its row commits (never on
//   rollback, never for a deduplicated no-op), with the row's real delay;
// - the rewritten writers leave the same rows and return the same rows as
//   the old statements (old text copied below, run on twin fixtures);
// - idle claim statements drop by at least 80% against the old 1 s loop,
//   with no extra job rows, and due jobs and run times are met as before;
// - the LISTEN connection is one of the ordinary pool's, a killed listener
//   reconnects, and a retry's backoff run time wakes the worker on time.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { jobQueue } from '@deft/db/schema';
import { closeDb, connectQueueWakeListener, db, ordinaryPoolUsage } from '../src/lib/db.js';
import { APP_DATABASE_POOL_BUDGET, APP_DATABASE_POOL_MAX_CONNECTIONS } from '../src/lib/app-database-pool-budget.js';
import {
  cleanupStaleJobs,
  deferJob,
  dequeueJob,
  enqueue,
  enqueueOrRearmFailed,
  ensureCronJob,
  failJob,
  type QueueName,
} from '../src/lib/queues.js';
import { QUEUE_WAKE_CHANNEL, QUEUE_WAKE_UPCOMING_SQL, QueueWaker, parseQueueWakePayload,
  type QueueWakeListenClient, type QueueWakePollReason } from '../src/lib/queue-wake.js';
import { notifyQueueWake } from '../src/lib/queue-wake-sql.js';

const RUN = randomUUID().slice(0, 8);
const q = (label: string) => `speed-wake:${RUN}:${label}` as QueueName;
let observer: pg.Client;
const notices: Array<{ queue: string; delayMs: number; at: number }> = [];

before(async () => {
  observer = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await observer.connect();
  observer.on('notification', (message) => {
    if (message.channel !== QUEUE_WAKE_CHANNEL) return;
    const wake = parseQueueWakePayload(message.payload);
    if (wake?.queue.startsWith(`speed-wake:${RUN}:`)) notices.push({ ...wake, at: performance.now() });
  });
  await observer.query(`LISTEN ${QUEUE_WAKE_CHANNEL}`);
});

after(async () => {
  await observer.query(`DELETE FROM job_queue WHERE queue LIKE $1`, [`speed-wake:${RUN}:%`]);
  await observer.end();
  await closeDb();
});

const noticesFor = (queue: string) => notices.filter((notice) => notice.queue === queue);

async function eventually(check: () => boolean, message: string, ms = 3_000): Promise<void> {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    if (check()) return;
    await delay(10);
  }
  assert.fail(message);
}

/** A notice that should not come: wait long enough for any delivery. */
async function settleNotices(): Promise<void> {
  await observer.query('SELECT 1');
  await delay(200);
}

async function row(queue: string, name?: string) {
  const { rows } = await observer.query(
    `SELECT *, extract(epoch FROM (run_at - created_at)) * 1000 AS run_after_create_ms,
       extract(epoch FROM (run_at - now())) * 1000 AS run_in_ms
     FROM job_queue WHERE queue = $1 AND ($2::text IS NULL OR name = $2) ORDER BY created_at, id`,
    [queue, name ?? null]);
  return rows;
}

/** The parts of a queue row that old and new writers must agree on. */
function shape(r: Record<string, any>) {
  return {
    name: r.name, data: r.data, status: r.status, attempts: r.attempts, max_attempts: r.max_attempts,
    error: r.error, cron_key: r.cron_key === null ? null : 'set', dedupe_key: r.dedupe_key === null ? null : 'set',
    locked: r.lock_token !== null, locked_by: r.locked_by !== null, lease: r.lock_expires_at !== null,
    started: r.started_at !== null, completed: r.completed_at !== null,
  };
}

/** Same row shape, and the same run time: the twins ran a few ms apart, so
 * their run times may differ by that much and no more. */
function assertSameRow(fresh: Record<string, any>, old: Record<string, any>, label?: string): void {
  assert.deepEqual(shape(fresh), shape(old), label);
  const apart = Math.abs(Number(fresh.run_in_ms) - Number(old.run_in_ms));
  assert.ok(apart < 300, `${label ?? 'row'}: run times ${apart} ms apart`);
}

async function insertRunning(queue: string, name: string, opts: { attempts: number; maxAttempts: number; leaseMs: number }) {
  const id = randomUUID();
  const token = randomUUID();
  await observer.query(
    `INSERT INTO job_queue (id, queue, name, data, status, attempts, max_attempts, run_at, started_at,
       locked_by, lock_token, lock_expires_at)
     VALUES ($1, $2, $3, '{"k":1}'::jsonb, 'running', $4, $5, now(), now(), 'speed-wake', $6,
       now() + ($7 * interval '1 millisecond'))`,
    [id, queue, name, opts.attempts, opts.maxAttempts, token, opts.leaseMs]);
  return { id, token };
}

// ─── The old statements, exactly as before this change (queues.ts at the base). ───
const OLD = {
  enqueue: `
    INSERT INTO job_queue (
      id, org_id, queue, name, data, status, max_attempts, run_at, dedupe_key
    ) VALUES (
      $1, $2, $3, $4, $5::jsonb, 'pending', $6, now() + ($7 * interval '1 millisecond'), $8
    )
    ON CONFLICT DO NOTHING`,
  ensureCron: `
    INSERT INTO job_queue (
      id, queue, name, data, status, max_attempts, run_at, cron_key
    ) VALUES (
      $1, $2, $3, $4::jsonb, 'pending', 2, now() + ($5 * interval '1 millisecond'), $6
    )
    ON CONFLICT DO NOTHING`,
  failJob: `
    UPDATE job_queue
    SET status = CASE
          WHEN $1 OR attempts >= max_attempts THEN 'failed'
          ELSE 'pending'
        END,
        run_at = CASE
          WHEN $1 OR attempts >= max_attempts THEN run_at
          ELSE now() + (
            LEAST(1000 * power(2, GREATEST(attempts - 1, 0)), 60000)
            * interval '1 millisecond'
          )
        END,
        started_at = CASE
          WHEN $1 OR attempts >= max_attempts THEN started_at
          ELSE NULL
        END,
        completed_at = CASE
          WHEN $1 OR attempts >= max_attempts THEN now()
          ELSE NULL
        END,
        error = $2,
        locked_by = NULL,
        lock_token = NULL,
        lock_expires_at = NULL
    WHERE id = $3
      AND status = 'running'
      AND lock_token = $4
      AND lock_expires_at > now()
    RETURNING name, data, status`,
  deferJob: `
    UPDATE job_queue
    SET status = 'pending',
        attempts = GREATEST(attempts - 1, 0),
        run_at = now() + ($1 * interval '1 millisecond'),
        started_at = NULL,
        completed_at = NULL,
        error = $2,
        locked_by = NULL,
        lock_token = NULL,
        lock_expires_at = NULL
    WHERE id = $3
      AND status = 'running'
      AND lock_token = $4
      AND lock_expires_at > now()
    RETURNING id`,
  cleanup: `
    UPDATE job_queue
    SET status = CASE
          WHEN attempts < max_attempts THEN 'pending'
          ELSE 'failed'
        END,
        error = 'stale: worker lease expired before settlement',
        run_at = CASE
          WHEN attempts < max_attempts THEN now() + interval '5 seconds'
          ELSE run_at
        END,
        started_at = CASE WHEN attempts < max_attempts THEN NULL ELSE started_at END,
        completed_at = CASE WHEN attempts < max_attempts THEN NULL ELSE now() END,
        locked_by = NULL,
        lock_token = NULL,
        lock_expires_at = NULL
    WHERE status = 'running'
      AND (lock_expires_at IS NULL OR lock_expires_at <= now())
    RETURNING name, data, status, error`,
  rearm: `
    UPDATE job_queue
    SET status = 'pending',
        data = $1::jsonb,
        attempts = 0,
        max_attempts = $2,
        run_at = now() + ($3 * interval '1 millisecond'),
        started_at = NULL,
        completed_at = NULL,
        error = NULL,
        locked_by = NULL,
        lock_token = NULL,
        lock_expires_at = NULL
    WHERE org_id IS NOT DISTINCT FROM $4
      AND queue = $5
      AND name = $6
      AND dedupe_key = $7
      AND status = 'failed'
    RETURNING id`,
};

test('enqueue: the notice comes only after commit, never on rollback, never for a deduplicated no-op', async () => {
  const queue = q('tx');
  await db.transaction(async (tx) => {
    await enqueue(queue, 'tx-job', { a: 1 }, { executor: tx });
    await settleNotices();
    assert.equal(noticesFor(queue).length, 0, 'not delivered before commit');
  });
  await eventually(() => noticesFor(queue).length === 1, 'delivered at commit');
  assert.equal(noticesFor(queue)[0]!.delayMs, 0);

  await assert.rejects(db.transaction(async (tx) => {
    await enqueue(queue, 'rolled-back', { a: 2 }, { executor: tx });
    throw new Error('roll back');
  }));
  await enqueue(queue, 'dedupe', { a: 3 }, { dedupeKey: `wake-${RUN}` });
  await enqueue(queue, 'dedupe', { a: 3 }, { dedupeKey: `wake-${RUN}` });
  await settleNotices();
  assert.equal(noticesFor(queue).length, 2, 'no notice for the rollback, one for the two dedupe calls');
  assert.equal((await row(queue)).length, 2);
});

test('a delayed enqueue carries its delay; it is never shorter than the real one', async () => {
  const queue = q('delayed');
  await enqueue(queue, 'later', {}, { delay: 1_500 });
  await eventually(() => noticesFor(queue).length === 1, 'delayed notice');
  const [notice] = noticesFor(queue);
  const [stored] = await row(queue);
  assert.ok(notice!.delayMs > 1_200 && notice!.delayMs <= 1_500, `delay ${notice!.delayMs}`);
  assert.ok(Number(stored.run_in_ms) <= notice!.delayMs + 50, 'the timer starts later than the write, so it cannot be early');
});

test('equivalence: enqueue and ensureCronJob write the same rows as the old statements', async () => {
  const oldQueue = q('eq-enqueue-old');
  const newQueue = q('eq-enqueue-new');
  const org = randomUUID();
  for (const [delayMs, key] of [[0, 'a'], [2_500, 'b']] as const) {
    const old = await observer.query(OLD.enqueue,
      [randomUUID(), org, oldQueue, `job-${key}`, JSON.stringify({ key }), 4, delayMs, `old-${RUN}-${key}`]);
    await enqueue(newQueue, `job-${key}`, { key }, { orgId: org, maxAttempts: 4, delay: delayMs, dedupeKey: `new-${RUN}-${key}` });
    // The same calls again: both are no-ops on the dedupe key.
    const oldAgain = await observer.query(OLD.enqueue,
      [randomUUID(), org, oldQueue, `job-${key}`, JSON.stringify({ key }), 4, delayMs, `old-${RUN}-${key}`]);
    await enqueue(newQueue, `job-${key}`, { key }, { orgId: org, maxAttempts: 4, delay: delayMs, dedupeKey: `new-${RUN}-${key}` });
    assert.equal(old.rowCount, 1);
    assert.equal(oldAgain.rowCount, 0);
  }
  const olds = await row(oldQueue);
  const news = await row(newQueue);
  assert.equal(news.length, olds.length);
  for (let i = 0; i < olds.length; i += 1) {
    assertSameRow(news[i], olds[i]);
    assert.equal(Number(news[i].run_after_create_ms), Number(olds[i].run_after_create_ms), 'exact delay');
    assert.equal(news[i].org_id, olds[i].org_id);
  }

  const cronOld = q('eq-cron-old');
  const cronNew = q('eq-cron-new');
  for (let i = 0; i < 2; i += 1) {
    await observer.query(OLD.ensureCron, [randomUUID(), cronOld, 'cron-job', '{}', 3_000, `cron:old:${RUN}`]);
    await ensureCronJob(cronNew, 'cron-job', `cron:new:${RUN}`, {}, 3_000);
  }
  const [oldCron] = await row(cronOld);
  const newCrons = await row(cronNew);
  assert.equal(newCrons.length, 1, 'one occurrence per cron key');
  assertSameRow(newCrons[0], oldCron);
  assert.equal(Number(newCrons[0].run_after_create_ms), Number(oldCron.run_after_create_ms));
  await eventually(() => noticesFor(cronNew).length === 1, 'cron registration wakes once');
});

test('equivalence: failJob (retry, terminal, lost lease) and deferJob leave and return the same rows', async () => {
  const cases = [
    { label: 'retry', attempts: 1, max: 3, terminal: false, leaseMs: 30_000, wrongToken: false },
    { label: 'retry-2', attempts: 2, max: 3, terminal: false, leaseMs: 30_000, wrongToken: false },
    { label: 'exhausted', attempts: 3, max: 3, terminal: false, leaseMs: 30_000, wrongToken: false },
    { label: 'terminal', attempts: 1, max: 3, terminal: true, leaseMs: 30_000, wrongToken: false },
    { label: 'stolen', attempts: 1, max: 3, terminal: false, leaseMs: 30_000, wrongToken: true },
    { label: 'expired', attempts: 1, max: 3, terminal: false, leaseMs: -1_000, wrongToken: false },
  ];
  for (const c of cases) {
    const oldQueue = q(`eq-fail-old-${c.label}`);
    const newQueue = q(`eq-fail-new-${c.label}`);
    const oldRow = await insertRunning(oldQueue, 'neutral-job', { attempts: c.attempts, maxAttempts: c.max, leaseMs: c.leaseMs });
    const newRow = await insertRunning(newQueue, 'neutral-job', { attempts: c.attempts, maxAttempts: c.max, leaseMs: c.leaseMs });
    const old = await observer.query(OLD.failJob, [c.terminal, 'boom', oldRow.id, c.wrongToken ? randomUUID() : oldRow.token]);
    const settled = await failJob(newRow.id, c.wrongToken ? randomUUID() : newRow.token, 'boom', { terminal: c.terminal });
    assert.equal(settled, old.rowCount === 1, c.label);
    const [o] = await row(oldQueue);
    const [n] = await row(newQueue);
    assertSameRow(n, o, c.label);
    await settleNotices();
    const expected = old.rowCount === 1 && o.status === 'pending' ? 1 : 0;
    assert.equal(noticesFor(newQueue).length, expected, `${c.label}: a retry wakes, nothing else does`);
    if (expected) {
      const backoff = 1000 * 2 ** Math.max(c.attempts - 1, 0);
      const notice = noticesFor(newQueue)[0]!;
      assert.ok(notice.delayMs > backoff - 300 && notice.delayMs <= backoff, `${c.label}: backoff ${notice.delayMs}`);
    }
  }

  for (const wrongToken of [false, true]) {
    const label = wrongToken ? 'stolen' : 'owned';
    const oldQueue = q(`eq-defer-old-${label}`);
    const newQueue = q(`eq-defer-new-${label}`);
    const oldRow = await insertRunning(oldQueue, 'neutral-job', { attempts: 2, maxAttempts: 3, leaseMs: 30_000 });
    const newRow = await insertRunning(newQueue, 'neutral-job', { attempts: 2, maxAttempts: 3, leaseMs: 30_000 });
    const old = await observer.query(OLD.deferJob, [2_000, 'gate', oldRow.id, wrongToken ? randomUUID() : oldRow.token]);
    const deferred = await deferJob(newRow.id, wrongToken ? randomUUID() : newRow.token, 'gate', 2_000);
    assert.equal(deferred, old.rowCount === 1);
    const [o] = await row(oldQueue);
    const [n] = await row(newQueue);
    assertSameRow(n, o, label);
    await settleNotices();
    assert.equal(noticesFor(newQueue).length, wrongToken ? 0 : 1);
    if (!wrongToken) assert.ok(noticesFor(newQueue)[0]!.delayMs > 1_700 && noticesFor(newQueue)[0]!.delayMs <= 2_000);
  }
});

test('equivalence: cleanupStaleJobs and enqueueOrRearmFailed', async () => {
  // cleanupStaleJobs is table-wide, so the twins run one after the other.
  const oldQueue = q('eq-stale-old');
  const newQueue = q('eq-stale-new');
  await insertRunning(oldQueue, 'retryable', { attempts: 1, maxAttempts: 3, leaseMs: -1_000 });
  await insertRunning(oldQueue, 'spent', { attempts: 3, maxAttempts: 3, leaseMs: -1_000 });
  const old = await observer.query(OLD.cleanup);
  await insertRunning(newQueue, 'retryable', { attempts: 1, maxAttempts: 3, leaseMs: -1_000 });
  await insertRunning(newQueue, 'spent', { attempts: 3, maxAttempts: 3, leaseMs: -1_000 });
  const recovered = await cleanupStaleJobs();
  assert.ok(old.rows.filter((r) => r.name === 'retryable' || r.name === 'spent').length >= 2);
  assert.ok(recovered >= 2);
  for (const name of ['retryable', 'spent']) {
    const [o] = await row(oldQueue, name);
    const [n] = await row(newQueue, name);
    assertSameRow(n, o, name);
  }
  await settleNotices();
  assert.equal(noticesFor(newQueue).length, 1, 'only the job going back to pending wakes');
  assert.ok(noticesFor(newQueue)[0]!.delayMs > 4_700 && noticesFor(newQueue)[0]!.delayMs <= 5_000);

  const rearmOld = q('eq-rearm-old');
  const rearmNew = q('eq-rearm-new');
  const org = randomUUID();
  for (const [queue, key] of [[rearmOld, `rearm-old-${RUN}`], [rearmNew, `rearm-new-${RUN}`]] as const) {
    await observer.query(
      `INSERT INTO job_queue (id, org_id, queue, name, data, status, attempts, max_attempts, run_at, completed_at, error, dedupe_key)
       VALUES ($1, $2, $3, 'delivery', '{"v":1}'::jsonb, 'failed', 3, 3, now(), now(), 'gone', $4)`,
      [randomUUID(), org, queue, key]);
  }
  const oldInsert = await observer.query(OLD.enqueue,
    [randomUUID(), org, rearmOld, 'delivery', JSON.stringify({ v: 2 }), 3, 0, `rearm-old-${RUN}`]);
  const oldRearm = await observer.query(OLD.rearm,
    [JSON.stringify({ v: 2 }), 3, 0, org, rearmOld, 'delivery', `rearm-old-${RUN}`]);
  const outcome = await enqueueOrRearmFailed(rearmNew, 'delivery', { v: 2 }, { orgId: org, dedupeKey: `rearm-new-${RUN}` });
  assert.equal(oldInsert.rowCount, 0);
  assert.equal(outcome, oldRearm.rowCount === 1 ? 'rearmed' : 'active');
  assert.equal(outcome, 'rearmed');
  const [o] = await row(rearmOld);
  const [n] = await row(rearmNew);
  assertSameRow(n, o, 'rearm');
  await eventually(() => noticesFor(rearmNew).length === 1, 'a re-armed delivery wakes');
});

test('a Drizzle writer notice reads run_at exactly as the claim query does', async () => {
  const queue = q('drizzle');
  const runAt = new Date(Date.now() + 2_000);
  await db.transaction(async (tx) => {
    await tx.insert(jobQueue).values({ queue, name: 'drizzle-job', data: {}, status: 'pending', run_at: runAt });
    await notifyQueueWake(tx, queue, runAt);
  });
  await eventually(() => noticesFor(queue).length === 1, 'drizzle notice');
  const { rows } = await observer.query(QUEUE_WAKE_UPCOMING_SQL, [[queue], 10]);
  assert.equal(rows.length, 1);
  assert.ok(Math.abs(Number(rows[0].delay_ms) - noticesFor(queue)[0]!.delayMs) < 250,
    'the notice and the upcoming read agree on the run time');
});

test('pool budget: the LISTEN connection is one of the ordinary pool, nothing is added', async () => {
  assert.equal(APP_DATABASE_POOL_MAX_CONNECTIONS, 18);
  const before = ordinaryPoolUsage();
  assert.equal(before.max, APP_DATABASE_POOL_BUDGET.ordinary);
  const listener = await connectQueueWakeListener();
  try {
    await listener.query(`LISTEN ${QUEUE_WAKE_CHANNEL}`);
    const held = ordinaryPoolUsage();
    assert.equal(held.max, APP_DATABASE_POOL_BUDGET.ordinary, 'the pool is not grown');
    assert.ok(held.total - held.idle >= 1, 'the listener is checked out of the ordinary pool');
    // With the listener held, only ordinary - 1 queries can run at once.
    const sleepers = Array.from({ length: APP_DATABASE_POOL_BUDGET.ordinary },
      () => db.execute(sql`SELECT pg_sleep(0.4)`));
    await delay(150);
    const busy = ordinaryPoolUsage();
    assert.ok(busy.total <= APP_DATABASE_POOL_BUDGET.ordinary, 'never more connections than the ordinary maximum');
    assert.ok(busy.waiting >= 1, 'the fourth query waits: the listener used an ordinary slot');
    await Promise.all(sleepers);
  } finally {
    listener.release(true);
  }
  await delay(50);
  assert.ok(ordinaryPoolUsage().total <= APP_DATABASE_POOL_BUDGET.ordinary);
});

/** Idle claim statements and DB time per call, for one loop over two idle queues. */
async function measureIdle(kind: 'old' | 'new', queues: QueueName[], windowMs: number, scale: number) {
  const calls: number[] = [];
  let rowsReturned = 0;
  let listenerStatements = 0;
  const claim = async (queue: string) => {
    const started = performance.now();
    const job = await dequeueJob(queue as QueueName, { lockedBy: `speed-wake-${kind}` });
    calls.push(performance.now() - started);
    if (job) rowsReturned += 1;
  };
  let measuring = false;
  const poll = (queue: string) => { if (measuring) void claim(queue); };
  let stop: () => Promise<void>;
  if (kind === 'old') {
    const timer = setInterval(() => { for (const queue of queues) poll(queue); }, 1_000 / scale);
    stop = async () => clearInterval(timer);
  } else {
    const waker = new QueueWaker({
      queues,
      connect: async () => {
        const client = await connectQueueWakeListener();
        return { ...client, query: (text, values) => { if (measuring) listenerStatements += 1; return client.query(text, values); } };
      },
      poll: (queue) => poll(queue),
      fallbackMs: 10_000 / scale,
      disconnectedPollMs: 1_000 / scale,
    });
    waker.start();
    stop = () => waker.stop();
  }
  await delay(300); // past start-up: steady state only
  const rowsBefore = Number((await observer.query('SELECT count(*) FROM job_queue WHERE queue = ANY($1)', [queues])).rows[0].count);
  measuring = true;
  await delay(windowMs);
  measuring = false;
  await stop();
  await delay(100);
  const rowsAfter = Number((await observer.query('SELECT count(*) FROM job_queue WHERE queue = ANY($1)', [queues])).rows[0].count);
  const sorted = [...calls].sort((a, b) => a - b);
  const pick = (p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]! : 0;
  return {
    statements: calls.length + listenerStatements,
    perMinute: (calls.length + listenerStatements) * (60_000 / (windowMs * scale)),
    rowsReturned, jobRowDelta: rowsAfter - rowsBefore,
    p50Ms: Number(pick(0.5).toFixed(2)), p95Ms: Number(pick(0.95).toFixed(2)),
  };
}

test('idle: at least 80% fewer claim statements than the 1 s loop, no extra job rows, nothing claimed', async () => {
  // Time runs 10x faster than in production for both loops alike:
  // old = 100 ms ticks, new = 1 s fallback; 6 s here is one real minute.
  const scale = 10;
  const old = await measureIdle('old', [q('idle-old-a'), q('idle-old-b')], 6_000, scale);
  const fresh = await measureIdle('new', [q('idle-new-a'), q('idle-new-b')], 6_000, scale);
  console.log(`[speed-queue-wake] idle per minute: old ${old.perMinute} statements (p50 ${old.p50Ms} ms, p95 ${old.p95Ms} ms), `
    + `new ${fresh.perMinute} statements (p50 ${fresh.p50Ms} ms, p95 ${fresh.p95Ms} ms)`);
  assert.ok(old.perMinute >= 110 && old.perMinute <= 125, `old loop ${old.perMinute}/min`);
  assert.ok(fresh.perMinute <= old.perMinute * 0.2, `new ${fresh.perMinute}/min vs old ${old.perMinute}/min`);
  assert.equal(old.rowsReturned, 0);
  assert.equal(fresh.rowsReturned, 0, 'an idle loop claims nothing');
  assert.equal(old.jobRowDelta, 0);
  assert.equal(fresh.jobRowDelta, 0, 'no job rows added while idle');
});

/** Enqueue one job and time how long the loop takes to claim it. */
async function claimLatency(kind: 'old' | 'new', queue: QueueName, delayMs: number): Promise<number> {
  let claimedAt = 0;
  let enqueuedAt = 0;
  const claim = async () => {
    const job = await dequeueJob(queue, { lockedBy: `speed-wake-${kind}` });
    if (job && !claimedAt) claimedAt = performance.now();
  };
  let stop: () => Promise<void>;
  if (kind === 'old') {
    const timer = setInterval(() => void claim(), 1_000);
    stop = async () => clearInterval(timer);
  } else {
    const waker = new QueueWaker({ queues: [queue], connect: connectQueueWakeListener, poll: () => void claim(),
      fallbackMs: 10_000, disconnectedPollMs: 1_000 });
    waker.start();
    await eventually(() => waker.state === 'listening', 'listening');
    stop = () => waker.stop();
  }
  await delay(50);
  enqueuedAt = performance.now();
  await enqueue(queue, 'timed', {}, { delay: delayMs });
  await eventually(() => claimedAt > 0, `${kind} never claimed`, delayMs + 3_000);
  await stop();
  return claimedAt - enqueuedAt;
}

test('due now and delayed jobs are claimed no later than the old loop would, never before their run time', async () => {
  const nowNew = await claimLatency('new', q('lat-now-new'), 0);
  assert.ok(nowNew < 500, `due job claimed in ${nowNew} ms (old loop: up to 1000 ms)`);
  const laterNew = await claimLatency('new', q('lat-later-new'), 1_500);
  const laterOld = await claimLatency('old', q('lat-later-old'), 1_500);
  console.log(`[speed-queue-wake] 1.5 s job claimed after: new ${laterNew.toFixed(0)} ms, old ${laterOld.toFixed(0)} ms`);
  assert.ok(laterNew >= 1_500, 'never before the run time');
  assert.ok(laterNew <= 1_500 + 1_000, `within the old 1 s accuracy (${laterNew} ms)`);
});

test('retry: a failed attempt wakes the worker at its backoff run time', async () => {
  const queue = q('retry');
  const polls: Array<{ reason: QueueWakePollReason; at: number }> = [];
  const waker = new QueueWaker({ queues: [queue], connect: connectQueueWakeListener,
    poll: (_queue, reason) => polls.push({ reason, at: performance.now() }), fallbackMs: 10_000, disconnectedPollMs: 1_000 });
  waker.start();
  try {
    await eventually(() => waker.state === 'listening', 'listening');
    await enqueue(queue, 'flaky', {});
    const job = await dequeueJob(queue, { lockedBy: 'speed-wake-retry' });
    assert.ok(job);
    const failedAt = performance.now();
    assert.equal(await failJob(job!.id, job!.lockToken, 'try again'), true);
    await eventually(() => polls.some((poll) => poll.reason === 'deadline'), 'retry deadline', 3_000);
    const deadline = polls.find((poll) => poll.reason === 'deadline')!;
    assert.ok(deadline.at - failedAt >= 950 && deadline.at - failedAt < 1_600, `retry poll after ${deadline.at - failedAt} ms`);
    const retried = await dequeueJob(queue, { lockedBy: 'speed-wake-retry' });
    assert.equal(retried?.id, job!.id, 'the retry is due when the deadline poll runs');
  } finally {
    await waker.stop();
  }
});

test('reconnect: a terminated listener comes back, re-LISTENs and wakes on the next enqueue', async () => {
  const queue = q('reconnect');
  const polls: Array<{ reason: QueueWakePollReason }> = [];
  let connections = 0;
  const waker = new QueueWaker({
    queues: [queue],
    connect: async (): Promise<QueueWakeListenClient> => {
      connections += 1;
      const client = await connectQueueWakeListener();
      const { rows } = await client.query('SELECT pg_backend_pid() AS pid');
      listenerPid = Number(rows[0]!.pid);
      return client;
    },
    poll: (_queue, reason) => polls.push({ reason }),
    fallbackMs: 10_000,
    disconnectedPollMs: 1_000,
    reconnectMinMs: 200,
  });
  let listenerPid = 0;
  waker.start();
  try {
    await eventually(() => waker.state === 'listening', 'listening');
    const firstPid = listenerPid;
    await observer.query('SELECT pg_terminate_backend($1)', [firstPid]);
    await eventually(() => waker.state !== 'listening', 'the loss is noticed');
    await eventually(() => waker.state === 'listening' && connections === 2, 'reconnected', 5_000);
    assert.notEqual(listenerPid, firstPid);
    const { rows } = await observer.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1`, [firstPid]);
    assert.equal(rows[0].n, 0, 'the old session is gone');
    polls.length = 0;
    await enqueue(queue, 'after-reconnect', {});
    await eventually(() => polls.some((poll) => poll.reason === 'notify'), 'woken after reconnect');
  } finally {
    await waker.stop();
  }
});

// Job queue wake-up against PostgreSQL (CI). Proves, on identical fixtures:
// - every writer sends its wake notice only when its row commits (never on
//   rollback, never for a deduplicated no-op), with the row's real delay;
// - the rewritten writers leave the same rows and return the same rows as
//   the old statements (old text copied below, run on twin fixtures);
// - idle claim statements drop by at least 80% against the old 1 s loop,
//   with no extra job rows, and due jobs and run times are met as before;
// - the LISTEN connection is its own client outside every pool, opened only
//   when max_connections (read once) is at least 21; it must hear its own
//   self-ping every 30 s within 5 s, a silent one is found within 35 s; a
//   killed listener reconnects, and a retry's backoff run time wakes the
//   worker on time;
// - a claim that finds nothing reports, from its own statement, the queue's
//   next moment (future run time or live lease end, at most 10 s ahead), so a
//   reply waiting on another reply's lease (even one in another, uncommitted
//   transaction) is polled at that lease end; a failed claim poll is retried
//   after 1 s; the trigger-only writer (native mention reconciliation) is
//   measured against the old loop;
// - a notice that lands at capacity is claimed when a slot frees, and a
//   finished reply wakes a visible reply waiting for its space at once;
// - paired load measurement at the measured job rate (3493 a hour): claim
//   statements a hour (successful, trailing empty, empty polls by trigger),
//   DB time sums, means, p50 and p95, and pickup p95, old loop vs new wake.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { eq, sql } from 'drizzle-orm';
import { jobQueue, messages } from '@deft/db/schema';
import {
  adaptQueueWakeListener, closeDb, connectQueueWakeListener, createQueueWakeListenerConnector, db, ordinaryPoolUsage,
  type DbTransaction,
} from '../src/lib/db.js';
import {
  APP_DATABASE_POOL_BUDGET, APP_DATABASE_POOL_MAX_CONNECTIONS, QUEUE_WAKE_LISTENER_CONNECTIONS, queueWakeListenerFits,
} from '../src/lib/app-database-pool-budget.js';
import {
  cleanupStaleJobs,
  deferJob,
  dequeueJob,
  enqueue,
  enqueueOrRearmFailed,
  ensureCronJob,
  failJob,
  renewJobLease,
  completeJob,
  QUEUE_NAMES,
  type QueueName,
} from '../src/lib/queues.js';
import { QUEUE_WAKE_CHANNEL, QUEUE_WAKE_DEFAULT_FALLBACK_MS, QUEUE_WAKE_LIVENESS_INTERVAL_MS, QueuePollDispatcher,
  QueueWakeUnavailableError, QueueWaker, onQueueNext, parseQueueWakePayload, type QueueWakeListenClient,
  type QueueWakePollReason } from '../src/lib/queue-wake.js';
import { notifyQueueWake, queueWakeReturning } from '../src/lib/queue-wake-sql.js';
import { OBSERVE_CHAT_MESSAGE_JOB } from '../src/lib/chat-observation.js';
import { nativeMentionRef, nativeMentionToken } from '@deft/shared';
import { nativeMentionBacklinks, reconcileNativeMentions } from '../src/lib/native-mentions.js';
import { cleanupNativeMentionFixture, createNativeMentionFixture } from './fixtures/native-mentions.js';

const RUN = randomUUID().slice(0, 8);
const q = (label: string) => `speed-wake:${RUN}:${label}` as QueueName;
let observer: pg.Client;
type SeenNotice = { queue: string; dueMs: number; dueNow?: true; leaseId?: string; hint?: true; at: number };
const notices: SeenNotice[] = [];
/** Every wake notice, any queue (the reply tests use the real agent queue). */
const allNotices: SeenNotice[] = [];
/** Every empty claim's report of its queue's next moment (dequeueJob), any queue. */
const reports: Array<{ queue: string; nextMs: number | null; dbNowMs: number; at: number; sentAt?: number; receivedAt?: number }> = [];
let stopReports: () => void = () => undefined;

before(async () => {
  observer = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await observer.connect();
  observer.on('notification', (message) => {
    if (message.channel !== QUEUE_WAKE_CHANNEL) return;
    const wake = parseQueueWakePayload(message.payload);
    if (wake) allNotices.push({ ...wake, at: performance.now() });
    if (wake?.queue.startsWith(`speed-wake:${RUN}:`)) notices.push({ ...wake, at: performance.now() });
  });
  await observer.query(`LISTEN ${QUEUE_WAKE_CHANNEL}`);
  stopReports = onQueueNext((queue, nextMs, dbNowMs, timing) => {
    reports.push({ queue, nextMs, dbNowMs, at: performance.now(), sentAt: timing?.sentAt, receivedAt: timing?.receivedAt });
  });
});

after(async () => {
  stopReports();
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

/**
 * Work a test starts in the background (claim loops, job completions): the
 * test awaits all of it before its assertions and its teardown, and any
 * error it threw fails the test instead of vanishing.
 */
function backgroundWork() {
  const pending = new Set<Promise<void>>();
  const errors: unknown[] = [];
  return {
    run(work: () => Promise<unknown>): void {
      const promise: Promise<void> = work()
        .then(() => undefined, (error: unknown) => { errors.push(error); })
        .finally(() => { pending.delete(promise); });
      pending.add(promise);
    },
    async drain(): Promise<void> {
      while (pending.size > 0) await Promise.all([...pending]);
      if (errors.length > 0) throw errors[0];
    },
  };
}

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

/** eventually(), and on failure the delivered notices and polls, so a red run says why. */
async function eventuallyShowing(check: () => boolean, message: string, show: () => unknown, ms?: number): Promise<void> {
  try {
    await eventually(check, message, ms);
  } catch (error) {
    throw new Error(`${(error as Error).message}; seen: ${JSON.stringify(show())}`);
  }
}

/** Wait for a dispatcher's in-flight polls (and their follow-ups) to settle. */
async function settledPolls(inFlight: Map<string, Promise<void>>): Promise<void> {
  while (inFlight.size > 0) await Promise.all([...inFlight.values()]);
}

/** A notice that should not come: wait long enough for any delivery. */
async function settleNotices(): Promise<void> {
  await observer.query('SELECT 1');
  await delay(200);
}

async function row(queue: string, name?: string) {
  const { rows } = await observer.query(
    `SELECT *, extract(epoch FROM (run_at - created_at)) * 1000 AS run_after_create_ms,
       extract(epoch FROM (run_at - now())) * 1000 AS run_in_ms,
       ceil(extract(epoch FROM run_at::timestamptz) * 1000)::bigint AS due_ms,
       ceil(extract(epoch FROM lock_expires_at::timestamptz) * 1000)::bigint AS lease_due_ms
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
  // dequeueJob at the base, comments dropped: $1 locked_by, $2 token,
  // $3 lease ms, $4 queue, $5 org, $6 name, $7 data key, $8 data value, $9 agent queue, $10 observe job name.
  claim: `
    UPDATE job_queue
    SET status = 'running',
        started_at = now(),
        completed_at = NULL,
        error = NULL,
        attempts = attempts + 1,
        locked_by = $1,
        lock_token = $2,
        lock_expires_at = now() + ($3 * interval '1 millisecond')
    WHERE id = (
      SELECT id FROM job_queue candidate
      WHERE status = 'pending'
        AND queue = $4
        AND run_at <= now()
        AND ($5::text IS NULL OR org_id = $5)
        AND ($6::text IS NULL OR name = $6)
        AND ($7::text IS NULL OR data->>$7 = $8)
        AND (
          candidate.name <> 'agent-reply'
          OR candidate.queue <> $9
          OR NOT EXISTS (
            SELECT 1 FROM job_queue other
            WHERE other.status IN ('running', 'pending')
              AND other.queue = $9
              AND other.name = 'agent-reply'
              AND other.id <> candidate.id
              AND other.org_id = candidate.org_id
              AND other.data->>'spaceId' = candidate.data->>'spaceId'
              AND (
                (other.status = 'running' AND other.lock_expires_at > now())
                OR (other.status = 'pending' AND other.run_at <= now()
                  AND (other.created_at, other.id) < (candidate.created_at, candidate.id))
              )
          )
        )
      ORDER BY
        CASE
          WHEN queue = $9 AND name IN ('agent-reply', 'agent-employee-message', 'agent-employee-task') THEN 0
          WHEN queue = $9 AND name IN ('employee-trigger', 'agent-employee-trigger', 'plan-executor') THEN 1
          WHEN queue = $9 AND name = $10 THEN 5
          ELSE 3
        END,
        created_at ASC
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    )
    RETURNING id, org_id, name, data, attempts, cron_key, locked_by, lock_token, lock_expires_at`,
};

test('enqueue: the notice comes only after commit, never on rollback, never for a deduplicated no-op', async () => {
  const queue = q('tx');
  await db.transaction(async (tx) => {
    await enqueue(queue, 'tx-job', { a: 1 }, { executor: tx });
    await settleNotices();
    assert.equal(noticesFor(queue).length, 0, 'not delivered before commit');
  });
  await eventually(() => noticesFor(queue).length === 1, 'delivered at commit');
  assert.equal(noticesFor(queue)[0]!.dueMs, Number((await row(queue, 'tx-job'))[0].due_ms), 'the row\'s own run time');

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

test('a delayed enqueue carries its exact run time on the database clock', async () => {
  const queue = q('delayed');
  await enqueue(queue, 'later', {}, { delay: 1_500 });
  await eventually(() => noticesFor(queue).length === 1, 'delayed notice');
  const [notice] = noticesFor(queue);
  const [stored] = await row(queue);
  assert.equal(notice!.dueMs, Number(stored.due_ms));
  assert.ok(Number(stored.run_after_create_ms) === 1_500);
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
      assert.equal(notice.dueMs, Number(n.due_ms), `${c.label}: the notice names the backoff run time`);
      assert.ok(Number(n.run_in_ms) > backoff - 500 && Number(n.run_in_ms) <= backoff, `${c.label}: backoff ${n.run_in_ms}`);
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
    if (!wrongToken) assert.equal(noticesFor(newQueue)[0]!.dueMs, Number(n.due_ms));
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
  assert.equal(noticesFor(newQueue)[0]!.dueMs, Number((await row(newQueue, 'retryable'))[0].due_ms));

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

test('a Drizzle writer notice reads run_at exactly as the claim query does (and as an empty claim reports it)', async () => {
  const queue = q('drizzle');
  const runAt = new Date(Date.now() + 2_000);
  await db.transaction(async (tx) => {
    await tx.insert(jobQueue).values({ queue, name: 'drizzle-job', data: {}, status: 'pending', run_at: runAt });
    await notifyQueueWake(tx, queue, runAt);
  });
  await eventually(() => noticesFor(queue).length === 1, 'drizzle notice');
  const seen = reports.length;
  assert.equal(await dequeueJob(queue, { lockedBy: 'speed-wake-drizzle' }), null, 'not due yet: the claim finds nothing');
  const reported = reports.slice(seen).filter((r) => r.queue === queue);
  assert.equal(reported.length, 1, 'the empty claim reported once, from its own statement');
  assert.equal(reported[0]!.nextMs, noticesFor(queue)[0]!.dueMs, 'the notice and the claim report name the same moment');
  assert.equal(reported[0]!.nextMs, Number((await row(queue))[0].due_ms));
  assert.ok(reported[0]!.dbNowMs < reported[0]!.nextMs!, 'reported with the database clock');
  assert.ok(reported[0]!.sentAt !== undefined && reported[0]!.receivedAt !== undefined
    && reported[0]!.sentAt <= reported[0]!.receivedAt && reported[0]!.receivedAt <= reported[0]!.at,
    'with the statement\'s own send and receive times');
});

test('claim report: an empty claim reports the nearest future run time or live lease end, at most 10 s ahead; passed moments never', async () => {
  const queue = q('report');
  const seenAt = () => reports.length;
  const lastReport = async () => {
    const seen = seenAt();
    assert.equal(await dequeueJob(queue, { lockedBy: 'speed-wake-report' }), null);
    const mine = reports.slice(seen).filter((r) => r.queue === queue);
    assert.equal(mine.length, 1);
    return mine[0]!;
  };
  // Nothing in the queue: the 10 s cap.
  let report = await lastReport();
  assert.ok(report.nextMs! - report.dbNowMs > 9_000 && report.nextMs! - report.dbNowMs <= 10_001, `cap: ${report.nextMs! - report.dbNowMs} ms`);
  // A run time 3 s ahead and a live lease ending 2 s ahead: the lease end.
  await enqueue(queue, 'later', {}, { delay: 3_000 });
  const lease = await insertRunning(queue, 'holder', { attempts: 1, maxAttempts: 3, leaseMs: 2_000 });
  report = await lastReport();
  assert.equal(report.nextMs, await leaseEnd(lease.id), 'the nearest moment: the live lease end');
  // The lease has passed (stale, still running) and a due job is blocked
  // (another transaction holds its row): neither is reported, the run time is.
  await observer.query(`UPDATE job_queue SET lock_expires_at = now() - interval '1 second' WHERE id = $1`, [lease.id]);
  const blocked = randomUUID();
  await observer.query(`INSERT INTO job_queue (id, queue, name, data, status, max_attempts, run_at)
    VALUES ($1, $2, 'blocked', '{}'::jsonb, 'pending', 3, now())`, [blocked, queue]);
  const locker = await db.$client.connect();
  try {
    await locker.query('BEGIN');
    await locker.query('SELECT id FROM job_queue WHERE id = $1 FOR UPDATE', [blocked]);
    report = await lastReport();
    assert.equal(report.nextMs, Number((await row(queue, 'later'))[0].due_ms),
      'a passed lease and a due job the claim skipped are not reported (no busy loop): the next run time is');
  } finally {
    await locker.query('ROLLBACK').catch(() => undefined);
    locker.release();
  }
  // A claim that finds a job reports nothing and returns it exactly as before.
  const seen = seenAt();
  const job = await dequeueJob(queue, { lockedBy: 'speed-wake-report' });
  assert.equal(job?.name, 'blocked');
  assert.equal(reports.slice(seen).filter((r) => r.queue === queue).length, 0, 'no report from a claim that found a job');
});

/** Sessions the queue wake listener has open now (its own application_name). */
async function listenerSessions(): Promise<number> {
  return Number((await observer.query(
    `SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = 'deft-queue-wake'`)).rows[0].n);
}

async function untilListenerSessions(n: number, message: string): Promise<void> {
  for (let tries = 0; tries < 200; tries += 1) {
    if (await listenerSessions() === n) return;
    await delay(10);
  }
  assert.fail(message);
}

test('pool budget: the LISTEN connection is its own client outside every pool; all four ordinary connections keep serving queries', async () => {
  assert.equal(APP_DATABASE_POOL_MAX_CONNECTIONS, 18);
  assert.deepEqual(QUEUE_WAKE_LISTENER_CONNECTIONS, { pool: 'dedicated', connections: 1, minimum_server_connections: 21 });
  const maxConnections = (await observer.query('SHOW max_connections')).rows[0].max_connections;
  console.log(`[speed-queue-wake] test database max_connections ${maxConnections}`);
  assert.ok(queueWakeListenerFits(maxConnections), `this proof needs max_connections >= 21 (got ${maxConnections})`);
  const ordinary = APP_DATABASE_POOL_BUDGET.ordinary;
  // The observer (not a pool connection) holds an advisory lock; each pool
  // query below waits on it, so the pool fills and drains exactly when the
  // test says; no timed sleep decides the result.
  const lock = 1 + Math.floor(Math.random() * 2 ** 30);
  const blockedInDb = async () => Number((await observer.query(
    `SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND classid = 0 AND objid = $1 AND objsubid = 1`,
    [lock])).rows[0].count);
  const sessionsBefore = await listenerSessions();
  const listener = await connectQueueWakeListener();
  await observer.query('SELECT pg_advisory_lock($1::bigint)', [lock]);
  let locked = true;
  let blockers: Array<Promise<unknown>> = [];
  let listenerPid = 0;
  try {
    await listener.query(`LISTEN ${QUEUE_WAKE_CHANNEL}`);
    listenerPid = Number((await listener.query('SELECT pg_backend_pid() AS pid')).rows[0]!.pid);
    const { rows: [activity] } = await observer.query('SELECT application_name FROM pg_stat_activity WHERE pid = $1', [listenerPid]);
    assert.equal(activity?.application_name, 'deft-queue-wake', 'its own named session, not a pool connection');
    assert.equal(await listenerSessions(), sessionsBefore + 1);
    assert.equal(ordinaryPoolUsage().max, ordinary, 'the pool is not grown');
    // Drizzle's execute() is lazy: Promise.resolve() calls then(), so every
    // query is sent to the pool now, before the test waits.
    blockers = Array.from({ length: ordinary },
      () => Promise.resolve(db.execute(sql`SELECT pg_advisory_xact_lock_shared(${lock}::bigint)`)));
    // Steady once all ordinary sessions wait on the lock in the database.
    let inDb = 0;
    for (let tries = 0; tries < 300 && inDb < ordinary; tries += 1) {
      inDb = await blockedInDb();
      if (inDb < ordinary) await delay(10);
    }
    assert.equal(inDb, ordinary, 'all four ordinary queries reached the database beside the listener');
    const busy = ordinaryPoolUsage();
    assert.equal(busy.total, ordinary, 'the pool is full at its ordinary maximum, never above it');
    assert.equal(busy.waiting, 0, 'none waits: the listener holds no ordinary slot');
    await observer.query('SELECT pg_advisory_unlock($1::bigint)', [lock]);
    locked = false;
    await Promise.all(blockers);
    assert.equal((await listener.query('SELECT 1 AS one')).rows[0]!.one, 1, 'the listener is still its own connection');
  } finally {
    if (locked) await observer.query('SELECT pg_advisory_unlock($1::bigint)', [lock]);
    await Promise.allSettled(blockers);
    listener.release(true);
  }
  await untilListenerSessions(sessionsBefore, 'released: the listener session is closed');
});

test('max_connections gate: read once; 21 or more opens the dedicated client, lower or unreadable opens nothing and refuses every time', async () => {
  const base = await listenerSessions();
  const closed: Array<[string, () => Promise<unknown>]> = [
    ['20', async () => '20'],
    ['unreadable (an error)', async () => { throw new Error('denied'); }],
    ['unreadable (no row)', async () => undefined],
    ['unreadable (not a number)', async () => 'many'],
  ];
  for (const [label, read] of closed) {
    let reads = 0;
    const connect = createQueueWakeListenerConnector(async () => { reads += 1; return read(); });
    for (let i = 0; i < 3; i += 1) await assert.rejects(connect(), QueueWakeUnavailableError, label);
    assert.equal(reads, 1, `${label}: read once`);
    assert.equal(await listenerSessions(), base, `${label}: no connection opened`);
  }
  let reads = 0;
  const connect = createQueueWakeListenerConnector(async () => {
    reads += 1;
    return (await observer.query('SHOW max_connections')).rows[0].max_connections;
  });
  const opened: QueueWakeListenClient[] = [];
  try {
    opened.push(await connect(), await connect());
    assert.equal(reads, 1, 'read once, however many connects');
    assert.equal(await listenerSessions(), base + 2);
  } finally {
    for (const client of opened) client.release(true);
  }
  await untilListenerSessions(base, 'released clients are closed');
});

test('max_connections below 21: the waker keeps the old loop only, opens no listener and never retries', async () => {
  const queue = q('unavailable');
  const base = await listenerSessions();
  let connects = 0;
  const reasons: QueueWakePollReason[] = [];
  const connect = createQueueWakeListenerConnector(async () => '20');
  const waker = new QueueWaker({
    queues: [queue],
    connect: async () => { connects += 1; return connect(); },
    poll: (_queue, reason) => { reasons.push(reason); },
    fallbackMs: 1_000, disconnectedPollMs: 100, reconnectMinMs: 50,
  });
  waker.start();
  try {
    await eventually(() => waker.state === 'unavailable', 'unavailable');
    reasons.length = 0;
    await delay(1_050);
    assert.equal(connects, 1, 'never retried');
    assert.ok(reasons.length >= 8 && reasons.length <= 12, `the 100 ms loop only: ${reasons.length} polls in 1.05 s`);
    assert.ok(reasons.every((reason) => reason === 'fallback'));
    assert.equal(await listenerSessions(), base, 'no listener session');
  } finally {
    await waker.stop();
  }
});

test('start-up cost: one max_connections read, one connection, two LISTENs and one self-ping before LISTEN mode', async () => {
  let reads = 0;
  const texts: string[] = [];
  let pings = 0;
  const connector = createQueueWakeListenerConnector(async () => {
    reads += 1;
    return (await db.$client.query('SHOW max_connections')).rows[0].max_connections;
  });
  const waker = new QueueWaker({
    queues: [q('startup')],
    connect: async (): Promise<QueueWakeListenClient> => {
      const client = await connector();
      return {
        ...client,
        query: (text, values) => { texts.push(text); return client.query(text, values); },
        selfPing: { channel: client.selfPing.channel, send: async (token) => { pings += 1; await client.selfPing.send(token); } },
      };
    },
    poll: () => undefined,
    fallbackMs: 60_000, disconnectedPollMs: 60_000,
  });
  const started = performance.now();
  waker.start();
  try {
    await eventually(() => waker.state === 'listening', 'listening');
    const ms = performance.now() - started;
    console.log(`[speed-queue-wake] start-up (once per process): ${reads} SHOW max_connections, 1 connection, `
      + `${texts.length} LISTEN, ${pings} self-ping; LISTEN mode after ${ms.toFixed(1)} ms`);
    assert.equal(reads, 1);
    assert.equal(texts.length, 2);
    assert.equal(texts[0], `LISTEN ${QUEUE_WAKE_CHANNEL}`);
    assert.match(texts[1]!, /^LISTEN deft_queue_wake_ping_\d+_[0-9a-f]{12}$/, 'a channel only this process listens on');
    assert.equal(pings, 1);
  } finally {
    await waker.stop();
  }
});

test('liveness (production defaults): a listener that stops hearing is found within 35 s, polls every second, listens again after its own self-ping', async () => {
  const queue = q('liveness');
  const polls: Array<{ reason: QueueWakePollReason; at: number }> = [];
  const sessions: Array<{ silent: boolean; pid: number }> = [];
  const waker = new QueueWaker({
    queues: [queue],
    connect: async (): Promise<QueueWakeListenClient> => {
      if (sessions.length > 0) await delay(3_000); // a slow reconnect: the 1 s loop shows meanwhile
      const client = await connectQueueWakeListener();
      const pid = Number((await client.query('SELECT pg_backend_pid() AS pid')).rows[0]!.pid);
      const session = { silent: false, pid };
      sessions.push(session);
      return {
        ...client,
        // A socket gone silent without an error: nothing reaches the waker.
        onNotification: (listener) => client.onNotification((payload, channel) => { if (!session.silent) listener(payload, channel); }),
      };
    },
    poll: (_queue, reason) => { polls.push({ reason, at: performance.now() }); },
    fallbackMs: QUEUE_WAKE_DEFAULT_FALLBACK_MS, disconnectedPollMs: 1_000, reconnectMinMs: 1_000,
  });
  waker.start();
  try {
    await eventually(() => waker.state === 'listening', 'listening');
    sessions[0]!.silent = true;
    const silentAt = performance.now();
    await eventually(() => waker.state !== 'listening', 'the silent listener is found', 37_000);
    const detectedAt = performance.now();
    const detectedMs = detectedAt - silentAt;
    await eventually(() => waker.state === 'listening' && sessions.length === 2, 'listening again after its own self-ping', 10_000);
    const recoveredAt = performance.now();
    const down = polls.filter((poll) => poll.reason === 'fallback' && poll.at >= detectedAt - 20 && poll.at <= recoveredAt).map((poll) => poll.at);
    const gaps = down.slice(1).map((at, i) => at - down[i]!);
    console.log(`[speed-queue-wake] liveness (defaults ${QUEUE_WAKE_LIVENESS_INTERVAL_MS} ms + 5000 ms): silent listener found after `
      + `${detectedMs.toFixed(0)} ms; ${down.length} polls while down, gaps ${gaps.map((gap) => gap.toFixed(0)).join('/')} ms; `
      + `LISTEN mode again ${(recoveredAt - detectedAt).toFixed(0)} ms after detection`);
    assert.ok(detectedMs <= 35_500, `found after ${detectedMs} ms (bound 35 s)`);
    assert.ok(down.length >= 3, `the 1 s loop ran while down (${down.length})`);
    assert.ok(down[0]! - detectedAt <= 100, 'polled at once on detection');
    assert.ok(gaps.every((gap) => gap <= 1_200), `every second while down (${gaps})`);
    assert.equal(Number((await observer.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1',
      [sessions[0]!.pid])).rows[0].n), 0, 'the silent session was closed');
    assert.ok(polls.some((poll) => poll.reason === 'listen' && poll.at >= detectedAt), 'one listen poll on recovery');
  } finally {
    await waker.stop();
  }
});

/**
 * A measurement's listener: counts its statements and its self-pings (each a
 * pg_notify through the ordinary pool, 120 an hour of simulated time when
 * the interval is scaled) as listener statements while `counting()`, and
 * records each self-ping's time.
 */
function countingListener(count: { listener: number; pingMs: number[] }, counting: () => boolean): () => Promise<QueueWakeListenClient> {
  return async () => {
    const client = await connectQueueWakeListener();
    return {
      ...client,
      query: (text, values) => { if (counting()) count.listener += 1; return client.query(text, values); },
      selfPing: {
        channel: client.selfPing.channel,
        send: async (token) => {
          const started = performance.now();
          await client.selfPing.send(token);
          if (counting()) {
            count.listener += 1;
            count.pingMs.push(performance.now() - started);
          }
        },
      },
    };
  };
}

/**
 * Idle claim statements and DB time per call, old and new side by side: the
 * same window, the same pool, the same fixture (one far-future job in each of
 * two queues per side). The old side runs the base claim statement (OLD.claim)
 * every tick, as the old 1 s loop did; the new side runs the current
 * dequeueJob from the waker. Listener statements count on the new side.
 */
async function measurePairedIdle(windowMs: number, scale: number) {
  const queues = { old: [q('idle-old-a'), q('idle-old-b')], new: [q('idle-new-a'), q('idle-new-b')] };
  for (const queue of [...queues.old, ...queues.new]) await enqueue(queue, 'far-future', {}, { delay: 3_600_000 });
  await settleNotices();
  const side = () => ({ calls: [] as number[], rowsReturned: 0, listener: 0, pingMs: [] as number[] });
  const sides = { old: side(), new: side() };
  let measuring = false;
  const background = backgroundWork();
  const oldClaim = async (queue: string) => {
    const started = performance.now();
    const result = await db.$client.query(OLD.claim,
      ['speed-wake-old', randomUUID(), 60_000, queue, null, null, null, null, QUEUE_NAMES.AGENT_JOBS, OBSERVE_CHAT_MESSAGE_JOB]);
    sides.old.calls.push(performance.now() - started);
    sides.old.rowsReturned += result.rowCount ?? 0;
  };
  const newClaim = async (queue: string) => {
    const started = performance.now();
    const job = await dequeueJob(queue as QueueName, { lockedBy: 'speed-wake-new' });
    sides.new.calls.push(performance.now() - started);
    if (job) sides.new.rowsReturned += 1;
  };
  const timer = setInterval(() => { if (measuring) for (const queue of queues.old) background.run(() => oldClaim(queue)); }, 1_000 / scale);
  const waker = new QueueWaker({
    queues: queues.new,
    connect: countingListener(sides.new, () => measuring),
    poll: (queue) => { if (measuring) background.run(() => newClaim(queue)); },
    fallbackMs: 10_000 / scale,
    disconnectedPollMs: 1_000 / scale,
    livenessIntervalMs: QUEUE_WAKE_LIVENESS_INTERVAL_MS / scale,
  });
  waker.start();
  const count = async (list: string[]) =>
    Number((await observer.query('SELECT count(*) FROM job_queue WHERE queue = ANY($1)', [list])).rows[0].count);
  try {
    await eventually(() => waker.state === 'listening', 'listening');
    await delay(300); // past start-up: steady state only
    const before = { old: await count(queues.old), new: await count(queues.new) };
    measuring = true;
    await delay(windowMs);
    measuring = false;
    clearInterval(timer);
    await waker.stop();
    await background.drain();
    const after = { old: await count(queues.old), new: await count(queues.new) };
    const summary = (kind: 'old' | 'new') => {
      const { calls, rowsReturned, listener: listenerStatements, pingMs } = sides[kind];
      const pingSumMs = pingMs.reduce((total, ms) => total + ms, 0);
      const sorted = [...calls].sort((a, b) => a - b);
      const pick = (p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]! : 0;
      const statements = calls.length + listenerStatements;
      const sumMs = calls.reduce((total, ms) => total + ms, 0);
      return {
        statements, perMinute: statements * (60_000 / (windowMs * scale)), rowsReturned,
        jobRowDelta: after[kind] - before[kind], p50Ms: Number(pick(0.5).toFixed(2)), p95Ms: Number(pick(0.95).toFixed(2)),
        claims: calls.length, listenerStatements, sumMs: Number(sumMs.toFixed(2)),
        meanMs: Number((calls.length ? sumMs / calls.length : 0).toFixed(2)),
        claimsPerHour: calls.length * (3_600_000 / (windowMs * scale)),
        claimDbMsPerHour: Number((sumMs * (3_600_000 / (windowMs * scale))).toFixed(1)),
        pings: pingMs.length, pingsPerHour: pingMs.length * (3_600_000 / (windowMs * scale)),
        pingDbMsPerHour: Number((pingSumMs * (3_600_000 / (windowMs * scale))).toFixed(1)),
        dbMsPerHour: Number(((sumMs + pingSumMs) * (3_600_000 / (windowMs * scale))).toFixed(1)),
      };
    };
    return { old: summary('old'), fresh: summary('new') };
  } finally {
    clearInterval(timer);
    await waker.stop();
    await background.drain();
  }
}

test('idle: at least 80% fewer claim statements than the 1 s loop, no extra job rows, nothing claimed', async () => {
  // Time runs 10x faster than in production for both loops alike:
  // old = 100 ms ticks of the old claim, new = 1 s fallback; 6 s here is one
  // real minute. Both sides run in the same window on the same fixture.
  const scale = 10;
  const { old, fresh } = await measurePairedIdle(6_000, scale);
  console.log(`[speed-queue-wake] idle per minute (paired): old claim ${old.perMinute} statements (p50 ${old.p50Ms} ms, p95 ${old.p95Ms} ms), `
    + `new ${fresh.perMinute} statements (p50 ${fresh.p50Ms} ms, p95 ${fresh.p95Ms} ms)`);
  console.log(`[speed-queue-wake] idle claims (paired, CI measured): old OLD.claim ${old.claims} calls, sum ${old.sumMs} ms, `
    + `mean ${old.meanMs} ms, p50 ${old.p50Ms} ms, p95 ${old.p95Ms} ms, ${old.claimsPerHour}/h, ${old.claimDbMsPerHour} DB ms/h; `
    + `new dequeueJob ${fresh.claims} calls, sum ${fresh.sumMs} ms, mean ${fresh.meanMs} ms, p50 ${fresh.p50Ms} ms, p95 ${fresh.p95Ms} ms, `
    + `${fresh.claimsPerHour}/h, ${fresh.claimDbMsPerHour} DB ms/h, listener ${fresh.listenerStatements} statements `
    + `(of which ${fresh.pings} self-pings: ${fresh.pingsPerHour}/h, ${fresh.pingDbMsPerHour} DB ms/h); `
    + `new total ${fresh.dbMsPerHour} DB ms/h vs old ${old.dbMsPerHour} DB ms/h`);
  assert.ok(old.perMinute >= 110 && old.perMinute <= 125, `old loop ${old.perMinute}/min`);
  assert.ok(fresh.perMinute <= old.perMinute * 0.2, `new ${fresh.perMinute}/min vs old ${old.perMinute}/min`);
  assert.ok(fresh.perMinute <= 24, `new ${fresh.perMinute}/min`);
  assert.equal(old.rowsReturned, 0);
  assert.equal(fresh.rowsReturned, 0, 'an idle loop claims nothing');
  assert.equal(old.jobRowDelta, 0);
  assert.equal(fresh.jobRowDelta, 0, 'no job rows added while idle');
});

/** The base completeJob statement: $1 id, $2 lock token. */
const OLD_COMPLETE = `
  UPDATE job_queue
  SET status = 'completed', completed_at = now(), error = NULL,
      locked_by = NULL, lock_token = NULL, lock_expires_at = NULL
  WHERE id = $1 AND status = 'running' AND lock_token = $2 AND lock_expires_at > now()
  RETURNING id`;

/** Measured job rate, 14–15 UTC after the resize: successes a hour, no retries. */
const MEASURED_RATE = { agent: 1902, scheduled: 1591 } as const;
const MEASURED_TOTAL = MEASURED_RATE.agent + MEASURED_RATE.scheduled; // 3493
/** Old pickup p95 under load in that window (ms). */
const OLD_PICKUP_P95 = { agent: 999, scheduled: 945 } as const;

type LoadKind = keyof typeof MEASURED_RATE;
type LoadSide = 'old' | 'new';
type ClaimRecord = { id: string | null; wakesFrom: number; sentAt: number; returnedAt: number; ms: number; got: boolean; trigger: string; reasons: string[]; followUp: boolean; afterSuccess: boolean };
type LoadClaim = ClaimRecord & { kind: LoadKind };

function timingStats(values: number[], perHour: number) {
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]! : 0;
  const sum = values.reduce((total, value) => total + value, 0);
  const round = (value: number) => Number(value.toFixed(2));
  return {
    count: values.length, sumMs: round(sum), meanMs: round(values.length ? sum / values.length : 0),
    p50Ms: round(pick(0.5)), p95Ms: round(pick(0.95)), p99Ms: round(pick(0.99)),
    perHour: round(values.length * perHour), dbMsPerHour: round(sum * perHour),
  };
}

/** What caused one claim run: every wake asked for since the previous run started; `wakesFrom`: that start, or when the queue's idle time ended. */
type RunCause = { label: string; reasons: string[]; followUp: boolean; wakesFrom: number };
const TICK: RunCause = { label: 'tick', reasons: ['tick'], followUp: false, wakesFrom: 0 };
const TIME_REASONS = ['fallback', 'start', 'listen'];
const isTimeDriven = (label: string) => label.split('+').every((reason) => TIME_REASONS.includes(reason));

/**
 * Why each new-side claim run happened. Every wake the waker asks for (and
 * every freed slot after a poll that stopped at capacity) is added to its
 * queue's pending set; a run takes and clears the set when it starts. A wake
 * that arrives while a run is in flight stays in the set for the coalesced
 * follow-up run, so a fallback merged into a follow-up is still named (and
 * the run is marked followUp). A run with several reasons is ambiguous: the
 * conservative fallback count includes every run with a fallback among its
 * reasons; the strict count only runs caused by the fallback alone. A run
 * with no recorded reason (none expected) is 'unattributed', never a fallback,
 * since every fallback poll records its reason before it dispatches.
 */
function wakeAttribution() {
  const pending = new Map<string, { reasons: Set<string>; followUp: boolean }>();
  const wakesFrom = new Map<string, number>();
  return {
    request(queue: string, reason: string, inFlight: boolean): void {
      if (!inFlight) wakesFrom.set(queue, performance.now());
      const entry = pending.get(queue) ?? { reasons: new Set<string>(), followUp: false };
      entry.reasons.add(reason);
      if (inFlight) entry.followUp = true;
      pending.set(queue, entry);
    },
    take(queue: string, retry: boolean): RunCause {
      const entry = pending.get(queue);
      pending.delete(queue);
      const reasons = [...(entry?.reasons ?? [])];
      if (retry) reasons.push('retry');
      reasons.sort();
      const now = performance.now();
      const from = wakesFrom.get(queue) ?? now;
      wakesFrom.set(queue, now);
      return { label: reasons.length > 0 ? reasons.join('+') : 'unattributed', reasons, followUp: entry?.followUp ?? false, wakesFrom: from };
    },
  };
}

/**
 * What the waker itself heard and asked for, so every pickup can be held
 * against its own job's wake: each wake notice that reached the waker's own
 * connection, and each poll it asked for (a 'notify' poll with the notice it
 * was asked for).
 */
function wakeEvidence() {
  const heard: Array<{ payload: string; at: number }> = [];
  const asked: Array<{ queue: string; reason: QueueWakePollReason; payload?: string; at: number }> = [];
  let handling: string | undefined;
  return {
    heard,
    asked,
    listen: (connect: () => Promise<QueueWakeListenClient>) => async (): Promise<QueueWakeListenClient> => {
      const client = await connect();
      return {
        ...client,
        onNotification: (listener) => client.onNotification((payload, channel) => {
          if (channel === QUEUE_WAKE_CHANNEL && payload !== undefined) heard.push({ payload, at: performance.now() });
          handling = payload;
          try {
            listener(payload, channel);
          } finally {
            handling = undefined;
          }
        }),
      };
    },
    poll(queue: string, reason: QueueWakePollReason): void {
      asked.push({ queue, reason, payload: reason === 'notify' ? handling : undefined, at: performance.now() });
    },
  };
}
type WakeEvidence = Pick<ReturnType<typeof wakeEvidence>, 'heard' | 'asked'>;

/** A claimed job: its own notices and when it could first run (epoch ms on the database clock). */
type PickedJob = { queue: string; notices: string[]; readyMs: number };
/** The waker's own check of a run time comes at most this long after it (15 ms slack, rounded up to 50 ms). */
const OWN_CHECK_WITHIN_MS = 65;
/** The database clock is read in whole milliseconds and its offset is a lower bound: a moment mapped to the timer clock can be this much late. */
const CLOCK_GRAIN_MS = 5;
/** A commit shows its row to a claim before its notice reaches the listener: a wake this close behind the claim was on its way. */
const NOTICE_BEHIND_MS = 5;

/**
 * Had this job's own wake come by the time the claim that took it came back,
 * or right behind it (NOTICE_BEHIND_MS)?
 * Then the wake was there, and a fallback in the same moment only happened to
 * be first: while slow writers hold the pool's connections its claim waits
 * for one, then takes the jobs they have just committed, and their notices
 * arrive meanwhile.
 * Its own wake is a poll the waker asked for once the job could run, for one
 * of the job's own notices or, for a job written with a later run time, at its
 * queue's next check, since the run before this one began: an earlier one had
 * a run of its own, so if a fallback had to follow, that wake came to nothing.
 * A run time just before a fallback gets no check of its own
 * (QueueWaker.advance): with its notice heard, a fallback, or a claim, no
 * later than that check could have been is on time. Anything else, a notice
 * lost or late, counts as a pickup that needed the fallback.
 */
function hadOwnWake(job: PickedJob, claim: Pick<ClaimRecord, 'wakesFrom' | 'sentAt' | 'returnedAt'>, evidence: WakeEvidence, clockOffsetMs: number): boolean {
  const readyAt = job.readyMs - clockOffsetMs;
  const until = claim.returnedAt + NOTICE_BEHIND_MS;
  const asked = evidence.asked.filter((poll) => poll.queue === job.queue && poll.at >= Math.max(claim.wakesFrom, readyAt - CLOCK_GRAIN_MS) && poll.at <= until);
  const later = job.notices.some((notice) => !notice.endsWith('!'));
  if (asked.some((poll) => (poll.reason === 'deadline' && later) || (poll.payload !== undefined && job.notices.includes(poll.payload)))) return true;
  return [claim.sentAt, ...asked.filter((poll) => poll.reason === 'fallback').map((poll) => poll.at)].some((at) => at <= readyAt + OWN_CHECK_WITHIN_MS + CLOCK_GRAIN_MS)
    && evidence.heard.some((notice) => notice.at <= until && !notice.payload.endsWith('!') && job.notices.includes(notice.payload));
}

/** Database clock minus timer clock: the closest of the lower bounds the empty claims report. */
function measuredClockOffset(from: number): number {
  return Math.max(...reports.slice(from).filter((r) => r.receivedAt !== undefined).map((r) => r.dbNowMs - r.receivedAt!));
}

/**
 * How many of these notices, one per written job, came to nothing: a due one
 * (`!`) must have made the waker ask for a poll of its queue, a later one must
 * have been heard.
 */
function noticesWithoutWake(payloads: string[], evidence: WakeEvidence): number {
  const left = new Map<string, number>();
  const arrived = [...evidence.asked.flatMap((poll) => (poll.payload?.endsWith('!') && parseQueueWakePayload(poll.payload)?.queue === poll.queue ? [poll.payload] : [])),
    ...evidence.heard.flatMap((notice) => (notice.payload.endsWith('!') ? [] : [notice.payload]))];
  for (const payload of arrived) left.set(payload, (left.get(payload) ?? 0) + 1);
  return payloads.filter((payload) => {
    const count = left.get(payload) ?? 0;
    left.set(payload, count - 1);
    return count <= 0;
  }).length;
}

const PLAIN_WRITE_EVERY_MS = 200;

/**
 * How long each plain write took from when it was due: on their one
 * connection a write behind a stalled one waits too, so a disk that stands
 * still for a second makes five slow writes, not one.
 */
function fromWhenDue(took: number[]): number[] {
  let behind = 0;
  return took.map((ms) => {
    const sinceDue = behind + ms;
    behind = Math.max(0, sinceDue - PLAIN_WRITE_EVERY_MS);
    return sinceDue;
  });
}

/**
 * Plain writes on a connection of their own beside a measurement, five a
 * second: how steady the machine itself is, whatever either side does with
 * the shared pool. Each is timed inside the database, its commit included, so
 * a worker that blocks its own process does not pass for a slow machine.
 * `stop` returns their p95 in real ms.
 */
function plainWrites() {
  const queue = q('plain-writes');
  const took = 'speed_wake.plain_writes_ms';
  const write = `DO $$
    DECLARE started timestamptz := clock_timestamp();
    BEGIN
      INSERT INTO job_queue (id, queue, name, data, status, max_attempts, run_at)
      VALUES (gen_random_uuid(), '${queue}', 'plain-write', '{}', 'pending', 3, now());
      COMMIT;
      PERFORM set_config('${took}', concat_ws(',', NULLIF(current_setting('${took}', true), ''),
        extract(epoch FROM clock_timestamp() - started) * 1000), false);
    END $$`;
  const writes = backgroundWork();
  writes.run(() => observer.query('SELECT set_config($1, $2, false)', [took, '']));
  const timer = setInterval(() => writes.run(() => observer.query(write)), PLAIN_WRITE_EVERY_MS);
  return {
    async stop(): Promise<number> {
      clearInterval(timer);
      await writes.drain();
      const { rows: [{ ms }] } = await observer.query('SELECT current_setting($1) AS ms', [took]);
      const { rowCount } = await observer.query('DELETE FROM job_queue WHERE queue = $1', [queue]);
      const each = ms ? String(ms).split(',').map(Number) : [];
      assert.equal(each.length, rowCount, 'every plain write timed');
      return timingStats(fromWhenDue(each), 1).p95Ms;
    },
  };
}

/** Plain writes with a p95 above this, in real ms: the machine itself was stalling. */
const UNEVEN_WRITE_P95_MS = 20;
const MAX_MEASUREMENTS = 3;
/** One tick of the old loop in these measurements, in real ms (1 s, clock x10): a p95 later by more is not put down to the machine. */
const OLD_TICK_MS = 100;

/** A time comparison that did not hold, by `overMs` in real ms: with the old loop on the same machine, or with production's own number. */
type Missed = { what: string; with: 'old loop' | 'production'; overMs: number; seen: string };

/**
 * Judges a paired measurement. `judge` asserts every fact itself, in every
 * measurement, and returns the time comparisons that did not hold with the
 * p95 of the plain writes beside it. On an even machine each of them fails at
 * once. Only when those plain writes were slow too is it measured again, at
 * most three times, until each has held once or the machine was even. On one
 * that stalled in all three, production's numbers say nothing, and the old
 * loop must have been met in one of them to within the plain writes' own p95,
 * one tick at most: two p95s closer than that differ by which side the stalls
 * happened to hit.
 */
async function judgeMeasured<R>(measure: (round: number) => Promise<R>,
  judge: (result: R) => Promise<{ missed: Missed[]; plainWriteP95Ms: number }>): Promise<void> {
  // What has not held in any measurement so far, and what of it was never close to the old loop.
  let open: Missed[] | undefined;
  let far: Missed[] | undefined;
  const still = (now: Missed[], before = now) => now.filter((one) => before.some((other) => other.what === one.what && other.with === one.with));
  for (let round = 1; ; round += 1) {
    const { missed, plainWriteP95Ms } = await judge(await measure(round));
    const fail = (failed: Missed[]): never => assert.fail(
      `${failed.map((one) => one.seen).join('; ')} (measurement ${round} of at most ${MAX_MEASUREMENTS}, plain writes p95 ${plainWriteP95Ms} ms)`);
    if (plainWriteP95Ms <= UNEVEN_WRITE_P95_MS) {
      if (missed.length > 0) fail(missed);
      return;
    }
    open = still(missed, open);
    far = still(missed.filter((one) => one.with === 'old loop' && one.overMs > Math.min(plainWriteP95Ms, OLD_TICK_MS)), far);
    if (open.length === 0) return;
    if (round < MAX_MEASUREMENTS) {
      console.log(`[speed-queue-wake] uneven machine (plain writes p95 ${plainWriteP95Ms} ms), measuring again: ${open.map((one) => one.seen).join('; ')}`);
      continue;
    }
    if (far.length > 0) fail(far);
    console.log(`[speed-queue-wake] uneven machine in all ${round} measurements, too close to tell or production's own number: ${open.map((one) => one.seen).join('; ')}`);
    return;
  }
}

/**
 * Successful claims (one per job picked up, no empty polls) by the cause of
 * their run. `ownWake` says whether a claimed job's own wake had come by the
 * time its claim came back, or right behind it; a pickup by a run with a
 * fallback among its reasons and no wake of its own is one that needed the
 * fallback.
 */
function pickupAttribution(claims: ClaimRecord[], ownWake: (claim: ClaimRecord) => boolean = () => false) {
  const got = claims.filter((claim) => claim.got);
  const byTrigger: Record<string, number> = {};
  for (const claim of got) byTrigger[claim.trigger] = (byTrigger[claim.trigger] ?? 0) + 1;
  const fallbackOnly = got.filter((claim) => claim.reasons.length > 0 && claim.reasons.every((reason) => reason === 'fallback')).length;
  const withFallback = got.filter((claim) => claim.reasons.includes('fallback')).length;
  const neededFallback = got.filter((claim) => claim.reasons.includes('fallback') && !ownWake(claim)).length;
  const share = (count: number) => (got.length > 0 ? Number((count / got.length).toFixed(4)) : 0);
  return {
    successful: got.length, byTrigger,
    inFollowUpRuns: got.filter((claim) => claim.followUp).length,
    notice: got.filter((claim) => claim.reasons.includes('notify')).length,
    deadline: got.filter((claim) => claim.reasons.includes('deadline')).length,
    fallbackOnly, fallbackAmbiguous: withFallback - fallbackOnly, fallbackConservative: withFallback,
    fallbackShareStrict: share(fallbackOnly), fallbackShareConservative: share(withFallback),
    neededFallback, neededFallbackShare: share(neededFallback),
  };
}

/** A fixed pseudo-random sequence, so both sides and every run share one plan. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * SIMULATION on the CI database, old and new side by side on one arrival
 * plan: agent and scheduled jobs at the measured rate, time running `scale`
 * times faster for both (old tick 1 s / scale, new fallback 10 s / scale).
 * Every number counted or timed here is a real statement on the CI
 * database; only the clock is compressed. The old side runs the base claim
 * (OLD.claim) and completion (OLD_COMPLETE) every tick per queue until a
 * claim comes back empty or the queue is full, as the old 1 s loop did; the
 * new side runs dequeueJob and completeJob from the waker, through the
 * dispatcher, polling a freed slot only after a poll that stopped at
 * capacity. Jobs hold their slot for a representative time.
 */
async function measurePairedLoad(windowMs: number, scale: number, round: number) {
  const realSeconds = (windowMs * scale) / 1_000;
  const counts = {
    agent: Math.round((MEASURED_RATE.agent * realSeconds) / 3_600),
    scheduled: Math.round((MEASURED_RATE.scheduled * realSeconds) / 3_600),
  };
  const total = counts.agent + counts.scheduled;
  const workMs: Record<LoadKind, number> = { agent: 3_000 / scale, scheduled: 300 / scale };
  const capacity: Record<LoadKind, number> = { agent: 5, scheduled: 25 };
  const delayedMs = 2_000 / scale; // half the scheduled jobs are due later
  const queues: Record<LoadSide, Record<LoadKind, QueueName>> = {
    old: { agent: q(`load-${round}-old-agent`), scheduled: q(`load-${round}-old-scheduled`) },
    new: { agent: q(`load-${round}-new-agent`), scheduled: q(`load-${round}-new-scheduled`) },
  };
  const kindOf = (queue: string): LoadKind => (queue === queues.new.agent || queue === queues.old.agent ? 'agent' : 'scheduled');
  const random = seededRandom(3493);
  const plan = (Object.keys(counts) as LoadKind[])
    .flatMap((kind) => Array.from({ length: counts[kind] }, (_, i) => ({
      kind, at: ((i + random()) * windowMs) / counts[kind],
      delayMs: kind === 'scheduled' && i % 2 === 1 ? delayedMs : 0,
    })))
    .sort((a, b) => a.at - b.at);

  const record = () => ({ claims: [] as LoadClaim[], enqueueMs: [] as number[], completeMs: [] as number[], listener: 0, pingMs: [] as number[], done: 0 });
  const rec: Record<LoadSide, ReturnType<typeof record>> = { old: record(), new: record() };
  const running: Record<LoadSide, Record<LoadKind, number>> = { old: { agent: 0, scheduled: 0 }, new: { agent: 0, scheduled: 0 } };
  const background = backgroundWork();
  let measuring = true;

  type Claimed = { id: string; token: string };
  const claimOne: Record<LoadSide, (queue: QueueName) => Promise<Claimed | null>> = {
    old: async (queue) => {
      const result = await db.$client.query(OLD.claim,
        ['speed-wake-load-old', randomUUID(), 60_000, queue, null, null, null, null, QUEUE_NAMES.AGENT_JOBS, OBSERVE_CHAT_MESSAGE_JOB]);
      const claimed = result.rows[0];
      return claimed ? { id: claimed.id, token: claimed.lock_token } : null;
    },
    new: async (queue) => {
      const job = await dequeueJob(queue, { lockedBy: 'speed-wake-load-new' });
      return job ? { id: job.id, token: job.lockToken } : null;
    },
  };
  const completeOne: Record<LoadSide, (job: Claimed) => Promise<boolean>> = {
    old: async (job) => ((await db.$client.query(OLD_COMPLETE, [job.id, job.token])).rowCount ?? 0) === 1,
    new: (job) => completeJob(job.id, job.token),
  };
  const finished: Record<LoadSide, (queue: QueueName) => void> = { old: () => undefined, new: () => undefined };

  /** The worker's claim loop in small. Resolves true when it stopped at capacity. */
  const claimBatch = async (side: LoadSide, queue: QueueName, cause: RunCause): Promise<boolean> => {
    const kind = kindOf(queue);
    let afterSuccess = false;
    for (;;) {
      if (!measuring) return false;
      if (running[side][kind] >= capacity[kind]) return true;
      const started = performance.now();
      const job = await claimOne[side](queue);
      const returnedAt = performance.now();
      rec[side].claims.push({ kind, id: job?.id ?? null, wakesFrom: cause.wakesFrom, sentAt: started, returnedAt, ms: returnedAt - started, got: job !== null,
        trigger: cause.label, reasons: cause.reasons, followUp: cause.followUp, afterSuccess });
      if (!job) return false;
      afterSuccess = true;
      running[side][kind] += 1;
      background.run(async () => {
        await delay(workMs[kind]); // the job's own work
        const completing = performance.now();
        assert.equal(await completeOne[side](job), true, `${side} completed ${job.id}`);
        rec[side].completeMs.push(performance.now() - completing);
        running[side][kind] -= 1;
        rec[side].done += 1;
        finished[side](queue);
      });
    }
  };

  // Old: a tick every 1 s / scale per queue, skipped while that queue's batch runs.
  const oldBusy = new Set<string>();
  const tick = setInterval(() => {
    for (const queue of Object.values(queues.old)) {
      if (!measuring || oldBusy.has(queue)) continue;
      oldBusy.add(queue);
      background.run(() => claimBatch('old', queue, TICK).finally(() => oldBusy.delete(queue)));
    }
  }, 1_000 / scale);

  // New: waker -> dispatcher; a freed slot polls only after a poll that stopped at capacity.
  const inFlight = new Map<string, Promise<void>>();
  const causes = wakeAttribution();
  const lastFull = new Set<string>();
  const dispatcher = new QueuePollDispatcher<string>({
    inFlight,
    run: async (queue, retry) => {
      const full = await claimBatch('new', queue as QueueName, causes.take(queue, retry));
      if (full) lastFull.add(queue); else lastFull.delete(queue);
      return full;
    },
    isRunning: () => measuring,
    retryOnFailure: () => measuring,
  });
  finished.new = (queue) => {
    // A freed slot polls only after a poll that stopped at capacity.
    if (lastFull.has(queue)) causes.request(queue, 'release', inFlight.has(queue));
    dispatcher.released(queue);
  };
  const evidence = wakeEvidence();
  const reportsFrom = reports.length;
  const waker = new QueueWaker({
    queues: Object.values(queues.new),
    connect: evidence.listen(countingListener(rec.new, () => measuring)),
    poll: (queue, reason) => {
      causes.request(queue, reason, inFlight.has(queue));
      evidence.poll(queue, reason);
      dispatcher.dispatch(queue, true);
    },
    fallbackMs: QUEUE_WAKE_DEFAULT_FALLBACK_MS / scale,
    disconnectedPollMs: 1_000 / scale,
    livenessIntervalMs: QUEUE_WAKE_LIVENESS_INTERVAL_MS / scale,
  });

  const startedAt = performance.now();
  waker.start();
  let elapsedMs = 0;
  const plain = plainWrites();
  let plainWriteP95Ms = 0;
  try {
    // Every job is written while the waker listens, so every notice must reach it.
    await eventually(() => waker.state === 'listening', 'listening');
    for (const arrival of plan) {
      const wait = startedAt + arrival.at - performance.now();
      if (wait > 0) await delay(wait); // the arrival plan's own clock
      const name = `load-${arrival.kind}`;
      background.run(async () => {
        const started = performance.now();
        await db.$client.query(OLD.enqueue,
          [randomUUID(), null, queues.old[arrival.kind], name, '{}', 3, arrival.delayMs, null]);
        rec.old.enqueueMs.push(performance.now() - started);
      });
      background.run(async () => {
        const started = performance.now();
        await enqueue(queues.new[arrival.kind], name, {}, { delay: arrival.delayMs });
        rec.new.enqueueMs.push(performance.now() - started);
      });
    }
    await eventually(() => rec.old.done === total && rec.new.done === total,
      `done old ${rec.old.done}/${total}, new ${rec.new.done}/${total}`, windowMs + 15_000);
    elapsedMs = performance.now() - startedAt;
  } finally {
    measuring = false;
    clearInterval(tick);
    dispatcher.stop();
    await waker.stop();
    await settledPolls(inFlight);
    plainWriteP95Ms = await plain.stop();
    await background.drain();
  }

  const perHour = 3_600_000 / (elapsedMs * scale);
  const clockOffsetMs = measuredClockOffset(reportsFrom);
  const pickups = async (side: LoadSide) => {
    // The notice's own moment, read as its writer read it (queue-wake-sql.ts).
    const { rows } = await db.$client.query(`
      SELECT id, queue, status, attempts, run_at > created_at AS due_later,
             ceil(extract(epoch FROM run_at::timestamptz) * 1000)::bigint::text AS run_ms,
             extract(epoch FROM (started_at - run_at)) * 1000 AS pickup_ms
      FROM job_queue WHERE queue = ANY($1)`, [Object.values(queues[side])]);
    return rows.map((r) => {
      const notice = `${r.queue}:${r.run_ms}${r.due_later ? '' : '!'}`;
      const job: PickedJob = { queue: r.queue, notices: [notice], readyMs: Number(r.run_ms) };
      return { id: r.id as string, kind: kindOf(r.queue), status: r.status as string, attempts: Number(r.attempts), ms: Number(r.pickup_ms), notice, job };
    });
  };
  const summarize = async (side: LoadSide) => {
    const claims = rec[side].claims;
    const rows = await pickups(side);
    const byTrigger: Record<string, number> = {};
    for (const claim of claims) if (!claim.got && !claim.afterSuccess) byTrigger[claim.trigger] = (byTrigger[claim.trigger] ?? 0) + 1;
    const pickup = (kind: LoadKind) => timingStats(rows.filter((r) => r.kind === kind).map((r) => r.ms * scale), perHour);
    const jobs = new Map(rows.map((r) => [r.id, r.job]));
    const ownWake = (claim: ClaimRecord) => {
      const job = claim.id === null ? undefined : jobs.get(claim.id);
      return job !== undefined && hadOwnWake(job, claim, evidence, clockOffsetMs);
    };
    return {
      rows,
      noticesWithoutWake: side === 'new' ? noticesWithoutWake(rows.map((r) => r.notice), evidence) : 0,
      pickupCauses: {
        all: pickupAttribution(claims, ownWake),
        agent: pickupAttribution(claims.filter((c) => c.kind === 'agent'), ownWake),
        scheduled: pickupAttribution(claims.filter((c) => c.kind === 'scheduled'), ownWake),
      },
      emptyInFollowUpRuns: claims.filter((c) => !c.got && c.followUp).length,
      successful: timingStats(claims.filter((c) => c.got).map((c) => c.ms), perHour),
      trailingEmpty: timingStats(claims.filter((c) => !c.got && c.afterSuccess).map((c) => c.ms), perHour),
      emptyPolls: timingStats(claims.filter((c) => !c.got && !c.afterSuccess).map((c) => c.ms), perHour),
      emptyPollsByTrigger: byTrigger,
      allClaims: timingStats(claims.map((c) => c.ms), perHour),
      enqueue: timingStats(rec[side].enqueueMs, perHour),
      complete: timingStats(rec[side].completeMs, perHour),
      listenerStatements: rec[side].listener,
      listenerPerHour: Number((rec[side].listener * perHour).toFixed(2)),
      selfPings: timingStats(rec[side].pingMs, perHour),
      batches: claims.filter((c) => !c.afterSuccess).length,
      pickupScaled: { agent: pickup('agent'), scheduled: pickup('scheduled') },
    };
  };
  return { total, counts, scale, elapsedMs, perHour, plainWriteP95Ms, old: await summarize('old'), fresh: await summarize('new') };
}

test('load (paired simulation at 3493 jobs a hour): fewer claim statements a hour, pickup p95 no worse than the old loop', async () => {
  await judgeMeasured((round) => measurePairedLoad(12_000, 10, round), judgePairedLoad);
});

async function judgePairedLoad(result: Awaited<ReturnType<typeof measurePairedLoad>>) {
  const { old, fresh, total, scale } = result;
  const statementsPerHour = (summary: typeof old) => summary.allClaims.perHour + summary.listenerPerHour;
  // Arithmetic at exactly 3493 jobs a hour from the measured per-job ratios.
  // BEFORE: two 1 s loops (agent, scheduled), each tick ends with one empty
  // claim (7200 a hour), plus one successful claim per job.
  const before = 2 * 3_600 + MEASURED_TOTAL;
  // AFTER: one successful claim per job, plus the empty claims the jobs cause
  // (trailing empties and empty polls from a notice, run time, release,
  // retry or follow-up) per job, plus the time-driven empty polls (fallback,
  // start, listen) and listener statements a hour as measured.
  // A run label is time-driven when all its reasons are (fallback, start,
  // listen); a run that coalesced a time reason with a job reason counts as
  // job-driven here (it is the larger, per-job term).
  const jobDriven = (summary: typeof old) => summary.trailingEmpty.count
    + Object.entries(summary.emptyPollsByTrigger)
      .filter(([trigger]) => trigger !== 'tick' && !isTimeDriven(trigger))
      .reduce((sum, [, count]) => sum + count, 0);
  const timeDriven = (summary: typeof old) => Object.entries(summary.emptyPollsByTrigger)
    .filter(([trigger]) => isTimeDriven(trigger))
    .reduce((sum, [, count]) => sum + count, 0) * result.perHour;
  const freshEmptyPerJob = jobDriven(fresh) / total;
  const afterArithmetic = MEASURED_TOTAL * (1 + freshEmptyPerJob) + timeDriven(fresh) + fresh.listenerPerHour;
  const show = (label: string, value: unknown) => console.log(`[speed-queue-wake] load ${label}: ${JSON.stringify(value)}`);
  show('fixture (SIMULATION on the CI database, clock x' + scale + ')', {
    jobs: result.counts, elapsedMs: Math.round(result.elapsedMs), simulatedSecondsPerRealHour: 3_600 / (result.elapsedMs * scale / 1_000),
  });
  for (const [side, summary] of [['old', old], ['new', fresh]] as const) {
    show(`${side} claims (CI measured, per hour of simulated time)`, {
      successful: summary.successful, trailingEmpty: summary.trailingEmpty, emptyPolls: summary.emptyPolls,
      emptyPollsByTrigger: summary.emptyPollsByTrigger, batches: summary.batches,
      emptyInFollowUpRuns: summary.emptyInFollowUpRuns,
      followUpEmptyPerBatch: Number(((summary.trailingEmpty.count + summary.emptyInFollowUpRuns) / Math.max(1, summary.batches)).toFixed(3)),
      listenerStatements: summary.listenerStatements, listenerPerHour: summary.listenerPerHour,
      selfPingsInListener: summary.selfPings,
      statementsPerHour: Number(statementsPerHour(summary).toFixed(1)),
    });
    show(`${side} writers (notice SQL inside the same statement; CI measured)`, { enqueue: summary.enqueue, complete: summary.complete });
    show(`${side} pickup (ms x${scale}, from started_at - run_at)`, summary.pickupScaled);
  }
  show('arithmetic at 3493 jobs/h (actual rate, measured ratios)', {
    before, after: Math.round(afterArithmetic), freshEmptyClaimsPerJob: Number(freshEmptyPerJob.toFixed(3)),
    freshTimeDrivenPerHour: Number(timeDriven(fresh).toFixed(1)), freshListenerPerHour: fresh.listenerPerHour,
  });
  // Every successful claim (one per job; empty polls excluded), by the cause
  // of its run, per queue and in total. Denominator: successful claims.
  for (const [side, summary] of [['old', old], ['new', fresh]] as const) {
    show(`${side} successful pickups by cause (denominator = successful claims)`, summary.pickupCauses);
  }
  const pickupTable = Object.fromEntries((['agent', 'scheduled'] as const).map((kind) => [kind, {
    old: { p50: old.pickupScaled[kind].p50Ms, p95: old.pickupScaled[kind].p95Ms, p99: old.pickupScaled[kind].p99Ms, n: old.pickupScaled[kind].count },
    new: { p50: fresh.pickupScaled[kind].p50Ms, p95: fresh.pickupScaled[kind].p95Ms, p99: fresh.pickupScaled[kind].p99Ms, n: fresh.pickupScaled[kind].count },
    productionOldP95: OLD_PICKUP_P95[kind],
  }]));
  show(`pickup before/after per queue (ms x${scale}, every job, no sampling)`, pickupTable);
  const { neededFallback, neededFallbackShare } = fresh.pickupCauses.all;
  const missed: Missed[] = [];
  for (const kind of ['agent', 'scheduled'] as const) {
    const fresh95 = fresh.pickupScaled[kind].p95Ms;
    for (const [limit, old95] of [['old loop', old.pickupScaled[kind].p95Ms], ['production', OLD_PICKUP_P95[kind]]] as const) {
      if (fresh95 > old95) missed.push({ what: kind, with: limit, overMs: (fresh95 - old95) / scale, seen: `${kind} pickup p95: new ${fresh95} ms vs ${old95} ms (${limit})` });
    }
  }
  show('verdict (every notice wakes; pickups that needed the fallback <= 1% of successful jobs; p95 no worse per queue)', {
    verdict: fresh.noticesWithoutWake > 0 || neededFallbackShare > 0.01 || missed.length > 0 ? 'NOT LOWER' : 'LOWER',
    noticesWithoutWake: fresh.noticesWithoutWake, neededFallback, neededFallbackShare, plainWriteP95Ms: result.plainWriteP95Ms,
    fallbackPickups: fresh.pickupCauses.all.fallbackConservative, successful: fresh.pickupCauses.all.successful, missed: missed.map((one) => one.seen),
  });
  for (const [side, summary] of [['old', old], ['new', fresh]] as const) {
    assert.equal(summary.rows.length, total, `${side}: every planned job written once`);
    assert.ok(summary.rows.every((r) => r.status === 'completed' && r.attempts === 1), `${side}: every job completed on its first claim`);
    assert.equal(summary.successful.count, total, `${side}: one successful claim per job`);
    assert.equal(summary.pickupCauses.all.successful, total, `${side}: every pickup attributed`);
  }
  assert.equal(fresh.noticesWithoutWake, 0, 'every job\'s own notice woke the waker');
  assert.ok(neededFallbackShare <= 0.01,
    `NOT LOWER: ${neededFallback}/${fresh.pickupCauses.all.successful} new pickups needed the fallback (no wake of their own by then)`);
  assert.ok(statementsPerHour(fresh) < statementsPerHour(old),
    `measured: new ${statementsPerHour(fresh)}/h vs old ${statementsPerHour(old)}/h`);
  assert.ok(afterArithmetic < before, `arithmetic: after ${afterArithmetic}/h vs before ${before}/h`);
  return { missed, plainWriteP95Ms: result.plainWriteP95Ms };
}

test('own wake: a pickup is held against its own job\'s wake; a notice lost, late, unanswered or for another job needs the fallback', () => {
  const queue = 'q:agent';
  const own = `${queue}:1000!`;
  const due: PickedJob = { queue, notices: [own], readyMs: 1_000 };
  const poll = (at: number, reason: QueueWakePollReason, payload?: string, on = queue) => ({ queue: on, reason, payload, at });
  // The timer clock reads 0 when the database clock reads 1000. The run counts
  // wakes from 100, sent this claim at 200 and had it back at 300.
  const had = (job: PickedJob, over: Partial<WakeEvidence>, claim: Partial<ClaimRecord> = {}) =>
    hadOwnWake(job, { wakesFrom: 100, sentAt: 200, returnedAt: 300, ...claim }, { heard: [], asked: [], ...over }, 1_000);
  assert.equal(had(due, { asked: [poll(150, 'notify', own)] }), true, 'its own notice, heard while the claim waited');
  assert.equal(had(due, {}), false, 'lost');
  assert.equal(had(due, { heard: [{ payload: own, at: 10 }], asked: [poll(20, 'fallback')] }, { wakesFrom: 20, sentAt: 20 }), false, 'heard, but no poll asked for');
  assert.equal(had(due, { asked: [poll(90, 'notify', own), poll(100, 'fallback')] }), false, 'asked for, but no claim came of it');
  assert.equal(had(due, { asked: [poll(300 + NOTICE_BEHIND_MS, 'notify', own)] }), true, 'right behind the claim that saw the row');
  assert.equal(had(due, { asked: [poll(301 + NOTICE_BEHIND_MS, 'notify', own)] }), false, 'late');
  assert.equal(had(due, { asked: [poll(150, 'notify', `${queue}:1001!`)] }), false, 'another job\'s notice');
  assert.equal(had(due, { asked: [poll(150, 'deadline')] }), false, 'another job\'s check');
  const later: PickedJob = { queue, notices: [`${queue}:1050`], readyMs: 1_050 };
  const heard = [{ payload: `${queue}:1050`, at: 10 }];
  assert.equal(had(later, { asked: [poll(160, 'deadline')] }), true, 'the queue\'s own check after its run time');
  assert.equal(had(later, { asked: [poll(40, 'deadline')] }, { wakesFrom: 0 }), false, 'a check before its run time');
  assert.equal(had(later, { asked: [poll(160, 'deadline', undefined, 'q:other')] }), false, 'another queue\'s check');
  assert.equal(had(later, { heard, asked: [poll(100, 'fallback')] }), true, 'a fallback no later than its own check, however long its claim waits');
  assert.equal(had(later, { asked: [poll(100, 'fallback')] }), false, 'on time by luck: its notice was lost');
  const check = 50 + OWN_CHECK_WITHIN_MS + CLOCK_GRAIN_MS;
  assert.equal(had(later, { heard, asked: [poll(check + 1, 'fallback')] }, { wakesFrom: check + 1 }), false, 'a fallback later than its own check');
  assert.equal(had(later, { heard }, { sentAt: check }), true, 'a claim sent no later than its own check');
  assert.equal(noticesWithoutWake([own, own], { heard: [{ payload: own, at: 1 }, { payload: own, at: 1 }], asked: [poll(1, 'notify', own)] }), 1, 'two due jobs of one moment ask twice');
  assert.equal(noticesWithoutWake([own], { heard: [], asked: [poll(1, 'notify', own, 'q')] }), 1, 'a poll of another queue');
  assert.equal(noticesWithoutWake([`${queue}:1050`, `${queue}:1051`], { heard, asked: [] }), 1, 'a later job\'s notice must be heard');
});

test('own wake: a run counts the wakes asked for since the run before it, not the one that started that run', async () => {
  const causes = wakeAttribution();
  causes.request('q', 'notify', false);
  const started = performance.now();
  const first = causes.take('q', false);
  assert.ok(first.wakesFrom <= started, 'the wake that ends the idle time counts for its own run');
  await delay(5);
  causes.request('q', 'fallback', true);
  const second = causes.take('q', false);
  assert.ok(second.wakesFrom >= started && second.wakesFrom < performance.now() - 1, 'not for the next, which counts from the first run\'s start');
});

test('plain writes: one that waits behind a stalled one is slow too', () => {
  assert.deepEqual(fromWhenDue([1_000, 1, 1, 1, 1, 1, 1]), [1_000, 801, 602, 403, 204, 5, 1]);
  assert.deepEqual(fromWhenDue([1, 150, 1]), [1, 150, 1], 'none was due yet');
  assert.deepEqual(fromWhenDue([]), []);
});

test('measuring again: only on a stalling machine, at most three times; the old loop must be met in one of them', async () => {
  const miss = (what: string, limit: Missed['with'], overMs = UNEVEN_WRITE_P95_MS + 2): Missed => ({ what, with: limit, overMs, seen: `${what} (${limit})` });
  const even = (...missed: Missed[]) => ({ missed, plainWriteP95Ms: UNEVEN_WRITE_P95_MS });
  const stalled = (...missed: Missed[]) => ({ missed, plainWriteP95Ms: UNEVEN_WRITE_P95_MS + 1 });
  const [agent, scheduled, production] = [miss('agent', 'old loop'), miss('scheduled', 'old loop'), miss('agent', 'production')];
  const judged = async (...rounds: Array<ReturnType<typeof even>>) => {
    let measured = 0;
    const outcome = await judgeMeasured(async (round) => { measured = round; return rounds[round - 1]!; }, async (result) => result)
      .then(() => 'passed', (error: Error) => `failed on ${error.message.split(' (measurement')[0]}`);
    return `${outcome} after ${measured}`;
  };
  assert.equal(await judged(even()), 'passed after 1');
  assert.equal(await judged(even(agent), even()), 'failed on agent (old loop) after 1', 'an even machine gets no second measurement');
  assert.equal(await judged(even(production), even()), 'failed on agent (production) after 1');
  assert.equal(await judged(stalled(), even(agent)), 'passed after 1', 'held even while it stalled');
  assert.equal(await judged(stalled(agent), even()), 'passed after 2');
  assert.equal(await judged(stalled(scheduled), even(agent)), 'failed on agent (old loop) after 2', 'an even measurement decides on its own');
  assert.equal(await judged(stalled(agent, production), stalled(scheduled, production), stalled(production)), 'passed after 3', 'production\'s number is for an even machine');
  assert.equal(await judged(stalled(agent), stalled(agent), stalled(agent, production)), 'failed on agent (old loop) after 3', 'never met');
  const close = miss('agent', 'old loop', UNEVEN_WRITE_P95_MS + 1);
  assert.equal(await judged(stalled(agent), stalled(close), stalled(agent)), 'passed after 3', 'as close as this machine can tell, once');
  assert.equal(await judged(stalled(close), stalled(close), even(close)), 'failed on agent (old loop) after 3', 'an even machine can tell');
  const slower = { missed: [miss('agent', 'old loop', OLD_TICK_MS + 1)], plainWriteP95Ms: 3 * OLD_TICK_MS };
  assert.equal(await judged(slower, slower, slower), 'failed on agent (old loop) after 3', 'later by more than a tick is not put down to the machine');
});

/** The base renewJobLease statement: $1 id, $2 lock token, $3 lease ms. */
const OLD_RENEW = `
  UPDATE job_queue
  SET lock_expires_at = now() + ($3 * interval '1 millisecond')
  WHERE id = $1 AND status = 'running' AND lock_token = $2 AND lock_expires_at > now()
  RETURNING id`;

/**
 * SIMULATION on the CI database of a reply workload (synthetic: the real
 * reply share of the measured agent rate is not known here). Real
 * 'agent-reply' jobs on the agent queue, old and new side by side on one
 * arrival plan, each side in its own org: replies come in same-space pairs
 * (the second waits for the first), each renews its lease while it works,
 * and its settlement releases it. Old side: base claim, renewal and
 * completion every 1 s / scale tick. New side: dequeueJob, renewJobLease and
 * completeJob through the waker and dispatcher. Counts every statement by
 * kind and every notice by shape, and pickup from when the job could first
 * run (its run time, or its space's previous reply finishing).
 */
async function measurePairedReplies(windowMs: number, scale: number,
  opts?: { orgs?: { old: string; new: string }; failAfterArrivals?: number }) {
  const orgs = opts?.orgs ?? { old: randomUUID(), new: randomUUID() };
  try {
    return { orgs, ...await runPairedReplies(windowMs, scale, orgs, opts?.failAfterArrivals) };
  } finally {
    // These are real agent-jobs rows (the reply rule only applies there), so
    // the speed-wake queue cleanup in after() never sees them. Delete exactly
    // the two generated orgs' rows, on success and on failure, after
    // runPairedReplies has stopped the waker and drained its work.
    await observer.query('DELETE FROM job_queue WHERE queue = $1 AND org_id IN ($2, $3)',
      [QUEUE_NAMES.AGENT_JOBS, orgs.old, orgs.new]);
  }
}

async function runPairedReplies(windowMs: number, scale: number, orgs: { old: string; new: string }, failAfterArrivals?: number) {
  const spaces = Array.from({ length: 6 }, () => randomUUID());
  const pairs = 18; // 36 replies in the window, half of them waiting for their space
  const workMs = 6_000 / scale;
  const leaseMs = 10_000 / scale;
  const renewEveryMs = 2_500 / scale;
  const capacity = 5;
  const random = seededRandom(1902);
  const plan = Array.from({ length: pairs }, (_, i) => ({ at: ((i + random() * 0.8) * windowMs) / pairs, space: spaces[i % spaces.length]! }));
  type Side = 'old' | 'new';
  const record = () => ({
    claims: [] as ClaimRecord[],
    renewals: [] as number[], completions: [] as number[], enqueues: [] as number[], listener: 0, pingMs: [] as number[], done: 0,
  });
  const rec: Record<Side, ReturnType<typeof record>> = { old: record(), new: record() };
  const running: Record<Side, number> = { old: 0, new: 0 };
  const background = backgroundWork();
  let measuring = true;
  type Claimed = { id: string; token: string };
  const claimOne: Record<Side, () => Promise<Claimed | null>> = {
    old: async () => {
      const result = await db.$client.query(OLD.claim,
        ['speed-wake-replies-old', randomUUID(), leaseMs, QUEUE_NAMES.AGENT_JOBS, orgs.old, null, null, null, QUEUE_NAMES.AGENT_JOBS, OBSERVE_CHAT_MESSAGE_JOB]);
      const claimed = result.rows[0];
      return claimed ? { id: claimed.id, token: claimed.lock_token } : null;
    },
    new: async () => {
      const job = await dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId: orgs.new, lockedBy: 'speed-wake-replies-new', leaseMs });
      return job ? { id: job.id, token: job.lockToken } : null;
    },
  };
  const renewOne: Record<Side, (job: Claimed) => Promise<boolean>> = {
    old: async (job) => ((await db.$client.query(OLD_RENEW, [job.id, job.token, leaseMs])).rowCount ?? 0) === 1,
    new: (job) => renewJobLease(job.id, job.token, leaseMs),
  };
  const completeOne: Record<Side, (job: Claimed) => Promise<boolean>> = {
    old: async (job) => ((await db.$client.query(OLD_COMPLETE, [job.id, job.token])).rowCount ?? 0) === 1,
    new: (job) => completeJob(job.id, job.token),
  };
  const finished: Record<Side, () => void> = { old: () => undefined, new: () => undefined };
  const timed = async <T,>(into: number[], work: () => Promise<T>): Promise<T> => {
    const started = performance.now();
    const result = await work();
    into.push(performance.now() - started);
    return result;
  };
  const claimBatch = async (side: Side, cause: RunCause): Promise<boolean> => {
    let afterSuccess = false;
    for (;;) {
      if (!measuring) return false;
      if (running[side] >= capacity) return true;
      const started = performance.now();
      const job = await claimOne[side]();
      const returnedAt = performance.now();
      rec[side].claims.push({ id: job?.id ?? null, wakesFrom: cause.wakesFrom, sentAt: started, returnedAt, ms: returnedAt - started, got: job !== null,
        trigger: cause.label, reasons: cause.reasons, followUp: cause.followUp, afterSuccess });
      if (!job) return false;
      afterSuccess = true;
      running[side] += 1;
      background.run(async () => {
        const until = performance.now() + workMs;
        while (performance.now() + renewEveryMs < until) {
          await delay(renewEveryMs); // the reply's own work, renewing as the worker does
          assert.equal(await timed(rec[side].renewals, () => renewOne[side](job)), true, `${side} renewed`);
        }
        await delay(Math.max(0, until - performance.now()));
        assert.equal(await timed(rec[side].completions, () => completeOne[side](job)), true, `${side} completed`);
        running[side] -= 1;
        rec[side].done += 1;
        finished[side]();
      });
    }
  };
  let oldBusy = false;
  const tick = setInterval(() => {
    if (!measuring || oldBusy) return;
    oldBusy = true;
    background.run(() => claimBatch('old', TICK).finally(() => { oldBusy = false; }));
  }, 1_000 / scale);
  const inFlight = new Map<string, Promise<void>>();
  const causes = wakeAttribution();
  let lastFull = false;
  const dispatcher = new QueuePollDispatcher<string>({
    inFlight,
    run: async (queue, retry) => {
      lastFull = await claimBatch('new', causes.take(queue, retry));
      return lastFull;
    },
    isRunning: () => measuring,
    retryOnFailure: () => measuring,
  });
  finished.new = () => {
    // A freed slot polls only after a poll that stopped at capacity.
    if (lastFull) causes.request(QUEUE_NAMES.AGENT_JOBS, 'release', inFlight.has(QUEUE_NAMES.AGENT_JOBS));
    dispatcher.released(QUEUE_NAMES.AGENT_JOBS);
  };
  const evidence = wakeEvidence();
  const reportsFrom = reports.length;
  const waker = new QueueWaker({
    queues: [QUEUE_NAMES.AGENT_JOBS],
    connect: evidence.listen(countingListener(rec.new, () => measuring)),
    poll: (queue, reason) => {
      causes.request(queue, reason, inFlight.has(queue));
      evidence.poll(queue, reason);
      dispatcher.dispatch(queue, true);
    },
    fallbackMs: QUEUE_WAKE_DEFAULT_FALLBACK_MS / scale,
    disconnectedPollMs: 1_000 / scale,
    livenessIntervalMs: QUEUE_WAKE_LIVENESS_INTERVAL_MS / scale,
  });
  const noticesFrom = allNotices.length;
  const startedAt = performance.now();
  waker.start();
  const total = pairs * 2;
  let elapsedMs = 0;
  const plain = plainWrites();
  let plainWriteP95Ms = 0;
  try {
    await eventually(() => waker.state === 'listening', 'listening');
    for (const [index, arrival] of plan.entries()) {
      if (failAfterArrivals !== undefined && index === failAfterArrivals) {
        let written = 0;
        for (let tries = 0; tries < 300 && written === 0; tries += 1) {
          written = Number((await observer.query('SELECT count(*)::int AS n FROM job_queue WHERE org_id IN ($1, $2)',
            [orgs.old, orgs.new])).rows[0].n);
          if (written === 0) await delay(10);
        }
        throw new Error(`injected failure after ${written} rows`);
      }
      const wait = startedAt + arrival.at - performance.now();
      if (wait > 0) await delay(wait); // the arrival plan's own clock
      for (let i = 0; i < 2; i += 1) {
        background.run(() => timed(rec.old.enqueues, () => db.$client.query(OLD.enqueue,
          [randomUUID(), orgs.old, QUEUE_NAMES.AGENT_JOBS, 'agent-reply', JSON.stringify({ spaceId: arrival.space, orgId: orgs.old }), 3, 0, null])));
        background.run(() => timed(rec.new.enqueues, () => enqueue(QUEUE_NAMES.AGENT_JOBS, 'agent-reply',
          { spaceId: arrival.space, orgId: orgs.new })));
      }
    }
    await eventually(() => rec.old.done === total && rec.new.done === total,
      `replies done old ${rec.old.done}/${total}, new ${rec.new.done}/${total}`, windowMs + 20_000);
    elapsedMs = performance.now() - startedAt;
  } finally {
    measuring = false;
    clearInterval(tick);
    dispatcher.stop();
    await waker.stop();
    await settledPolls(inFlight);
    plainWriteP95Ms = await plain.stop();
    await background.drain();
  }
  const sent = allNotices.slice(noticesFrom).filter((n) => n.queue === QUEUE_NAMES.AGENT_JOBS);
  const perHour = 3_600_000 / (elapsedMs * scale);
  const clockOffsetMs = measuredClockOffset(reportsFrom);
  const summarize = async (side: Side) => {
    // ready_ms: its run time, or the end of the same space's previous reply when that came later but before its own start.
    const { rows } = await db.$client.query(`
      SELECT id, status, attempts, pickup_ms,
             ceil(extract(epoch FROM run_at::timestamptz) * 1000)::bigint::text AS run_ms,
             ceil(extract(epoch FROM GREATEST(run_at, CASE WHEN previous_end <= started_at THEN previous_end END)::timestamptz) * 1000)::bigint::text AS ready_ms
      FROM (
        SELECT id, status, attempts, run_at, started_at, previous_end,
               extract(epoch FROM (started_at - GREATEST(run_at, previous_end))) * 1000 AS pickup_ms
        FROM (
          SELECT id, status, attempts, run_at, started_at,
                 lag(completed_at) OVER (PARTITION BY data->>'spaceId' ORDER BY started_at) AS previous_end
          FROM job_queue WHERE org_id = $1
        ) replies
      ) timed`, [orgs[side]]);
    const claims = rec[side].claims;
    // A reply's own notices: its write's, and the one its space's previous reply sent when it ended.
    const noticeAt = (ms: string) => `${QUEUE_NAMES.AGENT_JOBS}:${ms}!`;
    const jobs = new Map<string, PickedJob>(rows.map((r) => [r.id, {
      queue: QUEUE_NAMES.AGENT_JOBS, notices: [noticeAt(r.run_ms), noticeAt(r.ready_ms)], readyMs: Number(r.ready_ms),
    }]));
    const ownWake = (claim: ClaimRecord) => {
      const job = claim.id === null ? undefined : jobs.get(claim.id);
      return job !== undefined && hadOwnWake(job, claim, evidence, clockOffsetMs);
    };
    const byTrigger: Record<string, number> = {};
    for (const claim of claims) if (!claim.got && !claim.afterSuccess) byTrigger[claim.trigger] = (byTrigger[claim.trigger] ?? 0) + 1;
    const successful = timingStats(claims.filter((c) => c.got).map((c) => c.ms), perHour);
    const trailingEmpty = timingStats(claims.filter((c) => !c.got && c.afterSuccess).map((c) => c.ms), perHour);
    const emptyPolls = timingStats(claims.filter((c) => !c.got && !c.afterSuccess).map((c) => c.ms), perHour);
    const renewals = timingStats(rec[side].renewals, perHour);
    const completions = timingStats(rec[side].completions, perHour);
    const enqueues = timingStats(rec[side].enqueues, perHour);
    const statements = claims.length + rec[side].renewals.length + rec[side].completions.length + rec[side].enqueues.length + rec[side].listener;
    return {
      rows: rows.map((r) => ({ status: r.status as string, attempts: Number(r.attempts), pickupMs: Number(r.pickup_ms) * scale })),
      successful, trailingEmpty, emptyPolls, emptyPollsByTrigger: byTrigger, renewals, completions, enqueues,
      noticesWithoutWake: side === 'new' ? noticesWithoutWake(rows.map((r) => noticeAt(r.run_ms)), evidence) : 0,
      pickupCauses: pickupAttribution(claims, ownWake),
      emptyInFollowUpRuns: claims.filter((c) => !c.got && c.followUp).length,
      listenerStatements: rec[side].listener,
      selfPings: timingStats(rec[side].pingMs, perHour),
      claimStatementsPerReply: Number((claims.length / total).toFixed(3)),
      statementsPerReply: Number((statements / total).toFixed(3)),
      claimStatementsPerHour: Number((claims.length * perHour).toFixed(1)),
      statementsPerHour: Number((statements * perHour).toFixed(1)),
      pickup: timingStats(rows.map((r) => Number(r.pickup_ms) * scale), perHour),
    };
  };
  // Every new-side enqueue is due when written (one due-now notice each);
  // any further due-now notice is a release that saw a waiter of its space.
  const enqueueNotices = rec.new.enqueues.length;
  const notices = {
    all: sent.length,
    future: sent.filter((n) => n.leaseId === undefined && !n.dueNow).length,
    dueNow: sent.filter((n) => n.leaseId === undefined && n.dueNow).length,
    enqueue: enqueueNotices,
    releaseWake: sent.filter((n) => n.leaseId === undefined && n.dueNow).length - enqueueNotices,
    leaseOrHint: sent.filter((n) => n.leaseId !== undefined).length,
  };
  return { total, elapsedMs, perHour, scale, plainWriteP95Ms, notices, old: await summarize('old'), fresh: await summarize('new') };
}

test('load (paired simulation, reply workload): real replies with same-space waits, renewals and releases', async () => {
  await judgeMeasured(() => measurePairedReplies(12_000, 10), judgePairedReplies);
});

async function judgePairedReplies(result: Awaited<ReturnType<typeof measurePairedReplies>>) {
  const { old, fresh, total } = result;
  const show = (label: string, value: unknown) => console.log(`[speed-queue-wake] replies ${label}: ${JSON.stringify(value)}`);
  show(`fixture (SIMULATION on the CI database, clock x${result.scale}; synthetic reply mix)`, {
    replies: total, sameSpacePairs: total / 2, spaces: 6, elapsedMs: Math.round(result.elapsedMs),
    work: '6 s, lease 10 s renewed every 2.5 s (real time)', perHourFactor: Number(result.perHour.toFixed(3)),
  });
  show('new notices by shape (all inside their writers\' statements)', result.notices);
  for (const [side, summary] of [['old', old], ['new', fresh]] as const) {
    show(`${side} statements (CI measured)`, {
      successful: summary.successful, trailingEmpty: summary.trailingEmpty, emptyPolls: summary.emptyPolls,
      emptyPollsByTrigger: summary.emptyPollsByTrigger, emptyInFollowUpRuns: summary.emptyInFollowUpRuns,
      renewals: summary.renewals, completions: summary.completions, enqueues: summary.enqueues,
      listenerStatements: summary.listenerStatements, selfPingsInListener: summary.selfPings,
      claimStatementsPerReply: summary.claimStatementsPerReply,
      statementsPerReply: summary.statementsPerReply, claimStatementsPerHour: summary.claimStatementsPerHour,
      statementsPerHour: summary.statementsPerHour,
    });
    show(`${side} pickup (ms x${result.scale}, from when the reply could first run)`, summary.pickup);
  }
  // Arithmetic per reply (any reply rate R a hour): old = R x old claim
  // statements per reply + 7200 idle ticks; new = R x new claim statements
  // per reply + time-driven polls. Both printed; the gate is the paired count.
  show('arithmetic per reply (claims)', {
    oldPerReply: old.claimStatementsPerReply, newPerReply: fresh.claimStatementsPerReply,
    newEmptyByTrigger: fresh.emptyPollsByTrigger,
    // A release wake costs one poll; if a poll was already in flight it is
    // coalesced into one follow-up poll (emptyInFollowUpRuns), never more.
    releaseWakes: result.notices.releaseWake, emptyInFollowUpRuns: fresh.emptyInFollowUpRuns,
    // The next-moment report rides in the claim statement: no extra read.
    extraReadStatements: 0,
  });
  for (const [side, summary] of [['old', old], ['new', fresh]] as const) {
    show(`${side} successful pickups by cause (denominator = successful claims)`, summary.pickupCauses);
  }
  show(`pickup before/after, agent-jobs replies (ms x${result.scale}, every reply, no sampling)`, {
    old: { p50: old.pickup.p50Ms, p95: old.pickup.p95Ms, p99: old.pickup.p99Ms, n: old.pickup.count },
    new: { p50: fresh.pickup.p50Ms, p95: fresh.pickup.p95Ms, p99: fresh.pickup.p99Ms, n: fresh.pickup.count },
  });
  const { neededFallback, neededFallbackShare } = fresh.pickupCauses;
  const missed: Missed[] = fresh.pickup.p95Ms <= old.pickup.p95Ms ? []
    : [{ what: 'reply', with: 'old loop', overMs: (fresh.pickup.p95Ms - old.pickup.p95Ms) / result.scale, seen: `reply pickup p95: new ${fresh.pickup.p95Ms} ms vs ${old.pickup.p95Ms} ms (old loop)` }];
  show('verdict (every notice wakes; pickups that needed the fallback <= 1% of successful replies; p95 no worse)', {
    verdict: fresh.noticesWithoutWake > 0 || neededFallbackShare > 0.01 || missed.length > 0 ? 'NOT LOWER' : 'LOWER',
    noticesWithoutWake: fresh.noticesWithoutWake, neededFallback, neededFallbackShare, plainWriteP95Ms: result.plainWriteP95Ms,
    fallbackPickups: fresh.pickupCauses.fallbackConservative, successful: fresh.pickupCauses.successful, missed: missed.map((one) => one.seen),
  });
  for (const [side, summary] of [['old', old], ['new', fresh]] as const) {
    assert.equal(summary.rows.length, total, `${side}: every reply written once`);
    assert.ok(summary.rows.every((r) => r.status === 'completed' && r.attempts === 1), `${side}: every reply completed on its first claim`);
    assert.equal(summary.successful.count, total, `${side}: one successful claim per reply`);
    assert.equal(summary.completions.count, total, `${side}: one completion per reply`);
    assert.equal(summary.pickupCauses.successful, total, `${side}: every pickup attributed`);
  }
  assert.equal(result.notices.leaseOrHint, 0, 'no lease end, hint or release notice is sent any more');
  assert.ok(result.notices.releaseWake >= 0 && result.notices.releaseWake <= total, 'at most one release wake per finished reply');
  assert.equal(fresh.noticesWithoutWake, 0, 'every reply\'s own notice woke the waker');
  assert.ok(neededFallbackShare <= 0.01,
    `NOT LOWER: ${neededFallback}/${fresh.pickupCauses.successful} new reply pickups needed the fallback (no wake of their own by then)`);
  assert.ok(fresh.statementsPerHour < old.statementsPerHour,
    `measured: new ${fresh.statementsPerHour}/h vs old ${old.statementsPerHour}/h (all statements)`);
  const { rows: [left] } = await observer.query('SELECT count(*)::int AS n FROM job_queue WHERE org_id IN ($1, $2)',
    [result.orgs.old, result.orgs.new]);
  assert.equal(left.n, 0, 'the measurement\'s agent-jobs rows are torn down');
  return { missed, plainWriteP95Ms: result.plainWriteP95Ms };
}

test('reply measurement teardown runs on failure too, after stopping and draining, scoped to its two orgs only', async () => {
  const bystander = randomUUID();
  await insertReply(bystander, randomUUID(), 'pending');
  const orgs = { old: randomUUID(), new: randomUUID() };
  try {
    await assert.rejects(measurePairedReplies(12_000, 10, { orgs, failAfterArrivals: 2 }), /injected failure after [1-9]\d* rows/,
      'the measurement failed with its rows written');
    const { rows: [left] } = await observer.query('SELECT count(*)::int AS n FROM job_queue WHERE org_id IN ($1, $2)', [orgs.old, orgs.new]);
    assert.equal(left.n, 0, 'the failed measurement\'s agent-jobs rows are torn down');
    const { rows: [kept] } = await observer.query('SELECT count(*)::int AS n FROM job_queue WHERE org_id = $1', [bystander]);
    assert.equal(kept.n, 1, 'another org\'s agent-jobs row is never touched');
  } finally {
    await observer.query('DELETE FROM job_queue WHERE org_id = $1', [bystander]);
  }
});

/** Enqueue one job and time how long the loop takes to claim it. */
async function claimLatency(kind: 'old' | 'new', queue: QueueName, delayMs: number): Promise<number> {
  let claimedAt = 0;
  let enqueuedAt = 0;
  const background = backgroundWork();
  const claim = async () => {
    const job = await dequeueJob(queue, { lockedBy: `speed-wake-${kind}` });
    if (job && !claimedAt) claimedAt = performance.now();
  };
  let stop: () => Promise<void>;
  if (kind === 'old') {
    const timer = setInterval(() => background.run(claim), 1_000);
    stop = async () => clearInterval(timer);
  } else {
    const waker = new QueueWaker({ queues: [queue], connect: connectQueueWakeListener, poll: () => background.run(claim),
      fallbackMs: 10_000, disconnectedPollMs: 1_000 });
    waker.start();
    await eventually(() => waker.state === 'listening', 'listening');
    stop = () => waker.stop();
  }
  await delay(50);
  enqueuedAt = performance.now();
  await enqueue(queue, 'timed', {}, { delay: delayMs });
  try {
    await eventually(() => claimedAt > 0, `${kind} never claimed`, delayMs + 3_000);
  } finally {
    await stop();
    await background.drain();
  }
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
  // Claim first, then start the listener: the only notice it can hear is the
  // retry's, so the deadline poll below is the retry's and nothing else's.
  await enqueue(queue, 'flaky', {});
  const job = await dequeueJob(queue, { lockedBy: 'speed-wake-retry' });
  assert.ok(job);
  const { waker, polls } = recordingWaker([queue]);
  waker.start();
  try {
    await eventually(() => waker.state === 'listening', 'listening');
    assert.equal(polls.filter((poll) => poll.reason === 'deadline').length, 0, 'nothing was scheduled before the retry');
    polls.length = 0;
    assert.equal(await failJob(job!.id, job!.lockToken, 'try again'), true);
    const failedAt = performance.now();
    const [retry] = await row(queue);
    assert.equal(retry.status, 'pending');
    const runInMs = Number(retry.run_in_ms);
    assert.ok(runInMs > 300, `the retry waits for its backoff (${runInMs} ms)`);
    await eventually(() => noticesFor(queue).some((n) => n.dueMs === Number(retry.due_ms)), 'the retry run time was sent');
    assert.equal(await dequeueJob(queue, { lockedBy: 'speed-wake-retry' }), null, 'not claimable before its run time');
    await eventually(() => polls.some((poll) => poll.reason === 'deadline'), 'retry deadline', runInMs + 2_000);
    const deadlines = polls.filter((poll) => poll.reason === 'deadline');
    assert.equal(deadlines.length, 1, 'one deadline poll');
    const after = deadlines[0]!.at - failedAt;
    assert.ok(after >= runInMs - 20 && after < runInMs + 600, `retry poll after ${after} ms, run time in ${runInMs} ms`);
    assert.ok(polls.every((poll) => poll.reason !== 'fallback'), 'not a fallback');
    const retried = await dequeueJob(queue, { lockedBy: 'speed-wake-retry' });
    assert.equal(retried?.id, job!.id, 'the retry is claimed when the deadline poll runs');
    assert.equal(retried?.attempts, 2);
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

// ─── Regressions found in review (each also has a fake-clock unit test). ───

/**
 * A waker whose polls are recorded, with fallbacks out of the way. Each poll
 * runs the real claim statement as a probe that can never claim (a job name
 * no row has): it finds nothing, so it reports the queue's next moment
 * exactly as the worker's final empty claim does. The test claims for itself.
 */
function recordingWaker(queues: string[]) {
  const polls: Array<{ queue: string; reason: QueueWakePollReason; at: number }> = [];
  const probes = backgroundWork();
  const waker = new QueueWaker({
    queues, connect: connectQueueWakeListener,
    poll: (queue, reason) => {
      polls.push({ queue, reason, at: performance.now() });
      probes.run(() => dequeueJob(queue as QueueName, { jobName: 'speed-wake-probe-never', lockedBy: 'speed-wake-probe' }));
    },
    fallbackMs: 60_000, disconnectedPollMs: 60_000,
  });
  const stop = waker.stop.bind(waker);
  waker.stop = async () => { await stop(); await probes.drain(); };
  /** Every probe so far has answered: one still under way could see a reply written now as not due yet, and ask for a check of its own. */
  return { waker, polls, settled: () => probes.drain() };
}

/** The reports of `queue` since `seen` (an index into reports). */
const reportsSince = (seen: number, queue: string) => reports.slice(seen).filter((r) => r.queue === queue);

test('REGRESSION 1: a job due 1 s after its write, committed 2 s later, is woken at commit, not a delay later', async () => {
  const queue = q('held');
  const { waker, polls } = recordingWaker([queue]);
  waker.start();
  try {
    await eventually(() => waker.state === 'listening', 'listening');
    polls.length = 0;
    await db.transaction(async (tx) => {
      await enqueue(queue, 'held', {}, { delay: 1_000, executor: tx });
      await delay(2_000);
    });
    const committedAt = performance.now();
    await eventually(() => polls.some((poll) => poll.reason === 'notify'), 'woken on commit', 1_000);
    const wake = polls.find((poll) => poll.reason === 'notify')!;
    assert.ok(wake.at - committedAt < 500, `woken ${wake.at - committedAt} ms after commit`);
    const job = await dequeueJob(queue, { lockedBy: 'speed-wake-held' });
    assert.ok(job, 'the job is claimable when the wake comes');
    await delay(1_200);
    assert.equal(polls.filter((poll) => poll.reason === 'deadline').length, 0, 'no second wake a full delay later');
  } finally {
    await waker.stop();
  }
});

async function insertReply(org: string, spaceId: string, status: 'running' | 'pending', leaseMs = 0) {
  const id = randomUUID();
  const token = randomUUID();
  await observer.query(
    `INSERT INTO job_queue (id, org_id, queue, name, data, status, attempts, max_attempts, run_at, started_at,
       locked_by, lock_token, lock_expires_at, created_at)
     VALUES ($1, $2, $3, 'agent-reply', $4::jsonb, $5, $6, 3, now(), CASE WHEN $5 = 'running' THEN now() END,
       CASE WHEN $5 = 'running' THEN 'speed-wake' END, CASE WHEN $5 = 'running' THEN $7 END,
       CASE WHEN $5 = 'running' THEN now() + ($8 * interval '1 millisecond') END,
       now() - interval '1 second')`,
    [id, org, QUEUE_NAMES.AGENT_JOBS, JSON.stringify({ spaceId, orgId: org }), status, status === 'running' ? 1 : 0, token, leaseMs]);
  return { id, token };
}

async function leaseEnd(id: string): Promise<number> {
  const { rows } = await observer.query(
    'SELECT ceil(extract(epoch FROM lock_expires_at::timestamptz) * 1000)::bigint AS end_ms FROM job_queue WHERE id = $1', [id]);
  return Number(rows[0]!.end_ms);
}

const deadlineIn = (polls: Array<{ reason: QueueWakePollReason; at: number; queue: string }>, from: number, to: number) =>
  polls.some((poll) => poll.queue === QUEUE_NAMES.AGENT_JOBS && poll.reason === 'deadline' && poll.at >= from && poll.at < to);

test('REGRESSION 2: a reply waiting on a same-space lease wakes when the lease ends (enqueue notice)', async (t) => {
  const org = randomUUID();
  const space = randomUUID();
  t.after(() => observer.query('DELETE FROM job_queue WHERE org_id = $1', [org]).then(() => undefined));
  const { waker, polls } = recordingWaker([QUEUE_NAMES.AGENT_JOBS]);
  waker.start();
  try {
    await eventually(() => waker.state === 'listening', 'listening');
    const holder = await insertReply(org, space, 'running', 2_000);
    const heldEnd = await leaseEnd(holder.id);
    const seen = reports.length;
    await enqueue(QUEUE_NAMES.AGENT_JOBS, 'agent-reply', { spaceId: space, orgId: org });
    const startedAt = performance.now();
    await eventually(() => polls.some((poll) => poll.reason === 'notify'), 'the enqueue notice polled');
    await eventually(() => reportsSince(seen, QUEUE_NAMES.AGENT_JOBS).some((r) => r.nextMs !== null && r.nextMs <= heldEnd),
      'the claim it caused found nothing and reported the holder lease end (or nearer)');
    assert.equal(await dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId: org }), null, 'blocked while the lease lives');
    await eventually(() => deadlineIn(polls, startedAt + 1_500, startedAt + 2_800), 'woken at the lease end', 4_000);
    const claimed = await dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId: org });
    assert.ok(claimed && claimed.id !== holder.id, 'the waiting reply is claimable at the lease end');
  } finally {
    await waker.stop();
  }
});

test('REGRESSION 2: a lease reported by the startup claim wakes the waiting reply when it ends', async (t) => {
  const org = randomUUID();
  const space = randomUUID();
  t.after(() => observer.query('DELETE FROM job_queue WHERE org_id = $1', [org]).then(() => undefined));
  const holder = await insertReply(org, space, 'running', 1_800);
  const heldEnd = await leaseEnd(holder.id);
  await insertReply(org, space, 'pending');
  const seen = reports.length;
  const { waker, polls } = recordingWaker([QUEUE_NAMES.AGENT_JOBS]);
  waker.start();
  try {
    let reported: (typeof reports)[number] | undefined;
    await eventually(() => {
      reported = reportsSince(seen, QUEUE_NAMES.AGENT_JOBS).find((r) => r.nextMs !== null && r.nextMs <= heldEnd);
      return reported !== undefined;
    }, 'startup claim reported the holder lease end (or nearer)');
    const waitMs = Math.max(0, heldEnd - reported!.dbNowMs);
    const sentAt = reported!.sentAt ?? reported!.at;
    const receivedAt = reported!.receivedAt ?? reported!.at;
    await eventually(() => deadlineIn(polls, sentAt + waitMs - 100, receivedAt + waitMs + 800), 'woken at the lease end', 4_000);
    assert.ok(await dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId: org }), 'claimable');
  } finally {
    await waker.stop();
  }
});

test('REGRESSION 2: a renewal sends nothing; the next empty claim reports the new lease end; same rows as the old renewal', async (t) => {
  const org = randomUUID();
  const space = randomUUID();
  t.after(() => observer.query('DELETE FROM job_queue WHERE org_id = $1', [org]).then(() => undefined));
  const holder = await insertReply(org, space, 'running', 30_000);
  await insertReply(org, space, 'pending');
  const seen = allNotices.length;
  assert.equal(await renewJobLease(holder.id, holder.token, 45_000), true);
  assert.equal(await renewJobLease(holder.id, randomUUID(), 45_000), false, 'a stale token renews nothing');
  await settleNotices();
  assert.deepEqual(allNotices.slice(seen).filter((n) => n.queue === QUEUE_NAMES.AGENT_JOBS), [], 'a renewal sends no notice');
  // The next empty claim of a queue reports a renewed end (own queue: nothing else in it).
  const queue = q('renew-report');
  const renewed = await insertRunning(queue, 'agent-reply', { attempts: 1, maxAttempts: 3, leaseMs: 2_000 });
  assert.equal(await renewJobLease(renewed.id, renewed.token, 4_000), true);
  const end = await leaseEnd(renewed.id);
  const before = reports.length;
  assert.equal(await dequeueJob(queue, { lockedBy: 'speed-wake-renew' }), null);
  assert.deepEqual(reportsSince(before, queue).map((r) => r.nextMs), [end], 'the empty claim reports the renewed end');

  // Old against new on twin running rows (a plain job: no notice either way).
  const oldQueue = q('eq-renew-old');
  const newQueue = q('eq-renew-new');
  const oldRow = await insertRunning(oldQueue, 'neutral-job', { attempts: 1, maxAttempts: 3, leaseMs: 10_000 });
  const newRow = await insertRunning(newQueue, 'neutral-job', { attempts: 1, maxAttempts: 3, leaseMs: 10_000 });
  const old = await observer.query(`
    UPDATE job_queue
    SET lock_expires_at = now() + ($1 * interval '1 millisecond')
    WHERE id = $2
      AND status = 'running'
      AND lock_token = $3
      AND lock_expires_at > now()
    RETURNING id`, [20_000, oldRow.id, oldRow.token]);
  assert.equal(await renewJobLease(newRow.id, newRow.token, 20_000), old.rowCount === 1);
  const [o] = await row(oldQueue);
  const [n] = await row(newQueue);
  assertSameRow(n, o, 'renew');
  assert.ok(Math.abs(Number(n.lease_due_ms) - Number(o.lease_due_ms)) < 300);
  await settleNotices();
  assert.equal(noticesFor(newQueue).length, 0);
});

test('REGRESSION 2: two replies pending before the first is claimed; a holder that never renews wakes the second at its lease end', async (t) => {
  const org = randomUUID();
  const space = randomUUID();
  t.after(() => observer.query('DELETE FROM job_queue WHERE org_id = $1', [org]).then(() => undefined));
  const { waker, polls } = recordingWaker([QUEUE_NAMES.AGENT_JOBS]);
  waker.start();
  try {
    await eventually(() => waker.state === 'listening', 'listening');
    // No reply holds the space yet, so neither enqueue can send a lease end.
    await enqueue(QUEUE_NAMES.AGENT_JOBS, 'agent-reply', { spaceId: space, orgId: org });
    await enqueue(QUEUE_NAMES.AGENT_JOBS, 'agent-reply', { spaceId: space, orgId: org });
    await settleNotices();
    const first = await dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId: org, leaseMs: 2_000 });
    assert.ok(first, 'the first reply is claimed');
    const startedAt = performance.now();
    const heldEnd = await leaseEnd(first!.id);
    // The worker's claim loop goes on until a claim finds nothing: that claim
    // is blocked by the new lease and reports its end.
    const seen = reports.length;
    assert.equal(await dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId: org }), null, 'the second is blocked while the lease lives');
    assert.ok(reportsSince(seen, QUEUE_NAMES.AGENT_JOBS).some((r) => r.nextMs !== null && r.nextMs <= heldEnd),
      'the empty claim reported the lease end (or nearer)');
    // The holder never renews: the lease end itself wakes the worker.
    await eventually(() => deadlineIn(polls, startedAt + 1_500, startedAt + 2_800), 'woken at the lease end', 4_000);
    assert.ok(polls.every((poll) => poll.reason !== 'fallback'), 'not a fallback');
    const second = await dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId: org, leaseMs: 30_000 });
    assert.ok(second && second.id !== first!.id, 'the waiting reply is claimable at the lease end');
  } finally {
    await waker.stop();
  }
});

/** A transaction that stays open (uncommitted) until commit() is called. */
function heldTransaction(work: (tx: DbTransaction) => Promise<void>) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let ready!: () => void;
  const written = new Promise<void>((resolve) => { ready = resolve; });
  const done = db.transaction(async (tx) => { await work(tx); ready(); await gate; });
  done.catch(() => ready());
  return { written, commit: async () => { release(); await done; } };
}

test('REGRESSION 2 (two transactions): a claim cannot see a waiter still uncommitted; the waiter is polled at the lease end', async (t) => {
  const org = randomUUID();
  const space = randomUUID();
  t.after(() => observer.query('DELETE FROM job_queue WHERE org_id = $1', [org]).then(() => undefined));
  await insertReply(org, space, 'pending');
  const { waker, polls } = recordingWaker([QUEUE_NAMES.AGENT_JOBS]);
  waker.start();
  let waiter: ReturnType<typeof heldTransaction> | null = null;
  try {
    await eventually(() => waker.state === 'listening', 'listening');
    // Transaction 1: the waiting reply is written but not committed.
    waiter = heldTransaction(async (tx) => {
      await enqueue(QUEUE_NAMES.AGENT_JOBS, 'agent-reply', { spaceId: space, orgId: org }, { executor: tx });
    });
    await waiter.written;
    // Transaction 2: the claim, which cannot see the waiter.
    const first = await dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId: org, leaseMs: 2_000 });
    assert.ok(first, 'the committed reply is claimed');
    const startedAt = performance.now();
    const end = await leaseEnd(first!.id);
    // The waiter's commit sends its due-now notice; the claim that notice
    // causes is blocked by the lease and reports its end.
    const seen = reports.length;
    await waiter.commit();
    waiter = null;
    assert.equal(await dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId: org }), null, 'the waiter is blocked by the claimed reply');
    await eventually(() => reportsSince(seen, QUEUE_NAMES.AGENT_JOBS).some((r) => r.nextMs !== null && r.nextMs <= end),
      'an empty claim after the commit reported the lease end (or nearer)');
    await eventually(() => deadlineIn(polls, startedAt + 1_500, startedAt + 2_800), 'woken at the lease end', 4_000);
    assert.ok(polls.every((poll) => poll.reason !== 'fallback'), 'not a fallback');
    const second = await dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId: org });
    assert.ok(second && second.id !== first!.id, 'the waiter is claimable at the lease end');
  } finally {
    if (waiter) await waiter.commit().catch(() => undefined);
    await waker.stop();
  }
});

test('REGRESSION 2 (two transactions): a renewal cannot see a waiter still uncommitted; the waiter is polled at the new lease end', async (t) => {
  const org = randomUUID();
  const space = randomUUID();
  t.after(() => observer.query('DELETE FROM job_queue WHERE org_id = $1', [org]).then(() => undefined));
  const holder = await insertReply(org, space, 'running', 3_000);
  const { waker, polls } = recordingWaker([QUEUE_NAMES.AGENT_JOBS]);
  waker.start();
  let waiter: ReturnType<typeof heldTransaction> | null = null;
  try {
    await eventually(() => waker.state === 'listening', 'listening');
    // Transaction 1: the waiter, uncommitted; its enqueue saw the old lease end.
    waiter = heldTransaction(async (tx) => {
      await enqueue(QUEUE_NAMES.AGENT_JOBS, 'agent-reply', { spaceId: space, orgId: org }, { executor: tx });
    });
    await waiter.written;
    // Transaction 2: the renewal, which cannot see the waiter. It sends nothing.
    const seenNotices = allNotices.length;
    assert.equal(await renewJobLease(holder.id, holder.token, 4_000), true);
    const startedAt = performance.now();
    const end = await leaseEnd(holder.id);
    const seen = reports.length;
    await waiter.commit();
    waiter = null;
    assert.equal(await dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId: org }), null, 'the waiter is blocked by the renewed lease');
    await eventually(() => reportsSince(seen, QUEUE_NAMES.AGENT_JOBS).some((r) => r.nextMs === end),
      'an empty claim after the commit reported the renewed lease end');
    assert.ok(allNotices.slice(seenNotices).filter((n) => n.queue === QUEUE_NAMES.AGENT_JOBS).every((n) => n.leaseId === undefined),
      'no lease notice: the renewal sent nothing, the waiter its own run time');
    await eventually(() => deadlineIn(polls, startedAt + 3_500, startedAt + 4_800), 'woken at the new lease end', 6_000);
    assert.ok(polls.every((poll) => poll.reason !== 'fallback'), 'not a fallback');
    const second = await dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId: org });
    assert.ok(second && second.id !== holder.id, 'the waiter is claimable at the new lease end');
  } finally {
    if (waiter) await waiter.commit().catch(() => undefined);
    await waker.stop();
  }
});

test('a reply retry or deferral with no waiter sends only its own run time, nothing for its lease', async (t) => {
  const org = randomUUID();
  t.after(() => observer.query('DELETE FROM job_queue WHERE org_id = $1', [org]).then(() => undefined));
  const dueOf = async (id: string) => (await observer.query(
    'SELECT status, ceil(extract(epoch FROM run_at::timestamptz) * 1000)::bigint AS due_ms FROM job_queue WHERE id = $1', [id])).rows[0];

  const retried = await insertReply(org, randomUUID(), 'running', 30_000);
  const retriedLease = await leaseEnd(retried.id);
  let seen = allNotices.length;
  assert.equal(await failJob(retried.id, retried.token, 'try again'), true);
  const retry = await dueOf(retried.id);
  assert.equal(retry.status, 'pending');
  await eventually(() => allNotices.slice(seen).some((n) => n.dueMs === Number(retry.due_ms)), 'the retry run time was sent');
  await settleNotices();
  let sent = allNotices.slice(seen).filter((n) => n.queue === QUEUE_NAMES.AGENT_JOBS);
  assert.deepEqual(sent.map((n) => [n.dueMs, n.leaseId]), [[Number(retry.due_ms), undefined]], 'only the retry run time');
  assert.ok(!sent.some((n) => n.dueMs === retriedLease), 'not its own old lease');

  const deferred = await insertReply(org, randomUUID(), 'running', 30_000);
  const deferredLease = await leaseEnd(deferred.id);
  seen = allNotices.length;
  assert.equal(await deferJob(deferred.id, deferred.token, 'later', 5_000), true);
  const later = await dueOf(deferred.id);
  assert.equal(later.status, 'pending');
  await eventually(() => allNotices.slice(seen).some((n) => n.dueMs === Number(later.due_ms)), 'the deferred run time was sent');
  await settleNotices();
  sent = allNotices.slice(seen).filter((n) => n.queue === QUEUE_NAMES.AGENT_JOBS);
  assert.deepEqual(sent.map((n) => [n.dueMs, n.leaseId]), [[Number(later.due_ms), undefined]], 'only the deferred run time');
  assert.ok(!sent.some((n) => n.dueMs === deferredLease), 'not its own old lease');
});

test('poll failure: a failed claim poll is retried after 1 s and claims a job that became due in the gap (no notice, no fallback)', async () => {
  const queue = q('poll-retry');
  let failing = true;
  let running = true;
  const failures: number[] = [];
  const claims: Array<{ id: string; at: number; retry: boolean }> = [];
  const reasons: QueueWakePollReason[] = [];
  const logs: string[] = [];
  const unexpected: unknown[] = [];
  const inFlight = new Map<string, Promise<void>>();
  const dispatcher = new QueuePollDispatcher<string>({
    inFlight,
    run: async (polled, retry) => {
      if (failing) { failures.push(performance.now()); throw new Error('claim failed'); }
      try {
        for (;;) {
          const job = await dequeueJob(polled as QueueName, { lockedBy: 'speed-wake-poll-retry' });
          if (!job) return false;
          claims.push({ id: job.id, at: performance.now(), retry });
          assert.equal(await completeJob(job.id, job.lockToken), true);
        }
      } catch (error) {
        unexpected.push(error);
        throw error;
      }
    },
    isRunning: () => running,
    retryOnFailure: () => true,
    onFailing: (polled) => logs.push(`failing ${polled}`),
    onRecovered: (polled) => logs.push(`recovered ${polled}`),
  });
  const waker = new QueueWaker({
    queues: [queue], connect: connectQueueWakeListener,
    poll: (polled, reason) => { reasons.push(reason); dispatcher.dispatch(polled, true); },
    fallbackMs: 60_000, disconnectedPollMs: 60_000,
  });
  waker.start();
  try {
    await eventually(() => waker.state === 'listening' && failures.length >= 2, 'the start and listen polls failed');
    // The gap: a job becomes due that no notice announces.
    const id = randomUUID();
    await observer.query(`INSERT INTO job_queue (id, queue, name, data, status, max_attempts, run_at)
      VALUES ($1, $2, 'gap-job', '{}'::jsonb, 'pending', 3, now())`, [id, queue]);
    const insertedAt = performance.now();
    failing = false;
    await eventually(() => claims.length === 1, 'the retry claimed the gap job', 2_500);
    await settledPolls(inFlight); // the claimed job's completion and the poll's end
    assert.deepEqual(unexpected, []);
    assert.equal(claims[0]!.id, id);
    assert.equal(claims[0]!.retry, true, 'claimed by the 1 s retry poll');
    assert.ok(claims[0]!.at - insertedAt <= 1_200, `claimed ${claims[0]!.at - insertedAt} ms after it was due`);
    assert.ok(reasons.every((reason) => reason !== 'fallback'), 'not a fallback');
    assert.equal(noticesFor(queue).length, 0, 'no notice was involved');
    assert.deepEqual(logs, [`failing ${queue}`, `recovered ${queue}`], 'one line per failure streak');
    assert.equal(claims.length, 1, 'claimed once');
    assert.deepEqual((await row(queue)).map((r) => r.status), ['completed']);
  } finally {
    running = false;
    dispatcher.stop();
    await waker.stop();
    await settledPolls(inFlight);
  }
});

test('release: a finished reply wakes the reply waiting for its space at once, with one due-now notice', async (t) => {
  const org = randomUUID();
  const space = randomUUID();
  t.after(() => observer.query('DELETE FROM job_queue WHERE org_id = $1', [org]).then(() => undefined));
  const { waker, polls, settled } = recordingWaker([QUEUE_NAMES.AGENT_JOBS]);
  waker.start();
  try {
    await eventually(() => waker.state === 'listening', 'listening');
    await settled();
    await enqueue(QUEUE_NAMES.AGENT_JOBS, 'agent-reply', { spaceId: space, orgId: org });
    const first = await dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId: org, leaseMs: 30_000 });
    assert.ok(first);
    await eventually(() => polls.some((poll) => poll.reason === 'notify'), 'the first enqueue notice polled');
    await settled();
    await enqueue(QUEUE_NAMES.AGENT_JOBS, 'agent-reply', { spaceId: space, orgId: org });
    assert.equal(await dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId: org }), null, 'the second waits for the space');
    await eventually(() => polls.filter((poll) => poll.reason === 'notify').length >= 2, 'both enqueue notices polled');
    await settleNotices();
    const seenPolls = polls.length;
    const seenNotices = allNotices.length;
    const doneAt = performance.now();
    assert.equal(await completeJob(first!.id, first!.lockToken), true);
    await eventually(() => polls.slice(seenPolls).some((poll) => poll.reason === 'notify'), 'the completion woke the worker', 1_000);
    const woke = polls.slice(seenPolls).find((poll) => poll.reason === 'notify')!;
    assert.ok(woke.at - doneAt < 500, `woken ${woke.at - doneAt} ms after the completion`);
    await settleNotices();
    const sent = allNotices.slice(seenNotices).filter((n) => n.queue === QUEUE_NAMES.AGENT_JOBS);
    assert.deepEqual(sent.map((n) => [n.dueNow, n.leaseId]), [[true, undefined]], 'one notice: a due-now wake, naming no job');
    assert.equal(polls.slice(seenPolls).filter((poll) => poll.reason === 'notify').length, 1, 'one poll, no follow-up');
    const second = await dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId: org });
    assert.ok(second && second.id !== first!.id, 'the waiting reply is claimable at once');
    assert.ok(polls.every((poll) => poll.reason !== 'fallback' && poll.reason !== 'deadline'), 'no fallback, no lease-end poll');
  } finally {
    await waker.stop();
  }
});

test('release: a reply finished with no reply waiting sends nothing and polls nothing', async (t) => {
  const org = randomUUID();
  t.after(() => observer.query('DELETE FROM job_queue WHERE org_id = $1', [org]).then(() => undefined));
  const { waker, polls, settled } = recordingWaker([QUEUE_NAMES.AGENT_JOBS]);
  waker.start();
  try {
    await eventually(() => waker.state === 'listening', 'listening');
    await settled();
    await enqueue(QUEUE_NAMES.AGENT_JOBS, 'agent-reply', { spaceId: randomUUID(), orgId: org });
    const reply = await dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId: org, leaseMs: 30_000 });
    assert.ok(reply);
    await eventually(() => polls.some((poll) => poll.reason === 'notify'), 'its own enqueue notice polled');
    await settled();
    await settleNotices();
    const seenPolls = polls.length;
    const seenNotices = allNotices.length;
    assert.equal(await completeJob(reply!.id, reply!.lockToken), true);
    await settleNotices();
    assert.deepEqual(allNotices.slice(seenNotices).filter((n) => n.queue === QUEUE_NAMES.AGENT_JOBS), [], 'nothing sent: nothing waits');
    assert.equal(polls.length, seenPolls, 'no poll');
  } finally {
    await waker.stop();
  }
});

test('capacity: a notice that lands at capacity is claimed as soon as a slot frees (no fallback, no run time)', async () => {
  const queue = q('capacity');
  const background = backgroundWork();
  const holds: Array<() => void> = [];
  const claims: Array<{ name: string; at: number }> = [];
  const reasons: QueueWakePollReason[] = [];
  const inFlight = new Map<string, Promise<void>>();
  let running = 0;
  const capacity = 1;
  const dispatcher: QueuePollDispatcher<string> = new QueuePollDispatcher<string>({
    inFlight,
    // The worker's claim loop in small: claim while a slot is free; true when
    // it stopped at capacity. A finished job frees its slot (released).
    run: async (polled) => {
      for (;;) {
        if (running >= capacity) return true;
        const job = await dequeueJob(polled as QueueName, { lockedBy: 'speed-wake-capacity' });
        if (!job) return false;
        running += 1;
        claims.push({ name: job.name, at: performance.now() });
        background.run(async () => {
          await new Promise<void>((resolve) => holds.push(resolve));
          assert.equal(await completeJob(job.id, job.lockToken), true);
          running -= 1;
          dispatcher.released(polled);
        });
      }
    },
    isRunning: () => true,
    retryOnFailure: () => true,
  });
  const waker = new QueueWaker({
    queues: [queue], connect: connectQueueWakeListener,
    poll: (polled, reason) => { reasons.push(reason); dispatcher.dispatch(polled, true); },
    fallbackMs: 60_000, disconnectedPollMs: 60_000,
  });
  waker.start();
  try {
    await eventually(() => waker.state === 'listening', 'listening');
    await settledPolls(inFlight);
    await enqueue(queue, 'first', {});
    await eventually(() => claims.length === 1, 'the first job is claimed');
    await enqueue(queue, 'second', {});
    await eventuallyShowing(() => noticesFor(queue).length === 2 && reasons.filter((reason) => reason === 'notify').length === 2,
      'the second notice polled', () => ({ notices: noticesFor(queue), reasons }));
    // Both rows were due when written, and their notices say so: due on
    // receipt, whatever the measured clock offset (not a run time).
    assert.deepEqual(noticesFor(queue).map((n) => n.dueNow), [true, true], 'due-now notices');
    await settledPolls(inFlight);
    assert.equal(claims.length, 1, 'at capacity: the second waits');
    const freedAt = performance.now();
    holds.shift()!();
    await eventually(() => claims.length === 2, 'claimed when the slot freed', 1_000);
    assert.equal(claims[1]!.name, 'second');
    assert.ok(claims[1]!.at - freedAt < 500, `claimed ${claims[1]!.at - freedAt} ms after the slot freed`);
    assert.ok(reasons.every((reason) => reason !== 'fallback' && reason !== 'deadline'), 'not a fallback or run time');
    holds.shift()!();
    await eventually(() => holds.length === 0 && running === 0, 'the second finished');
    await background.drain();
    await settledPolls(inFlight);
    assert.deepEqual((await row(queue)).map((r) => r.status), ['completed', 'completed']);
  } finally {
    for (const hold of holds.splice(0)) hold();
    await waker.stop();
    await background.drain();
    await settledPolls(inFlight);
    dispatcher.stop();
  }
});

/** The worker's claim loop in small, at capacity 1: claim while a slot is
 * free (true when it stopped at capacity); a held job frees its slot when
 * the test lets it finish (released). */
function capacityRig(queue: QueueName) {
  const background = backgroundWork();
  const holds: Array<() => void> = [];
  const claims: Array<{ name: string; at: number }> = [];
  const reasons: QueueWakePollReason[] = [];
  const inFlight = new Map<string, Promise<void>>();
  let running = 0;
  const dispatcher: QueuePollDispatcher<string> = new QueuePollDispatcher<string>({
    inFlight,
    run: async (polled) => {
      for (;;) {
        if (running >= 1) return true;
        const job = await dequeueJob(polled as QueueName, { lockedBy: 'speed-wake-capacity' });
        if (!job) return false;
        running += 1;
        claims.push({ name: job.name, at: performance.now() });
        background.run(async () => {
          await new Promise<void>((resolve) => holds.push(resolve));
          assert.equal(await completeJob(job.id, job.lockToken), true);
          running -= 1;
          dispatcher.released(polled);
        });
      }
    },
    isRunning: () => true,
    retryOnFailure: () => true,
  });
  const waker = new QueueWaker({
    queues: [queue], connect: connectQueueWakeListener,
    poll: (polled, reason) => { reasons.push(reason); dispatcher.dispatch(polled, true); },
    fallbackMs: 60_000, disconnectedPollMs: 60_000,
  });
  return {
    background, holds, claims, reasons, inFlight, waker, dispatcher,
    running: () => running,
    async close() {
      for (const hold of holds.splice(0)) hold();
      await waker.stop();
      await background.drain();
      await settledPolls(inFlight);
      dispatcher.stop();
    },
  };
}

test('capacity: a run time that passes at capacity is claimed as soon as a slot frees (no fallback)', async () => {
  const queue = q('capacity-deadline');
  const rig = capacityRig(queue);
  rig.waker.start();
  try {
    await eventually(() => rig.waker.state === 'listening', 'listening');
    await settledPolls(rig.inFlight);
    await enqueue(queue, 'first', {});
    await eventually(() => rig.claims.length === 1, 'the first job is claimed');
    await enqueue(queue, 'second', {}, { delay: 300 });
    await eventuallyShowing(() => rig.reasons.includes('deadline'), 'its run time polled at capacity',
      () => ({ notices: noticesFor(queue), reasons: rig.reasons }), 2_000);
    assert.equal(noticesFor(queue).length, 2);
    assert.equal(noticesFor(queue)[1]!.dueNow, undefined, 'a delayed row is not due when written: a run time');
    await settledPolls(rig.inFlight);
    assert.equal(rig.claims.length, 1, 'at capacity: the second waits');
    const freedAt = performance.now();
    rig.holds.shift()!();
    await eventually(() => rig.claims.length === 2, 'claimed when the slot freed', 1_000);
    assert.equal(rig.claims[1]!.name, 'second');
    assert.ok(rig.claims[1]!.at - freedAt < 500, `claimed ${rig.claims[1]!.at - freedAt} ms after the slot freed`);
    assert.ok(rig.reasons.every((reason) => reason !== 'fallback'), 'not a fallback');
    rig.holds.shift()!();
    await eventually(() => rig.holds.length === 0 && rig.running() === 0, 'the second finished');
    await rig.background.drain();
    await settledPolls(rig.inFlight);
    assert.deepEqual((await row(queue)).map((r) => r.status), ['completed', 'completed']);
  } finally {
    await rig.close();
  }
});

/** A waker whose every poll claims one reply of the org (the worker in small). */
function claimingReplyWaker(org: string, fallbackMs = 60_000) {
  const background = backgroundWork();
  const claims: Array<{ id: string; at: number; reason: QueueWakePollReason }> = [];
  const reasons: QueueWakePollReason[] = [];
  const waker = new QueueWaker({
    queues: [QUEUE_NAMES.AGENT_JOBS], connect: connectQueueWakeListener,
    poll: (_queue, reason) => {
      reasons.push(reason);
      background.run(async () => {
        const job = await dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId: org, lockedBy: 'speed-wake-settle' });
        if (job) claims.push({ id: job.id, at: performance.now(), reason });
      });
    },
    fallbackMs, disconnectedPollMs: 60_000,
  });
  return { waker, claims, reasons, background };
}

test('settlement race, holder commits last: a waiter committed after the settling statement is claimed within the 10 s fallback, exactly once', async (t) => {
  const org = randomUUID();
  const space = randomUUID();
  t.after(() => observer.query('DELETE FROM job_queue WHERE org_id = $1', [org]).then(() => undefined));
  const { waker, claims, reasons, background } = claimingReplyWaker(org, QUEUE_WAKE_DEFAULT_FALLBACK_MS);
  waker.start();
  let settling: ReturnType<typeof heldTransaction> | null = null;
  try {
    await eventually(() => waker.state === 'listening', 'listening');
    await background.drain(); // the first polls, or one of them could see the waiter as due in a moment and set a check of its own
    const holder = await insertReply(org, space, 'running', 30_000);
    // Transaction 1: the holder's completion runs (its snapshot: no waiter), uncommitted.
    settling = heldTransaction(async (tx) => {
      assert.equal(await completeJob(holder.id, holder.token, { executor: tx }), true);
    });
    await settling.written;
    // The waiter commits now: it sees the holder still running.
    const seen = allNotices.length;
    await enqueue(QUEUE_NAMES.AGENT_JOBS, 'agent-reply', { spaceId: space, orgId: org });
    await eventually(() => reasons.includes('notify'), 'the waiter\'s own notice polled');
    await background.drain();
    assert.equal(claims.length, 0, 'blocked: the holder has not committed');
    // The holder commits: its statement never saw the waiter, so it sends nothing.
    const committedAt = performance.now();
    await settling.commit();
    settling = null;
    await eventuallyShowing(() => claims.length === 1, 'the waiter is claimed within the fallback',
      () => ({ notices: allNotices.slice(seen), reasons }), QUEUE_WAKE_DEFAULT_FALLBACK_MS + 1_000);
    const waited = claims[0]!.at - committedAt;
    console.log(`[speed-queue-wake] settlement race (holder last): claimed ${Math.round(waited)} ms after the holder committed (${claims[0]!.reason})`);
    assert.ok(waited <= QUEUE_WAKE_DEFAULT_FALLBACK_MS + 500, `claimed ${waited} ms after the holder committed`);
    assert.ok(allNotices.slice(seen).every((n) => n.leaseId === undefined), 'no hint, no lease notice');
    await background.drain();
    assert.equal(claims.length, 1, 'claimed once');
  } finally {
    if (settling) await settling.commit().catch(() => undefined);
    await waker.stop();
    await background.drain();
  }
});

test('settlement race, holder commits first: the waiter\'s own notice claims it at once', async (t) => {
  const org = randomUUID();
  const space = randomUUID();
  t.after(() => observer.query('DELETE FROM job_queue WHERE org_id = $1', [org]).then(() => undefined));
  const { waker, claims, reasons, background } = claimingReplyWaker(org);
  waker.start();
  let waiter: ReturnType<typeof heldTransaction> | null = null;
  try {
    await eventually(() => waker.state === 'listening', 'listening');
    await background.drain(); // the first polls, or one of them could claim a reply written below
    const holder = await insertReply(org, space, 'running', 30_000);
    // Transaction 1: the waiter, uncommitted; it saw the holder running.
    waiter = heldTransaction(async (tx) => {
      await enqueue(QUEUE_NAMES.AGENT_JOBS, 'agent-reply', { spaceId: space, orgId: org }, { executor: tx });
    });
    await waiter.written;
    // The holder completes and commits first: it cannot see the waiter.
    const seen = allNotices.length;
    assert.equal(await completeJob(holder.id, holder.token), true);
    await settleNotices();
    assert.deepEqual(allNotices.slice(seen).filter((n) => n.queue === QUEUE_NAMES.AGENT_JOBS), [], 'no waiter visible: nothing sent');
    assert.equal(reasons.filter((reason) => reason === 'notify').length, 0, 'nothing polled');
    const committedAt = performance.now();
    await waiter.commit();
    waiter = null;
    await eventuallyShowing(() => claims.length === 1, 'the waiter is claimed on its own notice',
      () => ({ notices: allNotices.slice(seen), reasons }), 1_000);
    assert.ok(claims[0]!.at - committedAt < 500, `claimed ${claims[0]!.at - committedAt} ms after the waiter committed`);
    assert.equal(claims[0]!.reason, 'notify');
    assert.ok(reasons.every((reason) => reason !== 'fallback' && reason !== 'deadline'), 'no fallback, no lease end');
  } finally {
    if (waiter) await waiter.commit().catch(() => undefined);
    await waker.stop();
    await background.drain();
  }
});

test('reclaim at a shorter lease: the waiter is polled at the new attempt\'s end; a stale owner\'s writes are refused and send nothing', async (t) => {
  const org = randomUUID();
  const space = randomUUID();
  t.after(() => observer.query('DELETE FROM job_queue WHERE org_id = $1', [org]).then(() => undefined));
  const first = await insertReply(org, space, 'running', 30_000);
  await insertReply(org, space, 'pending'); // a waiter of the same space, created after it
  const { waker, polls } = recordingWaker([QUEUE_NAMES.AGENT_JOBS]);
  waker.start();
  try {
    await eventually(() => waker.state === 'listening', 'listening');
    // Its lease is lost (as the stale-lease recovery leaves it) and the job is reclaimed, with a 2 s lease.
    await observer.query(`UPDATE job_queue SET status = 'pending', locked_by = NULL, lock_token = NULL,
      lock_expires_at = NULL, run_at = now() WHERE id = $1`, [first.id]);
    const seenNotices = allNotices.length;
    const second = await dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId: org, leaseMs: 2_000 });
    assert.ok(second && second.id === first.id, 'attempt 2 of the same job');
    const startedAt = performance.now();
    const end2 = await leaseEnd(first.id);
    // The worker's claim loop ends with a claim that finds nothing: the waiter
    // is blocked by attempt 2, so that claim reports attempt 2's (shorter) end.
    const seen = reports.length;
    assert.equal(await dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId: org }), null, 'the waiter is blocked by attempt 2');
    assert.ok(reportsSince(seen, QUEUE_NAMES.AGENT_JOBS).some((r) => r.nextMs !== null && r.nextMs <= end2),
      'the empty claim reported attempt 2\'s end (or nearer), not attempt 1\'s');
    // The stale owner (attempt 1's token) settles and renews: every write is refused, nothing is sent.
    assert.equal(await completeJob(first.id, first.token), false);
    assert.equal(await failJob(first.id, first.token, 'stale owner'), false);
    assert.equal(await deferJob(first.id, first.token, 'stale owner', 1_000), false);
    assert.equal(await renewJobLease(first.id, first.token, 60_000), false);
    await settleNotices();
    assert.deepEqual(allNotices.slice(seenNotices).filter((n) => n.queue === QUEUE_NAMES.AGENT_JOBS), [], 'nothing sent');
    assert.equal((await row(QUEUE_NAMES.AGENT_JOBS, 'agent-reply')).find((r) => r.id === first.id)?.status, 'running');
    await eventually(() => deadlineIn(polls, startedAt + 1_500, startedAt + 2_800), 'woken at attempt 2\'s end', 4_000);
    const waiter = await dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId: org });
    assert.ok(waiter && waiter.id !== first.id, 'the waiter is claimable at attempt 2\'s end');
    assert.ok(polls.every((poll) => poll.reason !== 'fallback'), 'not a fallback');
  } finally {
    await waker.stop();
  }
});

test('Drizzle writers: queueWakeReturning sends one notice from the INSERT or UPDATE itself, at commit; none on rollback or for no row', async () => {
  const queue = q('drizzle-returning');
  const runAt = new Date(Date.now() + 60_000);
  await assert.rejects(db.transaction(async (tx) => {
    const rows = await tx.insert(jobQueue).values({ queue, name: 'rolled-back', data: {}, status: 'pending', max_attempts: 3, run_at: runAt })
      .returning({ woke: queueWakeReturning() });
    assert.deepEqual(rows, [{ woke: true }], 'the notice ran in the INSERT');
    throw new Error('roll back');
  }), /roll back/);
  await settleNotices();
  assert.equal(noticesFor(queue).length, 0, 'a rolled-back INSERT sends nothing');
  assert.equal((await row(queue)).length, 0);
  let id = '';
  await db.transaction(async (tx) => {
    const rows = await tx.insert(jobQueue).values({ queue, name: 'committed', data: {}, status: 'pending', max_attempts: 3, run_at: runAt })
      .returning({ id: jobQueue.id, woke: queueWakeReturning() });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.woke, true, 'the notice ran in the INSERT');
    id = rows[0]!.id;
    await settleNotices();
    assert.equal(noticesFor(queue).length, 0, 'nothing before commit');
  });
  await eventually(() => noticesFor(queue).length === 1, 'the INSERT notice at commit');
  await settleNotices();
  assert.equal(noticesFor(queue).length, 1, 'one notice: no extra statement sent one');
  assert.equal(noticesFor(queue)[0]!.dueMs, Number((await row(queue))[0].due_ms), 'the row\'s run time');
  assert.equal(noticesFor(queue)[0]!.dueNow, undefined, 'a future row is not due now');
  const later = new Date(Date.now() + 120_000);
  const updated = await db.update(jobQueue).set({ run_at: later }).where(eq(jobQueue.id, id)).returning({ woke: queueWakeReturning() });
  assert.deepEqual(updated, [{ woke: true }], 'the notice ran in the UPDATE');
  await eventually(() => noticesFor(queue).length === 2, 'the UPDATE notice');
  assert.equal(noticesFor(queue)[1]!.dueMs, Number((await row(queue))[0].due_ms), 'the new run time');
  await assert.rejects(db.transaction(async (tx) => {
    await tx.update(jobQueue).set({ run_at: runAt }).where(eq(jobQueue.id, id)).returning({ woke: queueWakeReturning() });
    throw new Error('roll back');
  }), /roll back/);
  const none = await db.update(jobQueue).set({ run_at: later }).where(eq(jobQueue.id, randomUUID())).returning({ woke: queueWakeReturning() });
  assert.deepEqual(none, [], 'no row written');
  await settleNotices();
  assert.equal(noticesFor(queue).length, 2, 'a rolled-back UPDATE and an UPDATE of no row send nothing');
  const due = await db.update(jobQueue).set({ run_at: new Date(Date.now() - 1_000) }).where(eq(jobQueue.id, id))
    .returning({ woke: queueWakeReturning() });
  assert.deepEqual(due, [{ woke: true }]);
  await eventually(() => noticesFor(queue).length === 3, 'the due UPDATE notice');
  assert.equal(noticesFor(queue)[2]!.dueNow, true, 'a row due when written says so');
});

test('settlement race, no hint: a waiter written while its holder was still pending is claimed within the 10 s fallback, exactly once', async (t) => {
  const org = randomUUID();
  const space = randomUUID();
  t.after(() => observer.query('DELETE FROM job_queue WHERE org_id = $1', [org]).then(() => undefined));
  const background = backgroundWork();
  const claims: Array<{ id: string; at: number; reason: QueueWakePollReason }> = [];
  const reasons: QueueWakePollReason[] = [];
  const waker = new QueueWaker({
    queues: [QUEUE_NAMES.AGENT_JOBS], connect: connectQueueWakeListener,
    poll: (_queue, reason) => {
      reasons.push(reason);
      background.run(async () => {
        for (;;) {
          const job = await dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId: org, lockedBy: 'speed-wake-nohint', leaseMs: 30_000 });
          if (!job) return;
          claims.push({ id: job.id, at: performance.now(), reason });
        }
      });
    },
    fallbackMs: QUEUE_WAKE_DEFAULT_FALLBACK_MS, disconnectedPollMs: 1_000,
  });
  let waiter: ReturnType<typeof heldTransaction> | null = null;
  let settling: ReturnType<typeof heldTransaction> | null = null;
  waker.start();
  try {
    await eventually(() => waker.state === 'listening', 'listening');
    await background.drain(); // the first polls, or one of them could claim a reply written below
    const holder = await insertReply(org, space, 'pending');
    // Transaction 1: the waiter, while H is still pending (no hint: no running holder).
    waiter = heldTransaction(async (tx) => {
      await enqueue(QUEUE_NAMES.AGENT_JOBS, 'agent-reply', { spaceId: space, orgId: org }, { executor: tx });
    });
    await waiter.written;
    // H is claimed (another worker), and its settlement runs in transaction 2.
    const claimed = await dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId: org, lockedBy: 'speed-wake-other', leaseMs: 30_000 });
    assert.equal(claimed?.id, holder.id);
    settling = heldTransaction(async (tx) => {
      assert.equal(await completeJob(holder.id, claimed!.lockToken, { executor: tx }), true);
    });
    await settling.written;
    const seen = allNotices.length;
    await waiter.commit(); // its own notice: polled while H still runs
    waiter = null;
    await eventually(() => reasons.includes('notify'), 'the waiter\'s notice polled');
    await background.drain();
    assert.equal(claims.length, 0, 'blocked: H still runs');
    const committedAt = performance.now();
    await settling.commit(); // last: its snapshot saw no waiter, so it sends nothing
    settling = null;
    assert.ok(!allNotices.slice(seen).some((n) => n.leaseId !== undefined), 'no hint, no lease notice was sent');
    await eventuallyShowing(() => claims.length === 1, 'claimed within the fallback',
      () => ({ notices: allNotices.slice(seen), reasons }), QUEUE_WAKE_DEFAULT_FALLBACK_MS + 1_000);
    const waited = claims[0]!.at - committedAt;
    console.log(`[speed-queue-wake] waiter with no hint and no visible waiter: claimed ${Math.round(waited)} ms after the holder committed (${claims[0]!.reason})`);
    assert.ok(waited <= QUEUE_WAKE_DEFAULT_FALLBACK_MS + 500, `claimed ${waited} ms after the holder committed`);
    await background.drain();
    const rows = (await row(QUEUE_NAMES.AGENT_JOBS, 'agent-reply')).filter((r) => r.org_id === org);
    assert.deepEqual(rows.map((r) => [r.status, Number(r.attempts)]).sort(), [['completed', 1], ['running', 1]], 'each claimed exactly once');
    assert.equal(claims.length, 1, 'claimed once');
  } finally {
    if (waiter) await waiter.commit().catch(() => undefined);
    if (settling) await settling.commit().catch(() => undefined);
    await waker.stop();
    await background.drain();
  }
});

test('mixed versions: this worker handles the previous writers\' notices (plain run times; lease forms as moments; releases)', async (t) => {
  const org = randomUUID();
  const space = randomUUID();
  t.after(() => observer.query('DELETE FROM job_queue WHERE org_id = $1', [org]).then(() => undefined));
  const queue = q('mixed-old-writer');
  const { waker, polls } = recordingWaker([queue, QUEUE_NAMES.AGENT_JOBS]);
  waker.start();
  try {
    await eventually(() => waker.state === 'listening', 'listening');
    // The previous writer: a plain run time (no !), due now.
    await observer.query(`INSERT INTO job_queue (id, queue, name, data, status, max_attempts, run_at) VALUES ($1, $2, 'old-writer', '{}'::jsonb, 'pending', 3, now())`, [randomUUID(), queue]);
    const { rows: [{ ms }] } = await observer.query(`SELECT ceil(extract(epoch FROM now()) * 1000)::bigint AS ms`);
    const before = polls.length;
    await observer.query(`SELECT pg_notify($1, $2)`, [QUEUE_WAKE_CHANNEL, `${queue}:${ms}`]);
    await eventually(() => polls.slice(before).some((poll) => poll.queue === queue && (poll.reason === 'notify' || poll.reason === 'deadline')), 'polled for it', 1_000);
    assert.ok(await dequeueJob(queue, { lockedBy: 'speed-wake-mixed' }), 'claimed');
    // The previous writers' lease notices (@<id>, ~<id>) are plain moments
    // here: each can only bring the next check earlier.
    const holder = await insertReply(org, space, 'running', 1_000);
    const end = await leaseEnd(holder.id);
    const startedAt = performance.now();
    await observer.query(`SELECT pg_notify($1, $2)`, [QUEUE_WAKE_CHANNEL, `${QUEUE_NAMES.AGENT_JOBS}:${end}@${holder.id}`]);
    await observer.query(`SELECT pg_notify($1, $2)`, [QUEUE_WAKE_CHANNEL, `${QUEUE_NAMES.AGENT_JOBS}:${end}~${holder.id}`]);
    await observer.query(`SELECT pg_notify($1, $2)`, [QUEUE_WAKE_CHANNEL, `${QUEUE_NAMES.AGENT_JOBS}:0@${holder.id}`]);
    await eventually(() => polls.some((poll) => poll.queue === QUEUE_NAMES.AGENT_JOBS && poll.reason === 'deadline' && poll.at >= startedAt + 800),
      'polled at that end', 2_500);
    const beforeRelease = polls.length;
    await observer.query(`SELECT pg_notify($1, $2)`, [QUEUE_WAKE_CHANNEL, `${QUEUE_NAMES.AGENT_JOBS}:0!@${holder.id}`]);
    await eventually(() => polls.slice(beforeRelease).some((poll) => poll.queue === QUEUE_NAMES.AGENT_JOBS && poll.reason === 'notify'),
      'an old release that saw a waiter polls at once', 1_000);
  } finally {
    await waker.stop();
  }
});

test('mixed versions: the previous worker ignores the new notices and still claims each job once within its 10 s fallback', async () => {
  const queue = q('mixed-old-worker');
  // The previous worker in small: its parser, claim on a due notice, and the 10 s fallback.
  const listener = await connectQueueWakeListener();
  const background = backgroundWork();
  const claims: Array<{ name: string; at: number; why: string }> = [];
  const seen: Array<string | undefined> = [];
  let parsed = 0;
  const claimAll = (why: string) => background.run(async () => {
    for (;;) {
      const job = await dequeueJob(queue, { lockedBy: 'speed-wake-old-worker' });
      if (!job) return;
      claims.push({ name: job.name, at: performance.now(), why });
      assert.equal(await completeJob(job.id, job.lockToken), true);
    }
  });
  listener.onNotification((payload, channel) => {
    if (channel !== QUEUE_WAKE_CHANNEL) return;
    if (!payload?.startsWith(`${queue}:`)) return;
    seen.push(payload);
    const notice = parseQueueWakePayloadV657878e(payload); // never throws on the new shapes
    if (notice) { parsed += 1; claimAll('notice'); }
  });
  await listener.query(`LISTEN ${QUEUE_WAKE_CHANNEL}`);
  const fallback = setInterval(() => claimAll('fallback'), QUEUE_WAKE_DEFAULT_FALLBACK_MS);
  try {
    const enqueuedAt = performance.now();
    await enqueue(queue, 'due-now', {});
    await enqueue(queue, 'due-soon', {}, { delay: 500 });
    await eventuallyShowing(() => claims.length === 2, 'both claimed', () => ({ seen, claims }), QUEUE_WAKE_DEFAULT_FALLBACK_MS + 1_000);
    await background.drain();
    assert.ok(seen.length >= 1 && seen.some((payload) => payload!.endsWith('!')), 'the new due-now notice arrived');
    assert.equal(parsed, seen.filter((payload) => !payload!.endsWith('!')).length, 'only the old shapes parsed; the new ones ignored');
    for (const claim of claims) assert.ok(claim.at - enqueuedAt <= QUEUE_WAKE_DEFAULT_FALLBACK_MS + 500, `${claim.name} within the fallback`);
    assert.deepEqual((await row(queue)).map((r) => [r.name, r.status, Number(r.attempts)]),
      [['due-now', 'completed', 1], ['due-soon', 'completed', 1]], 'each claimed exactly once');
  } finally {
    clearInterval(fallback);
    await background.drain();
    listener.release(true);
  }
});

test('payload size: the largest real notice is sent and read whole; an oversized one is not sent and its job is still claimed', async () => {
  const longest = Object.values(QUEUE_NAMES).sort((a, b) => b.length - a.length)[0]!;
  const before = allNotices.length;
  const { rows: [shape] } = await db.$client.query(`SELECT $1::text || ':' || '999999999999999' || '!' AS payload`, [longest]);
  const bytes = Buffer.byteLength(shape.payload, 'utf8');
  console.log(`[speed-queue-wake] largest real notice: ${bytes} bytes (${longest}, due now); NOTIFY limit 7999`);
  assert.ok(bytes < 200);
  await db.$client.query(`SELECT pg_notify($1, $2)`, [QUEUE_WAKE_CHANNEL, shape.payload]);
  await eventually(() => allNotices.slice(before).some((n) => n.dueNow && n.dueMs === 999_999_999_999_999 && n.queue === longest), 'read whole');
  // A queue name too long for NOTIFY: the enqueue still commits (no error),
  // nothing is sent, and the job is claimable by any poll (the fallback).
  const huge = `${q('huge')}:${'x'.repeat(8_100)}` as QueueName;
  await enqueue(huge, 'oversized', {});
  await settleNotices();
  assert.equal(notices.filter((n) => n.queue === huge).length, 0, 'not sent');
  const job = await dequeueJob(huge, { lockedBy: 'speed-wake-huge' });
  assert.ok(job, 'still claimed');
  assert.equal(await completeJob(job!.id, job!.lockToken), true);
  await observer.query('DELETE FROM job_queue WHERE queue = $1', [huge]);
});

test('equivalence: a claim returns and leaves the same row as the old claim; idle and plain claims send nothing', async () => {
  const oldQueue = q('eq-claim-old');
  const newQueue = q('eq-claim-new');
  await settleNotices();
  const seen = allNotices.length;
  // Idle: nothing due, nothing returned, nothing sent.
  const oldIdle = await observer.query(OLD.claim, ['speed-wake-claim', randomUUID(), 5_000, oldQueue, null, null, null, null, QUEUE_NAMES.AGENT_JOBS, OBSERVE_CHAT_MESSAGE_JOB]);
  assert.equal(oldIdle.rowCount, 0);
  assert.equal(await dequeueJob(newQueue, { lockedBy: 'speed-wake-claim' }), null);
  await enqueue(oldQueue, 'plain', { k: 1 });
  await enqueue(newQueue, 'plain', { k: 1 });
  await settleNotices();
  const afterEnqueue = allNotices.length;
  assert.equal(afterEnqueue - seen, 2, 'only the two enqueues sent a notice');
  const token = randomUUID();
  const old = await observer.query(OLD.claim, ['speed-wake-claim', token, 5_000, oldQueue, null, null, null, null, QUEUE_NAMES.AGENT_JOBS, OBSERVE_CHAT_MESSAGE_JOB]);
  const job = await dequeueJob(newQueue, { lockedBy: 'speed-wake-claim', leaseMs: 5_000 });
  assert.equal(old.rowCount, 1);
  assert.ok(job);
  const o = old.rows[0]!;
  assert.deepEqual(
    { name: job!.name, data: job!.data, attempts: job!.attempts, orgId: job!.orgId, cronKey: job!.cronKey, lockedBy: job!.lockedBy },
    { name: o.name, data: o.data, attempts: o.attempts, orgId: o.org_id, cronKey: o.cron_key, lockedBy: o.locked_by },
    'the same returned columns');
  const [oldRow] = await row(oldQueue);
  const [newRow] = await row(newQueue);
  assertSameRow(newRow, oldRow, 'claim');
  assert.equal(newRow.id, job!.id);
  assert.equal(newRow.lock_token, job!.lockToken);
  assert.equal(new Date(job!.lockExpiresAt).getTime(), new Date(newRow.lock_expires_at).getTime());
  assert.ok(Math.abs(Number(newRow.lease_due_ms) - Number(oldRow.lease_due_ms)) < 300);
  await settleNotices();
  assert.equal(allNotices.length, afterEnqueue, 'the claims sent nothing');
});

test('future jobs with no further notice: each run time is reached from the empty claims\' reports, every job claimed once, none by the fallback', async () => {
  const queue = q('overflow');
  for (const ms of [600, 800, 800, 800, 1_000, 1_200, 1_400]) await enqueue(queue, `at-${ms}`, {}, { delay: ms });
  await settleNotices();
  const claims = new Map<string, QueueWakePollReason[]>();
  const background = backgroundWork();
  const waker = new QueueWaker({
    queues: [queue], connect: connectQueueWakeListener,
    poll: (_queue, reason) => {
      background.run(async () => {
        for (;;) {
          const job = await dequeueJob(queue, { lockedBy: 'speed-wake-overflow' });
          if (!job) return;
          claims.set(job.id, [...(claims.get(job.id) ?? []), reason]);
          assert.equal(await completeJob(job.id, job.lockToken), true);
        }
      });
    },
    fallbackMs: 60_000, disconnectedPollMs: 60_000,
  });
  waker.start();
  try {
    await eventually(() => waker.state === 'listening', 'listening');
    await enqueue(queue, 'far', {}, { delay: 2_500 });
    await eventually(() => claims.size === 8, `claimed ${claims.size}/8`, 5_000);
    await background.drain();
    for (const [id, reasons] of claims) assert.equal(reasons.length, 1, `claimed once: ${id}`);
    assert.ok([...claims.values()].every(([reason]) => reason === 'deadline' || reason === 'listen' || reason === 'notify'),
      'every claim came from a moment, none from a fallback');
    const { rows } = await observer.query(`SELECT name, extract(epoch FROM (started_at - run_at)) * 1000 AS early_ms
      FROM job_queue WHERE queue = $1`, [queue]);
    assert.ok(rows.every((r) => Number(r.early_ms) >= 0), 'none claimed before its run time');
    assert.ok((await row(queue)).every((r) => r.status === 'completed'), 'every job completed');
  } finally {
    await waker.stop();
    await background.drain();
  }
});

// ─── The listener under pool recycling, connection loss and reconnect. ───

test('recycling: the checked-out LISTEN connection outlives lifetime and idle limits; released idle ones retire', async () => {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2, idleTimeoutMillis: 300, maxLifetimeSeconds: 1 });
  try {
    const raw = await pool.connect();
    const listener = adaptQueueWakeListener(raw);
    const heard: string[] = [];
    listener.onNotification((payload, channel) => { if (channel === QUEUE_WAKE_CHANNEL && payload) heard.push(payload); });
    await listener.query(`LISTEN ${QUEUE_WAKE_CHANNEL}`);
    const listenerPid = Number((await listener.query('SELECT pg_backend_pid() AS pid')).rows[0]!.pid);
    const idle = await pool.connect();
    const idlePid = Number((await idle.query('SELECT pg_backend_pid() AS pid')).rows[0]!.pid);
    idle.release();
    assert.equal(pool.idleCount, 1, 'the listener is checked out, not in the idle list');
    assert.equal(pool.totalCount, 2);
    await delay(1_600); // past the 1 s lifetime and the 300 ms idle limit
    const alive = async (pid: number) => Number((await observer.query(
      'SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1', [pid])).rows[0].n) === 1;
    assert.equal(await alive(idlePid), false, 'the released idle connection retired');
    assert.equal(await alive(listenerPid), true, 'the held LISTEN connection did not');
    assert.equal(pool.totalCount, 1);
    const marker = `${q('recycle')}:${Date.now()}`;
    await observer.query('SELECT pg_notify($1, $2)', [QUEUE_WAKE_CHANNEL, marker]);
    await eventually(() => heard.includes(marker), 'the held listener still hears notices after its lifetime');
    listener.release(true);
    await delay(100);
    assert.equal(pool.totalCount, 0, 'released, the expired listener is closed, never pooled again');
    assert.equal(await alive(listenerPid), false);
  } finally {
    await pool.end();
  }
});

for (const loss of ['connection end (retirement)', 'database session ended'] as const) {
  test(`reconnect after ${loss}: LISTEN again, claim the job due in the gap at once, restore run times, no double claim`, async () => {
    const queue = q(`gap-${loss.split(' ')[0]}`);
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
    const connections: Array<{ raw: pg.PoolClient; pid: number; texts: string[] }> = [];
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => { releaseBarrier = resolve; });
    const claims: Array<{ id: string; name: string; reason: QueueWakePollReason; at: number }> = [];
    const background = backgroundWork();
    const waker = new QueueWaker({
      queues: [queue],
      connect: async () => {
        if (connections.length > 0) await barrier; // reconnect waits for the test
        const raw = await pool.connect();
        const pid = Number((await raw.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
        const entry = { raw, pid, texts: [] as string[] };
        connections.push(entry);
        const adapted = adaptQueueWakeListener(raw);
        return { ...adapted, query: (text, values) => { entry.texts.push(text); return adapted.query(text, values); } };
      },
      poll: (_queue, reason) => {
        background.run(async () => {
          for (;;) {
            const job = await dequeueJob(queue, { lockedBy: 'speed-wake-gap' });
            if (!job) return;
            claims.push({ id: job.id, name: job.name, reason, at: performance.now() });
            assert.equal(await completeJob(job.id, job.lockToken), true);
          }
        });
      },
      // Fallbacks a minute away: any claim below comes from LISTEN or a run time.
      fallbackMs: 60_000, disconnectedPollMs: 60_000, reconnectMinMs: 50,
    });
    waker.start();
    try {
      await eventually(() => waker.state === 'listening', 'listening');
      await enqueue(queue, 'future', {}, { delay: 3_000 });
      const futureDue = Number((await row(queue, 'future'))[0].due_ms);
      await delay(200);
      if (loss === 'database session ended') {
        await observer.query('SELECT pg_terminate_backend($1)', [connections[0]!.pid]);
      } else {
        await connections[0]!.raw.end();
      }
      await eventually(() => waker.state !== 'listening', 'the loss is noticed');
      await enqueue(queue, 'gap', {}); // due now; its notice reaches no one
      await delay(400);
      assert.equal(claims.length, 0, 'nothing claims while the listener is down and the fallback is far');
      const releasedAt = performance.now();
      releaseBarrier();
      await eventually(() => claims.some((claim) => claim.name === 'gap'), 'the gap job is claimed on reconnect', 2_000);
      const gap = claims.find((claim) => claim.name === 'gap')!;
      assert.equal(gap.reason, 'listen', 'claimed by the poll after LISTEN, not a notice or a fallback');
      assert.ok(gap.at - releasedAt < 1_000, `claimed ${gap.at - releasedAt} ms after the reconnect`);
      assert.equal(connections.length, 2);
      assert.equal(connections[1]!.texts[0], `LISTEN ${QUEUE_WAKE_CHANNEL}`, 'LISTEN is issued again first');
      assert.notEqual(connections[1]!.pid, connections[0]!.pid);
      const dbNow = Number((await observer.query('SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS n')).rows[0].n);
      await eventually(() => claims.some((claim) => claim.name === 'future'), 'the future job is claimed at its run time',
        Math.max(0, futureDue - dbNow) + 1_500);
      const future = claims.find((claim) => claim.name === 'future')!;
      assert.equal(future.reason, 'deadline', 'its run time was restored by the reconnect read');
      await background.drain(); // both completions have committed
      assert.equal(claims.length, 2, 'each job claimed exactly once');
      assert.equal(new Set(claims.map((claim) => claim.id)).size, 2);
      const statuses = (await row(queue)).map((r) => r.status);
      assert.deepEqual(statuses, ['completed', 'completed']);
    } finally {
      releaseBarrier();
      await waker.stop();
      await background.drain();
      await pool.end();
    }
  });
}

// ─── The one database-side writer: the native mention triggers enqueue
// reconciliation without a notice (no trigger change here), so the new loop
// claims it at the fallback. Measured against the old 1 s loop. ───

test('native mention reconciliation (trigger-only writer): old 1 s loop vs new fallback on the same fixture, new within 10 s', async () => {
  const { rows: triggers } = await observer.query(
    `SELECT t.tgname, p.proname FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
     WHERE t.tgname IN ('native_reference_messages', 'native_reference_tasks', 'native_reference_task_comments', 'native_reference_wiki_pages')
       AND NOT t.tgisinternal ORDER BY t.tgname`);
  assert.deepEqual(triggers.map((r) => [r.tgname, r.proname]), [
    ['native_reference_messages', 'deft_enqueue_native_reference_reconciliation'],
    ['native_reference_task_comments', 'deft_enqueue_native_reference_reconciliation'],
    ['native_reference_tasks', 'deft_enqueue_native_reference_reconciliation'],
    ['native_reference_wiki_pages', 'deft_enqueue_native_reference_reconciliation'],
  ], 'the four triggers, unchanged');
  const fixture = await createNativeMentionFixture();
  try {
    const actor = { orgId: fixture.orgId, userId: fixture.ownerId };
    const taskRef = nativeMentionRef('task', fixture.taskId);
    const backlinks = async () => (await nativeMentionBacklinks(actor, taskRef)).count;
    const plain = async () => {
      const [message] = await db.insert(messages).values({ org_id: fixture.orgId, space_id: fixture.publicSpaceId,
        user_id: fixture.ownerId, content: 'Status update' }).returning();
      return message!.id;
    };
    const oldMessage = await plain();
    const newMessage = await plain();
    const background = backgroundWork();
    const claimAndReconcile = async (): Promise<boolean> => {
      const job = await dequeueJob(QUEUE_NAMES.AGENT_JOBS, { orgId: fixture.orgId, jobName: 'native-mention-reconcile', lockedBy: 'speed-wake-mentions' });
      if (!job) return false;
      await reconcileNativeMentions(fixture.orgId, job.data.source);
      await completeJob(job.id, job.lockToken);
      return true;
    };
    /** Backlink-only edit: add a task reference to a plain message; time until the backlink exists. */
    const measure = async (messageId: string, start: () => Promise<() => Promise<void>>) => {
      await observer.query(`DELETE FROM job_queue WHERE org_id = $1 AND name = 'native-mention-reconcile'`, [fixture.orgId]);
      const count = await backlinks();
      const stop = await start();
      try {
        await delay(300);
        const seen = allNotices.length;
        const editedAt = performance.now();
        await db.update(messages).set({ content: 'Status update ' + nativeMentionToken(taskRef) }).where(eq(messages.id, messageId));
        const { rows } = await observer.query(
          `SELECT count(*)::int AS n FROM job_queue WHERE org_id = $1 AND name = 'native-mention-reconcile' AND data->'source'->>'id' = $2`,
          [fixture.orgId, messageId]);
        assert.equal(rows[0].n, 1, 'the trigger enqueued one reconciliation');
        let reconciledAt = 0;
        const end = performance.now() + 13_000;
        while (performance.now() < end) {
          if (await backlinks() === count + 1) { reconciledAt = performance.now(); break; }
          await delay(25);
        }
        assert.ok(reconciledAt > 0, 'reconciled');
        await settleNotices();
        assert.ok(!allNotices.slice(seen).some((n) => n.queue === QUEUE_NAMES.AGENT_JOBS), 'the trigger sends no notice');
        return reconciledAt - editedAt;
      } finally {
        await stop();
      }
    };
    const oldMs = await measure(oldMessage, async () => {
      const timer = setInterval(() => background.run(claimAndReconcile), 1_000);
      return async () => { clearInterval(timer); await background.drain(); };
    });
    const newMs = await measure(newMessage, async () => {
      const waker = new QueueWaker({ queues: [QUEUE_NAMES.AGENT_JOBS], connect: connectQueueWakeListener,
        poll: () => background.run(claimAndReconcile), fallbackMs: QUEUE_WAKE_DEFAULT_FALLBACK_MS, disconnectedPollMs: 1_000 });
      waker.start();
      await eventually(() => waker.state === 'listening', 'listening');
      return async () => { await waker.stop(); await background.drain(); };
    });
    console.log(`[speed-queue-wake] native mention reconciliation after a backlink-only edit: old 1 s loop ${oldMs.toFixed(0)} ms, new fallback ${newMs.toFixed(0)} ms`);
    assert.ok(oldMs <= 1_500, `old loop ${oldMs} ms`);
    assert.ok(newMs <= QUEUE_WAKE_DEFAULT_FALLBACK_MS + 500, `new ${newMs} ms: within the 10 s fallback`);
  } finally {
    await cleanupNativeMentionFixture(fixture);
  }
});

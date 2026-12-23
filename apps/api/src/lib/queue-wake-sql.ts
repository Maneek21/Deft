// The sending side of the job queue wake-up (queue-wake.ts). Every writer
// that makes a job pending sends the notice in the same statement or the
// same transaction as its write. PostgreSQL delivers a notice only when its
// transaction commits, and drops it on rollback: a worker is never woken for
// a row it cannot see yet, and never for a row that was not written.
import { sql, type SQL } from 'drizzle-orm';
import { jobQueue } from '@deft/db/schema';
import { QUEUE_WAKE_CHANNEL } from './queue-wake.js';

/**
 * `pg_notify(channel, '<queue>:<epoch ms>')` as a boolean (always true, safe
 * in a SELECT list and inside CASE). The moment is absolute on the database
 * clock, so a notice delivered late (a long transaction) still tells the
 * worker the job is already due. `at` is a timestamp column (or a
 * `::timestamp` value), read with `::timestamptz` exactly as the claim
 * query's `run_at <= now()` reads it. A run time already due in the writing
 * statement (at or before its now()) is marked `!`: due on receipt, whatever
 * the worker's measured clock offset. A notice only ever brings the worker's
 * next check earlier; the database alone decides what a poll claims.
 */
export function queueWakeNotify(queue: SQL, at: SQL): SQL {
  return queueWakeSend(sql`${queue} || ':' || ceil(extract(epoch FROM (${at})::timestamptz) * 1000)::bigint::text || CASE WHEN (${at})::timestamptz <= now() THEN '!' ELSE '' END`);
}

/**
 * `pg_notify` of a payload, as a boolean that is always true. NOTIFY refuses
 * a payload of 8000 bytes or more (an error would undo the writer's
 * transaction): such a notice is not sent, and the worker's fallback poll
 * claims the job. The real queues' largest payload is under 100 bytes.
 */
function queueWakeSend(payload: SQL): SQL {
  return sql`(CASE WHEN octet_length(${payload}) < 8000 THEN pg_notify(${QUEUE_WAKE_CHANNEL}, ${payload}) IS NOT NULL ELSE true END)`;
}

/**
 * For a reply that stops running (completed, retried, deferred; `row`: id,
 * queue, name, org_id): when another reply of the same workspace is due and
 * waiting in the settling statement's snapshot, it may run now, so send a
 * due-now notice (`<queue>:<ms>!`). Whether it really may is the claim's to
 * decide: replies ending and claims under way do not see each other here, so
 * a count of running replies could say no when the answer is yes. Nothing
 * when none waits, and nothing for any other job. Inside the settling
 * statement: no extra statement. A waiter the statement cannot see (committed
 * after its snapshot) is claimed by the poll at the holder's lease end, which
 * the queue's empty claims report (queues.ts dequeueJob), or at the latest by
 * the fixed fallback.
 */
export function queueWakeReplyRelease(row: SQL): SQL {
  return sql`CASE WHEN ${row}.name = 'agent-reply' THEN coalesce((
    SELECT ${queueWakeNotify(sql`${row}.queue`, sql`now()`)}
    WHERE EXISTS (
      SELECT 1 FROM job_queue waiting
      WHERE waiting.status = 'pending' AND waiting.queue = ${row}.queue AND waiting.name = 'agent-reply'
        AND waiting.id <> ${row}.id AND waiting.run_at <= now()
        AND waiting.org_id = ${row}.org_id
    )), true) END`;
}

/**
 * The same for a task's status change that has ended (completed, or failed
 * for good; `row`: id, queue, name, org_id, data): the task's next change is
 * claimable only now, so when one is due, send a due-now notice.
 */
export function queueWakeNextTaskChange(row: SQL): SQL {
  return sql`CASE WHEN ${row}.name = 'task-status-effects' THEN coalesce((
    SELECT ${queueWakeNotify(sql`${row}.queue`, sql`now()`)}
    WHERE EXISTS (
      SELECT 1 FROM job_queue waiting
      WHERE waiting.status = 'pending' AND waiting.queue = ${row}.queue AND waiting.name = 'task-status-effects'
        AND waiting.id <> ${row}.id AND waiting.run_at <= now()
        AND waiting.org_id = ${row}.org_id AND waiting.data->>'task_id' = ${row}.data->>'task_id'
    )), true) END`;
}

/**
 * For a Drizzle `insert(jobQueue)` or `update(jobQueue)`: a RETURNING column
 * that sends the written row's wake notice inside the write statement itself
 * (no extra statement; only rows really written send one).
 */
export function queueWakeReturning(): SQL<boolean> {
  return sql<boolean>`${queueWakeNotify(sql`${jobQueue.queue}`, sql`${jobQueue.run_at}`)}`;
}

export type QueueWakeExecutor = { execute(query: SQL): Promise<unknown> };

/**
 * For a writer that cannot carry the notice in its own statement: one extra
 * statement inside the writer's own transaction (never on its own, so the
 * notice still waits for the commit). Prefer queueWakeReturning().
 */
export async function notifyQueueWake(executor: QueueWakeExecutor, queue: string, runAt: Date | SQL): Promise<void> {
  // job_queue.run_at is a timestamp without time zone, and Drizzle stores a
  // Date as its UTC wall time. Cast the same way, so the moment is read
  // exactly as the claim query reads the column.
  const at = runAt instanceof Date ? sql`${runAt.toISOString()}::timestamp` : runAt;
  await executor.execute(sql`SELECT ${queueWakeNotify(sql`${queue}::text`, at)}`);
}

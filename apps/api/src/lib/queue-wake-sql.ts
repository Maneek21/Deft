// The sending side of the job queue wake-up (queue-wake.ts). Every writer
// that makes a job pending sends the notice in the same statement or the
// same transaction as its write. PostgreSQL delivers a notice only when its
// transaction commits, and drops it on rollback: a worker is never woken for
// a row it cannot see yet, and never for a row that was not written.
import { sql, type SQL } from 'drizzle-orm';
import { QUEUE_WAKE_CHANNEL } from './queue-wake.js';

/**
 * `pg_notify(channel, '<queue>:<ms until run_at>')` for one row, as a boolean. The delay is
 * measured against clock_timestamp() at the write, and the worker starts its
 * timer when the notice arrives (after commit), so the timer never fires
 * before the row is due, whatever the two machines' clocks say.
 */
export function queueWakeNotify(queue: SQL, runAt: SQL): SQL {
  // pg_notify returns void; `IS NOT NULL` makes the column a plain boolean
  // (always true) that is safe in a SELECT list and inside CASE.
  return sql`(pg_notify(${QUEUE_WAKE_CHANNEL}, ${queue} || ':' || GREATEST(0, ceil(extract(epoch FROM (${runAt} - clock_timestamp())) * 1000))::bigint::text) IS NOT NULL)`;
}

export type QueueWakeExecutor = { execute(query: SQL): Promise<unknown> };

/**
 * For a writer that inserts or re-arms a job through Drizzle's builder: one
 * extra statement inside the writer's own transaction (never on its own, so
 * the notice still waits for the commit).
 */
export async function notifyQueueWake(executor: QueueWakeExecutor, queue: string, runAt: Date | SQL): Promise<void> {
  // job_queue.run_at is a timestamp without time zone, and Drizzle stores a
  // Date as its UTC wall time. Cast the same way, so the delay is computed
  // exactly as the claim query's `run_at <= now()` reads the column.
  const at = runAt instanceof Date ? sql`${runAt.toISOString()}::timestamp` : runAt;
  await executor.execute(sql`SELECT ${queueWakeNotify(sql`${queue}::text`, at)}`);
}

// The sending side of the job queue wake-up (queue-wake.ts). Every writer
// that makes a job pending sends the notice in the same statement or the
// same transaction as its write. PostgreSQL delivers a notice only when its
// transaction commits, and drops it on rollback: a worker is never woken for
// a row it cannot see yet, and never for a row that was not written.
import { sql, type SQL } from 'drizzle-orm';
import { QUEUE_WAKE_CHANNEL } from './queue-wake.js';

/**
 * `pg_notify(channel, '<queue>:<epoch ms>')` as a boolean (always true, safe
 * in a SELECT list and inside CASE). The moment is absolute on the database
 * clock, so a notice delivered late (a long transaction) still tells the
 * worker the job is already due. `at` is a timestamp column (or a
 * `::timestamp` value), read with `::timestamptz` exactly as the claim
 * query's `run_at <= now()` reads it.
 */
export function queueWakeNotify(queue: SQL, at: SQL): SQL {
  return sql`(pg_notify(${QUEUE_WAKE_CHANNEL}, ${queue} || ':' || ceil(extract(epoch FROM (${at})::timestamptz) * 1000)::bigint::text) IS NOT NULL)`;
}

/**
 * For a just-written row (`row` names a CTE of RETURNING columns: id, queue,
 * name, status, org_id, data): when it is a pending reply whose space is held
 * by another running reply with a live lease, the claim query skips it until
 * that lease ends without any row changing. Send the holder's lease expiry
 * too, so the worker polls when it ends. The row itself is excluded: in a
 * retry or deferral the statement's snapshot still shows it running. A
 * scalar column: adds no result rows, and for any other job the outer-row
 * condition stops it before any scan. This covers holders whose own claim
 * notice the worker missed (claimed while its listener was reconnecting).
 */
export function queueWakeHolderLease(row: SQL): SQL {
  return sql`(SELECT bool_and(${queueWakeNotify(sql`holder.queue`, sql`holder.lock_expires_at`)})
    FROM job_queue holder
    WHERE ${row}.name = 'agent-reply' AND ${row}.status = 'pending'
      AND holder.status = 'running' AND holder.queue = ${row}.queue AND holder.name = 'agent-reply'
      AND holder.id <> ${row}.id
      AND holder.org_id = ${row}.org_id AND holder.data->>'spaceId' = ${row}.data->>'spaceId'
      AND holder.lock_expires_at > now())`;
}

/**
 * For a claimed or renewed lease (`row`: queue, name, lock_expires_at): a
 * reply always sends its lease end, whether or not a reply of its space is
 * seen waiting. A waiter still uncommitted when the claim or renewal runs is
 * invisible to it, and the claim or renewal is invisible to that waiter's
 * enqueue; only an unconditional notice covers both orders. Nothing for any
 * other job. Cost: while a reply runs, one claim poll per renewal (at the
 * lease end it replaced); idle claims and renewals of other jobs send nothing.
 */
export function queueWakeReplyLease(row: SQL): SQL {
  return sql`CASE WHEN ${row}.name = 'agent-reply' THEN ${queueWakeNotify(sql`${row}.queue`, sql`${row}.lock_expires_at`)} END`;
}

export type QueueWakeExecutor = { execute(query: SQL): Promise<unknown> };

/**
 * For a writer that inserts or re-arms a job through Drizzle's builder: one
 * extra statement inside the writer's own transaction (never on its own, so
 * the notice still waits for the commit).
 */
export async function notifyQueueWake(executor: QueueWakeExecutor, queue: string, runAt: Date | SQL): Promise<void> {
  // job_queue.run_at is a timestamp without time zone, and Drizzle stores a
  // Date as its UTC wall time. Cast the same way, so the moment is read
  // exactly as the claim query reads the column.
  const at = runAt instanceof Date ? sql`${runAt.toISOString()}::timestamp` : runAt;
  await executor.execute(sql`SELECT ${queueWakeNotify(sql`${queue}::text`, at)}`);
}

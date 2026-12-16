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
 * the worker's measured clock offset. A reply's own lease end names its job
 * (`@<id>`), so the worker replaces it on renewal and drops it on release; a
 * waiter's view of a holder's lease is a hint (`~<id>`).
 */
export function queueWakeNotify(queue: SQL, at: SQL, leaseId?: SQL, marker: '@' | '~' = '@'): SQL {
  // A job id the worker cannot read (longer than 64 characters, or other
  // characters) is sent without it: a plain moment, an advisory check.
  const tail = leaseId
    ? sql` || CASE WHEN ${leaseId} ~ '^[A-Za-z0-9-]{1,64}$' THEN ${sql.raw(`'${marker}'`)} || ${leaseId} ELSE '' END`
    : sql` || CASE WHEN (${at})::timestamptz <= now() THEN '!' ELSE '' END`;
  return queueWakeSend(sql`${queue} || ':' || ceil(extract(epoch FROM (${at})::timestamptz) * 1000)::bigint::text${tail}`);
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
 * For a just-written row (`row` names a CTE of RETURNING columns: id, queue,
 * name, status, org_id, data): when it is a pending reply whose space is held
 * by another running reply with a live lease, the claim query skips it until
 * that lease ends without any row changing. Send the holder's lease expiry
 * too, as a hint naming the holder (`~<id>`), so the worker polls when it
 * ends, or when the holder's release arrives (a reply is known to wait). A
 * hint is the waiter's snapshot: the worker never lets it shorten a newer
 * end or revive a released holder. The row itself is excluded: in a retry or deferral the statement's snapshot still shows it
 * running. A scalar column: adds no result rows, and for any other job the
 * outer-row condition stops it before any scan. This covers holders whose own
 * claim notice the worker missed (claimed while its listener reconnected).
 */
export function queueWakeHolderLease(row: SQL): SQL {
  return sql`(SELECT bool_and(${queueWakeNotify(sql`holder.queue`, sql`holder.lock_expires_at`, sql`holder.id`, '~')})
    FROM job_queue holder
    WHERE ${row}.name = 'agent-reply' AND ${row}.status = 'pending'
      AND holder.status = 'running' AND holder.queue = ${row}.queue AND holder.name = 'agent-reply'
      AND holder.id <> ${row}.id
      AND holder.org_id = ${row}.org_id AND holder.data->>'spaceId' = ${row}.data->>'spaceId'
      AND holder.lock_expires_at > now())`;
}

/**
 * For a claimed or renewed lease (`row`: id, queue, name, lock_expires_at): a
 * reply always sends its lease end, whether or not a reply of its space is
 * seen waiting. A waiter still uncommitted when the claim or renewal runs is
 * invisible to it, and the claim or renewal is invisible to that waiter's
 * enqueue; only an unconditional notice covers both orders. The notice names
 * the job: a renewal replaces the end it moved and a release
 * (queueWakeReplyRelease) cancels it, so a reply that finishes normally costs
 * no poll at its lease end. Nothing for any other job.
 */
export function queueWakeReplyLease(row: SQL): SQL {
  return sql`CASE WHEN ${row}.name = 'agent-reply' THEN ${queueWakeNotify(sql`${row}.queue`, sql`${row}.lock_expires_at`, sql`${row}.id`)} END`;
}

/**
 * For a reply that stops running (completed, retried, deferred; `row`: id,
 * queue, name, org_id, data): one notice that releases its lease end
 * (`<queue>:0@<id>`) and, when a reply of the same space is due and waiting
 * in the statement's snapshot, also says so (`<queue>:0!@<id>`: poll now,
 * the space is free), so the worker polls once, not twice. Inside the
 * settling statement: no extra statement. A waiter that commits after this
 * statement's snapshot is woken by the worker (its hint marked this holder)
 * or, at the latest, by the fallback poll. Nothing for any other job.
 */
export function queueWakeReplyRelease(row: SQL): SQL {
  const waiting = sql`EXISTS (
        SELECT 1 FROM job_queue waiting
        WHERE waiting.status = 'pending' AND waiting.queue = ${row}.queue AND waiting.name = 'agent-reply'
          AND waiting.id <> ${row}.id AND waiting.run_at <= now()
          AND waiting.org_id = ${row}.org_id AND waiting.data->>'spaceId' = ${row}.data->>'spaceId'
      )`;
  return sql`CASE WHEN ${row}.name = 'agent-reply' THEN
    CASE WHEN ${row}.id ~ '^[A-Za-z0-9-]{1,64}$'
      THEN ${queueWakeSend(sql`${row}.queue || ':0' || CASE WHEN ${waiting} THEN '!' ELSE '' END || '@' || ${row}.id`)}
      ELSE coalesce((SELECT ${queueWakeNotify(sql`${row}.queue`, sql`now()`)} WHERE ${waiting}), true)
    END
  END`;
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

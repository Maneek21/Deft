// Durable PostgreSQL job queue. Delivery is at-least-once: handlers that
// perform side effects must be idempotent, because a worker can lose its lease
// after the side effect commits but before it settles the queue row.
import { sql, type SQL } from 'drizzle-orm';
import { db } from './db.js';
import { OBSERVE_CHAT_MESSAGE_JOB, markObservationFailedFromJobData } from './chat-observation.js';
import { agentReplySameTurnSql, workspacesAtReplyLimitSql } from './agent-reply-limit.js';
import { queueWakeNextTaskChange, queueWakeNotify, queueWakeReplyRelease } from './queue-wake-sql.js';
import { reportQueueNext } from './queue-wake.js';
import { logJobName } from './log-metadata.js';

export const QUEUE_NAMES = {
  AGENT_JOBS: 'agent-jobs',
  SCHEDULED_JOBS: 'scheduled-jobs',
  /** What follows a task's status change (lib/task-status-effects.ts). */
  TASK_EFFECTS: 'task-effects',
  /** Messages of task rules to a web address (lib/task-rule-web-sends.ts). */
  WEB_SENDS: 'web-sends',
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

export type QueueExecutor = {
  execute: typeof db.execute;
};

export type EnqueueOptions = {
  delay?: number;
  maxAttempts?: number;
  orgId?: string | null;
  dedupeKey?: string | null;
  /** Use a Drizzle transaction to atomically commit domain state + its job. */
  executor?: QueueExecutor;
};

export type DequeuedJob = {
  id: string;
  name: string;
  data: Record<string, any>;
  attempts: number;
  /** The queue row's org (null for org-less jobs). */
  orgId?: string | null;
  cronKey: string | null;
  lockedBy: string;
  lockToken: string;
  lockExpiresAt: Date;
};

export type DequeueOptions = {
  lockedBy?: string;
  leaseMs?: number;
  orgId?: string;
  jobName?: string;
  /** Leaves this kind of job where it is, untouched. */
  exceptJobName?: string;
  dataMatch?: Readonly<{ key: string; value: string }>;
};

export type FailJobOptions = {
  /** Terminal failures are never retried, regardless of max_attempts. */
  terminal?: boolean;
};

/** A handler can request a fenced pause without consuming its retry budget.
 * This is reserved for operational gates where retrying immediately cannot
 * make progress but the durable occurrence must remain resumable. */
export class RetryLaterJobError extends Error {
  constructor(
    message: string,
    readonly delayMs: number,
  ) {
    super(message);
    this.name = 'RetryLaterJobError';
  }
}

const DEFAULT_LEASE_MS = 60_000;
const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_WORKER_ID = `deft:${process.pid}:${crypto.randomUUID()}`;

function resultRows(result: unknown): Array<Record<string, any>> {
  return ((result as { rows?: Array<Record<string, any>> }).rows ??
    (Array.isArray(result) ? result : [])) as Array<Record<string, any>>;
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) && value! > 0
    ? Math.max(1, Math.floor(value!))
    : fallback;
}

function inferOrgId(data: Record<string, unknown>, explicit: string | null | undefined): string | null {
  if (explicit !== undefined) return explicit;
  if (typeof data.orgId === 'string' && data.orgId) return data.orgId;
  if (typeof data.org_id === 'string' && data.org_id) return data.org_id;
  return null;
}

/** What tells a person of a message: claimed before the periodic and AI jobs of the scheduled queue. */
const ALERT_JOB_NAMES: readonly string[] = ['message-alerts', 'notification-attention-sync', 'attention-delivery'];

export function jobPriorityRank(queueName: QueueName | string, jobName: string): number {
  if (queueName === QUEUE_NAMES.SCHEDULED_JOBS && ALERT_JOB_NAMES.includes(jobName)) return 2;
  if (queueName !== QUEUE_NAMES.AGENT_JOBS) return 3;
  if (['agent-reply', 'agent-employee-message', 'agent-employee-task'].includes(jobName)) return 0;
  if (['employee-trigger', 'agent-employee-trigger', 'plan-executor'].includes(jobName)) return 1;
  if (jobName === OBSERVE_CHAT_MESSAGE_JOB) return 5;
  return 3;
}

/**
 * Enqueue a job. Existing callers can omit opts; producers that need durable
 * idempotency should provide a deterministic dedupeKey. A dedupe key remains
 * reserved until its terminal queue row is pruned by retention.
 */
export async function enqueue(
  queueName: QueueName,
  jobName: string,
  data: Record<string, unknown>,
  opts?: EnqueueOptions,
): Promise<void> {
  const executor = opts?.executor ?? db;
  const delay = Math.max(0, opts?.delay ?? 0);
  const maxAttempts = positiveInteger(opts?.maxAttempts, 3);
  const orgId = inferOrgId(data, opts?.orgId);
  const dedupeKey = opts?.dedupeKey?.trim() || null;

  // A bare ON CONFLICT handles both the tenant-aware dedupe constraint and any
  // future producer-specific uniqueness without requiring executor metadata.
  // The wake notice rides in the same statement: sent only for a row really
  // inserted, delivered only when it commits (queue-wake-sql.ts).
  await executor.execute(sql`
    WITH queued AS (
    INSERT INTO job_queue (
      id, org_id, queue, name, data, status, max_attempts, run_at, dedupe_key
    ) VALUES (
      ${crypto.randomUUID()},
      ${orgId},
      ${queueName},
      ${jobName},
      ${JSON.stringify(data)}::jsonb,
      'pending',
      ${maxAttempts},
      now() + (${delay} * interval '1 millisecond'),
      ${dedupeKey}
    )
    ON CONFLICT DO NOTHING
    RETURNING queue, run_at
    )
    SELECT ${queueWakeNotify(sql`queued.queue`, sql`queued.run_at`)} AS woke FROM queued
  `);
}

/** Enqueue one deduplicated delivery, or re-arm that exact delivery after its
 * queue-level retries terminal-failed before the domain operation advanced.
 * Domain state remains the authority for whether the caller invokes this. */
export async function enqueueOrRearmFailed(
  queueName: QueueName,
  jobName: string,
  data: Record<string, unknown>,
  opts: EnqueueOptions & Readonly<{ dedupeKey: string }>,
): Promise<'active' | 'rearmed'> {
  const dedupeKey = opts.dedupeKey.trim();
  if (!dedupeKey) throw new Error('Recoverable delivery requires a dedupe key');
  const executor = opts.executor ?? db;
  const orgId = inferOrgId(data, opts.orgId);
  const delay = Math.max(0, opts.delay ?? 0);
  const maxAttempts = positiveInteger(opts.maxAttempts, 3);
  await enqueue(queueName, jobName, data, { ...opts, dedupeKey, executor });
  const rearmed = await executor.execute(sql`
    WITH rearmed AS (
    UPDATE job_queue
    SET status = 'pending',
        data = ${JSON.stringify(data)}::jsonb,
        attempts = 0,
        max_attempts = ${maxAttempts},
        run_at = now() + (${delay} * interval '1 millisecond'),
        started_at = NULL,
        completed_at = NULL,
        error = NULL,
        locked_by = NULL,
        lock_token = NULL,
        lock_expires_at = NULL
    WHERE org_id IS NOT DISTINCT FROM ${orgId}
      AND queue = ${queueName}
      AND name = ${jobName}
      AND dedupe_key = ${dedupeKey}
      AND status = 'failed'
    RETURNING id, queue, run_at
    )
    SELECT rearmed.id, ${queueWakeNotify(sql`rearmed.queue`, sql`rearmed.run_at`)} AS woke FROM rearmed
  `);
  return resultRows(rearmed).length === 1 ? 'rearmed' : 'active';
}

/** Atomically claim the next due job and establish a renewable ownership lease. */
export async function dequeueJob(
  queueName: QueueName,
  opts?: DequeueOptions,
): Promise<DequeuedJob | null> {
  const lockedBy = opts?.lockedBy?.trim() || DEFAULT_WORKER_ID;
  const lockToken = crypto.randomUUID();
  const leaseMs = positiveInteger(opts?.leaseMs, DEFAULT_LEASE_MS);
  const orgId = opts?.orgId;
  const jobName = opts?.jobName;
  const exceptJobName = opts?.exceptJobName;
  const dataKey = opts?.dataMatch?.key;
  const dataValue = opts?.dataMatch?.value;
  // Wrapped in a CTE so a claim that finds nothing also reports, from the
  // same statement, when this queue next needs a look (queue-wake.ts): the
  // nearest future run time, or the nearest live lease end (a reply waiting
  // for another is claimable then), at most 10 s ahead. Strictly future
  // moments only, so a stale lease or a due job that stays blocked never
  // asks for an immediate poll. Both reads are served by job_queue_poll_idx
  // (status, queue, run_at) and job_queue_lease_idx (status,
  // lock_expires_at). A claim that finds a job returns it exactly as before.
  // The statement's own send and receive times bound the database clock it
  // read, so the waker's clock offset never depends on when it handles this.
  const sentAt = performance.now();
  const result = await db.execute(sql`
    WITH full_workspaces AS MATERIALIZED (${workspacesAtReplyLimitSql(QUEUE_NAMES.AGENT_JOBS)}
    ), claimed AS (
    UPDATE job_queue
    SET status = 'running',
        started_at = now(),
        completed_at = NULL,
        error = NULL,
        attempts = attempts + 1,
        locked_by = ${lockedBy},
        lock_token = ${lockToken},
        lock_expires_at = now() + (${leaseMs} * interval '1 millisecond')
    WHERE id = (
      SELECT id FROM job_queue candidate
      WHERE status = 'pending'
        AND queue = ${queueName}
        AND run_at <= now()
        AND (${orgId ?? null}::text IS NULL OR org_id = ${orgId ?? null})
        AND (${jobName ?? null}::text IS NULL OR name = ${jobName ?? null})
        AND (${exceptJobName ?? null}::text IS NULL OR name <> ${exceptJobName ?? null})
        AND (${dataKey ?? null}::text IS NULL OR data->>${dataKey ?? null} = ${dataValue ?? null})
        -- One assistant reply per thread at a time, and one per space for
        -- messages outside a thread: skip an agent-reply while another of its
        -- own thread (agentReplySameTurnSql) holds a live lease, or is older
        -- and due. An expired lease never blocks, so a stuck job cannot hold
        -- a thread; cleanupStaleJobs returns it to pending in its turn.
        -- Cost: evaluated only for due agent-reply candidates; the inner scan
        -- is restricted to running/pending rows of this queue, which the
        -- job_queue_poll_idx (status, queue, run_at) index serves, and that
        -- set is small (live replies only). The ids inside data are not
        -- indexed, so thousands of live replies would make this a scan of
        -- them; no index is added for now.
        -- Assumes a single API process claiming jobs. Two replies can still
        -- overlap when more than one process claims, or when a handler keeps
        -- running after its job timeout (120s default) settled the row.
        -- Disabled/invalid general timeouts fall back to 120s for agent-reply,
        -- so a hung occurrence cannot renew its hold indefinitely.
        -- One workspace runs at most AGENT_REPLIES_PER_WORKSPACE at once (the
        -- same single process assumed). The full ones are worked out once per
        -- claim and tested first, so their waiting replies cost no inner scan.
        AND (
          candidate.name <> 'agent-reply'
          OR candidate.queue <> ${QUEUE_NAMES.AGENT_JOBS}
          OR (
            (candidate.org_id IS NULL OR candidate.org_id NOT IN (SELECT org_id FROM full_workspaces))
            AND NOT EXISTS (
              SELECT 1 FROM job_queue other
              WHERE other.status IN ('running', 'pending')
                AND other.queue = ${QUEUE_NAMES.AGENT_JOBS}
                AND other.name = 'agent-reply'
                AND other.id <> candidate.id
                AND other.org_id = candidate.org_id
                AND ${agentReplySameTurnSql(sql`other.data`, sql`candidate.data`)}
                AND (
                  (other.status = 'running' AND other.lock_expires_at > now())
                  OR (other.status = 'pending' AND other.run_at <= now()
                    AND (other.created_at, other.id) < (candidate.created_at, candidate.id))
                )
            )
          )
        )
        -- One task's status changes are told in the order they were made:
        -- skip a change while an earlier one of the same org and task is
        -- pending (due or not) or running (lease live or not). One that
        -- failed for good no longer holds up the next. Same cost and index
        -- as the reply check above.
        AND (
          candidate.name <> 'task-status-effects'
          OR candidate.queue <> ${QUEUE_NAMES.TASK_EFFECTS}
          OR NOT EXISTS (
            SELECT 1 FROM job_queue earlier
            WHERE earlier.status IN ('running', 'pending')
              AND earlier.queue = ${QUEUE_NAMES.TASK_EFFECTS}
              AND earlier.name = 'task-status-effects'
              AND earlier.org_id = candidate.org_id
              AND earlier.data->>'task_id' = candidate.data->>'task_id'
              AND (earlier.created_at, earlier.id) < (candidate.created_at, candidate.id)
          )
        )
      ORDER BY
        CASE
          WHEN queue = ${QUEUE_NAMES.AGENT_JOBS} AND name IN ('agent-reply', 'agent-employee-message', 'agent-employee-task') THEN 0
          WHEN queue = ${QUEUE_NAMES.AGENT_JOBS} AND name IN ('employee-trigger', 'agent-employee-trigger', 'plan-executor') THEN 1
          WHEN queue = ${QUEUE_NAMES.SCHEDULED_JOBS} AND name IN (${sql.join(ALERT_JOB_NAMES.map((name) => sql`${name}`), sql`, `)}) THEN 2
          WHEN queue = ${QUEUE_NAMES.AGENT_JOBS} AND name = ${OBSERVE_CHAT_MESSAGE_JOB} THEN 5
          ELSE 3
        END,
        created_at ASC
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    )
    RETURNING id, org_id, queue, name, data, attempts, cron_key, locked_by, lock_token, lock_expires_at
    )
    SELECT claimed.id, claimed.org_id, claimed.name, claimed.data, claimed.attempts, claimed.cron_key,
      claimed.locked_by, claimed.lock_token, claimed.lock_expires_at,
      CASE WHEN claimed.id IS NULL THEN floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint END AS db_now_ms,
      CASE WHEN claimed.id IS NULL THEN ceil(extract(epoch FROM LEAST(
        (SELECT min(run_at)::timestamptz FROM job_queue
          WHERE status = 'pending' AND queue = ${queueName} AND run_at > now()),
        (SELECT min(lock_expires_at)::timestamptz FROM job_queue
          WHERE status = 'running' AND queue = ${queueName} AND lock_expires_at > now()),
        now() + interval '10 seconds'
      )) * 1000)::bigint END AS next_ms
    FROM (SELECT 1) AS one LEFT JOIN claimed ON true
  `);
  const receivedAt = performance.now();

  const row = resultRows(result)[0];
  if (!row || row.id === null || row.id === undefined) {
    if (row && row.db_now_ms !== null && row.db_now_ms !== undefined) {
      reportQueueNext(queueName, row.next_ms === null || row.next_ms === undefined ? null : Number(row.next_ms), Number(row.db_now_ms),
        { sentAt, receivedAt });
    }
    return null;
  }

  return {
    id: String(row.id),
    name: String(row.name),
    data: typeof row.data === 'string' ? JSON.parse(row.data) : row.data,
    attempts: Number(row.attempts),
    orgId: typeof row.org_id === 'string' ? row.org_id : null,
    cronKey: typeof row.cron_key === 'string' ? row.cron_key : null,
    lockedBy: String(row.locked_by),
    lockToken: String(row.lock_token),
    lockExpiresAt: row.lock_expires_at instanceof Date
      ? row.lock_expires_at
      : new Date(String(row.lock_expires_at)),
  };
}

/**
 * Which of these queues have a due job, in one read: the worker's fallback
 * poll, which then claims only from those (queue-wake.ts QueueFallbackLook).
 * Due is exactly what the claim in dequeueJob calls due. A queue with nothing
 * due reports its next moment here, as its empty claim would.
 */
export async function queuesWithDueJobs(queueNames: readonly QueueName[]): Promise<QueueName[]> {
  if (queueNames.length === 0) return [];
  const sentAt = performance.now();
  const result = await db.execute(sql`
    SELECT asked.queue,
      EXISTS (SELECT 1 FROM job_queue
        WHERE status = 'pending' AND queue = asked.queue AND run_at <= now()) AS due,
      floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS db_now_ms,
      ceil(extract(epoch FROM LEAST(
        (SELECT min(run_at)::timestamptz FROM job_queue
          WHERE status = 'pending' AND queue = asked.queue AND run_at > now()),
        (SELECT min(lock_expires_at)::timestamptz FROM job_queue
          WHERE status = 'running' AND queue = asked.queue AND lock_expires_at > now()),
        now() + interval '10 seconds'
      )) * 1000)::bigint AS next_ms
    FROM (VALUES ${sql.join(queueNames.map((name) => sql`(${name}::text)`), sql`, `)}) AS asked(queue)
  `);
  const receivedAt = performance.now();
  const due: QueueName[] = [];
  for (const row of resultRows(result)) {
    if (row.due === true) due.push(row.queue as QueueName);
    else reportQueueNext(String(row.queue), Number(row.next_ms), Number(row.db_now_ms), { sentAt, receivedAt });
  }
  return due;
}

/** Extend a live lease. An expired lease cannot be resurrected by its old owner. */
export async function renewJobLease(
  jobId: string,
  lockToken: string,
  leaseMs = DEFAULT_LEASE_MS,
): Promise<boolean> {
  const normalizedLeaseMs = positiveInteger(leaseMs, DEFAULT_LEASE_MS);
  const result = await db.execute(sql`
    UPDATE job_queue
    SET lock_expires_at = now() + (${normalizedLeaseMs} * interval '1 millisecond')
    WHERE id = ${jobId}
      AND status = 'running'
      AND lock_token = ${lockToken}
      AND lock_expires_at > now()
    RETURNING id
  `);
  return resultRows(result).length === 1;
}

/** Settle a job only if this worker still owns its current claim token. */
export async function completeJob(
  jobId: string,
  lockToken: string,
  opts?: { executor?: QueueExecutor },
): Promise<boolean> {
  // A finished reply wakes a due reply that waited for it
  // (queue-wake-sql.ts); nothing for any other job.
  const executor = opts?.executor ?? db;
  const result = await executor.execute(sql`
    WITH settled AS (
    UPDATE job_queue
    SET status = 'completed',
        completed_at = now(),
        error = NULL,
        locked_by = NULL,
        lock_token = NULL,
        lock_expires_at = NULL
    WHERE id = ${jobId}
      AND status = 'running'
      AND lock_token = ${lockToken}
      AND lock_expires_at > now()
    RETURNING id, queue, name, org_id, data
    )
    SELECT settled.id, ${queueWakeReplyRelease(sql`settled`)} AS released,
      ${queueWakeNextTaskChange(sql`settled`)} AS next_change
    FROM settled
  `);
  return resultRows(result).length === 1;
}

/**
 * Fail a claimed job. Retry state and exponential backoff are decided in the
 * same token-guarded UPDATE, so an expired owner cannot overwrite a reclaim.
 */
export async function failJob(
  jobId: string,
  lockToken: string,
  error: string,
  opts?: FailJobOptions,
): Promise<boolean> {
  const terminal = opts?.terminal === true;
  // A retry wakes the worker at its backoff run time (queue-wake-sql.ts).
  const result = await db.execute(sql`
    WITH settled AS (
    UPDATE job_queue
    SET status = CASE
          WHEN ${terminal} OR attempts >= max_attempts THEN 'failed'
          ELSE 'pending'
        END,
        run_at = CASE
          WHEN ${terminal} OR attempts >= max_attempts THEN run_at
          ELSE now() + (
            LEAST(1000 * power(2, GREATEST(attempts - 1, 0)), 60000)
            * interval '1 millisecond'
          )
        END,
        started_at = CASE
          WHEN ${terminal} OR attempts >= max_attempts THEN started_at
          ELSE NULL
        END,
        completed_at = CASE
          WHEN ${terminal} OR attempts >= max_attempts THEN now()
          ELSE NULL
        END,
        error = ${error},
        locked_by = NULL,
        lock_token = NULL,
        lock_expires_at = NULL
    WHERE id = ${jobId}
      AND status = 'running'
      AND lock_token = ${lockToken}
      AND lock_expires_at > now()
    RETURNING id, name, data, status, queue, run_at, org_id
    )
    SELECT settled.name, settled.data, settled.status, settled.org_id,
      CASE WHEN settled.status = 'pending'
        THEN ${queueWakeNotify(sql`settled.queue`, sql`settled.run_at`)} END AS woke,
      ${queueWakeReplyRelease(sql`settled`)} AS released,
      CASE WHEN settled.status = 'failed' THEN ${queueWakeNextTaskChange(sql`settled`)} END AS next_change
    FROM settled
  `);

  const row = resultRows(result)[0];
  if (!row) return false;
  if (row.name === OBSERVE_CHAT_MESSAGE_JOB) {
    await markObservationFailedFromJobData({
      data: typeof row.data === 'string' ? JSON.parse(row.data) : row.data,
      retrying: row.status === 'pending',
      error,
    });
  }
  if (row.status === 'failed') await noticeFailedWork(row);
  return true;
}

/**
 * Atomically claim up to `limit` due jobs in one statement for queues without
 * inter-row ordering or concurrency guards (e.g. scheduled-jobs, web-sends).
 * Reports the queue's next wake moment when nothing is due.
 */
export async function dequeueJobs(
  queueName: QueueName,
  limit: number,
  opts?: DequeueOptions,
): Promise<DequeuedJob[]> {
  const maxRows = Math.max(1, Math.min(100, Math.floor(limit)));
  if (maxRows === 1 || queueName === QUEUE_NAMES.AGENT_JOBS || queueName === QUEUE_NAMES.TASK_EFFECTS) {
    const single = await dequeueJob(queueName, opts);
    return single ? [single] : [];
  }
  const lockedBy = opts?.lockedBy?.trim() || DEFAULT_WORKER_ID;
  const leaseMs = positiveInteger(opts?.leaseMs, DEFAULT_LEASE_MS);
  const orgId = opts?.orgId;
  const jobName = opts?.jobName;
  const exceptJobName = opts?.exceptJobName;
  const dataKey = opts?.dataMatch?.key;
  const dataValue = opts?.dataMatch?.value;

  const result = await db.execute(sql`
    WITH picked AS (
      SELECT id, gen_random_uuid()::text AS lock_token
      FROM job_queue
      WHERE status = 'pending'
        AND queue = ${queueName}
        AND run_at <= now()
        AND (${orgId ?? null}::text IS NULL OR org_id = ${orgId ?? null})
        AND (${jobName ?? null}::text IS NULL OR name = ${jobName ?? null})
        AND (${exceptJobName ?? null}::text IS NULL OR name <> ${exceptJobName ?? null})
        AND (${dataKey ?? null}::text IS NULL OR data->>${dataKey ?? null} = ${dataValue ?? null})
      ORDER BY
        CASE
          WHEN queue = ${QUEUE_NAMES.SCHEDULED_JOBS} AND name IN (${sql.join(ALERT_JOB_NAMES.map((name) => sql`${name}`), sql`, `)}) THEN 2
          ELSE 3
        END,
        created_at ASC
      LIMIT ${maxRows}
      FOR UPDATE SKIP LOCKED
    ), claimed AS (
      UPDATE job_queue AS target
      SET status = 'running',
          started_at = now(),
          completed_at = NULL,
          error = NULL,
          attempts = target.attempts + 1,
          locked_by = ${lockedBy},
          lock_token = picked.lock_token,
          lock_expires_at = now() + (${leaseMs} * interval '1 millisecond')
      FROM picked
      WHERE target.id = picked.id
      RETURNING target.id, target.org_id, target.name, target.data, target.attempts,
        target.cron_key, target.locked_by, target.lock_token, target.lock_expires_at
    )
    SELECT id, org_id, name, data, attempts, cron_key, locked_by, lock_token, lock_expires_at
    FROM claimed
  `);
  const rows = resultRows(result);
  if (rows.length === 0) {
    await queuesWithDueJobs([queueName]);
    return [];
  }
  return rows.map((row) => ({
    id: String(row.id),
    name: String(row.name),
    data: typeof row.data === 'string' ? JSON.parse(row.data) : row.data,
    attempts: Number(row.attempts),
    orgId: typeof row.org_id === 'string' ? row.org_id : null,
    cronKey: typeof row.cron_key === 'string' ? row.cron_key : null,
    lockedBy: String(row.locked_by),
    lockToken: String(row.lock_token),
    lockExpiresAt: row.lock_expires_at instanceof Date
      ? row.lock_expires_at
      : new Date(String(row.lock_expires_at)),
  }));
}

/** Extend live leases for a batch of claimed jobs in one SQL round-trip. */
export async function renewJobLeases(
  jobs: ReadonlyArray<{ id: string; lockToken: string }>,
  leaseMs = DEFAULT_LEASE_MS,
): Promise<boolean[]> {
  if (jobs.length === 0) return [];
  if (jobs.length === 1) return [await renewJobLease(jobs[0]!.id, jobs[0]!.lockToken, leaseMs)];
  const normalizedLeaseMs = positiveInteger(leaseMs, DEFAULT_LEASE_MS);
  const ids = jobs.map((job) => job.id);
  const tokens = jobs.map((job) => job.lockToken);
  const result = await db.execute(sql`
    UPDATE job_queue AS target
    SET lock_expires_at = now() + (${normalizedLeaseMs} * interval '1 millisecond')
    FROM (
      SELECT unnest(ARRAY[${sql.join(ids.map((id) => sql`${id}`), sql`, `)}]::text[]) AS id,
             unnest(ARRAY[${sql.join(tokens.map((tok) => sql`${tok}`), sql`, `)}]::text[]) AS lock_token
    ) AS batch
    WHERE target.id = batch.id
      AND target.status = 'running'
      AND target.lock_token = batch.lock_token
      AND target.lock_expires_at > now()
    RETURNING target.id
  `);
  const renewed = new Set(resultRows(result).map((row) => String(row.id)));
  return jobs.map((job) => renewed.has(job.id));
}

/** Complete a batch of claimed jobs in one SQL round-trip. */
export async function completeJobs(
  jobs: ReadonlyArray<{ id: string; lockToken: string }>,
  opts?: { executor?: QueueExecutor },
): Promise<number> {
  if (jobs.length === 0) return 0;
  if (jobs.length === 1) return (await completeJob(jobs[0]!.id, jobs[0]!.lockToken, opts)) ? 1 : 0;
  const executor = opts?.executor ?? db;
  const ids = jobs.map((job) => job.id);
  const tokens = jobs.map((job) => job.lockToken);
  const result = await executor.execute(sql`
    WITH settled AS (
      UPDATE job_queue AS target
      SET status = 'completed',
          completed_at = now(),
          error = NULL,
          locked_by = NULL,
          lock_token = NULL,
          lock_expires_at = NULL
      FROM (
        SELECT unnest(ARRAY[${sql.join(ids.map((id) => sql`${id}`), sql`, `)}]::text[]) AS id,
               unnest(ARRAY[${sql.join(tokens.map((tok) => sql`${tok}`), sql`, `)}]::text[]) AS lock_token
      ) AS batch
      WHERE target.id = batch.id
        AND target.status = 'running'
        AND target.lock_token = batch.lock_token
        AND target.lock_expires_at > now()
      RETURNING target.id, target.queue, target.name, target.org_id, target.data
    )
    SELECT settled.id, ${queueWakeReplyRelease(sql`settled`)} AS released,
      ${queueWakeNextTaskChange(sql`settled`)} AS next_change
    FROM settled
  `);
  return resultRows(result).length;
}

/** Fail a batch of claimed jobs in one SQL round-trip, preserving retries and failure notices. */
export async function failJobs(
  jobs: ReadonlyArray<{ id: string; lockToken: string }>,
  error: string,
  opts?: FailJobOptions,
): Promise<number> {
  if (jobs.length === 0) return 0;
  if (jobs.length === 1) return (await failJob(jobs[0]!.id, jobs[0]!.lockToken, error, opts)) ? 1 : 0;
  const terminal = opts?.terminal === true;
  const ids = jobs.map((job) => job.id);
  const tokens = jobs.map((job) => job.lockToken);
  const result = await db.execute(sql`
    WITH settled AS (
      UPDATE job_queue AS target
      SET status = CASE
            WHEN ${terminal} OR target.attempts >= target.max_attempts THEN 'failed'
            ELSE 'pending'
          END,
          run_at = CASE
            WHEN ${terminal} OR target.attempts >= target.max_attempts THEN target.run_at
            ELSE now() + (
              LEAST(1000 * power(2, GREATEST(target.attempts - 1, 0)), 60000)
              * interval '1 millisecond'
            )
          END,
          started_at = CASE
            WHEN ${terminal} OR target.attempts >= target.max_attempts THEN target.started_at
            ELSE NULL
          END,
          completed_at = CASE
            WHEN ${terminal} OR target.attempts >= target.max_attempts THEN now()
            ELSE NULL
          END,
          error = ${error},
          locked_by = NULL,
          lock_token = NULL,
          lock_expires_at = NULL
      FROM (
        SELECT unnest(ARRAY[${sql.join(ids.map((id) => sql`${id}`), sql`, `)}]::text[]) AS id,
               unnest(ARRAY[${sql.join(tokens.map((tok) => sql`${tok}`), sql`, `)}]::text[]) AS lock_token
      ) AS batch
      WHERE target.id = batch.id
        AND target.status = 'running'
        AND target.lock_token = batch.lock_token
        AND target.lock_expires_at > now()
      RETURNING target.id, target.name, target.data, target.status, target.queue, target.run_at, target.org_id
    )
    SELECT settled.name, settled.data, settled.status, settled.org_id,
      CASE WHEN settled.status = 'pending'
        THEN ${queueWakeNotify(sql`settled.queue`, sql`settled.run_at`)} END AS woke,
      ${queueWakeReplyRelease(sql`settled`)} AS released,
      CASE WHEN settled.status = 'failed' THEN ${queueWakeNextTaskChange(sql`settled`)} END AS next_change
    FROM settled
  `);
  const rows = resultRows(result);
  for (const row of rows) {
    if (row.name === OBSERVE_CHAT_MESSAGE_JOB) {
      await markObservationFailedFromJobData({
        data: typeof row.data === 'string' ? JSON.parse(row.data) : row.data,
        retrying: row.status === 'pending',
        error,
      });
    }
    if (row.status === 'failed') await noticeFailedWork(row);
  }
  return rows.length;
}

/**
 * Work that failed for good is not lost in silence: a reply job tells its
 * requester once (defty-wake.ts), and a task that never reached its agent
 * says so in its own activity (workers/handlers/agent-employee-task.ts). The
 * person of a scheduled message or a reminder is told (scheduled-work-notice.ts).
 * A plan is paused and says that it stopped (agent-plans.ts).
 */
async function noticeFailedWork(row: Record<string, unknown>): Promise<void> {
  if (!['agent-reply', 'agent-employee-task', 'scheduled-message-send', 'reminder-fire', 'plan-executor'].includes(String(row.name))) return;
  try {
    const data = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
    if (row.name === 'agent-reply') {
      const { postDeftyReplyFailureNotice } = await import('./defty-wake.js');
      await postDeftyReplyFailureNotice(data);
    } else if (row.name === 'scheduled-message-send' || row.name === 'reminder-fire') {
      const { giveUpReminder, giveUpScheduledMessage } = await import('./scheduled-work-notice.js');
      if (typeof row.org_id !== 'string') return;
      if (typeof data?.scheduledId === 'string') await giveUpScheduledMessage(row.org_id, data.scheduledId);
      else if (typeof data?.reminderId === 'string') await giveUpReminder(row.org_id, data.reminderId);
    } else if (row.name === 'plan-executor') {
      const { pauseGivenUpPlan } = await import('./agent-plans.js');
      if (typeof data?.orgId === 'string' && typeof data?.planId === 'string' && typeof data?.userId === 'string') await pauseGivenUpPlan(data.orgId, data.planId, data.userId);
    } else {
      const { showFailedTaskHandOver } = await import('../workers/handlers/agent-employee-task.js');
      await showFailedTaskHandOver(data);
    }
  } catch (err) {
    console.warn(`[queues] ${logJobName(row.name)} failure notice not posted`);
  }
}

/** Return a live claimed job to pending without spending one max-attempt slot.
 * The ownership token and lease fence prevent a stale worker from deferring a
 * reclaimed occurrence. */
export async function deferJob(
  jobId: string,
  lockToken: string,
  error: string,
  delayMs: number,
): Promise<boolean> {
  const normalizedDelayMs = Math.max(1_000, Math.floor(delayMs));
  const result = await db.execute(sql`
    WITH deferred AS (
    UPDATE job_queue
    SET status = 'pending',
        attempts = GREATEST(attempts - 1, 0),
        run_at = now() + (${normalizedDelayMs} * interval '1 millisecond'),
        started_at = NULL,
        completed_at = NULL,
        error = ${error},
        locked_by = NULL,
        lock_token = NULL,
        lock_expires_at = NULL
    WHERE id = ${jobId}
      AND status = 'running'
      AND lock_token = ${lockToken}
      AND lock_expires_at > now()
    RETURNING id, queue, run_at, name, status, org_id
    )
    SELECT deferred.id, ${queueWakeNotify(sql`deferred.queue`, sql`deferred.run_at`)} AS woke,
      ${queueWakeReplyRelease(sql`deferred`)} AS released
    FROM deferred
  `);
  return resultRows(result).length === 1;
}

/** Atomically register at most one pending/running occurrence per cron key. */
export async function ensureCronJob(
  queueName: QueueName,
  jobName: string,
  cronKey: string,
  data?: Record<string, unknown>,
  delay?: number | Date,
): Promise<void> {
  const runAt = delay instanceof Date ? sql`${delay.toISOString()}::timestamptz` : sql`now() + (${Math.max(0, delay ?? 0)} * interval '1 millisecond')`;
  await db.execute(sql`
    WITH registered AS (
    INSERT INTO job_queue (
      id, queue, name, data, status, max_attempts, run_at, cron_key
    ) VALUES (
      ${crypto.randomUUID()},
      ${queueName},
      ${jobName},
      ${JSON.stringify(data ?? {})}::jsonb,
      'pending',
      2,
      ${runAt},
      ${cronKey}
    )
    ON CONFLICT DO NOTHING
    RETURNING queue, run_at
    )
    SELECT ${queueWakeNotify(sql`registered.queue`, sql`registered.run_at`)} AS woke FROM registered
  `);
}

/** A running job whose worker no longer holds it: what cleanupStaleJobs recovers. */
export function staleJobSql(): SQL {
  return sql`status = 'running' AND (lock_expires_at IS NULL OR lock_expires_at <= now())`;
}

/** Recover only jobs whose ownership lease has expired (or legacy rows lacked one). */
export async function cleanupStaleJobs(): Promise<number> {
  // A recovered retry wakes the worker at its run time (queue-wake-sql.ts).
  const result = await db.execute(sql`
    WITH recovered AS (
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
    WHERE ${staleJobSql()}
    RETURNING id, org_id, name, data, status, error, queue, run_at
    )
    SELECT recovered.name, recovered.data, recovered.status, recovered.error, recovered.org_id,
      CASE WHEN recovered.status = 'pending'
        THEN ${queueWakeNotify(sql`recovered.queue`, sql`recovered.run_at`)} END AS woke,
      CASE WHEN recovered.status = 'failed' THEN ${queueWakeNextTaskChange(sql`recovered`)} END AS next_change
    FROM recovered
  `);
  const rows = resultRows(result);
  for (const row of rows) {
    if (row.status === 'failed') await noticeFailedWork(row);
    if (row.name !== OBSERVE_CHAT_MESSAGE_JOB) continue;
    await markObservationFailedFromJobData({
      data: typeof row.data === 'string' ? JSON.parse(row.data) : row.data,
      retrying: row.status === 'pending',
      error: String(row.error),
    });
  }
  return rows.length;
}

const PRUNE_BATCH_SIZE = 5_000;
const PRUNE_MAX_BATCHES = 10;

/** Remove terminal queue history in bounded batches after the configured retention period. */
export async function pruneFinishedJobs(retentionMs = DEFAULT_RETENTION_MS): Promise<number> {
  const normalizedRetentionMs = positiveInteger(retentionMs, DEFAULT_RETENTION_MS);
  const cutoff = new Date(Date.now() - normalizedRetentionMs);
  let total = 0;
  for (let i = 0; i < PRUNE_MAX_BATCHES; i += 1) {
    const result = await db.execute(sql`
      DELETE FROM job_queue
      WHERE id IN (
        SELECT id FROM job_queue
        WHERE status IN ('completed', 'failed')
          AND completed_at IS NOT NULL
          AND completed_at < ${cutoff}
        LIMIT ${PRUNE_BATCH_SIZE}
      )
    `);
    const deleted = Number((result as unknown as { rowCount?: number | null }).rowCount ?? 0);
    total += deleted;
    if (deleted < PRUNE_BATCH_SIZE) break;
  }
  return total;
}

export { QUEUE_NAMES as default };

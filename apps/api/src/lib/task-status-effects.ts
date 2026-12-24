import { and, eq, sql } from 'drizzle-orm';
import { jobQueue } from '@deft/db/schema';
import { db } from './db.js';
import { queueWakeReturning } from './queue-wake-sql.js';
import { QUEUE_NAMES } from './queues.js';

export const TASK_STATUS_EFFECTS_JOB = 'task-status-effects';

/** How long a held job waits when nothing releases it (the request stopped halfway). */
export const TASK_STATUS_EFFECTS_HOLD_MS = 10_000;

/** What one status change still has to tell others (workers/handlers/task-status-effects.ts). */
export type TaskStatusEffects = {
  org_id: string;
  task_id: string;
  actor_user_id: string;
  old_status: string;
  new_status: string;
  /** The assignee when the status changed. */
  assignee_id: string | null;
  /** The change's row in the task's activity. */
  activity_id: string;
  /** The id the assignee's notice takes, so a repeated run finds it. */
  notice_id: string;
  /** The same request handed the task to this agent, which hears of both in the handover. Set at the release. */
  handed_over?: boolean;
};

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Queue what follows a status change, in the transaction that makes it.
 *
 * The job has a queue of its own: a server from before this job kind polls
 * only the queues it knows, so it never claims (and fails) one.
 *
 * `created_at` is read while the caller holds the task's row lock, so the
 * jobs of one task are ordered as its changes were.
 *
 * `hold`: the request still has work that comes first; it calls
 * `releaseTaskStatusEffects` when that is done.
 */
export async function enqueueTaskStatusEffects(
  tx: Transaction,
  effects: TaskStatusEffects,
  options: { hold: boolean },
): Promise<string> {
  const id = crypto.randomUUID();
  await tx.insert(jobQueue).values({
    id,
    org_id: effects.org_id,
    queue: QUEUE_NAMES.TASK_EFFECTS,
    name: TASK_STATUS_EFFECTS_JOB,
    data: effects,
    max_attempts: 5,
    created_at: sql`clock_timestamp()`,
    ...(options.hold ? { run_at: sql`now() + (${TASK_STATUS_EFFECTS_HOLD_MS} * interval '1 millisecond')` } : {}),
  }).returning({ woke: queueWakeReturning() });
  return id;
}

/** Let a held job run now. `handedOver`: an agent was handed the task and needs no second event. */
export async function releaseTaskStatusEffects(jobId: string, handedOver = false): Promise<void> {
  await db.update(jobQueue).set({
    run_at: sql`now()`,
    ...(handedOver ? { data: sql`${jobQueue.data} || '{"handed_over": true}'::jsonb` } : {}),
  })
    .where(and(eq(jobQueue.id, jobId), eq(jobQueue.status, 'pending')))
    .returning({ woke: queueWakeReturning() });
}

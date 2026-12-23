import { sql, type SQL } from 'drizzle-orm';

/**
 * How many assistant replies one workspace may run at once: one fewer than
 * the worker runs jobs at once (DEFT_WORKER_BATCH_SIZE, default 5, read as in
 * workers/index.ts), so one busy workspace always leaves a slot for other
 * work. At least one.
 */
export function agentRepliesPerWorkspace(batchSize: string | undefined): number {
  const slots = Number.parseInt(batchSize ?? '5', 10);
  return Math.max(1, (Number.isFinite(slots) ? slots : 5) - 1);
}

export const AGENT_REPLIES_PER_WORKSPACE = agentRepliesPerWorkspace(process.env.DEFT_WORKER_BATCH_SIZE);

/**
 * Whether two `agent-reply` jobs of one workspace (their `data`) must be
 * answered one after the other: both of one thread, or both outside a thread
 * in one space, or one in the thread the other's message started. A job
 * without `parentId` is outside a thread.
 */
export function agentReplySameTurnSql(a: SQL, b: SQL): SQL {
  return sql`(${a}->>'spaceId' = ${b}->>'spaceId' AND (
    (${a}->>'parentId' IS NULL AND ${b}->>'parentId' IS NULL)
    OR ${a}->>'parentId' = ${b}->>'parentId'
    OR ${a}->>'parentId' = ${b}->>'messageId'
    OR ${a}->>'messageId' = ${b}->>'parentId'
  ))`;
}

/** Whether a workspace runs as many replies (live leases) as it may. */
export function workspaceRepliesAtLimitSql(queue: SQL, orgId: SQL): SQL {
  return sql`((
    SELECT count(*) FROM job_queue live
    WHERE live.status = 'running' AND live.queue = ${queue} AND live.name = 'agent-reply'
      AND live.org_id = ${orgId} AND live.lock_expires_at > now()
  ) >= ${AGENT_REPLIES_PER_WORKSPACE})`;
}

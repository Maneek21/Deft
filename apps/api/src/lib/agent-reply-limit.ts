import { sql, type SQL } from 'drizzle-orm';

/**
 * How many assistant replies one workspace may run at once: one fewer than
 * the worker runs jobs at once (DEFT_WORKER_BATCH_SIZE, default 5, read as in
 * workers/index.ts), so the replies of one busy workspace leave a slot for
 * other work. Picture previews do not take that last slot (pollQueueBatch in
 * workers/index.ts); only one that already ran when the last reply came can
 * hold it, until it ends. At least one. Holds for one API process claiming
 * jobs: two claims in different processes can each see a free place and
 * together go over it.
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
 * whose `parentId` is missing, null or empty is outside a thread.
 */
export function agentReplySameTurnSql(a: SQL, b: SQL): SQL {
  const threadA = sql`NULLIF(${a}->>'parentId', '')`;
  const threadB = sql`NULLIF(${b}->>'parentId', '')`;
  return sql`(${a}->>'spaceId' = ${b}->>'spaceId' AND (
    (${threadA} IS NULL AND ${threadB} IS NULL)
    OR ${threadA} = ${threadB}
    OR ${threadA} = ${b}->>'messageId'
    OR ${a}->>'messageId' = ${threadB}
  ))`;
}

/** The workspaces (`org_id`) that run as many replies (live leases) as they may. */
export function workspacesAtReplyLimitSql(queue: string): SQL {
  return sql`
    SELECT live.org_id FROM job_queue live
    WHERE live.status = 'running' AND live.queue = ${queue} AND live.name = 'agent-reply'
      AND live.org_id IS NOT NULL AND live.lock_expires_at > now()
    GROUP BY live.org_id
    HAVING count(*) >= ${AGENT_REPLIES_PER_WORKSPACE}`;
}

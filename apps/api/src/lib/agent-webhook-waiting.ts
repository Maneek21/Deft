import { sql } from 'drizzle-orm';
import type { DbTransaction } from './db.js';
import { QUEUE_NAMES } from './queues.js';

/** At most this many webhook calls wait for one employee, and never more than its limit for a day. */
const MAX_WAITING_WEBHOOK_CALLS = 100;

/** The notes that the queue keeps with a call that waits. Both count together: a call keeps its place when the reason it waits for changes. */
export const waitingNotes = (employeeId: string) => ({
  paused: `waits while agent ${employeeId} is paused`,
  limited: `waits for the daily limit of agent ${employeeId}`,
});

/**
 * Whether one more webhook call can wait for an employee that is paused or at its limit. It is asked before a call is
 * accepted, in the transaction that queues it: what was accepted is not sent again. Calls for one employee are counted
 * one after the other, whichever of its webhooks they use. A call accepted a moment ago has no note yet, so the
 * workspace's calls without one count too. The payloads are not read.
 */
export async function webhookCallCanWait(tx: DbTransaction, orgId: string, employeeId: string, maxDailyActions: number): Promise<boolean> {
  const { paused, limited } = waitingNotes(employeeId);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`webhook-calls:${employeeId}`}, 0))`);
  const { rows } = await tx.execute<{ waiting: number }>(sql`SELECT count(*)::int AS waiting FROM job_queue
    WHERE status IN ('pending', 'running') AND queue = ${QUEUE_NAMES.AGENT_JOBS} AND name = 'employee-trigger'
      AND org_id = ${orgId} AND (error IS NULL OR error IN (${paused}, ${limited}))`);
  return rows[0]!.waiting < Math.min(MAX_WAITING_WEBHOOK_CALLS, maxDailyActions);
}

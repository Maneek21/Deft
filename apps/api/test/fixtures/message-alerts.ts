import assert from 'node:assert/strict';

/**
 * Runs the queued notices of posted messages (lib/message-alerts.ts), as the worker does: a post answers before they are made.
 * Each job must end as `outcome`: completed, or pending when a step was made to fail.
 */
export async function settleMessageAlerts(orgId: string, outcome: 'completed' | 'pending' = 'completed'): Promise<number> {
  const { sql } = await import('drizzle-orm');
  const { db } = await import('../../src/lib/db.js');
  const { dequeueJob, QUEUE_NAMES } = await import('../../src/lib/queues.js');
  const { _processDequeuedJobForTest } = await import('../../src/workers/index.js');
  const { MESSAGE_ALERTS_JOB } = await import('../../src/lib/message-alerts.js');
  for (let handled = 0; ; handled += 1) {
    const job = await dequeueJob(QUEUE_NAMES.SCHEDULED_JOBS, { orgId, jobName: MESSAGE_ALERTS_JOB });
    if (!job) return handled;
    await _processDequeuedJobForTest(QUEUE_NAMES.SCHEDULED_JOBS, job);
    const { rows } = await db.execute(sql`SELECT status, error FROM job_queue WHERE id = ${job.id}`);
    assert.equal(rows[0]?.status, outcome, `the notices of message ${job.data.messageId}: ${rows[0]?.error ?? 'no error'}`);
  }
}

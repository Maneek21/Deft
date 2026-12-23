/** Runs the queued notices of posted messages (lib/message-alerts.ts), as the worker does: a post answers before they are made. */
export async function settleMessageAlerts(orgId: string): Promise<number> {
  const { dequeueJob, QUEUE_NAMES } = await import('../../src/lib/queues.js');
  const { _processDequeuedJobForTest } = await import('../../src/workers/index.js');
  const { MESSAGE_ALERTS_JOB } = await import('../../src/lib/message-alerts.js');
  for (let handled = 0; ; handled += 1) {
    const job = await dequeueJob(QUEUE_NAMES.SCHEDULED_JOBS, { orgId, jobName: MESSAGE_ALERTS_JOB });
    if (!job) return handled;
    await _processDequeuedJobForTest(QUEUE_NAMES.SCHEDULED_JOBS, job);
  }
}

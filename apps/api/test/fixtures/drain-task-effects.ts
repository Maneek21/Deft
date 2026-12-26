import { and, eq, inArray } from 'drizzle-orm';
import { jobQueue } from '@deft/db/schema';
import { db } from '../../src/lib/db.js';
import { _pollQueueBatchForTest } from '../../src/workers/index.js';

/** Run what the status changes of this org's tasks queued, as the worker does, until none is left. */
export async function drainTaskEffects(orgId: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await _pollQueueBatchForTest('task-effects');
    const left = await db.select({ status: jobQueue.status, error: jobQueue.error }).from(jobQueue)
      .where(and(eq(jobQueue.queue, 'task-effects'), eq(jobQueue.org_id, orgId), inArray(jobQueue.status, ['pending', 'running'])));
    if (left.length === 0) return;
    if (Date.now() > deadline) throw new Error(`task effects still queued: ${JSON.stringify(left)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { eq, inArray } from 'drizzle-orm';
import { jobQueue } from '@deft/db/schema';
import { resolveCorePoolSizing } from '../src/lib/app-database-pool-budget.js';
import { closeDb, db } from '../src/lib/db.js';
import {
  completeJobs,
  dequeueJobs,
  enqueue,
  failJobs,
  pruneFinishedJobs,
  QUEUE_NAMES,
  renewJobLeases,
  type QueueName,
} from '../src/lib/queues.js';

const testQueue = `perf-pools-workers:${randomUUID()}` as QueueName;

after(async () => {
  await db.delete(jobQueue).where(eq(jobQueue.queue, testQueue));
  await closeDb();
});

test('resolveCorePoolSizing reclaims dormant App pool slots when DEFT_APPS_ENABLED is off', () => {
  assert.deepEqual(resolveCorePoolSizing({ DEFT_APPS_ENABLED: 'false' }), { ordinary: 12, advisory: 6 });
  assert.deepEqual(resolveCorePoolSizing({}), { ordinary: 12, advisory: 6 });
  assert.deepEqual(resolveCorePoolSizing({ DEFT_APPS_ENABLED: 'true' }), { ordinary: 4, advisory: 2 });
  assert.deepEqual(
    resolveCorePoolSizing({
      DEFT_APPS_ENABLED: 'true',
      DEFT_DATABASE_POOL_ORDINARY_MAX: '20',
      DEFT_DATABASE_POOL_ADVISORY_MAX: '8',
    }),
    { ordinary: 20, advisory: 8 },
  );
  assert.deepEqual(
    resolveCorePoolSizing({
      DEFT_DATABASE_POOL_ORDINARY_MAX: '999',
      DEFT_DATABASE_POOL_ADVISORY_MAX: '0',
    }),
    { ordinary: 64, advisory: 6 },
  );
});

test('dequeueJobs, renewJobLeases, completeJobs, failJobs operate atomically in batches', async () => {
  const names = Array.from({ length: 5 }, (_, i) => `batch-${i}-${randomUUID()}`);
  for (const name of names) {
    await enqueue(testQueue, name, { idx: name }, { maxAttempts: 1 });
  }

  const claimed = await dequeueJobs(testQueue, 10, { leaseMs: 30_000 });
  assert.equal(claimed.length, 5);

  const renewed = await renewJobLeases(claimed, 60_000);
  assert.deepEqual(renewed, [true, true, true, true, true]);

  const toComplete = claimed.slice(0, 3);
  const toFail = claimed.slice(3);

  assert.equal(await completeJobs(toComplete), 3);
  assert.equal(await failJobs(toFail, 'synthetic batch failure', { terminal: true }), 2);

  // Stale renewals must now return false.
  const renewedAfter = await renewJobLeases(claimed, 60_000);
  assert.deepEqual(renewedAfter, [false, false, false, false, false]);

  const rows = await db
    .select({ id: jobQueue.id, status: jobQueue.status })
    .from(jobQueue)
    .where(inArray(jobQueue.id, claimed.map((c) => c.id)));
  const statusById = new Map(rows.map((r) => [r.id, r.status]));
  for (const job of toComplete) assert.equal(statusById.get(job.id), 'completed');
  for (const job of toFail) assert.equal(statusById.get(job.id), 'failed');

  // Verify pruneFinishedJobs removes old terminal rows without RETURNING id.
  const old = new Date(Date.now() - 10 * 24 * 60 * 60_000);
  await db.update(jobQueue).set({ completed_at: old }).where(inArray(jobQueue.id, claimed.map((c) => c.id)));
  const pruned = await pruneFinishedJobs(7 * 24 * 60 * 60_000);
  assert.ok(pruned >= 5);
  const remaining = await db
    .select({ id: jobQueue.id })
    .from(jobQueue)
    .where(inArray(jobQueue.id, claimed.map((c) => c.id)));
  assert.equal(remaining.length, 0);
});

test('dequeueJobs delegates agent-jobs queue to single-row fair dequeueJob', async () => {
  const name = `fair-${randomUUID()}`;
  await enqueue(QUEUE_NAMES.AGENT_JOBS, name, {});
  await enqueue(QUEUE_NAMES.AGENT_JOBS, name, {});
  try {
    const claimed = await dequeueJobs(QUEUE_NAMES.AGENT_JOBS, 5, { jobName: name });
    assert.equal(claimed.length, 1);
    assert.equal(claimed[0]?.name, name);
    assert.equal(await completeJobs(claimed), 1);
  } finally {
    await db.delete(jobQueue).where(eq(jobQueue.name, name));
  }
});

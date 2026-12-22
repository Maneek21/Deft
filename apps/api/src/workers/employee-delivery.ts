import { and, eq } from 'drizzle-orm';
import { jobQueue, users } from '@deft/db/schema';
import type { DbTransaction } from '../lib/db.js';
import type { JobData } from './types.js';

/** Takeover locks the account before retiring the delivery. Check the
 * worker's lease after that lock and hold it through publication. */
export async function deliveryStillOpen(tx: DbTransaction, job: JobData, orgId: string, userId: string) {
  if (!job.lockToken) return true;
  await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('key share');
  const [leased] = await tx.select({ id: jobQueue.id }).from(jobQueue).where(and(
    eq(jobQueue.id, job.id), eq(jobQueue.org_id, orgId), eq(jobQueue.status, 'running'), eq(jobQueue.lock_token, job.lockToken),
  )).for('share');
  return Boolean(leased);
}

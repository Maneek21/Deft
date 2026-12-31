import { logId } from '../../lib/log-metadata.js';
// Handler: burnout-detect — runs burnout detection across all orgs
import type { JobData } from '../types.js';
import { db } from '../../lib/db.js';
import { orgs } from '@deft/db/schema';
import { detectBurnout } from '../../services/burnout-detector.js';

export async function handleBurnoutDetect(job: JobData): Promise<void> {
  console.log(`[burnout-detect] Running burnout detection check (job ${logId(job.id)})`);

  // Query all orgs
  const allOrgs = await db.select().from(orgs);

  for (const org of allOrgs) {
    if (job.signal?.aborted) {
      throw job.signal.reason instanceof Error
        ? job.signal.reason
        : new Error('burnout-detect job aborted');
    }
    try {
      await detectBurnout(org.id, { signal: job.signal });
      console.log("[burnout-detect] Burnout detection completed for org \"<redacted>\"");
    } catch (err) {
      if (job.signal?.aborted) throw err;
      console.error(`[burnout-detect] Error processing org ${logId(org.id)}:`
      );
      // Continue to next org
    }
  }
}

import { inArray } from 'drizzle-orm';
import { logId } from '../../lib/log-metadata.js';
import { orgs } from '@deft/db/schema';
import type { JobData } from '../types.js';
import { db } from '../../lib/db.js';
import { isStandupDue } from '../../lib/automation-schedule.js';
import { generateDailyStandup } from '../../lib/standup-automation.js';

export async function handleStandupGenerate(job: JobData): Promise<void> {
  await postDueStandups(new Date(), undefined, job.id);
}

/** Posts the standup of every workspace (or of `orgIds`) where it is due at `now` and not posted yet. */
export async function postDueStandups(now: Date, orgIds?: string[], jobId?: string): Promise<void> {
  const allOrgs = await db.select({ id: orgs.id, name: orgs.name, timezone: orgs.timezone, created_at: orgs.created_at }).from(orgs)
    .where(orgIds ? inArray(orgs.id, orgIds) : undefined);
  for (const org of allOrgs) {
    const due = isStandupDue(now, org.timezone || 'UTC', org.created_at);
    if (!due.due) continue;
    try {
      const result = await generateDailyStandup({ orgId: org.id, now, whenDue: true });
      if (result.standup && !result.alreadyExisted) {
        console.log(`[standup-generate] Delivered <redacted> standup for <redacted> (job ${logId(jobId)})`);
      }
    } catch (error) {
      console.error(`[standup-generate] Failed for org ${logId(org.id)}:`);
    }
  }
}

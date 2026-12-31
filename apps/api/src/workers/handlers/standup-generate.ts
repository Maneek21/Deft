import { and, eq, gte, inArray, lte } from 'drizzle-orm';
import { logId } from '../../lib/log-metadata.js';
import { automationRuns, orgs } from '@deft/db/schema';
import type { JobData } from '../types.js';
import { db } from '../../lib/db.js';
import { isStandupDue, localClockAt } from '../../lib/automation-schedule.js';
import { generateDailyStandup } from '../../lib/standup-automation.js';

const TWO_DAYS_MS = 2 * 24 * 60 * 60_000;

export async function handleStandupGenerate(job: JobData): Promise<void> {
  await postDueStandups(new Date(), undefined, job.id, job.signal);
}

/** Posts the standup of every workspace (or of `orgIds`) where it is due at `now` and not posted yet. */
export async function postDueStandups(now: Date, orgIds?: string[], jobId?: string, signal?: AbortSignal): Promise<void> {
  const allOrgs = await db.select({ id: orgs.id, name: orgs.name, timezone: orgs.timezone, created_at: orgs.created_at }).from(orgs)
    .where(orgIds ? inArray(orgs.id, orgIds) : undefined);

  const dueOrgs = allOrgs.filter((org) => isStandupDue(now, org.timezone || 'UTC', org.created_at).due);
  if (dueOrgs.length === 0) return;

  // Batch-prefetch delivered standup runs in the surrounding 4-day window so already-delivered orgs skip locking/tx.
  const deliveredRuns = await db
    .select({
      org_id: automationRuns.org_id,
      scheduled_for: automationRuns.scheduled_for,
    })
    .from(automationRuns)
    .where(
      and(
        eq(automationRuns.kind, 'standup'),
        eq(automationRuns.status, 'delivered'),
        inArray(automationRuns.org_id, dueOrgs.map((org) => org.id)),
        gte(automationRuns.scheduled_for, new Date(now.getTime() - TWO_DAYS_MS)),
        lte(automationRuns.scheduled_for, new Date(now.getTime() + TWO_DAYS_MS)),
      ),
    );
  const deliveredByOrg = new Map<string, Date[]>();
  for (const run of deliveredRuns) {
    const list = deliveredByOrg.get(run.org_id) ?? [];
    list.push(run.scheduled_for);
    deliveredByOrg.set(run.org_id, list);
  }

  for (const org of dueOrgs) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('standup-generate aborted');
    }
    const timezone = org.timezone || 'UTC';
    const today = localClockAt(now, timezone);
    const existingDates = deliveredByOrg.get(org.id);
    if (today && existingDates?.some((dt) => localClockAt(dt, timezone)?.dateKey === today.dateKey)) {
      continue;
    }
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

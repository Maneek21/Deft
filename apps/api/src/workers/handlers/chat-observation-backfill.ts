import { logNumber } from '../../lib/log-metadata.js';
import { orgs } from '@deft/db/schema';
import { db } from '../../lib/db.js';
import { enqueueMissingChatObservations } from '../../lib/chat-observation.js';
import type { JobData } from '../types.js';

const FULL_PASS_INTERVAL_MS = 24 * 60 * 60 * 1000;
const LIMIT_PER_ORG = 200;

/**
 * When a full pass last found nothing more to queue, per workspace, in this
 * process. So the first run after a start is a full pass, and full passes go
 * on, run after run, while there is a backlog longer than one run queues.
 */
const fullPassDoneAt = new Map<string, number>();

/** One run for one workspace: a full pass when one is due, otherwise recent messages only. Gives how many it queued. */
export async function backfillWorkspaceObservations(orgId: string): Promise<number> {
  const startedAt = Date.now();
  const doneAt = fullPassDoneAt.get(orgId);
  // A pass later than now was timed by a clock that has since stepped back, and does not count.
  const recentOnly = doneAt !== undefined && startedAt >= doneAt && startedAt - doneAt < FULL_PASS_INTERVAL_MS;
  const { queued, more } = await enqueueMissingChatObservations({ orgId, limit: LIMIT_PER_ORG, recentOnly });
  if (!recentOnly && !more) fullPassDoneAt.set(orgId, startedAt);
  return queued;
}

export async function handleChatObservationBackfill(_job: JobData): Promise<void> {
  const orgRows = await db
    .select({ id: orgs.id })
    .from(orgs)
    .limit(100);

  let total = 0;
  for (const org of orgRows) {
    total += await backfillWorkspaceObservations(org.id);
  }

  if (total > 0) {
    console.log(`[chat-observation-backfill] queued ${logNumber(total)} missing observation job(s)`);
  }
}

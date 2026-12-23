import { logNumber } from '../../lib/log-metadata.js';
import { enqueueMissingChatObservations, orgsMissingChatObservations } from '../../lib/chat-observation.js';
import type { JobData } from '../types.js';

export async function handleChatObservationBackfill(_job: JobData): Promise<void> {
  let total = 0;
  for (const orgId of await orgsMissingChatObservations(100)) {
    total += await enqueueMissingChatObservations({ orgId, limit: 200 });
  }

  if (total > 0) {
    console.log(`[chat-observation-backfill] queued ${logNumber(total)} missing observation job(s)`);
  }
}

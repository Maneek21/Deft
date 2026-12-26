import { z } from 'zod';
import { runWebhookCall } from '../../lib/agent-schedules.js';
import type { JobData } from '../types.js';

const callSchema = z.object({
  org_id: z.string().min(1), schedule_id: z.string().min(1), webhook_id: z.string().min(1), called_at: z.string().datetime(),
  // Not in a call that was queued before this was kept.
  space_id: z.string().min(1).nullable().optional(),
  outside: z.object({ text: z.string(), cut: z.boolean() }).nullable(),
});

/** One accepted call of a webhook that a schedule uses (routes/agent-webhooks.ts). */
export async function handleAgentScheduleRun(job: JobData): Promise<void> {
  await runWebhookCall(job.id, callSchema.parse(job.data));
}

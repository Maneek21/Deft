import { z } from 'zod';
import { sendMessageAlerts } from '../../lib/message-alerts.js';
import type { JobHandler } from '../types.js';

const jobSchema = z.object({
  orgId: z.string().min(1),
  spaceId: z.string().min(1),
  messageId: z.string().min(1),
  mentionedUserIds: z.array(z.string()),
  nativeRecipientIds: z.array(z.string()),
  plainBroadcasts: z.literal(true).optional(),
  broadcast: z.boolean().optional(),
  onlineUserIds: z.array(z.string()).optional(),
});

export const handleMessageAlerts: JobHandler = async (job) => {
  await sendMessageAlerts(jobSchema.parse(job.data), { retry: job.attempts > 1 });
};

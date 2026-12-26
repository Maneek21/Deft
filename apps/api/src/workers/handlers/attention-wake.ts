import { z } from 'zod';
import { transitionAttentionItem } from '../../lib/attention.js';
import type { JobHandler } from '../types.js';

const wakeSchema = z.object({ orgId: z.string().min(1), userId: z.string().min(1), itemId: z.string().min(1), until: z.string().datetime() });

/** The time of "Later" on one notice has come: it is back, unless it was handled or put off again since. */
export const handleAttentionWake: JobHandler = async (job) => {
  const { until, ...item } = wakeSchema.parse(job.data);
  await transitionAttentionItem({ ...item, state: 'open_unseen', resolution: 'snooze_elapsed', dueBy: new Date(until) });
};

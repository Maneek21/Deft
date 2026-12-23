// Handler: task-rule-web-send — one try to post a task rule's message to its
// web address (lib/task-rule-web-sends.ts).
import { deliverWebSend } from '../../lib/task-rule-web-sends.js';
import { jobOrgId } from '../job-org.js';
import type { JobData } from '../types.js';

export async function handleTaskRuleWebSend(job: JobData): Promise<void> {
  const orgId = jobOrgId(job);
  if (!orgId || typeof job.data.send_id !== 'string') return;
  await deliverWebSend(orgId, job.data.send_id);
}

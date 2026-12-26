import type { JobData } from '../types.js';
import { endForgottenCalls } from '../../lib/call-notices.js';
import { expireStaleApprovalActions } from '../../lib/attention-maintenance.js';

export async function handleAttentionMaintenance(_job: JobData): Promise<void> {
  const result = await expireStaleApprovalActions();
  if (result.expired > 0) {
    console.log("[attention-maintenance] Expired <redacted> stale approval action(s)");
  }
  await endForgottenCalls();
}

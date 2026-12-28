import { logId } from '../../lib/log-metadata.js';
import type { JobData } from '../types.js';
import { executePlan, pauseGivenUpPlan } from '../../lib/agent-plans.js';

interface PlanExecutorData {
  planId: string;
  orgId: string;
  userId: string;
}

export async function handlePlanExecutor(job: JobData): Promise<void> {
  const { planId, orgId, userId } = job.data as PlanExecutorData;
  console.log(`[plan-executor] Executing plan ${logId(planId)} for org ${logId(orgId)}`);
  try {
    await executePlan(planId, orgId, userId);
  } catch (error) {
    // Its job may have been given up already for taking too long. While it has one, this changes nothing.
    await pauseGivenUpPlan(orgId, planId, userId).catch(() => undefined);
    throw error;
  }
}

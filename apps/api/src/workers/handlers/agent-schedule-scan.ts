import { runDueSchedules } from '../../lib/agent-schedules.js';

/** Queued by the upkeep tick when a schedule is due (workers/index.ts ON_DEMAND_SCANS). */
export async function handleAgentScheduleScan(): Promise<void> {
  await runDueSchedules();
}

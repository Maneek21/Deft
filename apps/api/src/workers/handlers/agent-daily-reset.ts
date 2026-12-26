import { ensureCronJob, QUEUE_NAMES } from '../../lib/queues.js';
import { dailyResetDue } from '../../lib/agent-daily-limit.js';
import type { JobData } from '../types.js';
import { db } from '../../lib/db.js';
import { sql } from 'drizzle-orm';
import { refreshDeliveryLines } from '../../lib/agent-delivery-line.js';

function nextMidnightUtc(now = new Date()): Date {
  const next = new Date(now);
  next.setUTCHours(24, 0, 0, 0);
  return next;
}

/** A calendar date per key lets the running job schedule its successor without drift. */
export function agentDailyResetKey(now = new Date()): string {
  return `agent-daily-reset:${nextMidnightUtc(now).toISOString().slice(0, 10)}`;
}

export async function ensureAgentDailyReset() {
  const now = new Date();
  await ensureCronJob(QUEUE_NAMES.SCHEDULED_JOBS, 'agent-daily-reset', agentDailyResetKey(now), {}, nextMidnightUtc(now));
}

export async function handleAgentDailyReset(_job?: JobData): Promise<void> {
  await ensureAgentDailyReset();
  const { rows: held } = await db.execute<{ id: string; orgId: string }>(sql`
    WITH previous AS (
      SELECT id, org_id, daily_action_count >= max_daily_actions AS held FROM agent_employees
      WHERE ${dailyResetDue} FOR UPDATE
    ), reset AS (
      UPDATE agent_employees AS agent
      SET daily_action_count = 0, daily_cost_cents = 0, daily_action_reset_at = clock_timestamp() AT TIME ZONE 'UTC'
      FROM previous WHERE agent.id = previous.id AND agent.org_id = previous.org_id
      RETURNING agent.id, agent.org_id, previous.held
    ) SELECT id, org_id AS "orgId" FROM reset WHERE held
    UNION
    -- A charge can advance the counter before this job locks it. Find its
    -- remaining notices independently, without resetting the new day's usage.
    SELECT agent.id, agent.org_id FROM agent_employees agent WHERE EXISTS (
      SELECT 1 FROM agent_channel_events event
      JOIN messages line ON line.id = 'agent-line:' || event.id AND line.org_id = event.org_id
      WHERE event.org_id = agent.org_id AND event.agent_employee_id = agent.id
        AND event.kind = 'message.created'
        AND event.status IN ('pending', 'delivered', 'running', 'acknowledged', 'approval_pending')
        AND NOT line.is_deleted AND line.metadata->>'delivery_state' = 'limit'
    )`);

  // What waited for the reset goes out again; the lines under those questions say so.
  for (const agent of held) await refreshDeliveryLines(agent.orgId, agent.id);
}

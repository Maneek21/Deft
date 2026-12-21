// Handler: agent-daily-reset — resets daily action + cost counters for all
// agent employees.
//
// Task 8.5 extends this handler to zero out `daily_cost_cents` alongside
// the existing `daily_action_count`. The counters live on
// `agent_employees`; the midnight UTC tick is scheduled by
// `job-scheduler.ts` via `ensureCronJob` + a 24h re-enqueue delay.
import type { JobData } from '../types.js';
import { db } from '../../lib/db.js';
import { sql } from 'drizzle-orm';
import { refreshDeliveryLines } from '../../lib/agent-delivery-line.js';

export async function handleAgentDailyReset(_job: JobData): Promise<void> {
  console.log(
    '[agent-daily-reset] Resetting daily action + cost counters for all agent employees',
  );

  const { rows: held } = await db.execute<{ id: string; orgId: string }>(sql`
    WITH previous AS (
      SELECT id, org_id, daily_action_count >= max_daily_actions AS held FROM agent_employees FOR UPDATE
    ), reset AS (
      UPDATE agent_employees AS agent
      SET daily_action_count = 0, daily_cost_cents = 0, daily_action_reset_at = clock_timestamp()
      FROM previous WHERE agent.id = previous.id AND agent.org_id = previous.org_id
      RETURNING agent.id, agent.org_id, previous.held
    ) SELECT id, org_id AS "orgId" FROM reset WHERE held`);

  // What waited for the reset goes out again; the lines under those questions say so.
  for (const agent of held) await refreshDeliveryLines(agent.orgId, agent.id);

  console.log(
    '[agent-daily-reset] Daily action + cost counters reset',
  );
}

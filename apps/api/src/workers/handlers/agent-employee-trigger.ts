import { logId } from '../../lib/log-metadata.js';
// Handler: agent-employee-trigger — fires when events occur and evaluates
// per-employee trigger conditions, then queues a pending `agent_actions`
// row so the BYOA client picks the work up via `poll_pending_work`.
//
// Phase 9: every employee is BYOA. We never push into a runtime — we
// record the invitation. The legacy `triggers` row (with structured
// `condition` + `actions`) drives gating; on a match we queue ONE
// agent_actions row carrying the event payload + the trigger's prompt
// (if any) so the agent has full context.
import type { JobData } from '../types.js';
import { deliveryStillOpen } from '../employee-delivery.js';
import { jobOrgId } from '../job-org.js';
import { db } from '../../lib/db.js';
import { currentDailyUsage } from '../../lib/agent-daily-limit.js';
import { triggers, agentEmployees, agentActions } from '@deft/db/schema';
import { eq, and, sql } from 'drizzle-orm';
import { employeeNotPostingOnlyCondition } from '../../lib/agent-posting-only.js';
import { acceptsTriggerSql } from '../../lib/agent-trigger-authority.js';

interface AgentEmployeeTriggerData {
  triggerId: string;
  orgId: string;
  eventType: string;
  eventData: Record<string, any>;
}

export async function handleAgentEmployeeTrigger(job: JobData): Promise<void> {
  const { triggerId, eventType, eventData } = job.data as AgentEmployeeTriggerData;
  const orgId = jobOrgId(job);
  if (!orgId || !triggerId) {
    console.warn('[agent-employee-trigger] job without a workspace; not delivered');
    return;
  }

  console.log(`[agent-employee-trigger] Processing trigger ${logId(triggerId)} for event <redacted>`);

  // 1. Load the job org's trigger and verify it's active
  const [trigger] = await db.select()
    .from(triggers)
    .where(and(eq(triggers.id, triggerId), eq(triggers.org_id, orgId), eq(triggers.is_active, true)))
    .limit(1);

  if (!trigger || !trigger.agent_employee_id) {
    console.warn(`[agent-employee-trigger] Trigger ${logId(triggerId)} not found, inactive, or has no agent employee`);
    return;
  }

  // 2. Load agent employee and verify it's active
  const [employee] = await db.select({
      id: agentEmployees.id, org_id: agentEmployees.org_id, user_id: agentEmployees.user_id,
      daily_action_count: currentDailyUsage.daily_action_count, max_daily_actions: agentEmployees.max_daily_actions,
    })
    .from(agentEmployees)
    .where(and(
      eq(agentEmployees.id, trigger.agent_employee_id),
      eq(agentEmployees.org_id, orgId),
      eq(agentEmployees.is_active, true),
      employeeNotPostingOnlyCondition(),
      acceptsTriggerSql({ triggerId }),
    ))
    .limit(1);

  if (!employee) {
    console.warn(`[agent-employee-trigger] Agent employee ${logId(trigger.agent_employee_id)} not found or inactive`);
    return;
  }

  // 3. Check daily action budget
  if (employee.daily_action_count >= employee.max_daily_actions) {
    console.warn("[agent-employee-trigger] Agent employee <redacted> has exhausted daily action budget");
    return;
  }

  // 4. Evaluate structured condition
  const condition = trigger.condition as Record<string, any> | null;
  if (condition) {
    for (const [field, expected] of Object.entries(condition)) {
      const actual = eventData[field];
      if (Array.isArray(expected)) {
        if (!expected.includes(actual)) {
          console.log("[agent-employee-trigger] Condition not met: <redacted>=<redacted> not in <redacted>");
          return;
        }
      } else if (actual !== expected) {
        console.log("[agent-employee-trigger] Condition not met: <redacted>=<redacted> !== <redacted>");
        return;
      }
    }
  }

  // 5. Queue one pending agent_actions row per matching `run_agent`
  // action so the BYOA client picks them up. Non-`run_agent` action
  // types are ignored here — they belong on workflow-execute.
  const actions = trigger.actions as { type: string; prompt?: string }[];
  let queued = 0;
  for (const action of actions) {
    if (action.type !== 'run_agent' || !action.prompt) continue;

    const prompt = action.prompt.replace('{{event}}', JSON.stringify(eventData));

    try {
      const saved = await db.transaction(async tx => {
        if (!await deliveryStillOpen(tx, job, orgId, employee.user_id)) return false;
        await tx.insert(agentActions).values({
          org_id: orgId,
          user_id: employee.user_id,
          agent_employee_id: employee.id,
          source: 'trigger',
          action: 'trigger_dispatch',
          params: {
            trigger_id: triggerId,
            trigger_name: trigger.name,
            event_type: eventType,
            event_data: eventData,
            prompt,
          },
          approval_tier: 'auto',
          approval_status: 'pending',
        });
        return true;
      });
      if (saved) queued += 1;
    } catch (err) {
      console.error(`[agent-employee-trigger] failed to queue trigger ${logId(triggerId)}:`
      );
    }
  }

  // 6. Update trigger fire stats only when we actually queued something
  // — keeps fire_count meaningful when the actions list is empty or
  // only contains non-run_agent kinds.
  if (queued > 0) {
    await db.update(triggers).set({
      last_fired_at: new Date(),
      fire_count: sql`coalesce(${triggers.fire_count}, 0) + 1`,
    }).where(eq(triggers.id, triggerId));
  }

  console.log(`[agent-employee-trigger] Trigger ${logId(triggerId)} (<redacted>) queued <redacted> action(s) for event <redacted>`);
}

import { logId } from '../../lib/log-metadata.js';
/**
 * Handler: employee-trigger — trigger dispatcher.
 *
 * Receives a synthetic `TriggerInvocation` (cron-fired or webhook-fired)
 * and queues an `agent_actions` row so the BYOA agent picks the work
 * up via `poll_pending_work`. `trigger_subscriptions` routing is the
 * job of the upstream `trigger-dispatch` handler — by the time we land
 * here, the employee has already been chosen.
 *
 * Phase 9: every employee is BYOA. We never push into a runtime; we
 * record the invitation and let the agent decide when to wake.
 */
import { eq, and, or, sql } from 'drizzle-orm';
import { employeeNotPostingOnlyCondition } from '../../lib/agent-posting-only.js';
import { acceptsTriggerSql } from '../../lib/agent-trigger-authority.js';
import type { JobData } from '../types.js';
import { deliveryStillOpen } from '../employee-delivery.js';
import { jobOrgId } from '../job-org.js';
import { db } from '../../lib/db.js';
import { currentDailyUsage } from '../../lib/agent-daily-limit.js';
import { QUEUE_NAMES, RetryLaterJobError } from '../../lib/queues.js';
import { agentActions, agentEmployees, agentWebhooks, messages, spaces, tasks } from '@deft/db/schema';
import { unrestrictedTaskCondition, visibleTaskSql } from '../../lib/task-visibility.js';
import { currentEmployeeMessageAuthoritySql } from '../../lib/agent-channel-authority.js';
import { toPlainText } from '../../lib/plain-text.js';

/**
 * Shape sent to `enqueue('agent-jobs', 'employee-trigger', invocation)`.
 *
 * `trigger_kind` is free-form per the plan doc — common values include
 * `cron:standup`, `cron:weekly-digest`, `cron:meeting-prep`,
 * `event:task-stalled`, `event:task-overdue`, `webhook:pr-merged`,
 * `webhook:calendar-event-upcoming`.
 */
export type TriggerInvocation = {
  employee_id: string;
  /** Org the trigger belongs to; the employee and target space must be in it. */
  org_id: string;
  trigger_kind: string;
  /** Machine-readable context for the agent to reason over. */
  context: Record<string, unknown>;
  /** High-level goal string the agent should pursue this turn. */
  goal: string;
  /** Optional target space to post the result into. */
  target_space_id?: string;
};

/** At most this many webhook calls wait for one employee, and never more than its limit for a day. */
const MAX_WAITING_WEBHOOK_CALLS = 100;
/** A waiting call is looked at again this often, because an admin can raise the limit, or resume the employee, during the day. */
const WAITING_CALL_MS = 60 * 60_000;

/**
 * How long a webhook's call waits in the queue for the employee's daily reset or the end of its pause, or null when it is not kept: enough
 * calls wait already, or this one has waited three days. The time is the database's, as in the daily limit. The
 * waiting calls are found by the notes that the queue keeps with them, without reading their payloads.
 */
async function webhookCallWaitMs(jobId: string, orgId: string, notes: string[], maxDailyActions: number): Promise<number | null> {
  const { rows } = await db.execute<{ waiting: number; expired: boolean; until_reset_ms: number }>(sql`SELECT
    (SELECT count(*)::int FROM job_queue WHERE status = 'pending' AND queue = ${QUEUE_NAMES.AGENT_JOBS}
      AND org_id = ${orgId} AND error IN (${sql.join(notes.map((note) => sql`${note}`), sql`, `)})) AS waiting,
    EXISTS (SELECT 1 FROM job_queue WHERE id = ${jobId} AND created_at < now() - interval '3 days') AS expired,
    (extract(epoch FROM date_trunc('day', now() AT TIME ZONE 'UTC') + interval '1 day' - now() AT TIME ZONE 'UTC') * 1000)::float8 AS until_reset_ms`);
  const { waiting, expired, until_reset_ms } = rows[0]!;
  if (expired || waiting >= Math.min(MAX_WAITING_WEBHOOK_CALLS, maxDailyActions)) return null;
  // Spread over a minute, so that the calls of all employees do not run in the same moment.
  return Math.min(WAITING_CALL_MS, until_reset_ms) + Math.random() * 60_000;
}

export async function handleEmployeeTrigger(job: JobData): Promise<void> {
  const invocation = job.data as TriggerInvocation;
  const { employee_id, trigger_kind, context, goal, target_space_id } = invocation;
  const orgId = jobOrgId(job);
  if (!orgId || !employee_id) {
    console.warn("[employee-trigger] <redacted> job without a workspace; not delivered");
    return;
  }

  console.log(`[employee-trigger] Queueing <redacted> for employee ${logId(employee_id)}`
  );

  // 1. Load the employee from the job's org and verify it may be woken.
  const [employee] = await db
    .select({
      id: agentEmployees.id, org_id: agentEmployees.org_id, user_id: agentEmployees.user_id,
      is_active: agentEmployees.is_active,
      daily_action_count: currentDailyUsage.daily_action_count, max_daily_actions: agentEmployees.max_daily_actions,
    })
    .from(agentEmployees)
    .where(and(
      eq(agentEmployees.id, employee_id),
      eq(agentEmployees.org_id, orgId),
      // A paused employee keeps a webhook's calls, as it keeps the questions people ask it.
      trigger_kind === 'webhook' ? or(eq(agentEmployees.is_active, true), eq(agentEmployees.is_deleted, false)) : eq(agentEmployees.is_active, true),
      employeeNotPostingOnlyCondition(),
      acceptsTriggerSql({
        kind: trigger_kind,
        context: sql`(${JSON.stringify(context ?? {})}::jsonb)`,
        webhookSlug: typeof context?.webhook_slug === 'string' ? context.webhook_slug : undefined,
      }),
    ))
    .limit(1);

  if (!employee) {
    console.warn(`[employee-trigger] Employee ${logId(employee_id)} not found or inactive, skipping`
    );
    return;
  }

  if (target_space_id) {
    const [space] = await db
      .select({ id: spaces.id })
      .from(spaces)
      .where(and(eq(spaces.id, target_space_id), eq(spaces.org_id, orgId)))
      .limit(1);
    if (!space) {
      console.warn("[employee-trigger] target space for <redacted> not found; skipping");
      return;
    }
  }

  // A call can wait below, so its webhook may have been removed or switched off since it was accepted.
  const webhookSlug = trigger_kind === 'webhook' && typeof context?.webhook_slug === 'string' ? context.webhook_slug : null;
  if (webhookSlug) {
    const [hook] = await db.select({ id: agentWebhooks.id }).from(agentWebhooks).where(and(
      eq(agentWebhooks.slug, webhookSlug), eq(agentWebhooks.org_id, orgId),
      eq(agentWebhooks.agent_employee_id, employee.id), eq(agentWebhooks.enabled, true),
    )).limit(1);
    if (!hook) {
      console.warn("[employee-trigger] webhook of <redacted> is gone or off; skipping");
      return;
    }
  }

  // 2. Action budget gate. The sender of a webhook's call was told it is accepted and does not send it again,
  // so the call waits in the queue.
  if (!employee.is_active || employee.daily_action_count >= employee.max_daily_actions) {
    if (webhookSlug) {
      const paused = `waits while agent ${employee.id} is paused`;
      const limited = `waits for the daily limit of agent ${employee.id}`;
      // Both count together: a call keeps its place when the reason it waits for changes.
      const waitMs = await webhookCallWaitMs(job.id, orgId, [paused, limited], employee.max_daily_actions);
      if (waitMs !== null) throw new RetryLaterJobError(employee.is_active ? limited : paused, waitMs);
    }
    console.warn("[employee-trigger] Employee <redacted> is paused or has exhausted daily action budget"
    );
    return;
  }

  // A stalled or overdue task's trigger names the task. It is stored on an
  // agent action that the workspace's agent activity lists, so it is queued
  // only while the task is unrestricted and the employee may see it, checked
  // now and not only when the nudge was enqueued (lib/task-visibility.ts).
  if ((trigger_kind === 'event:task-stalled' || trigger_kind === 'event:task-overdue') && typeof context?.task_id === 'string') {
    const [current] = await db.select({ id: tasks.id }).from(tasks).where(and(
      eq(tasks.id, context.task_id), eq(tasks.org_id, orgId), eq(tasks.is_deleted, false),
      unrestrictedTaskCondition(), visibleTaskSql(employee.user_id),
    )).limit(1);
    if (!current) return;
  }

  let messageId: string | null = null;
  let payload = context ?? {};
  if (trigger_kind === 'event:task-extract') {
    // The observation and this dispatch are separate jobs. Preserve the source
    // for later reads, and never publish the earlier job's captured preview.
    if (typeof context?.message_id !== 'string' || typeof context.space_id !== 'string'
      || typeof context.author_user_id !== 'string' || context.space_id !== target_space_id) return;
    const [source] = await db.select({ id: messages.id, content: messages.content }).from(messages).where(and(
      eq(messages.id, context.message_id), eq(messages.org_id, orgId), eq(messages.space_id, context.space_id),
      eq(messages.user_id, context.author_user_id), eq(messages.is_deleted, false),
      currentEmployeeMessageAuthoritySql(sql`${orgId}`, sql`${employee.id}`, messages.id),
    )).limit(1);
    if (!source) return;
    messageId = source.id;
    payload = { ...context, message_preview: toPlainText(source.content).slice(0, 500) };
  }

  // 3. Queue an agent_actions row so the BYOA client finds the trigger
  // via `poll_pending_work`. Triggers don't need approval — they're
  // invitations to do work, so tier='auto'.
  try {
    await db.transaction(async tx => {
      if (!await deliveryStillOpen(tx, job, orgId, employee.user_id)) return false;
      await tx.insert(agentActions).values({
        // The job's own id: a job that runs again after it was stored adds nothing.
        id: job.id,
        org_id: employee.org_id,
        // Triggers fire without a human in the loop; attribute to the
        // employee's shadow user so the action shows up under the agent
        // in the audit log.
        user_id: employee.user_id,
        agent_employee_id: employee.id,
        message_id: messageId,
        source: 'trigger',
        action: 'trigger_dispatch',
        params: {
          trigger_kind,
          trigger_payload: payload,
          goal,
          target_space_id: target_space_id ?? null,
        },
        approval_tier: 'auto',
        approval_status: 'pending',
      }).onConflictDoNothing({ target: agentActions.id });
      return true;
    });
  } catch (err) {
    console.error("[employee-trigger] failed to queue <redacted> for <redacted>:"
    );
    throw err; // the queue tries again
  }
}

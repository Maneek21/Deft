import { sql, type SQL } from 'drizzle-orm';
import { agentEmployees, agentWebhooks, triggers } from '@deft/db/schema';
import { currentEmployeeOwnerSql } from './agent-owner-rule.js';
import { personalEmployeeSql } from './agent-personal-program.js';

type TriggerSource = {
  kind?: string | SQL;
  webhookSlug?: string | SQL;
  triggerId?: string | SQL;
  /** Omitted only when listing subscriptions, before there is an event. */
  context?: SQL;
};

/**
 * On agent_employees. For a personal program the live trigger must have
 * been set by its current owner. A subscription or an installed skill on
 * its own has no author. Never take the author from a job or webhook body.
 */
export function acceptsTriggerSql(source: TriggerSource) {
  const kind = sql`(${source.kind ?? null})::text`;
  const id = sql`(${source.triggerId ?? null})::text`;
  const owner = currentEmployeeOwnerSql(agentEmployees.org_id);
  const context = source.context;
  // A subscription alone does not let the rest of the workspace supply
  // personal work. Look up the author of the actual source at delivery.
  const origin = !context ? sql`true` : sql`(case
    when ${kind} = 'member.joined' then ${context}->>'inviter_user_id' = ${owner}
    when ${kind} = 'event:task-extract' then exists (select from messages trigger_message
      where trigger_message.id = ${context}->>'message_id' and trigger_message.org_id = ${agentEmployees.org_id}
        and not trigger_message.is_deleted and trigger_message.user_id = ${owner})
    when ${kind} in ('event:task-stalled', 'event:task-overdue') then exists (select from tasks trigger_task
      where trigger_task.id = ${context}->>'task_id' and trigger_task.org_id = ${agentEmployees.org_id}
        and not trigger_task.is_deleted and trigger_task.created_by = ${owner})
    else ${kind} like 'cron:%' or ${kind} = 'webhook' or ${id} is not null end)`;
  return sql<boolean>`(not ${personalEmployeeSql()} or (${origin} and ${owner} = (case
    when ${id} is not null then (
      select ${triggers.created_by} from ${triggers}
      where ${triggers.org_id} = ${agentEmployees.org_id} and ${triggers.agent_employee_id} = ${agentEmployees.id}
        and ${triggers.id} = ${id} and ${triggers.is_active})
    when ${kind} = 'webhook' then (
      select ${agentWebhooks.created_by} from ${agentWebhooks}
      where ${agentWebhooks.org_id} = ${agentEmployees.org_id} and ${agentWebhooks.agent_employee_id} = ${agentEmployees.id}
        and ${agentWebhooks.slug} = ${source.webhookSlug ?? null} and ${agentWebhooks.enabled})
    when ${kind} = any(${agentEmployees.trigger_subscriptions})
      then ${agentEmployees.heartbeat_overrides}->'trigger_owners'->>${kind}
    end)))`;
}

// On agent_employees. Old settings and old ticks have no proof of consent.
// A new save, a switch off or a takeover also invalidates earlier prompts.
export function acceptsHeartbeatSql(tickRevision?: SQL) {
  const settings = agentEmployees.heartbeat_overrides;
  return sql<boolean>`(not ${personalEmployeeSql()} or (
    ${agentEmployees.heartbeat_enabled}
    and ${settings}->>'heartbeat_owner' = ${currentEmployeeOwnerSql(agentEmployees.org_id)}
    and ${settings}->>'heartbeat_revision' ${tickRevision ? sql`= ${tickRevision}` : sql`is not null`}))`;
}

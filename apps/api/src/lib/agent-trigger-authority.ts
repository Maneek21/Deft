import { sql, type SQL } from 'drizzle-orm';
import { agentActions, agentEmployees, agentWebhooks, triggers } from '@deft/db/schema';
import { currentEmployeeOwnerSql } from './agent-owner-rule.js';
import { personalEmployeeSql } from './agent-personal-program.js';

type TriggerSource = {
  kind?: string | SQL;
  webhookSlug?: string | SQL;
  triggerId?: string | SQL;
};

/**
 * On agent_employees. For a personal program the live trigger must have
 * been set by its current owner. A subscription or an installed skill on
 * its own has no author. Never take the author from a job or webhook body.
 */
export function acceptsTriggerSql(source: TriggerSource) {
  const kind = sql`(${source.kind ?? null})::text`;
  const id = sql`(${source.triggerId ?? null})::text`;
  return sql<boolean>`(not ${personalEmployeeSql()} or ${currentEmployeeOwnerSql(agentEmployees.org_id)} = (case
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
    end))`;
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

/** Older invitations can already be waiting in agent_actions when a personal program connects. */
export function pendingTriggerAllowedSql() {
  return sql`(${agentActions.action} not in ('trigger_dispatch', 'heartbeat_tick') or exists (
    select 1 from ${agentEmployees} where ${agentEmployees.org_id} = ${agentActions.org_id}
      and ${agentEmployees.id} = ${agentActions.agent_employee_id}
      and case when ${agentActions.action} = 'heartbeat_tick'
        then ${acceptsHeartbeatSql(sql`${agentActions.params}->>'heartbeat_revision'`)}
        else ${acceptsTriggerSql({
          kind: sql`${agentActions.params}->>'trigger_kind'`,
          webhookSlug: sql`${agentActions.params}->'trigger_payload'->>'webhook_slug'`,
          triggerId: sql`${agentActions.params}->>'trigger_id'`,
        })} end))`;
}

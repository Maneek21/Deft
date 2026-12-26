import { sql } from 'drizzle-orm';
import { agentPolicyCteAllowsSql, agentPolicyCteSql } from './agent-channel-authority.js';

// Seeing an agent in a room does not grant access to its activity. Check
// the same policy used for requests, in the query that reads the employee.
export function agentDiagnosticsVisibleSql(orgId: string, userId: string) {
  return sql<boolean>`exists (
    select 1 from (${agentPolicyCteSql(sql`${orgId}`, sql`agent_employees.id`)}) visible_agent
    where ${agentPolicyCteAllowsSql('visible_agent', sql`${userId}`)})`;
}

const diagnostics = [
  'unhealthy', 'unhealthy_reason', 'certification_status', 'last_mcp_call_at', 'last_work_outcome_at',
  'trust_level', 'last_verified_at', 'last_heartbeat_at', 'connection_notes',
  'max_daily_actions', 'daily_action_count', 'daily_action_reset_at', 'daily_budget_cents', 'daily_cost_cents',
  'recent_turn_count_24h', 'last_turn_at', 'avg_latency_ms_24h', 'channel_status', 'channel_last_seen_at',
  'channel_last_error', 'channel_has_error', 'has_key',
] as const;

// Apply after computing the access notice and any expanded statistics.
export function agentForViewer<T extends { canUse: boolean }>({ canUse, ...employee }: T) {
  if (!canUse) {
    for (const field of diagnostics) Reflect.deleteProperty(employee, field);
  }
  return employee;
}

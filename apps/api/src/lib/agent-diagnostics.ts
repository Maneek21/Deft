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
  'channel_last_error', 'channel_has_error',
] as const;

/** How much an agent does and when, and what people wrote about its connection and what wakes it. */
const NOT_FOR_GUESTS = [
  'daily_action_count', 'daily_action_reset_at', 'daily_cost_cents', 'last_work_outcome_at', 'updated_at',
  'last_turn_at', 'recent_turn_count_24h', 'avg_latency_ms_24h',
  'connection_notes', 'heartbeat_config', 'heartbeat_overrides', 'trigger_subscriptions',
];
/** An agent as a guest gets it: they share a room with it, and may work with one customer of several. Their own stays whole. */
export function agentForGuest<T extends object>(employee: T, viewer: { guest: boolean; userId: string }): T {
  const { access_profile: profile } = employee as { access_profile?: { owner_user_id?: string | null } };
  return viewer.guest && profile?.owner_user_id !== viewer.userId ? Object.fromEntries(Object.entries(employee).filter(([field]) => !NOT_FOR_GUESTS.includes(field))) as T : employee;
}

// Apply after computing the access notice and any expanded statistics.
export function agentForViewer<T extends { canUse: boolean }>({ canUse, ...employee }: T) {
  if (!canUse) {
    for (const field of diagnostics) Reflect.deleteProperty(employee, field);
  }
  return employee;
}

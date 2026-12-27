import { sql } from 'drizzle-orm';
import { agentPolicyCteAllowsSql, agentPolicyCteSql } from './agent-channel-authority.js';
import type { PeopleViewer } from './people-visibility.js';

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

/** Who an agent is, whether it works and when it was last in touch, as a guest is told of a person. The tools switched off say that it only posts. */
const TOLD_TO_GUESTS = [
  'id', 'org_id', 'user_id', 'name', 'slug', 'avatar_url', 'role', 'job_title', 'runtime_kind', 'is_active', 'is_deleted', 'created_at', 'url',
  'personal_agent', 'management', 'access_profile', 'program_status', 'program_access', 'viewer_can_use', 'disabled_tools',
  'unhealthy', 'certification_status', 'channel_status', 'channel_has_error', 'last_mcp_call_at', 'pending_action_count',
];
const CONTACTS = ['last_mcp_call_at', 'last_heartbeat_at', 'channel_last_seen_at'];
/** Whom it works for: ids, and how many. */
const PROFILE_ELSEWHERE = ['allowed_user_ids', 'allowed_team_ids', 'invoke_summary', 'resource_summary', 'legacy_broad_project_access'];

/**
 * An agent as a guest gets it: they share a room with it, and it may work with one customer of several. How it is set up, how
 * much it does and what was written about it is for the workspace. It names what is sent, so a new column stays private until
 * someone adds it above. Their own stays whole.
 */
export function agentForGuest<T extends object>(row: T, viewer: PeopleViewer): T {
  const all = row as Record<string, unknown>;
  const profile = all.access_profile as { owner_user_id?: string | null } | undefined;
  if (!viewer.guest || profile?.owner_user_id === viewer.userId) return row;
  const told = Object.fromEntries(TOLD_TO_GUESTS.filter((field) => field in all).map((field) => [field, all[field]]));
  if (profile) told.access_profile = Object.fromEntries(Object.entries(profile).filter(([field]) => !PROFILE_ELSEWHERE.includes(field)));
  // One time for all contact: which one it was says what it did.
  if ('last_mcp_call_at' in told) {
    const times = CONTACTS.flatMap((field) => (all[field] ? [new Date(all[field] as string | Date).getTime()] : []));
    told.last_mcp_call_at = times.length ? new Date(Math.max(...times)).toISOString() : null;
  }
  return told as T;
}

/** The same where people are listed or a team is read. How the agent is doing stands in the agent list, for whoever may use it. */
export const agentBesidePeople = <T extends object>(agent: T, viewer: PeopleViewer | null): T =>
  (viewer?.guest ? agentForGuest(agentForViewer({ ...agent, canUse: false }) as unknown as T, viewer) : agent);

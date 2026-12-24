/**
 * What the agents of a workspace did and what Defty's answers used, as counts.
 * Nothing here names an action, a place or a person it was for.
 */
import { and, asc, eq, ne, sql, type SQL } from 'drizzle-orm';
import { agentEmployees, orgMembers, users } from '@deft/db/schema';
import { currentDailyUsage } from './agent-daily-limit.js';
import { managementFor, ownerOnlyAgentUsers } from './agent-management.js';
import { DEFTY_EMAIL, DEFTY_SYSTEM_RUNTIME_KIND } from './defty-identity.js';
import { db } from './db.js';
import { personalAgentRowSql, personalAgentsOnSql } from './personal-agent-rule.js';
import { calendarDayInZone, getOrgTimezone } from './task-dates.js';

/** Work queued for a connected agent, not something an agent did. */
export const QUEUED_WORK_ACTIONS = ['chat_mention', 'heartbeat_tick', 'trigger_dispatch', 'task_assigned', 'delegation_self_report'];

/** `waited`: needed somebody's approval, whatever came of it. `refused`: that person said no. `failed`: ran, or tried to, with an error. */
export type ActionCounts = { actions: number; waited: number; refused: number; failed: number };
type AgentCounts = { last_7_days: ActionCounts; last_30_days: ActionCounts; last_action_at: string | null };

const NONE: ActionCounts = { actions: 0, waited: 0, refused: 0, failed: 0 };
const NO_ACTIONS: AgentCounts = { last_7_days: NONE, last_30_days: NONE, last_action_at: null };

/** ISO text in UTC of a time that Postgres' own now() wrote: it is in the session's zone, as in every comparison with now(). */
const isoUtc = (value: SQL) => sql<string | null>`to_char((${value})::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

/** The stored role of an active person, or null: also for an agent, which has a membership too. */
export async function personRole(orgId: string, userId: string): Promise<string | null> {
  const [membership] = await db.select({ role: orgMembers.role }).from(orgMembers)
    .innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, userId), eq(orgMembers.is_active, true), eq(users.kind, 'human')))
    .limit(1);
  return membership?.role ?? null;
}

// The conditions of agent_action_usage_idx and agent_action_failed_usage_idx
// (upgrade .172.17), written out: with a value or a condition that differs,
// Postgres reads the whole table instead. `source` 'user' is what a person did
// about an agent, such as resetting its count.
const countedAction = sql.raw(`agent_employee_id IS NOT NULL AND (source IS NULL OR source <> 'user')
  AND action NOT IN (${QUEUED_WORK_ACTIONS.map((name) => `'${name}'`).join(', ')})`);

/** The recorded actions of the workspace's agents, or of one of them, by agent. One without any is not in the map. */
export async function agentActionCounts(orgId: string, employeeId?: string): Promise<Map<string, AgentCounts>> {
  const lately = sql`org_id = ${orgId} AND created_at >= now() - interval '30 days' AND ${countedAction}
    ${employeeId === undefined ? sql`` : sql`AND agent_employee_id = ${employeeId}`}`;
  const recent = sql`created_at >= now() - interval '7 days'`;
  type Done = { id: string; recent: boolean; waited: boolean; refused: boolean; n: number; last: string };
  // One after the other: the server has few connections (lib/app-database-pool-budget.ts).
  const done = await db.execute<Done>(sql`
    SELECT agent_employee_id AS id, ${recent} AS recent, approval_status <> 'approved' OR approved_by_user_id IS NOT NULL AS waited,
      approval_status = 'rejected' AS refused, count(*)::int AS n, ${isoUtc(sql`max(created_at)`)} AS last
    FROM agent_actions WHERE ${lately} GROUP BY 1, 2, 3, 4`);
  const failed = await db.execute<{ id: string; recent: boolean; n: number }>(sql`
    SELECT agent_employee_id AS id, ${recent} AS recent, count(*)::int AS n
    FROM agent_actions WHERE ${lately} AND approval_status = 'approved' AND error IS NOT NULL GROUP BY 1, 2`);
  const counts = new Map<string, AgentCounts>();
  const add = (row: { id: string; recent: boolean; n: number }, fields: Array<keyof ActionCounts>) => {
    const agent = counts.get(row.id) ?? { last_7_days: { ...NONE }, last_30_days: { ...NONE }, last_action_at: null };
    counts.set(row.id, agent);
    for (const period of row.recent ? [agent.last_7_days, agent.last_30_days] : [agent.last_30_days]) {
      for (const field of fields) period[field] += row.n;
    }
    return agent;
  };
  for (const row of done.rows) {
    const agent = add(row, ['actions', ...(row.waited ? ['waited' as const] : []), ...(row.refused ? ['refused' as const] : [])]);
    if (!agent.last_action_at || row.last > agent.last_action_at) agent.last_action_at = row.last;
  }
  for (const row of failed.rows) add(row, ['failed']);
  return counts;
}

export type AgentUsage = {
  id: string;
  name: string;
  avatar_url: string | null;
  /** A member's own Claude or Codex. */
  personal: boolean;
  /** 'paused': also a member's own agent while the workspace has those switched off. */
  state: 'paused' | 'stopped' | null;
  /** The count the daily limit is held to, and the limit. */
  today: { actions: number; limit: number } | null;
  last_7_days: ActionCounts | null;
  last_30_days: ActionCounts | null;
  last_active_at: string | null;
  /** Its numbers are for the workspace owner only (lib/agent-management.ts). */
  owner_only: boolean;
};

async function readAgents(orgId: string, employeeId?: string) {
  const agents = await db.select({
    id: agentEmployees.id, name: agentEmployees.name, avatar_url: agentEmployees.avatar_url, user_id: agentEmployees.user_id,
    active: agentEmployees.is_active, stopped: agentEmployees.unhealthy, personal: personalAgentRowSql,
    switched_off: sql<boolean>`(${personalAgentRowSql} and not ${personalAgentsOnSql(agentEmployees.org_id)})`,
    used: currentDailyUsage.daily_action_count, limit: agentEmployees.max_daily_actions,
    called_at: isoUtc(sql`${agentEmployees.last_mcp_call_at}`),
    // A tool call writes this one together with last_mcp_call_at. Later than that, the channel wrote it: from the app, in UTC.
    worked_at: isoUtc(sql`CASE WHEN ${agentEmployees.last_mcp_call_at} IS NULL OR ${agentEmployees.last_work_outcome_at} > ${agentEmployees.last_mcp_call_at}
      THEN ${agentEmployees.last_work_outcome_at} AT TIME ZONE 'UTC' END`),
    seen_at: isoUtc(sql`SELECT max(seen.last_seen_at) FROM agent_channel_connections seen
      WHERE seen.org_id = ${orgId} AND seen.agent_employee_id = ${sql.raw('agent_employees.id')}`),
  }).from(agentEmployees).where(and(
    eq(agentEmployees.org_id, orgId), eq(agentEmployees.is_deleted, false), ne(agentEmployees.runtime_kind, DEFTY_SYSTEM_RUNTIME_KIND),
    employeeId === undefined ? undefined : eq(agentEmployees.id, employeeId),
  )).orderBy(asc(sql`lower(${agentEmployees.name})`), asc(agentEmployees.id));
  const counts = await agentActionCounts(orgId, employeeId);
  return agents.map(({ user_id, active, stopped, switched_off, used, limit, called_at, worked_at, seen_at, ...agent }) => {
    const { last_action_at, ...periods } = counts.get(agent.id) ?? NO_ACTIONS;
    const usage: AgentUsage = {
      ...agent, ...periods, state: stopped ? 'stopped' : active && !switched_off ? null : 'paused', today: { actions: used, limit }, owner_only: false,
      last_active_at: [last_action_at, called_at, worked_at].filter((at) => at !== null).sort().at(-1) ?? null,
    };
    return { usage, userId: user_id, seenAt: seen_at };
  });
}

/**
 * Every agent of the workspace, for an owner or admin. An agent that is or was
 * an owner or admin shows its numbers to the workspace owner only, as on its
 * own page. Of a member's own Claude or Codex they get what the list of agents
 * shows them (today's count and when it was last seen).
 */
export async function workspaceAgentUsage(orgId: string, role: string): Promise<AgentUsage[]> {
  const agents = await readAgents(orgId);
  const ownerOnly = await ownerOnlyAgentUsers(orgId);
  return agents.map(({ usage, userId, seenAt }) => {
    if (!managementFor(role, ownerOnly.has(userId)).can_manage) {
      return { ...usage, today: null, last_7_days: null, last_30_days: null, last_active_at: null, owner_only: true };
    }
    return usage.personal ? { ...usage, last_7_days: null, last_30_days: null, last_active_at: seenAt } : usage;
  });
}

/** One agent in full. The caller decides who may see it. */
export async function oneAgentUsage(orgId: string, employeeId: string): Promise<AgentUsage | null> {
  return (await readAgents(orgId, employeeId))[0]?.usage ?? null;
}

/** When today's counts start again: midnight UTC. */
export function nextDailyReset(now = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
}

export type DeftyTokens = { answers: number; tokens_in: number; tokens_out: number };
export type DeftyUsage = { timezone: string; days: Array<DeftyTokens & { date: string }>; models: Array<DeftyTokens & { model: string }> };

export const DEFTY_USAGE_DAYS = 30;

/**
 * Defty's answers in chat for the last 30 days, today included, in the
 * workspace's time zone. Only an answer whose tokens were recorded counts: a
 * notice that the model could not be reached has none, and other AI work
 * (summaries, writing help, sorting messages) is not recorded anywhere.
 */
export async function deftyUsage(orgId: string, now = new Date()): Promise<DeftyUsage> {
  const timezone = await getOrgTimezone(orgId);
  const dates = Array.from({ length: DEFTY_USAGE_DAYS }, (_, index) => calendarDayInZone(timezone, index - DEFTY_USAGE_DAYS + 1, now));
  const { rows } = await db.execute<{ date: string; model: string | null } & DeftyTokens>(sql`
    SELECT date, model, count(*)::int AS answers, sum(tokens_in)::float8 AS tokens_in, sum(tokens_out)::float8 AS tokens_out
    FROM (
      SELECT to_char(m.created_at::timestamptz AT TIME ZONE ${timezone}, 'YYYY-MM-DD') AS date, reply.model,
        CASE WHEN jsonb_typeof(reply.tokens_in) = 'number' THEN reply.tokens_in::numeric ELSE 0 END AS tokens_in,
        CASE WHEN jsonb_typeof(reply.tokens_out) = 'number' THEN reply.tokens_out::numeric ELSE 0 END AS tokens_out
      FROM messages m
      -- Read once: this metadata also holds everything the answer looked up.
      CROSS JOIN LATERAL jsonb_to_record(CASE WHEN jsonb_typeof(m.metadata) = 'object' THEN m.metadata END)
        AS reply(model text, tokens_in jsonb, tokens_out jsonb)
      WHERE m.org_id = ${orgId} AND m.user_id = (SELECT id FROM users WHERE email = ${DEFTY_EMAIL})
        AND m.created_at >= (${dates[0]}::timestamp AT TIME ZONE ${timezone})
        -- The condition of message_agent_reply_usage_idx (upgrade .172.17), written out.
        AND m.metadata -> 'is_agent_reply' = 'true'::jsonb
    ) answers
    WHERE tokens_in + tokens_out > 0
    GROUP BY date, model`);

  const days = new Map(dates.map((date) => [date, { date, answers: 0, tokens_in: 0, tokens_out: 0 }]));
  const models = new Map<string, DeftyTokens & { model: string }>();
  for (const row of rows) {
    const day = days.get(row.date);
    if (!day) continue;
    const name = row.model?.trim() || 'Unknown';
    const model = models.get(name) ?? { model: name, answers: 0, tokens_in: 0, tokens_out: 0 };
    models.set(name, model);
    for (const total of [day, model]) {
      total.answers += row.answers;
      total.tokens_in += row.tokens_in;
      total.tokens_out += row.tokens_out;
    }
  }
  return { timezone, days: [...days.values()], models: [...models.values()].sort((a, b) => b.answers - a.answers || a.model.localeCompare(b.model)) };
}

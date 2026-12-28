import { employeeOwnerSql } from './agent-owner-rule.js';
import { personalAgentRowSql } from './personal-agent-rule.js';
import { and, eq, sql } from 'drizzle-orm';
import { agentChannelConnections, agentEmployees, notifications, orgMembers } from '@deft/db/schema';
import { db, type DbTransaction } from './db.js';

const utcDay = sql`date_trunc('day', now() AT TIME ZONE 'UTC')`;
export const nextDailyResetIso = sql<string>`to_char(${utcDay} + interval '1 day', 'YYYY-MM-DD"T00:00:00Z"')`;
// Explicit reset stamps use UTC. created_at uses the session's wall clock
// because PostgreSQL casts its default now() into timestamp without time zone.
const sessionMidnight = sql`(${utcDay} AT TIME ZONE 'UTC')::timestamp`;
const resetDue = (resetAt: ReturnType<typeof sql>, createdAt: ReturnType<typeof sql>) =>
  sql`coalesce(${resetAt} < ${utcDay}, ${createdAt} < ${sessionMidnight})`;
// Membership joins also have a created_at column.
export const dailyResetDue = resetDue(sql`${agentEmployees.daily_action_reset_at}`, sql`${agentEmployees.created_at}`);
export const atDailyLimit = (agent: ReturnType<typeof sql>) => sql`(${agent}.daily_action_count >= ${agent}.max_daily_actions
  AND NOT ${resetDue(sql`${agent}.daily_action_reset_at`, sql`${agent}.created_at`)})`;
// A charge may reach the row before the midnight worker. Keep it in the new day.
export const nextDailyCount = sql`CASE WHEN ${dailyResetDue} THEN 1 ELSE daily_action_count + 1 END`;
export const nextDailyCost = sql<number>`CASE WHEN ${dailyResetDue} THEN 0 ELSE daily_cost_cents END`;
export const nextResetAt = sql`CASE WHEN ${dailyResetDue} THEN ${utcDay} ELSE daily_action_reset_at END`;

// A read can also beat the midnight job. Use the same day boundary as a charge.
export const currentDailyUsage = {
  daily_action_count: sql<number>`CASE WHEN ${dailyResetDue} THEN 0 ELSE daily_action_count END`,
  daily_cost_cents: nextDailyCost,
};

/** What the person who asked is told. The agent is not offline: the work waits for the daily reset, or for `raisedBy` (null: nobody can). */
export const dailyLimitLine = (agentName: string, raisedBy: string | null = 'an owner or admin') =>
  `${agentName} has reached today's limit and will continue after the daily reset${raisedBy === null ? '' : `, or when ${raisedBy} ${raisedBy === 'you' ? 'raise' : 'raises'} it`}.`;

export const unansweredWorkSql = (event: ReturnType<typeof sql>) => sql`NOT (${event}.payload ? 'manual_answer_id')`;
/**
 * The agent has answered it, and knew it: the request was handed out, or the message named it. Otherwise the mark is
 * a guess about a request the agent may never have seen, and says so (`recordManualAnswer`). Earlier marks don't: they count.
 */
export const answeredRequestSql = (event: ReturnType<typeof sql>) =>
  sql`(${event}.payload ? 'manual_answer_id' AND (${event}.delivery_count > 0 OR NOT (${event}.payload ? 'manual_answer_guessed')))`;

/** The payload of a request that is handed out: a mark that was only a guess goes, because the agent sees the request now. */
export const payloadHandedOutSql = (event: ReturnType<typeof sql>) => sql`${event}.payload - 'manual_answer_id' - 'manual_answer_guessed'`;

// Private questions have the same pending action as questions with a room
// line. They must still be found when the agent changes state or answers.
const openQuestionSql = (unanswered: ReturnType<typeof sql>) => sql`e.status IN ('pending', 'delivered', 'running', 'acknowledged', 'approval_pending')
  AND ${unanswered} AND (NOT line.is_deleted OR e.payload->>'pending_action_id' IS NOT NULL)`;
export const openQuestion = openQuestionSql(unansweredWorkSql(sql`e`));
/** Also one that a message only seemed to answer. */
export const questionToAnswer = openQuestionSql(sql`NOT ${answeredRequestSql(sql`e`)}`);

/**
 * Hold work while an agent is stopped or at its daily limit. Otherwise its
 * program would keep taking work it cannot answer. Connection checks pass.
 */
export const canTakeWorkSql = (event: ReturnType<typeof sql>, employee: ReturnType<typeof sql>, unanswered = unansweredWorkSql(event)) =>
  sql`(${event}.kind = 'certification.challenge' OR (${unanswered} AND NOT ${employee}.unhealthy AND NOT ${atDailyLimit(employee)}))`;

/** Serialise pollers on the employee, then count claims in the fresh statement snapshot. */
export async function remainingWorkSlots(tx: DbTransaction, orgId: string, employeeId: string) {
  const [agent] = await tx.select({ used: currentDailyUsage.daily_action_count, limit: agentEmployees.max_daily_actions })
    .from(agentEmployees).where(and(eq(agentEmployees.id, employeeId), eq(agentEmployees.org_id, orgId))).for('no key update');
  if (!agent || agent.limit <= agent.used) return 0;
  const { rows } = await tx.execute<{ busy: number }>(sql`SELECT count(*)::int AS busy FROM agent_channel_events
    WHERE org_id = ${orgId} AND agent_employee_id = ${employeeId} AND kind <> 'certification.challenge' AND ${unansweredWorkSql(sql`agent_channel_events`)}
      AND status IN ('delivered','running','approval_pending','acknowledged')
      AND (lease_expires_at > now() OR (status = 'acknowledged' AND claim_token IS NULL
        AND (payload->>'accepted_until')::timestamp > now()))`);
  return Math.max(0, agent.limit - agent.used - rows[0]!.busy);
}

/** Refund only this count, returning whether held questions can now go out. */
export async function returnDailyAction(orgId: string, employeeId: string, chargedAt: string, writer: DbTransaction | typeof db = db) {
  const [row] = await writer.update(agentEmployees)
    .set({ daily_action_count: sql`${agentEmployees.daily_action_count} - 1` })
    .where(and(eq(agentEmployees.id, employeeId), eq(agentEmployees.org_id, orgId),
      sql`${agentEmployees.daily_action_count} > 0 AND (${agentEmployees.daily_action_reset_at} IS NULL
        OR ${agentEmployees.daily_action_reset_at} <= ${chargedAt}::timestamp)`))
    .returning({ freed: sql<boolean>`daily_action_count = max_daily_actions - 1` });
  return row?.freed ?? false;
}

/** Settle the charge at the tool boundary, before response formatting or auditing can fail. */
export async function runChargedTool<T extends { isError?: boolean }>(
  orgId: string, employeeId: string, charge: { chargedAt: string; count: number; limit: number } | undefined, run: () => Promise<T>,
) {
  let completed = false;
  try {
    const result = await run();
    completed = !result.isError;
    return result;
  } finally {
    if (charge && (completed ? charge.count === charge.limit : await returnDailyAction(orgId, employeeId, charge.chargedAt))) {
      const { refreshDeliveryLines } = await import('./agent-delivery-line.js');
      await refreshDeliveryLines(orgId, employeeId);
    }
  }
}

export const tellAdminsOfDailyLimit = (orgId: string, employeeId: string) => tellAgentAdmins(orgId, employeeId, 'limit');

/** One notice per admin, even when several questions change at once. */
export async function tellAgentAdmins(orgId: string, employeeId: string, reason: 'limit' | 'offline') {
  const offline = reason === 'offline';
  const subtype = offline ? 'agent_runtime_offline' : 'agent_daily_limit';
  const notices = await db.transaction(async (tx) => {
    // Calls refused at the same moment tell them once.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${subtype}:${employeeId}`}, 0))`);
    if (offline) await tx.update(agentChannelConnections).set({ status: 'disconnected', updated_at: new Date() })
      .where(and(eq(agentChannelConnections.org_id, orgId), eq(agentChannelConnections.agent_employee_id, employeeId),
        eq(agentChannelConnections.status, 'connected'), sql`last_seen_at <= now() - interval '3 minutes'`));
    const admins = await tx.select({ id: orgMembers.user_id, agent: agentEmployees.name, personal: personalAgentRowSql })
      .from(orgMembers)
      .innerJoin(agentEmployees, and(eq(agentEmployees.id, employeeId), eq(agentEmployees.org_id, orgMembers.org_id)))
      .where(and(
        eq(orgMembers.org_id, orgId),
        eq(orgMembers.is_active, true),
        // About a member's own Claude or Codex only that member is told.
        sql`(CASE WHEN ${personalAgentRowSql} THEN ${orgMembers.user_id} = ${employeeOwnerSql(orgId)} ELSE ${orgMembers.role} IN ('owner', 'admin') END)`,
        offline ? sql`NOT EXISTS (SELECT 1 FROM agent_channel_connections live WHERE live.org_id = ${orgId}
          AND live.agent_employee_id = ${employeeId} AND live.last_seen_at > now() - interval '3 minutes')` : and(
          atDailyLimit(sql`${agentEmployees}`),
          sql`EXISTS (SELECT 1 FROM agent_channel_events e
            LEFT JOIN messages line ON line.id = 'agent-line:' || e.id AND line.org_id = e.org_id
            WHERE e.org_id = ${orgId} AND e.agent_employee_id = ${employeeId}
              AND e.kind = 'message.created' AND ${openQuestion})`,
        ),
        sql`NOT EXISTS (SELECT 1 FROM notifications told
          WHERE told.org_id = ${orgId} AND told.user_id = ${orgMembers.user_id} AND told.type = 'system'
            AND told.metadata->>'subtype' = ${subtype} AND told.metadata->>'agent_employee_id' = ${employeeId}
            AND told.created_at >= ${offline ? sql`now() - interval '24 hours'` : sessionMidnight})`,
      ));
    if (admins.length === 0) return [];
    return tx.insert(notifications).values(admins.map((admin) => ({
      org_id: orgId,
      user_id: admin.id,
      type: 'system' as const,
      title: offline ? `${admin.agent} is offline` : `${admin.agent} has reached today's limit`,
      body: offline ? 'New work will be delivered when the agent checks in.' : admin.personal ? 'It continues after the daily reset.' : 'It continues after the daily reset. Raise its daily limit to let it continue now.',
      link: admin.personal ? '/settings/mcp-access' : `/settings/agent-employees/${employeeId}/${offline ? 'developer' : 'heartbeats'}`,
      metadata: { subtype, agent_employee_id: employeeId },
    }))).returning();
  });
  if (notices.length === 0) return;
  const { syncNotificationToAttention } = await import('./attention.js');
  for (const notice of notices) await syncNotificationToAttention(notice, { deliver: false }).catch(() => console.warn('[agent-notice] notice attention copy failed'));
}

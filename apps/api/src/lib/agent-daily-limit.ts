import { and, eq, sql } from 'drizzle-orm';
import { agentEmployees, notifications, orgMembers } from '@deft/db/schema';
import { db, type DbTransaction } from './db.js';

/** What the person who asked is told. The agent is not offline: the work waits for the daily reset, or for an admin. */
export const dailyLimitLine = (agentName: string) =>
  `${agentName} has reached today's limit and will continue tomorrow, or when an admin raises it.`;

/**
 * Hold work while an agent is stopped or at its daily limit. Otherwise its
 * program would keep taking work it cannot answer. Connection checks pass.
 */
export const canTakeWorkSql = (event: ReturnType<typeof sql>, employee: ReturnType<typeof sql>) =>
  sql`(${event}.kind = 'certification.challenge' OR (NOT ${employee}.unhealthy AND ${employee}.daily_action_count < ${employee}.max_daily_actions))`;

/** Serialise pollers on the employee, then count claims in the fresh statement snapshot. */
export async function remainingWorkSlots(tx: DbTransaction, orgId: string, employeeId: string) {
  const [agent] = await tx.select({ used: agentEmployees.daily_action_count, limit: agentEmployees.max_daily_actions })
    .from(agentEmployees).where(and(eq(agentEmployees.id, employeeId), eq(agentEmployees.org_id, orgId))).for('no key update');
  if (!agent || agent.limit <= agent.used) return 0;
  const { rows } = await tx.execute<{ busy: number }>(sql`SELECT count(*)::int AS busy FROM agent_channel_events
    WHERE org_id = ${orgId} AND agent_employee_id = ${employeeId} AND kind <> 'certification.challenge'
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
  orgId: string, employeeId: string, chargedAt: string | undefined, run: () => Promise<T>,
) {
  let completed = false;
  try {
    const result = await run();
    completed = !result.isError;
    return result;
  } finally {
    if (chargedAt && !completed && await returnDailyAction(orgId, employeeId, chargedAt)) {
      const { refreshDeliveryLines } = await import('./agent-delivery-line.js');
      await refreshDeliveryLines(orgId, employeeId);
    }
  }
}

/** Tells the workspace's owners and admins that an agent has reached its daily limit, once a day. */
export async function tellAdminsOfDailyLimit(orgId: string, employeeId: string): Promise<void> {
  await db.transaction(async (tx) => {
    // Calls refused at the same moment tell them once.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-daily-limit:${employeeId}`}, 0))`);
    const admins = await tx.select({ id: orgMembers.user_id, agent: agentEmployees.name })
      .from(orgMembers)
      .innerJoin(agentEmployees, and(eq(agentEmployees.id, employeeId), eq(agentEmployees.org_id, orgMembers.org_id)))
      .where(and(
        eq(orgMembers.org_id, orgId),
        eq(orgMembers.is_active, true),
        sql`${orgMembers.role} IN ('owner', 'admin')`,
        // The counters start again at midnight.
        sql`NOT EXISTS (SELECT 1 FROM notifications told
          WHERE told.org_id = ${orgId} AND told.user_id = ${orgMembers.user_id} AND told.type = 'system'
            AND told.metadata->>'subtype' = 'agent_daily_limit' AND told.metadata->>'agent_employee_id' = ${employeeId}
            AND told.created_at >= date_trunc('day', now()))`,
      ));
    if (admins.length === 0) return;
    await tx.insert(notifications).values(admins.map((admin) => ({
      org_id: orgId,
      user_id: admin.id,
      type: 'system' as const,
      title: `${admin.agent} has reached today's limit`,
      body: 'It continues tomorrow. Raise its daily limit to let it continue now.',
      link: `/settings/agent-employees/${employeeId}/heartbeats`,
      metadata: { subtype: 'agent_daily_limit', agent_employee_id: employeeId },
    })));
  });
}

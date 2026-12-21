import { and, eq, sql } from 'drizzle-orm';
import { agentEmployees, notifications, orgMembers } from '@deft/db/schema';
import { db } from './db.js';

/** What the person who asked is told. The agent is not offline: the work waits for the daily reset, or for an admin. */
export const dailyLimitLine = (agentName: string) =>
  `${agentName} has reached today's limit and will continue tomorrow, or when an admin raises it.`;

/**
 * Whether an event may be handed to its agent today. While the agent has used
 * its actions for the day its work is held: its program would do it, be refused
 * the answer, and take it again a moment later. Checks of the connection pass.
 */
export const withinDailyLimitSql = (event: ReturnType<typeof sql>, employee: ReturnType<typeof sql>) =>
  sql`(${event}.kind = 'certification.challenge' OR ${employee}.daily_action_count < ${employee}.max_daily_actions)`;

/** An answer that did nothing (it failed, or only says that the run did) gives its action back. */
export async function returnDailyAction(orgId: string, employeeId: string): Promise<void> {
  await db.update(agentEmployees)
    .set({ daily_action_count: sql`greatest(${agentEmployees.daily_action_count} - 1, 0)` })
    .where(and(eq(agentEmployees.id, employeeId), eq(agentEmployees.org_id, orgId)));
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

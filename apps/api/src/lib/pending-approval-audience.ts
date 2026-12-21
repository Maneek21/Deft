/**
 * Approvals a viewer can review, for the surfaces that present pending agent
 * actions as approvals for the viewer to act on (the Inbox approval list and
 * its count, the team "Approvals" count, an agent employee's pending count).
 *
 * All queues follow the web review gate. Additional live App Run checks
 * determine the buttons on individual releases.
 *
 * Activity feeds and action history are reads, not review queues: they use
 * the read audience (module-action-visibility.ts), not this predicate.
 */
import { and, eq, inArray, notInArray, sql, type SQL } from 'drizzle-orm';
import { agentActions } from '@deft/db/schema';
import { db } from './db.js';
import { reviewableActionSql } from './agent-action-review-gate.js';
import { actionReviewerCandidateSql, withActionRequesterSql } from './agent-action-requester.js';

export const SPECIAL_APPROVAL_ACTIONS = ['app_run_invoke', 'app_record_mirror_nominate'] as const;

type Viewer = { id: string; org_id: string; role?: string };

/** CASE keeps the full gate behind the cheaper candidate check. */
export function pendingApprovalSql(viewer: Viewer, teamMembers?: string[]): SQL {
  return and(
    eq(agentActions.org_id, viewer.org_id),
    eq(agentActions.approval_status, 'pending'),
    inArray(agentActions.approval_tier, ['quick', 'full']),
    withActionRequesterSql((requester) => and(
      teamMembers ? inArray(requester, teamMembers) : undefined,
      sql`(CASE WHEN ${actionReviewerCandidateSql(viewer.id, viewer.org_id, requester)}
        THEN ${reviewableActionSql(viewer, undefined, requester)} ELSE false END)`,
    )!),
  )!;
}

export function ordinaryPendingApprovalSql(viewer: Viewer): SQL {
  return and(pendingApprovalSql(viewer), notInArray(agentActions.action, [...SPECIAL_APPROVAL_ACTIONS]))!;
}

export async function reviewableApprovalCountsByEmployee(
  viewer: Viewer,
  employeeIds?: readonly string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (employeeIds && employeeIds.length === 0) return counts;
  const rows = await db
    .select({ employee_id: agentActions.agent_employee_id, count: sql<number>`count(*)::int` })
    .from(agentActions)
    .where(and(
      pendingApprovalSql(viewer),
      employeeIds
        ? inArray(agentActions.agent_employee_id, [...employeeIds])
        : sql`${agentActions.agent_employee_id} IS NOT NULL`,
    ))
    .groupBy(agentActions.agent_employee_id);
  for (const row of rows) if (row.employee_id) counts.set(row.employee_id, Number(row.count));
  return counts;
}

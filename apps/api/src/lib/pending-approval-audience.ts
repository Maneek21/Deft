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
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { agentActions, orgMembers, users } from '@deft/db/schema';
import { db } from './db.js';
import { ONE_SNAPSHOT } from './agent-action-rule-scope.js';
import { readReviewGateScope, reviewableActionSql, type ReviewGateScope } from './agent-action-review-gate.js';
import { actionReviewerCandidateSql, withActionRequesterSql } from './agent-action-requester.js';

export const SPECIAL_APPROVAL_ACTIONS = ['app_run_invoke', 'app_record_mirror_nominate'] as const;

type Viewer = { id: string; org_id: string; role?: string };

/** The workspace's actions that wait for a decision, whoever reviews them. */
export const waitingApprovalSql = (orgId: string): SQL => and(
  eq(agentActions.org_id, orgId),
  eq(agentActions.approval_status, 'pending'),
  inArray(agentActions.approval_tier, ['quick', 'full']),
)!;

/**
 * CASE keeps the full gate behind the cheaper candidate check. `scope` (read
 * on the same snapshot from the actions the statement lists) leaves out the
 * checks they do not need, and an action outside it is not listed.
 */
export function pendingApprovalSql(viewer: Viewer, teamMembers?: string[], scope?: ReviewGateScope): SQL {
  return and(
    waitingApprovalSql(viewer.org_id),
    withActionRequesterSql((requester) => and(
      teamMembers ? inArray(requester.id, teamMembers) : undefined,
      sql`(CASE WHEN ${actionReviewerCandidateSql(viewer.id, viewer.org_id, requester.id)}
        THEN ${reviewableActionSql(viewer, scope, requester)} ELSE false END)`,
    )!, scope && !scope.employeeActions ? 'defty' : 'any'),
  )!;
}

/**
 * Whether an owner or admin could review what Defty proposes for a guest in this room, asked before there is an
 * action: the review gate wants a reviewer who reads its room and the one of the message it cites (sourceMessageRoomSql).
 */
export async function ownerOrAdminReviewsFrom(orgId: string, spaceId: string, sourceMessageId?: string | null): Promise<boolean> {
  const [reviewer] = await db.select({ id: orgMembers.id }).from(orgMembers)
    .innerJoin(users, and(eq(users.id, orgMembers.user_id), eq(users.kind, 'human')))
    .where(and(
      eq(orgMembers.org_id, orgId), eq(orgMembers.is_active, true), inArray(orgMembers.role, ['owner', 'admin']),
      sql`NOT EXISTS (SELECT 1 FROM spaces room
        WHERE room.org_id = ${orgId}
          AND (room.id = ${spaceId} OR room.id = (SELECT cited.space_id FROM messages cited WHERE cited.id = ${sourceMessageId ?? null} AND cited.org_id = ${orgId}))
          AND (room.is_archived OR (room.type <> 'public'
            AND NOT EXISTS (SELECT 1 FROM space_members seat WHERE seat.space_id = room.id AND seat.user_id = ${orgMembers.user_id}))))`,
    )).limit(1);
  return Boolean(reviewer);
}

export async function reviewableApprovalCountsByEmployee(
  viewer: Viewer,
  employeeIds?: readonly string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (employeeIds && employeeIds.length === 0) return counts;
  const ofEmployee = employeeIds
    ? inArray(agentActions.agent_employee_id, [...employeeIds])
    : sql`${agentActions.agent_employee_id} IS NOT NULL`;
  const rows = await db.transaction(async (tx) => {
    const scope = await readReviewGateScope(tx, sql`FROM ${agentActions} WHERE ${and(waitingApprovalSql(viewer.org_id), ofEmployee)}`);
    if (scope.empty) return [];
    return tx
      .select({ employee_id: agentActions.agent_employee_id, count: sql<number>`count(*)::int` })
      .from(agentActions)
      .where(and(pendingApprovalSql(viewer, undefined, scope), ofEmployee))
      .groupBy(agentActions.agent_employee_id);
  }, ONE_SNAPSHOT);
  for (const row of rows) if (row.employee_id) counts.set(row.employee_id, Number(row.count));
  return counts;
}

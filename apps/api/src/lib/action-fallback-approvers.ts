/**
 * Early fallback approver assignment for pending actions whose original asker
 * can no longer review them (inactive human, guest, or agent without an active
 * human asker).
 *
 * When an active human owner or admin opens a review/triage surface or decides
 * a pending action, eligible actions are assigned to ALL active human owners
 * and admins of the workspace in one batch before content visibility is read
 * or the decision is recorded.
 *
 * All-or-nothing rule: every active human owner/admin of the workspace must
 * pass the action's room, source, capture, and target checks
 * (`reviewableActionSql` and `actionTargetsReadableSql`), or zero rows are
 * inserted for that action. Assigning only a subset would populate
 * `agent_action_approvers` and cause `reviewGateSql` to narrow who can decide
 * the action.
 */
import { and, asc, eq, inArray, ne, sql, type SQL } from 'drizzle-orm';
import { agentActionApprovers, agentActions } from '@deft/db/schema';
import { actionRequesterIdSql, bindRequesterSql, boundRequester } from './agent-action-requester.js';
import { reviewableActionSql } from './agent-action-review-gate.js';
import { readActionRuleScope } from './agent-action-rule-scope.js';
import { answersOnlyItsOwnerSql } from './agent-personal-program.js';
import { db } from './db.js';
import { DEADLOCK_ATTEMPTS, isDeadlock } from './deadlock.js';
import { actionNamesWikiSql, actionSinceWikiReadersSql, actionTargetsReadableSql, namedWiki, planTasksReadableSql } from './module-action-visibility.js';
import { isPersonalAgentSql } from './personal-agent-rule.js';

export type FallbackViewer = {
  id: string;
  org_id: string;
  role?: string | null;
};

export type WriteTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

class IncompleteAssignment extends Error {}

/** Fast pre-check: members and guests never trigger fallback assignment. */
export function mayTriggerFallbackAssignment(viewer: Pick<FallbackViewer, 'role'>): boolean {
  return viewer.role == null || viewer.role === 'owner' || viewer.role === 'admin';
}

// The scope, both permission checks, assignment and any page content must
// describe the same snapshot. On a conflicting decision or assignment,
// PostgreSQL can abort a repeatable read. Retry the whole transaction.
export async function withFallbackSnapshot<T>(run: (tx: WriteTx, assign: boolean) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.transaction((tx) => run(tx, true), { isolationLevel: 'repeatable read' });
    } catch (error) {
      let conflict = error instanceof IncompleteAssignment || isDeadlock(error);
      for (let cause = error, depth = 0; cause instanceof Error && depth < 4; cause = cause.cause, depth++) {
        if ('code' in cause && cause.code === '40001') conflict = true;
      }
      if (!conflict) throw error;
      // A busy request can wait for the next page. Finish this one on a
      // fresh snapshot without trying to assign it again.
      if (attempt >= DEADLOCK_ATTEMPTS) {
        return db.transaction((tx) => run(tx, false), { isolationLevel: 'repeatable read', accessMode: 'read only' });
      }
      await new Promise((resolve) => setTimeout(resolve, 20 * attempt + Math.floor(Math.random() * 40)));
    }
  }
}

function withoutActiveAsker(requester: SQL) {
  return sql`NOT EXISTS (
    SELECT 1 FROM users fallback_asker_u
    INNER JOIN org_members fallback_asker_m ON fallback_asker_m.user_id = fallback_asker_u.id
    WHERE fallback_asker_u.id = ${requester}
      AND fallback_asker_m.org_id = ${agentActions.org_id}
      AND fallback_asker_m.is_active = true
      AND fallback_asker_m.role IN ('owner', 'admin', 'member')
      AND fallback_asker_u.is_agent = false
      AND fallback_asker_u.kind = 'human'
  )`;
}

/**
 * Evaluates which actions in `candidateIds` are eligible for all-or-nothing
 * fallback assignment across `adminIds` (all active human owners/admins of
 * `orgId`, including the viewer). A former assignee can still have a row.
 *
 * Split into two batched statements (review gate first, then target
 * readability) so PostgreSQL never plans both rule families in one statement.
 */
async function selectEligibleFallbackActionIds(
  tx: WriteTx,
  orgId: string,
  adminIds: readonly string[],
  candidateIds: readonly string[],
): Promise<string[]> {
  if (adminIds.length === 0 || candidateIds.length === 0) return [];
  const among = (ids: readonly string[]) =>
    sql`${agentActions.org_id} = ${orgId} AND ${agentActions.id} = ANY(${sql.param([...ids])}::text[])`;

  const scope = await readActionRuleScope(tx, sql`FROM ${agentActions} WHERE ${among(candidateIds)}`);
  if (!scope) return [];

  // Statement 1: non-personal, no active human owner/admin/member asker, no
  // existing assignment to a reviewer we would insert, and
  // EVERY active human owner/admin passes `reviewableActionSql`.
  const gateResult = await tx.execute(sql`
    SELECT ${agentActions.id} AS id
    FROM ${agentActions}
    CROSS JOIN LATERAL ${bindRequesterSql('fallback_req', scope.gate.employeeActions ? 'any' : 'defty')}
    CROSS JOIN unnest(${sql.param([...adminIds])}::text[]) AS fallback_admin(user_id)
    WHERE ${among(candidateIds)}
      AND ${agentActions.approval_status} = 'pending'
      AND ${inArray(agentActions.approval_tier, ['quick', 'full'])}
      AND ${agentActions.action} <> 'edit_document'
      AND NOT EXISTS (
        SELECT 1 FROM ${agentActionApprovers} assigned_admin
        WHERE assigned_admin.org_id = ${orgId} AND assigned_admin.action_id = ${agentActions.id}
          AND assigned_admin.user_id = ANY(${sql.param([...adminIds])}::text[])
      )
      AND NOT EXISTS (
        SELECT 1 FROM agent_employees fallback_agent
        WHERE fallback_agent.org_id = ${agentActions.org_id}
          AND fallback_agent.id = ${agentActions.agent_employee_id}
          AND (
            ${isPersonalAgentSql(sql`fallback_agent.heartbeat_overrides`)}
            OR ${answersOnlyItsOwnerSql({
              orgId: sql`fallback_agent.org_id`,
              employeeId: sql`fallback_agent.id`,
              runtimeKind: sql`fallback_agent.runtime_kind`,
            })}
          )
      )
      AND ${withoutActiveAsker(boundRequester('fallback_req').id)}
    GROUP BY ${agentActions.id}
    HAVING count(*) = ${adminIds.length}
      AND bool_and(COALESCE(${reviewableActionSql(
        { id: sql.raw('fallback_admin.user_id'), org_id: orgId, role: 'admin' },
        scope.gate,
        boundRequester('fallback_req'),
      )}, false))
    ORDER BY ${agentActions.id}
  `);

  const gatePassedIds = (gateResult.rows as Array<{ id: string }>).map((row) => row.id);
  if (gatePassedIds.length === 0) return [];

  // Assignment outlives the decision. Respect page history and the plan's
  // tasks even when the pending request itself is open to every reviewer.
  const reader = sql.raw('fallback_admin.user_id');
  const history = scope.knowledge ? actionSinceWikiReadersSql(orgId) : sql`NOT ${actionNamesWikiSql()}`;
  const plan = scope.plans ? planTasksReadableSql(reader) : sql`${agentActions.plan_id} IS NULL`;
  const targetResult = await tx.execute(sql`
    SELECT ${agentActions.id} AS id
    FROM ${agentActions}
    CROSS JOIN unnest(${sql.param(adminIds)}::text[]) AS fallback_admin(user_id)
    WHERE ${among(gatePassedIds)} AND ${history}
    GROUP BY ${agentActions.id}
    HAVING count(*) = ${adminIds.length}
      AND bool_and(COALESCE(${actionTargetsReadableSql(reader, scope.targets)} AND ${plan}, false))
    ORDER BY ${agentActions.id}
  `);

  const eligible = (targetResult.rows as Array<{ id: string }>).map((row) => row.id);
  if (!eligible.length) return [];
  // Always lock in membership, action, page order. Only rows we will
  // assign need to wait for a concurrent decision.
  await tx.select({ id: agentActions.id }).from(agentActions)
    .where(and(eq(agentActions.org_id, orgId), inArray(agentActions.id, eligible)))
    .orderBy(asc(agentActions.id)).for('share');
  if (scope.knowledge) {
    // Changing a page's readers updates that page and its log together.
    // Lock the named pages before assigning. A concurrent change since
    // the history check invalidates this repeatable-read snapshot.
    const { pageIds, slugs } = namedWiki();
    await tx.execute(sql`SELECT page.id FROM wiki_pages page
      WHERE page.org_id = ${orgId} AND EXISTS (
        SELECT 1 FROM ${agentActions} WHERE ${among(eligible)}
          AND (page.id IN (${sql.join(pageIds, sql`, `)}) OR page.slug IN (${sql.join(slugs, sql`, `)}))
      ) ORDER BY page.id FOR SHARE OF page`);
  }
  return eligible;
}

/** Home already reads the page. Use the same inexpensive test there to
 * avoid another round trip when no row needs fallback assignment. */
export function fallbackCandidateSql(viewer: FallbackViewer) {
  if (!mayTriggerFallbackAssignment(viewer)) return sql<boolean>`false`;
  return sql<boolean>`COALESCE(${and(
    eq(agentActions.approval_status, 'pending'),
    inArray(agentActions.approval_tier, ['quick', 'full']),
    // A request without an employee has a cheap, exact requester rule.
    // Skip the normal case before locking or planning the full gate.
    sql`(${agentActions.agent_employee_id} IS NOT NULL OR ${withoutActiveAsker(actionRequesterIdSql(undefined, 'defty'))})`,
    ne(agentActions.action, 'edit_document'),
    // The unique key is (action_id, user_id), irrespective of workspace.
    // Even a mismatched legacy row blocks assignment of this workspace's
    // action. Never use it to grant access or change it.
    sql`NOT EXISTS (
      SELECT 1 FROM ${agentActionApprovers} prior
      WHERE prior.action_id = ${agentActions.id}
        AND (prior.org_id <> ${agentActions.org_id} OR prior.user_id = ${viewer.id})
    )`,
  )}, false)`;
}

/** Assign only the pending actions selected for this page or decision. */
export async function ensureFallbackActionApprovers(
  viewer: FallbackViewer,
  actionIds: readonly string[],
  tx?: WriteTx,
): Promise<void> {
  if (actionIds.length === 0 || !mayTriggerFallbackAssignment(viewer)) return;
  if (!tx) return withFallbackSnapshot(async (snapshot, assign) => {
    if (assign) await ensureFallbackActionApprovers(viewer, actionIds, snapshot);
  });

  const preFiltered = await tx
    .select({ id: agentActions.id })
    .from(agentActions)
    .where(and(
      eq(agentActions.org_id, viewer.org_id),
      inArray(agentActions.id, [...new Set(actionIds)]),
      fallbackCandidateSql(viewer),
    ))
    .orderBy(asc(agentActions.id));
  if (preFiltered.length === 0) return;

  // A concurrent demotion or removal must invalidate this snapshot. Lock
  // the reviewer memberships and user IDs in order before locking
  // `agent_actions` FOR SHARE — matching member removal and
  // `syncApprovalToAttention` to avoid FK deadlocks.
  const result = await tx.execute(sql`
    SELECT u.id
    FROM users u
    INNER JOIN org_members m ON m.user_id = u.id
    WHERE m.org_id = ${viewer.org_id}
      AND m.is_active = true
      AND m.role IN ('owner', 'admin')
      AND u.is_agent = false
      AND u.kind = 'human'
    ORDER BY u.id
    FOR KEY SHARE OF u FOR SHARE OF m
  `);

  const adminIds = (result.rows as Array<{ id: string }>).map((row) => row.id);
  if (!adminIds.includes(viewer.id)) return;

  const eligibleIds = await selectEligibleFallbackActionIds(tx, viewer.org_id, adminIds, preFiltered.map((row) => row.id));
  if (eligibleIds.length === 0) return;

  // Use two array parameters even when there are many administrators.
  const inserted = await tx.execute(sql`
    INSERT INTO ${agentActionApprovers} (id, org_id, action_id, user_id)
    SELECT gen_random_uuid()::text, ${viewer.org_id}, a.id, u.id
    FROM unnest(${sql.param(eligibleIds)}::text[]) a(id)
    CROSS JOIN unnest(${sql.param(adminIds)}::text[]) u(id)
    ORDER BY a.id, u.id
    ON CONFLICT (action_id, user_id) DO NOTHING
    RETURNING 1
  `);
  // A partial set would narrow the next read to only the winners. Roll
  // back the entire snapshot and re-read even when every insert lost.
  if (inserted.rows.length !== eligibleIds.length * adminIds.length) throw new IncompleteAssignment();
}

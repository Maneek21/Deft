import { and, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { agentChannelEvents, agentEmployees, users } from '@deft/db/schema';
import { manageAgent, refuseAgentManagement, type AgentManagementTx, type ManagedAgent, type ManagementActor } from './agent-management.js';
import { accessLossInTx, finishAccessLoss } from './document-access-change.js';
import { emitDocumentAccessChanged } from './document-access-events.js';
import { refreshDeliveryLines } from './agent-delivery-line.js';
import { unansweredWorkSql } from './agent-daily-limit.js';
import { isPausedByAdmin, PAUSED_BY_ADMIN, PAUSED_BY_ADMIN_MESSAGE } from './personal-agent-rule.js';
import { workspaceAgentNames } from './agent-names.js';

/** Chat and members read the account name. Keep it with the employee edit
 * under manageAgent's locks. Older clones can share another agent's account. */
export async function syncAgentAccountName(tx: AgentManagementTx, employee: typeof agentEmployees.$inferSelect, ownerLeft: boolean) {
  if (employee.is_deleted) refuseAgentManagement({ status: 404, error: 'Agent employee not found', code: 'NOT_FOUND' });
  const names = await workspaceAgentNames(tx, employee.org_id, employee);
  names.requireName(employee.name);
  const [account] = await tx.update(users).set({ name: employee.name }).where(and(
    eq(users.id, employee.user_id), eq(users.kind, 'agent'),
    or(isNull(users.agent_employee_id), eq(users.agent_employee_id, employee.id)),
  )).returning({ id: users.id });
  if (account) return;

  // An admin can repair an ownerless clone's name before takeover separates
  // the accounts. The original keeps its own name until then.
  if (ownerLeft) {
    const [original] = await tx.select({ id: agentEmployees.id }).from(users)
      .innerJoin(agentEmployees, eq(agentEmployees.id, users.agent_employee_id))
      .where(and(eq(users.id, employee.user_id), eq(users.kind, 'agent'), eq(agentEmployees.org_id, employee.org_id),
        eq(agentEmployees.user_id, employee.user_id), eq(agentEmployees.is_deleted, false)));
    if (original) return;
  }
  refuseAgentManagement({ status: 403, error: 'This account does not belong to this agent.', code: 'FORBIDDEN' });
}

/** A personal agent an owner or admin paused stays paused until one of them resumes it, which also clears a stop after errors. */
async function personalAgentPause(tx: AgentManagementTx, agent: ManagedAgent, row: SQL | undefined, active: boolean): Promise<Partial<typeof agentEmployees.$inferInsert>> {
  const settings = agentEmployees.heartbeat_overrides;
  if (!active) return agent.ownedByActor ? {} : { heartbeat_overrides: sql`${settings} || ${JSON.stringify({ [PAUSED_BY_ADMIN]: true })}::jsonb` };
  const [current] = await tx.select({ settings }).from(agentEmployees).where(row).for('no key update');
  if (!agent.actorIsManager) {
    if (isPausedByAdmin(current?.settings)) refuseAgentManagement({ status: 403, error: PAUSED_BY_ADMIN_MESSAGE, code: 'FORBIDDEN' });
    return {};
  }
  return { heartbeat_overrides: sql`${settings} - ${PAUSED_BY_ADMIN}::text`, unhealthy: false, unhealthy_reason: null };
}

/** The settings page and personal tools change the same employee under the
 * same locks. A restart can be part of a larger settings edit. */
export async function changeAgentState(
  actor: Pick<ManagementActor, 'orgId' | 'userId' | 'memberAccess' | 'changes'>,
  id: string,
  state: 'paused' | 'active' | 'healthy' | undefined,
  settings?: (tx: AgentManagementTx, agent: ManagedAgent) => Promise<Partial<typeof agentEmployees.$inferInsert>>,
) {
  const { orgId } = actor;
  const changes = { ...actor.changes, ...(state === 'healthy' ? { unhealthy: false }
    : state ? { is_active: state === 'active' } : {}) };
  const managed = await manageAgent({ ...actor, changes, requiresOwner: state === 'active' || state === 'healthy' }, id, async (tx, agent) => {
    const updates: Partial<typeof agentEmployees.$inferInsert> = (await settings?.(tx, agent)) ?? {};
    const current = and(eq(agentEmployees.id, id), eq(agentEmployees.org_id, orgId), eq(agentEmployees.is_deleted, false));
    let releaseClaims = state === 'paused';
    if (state === 'healthy') {
      // An idempotent restart on a healthy agent must not take away live work.
      const [previous] = await tx.select({ unhealthy: agentEmployees.unhealthy }).from(agentEmployees).where(current).for('no key update');
      releaseClaims = previous?.unhealthy === true;
      updates.unhealthy = false;
      updates.unhealthy_reason = null;
    }
    if (state === 'paused' || state === 'active') updates.is_active = state === 'active';
    if (agent.personalAgent && updates.is_active !== undefined) Object.assign(updates, await personalAgentPause(tx, agent, current, updates.is_active));
    const [employee] = Object.keys(updates).length
      ? await tx.update(agentEmployees).set(updates).where(current).returning()
      : await tx.select().from(agentEmployees).where(current).limit(1);
    if (!employee) return refuseAgentManagement({ status: 404, error: 'Agent employee not found', code: 'NOT_FOUND' });
    if (updates.name !== undefined) await syncAgentAccountName(tx, employee, agent.ownerLeft);

    if (releaseClaims) {
      // A paused or stopped employee is refused before /reply can release the claim.
      await tx.update(agentChannelEvents).set({
        status: 'pending', acked_at: null, claim_owner: null, claim_token: null, claimed_at: null, lease_expires_at: null,
      }).where(and(eq(agentChannelEvents.org_id, orgId), eq(agentChannelEvents.agent_employee_id, id),
        inArray(agentChannelEvents.status, ['delivered', 'running', 'approval_pending', 'acknowledged']),
        sql`kind <> 'certification.challenge'`, unansweredWorkSql(sql`agent_channel_events`)));
    }
    let loss = null;
    if (state === 'paused') {
      if (!agent.userId) return refuseAgentManagement({ status: 404, error: 'Agent employee not found', code: 'NOT_FOUND' });
      loss = await accessLossInTx(tx, { orgId, userIds: [agent.userId] });
    }
    return { employee, loss, refresh: state !== undefined || updates.name !== undefined || updates.max_daily_actions !== undefined };
  });
  if (!managed.ok) return managed;
  const { employee, loss, refresh } = managed.value;
  if (refresh) await refreshDeliveryLines(orgId, state === 'paused' || state === 'active' ? id : { employeeId: id });
  if (loss) await finishAccessLoss(loss.change, loss.result);
  if (state === 'active' && managed.agent.userId) emitDocumentAccessChanged({ orgId, userIds: [managed.agent.userId] });
  return { ...managed, value: employee };
}

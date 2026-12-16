import { rejectKey, suppliedKey } from '../unkeyed-policy.js';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../../../db.js';
import { accessLossInTx, finishAccessLoss } from '../../../document-access-change.js';
import { emitDocumentAccessChanged } from '../../../document-access-events.js';
import { agentEmployees } from '@deft/db/schema';
import { errorResult, textResult, type ToolResult } from '../../types.js';
import { manageAgent } from '../../../agent-management.js';
import { peopleViewer, personVisibleSql } from '../../../people-visibility.js';
import { type HumanToolContext, requireScope, canManageWorkspace, type HumanToolDescriptor } from '../shared.js';
import { withIdempotency } from '../idempotency.js';
import { read, write, id, limit } from '../schema-helpers.js';

export async function humanAgentEmployeeList(args: { include_paused?: boolean; limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace'); if (scopeError) return scopeError;
  // Agents are participants: a guest sees only those they share a space with (lib/people-visibility.ts).
  const viewer = await peopleViewer(ctx.org_id, ctx.user_id);
  const rows = await db.select({ id: agentEmployees.id, name: agentEmployees.name, slug: agentEmployees.slug, role: agentEmployees.role, job_title: agentEmployees.job_title, runtime_kind: agentEmployees.runtime_kind, is_active: agentEmployees.is_active, unhealthy: agentEmployees.unhealthy, unhealthy_reason: agentEmployees.unhealthy_reason, certification_status: agentEmployees.certification_status, last_mcp_call_at: agentEmployees.last_mcp_call_at, last_work_outcome_at: agentEmployees.last_work_outcome_at }).from(agentEmployees).where(and(eq(agentEmployees.org_id, ctx.org_id), eq(agentEmployees.is_deleted, false), args.include_paused ? sql`true` : eq(agentEmployees.is_active, true), personVisibleSql(viewer, agentEmployees.user_id))).orderBy(agentEmployees.name).limit(Math.min(Math.max(1, args.limit ?? 50), 100));
  return textResult(rows.map((row) => ({ ...row, url: `/settings/agent-employees/${row.id}` })));
}

export async function humanAgentEmployeeGet(args: { employee_id?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace'); if (scopeError) return scopeError;
  if (!args.employee_id) return errorResult('employee_id is required');
  const viewer = await peopleViewer(ctx.org_id, ctx.user_id);
  const [row] = await db.select({ id: agentEmployees.id, name: agentEmployees.name, slug: agentEmployees.slug, role: agentEmployees.role, job_title: agentEmployees.job_title, expertise_description: agentEmployees.expertise_description, runtime_kind: agentEmployees.runtime_kind, trust_level: agentEmployees.trust_level, max_daily_actions: agentEmployees.max_daily_actions, daily_action_count: agentEmployees.daily_action_count, is_active: agentEmployees.is_active, unhealthy: agentEmployees.unhealthy, unhealthy_reason: agentEmployees.unhealthy_reason, certification_status: agentEmployees.certification_status, last_verified_at: agentEmployees.last_verified_at, last_mcp_call_at: agentEmployees.last_mcp_call_at, last_work_outcome_at: agentEmployees.last_work_outcome_at }).from(agentEmployees).where(and(eq(agentEmployees.id, args.employee_id), eq(agentEmployees.org_id, ctx.org_id), eq(agentEmployees.is_deleted, false), personVisibleSql(viewer, agentEmployees.user_id))).limit(1);
  return row ? textResult({ ...row, url: `/settings/agent-employees/${row.id}` }) : errorResult('Agent employee not found');
}

export async function humanAgentEmployeeUpdateState(args: Record<string, unknown>, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:workspace'); if (scopeError) return scopeError;
  if (!canManageWorkspace(ctx)) return errorResult('Only workspace owners and admins can pause, resume, or mark an agent healthy');
  if (typeof args.employee_id !== 'string') return errorResult('employee_id is required');
  if (suppliedKey(args)) return rejectKey(ctx);
  return withIdempotency('agent_employee_update_state', args, ctx, async () => {
    const updates: Record<string, unknown> = {};
    if (args.state === 'paused') updates.is_active = false;
    else if (args.state === 'active') updates.is_active = true;
    else if (args.state === 'healthy') { updates.unhealthy = false; updates.unhealthy_reason = null; }
    else return errorResult('state must be active, paused, or healthy');
    // The same choke point as the HTTP routes (lib/agent-management.ts): an
    // agent that is or was an owner or admin is the owner's to pause or resume.
    const managed = await manageAgent({ userId: ctx.user_id, orgId: ctx.org_id }, args.employee_id as string, async (tx, agent) => {
      const rows = await tx.update(agentEmployees).set(updates).where(and(eq(agentEmployees.id, args.employee_id as string), eq(agentEmployees.org_id, ctx.org_id), eq(agentEmployees.is_deleted, false))).returning({ id: agentEmployees.id, name: agentEmployees.name, is_active: agentEmployees.is_active, unhealthy: agentEmployees.unhealthy });
      // Rule C3: a paused agent holds no drive or document access.
      const loss = rows.length > 0 && updates.is_active === false && agent.userId
        ? await accessLossInTx(tx, { orgId: ctx.org_id, userIds: [agent.userId] })
        : null;
      return { rows, loss };
    });
    if (!managed.ok) return errorResult(managed.error);
    if (managed.value.loss) await finishAccessLoss(managed.value.loss.change, managed.value.loss.result);
    else if (updates.is_active === true && managed.value.rows.length > 0 && managed.agent.userId) {
      emitDocumentAccessChanged({ orgId: ctx.org_id, userIds: [managed.agent.userId] });
    }
    const [updated] = managed.value.rows;
    return updated ? textResult({ updated: true, employee: updated, url: `/settings/agent-employees/${updated.id}` }) : errorResult('Agent employee not found');
  });
}

export const agentsTools: HumanToolDescriptor[] = [
  {
    name: 'agent_employee_list', order: 103, mode: 'read', modeOrder: 60,
    scope: 'read:workspace', scopeOrder: 80,
    handler: humanAgentEmployeeList,
    schemaOrder: 32,
    schema: () => read('agent_employee_list', 'List Deft Agent Employees', 'List agent employees and their operational health without exposing credentials.', { include_paused: { type: 'boolean' }, limit: limit() }),
  },
  {
    name: 'agent_employee_get', order: 104, mode: 'read', modeOrder: 61,
    scope: 'read:workspace', scopeOrder: 81,
    handler: humanAgentEmployeeGet,
    schemaOrder: 33,
    schema: () => read('agent_employee_get', 'Get Deft Agent Employee', "Read one agent employee's health, certification, limits, and recent contact state without exposing credentials.", { employee_id: id('Agent employee id') }, ['employee_id']),
  },
  {
    name: 'agent_employee_update_state', order: 105, mode: 'write', modeOrder: 39,
    scope: 'write:workspace', scopeOrder: 82,
    handler: humanAgentEmployeeUpdateState,
    schemaOrder: 34,
    schema: () => write('agent_employee_update_state', 'Update Deft Agent State', 'Owner/admin-only control to pause, resume, or clear an unhealthy circuit breaker. Credential operations remain UI-only.', { employee_id: id('Agent employee id'), state: { type: 'string', enum: ['active', 'paused', 'healthy'] } }, ['employee_id', 'state']),
  },
];

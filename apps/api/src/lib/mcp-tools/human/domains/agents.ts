import { and, eq, sql } from 'drizzle-orm';
import { db } from '../../../db.js';
import { agentDiagnosticsVisibleSql, agentForGuest, agentForViewer } from '../../../agent-diagnostics.js';
import { currentDailyUsage } from '../../../agent-daily-limit.js';
import { employeeOwnerSql } from '../../../agent-owner-rule.js';
import { changeAgentState } from '../../../agent-state.js';
import { personalAgentRowSql } from '../../../personal-agent-rule.js';
import { agentEmployees } from '@deft/db/schema';
import { errorResult, textResult, type ToolResult } from '../../types.js';
import { peopleViewer, personVisibleSql, type PeopleViewer } from '../../../people-visibility.js';
import { type HumanToolContext, requireScope, canManageWorkspace, type HumanToolDescriptor } from '../shared.js';
import { withIdempotency } from '../idempotency.js';
import { read, write, id, limit } from '../schema-helpers.js';

// Mirrors REST personalAgentForOthers (routes/agent-employees.ts): non-owners
// of a personal agent only see its public identity/status fields (plus counts
// for org owners/admins), never private fields such as expertise_description.
const PERSONAL_AGENT_PUBLIC_FIELDS = new Set([
  'id', 'name', 'slug', 'role', 'job_title', 'runtime_kind', 'is_active', 'url',
]);
const PERSONAL_AGENT_ADMIN_FIELDS = new Set([
  'trust_level', 'unhealthy', 'daily_action_count', 'max_daily_actions', 'last_mcp_call_at',
]);

function personalAgentForViewer<T extends object>(
  row: T,
  isPersonal: boolean,
  ownerId: string | null,
  ctx: HumanToolContext,
): T {
  if (!isPersonal || ownerId === ctx.user_id) return row;
  const full = row as Record<string, unknown>;
  const admin = ctx.role === 'owner' || ctx.role === 'admin';
  return Object.fromEntries(
    Object.entries(full).filter(([key]) => PERSONAL_AGENT_PUBLIC_FIELDS.has(key) || (admin && PERSONAL_AGENT_ADMIN_FIELDS.has(key))),
  ) as T;
}

function employeeFields(ctx: HumanToolContext) {
  return {
    id: agentEmployees.id, name: agentEmployees.name, slug: agentEmployees.slug, role: agentEmployees.role,
    job_title: agentEmployees.job_title, runtime_kind: agentEmployees.runtime_kind, is_active: agentEmployees.is_active,
    canUse: agentDiagnosticsVisibleSql(ctx.org_id, ctx.user_id),
    isPersonal: personalAgentRowSql,
    personalOwnerId: employeeOwnerSql(ctx.org_id),
    unhealthy: agentEmployees.unhealthy, unhealthy_reason: agentEmployees.unhealthy_reason,
    certification_status: agentEmployees.certification_status, last_mcp_call_at: agentEmployees.last_mcp_call_at,
    last_work_outcome_at: agentEmployees.last_work_outcome_at,
  };
}

const forViewer = (viewer: PeopleViewer, ctx: HumanToolContext) =>
  <T extends { id: string; canUse: boolean; isPersonal: boolean; personalOwnerId: string | null }>(
    { isPersonal, personalOwnerId, ...row }: T,
  ) =>
    agentForGuest(
      personalAgentForViewer({ ...agentForViewer(row), url: `/settings/agent-employees/${row.id}` }, isPersonal, personalOwnerId, ctx),
      viewer,
    );

export async function humanAgentEmployeeList(args: { include_paused?: boolean; limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace'); if (scopeError) return scopeError;
  // Agents are participants: a guest sees only those they share a space with (lib/people-visibility.ts).
  const viewer = await peopleViewer(ctx.org_id, ctx.user_id);
  const rows = await db.select(employeeFields(ctx)).from(agentEmployees).where(and(
    eq(agentEmployees.org_id, ctx.org_id), eq(agentEmployees.is_deleted, false),
    args.include_paused ? sql`true` : eq(agentEmployees.is_active, true), personVisibleSql(viewer, agentEmployees.user_id),
  )).orderBy(agentEmployees.name).limit(Math.min(Math.max(1, args.limit ?? 50), 100));
  return textResult(rows.map(forViewer(viewer, ctx)));
}

export async function humanAgentEmployeeGet(args: { employee_id?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace'); if (scopeError) return scopeError;
  if (!args.employee_id) return errorResult('employee_id is required');
  const viewer = await peopleViewer(ctx.org_id, ctx.user_id);
  const [row] = await db.select({
    ...employeeFields(ctx), expertise_description: agentEmployees.expertise_description,
    trust_level: agentEmployees.trust_level, last_verified_at: agentEmployees.last_verified_at,
    max_daily_actions: agentEmployees.max_daily_actions, daily_action_count: currentDailyUsage.daily_action_count,
  }).from(agentEmployees).where(and(
    eq(agentEmployees.id, args.employee_id), eq(agentEmployees.org_id, ctx.org_id), eq(agentEmployees.is_deleted, false),
    personVisibleSql(viewer, agentEmployees.user_id),
  )).limit(1);
  return row ? textResult(forViewer(viewer, ctx)(row)) : errorResult('Agent employee not found');
}

export async function humanAgentEmployeeUpdateState(args: Record<string, unknown>, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:workspace'); if (scopeError) return scopeError;
  if (!canManageWorkspace(ctx)) return errorResult('Only workspace owners and admins can pause, resume, or mark an agent healthy');
  if (typeof args.employee_id !== 'string') return errorResult('employee_id is required');
  return withIdempotency('agent_employee_update_state', args, ctx, async () => {
    const state = args.state;
    if (state !== 'paused' && state !== 'active' && state !== 'healthy') return errorResult('state must be active, paused, or healthy');
    const managed = await changeAgentState({ userId: ctx.user_id, orgId: ctx.org_id }, args.employee_id as string, state);
    if (!managed.ok) return errorResult(managed.error);
    const { id, name, is_active, unhealthy } = managed.value;
    return textResult({ updated: true, employee: { id, name, is_active, unhealthy }, url: `/settings/agent-employees/${id}` });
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

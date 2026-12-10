import { and, eq, or, sql } from 'drizzle-orm';
import { agentEmployees } from '@deft/db/schema';
import { db } from './db.js';
import { canonicalDeftyEmployeeCondition } from './defty-identity.js';
import { canonicalMcpToolName } from './mcp-tool-identity.js';
import { isPostMessagesOnly, postingOnlyCallableTool } from './agent-posting-only.js';

export interface ActiveAgentToolPolicy {
  employeeId: string;
  disabledTools: string[];
  trustLevel: 'conservative' | 'standard' | 'autonomous';
  unhealthy: boolean;
  unhealthyReason: string | null;
}

const HEALTH_GATED_TOOLS = new Set([
  'module_record_create',
  'module_record_update',
  'module_record_archive',
  'module_record_task_link',
  'module_record_task_unlink',
]);

const DAILY_ACTION_BUDGET_EXEMPT_TOOLS = new Set([
  'record_conversation_turn',
  'record_decision',
  'record_outcome',
  'record_progress',
  'record_reasoning_step',
  'record_action_attempt',
  'request_human_approval',
  // M8: the action executor (executeAction) charges a document write once,
  // when it runs (now, or when a person approves it); a refusal or a
  // suggestion still waiting is not charged twice.
  'document_create',
  'document_edit',
  'sheet_write_cells',
  // S1: comment_on_document is charged the same way, when it runs.
  'document_comment',
  // M8 consult O-F1: closing its own finished work item only takes authority away.
  'work_item_close',
]);

export function shouldConsumeAgentDailyActionBudget(toolName: string): boolean {
  return !DAILY_ACTION_BUDGET_EXEMPT_TOOLS.has(canonicalMcpToolName(toolName));
}

const NATIVE_TOOL_ALIASES: Record<string, string> = {
  close_task: 'update_task_status',
  reopen_task: 'update_task_status',
  wiki_search: 'memory_recall',
};

/**
 * The one rule every reader of an employee's `disabled_tools` uses. With the
 * "Post messages only" marker (lib/agent-posting-only.ts) only Deft's own
 * posting tools pass, by exact name; a tool from any other source (a
 * connector, an App, a private tool, the legacy route) is off whatever it is
 * called. Without it, the list switches named tools off as before.
 */
export function isAgentToolDisabled(
  disabledTools: readonly string[] | null | undefined,
  toolName: string,
  aliases: Record<string, string> = NATIVE_TOOL_ALIASES,
  options: { source?: 'native' | 'external' } = {},
): boolean {
  if (isPostMessagesOnly(disabledTools)) {
    return options.source === 'external' || !postingOnlyCallableTool(toolName);
  }
  const canonicalRequested = aliases[toolName] ?? canonicalMcpToolName(toolName);
  return (disabledTools ?? []).some((configuredName) => {
    const canonicalConfigured = aliases[configuredName] ?? canonicalMcpToolName(configuredName);
    return configuredName === toolName || canonicalConfigured === canonicalRequested;
  });
}

export async function getActiveAgentToolPolicy(
  orgId: string,
  agentEmployeeId: string,
): Promise<ActiveAgentToolPolicy | null> {
  const [employee] = await db
    .select({
      id: agentEmployees.id,
      disabled_tools: agentEmployees.disabled_tools,
      trust_level: agentEmployees.trust_level,
      unhealthy: agentEmployees.unhealthy,
      unhealthy_reason: agentEmployees.unhealthy_reason,
    })
    .from(agentEmployees)
    .where(and(
      eq(agentEmployees.id, agentEmployeeId),
      eq(agentEmployees.org_id, orgId),
      eq(agentEmployees.is_active, true),
      or(
        eq(agentEmployees.is_deleted, false),
        canonicalDeftyEmployeeCondition(),
      ),
    ))
    .limit(1);
  if (!employee) return null;
  return {
    employeeId: employee.id,
    disabledTools: employee.disabled_tools ?? [],
    trustLevel: employee.trust_level,
    unhealthy: employee.unhealthy,
    unhealthyReason: employee.unhealthy_reason,
  };
}

/** Atomically reserve one write-action slot. Concurrent agent turns cannot
 * race past max_daily_actions because the limit predicate and increment live
 * in the same UPDATE. */
export async function consumeAgentDailyActionBudget(
  orgId: string,
  agentEmployeeId: string,
  options: { requireHealthy?: boolean } = {},
): Promise<{ allowed: true; count: number; limit: number } | { allowed: false; error: string }> {
  const [updated] = await db
    .update(agentEmployees)
    .set({
      daily_action_count: sql`${agentEmployees.daily_action_count} + 1`,
    })
    .where(and(
      eq(agentEmployees.id, agentEmployeeId),
      eq(agentEmployees.org_id, orgId),
      eq(agentEmployees.is_active, true),
      or(
        eq(agentEmployees.is_deleted, false),
        canonicalDeftyEmployeeCondition(),
      ),
      options.requireHealthy ? eq(agentEmployees.unhealthy, false) : undefined,
      sql`${agentEmployees.daily_action_count} < ${agentEmployees.max_daily_actions}`,
    ))
    .returning({
      count: agentEmployees.daily_action_count,
      limit: agentEmployees.max_daily_actions,
    });
  if (updated) return { allowed: true, count: updated.count, limit: updated.limit };

  const policy = await getActiveAgentToolPolicy(orgId, agentEmployeeId);
  return {
    allowed: false,
    error: !policy
      ? 'Agent employee is inactive, deleted, or outside this organization'
      : options.requireHealthy && policy.unhealthy
        ? `Agent employee is unhealthy and cannot execute module writes${policy.unhealthyReason ? `: ${policy.unhealthyReason}` : ''}`
        : 'Daily action limit reached. Ask an admin to increase the limit or wait for the daily reset.',
  };
}

export async function agentToolPolicyError(
  orgId: string,
  agentEmployeeId: string | null | undefined,
  toolName: string,
): Promise<string | null> {
  if (!agentEmployeeId) return null;
  const policy = await getActiveAgentToolPolicy(orgId, agentEmployeeId);
  if (!policy) return 'Agent employee is inactive, deleted, or outside this organization';
  if (policy.unhealthy && HEALTH_GATED_TOOLS.has(canonicalMcpToolName(toolName))) {
    return `Agent employee is unhealthy and cannot execute module writes${policy.unhealthyReason ? `: ${policy.unhealthyReason}` : ''}`;
  }
  if (isAgentToolDisabled(policy.disabledTools, toolName)) {
    return `Tool '${toolName}' is disabled for this agent employee`;
  }
  return null;
}

import { and, eq, or, sql } from 'drizzle-orm';
import { agentEmployees } from '@deft/db/schema';
import { documents } from '@deft/db/documents';
import { db } from './db.js';
import { canonicalDeftyEmployeeCondition, isCanonicalDeftyEmployee } from './defty-identity.js';
import { nextDailyCount, nextDailyCost, nextResetAt, tellAdminsOfDailyLimit } from './agent-daily-limit.js';
import { canonicalMcpToolName, mcpToolNameForms } from './mcp-tool-identity.js';
import { isPostMessagesOnly, postingOnlyCallableTool } from './agent-posting-only.js';

export interface ActiveAgentToolPolicy {
  employeeId: string;
  disabledTools: string[];
  trustLevel: 'conservative' | 'standard' | 'autonomous';
  unhealthy: boolean;
  unhealthyReason: string | null;
  isDefty: boolean;
}

/** What a stopped agent, or a person approving its work, is told. */
export function stoppedAgentMessage(reason: string | null | undefined, name = 'This agent', ownerOnly = false): string {
  const why = reason?.trim().replace(/\.+$/, '');
  return `${name} was stopped${why ? `: ${why}` : ''}. It can read but not change anything until ${ownerOnly ? 'the workspace owner' : 'an owner or admin'} restarts it.`;
}

/** Writes a stopped employee is refused whoever asks, Defty included. Every other write is refused to all but Defty. */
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
  const requestedForms = new Set(mcpToolNameForms(toolName));
  return (disabledTools ?? []).some((configuredName) => {
    const canonicalConfigured = aliases[configuredName] ?? canonicalMcpToolName(configuredName);
    return configuredName === toolName
      || canonicalConfigured === canonicalRequested
      || mcpToolNameForms(configuredName).some((form) => requestedForms.has(form));
  });
}

// Most MCP writes keep the tool's name. These are the exceptions, including
// both kinds of edit stored as edit_document.
const proposalTools = new Map([
  ['external_decision', ['request_external_decision']],
  ['create_document', ['document_create']],
  ['comment_on_document', ['document_comment']],
  ['edit_document', ['document_edit', 'sheet_write_cells']],
]);

export async function isAgentActionDisabled(
  disabledTools: readonly string[] | null | undefined,
  orgId: string,
  action: string,
  params: unknown,
): Promise<boolean> {
  if (isAgentToolDisabled(disabledTools, action)) return true;
  if (!disabledTools?.length) return false;
  const input = params && typeof params === 'object' ? params as Record<string, unknown> : {};
  if (input.requested_by_agent && isAgentToolDisabled(disabledTools, 'request_human_approval')) return true;
  const tools = proposalTools.get(action);
  if (!tools) return false;
  const disabled = tools.filter(name => isAgentToolDisabled(disabledTools, name));
  if (!disabled.length) return false;
  if (disabled.length === tools.length) return true;

  // Only mixed edit permissions need a lookup. The proposal stores the
  // document id, not the operations, and callers cannot choose its kind.
  if (typeof input.document_id !== 'string') return true;
  const [doc] = await db.select({ kind: documents.kind }).from(documents)
    .where(and(eq(documents.org_id, orgId), eq(documents.id, input.document_id))).limit(1);
  return !doc || disabled.includes(doc.kind === 'spreadsheet' ? 'sheet_write_cells' : 'document_edit');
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
      slug: agentEmployees.slug,
      runtime_kind: agentEmployees.runtime_kind,
      is_byoa: agentEmployees.is_byoa,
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
    isDefty: isCanonicalDeftyEmployee(employee),
  };
}

/** Why this employee may not write now because it was stopped, or null. Defty is never stopped this way. */
export async function stoppedAgentRefusal(orgId: string, agentEmployeeId: string): Promise<string | null> {
  const policy = await getActiveAgentToolPolicy(orgId, agentEmployeeId);
  return policy?.unhealthy && !policy.isDefty ? stoppedAgentMessage(policy.unhealthyReason) : null;
}

/** Atomically reserve one write-action slot. Concurrent agent turns cannot
 * race past max_daily_actions because the limit predicate and increment live
 * in the same UPDATE. A stopped employee gets no slot; `requireHealthy` holds
 * Defty to that too. */
export async function consumeAgentDailyActionBudget(
  orgId: string,
  agentEmployeeId: string,
  options: { requireHealthy?: boolean } = {},
): Promise<{ allowed: true; count: number; limit: number; chargedAt: string } | { allowed: false; code: 'inactive' | 'stopped' | 'limit'; error: string }> {
  const [updated] = await db
    .update(agentEmployees)
    .set({
      daily_action_count: nextDailyCount, daily_cost_cents: nextDailyCost, daily_action_reset_at: nextResetAt,
    })
    .where(and(
      eq(agentEmployees.id, agentEmployeeId),
      eq(agentEmployees.org_id, orgId),
      eq(agentEmployees.is_active, true),
      or(
        eq(agentEmployees.is_deleted, false),
        canonicalDeftyEmployeeCondition(),
      ),
      options.requireHealthy
        ? eq(agentEmployees.unhealthy, false)
        : or(eq(agentEmployees.unhealthy, false), canonicalDeftyEmployeeCondition()),
      sql`${nextDailyCount} <= ${agentEmployees.max_daily_actions}`,
    ))
    .returning({
      count: agentEmployees.daily_action_count,
      limit: agentEmployees.max_daily_actions,
      chargedAt: sql<string>`(clock_timestamp() AT TIME ZONE 'UTC')::text`,
    });
  if (updated) return { allowed: true, ...updated };

  const policy = await getActiveAgentToolPolicy(orgId, agentEmployeeId);
  if (!policy) return { allowed: false, code: 'inactive', error: 'Agent employee is inactive, deleted, or outside this organization' };
  if (policy.unhealthy && (options.requireHealthy || !policy.isDefty)) {
    return { allowed: false, code: 'stopped', error: stoppedAgentMessage(policy.unhealthyReason) };
  }
  await tellAdminsOfDailyLimit(orgId, agentEmployeeId).catch(() => console.warn('[agent-daily-limit] could not tell the admins'));
  return { allowed: false, code: 'limit', error: 'Daily action limit reached. Ask an admin to increase the limit or wait for the daily reset.' };
}

export async function agentToolPolicyError(
  orgId: string,
  agentEmployeeId: string | null | undefined,
  toolName: string,
  /** `write`: the call changes something, so a stopped employee is refused it. */
  options: { write?: boolean; params?: unknown } = {},
): Promise<string | null> {
  if (!agentEmployeeId) return null;
  const policy = await getActiveAgentToolPolicy(orgId, agentEmployeeId);
  if (!policy) return 'Agent employee is inactive, deleted, or outside this organization';
  if (policy.unhealthy && (HEALTH_GATED_TOOLS.has(canonicalMcpToolName(toolName)) || (options.write && !policy.isDefty))) {
    return stoppedAgentMessage(policy.unhealthyReason);
  }
  if (options.write
    ? await isAgentActionDisabled(policy.disabledTools, orgId, toolName, options.params)
    : isAgentToolDisabled(policy.disabledTools, toolName)) {
    return `Tool '${toolName}' is disabled for this agent employee`;
  }
  return null;
}

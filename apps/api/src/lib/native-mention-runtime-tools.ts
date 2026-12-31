import { and, eq, or } from 'drizzle-orm';
import { agentEmployees } from '@deft/db/schema';
import { db } from './db.js';
import { canonicalDeftyEmployeeCondition, isCanonicalDeftyEmployee } from './defty-identity.js';
import { requireActiveOrgMembership } from './org-membership.js';
import { AGENT_ATTENTION_REFUSAL, NativeMentionSearchArgsSchema, NativeMentionResolveArgsSchema, NATIVE_MENTION_SEARCH_USAGE_HINT } from './native-mention-agent-contract.js';
import { searchAgentNativeMentions, resolveAgentNativeMentions } from './native-mention-agent-reads.js';
import { nativeMentionsEnabled, type NativeMentionProjection } from './native-mentions.js';
import type { DeftyAudience } from './defty-audience.js';

/** `audience`: who gets the answer, when an agent reads for them (agent-context.ts executeToolCall). */
export async function executeNativeMentionRuntimeTool(name: string, args: Record<string, unknown>, orgId: string, userId: string, employeeId?: string, audience?: DeftyAudience | null): Promise<Record<string, unknown> & { items?: NativeMentionProjection[] }> {
  try { await requireActiveOrgMembership(orgId, userId); }
  catch { return { error: 'Active workspace membership is required' }; }
  const [employee] = await db.select().from(agentEmployees).where(and(
    eq(agentEmployees.org_id, orgId), eq(agentEmployees.is_active, true),
    or(eq(agentEmployees.is_deleted, false), canonicalDeftyEmployeeCondition()),
    employeeId ? eq(agentEmployees.id, employeeId) : canonicalDeftyEmployeeCondition(),
  )).limit(1);
  if (employeeId && !employee) return { error: 'Active agent employee is required' };
  // Native Defty reads retain the requesting human's access. External employee
  // runtimes read as their own bound shadow user, never the supplied human id.
  const actor = !employeeId || isCanonicalDeftyEmployee(employee)
    ? { orgId, userId } : { orgId, userId: employee!.user_id, employeeId: employee!.id, audience: audience ?? undefined };
  if (name === 'native_mentions_search') {
    const parsed = NativeMentionSearchArgsSchema.safeParse(args);
    if (!parsed.success) return { error: 'Invalid native mention search' };
    if (!nativeMentionsEnabled()) return { enabled: false, items: [] };
    return { enabled: true, items: await searchAgentNativeMentions(actor, parsed.data.query), usage: NATIVE_MENTION_SEARCH_USAGE_HINT };
  }
  if (name === 'native_mentions_resolve') {
    const parsed = NativeMentionResolveArgsSchema.safeParse(args);
    if (!parsed.success) return { error: 'Invalid native references' };
    return { items: await resolveAgentNativeMentions(actor, parsed.data.refs), untrusted: true };
  }
  return { error: AGENT_ATTENTION_REFUSAL };
}

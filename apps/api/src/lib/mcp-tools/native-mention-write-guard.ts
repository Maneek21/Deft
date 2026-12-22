import { agentMentionWriteRefs, validateAgentMentionRefs } from '../native-mention-agent-writes.js';
import { nativeMentionsEnabled } from '../native-mentions.js';
import { loadEmployeeProjectAccess } from './employee-project-access.js';
import type { ToolContext } from './types.js';
import { and, eq } from 'drizzle-orm';
import { agentEmployees } from '@deft/db/schema';
import { db } from '../db.js';
import { isPostMessagesOnly } from '../agent-posting-only.js';

export async function employeeMentionWriteError(operation: string, args: Record<string, unknown>, ctx: ToolContext): Promise<string | null> {
  if (!nativeMentionsEnabled()) return null;
  let refs;
  try { refs = agentMentionWriteRefs(operation, args); }
  catch { return 'Native references exceed the supported limit.'; }
  if (!refs.length) return null;
  // A "Post messages only" employee may not post references at all, also
  // for a post held before the setting (lib/agent-posting-only.ts).
  const [employee] = await db.select({ disabled_tools: agentEmployees.disabled_tools }).from(agentEmployees)
    .where(and(eq(agentEmployees.id, ctx.employee_id), eq(agentEmployees.org_id, ctx.org_id))).limit(1);
  if (isPostMessagesOnly(employee?.disabled_tools)) return 'Native references are not allowed for this employee.';
  const access = await loadEmployeeProjectAccess(ctx);
  if (!access.resolved) return 'Native references require an active bound employee.';
  return validateAgentMentionRefs({ orgId: ctx.org_id, userId: access.userId, employeeId: ctx.employee_id, audience: ctx.room?.audience }, refs, ctx.token_id ? ctx.scopes ?? [] : undefined);
}

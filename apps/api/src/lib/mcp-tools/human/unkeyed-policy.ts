import { sql } from 'drizzle-orm';
import { db } from '../../db.js';
import { McpWriteError } from '../../mcp-intent.js';
import { getActiveOrgMembership } from '../../org-membership.js';
import { errorResult, type ToolResult } from '../types.js';
import { liveCredential } from './idempotency.js';
import type { HumanToolContext } from './shared.js';

export function suppliedKey(input: unknown): boolean {
  return typeof input === 'object' && input !== null && Object.hasOwn(input, 'idempotency_key');
}

// Called only for personal operations that do not support keyed execution.
// Preserve the active-member fallback of the older withCheckedReceipt callers.
export async function rejectKey(ctx: HumanToolContext, checkMembership = false): Promise<ToolResult> {
  const identified = ctx.token_id && (ctx.principal_kind === 'human' ||
    (ctx.principal_kind === 'oauth' && ctx.client_id && ctx.grant_id));
  try {
    if (identified && await db.transaction(async tx => {
      await tx.execute(sql`SELECT
        set_config('lock_timeout',least(1500,nullif(l.setting::integer,0))::text || 'ms',true),
        set_config('statement_timeout',least(10000,nullif(s.setting::integer,0))::text || 'ms',true)
        FROM pg_settings l CROSS JOIN pg_settings s
        WHERE l.name='lock_timeout' AND s.name='statement_timeout'`);
      return liveCredential(tx, ctx);
    })) {
      return { ...errorResult('VALIDATION_ERROR: idempotency_key is not accepted for this tool.'),
        structuredContent: { code: 'VALIDATION_ERROR' } };
    }
    if (checkMembership && !await getActiveOrgMembership(ctx.org_id, ctx.user_id)) {
      return errorResult('Workspace membership required');
    }
  } catch {
    // No write was attempted. An unavailable authority cannot authorize a call.
  }
  const denied = new McpWriteError('FORBIDDEN');
  return errorResult(denied.code + ': ' + denied.message);
}

import { ZodError } from 'zod';
import { McpAuthError } from '../../mcp-token.js';
import { createHmac } from 'node:crypto';
import { and, eq, gt, isNull } from 'drizzle-orm';
import { mcpTokens, oauthAccessTokens, oauthGrants, orgMembers } from '@deft/db/schema';
import { env } from '../../env.js';
import { mcpResourceUrl } from '../../public-url.js';
import type { DbTransaction } from '../../db.js';
import { runMcpWrite, type McpWrite } from '../../mcp-receipts.js';
import { McpWriteError, type McpIntentScope } from '../../mcp-intent.js';
import { errorResult, type ToolResult } from '../types.js';
import type { HumanToolContext } from './shared.js';

const replayedResults = new WeakSet<ToolResult>();
export const wasReplayed = (result:ToolResult) => replayedResults.has(result);

export function isAlreadyCompletedReceipt(payload: unknown): boolean {
  return Boolean(payload && typeof payload === 'object'
    && (payload as Record<string, unknown>).status === 'already_completed'
    && (payload as Record<string, unknown>).replayed === true);
}

export function writeScope(operation:string, key:string, ctx:HumanToolContext): McpIntentScope {
  const base = { operation, key, orgId:ctx.org_id, userId:ctx.user_id };
  if (ctx.principal_kind === 'oauth' && ctx.client_id && ctx.grant_id && ctx.token_id) {
    return { ...base, credential:{family:'oauth',clientId:ctx.client_id,grantId:ctx.grant_id} };
  }
  if (ctx.principal_kind === 'human' && ctx.token_id) {
    return { ...base, credential:{family:'personal',tokenId:ctx.token_id} };
  }
  throw new McpWriteError('FORBIDDEN');
}

async function liveCredential(tx:DbTransaction, ctx:HumanToolContext) {
  if (!ctx.token_id) return false;
  const [member] = await tx.select({ role:orgMembers.role }).from(orgMembers).where(and(
    eq(orgMembers.org_id,ctx.org_id),eq(orgMembers.user_id,ctx.user_id),eq(orgMembers.is_active,true),
  )).for('share');
  if (!member || member.role !== ctx.role) return false;
  if (ctx.principal_kind === 'human') {
    const [token] = await tx.select({ scopes:mcpTokens.scopes }).from(mcpTokens).where(and(
      eq(mcpTokens.org_id,ctx.org_id),eq(mcpTokens.user_id,ctx.user_id),eq(mcpTokens.id,ctx.token_id),
      eq(mcpTokens.principal_kind,'human'),isNull(mcpTokens.agent_employee_id),isNull(mcpTokens.revoked_at),
    )).for('share');
    return !!token && ctx.scopes.every(scope => token.scopes.includes(scope));
  }
  if (ctx.principal_kind !== 'oauth' || !ctx.client_id || !ctx.grant_id) return false;
  const [access] = await tx.select({scopes:oauthAccessTokens.scopes,grant:oauthGrants.scopes,expires:oauthAccessTokens.expires_at})
    .from(oauthAccessTokens).innerJoin(oauthGrants,and(eq(oauthGrants.id,oauthAccessTokens.grant_id),
      eq(oauthGrants.org_id,ctx.org_id),eq(oauthGrants.user_id,ctx.user_id),eq(oauthGrants.client_id,ctx.client_id),
      isNull(oauthGrants.revoked_at))).where(and(eq(oauthAccessTokens.org_id,ctx.org_id),
      eq(oauthAccessTokens.user_id,ctx.user_id),eq(oauthAccessTokens.client_id,ctx.client_id),
      eq(oauthAccessTokens.grant_id,ctx.grant_id),eq(oauthAccessTokens.id,ctx.token_id),
      eq(oauthAccessTokens.resource,mcpResourceUrl()),isNull(oauthAccessTokens.revoked_at),
      gt(oauthAccessTokens.expires_at,new Date()))).for('share');
  return !!access && access.expires.getTime() > Date.now()
    && ctx.scopes.every(scope => access.scopes.includes(scope) && access.grant.includes(scope));
}

type Adapter = Pick<McpWrite<ToolResult>,'authorize'|'effect'|'project'> & {
  compatibility: Extract<McpWrite<ToolResult>,{ scope:McpIntentScope }>['compatibility'];
};

export async function withIdempotency(
  toolName: string,
  args: { idempotency_key?: unknown } & Record<string, unknown>,
  ctx: HumanToolContext,
  execute: () => Promise<ToolResult>,
  options: {
    transaction?: Adapter;
    bind?: string;
    store?: (result: ToolResult) => Promise<boolean>;
    /** What is kept for replay, when not the answer itself (rule C4: no document text). */
    storedAs?: (result: ToolResult) => ToolResult;
    /** How a stored answer is replayed, when not as it was kept (a fresh read with the caller's access now). */
    replay?: (stored: ToolResult) => Promise<ToolResult>;
  } = {},
): Promise<ToolResult> {
  const { idempotency_key:key, ...payload } = args;
  if (key === undefined) return execute();
  if (typeof key !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(key)) {
    return errorResult('VALIDATION_ERROR: Use a 1–128 character retry key with letters, digits or ._:-');
  }
  let effectStarted=false;
  try {
    const adapter = options.transaction;
    // Existing callbacks use their own database handles. A surrounding transaction
    // could not roll them back. Never treat a missing historical answer as proof.
    const unknown = async ():Promise<never> => { throw new McpWriteError('UNKNOWN_COMPLETION'); };
    const result = await runMcpWrite<ToolResult>({
      scope:writeScope(toolName,key,ctx),
      payload:options.bind===undefined ? payload : {target:options.bind,input:payload},
      secret:createHmac('sha256',env.JWT_SECRET).update('workspace-receipts-v1').digest(),
      compatibility:adapter?.compatibility ?? (async () => ({status:'unknown' as const})),
      authorize:async tx => await liveCredential(tx,ctx) && (!adapter || await adapter.authorize(tx)),
      effect:async tx=>{
        if(!adapter)return unknown();
        effectStarted=true;
        return adapter.effect(tx);
      },
      project:adapter?.project ?? unknown,
    });
    if (result.replayed && result.value) {
      const projection = { ...result.value };
      replayedResults.add(projection);
      return projection;
    }
    return result.value ?? errorResult('NOT_FOUND: The item is no longer available.');
  } catch (error) {
    if(error instanceof McpAuthError)throw error;
    // Commit ambiguity is already classified by runMcpWrite. Never forward
    // exception text or infer validation from a database error.
    const code=error instanceof McpWriteError ? error.code
      : !effectStarted && error instanceof ZodError ? 'VALIDATION_ERROR' : 'UNKNOWN_COMPLETION';
    const safe=new McpWriteError(code);
    return errorResult(safe.code + ': ' + safe.message);
  }
}

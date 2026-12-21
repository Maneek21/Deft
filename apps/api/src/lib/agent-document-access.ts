// An agent employee's access to workspace documents (VID-Q5): the MCP
// document tools (lib/mcp-tools/documents.ts) need `read:workspace` to read
// and `write:workspace` to create, edit and comment. Those are resource
// scopes on the agent's MCP token (mcp_tokens.scopes), which create issues
// with none unless asked (`mcp_resource_scopes` defaults to []). Settings
// offers two opt-in choices, on create and on the agent's Developer page:
// "Can read workspace documents" and "Can edit workspace documents", the
// second implying the first. Nothing here widens an agent unless an owner or
// admin chose it (routes/agent-employees.ts: requireOwnerOrAdmin, then the
// management choke point, lib/agent-management.ts).
import { and, eq, isNull } from 'drizzle-orm';
import { agentEmployees, mcpTokens } from '@deft/db/schema';
import { requireCurrentOwner, type ManagedAgent } from './agent-management.js';
import type { DbExecutor, EmployeeMcpResourceScope } from './mcp-token.js';

export type DocumentAccess = { read: boolean; write: boolean };

const READ: EmployeeMcpResourceScope = 'read:workspace';
const WRITE: EmployeeMcpResourceScope = 'write:workspace';

/** The choice as asked: edit implies read. */
export function normalizeDocumentAccess(access: DocumentAccess): DocumentAccess {
  return { read: access.read || access.write, write: access.write };
}

/** The resource scopes a choice gives: none, read, or read and write. */
export function documentAccessScopes(access: DocumentAccess): EmployeeMcpResourceScope[] {
  const { read, write } = normalizeDocumentAccess(access);
  return [...(read ? [READ] : []), ...(write ? [WRITE] : [])];
}

/** What a token's scopes allow: read with `read:workspace`, edit with `write:workspace` (the tools check each alone). */
export function documentAccessOf(scopes: readonly string[]): DocumentAccess {
  return { read: scopes.includes(READ), write: scopes.includes(WRITE) };
}

/** `scopes` with its document scopes replaced by the choice's; every other scope is kept as it is. */
export function withDocumentAccess(scopes: readonly string[], access: DocumentAccess): string[] {
  return [...scopes.filter((scope) => scope !== READ && scope !== WRITE), ...documentAccessScopes(access)];
}

const activeAgentTokens = (orgId: string, employeeId: string) => and(
  eq(mcpTokens.org_id, orgId), eq(mcpTokens.agent_employee_id, employeeId),
  eq(mcpTokens.principal_kind, 'agent'), isNull(mcpTokens.revoked_at),
);

/** The agent's document access from its live MCP tokens (each scope held by any of them); `token` false when it has none. */
export async function readDocumentAccess(x: DbExecutor, orgId: string, employeeId: string): Promise<DocumentAccess & { token: boolean }> {
  const rows = await x.select({ scopes: mcpTokens.scopes }).from(mcpTokens).where(activeAgentTokens(orgId, employeeId));
  const scopes = rows.flatMap((row) => row.scopes);
  return { ...documentAccessOf(scopes), token: rows.length > 0 };
}

/**
 * The document scopes the agent's live MCP tokens hold now, exactly as held
 * (an edit-only token stays edit-only; none without a token), read under the
 * employee lock in the caller's transaction (the management choke point's).
 * Token regeneration carries these over, so a new token never gains or loses
 * document access from what a page had cached (review of #699).
 */
export async function heldDocumentScopesInTx(tx: DbExecutor, orgId: string, employeeId: string): Promise<EmployeeMcpResourceScope[]> {
  // The employee, then its tokens: the order token issue and private-resource readers use (mcp-token.ts).
  await tx.select({ id: agentEmployees.id }).from(agentEmployees)
    .where(and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.id, employeeId))).for('update');
  const rows = await tx.select({ scopes: mcpTokens.scopes }).from(mcpTokens)
    .where(activeAgentTokens(orgId, employeeId)).for('update');
  const held = new Set(rows.flatMap((row) => row.scopes));
  return [READ, WRITE].filter((scope) => held.has(scope));
}

/** True for the two document scopes. */
export function isDocumentScope(scope: string): boolean {
  return scope === READ || scope === WRITE;
}

/**
 * Sets the document scopes of every live MCP token of the agent to the
 * choice, in the caller's transaction (the management choke point's), keeping
 * every other scope. The tokens keep working: nothing is rotated. Returns the
 * access the tokens now give.
 */
export async function setDocumentAccessInTx(tx: DbExecutor, orgId: string, employeeId: string, access: DocumentAccess, agent?: ManagedAgent): Promise<DocumentAccess & { token: boolean }> {
  // The employee, then its tokens: the order token issue and private-resource readers use (mcp-token.ts).
  await tx.select({ id: agentEmployees.id }).from(agentEmployees)
    .where(and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.id, employeeId))).for('update');
  const rows = await tx.select({ id: mcpTokens.id, scopes: mcpTokens.scopes }).from(mcpTokens)
    .where(activeAgentTokens(orgId, employeeId)).for('update');
  // Check each token. A scope on one does not permit adding it to another.
  if (agent?.ownerLeft && documentAccessScopes(access).some(scope =>
    !rows.length || rows.some(row => !row.scopes.includes(scope)))) requireCurrentOwner(agent);
  const now = new Date();
  for (const row of rows) {
    await tx.update(mcpTokens).set({ scopes: withDocumentAccess(row.scopes, access), updated_at: now })
      .where(and(eq(mcpTokens.org_id, orgId), eq(mcpTokens.id, row.id)));
  }
  return { ...(rows.length > 0 ? normalizeDocumentAccess(access) : { read: false, write: false }), token: rows.length > 0 };
}

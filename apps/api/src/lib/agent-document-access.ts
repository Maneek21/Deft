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
import { and, eq, isNull, or } from 'drizzle-orm';
import { agentEmployees, mcpTokens } from '@deft/db/schema';
import { db } from './db.js';
import { requireCurrentOwner, type ManagedAgent } from './agent-management.js';
import { canonicalDeftyEmployeeCondition } from './defty-identity.js';
import { EMPLOYEE_MCP_APP_SCOPES, EMPLOYEE_MCP_RESOURCE_SCOPES, olderKeyIsOn, type DbExecutor, type EmployeeMcpAppScope, type EmployeeMcpResourceScope } from './mcp-token.js';

export type DocumentAccess = { read: boolean; write: boolean };

const READ: EmployeeMcpResourceScope = 'read:workspace';
const WRITE: EmployeeMcpResourceScope = 'write:workspace';
/** "Can change records in apps": its own box beside the two for documents. The app's own setting decides too. */
const CHANGE_RECORDS: EmployeeMcpResourceScope = 'write:modules';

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

/** What to change of an agent's access. What is left out stays exactly as each of its keys holds it. */
export type AccessChange = Partial<DocumentAccess> & { change_app_records?: boolean };

/**
 * Each scope that a change names, and whether it is given. Giving edit gives read, and taking read away takes edit
 * away, also when the change names only the one: nobody is left with edit alone.
 */
function namedScopes({ read, write, change_app_records: changeRecords }: AccessChange): Map<string, boolean> {
  const named: Array<[string, boolean | undefined]> = [
    [READ, write ? true : read], [WRITE, read === false ? write ?? false : write], [CHANGE_RECORDS, changeRecords],
  ];
  return new Map(named.filter((entry): entry is [string, boolean] => entry[1] !== undefined));
}

/** `scopes` with those that the change names given or taken away; every other scope is kept as it is. */
export function withAccessChange(scopes: readonly string[], change: AccessChange): string[] {
  const named = namedScopes(change);
  return [...scopes.filter((scope) => !named.has(scope)), ...[...named].filter(([, given]) => given).map(([scope]) => scope)];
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
 * Whether every key that the agent can sign in with now may read documents: for a text that is made for the agent and
 * not for one of its keys. A key from before keys had rows of their own reads none.
 */
export async function everyKeyReadsDocuments(x: Pick<DbExecutor, 'select'>, orgId: string, employeeId: string): Promise<boolean> {
  const rows = await x.select({ scopes: mcpTokens.scopes }).from(mcpTokens).where(activeAgentTokens(orgId, employeeId));
  if (rows.length === 0 || rows.some((row) => !row.scopes.includes(READ))) return false;
  const older = await x.select({ id: agentEmployees.id }).from(agentEmployees)
    .where(and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.id, employeeId), olderKeyIsOn()));
  return older.length === 0;
}

/** Share one live decision across the batches of a single read. */
export function refsForEveryKey(orgId: string, employeeId: string) {
  let access: Promise<boolean> | undefined;
  return async <T extends { resource_type: string }>(refs: T[]): Promise<T[]> => {
    if (!refs.some(ref => ref.resource_type === 'document')) return refs;
    access ??= everyKeyReadsDocuments(db, orgId, employeeId);
    return await access ? refs : refs.filter(ref => ref.resource_type !== 'document');
  };
}

/** Whether a live MCP token of the agent may change records in apps. */
export async function readRecordChangeAccess(x: Pick<DbExecutor, 'select'>, orgId: string, employeeId: string): Promise<boolean> {
  const rows = await x.select({ scopes: mcpTokens.scopes }).from(mcpTokens).where(activeAgentTokens(orgId, employeeId));
  return rows.some((row) => row.scopes.includes(CHANGE_RECORDS));
}

/** The answer to an agent that may not change records in apps: where a person switches it on. */
export const WHERE_TO_ALLOW_CHANGES = 'An owner or admin can switch on "Can change records in apps" for this agent in Deft: '
  + 'Settings, Agent employees, the agent, Developer. The app must also be set to Read and write for agents.';
export const NO_RECORD_CHANGES = `Missing MCP scope: write:modules. ${WHERE_TO_ALLOW_CHANGES}`;

/**
 * Whether the agent may change records in apps now: a live key of it says so, or it signs in with a key from before
 * keys had rows of their own, and so without a list of rights. Defty has no key and is not asked.
 */
export async function mayChangeRecords(x: Pick<DbExecutor, 'select'>, orgId: string, employeeId: string): Promise<boolean> {
  if (await readRecordChangeAccess(x, orgId, employeeId)) return true;
  const rows = await x.select({ id: agentEmployees.id }).from(agentEmployees)
    .where(and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.id, employeeId), or(olderKeyIsOn(), canonicalDeftyEmployeeCondition())));
  return rows.length > 0;
}

/** Every scope that can be given to an agent, as its live MCP tokens hold them now: a new key made in Settings starts with these. */
export async function heldScopesInTx(tx: DbExecutor, orgId: string, employeeId: string): Promise<{ app: EmployeeMcpAppScope[]; resource: EmployeeMcpResourceScope[] }> {
  const held = await lockedHeldScopes(tx, orgId, employeeId);
  return {
    app: EMPLOYEE_MCP_APP_SCOPES.filter((scope) => held.has(scope)),
    resource: EMPLOYEE_MCP_RESOURCE_SCOPES.filter((scope) => held.has(scope)),
  };
}

/**
 * The document scopes the agent's live MCP tokens hold now, exactly as held
 * (an edit-only token stays edit-only; none without a token), read under the
 * employee lock in the caller's transaction (the management choke point's).
 * Token regeneration carries these over, so a new token never gains or loses
 * document access from what a page had cached (review of #699).
 */
export async function heldDocumentScopesInTx(tx: DbExecutor, orgId: string, employeeId: string): Promise<EmployeeMcpResourceScope[]> {
  const held = await lockedHeldScopes(tx, orgId, employeeId);
  return [READ, WRITE].filter((scope) => held.has(scope));
}

async function lockedHeldScopes(tx: DbExecutor, orgId: string, employeeId: string): Promise<Set<string>> {
  // The employee, then its tokens: the order token issue and private-resource readers use (mcp-token.ts).
  await tx.select({ id: agentEmployees.id }).from(agentEmployees)
    .where(and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.id, employeeId))).for('update');
  const rows = await tx.select({ scopes: mcpTokens.scopes }).from(mcpTokens)
    .where(activeAgentTokens(orgId, employeeId)).for('update');
  return new Set(rows.flatMap((row) => row.scopes));
}

/** True for the two document scopes. */
export function isDocumentScope(scope: string): boolean {
  return scope === READ || scope === WRITE;
}

/**
 * Gives or takes away what the change names on every live MCP token of the
 * agent, in the caller's transaction (the management choke point's), keeping
 * every other scope as the token holds it under the lock. The tokens keep
 * working: nothing is rotated. Returns the document access they now give.
 */
export async function setDocumentAccessInTx(tx: DbExecutor, orgId: string, employeeId: string, change: AccessChange, agent?: ManagedAgent): Promise<DocumentAccess & { token: boolean }> {
  // The employee, then its tokens: the order token issue and private-resource readers use (mcp-token.ts).
  await tx.select({ id: agentEmployees.id }).from(agentEmployees)
    .where(and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.id, employeeId))).for('update');
  const rows = await tx.select({ id: mcpTokens.id, scopes: mcpTokens.scopes }).from(mcpTokens)
    .where(activeAgentTokens(orgId, employeeId)).for('update');
  // Check each token. A scope on one does not permit adding it to another.
  if (agent?.ownerLeft && withAccessChange([], change).some(scope =>
    !rows.length || rows.some(row => !row.scopes.includes(scope)))) requireCurrentOwner(agent);
  const now = new Date();
  const held: string[] = [];
  for (const row of rows) {
    const next = withAccessChange(row.scopes, change);
    held.push(...next);
    await tx.update(mcpTokens).set({ scopes: next, updated_at: now })
      .where(and(eq(mcpTokens.org_id, orgId), eq(mcpTokens.id, row.id)));
  }
  return { ...documentAccessOf(held), token: rows.length > 0 };
}

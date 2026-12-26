/**
 * MCP bearer token issuer + resolver.
 *
 * One bearer = one BYOA agent. The agent presents the raw token to Deft on
 * every MCP request; Deft bcrypt-compares it against all live employee rows
 * to find the owning employee. Employee identity comes from that credential,
 * never from model-authored tool arguments.
 *
 * Defty (the in-process built-in agent) does not transit MCP — it has no
 * `agent_employees` row and never participates in bearer auth. Every row in
 * `agent_employees` is a BYOA agent.
 */
import type { prepareEmployeeApiKey } from './agent-token-material.js';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { keyHashing } from './password-hashing.js';
import { eq, and, exists, inArray, isNotNull, isNull, not, notExists, or, sql } from 'drizzle-orm';
import { db } from './db.js';
import { lastUseUpdate } from './headless-auth-last-use.js';
import { agentEmployees, apiKeys, mcpTokens, orgMembers } from '@deft/db/schema';
import type { TrustLevel } from './mcp-tools/types.js';
import { OAuthMcpError, personalScopesForRole, resolveOAuthAccessToken, resolveUnambiguousOAuthToken, withApprovalScopeGuard } from './oauth-mcp.js';
import { personalAgentBlockedSql } from './agent-personal-program.js';
import { personalAgentRowSql } from './personal-agent-rule.js';
import { VerifiedBearerCache, firstMatchInOrder, verifiedBearerKey } from './verified-bearer-cache.js';

const BCRYPT_ROUNDS = 10;

/**
 * Bearers that already passed bcrypt against a stored hash (see
 * verified-bearer-cache.ts). It only lets a request skip a compare whose
 * answer is already known: the row is still read fresh on every request and
 * every filter, version, scope and membership check still runs. One per
 * process; another process simply starts cold and runs the full compare.
 */
const verifiedBearers = new VerifiedBearerCache();
const compareCounts = { prefix: 0, gateway: 0 };

/** Every bearer compare in this module goes through here so tests can count them per loop. */
async function compareBearer(bearer: string, storedHash: string, loop: 'prefix' | 'gateway'): Promise<boolean> {
  compareCounts[loop] += 1;
  return keyHashing.compare(bearer, storedHash);
}

/**
 * Test hooks: empty the cache and read its counters. Neither can add an
 * entry or change what a bearer resolves to.
 */
export const mcpTokenVerificationCacheForTests = Object.freeze({
  clear(): void {
    verifiedBearers.clear();
    compareCounts.prefix = 0;
    compareCounts.gateway = 0;
  },
  stats(): { size: number; hits: number; misses: number; bcrypt_compares: number; prefix_compares: number; gateway_compares: number } {
    return {
      ...verifiedBearers.stats(),
      bcrypt_compares: compareCounts.prefix + compareCounts.gateway,
      prefix_compares: compareCounts.prefix,
      gateway_compares: compareCounts.gateway,
    };
  },
});

export type GatewayEmployee = {
  employee_id: string;
  slug: string;
  trust_level: TrustLevel;
  disabled_tools: string[];
  unhealthy: boolean;
  unhealthy_reason: string | null;
  /** A member's personal agent (lib/personal-agents.ts). */
  personal_agent?: true;
};

export type ResolvedGateway = {
  org_id: string;
  gateway_employees: GatewayEmployee[];
  /** Present only for a first-class scoped mcp_tokens credential. */
  token_id?: string;
  scopes?: string[];
};

export type McpHumanPrincipal = {
  kind: 'human' | 'oauth';
  token_id: string;
  org_id: string;
  user_id: string;
  role: 'owner' | 'admin' | 'member' | 'guest';
  scopes: string[];
  client_id?: string;
  grant_id?: string;
};

export type McpAgentPrincipal = {
  kind: 'agent';
  org_id: string;
  gateway_employees: GatewayEmployee[];
  /** Legacy agent_employees bearer hashes intentionally have neither. */
  token_id?: string;
  scopes: string[];
};

export type ResolvedMcpPrincipal = McpHumanPrincipal | McpAgentPrincipal;

export type FirstClassMcpAuthentication = Readonly<{
  token_id: string;
  org_id: string;
  principal_kind: 'human' | 'agent';
  user_id: string;
  employee_id: string | null;
  token_authorization_version: number;
  token_hash_digest: string;
  scopes: readonly string[];
  employee_authorization_version: number | null;
  membership_authorization_version: number;
}>;
// Only a first-class credential whose bearer passed bcrypt can populate this
// map: either the compare in this request, or a cache entry that was written
// only after such a compare and whose freshly read row still holds the
// byte-identical hash. Plain ToolContext objects, actor strings, cloned
// principals and OAuth cannot do so.
const firstClassAuthentications = new WeakMap<ResolvedMcpPrincipal, FirstClassMcpAuthentication>();
export function firstClassMcpAuthentication(principal: ResolvedMcpPrincipal): FirstClassMcpAuthentication | null {
  return firstClassAuthentications.get(principal) ?? null;
}

declare const privateInvocationBrand: unique symbol;
export type PrivateMcpInvocation = Readonly<{ [privateInvocationBrand]: true }>;
const privateInvocations = new WeakMap<PrivateMcpInvocation, Readonly<{
  authentication: FirstClassMcpAuthentication;
  signal: AbortSignal;
  deadline: number;
}>>();
/** Per-dispatch authority handle; it is neither serializable nor replayable as args. */
export function createPrivateMcpInvocation(principal: ResolvedMcpPrincipal, signal: AbortSignal): PrivateMcpInvocation | null {
  const authentication = firstClassMcpAuthentication(principal);
  if (!authentication || !authentication.scopes.includes('read:app-private-resources')) return null;
  const invocation = Object.freeze({}) as PrivateMcpInvocation;
  privateInvocations.set(invocation, Object.freeze({ authentication, signal, deadline: performance.now() + 3000 }));
  return invocation;
}
export function privateMcpInvocationAuthority(invocation: PrivateMcpInvocation) {
  return privateInvocations.get(invocation) ?? null;
}

export class McpAuthError extends Error {
  constructor(
    public readonly status: 400 | 401 | 403 | 429 | 500,
    public readonly code: string,
    message: string,
    public readonly scope?: string,
  ) {
    super(message);
    this.name = 'McpAuthError';
  }
}

export const EMPLOYEE_MCP_APP_SCOPES = [
  'read:apps',
  'invoke:apps',
  'read:app-runs',
] as const;

export const EMPLOYEE_MCP_RESOURCE_SCOPES = [
  'read:workspace',
  'write:workspace',
  'read:messages',
  'read:wiki',
  'read:tasks',
  'write:tasks',
  'write:modules',
  'read:app-private-resources',
] as const;

export type EmployeeMcpAppScope = typeof EMPLOYEE_MCP_APP_SCOPES[number];
export type EmployeeMcpResourceScope = typeof EMPLOYEE_MCP_RESOURCE_SCOPES[number];
export type EmployeeMcpScope = 'read:modules' | EmployeeMcpAppScope | EmployeeMcpResourceScope;

export type IssuedEmployeeMcpToken = Readonly<{
  raw: string;
  prefix: string;
  tokenId: string;
  tokenHash: string;
  scopes: readonly EmployeeMcpScope[];
}>;

/**
 * Issue a first-class employee MCP credential and keep the historical
 * agent_employees hash in sync. An empty App-scope selection is intentional:
 * existing employee issuance remains App-blind until an operator explicitly
 * selects one of the additive App scopes.
 */
/** A database handle or an open transaction (lib/agent-management.ts) to run on. */
export type DbExecutor = Pick<typeof db, 'select' | 'insert' | 'update' | 'delete' | 'transaction'>;

export async function issueScopedEmployeeMcpToken(params: {
  prepared?: Awaited<ReturnType<typeof prepareEmployeeApiKey>>;
  /** Run inside this transaction (a savepoint) instead of a new connection. */
  executor?: DbExecutor;
  orgId: string;
  employeeId: string;
  name?: string;
  createdBy?: string;
  scopes?: readonly EmployeeMcpAppScope[];
  resourceScopes?: readonly EmployeeMcpResourceScope[];
  /** For a personal agent, which reads no App: leaves out read:modules. */
  withoutModules?: boolean;
  rawToken?: string;
  revokeExisting?: boolean;
  bcryptRounds?: number;
}): Promise<IssuedEmployeeMcpToken> {
  const requestedAppScopes = [...new Set(params.scopes ?? [])];
  if (requestedAppScopes.some((scope) => !EMPLOYEE_MCP_APP_SCOPES.includes(scope))) {
    throw new Error('issueScopedEmployeeMcpToken: unsupported employee MCP scope');
  }
  const requestedResourceScopes = [...new Set(params.resourceScopes ?? [])];
  if (requestedResourceScopes.some((scope) => !EMPLOYEE_MCP_RESOURCE_SCOPES.includes(scope))) {
    throw new Error('issueScopedEmployeeMcpToken: unsupported employee MCP resource scope');
  }
  // App discovery/invocation authorizes both the module-backed resource and
  // the App operation. First-class employee credentials therefore carry the
  // base module-read scope, except those of a personal agent, while every
  // App scope remains opt-in.
  const scopes: EmployeeMcpScope[] = [...(params.withoutModules ? [] : ['read:modules' as const]), ...requestedResourceScopes, ...requestedAppScopes];
  const raw = params.prepared?.raw ?? params.rawToken ?? randomBytes(32).toString('base64url');
  if (raw.length < 16) throw new Error('issueScopedEmployeeMcpToken: token is too short');
  const prefix = raw.slice(0, 18);
  const tokenHash = params.prepared?.hash ?? await keyHashing.hash(raw, params.bcryptRounds ?? BCRYPT_ROUNDS);
  const now = new Date();

  return (params.executor ?? db).transaction(async (tx) => {
    const [employee] = await tx
      .select({ id: agentEmployees.id })
      .from(agentEmployees)
      .where(and(
        eq(agentEmployees.org_id, params.orgId),
        eq(agentEmployees.id, params.employeeId),
        eq(agentEmployees.is_deleted, false),
      ))
      .limit(1)
      // Private-resource readers lock this employee before the exact token.
      // Rotation must use the same order before revoking or inserting tokens.
      .for('update');
    if (!employee) {
      throw new Error(
        `issueScopedEmployeeMcpToken: no employee found for org ${params.orgId} id ${params.employeeId}`,
      );
    }

    if (params.revokeExisting) {
      await tx.update(mcpTokens).set({
        revoked_at: now,
        app_run_authorization_version: sql`${mcpTokens.app_run_authorization_version} + 1`,
        updated_at: now,
      }).where(and(
        eq(mcpTokens.org_id, params.orgId),
        eq(mcpTokens.agent_employee_id, params.employeeId),
        eq(mcpTokens.principal_kind, 'agent'),
        isNull(mcpTokens.revoked_at),
      ));
    }

    const [token] = await tx.insert(mcpTokens).values({
      org_id: params.orgId,
      agent_employee_id: params.employeeId,
      principal_kind: 'agent',
      name: params.name ?? 'Agent employee MCP token',
      token_hash: tokenHash,
      token_prefix: prefix,
      scopes,
      created_by: params.createdBy,
      created_at: now,
      updated_at: now,
    }).returning({ id: mcpTokens.id });
    if (!token) throw new Error('issueScopedEmployeeMcpToken: insert returned no row');

    await recordOlderKeysEndedInTx(tx, { orgId: params.orgId, employeeIds: [params.employeeId], at: now });
    await tx.update(agentEmployees).set({ mcp_token_hash: tokenHash })
      .where(and(
        eq(agentEmployees.org_id, params.orgId),
        eq(agentEmployees.id, params.employeeId),
      ));

    return Object.freeze({ raw, prefix, tokenId: token.id, tokenHash, scopes });
  });
}

/**
 * An older key has its hash on the agent's own row and nowhere else that signs
 * in. Before that hash is cleared or replaced, this keeps it as an ended
 * token, so the key is still known as the agent's and as ended. The empty
 * prefix matches no key. Run it with the agents' rows locked.
 */
export async function recordOlderKeysEndedInTx(
  tx: Pick<DbExecutor, 'select' | 'insert'>,
  { orgId, employeeIds, at, keyHash }: { orgId: string; employeeIds: string[]; at: Date; keyHash?: string },
): Promise<void> {
  const older = await tx.select({ id: agentEmployees.id, hash: agentEmployees.mcp_token_hash }).from(agentEmployees).where(and(
    eq(agentEmployees.org_id, orgId),
    inArray(agentEmployees.id, employeeIds),
    keyHash === undefined ? isNotNull(agentEmployees.mcp_token_hash) : eq(agentEmployees.mcp_token_hash, keyHash),
    notExists(tx.select({ id: mcpTokens.id }).from(mcpTokens).where(and(
      eq(mcpTokens.org_id, agentEmployees.org_id),
      eq(mcpTokens.agent_employee_id, agentEmployees.id),
      eq(mcpTokens.token_hash, agentEmployees.mcp_token_hash),
    ))),
  ));
  if (older.length === 0) return;
  await tx.insert(mcpTokens).values(older.map(({ id, hash }) => ({
    org_id: orgId, agent_employee_id: id, principal_kind: 'agent' as const, name: 'Older agent key',
    token_hash: hash!, token_prefix: '', scopes: [], revoked_at: at,
  })));
}

/**
 * End one key of an agent, named by its stored hash, and no other: its token,
 * and the hash on the agent's own row. Run it inside `manageAgent`, before any
 * write of `api_keys`: the same lock order as a rotation. Works for a paused or
 * deleted agent too. True when a key ended.
 */
export async function endEmployeeKeyInTx(
  tx: DbExecutor,
  { orgId, employeeId, keyHash }: { orgId: string; employeeId: string; keyHash: string },
): Promise<boolean> {
  const employee = and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.id, employeeId));
  await tx.select({ id: agentEmployees.id }).from(agentEmployees).where(employee).for('update');
  const now = new Date();
  const tokens = await tx.update(mcpTokens).set({
    revoked_at: now,
    app_run_authorization_version: sql`${mcpTokens.app_run_authorization_version} + 1`,
    updated_at: now,
  }).where(and(
    eq(mcpTokens.org_id, orgId),
    eq(mcpTokens.agent_employee_id, employeeId),
    eq(mcpTokens.principal_kind, 'agent'),
    eq(mcpTokens.token_hash, keyHash),
    isNull(mcpTokens.revoked_at),
  )).returning({ id: mcpTokens.id });
  await recordOlderKeysEndedInTx(tx, { orgId, employeeIds: [employeeId], at: now, keyHash });
  const older = await tx.update(agentEmployees).set({ mcp_token_hash: null })
    .where(and(employee, eq(agentEmployees.mcp_token_hash, keyHash)))
    .returning({ id: agentEmployees.id });
  return tokens.length + older.length > 0;
}

// For a query on `api_keys`: the token with the row's hash, and the agent's own row holding it.
const keyToken = sql`select 1 from ${mcpTokens} where ${mcpTokens.org_id} = ${apiKeys.org_id}
  and ${mcpTokens.agent_employee_id} = ${apiKeys.agent_employee_id} and ${mcpTokens.token_hash} = ${apiKeys.key_hash}`;
const liveKeyToken = sql`${keyToken} and ${mcpTokens.revoked_at} is null`;
const onAgentRow = sql`exists (select 1 from ${agentEmployees} where ${agentEmployees.org_id} = ${apiKeys.org_id}
  and ${agentEmployees.id} = ${apiKeys.agent_employee_id} and ${agentEmployees.mcp_token_hash} = ${apiKeys.key_hash})`;
const offInList = sql`exists (select 1 from ${apiKeys} off_row where off_row.org_id = ${apiKeys.org_id}
  and off_row.agent_employee_id = ${apiKeys.agent_employee_id} and off_row.key_hash = ${apiKeys.key_hash} and not off_row.is_active)`;
/** Whether this `api_keys` row is a key that signs an agent in (it may have ended). */
export const isAgentKeySql = sql<boolean>`(exists (${keyToken}) or ${onAgentRow})`;
/** Whether the key is on. An agent's key is on until it ends; as at sign-in, its token decides before the agent's row. */
export const keyIsOnSql = sql<boolean>`case when ${isAgentKeySql}
  then exists (${liveKeyToken}) or (not exists (${keyToken}) and ${onAgentRow} and not ${offInList}) else ${apiKeys.is_active} end`;

/**
 * Generate a raw token, bcrypt-hash it, and write the hash into the
 * `agent_employees` row identified by (orgId, employeeId). Returns the raw
 * token exactly once.
 */
export async function issueEmployeeToken(
  orgId: string,
  employeeId: string,
  scopes: readonly EmployeeMcpAppScope[] = [],
): Promise<string> {
  return (await issueScopedEmployeeMcpToken({
    orgId,
    employeeId,
    scopes,
    revokeExisting: true,
  })).raw;
}

export async function issuePersonalMcpToken(params: {
  orgId: string;
  userId: string;
  roleAtConsent?: string;
  name: string;
  scopes: string[];
  createdBy: string;
}): Promise<{ raw: string; prefix: string; tokenId: string }> {
  const secret = randomBytes(32).toString('base64url');
  const raw = `deft_mcp_${secret}`;
  const prefix = raw.slice(0, 18);
  const hash = await keyHashing.hash(raw, BCRYPT_ROUNDS);
  const [row] = await withApprovalScopeGuard(params, tx => tx
    .insert(mcpTokens)
    .values({
      org_id: params.orgId,
      user_id: params.userId,
      principal_kind: 'human',
      name: params.name,
      token_hash: hash,
      token_prefix: prefix,
      scopes: params.scopes,
      created_by: params.createdBy,
    })
    .returning({ id: mcpTokens.id }));
  if (!row?.id) throw new Error('issuePersonalMcpToken: insert returned no row');
  return { raw, prefix, tokenId: row.id };
}

/**
 * Resolve a bearer token to its owning employee. Walks all live
 * `agent_employees` rows that have a non-null `mcp_token_hash` and
 * bcrypt-compares. The first match wins.
 *
 * In MVP this is a linear scan. Fine at the <100 employee scale a
 * self-hosted Deft instance operates at.
 */
const gatewayColumns = {
  id: agentEmployees.id,
  org_id: agentEmployees.org_id,
  slug: agentEmployees.slug,
  mcp_token_hash: agentEmployees.mcp_token_hash,
  trust_level: agentEmployees.trust_level,
  disabled_tools: agentEmployees.disabled_tools,
  unhealthy: agentEmployees.unhealthy,
  unhealthy_reason: agentEmployees.unhealthy_reason,
  is_active: agentEmployees.is_active,
};

type GatewayRow = {
  id: string;
  org_id: string;
  slug: string;
  trust_level: string;
  disabled_tools: string[] | null;
  unhealthy: boolean;
  unhealthy_reason: string | null;
};

function gatewayResult(row: GatewayRow): ResolvedGateway {
  return {
    org_id: row.org_id,
    gateway_employees: [
      {
        employee_id: row.id,
        slug: row.slug,
        trust_level: row.trust_level as TrustLevel,
        disabled_tools: row.disabled_tools ?? [],
        unhealthy: row.unhealthy,
        unhealthy_reason: row.unhealthy_reason,
      },
    ],
  };
}

// bcryptjs shares the Node event loop. Admit cold scans before fetching
// candidates, with no waiting queue. Each scan compares one hash at a time.
const MAX_COLD_GATEWAY_SCANS = 2;
let coldGatewayScans = 0;
const sourceKey = randomBytes(32);
const activeSources = new Set<string>();
type ClientSource = () => Promise<string>;

function checkGatewayCapacity(source?: string) {
  if (coldGatewayScans >= MAX_COLD_GATEWAY_SCANS || (source && activeSources.has(source))) {
    throw new McpAuthError(429, 'rate_limited', 'MCP connection checks are busy. Try again shortly.');
  }
}

/** For a query on `agent_employees`: its own row holds an older key that has not ended. */
const olderKeyIsOn = () => and(
  isNotNull(agentEmployees.mcp_token_hash),
  // A personal agent only ever has first-class keys, checked with its owner below.
  not(personalAgentRowSql),
  // Any prefix can become a scoped key during a scan. Exclude mirrored
  // hashes, including revoked keys, on initial, warm and confirmation reads.
  notExists(db.select({ id: mcpTokens.id }).from(mcpTokens).where(and(
    eq(mcpTokens.org_id, agentEmployees.org_id),
    eq(mcpTokens.agent_employee_id, agentEmployees.id),
    eq(mcpTokens.token_hash, agentEmployees.mcp_token_hash),
  ))),
  // An older key that was switched off in the list of keys has ended.
  notExists(db.select({ id: apiKeys.id }).from(apiKeys).where(and(
    eq(apiKeys.org_id, agentEmployees.org_id),
    eq(apiKeys.agent_employee_id, agentEmployees.id),
    eq(apiKeys.key_hash, agentEmployees.mcp_token_hash),
    eq(apiKeys.is_active, false),
  ))),
);

/** Which agents of the workspace, or whether this one, have a key that is on, by the rules of the sign-in. */
export async function employeesWithKey(orgId: string, employeeId?: string): Promise<Set<string>> {
  const rows = await db.select({ id: agentEmployees.id }).from(agentEmployees).where(and(
    eq(agentEmployees.org_id, orgId),
    employeeId === undefined ? undefined : eq(agentEmployees.id, employeeId),
    or(olderKeyIsOn(), exists(db.select({ id: mcpTokens.id }).from(mcpTokens).where(and(
      eq(mcpTokens.org_id, agentEmployees.org_id),
      eq(mcpTokens.agent_employee_id, agentEmployees.id),
      eq(mcpTokens.principal_kind, 'agent'),
      isNull(mcpTokens.revoked_at),
    )))),
  ));
  return new Set(rows.map((row) => row.id));
}
export const employeeHasKey = async (orgId: string, employeeId: string): Promise<boolean> => (await employeesWithKey(orgId, employeeId)).has(employeeId);

async function lookupGatewayToken(bearer: string, clientSource?: ClientSource): Promise<ResolvedGateway> {
  if (!bearer || bearer.length < 16) {
    throw new McpAuthError(401, 'unauthorized', 'Missing or malformed bearer token');
  }

  const liveEmployeeWithHash = and(
    eq(agentEmployees.is_active, true),
    eq(agentEmployees.is_deleted, false),
    olderKeyIsOn(),
  );
  const cacheKey = verifiedBearerKey(bearer);

  // A bearer this process already matched: read only that employee, with the
  // same filters as the scan, and skip the compare only if its stored hash is
  // still byte-identical. Otherwise fall through to the full scan.
  // The scan below has no defined order, so when more than one employee hash
  // matches one bearer, which one wins is not defined today either. Issuance
  // never gives two employees the same raw token: values are random, and
  // cloning an employee does not copy its hash. A hit still re-reads that one
  // row with the scan's filters.
  const cachedEmployeeId = verifiedBearers.candidate(cacheKey, 'agent_employee');
  if (cachedEmployeeId) {
    const [row] = await db
      .select(gatewayColumns)
      .from(agentEmployees)
      .where(and(eq(agentEmployees.id, cachedEmployeeId), liveEmployeeWithHash))
      .limit(1);
    if (row && verifiedBearers.confirm(cacheKey, 'agent_employee', row.id, row.mcp_token_hash)) {
      return gatewayResult(row);
    }
    verifiedBearers.forget(cacheKey, 'agent_employee');
  }

  // Resolve the trusted address only on the cold path. Keep a process-keyed
  // digest only while the scan runs. Direct callers have no HTTP peer.
  if (clientSource) checkGatewayCapacity();
  const source = clientSource
    ? createHmac('sha256', sourceKey).update(await clientSource()).digest('hex')
    : undefined;
  checkGatewayCapacity(source);
  if (source) activeSources.add(source);
  coldGatewayScans++;
  try {
    const candidates = await db
      .select(gatewayColumns)
      .from(agentEmployees)
      .where(liveEmployeeWithHash);

    if (candidates.length > 0) verifiedBearers.recordMiss();
    for (const row of candidates) {
      if (!row.mcp_token_hash) continue;
      // eslint-disable-next-line no-await-in-loop
      const ok = await compareBearer(bearer, row.mcp_token_hash, 'gateway');
      if (!ok) continue;
      // Serial comparisons can outlive a rotation, pause or policy change.
      // Confirm only the matched identity against the same live filters.
      const [current] = await db.select(gatewayColumns).from(agentEmployees).where(and(
        eq(agentEmployees.org_id, row.org_id),
        eq(agentEmployees.id, row.id),
        liveEmployeeWithHash,
      )).limit(1);
      if (!current || current.mcp_token_hash !== row.mcp_token_hash) {
        throw new McpAuthError(401, 'unauthorized', 'Invalid bearer token');
      }
      verifiedBearers.remember(cacheKey, 'agent_employee', current.id, current.mcp_token_hash);
      return gatewayResult(current);
    }
    throw new McpAuthError(401, 'unauthorized', 'Invalid bearer token');
  } finally {
    coldGatewayScans--;
    if (source) activeSources.delete(source);
  }
}

const credentialColumns = {
  id: mcpTokens.id,
  org_id: mcpTokens.org_id,
  user_id: mcpTokens.user_id,
  agent_employee_id: mcpTokens.agent_employee_id,
  principal_kind: mcpTokens.principal_kind,
  token_hash: mcpTokens.token_hash,
  authorization_version: mcpTokens.app_run_authorization_version,
  scopes: mcpTokens.scopes,
  revoked_at: mcpTokens.revoked_at,
  last_used_at: mcpTokens.last_used_at,
};

type CredentialIdentity = Pick<typeof mcpTokens.$inferSelect,
  'id' | 'org_id' | 'user_id' | 'agent_employee_id' | 'principal_kind' | 'token_hash' | 'revoked_at'>;

function confirmCredential(matched: CredentialIdentity, current: CredentialIdentity | undefined) {
  if (!current || current.revoked_at || current.id !== matched.id || current.org_id !== matched.org_id ||
      current.token_hash !== matched.token_hash ||
      current.principal_kind !== matched.principal_kind || current.user_id !== matched.user_id ||
      current.agent_employee_id !== matched.agent_employee_id) {
    throw new McpAuthError(401, 'unauthorized', 'Invalid bearer token');
  }
}

export async function resolveMcpPrincipal(bearer: string, clientSource?: ClientSource): Promise<ResolvedMcpPrincipal> {
  if (!bearer || bearer.length < 16) {
    throw new McpAuthError(401, 'unauthorized', 'Missing or malformed bearer token');
  }

  async function resolveOAuth(checkPrefix: boolean): Promise<McpHumanPrincipal | { candidates: CredentialIdentity[]; hasOAuth: boolean }> {
    try {
      const oauth = checkPrefix ? await resolveUnambiguousOAuthToken(bearer) : await resolveOAuthAccessToken(bearer);
      if ('candidates' in oauth) return oauth;
      return {
        kind: 'oauth',
        token_id: oauth.token_id,
        grant_id: oauth.grant_id,
        org_id: oauth.org_id,
        user_id: oauth.user_id,
        role: oauth.role,
        scopes: oauth.scopes,
        client_id: oauth.client_id,
      };
    } catch (err) {
      if (!(err instanceof OAuthMcpError)) throw err;
      if (err.code === 'unauthorized') throw new McpAuthError(401, 'unauthorized', 'Invalid bearer token');
      throw new McpAuthError(err.status, err.code, err.message);
    }
  }
  const oauth = bearer.startsWith('deft_oat_') ? await resolveOAuth(true) : null;
  if (oauth && 'kind' in oauth) return oauth;

  const tokenCandidates: CredentialIdentity[] = oauth?.candidates ?? await db
      .select({
        id: mcpTokens.id,
        org_id: mcpTokens.org_id,
        user_id: mcpTokens.user_id,
        agent_employee_id: mcpTokens.agent_employee_id,
        principal_kind: mcpTokens.principal_kind,
        token_hash: mcpTokens.token_hash,
        revoked_at: mcpTokens.revoked_at,
      })
      .from(mcpTokens)
      .where(eq(mcpTokens.token_prefix, bearer.slice(0, 18)));

  // The same prefix read as always, walked in the order it returned. A bearer
  // this process already matched skips the compare only at its cached row's
  // own position, and only when that freshly read row's stored hash is
  // byte-identical to the hash that matched; every other candidate is
  // compared, so an earlier matching row still wins. Then exactly the same
  // post-match checks run as after a compare.
  const cacheKey = verifiedBearerKey(bearer);
  const cachedTokenId = verifiedBearers.candidate(cacheKey, 'mcp_token');
  let prefixCompares = 0;
  const found = await firstMatchInOrder(
    tokenCandidates,
    (row) => row.id === cachedTokenId && verifiedBearers.confirm(cacheKey, 'mcp_token', row.id, row.token_hash),
    (row) => {
      prefixCompares += 1;
      return compareBearer(bearer, row.token_hash, 'prefix');
    },
  );
  if (prefixCompares > 0) verifiedBearers.recordMiss();
  // The cached row was gone, changed, or not the row that matched first.
  if (cachedTokenId && !(found && !found.compared)) verifiedBearers.forget(cacheKey, 'mcp_token');
  const matched = found?.row;
  const comparedNow = found?.compared ?? false;
  if (matched) {
    // Everything after the match is the same whether the match came from this
    // request's compare or from a verified cache hit: the same fresh reads,
    // the same filters, the same principal or the same error.
    const exactCredential = and(
      eq(mcpTokens.id, matched.id),
      eq(mcpTokens.org_id, matched.org_id),
      eq(mcpTokens.token_prefix, bearer.slice(0, 18)),
    );
    let principal: ResolvedMcpPrincipal;
    try {
      // A revoked first-class employee credential must never be resurrected by
      // the compatibility hash copied to agent_employees.
      if (matched.revoked_at) throw new McpAuthError(401, 'unauthorized', 'Invalid bearer token');
      if (matched.principal_kind === 'human' && matched.user_id) {
        const [member] = await db
          .select({ credential: credentialColumns, role: orgMembers.role, is_active: orgMembers.is_active,
            authorization_version: orgMembers.app_run_authorization_version })
          .from(mcpTokens)
          .leftJoin(orgMembers, and(eq(orgMembers.org_id, mcpTokens.org_id), eq(orgMembers.user_id, mcpTokens.user_id)))
          .where(exactCredential)
          .limit(1);
        confirmCredential(matched, member?.credential);
        if (!member?.is_active || !member.role || member.authorization_version === null) {
          throw new McpAuthError(403, 'forbidden', 'MCP token owner is not an active org member');
        }
        const row = member.credential;
        const usage = lastUseUpdate(mcpTokens, row);
        if (usage) await db.update(mcpTokens).set(usage.values).where(usage.where);
        const human: McpHumanPrincipal = {
          kind: 'human',
          token_id: row.id,
          org_id: row.org_id,
          user_id: matched.user_id,
          role: member.role as McpHumanPrincipal['role'],
          scopes: personalScopesForRole(row.scopes ?? [], member.role),
        };
        firstClassAuthentications.set(human, Object.freeze({
          token_id: row.id, org_id: row.org_id, principal_kind: 'human', user_id: matched.user_id,
          employee_id: null, token_authorization_version: row.authorization_version,
          token_hash_digest: createHash('sha256').update(row.token_hash).digest('hex'),
          scopes: Object.freeze([...human.scopes].sort()), employee_authorization_version: null,
          membership_authorization_version: member.authorization_version,
        }));
        principal = human;
      } else if (matched.principal_kind === 'agent' && matched.agent_employee_id) {
        const [employee] = await db.select({
          credential: credentialColumns,
          id: agentEmployees.id,
          slug: agentEmployees.slug,
          trust_level: agentEmployees.trust_level,
          disabled_tools: agentEmployees.disabled_tools,
          unhealthy: agentEmployees.unhealthy,
          unhealthy_reason: agentEmployees.unhealthy_reason,
          user_id: agentEmployees.user_id,
          authorization_version: agentEmployees.app_run_authorization_version,
          membership_version: orgMembers.app_run_authorization_version,
          personal_agent: personalAgentRowSql,
        }).from(mcpTokens).leftJoin(agentEmployees, and(
          eq(agentEmployees.org_id, mcpTokens.org_id),
          eq(agentEmployees.id, mcpTokens.agent_employee_id),
          eq(agentEmployees.is_active, true),
          eq(agentEmployees.is_deleted, false),
          not(personalAgentBlockedSql()),
        )).leftJoin(orgMembers, and(
          eq(orgMembers.org_id, mcpTokens.org_id), eq(orgMembers.user_id, agentEmployees.user_id),
        )).where(exactCredential).limit(1);
        confirmCredential(matched, employee?.credential);
        if (!employee?.id || !employee.user_id || employee.slug === null || employee.unhealthy === null) {
          throw new McpAuthError(403, 'forbidden', 'Agent employee is inactive or unavailable');
        }
        const row = employee.credential;
        const usage = lastUseUpdate(mcpTokens, row);
        if (usage) await db.update(mcpTokens).set(usage.values).where(usage.where);
        const agent: McpAgentPrincipal = {
          kind: 'agent',
          token_id: row.id,
          org_id: row.org_id,
          scopes: row.scopes ?? [],
          gateway_employees: [{
            employee_id: employee.id,
            slug: employee.slug,
            trust_level: employee.trust_level as TrustLevel,
            disabled_tools: employee.disabled_tools ?? [],
            unhealthy: employee.unhealthy,
            unhealthy_reason: employee.unhealthy_reason,
            ...(employee.personal_agent ? { personal_agent: true as const } : {}),
          }],
        };
        firstClassAuthentications.set(agent, Object.freeze({
          token_id: row.id, org_id: row.org_id, principal_kind: 'agent', user_id: employee.user_id,
          employee_id: employee.id, token_authorization_version: row.authorization_version,
          token_hash_digest: createHash('sha256').update(row.token_hash).digest('hex'),
          scopes: Object.freeze([...(row.scopes ?? [])].sort()), employee_authorization_version: employee.authorization_version,
          membership_authorization_version: employee.membership_version ?? -1,
        }));
        principal = agent;
      } else {
        throw new McpAuthError(403, 'forbidden', 'MCP token principal is invalid');
      }
    } catch (err) {
      // A refused credential never keeps an entry. A matched first-class row
      // also decides this bearer before the gateway path can be reached, so
      // a gateway entry for it is dropped too.
      verifiedBearers.forget(cacheKey, 'mcp_token');
      verifiedBearers.forget(cacheKey, 'agent_employee');
      throw err;
    }
    // Written only after this request's successful compare and a successful
    // authentication; never for a failure or a refused credential.
    if (comparedNow) verifiedBearers.remember(cacheKey, 'mcp_token', matched.id, matched.token_hash);
    return principal;
  }

  if (oauth?.hasOAuth) {
    // Re-read after a potentially slow bcrypt comparison.
    const resolved = await resolveOAuth(false);
    if ('kind' in resolved) return resolved;
  }
  const agent = await lookupGatewayToken(bearer, clientSource);
  return { kind: 'agent', ...agent, scopes: [] };
}

/**
 * Validate that the declared `caller_employee_slug` matches the employee
 * we just resolved. Returns the narrowed employee on success.
 */
export function validateCallerSlug(
  resolved: ResolvedGateway,
  callerSlug: string,
): GatewayEmployee {
  if (!callerSlug || typeof callerSlug !== 'string') {
    throw new McpAuthError(
      400,
      'bad_request',
      'Missing arguments.caller_employee_slug',
    );
  }
  const hit = resolved.gateway_employees.find((e) => e.slug === callerSlug);
  if (!hit) {
    throw new McpAuthError(
      403,
      'forbidden',
      `Declared caller_employee_slug "${callerSlug}" is not registered for this token`,
    );
  }
  return hit;
}

/** Resolve the one employee authenticated by this bearer token. */
export function resolveAuthenticatedEmployee(resolved: ResolvedGateway): GatewayEmployee {
  if (resolved.gateway_employees.length !== 1) {
    throw new McpAuthError(
      403,
      'forbidden',
      'Agent employee bearer must resolve to exactly one employee',
    );
  }
  return resolved.gateway_employees[0]!;
}

/** Read the Authorization header and extract the bearer token value. */
export function extractBearer(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  const m = /^Bearer\s+(.+)$/i.exec(headerValue.trim());
  if (!m) return null;
  return m[1]!.trim();
}

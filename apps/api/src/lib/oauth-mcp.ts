import { createHash, randomBytes } from 'node:crypto';
import { and, arrayOverlaps, eq, inArray, isNull } from 'drizzle-orm';
import { db } from './db.js';
import { lastUseUpdate } from './headless-auth-last-use.js';
import { appPublicUrl, mcpResourceUrl, oauthIssuerUrl } from './public-url.js';
import {
  mcpTokens,
  oauthAccessTokens,
  oauthAuthorizationCodes,
  oauthAuditEvents,
  oauthClients,
  oauthGrants,
  oauthRefreshTokens,
  orgMembers,
  orgs,
  users,
} from '@deft/db/schema';

export const REMOTE_MCP_READ_SCOPES = [
  'read:workspace',
  'read:wiki',
  'read:tasks',
  'read:messages',
  'read:calendar',
  'read:modules',
] as const;

// What a request with no scope (or only legacy unknown names) is offered: read
// access only, App records included (read:modules), so an assistant a person
// connects can read the Apps that person can read. An App's "Defty and agents"
// setting governs Defty and agent employees, not a person's own assistant.
// Never write:modules or an App scope (REMOTE_MCP_APP_SCOPES). A grant keeps
// the scopes it was given: its tokens and refreshes are not widened by this.
export const REMOTE_MCP_DEFAULT_READ_SCOPES = [
  'read:workspace',
  'read:wiki',
  'read:tasks',
  'read:messages',
  'read:calendar',
  'read:modules',
] as const;

export const REMOTE_MCP_WRITE_SCOPES = [
  'write:tasks',
  'write:messages',
  'write:wiki',
  'write:calendar',
  'write:modules',
  'write:workspace',
  'approve:actions',
] as const;

// App actions and App Runs are deliberately additive. These scopes are
// advertised for an explicit grant, but never enter
// REMOTE_MCP_DEFAULT_READ_SCOPES, so a scope-less grant can read App records
// but cannot see App identities and grants, invoke App actions or read App Runs.
export const REMOTE_MCP_APP_SCOPES = [
  'read:apps',
  'invoke:apps',
  'read:app-runs',
] as const;

export const REMOTE_MCP_SCOPES = [
  ...REMOTE_MCP_READ_SCOPES,
  ...REMOTE_MCP_WRITE_SCOPES,
  ...REMOTE_MCP_APP_SCOPES,
] as const;

// Asking Defty to write from a text the app sends along (lib/connected-writing.ts).
// It spends the workspace's money, so it is never offered: only an app that
// named it when it registered can ask for it. The OAuth server advertises it,
// the MCP protected resource, where assistants look for what to ask for, does not.
export const REMOTE_MCP_WRITING_SCOPES = ['ask:defty'] as const;

// Authorization-only scope. It is advertised by the OAuth server, but not by
// the MCP protected resource because it does not grant access to workspace data.
export const REMOTE_MCP_AUTHORIZATION_SCOPES = [
  ...REMOTE_MCP_SCOPES,
  ...REMOTE_MCP_WRITING_SCOPES,
  'offline_access',
] as const;

export type RemoteMcpScope = typeof REMOTE_MCP_SCOPES[number];
type RemoteMcpAuthorizationScope = typeof REMOTE_MCP_AUTHORIZATION_SCOPES[number];
export type ConnectorProfile = 'knowledge' | 'task-helper' | 'workspace-operator';
export type AuthorizationScopeSelectionMode = 'client-requested' | 'deft-choice';

export type OAuthAccessPrincipal = {
  kind: 'oauth';
  token_id: string;
  grant_id: string;
  org_id: string;
  user_id: string;
  role: 'owner' | 'admin' | 'member' | 'guest';
  client_id: string;
  scopes: string[];
  connector_profile: ConnectorProfile;
};

export class OAuthMcpError extends Error {
  constructor(
    public readonly status: 400 | 401 | 403 | 500,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'OAuthMcpError';
  }
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function canReview(role: string | undefined) {
  return role === 'owner' || role === 'admin' || role === 'member';
}

/** Never for a guest. */
const NOT_FOR_GUESTS: ReadonlySet<string> = new Set(['approve:actions', ...REMOTE_MCP_WRITING_SCOPES]);

export function personalScopesForRole(scopes: readonly string[], role: string | undefined) {
  return scopes.filter(scope => !NOT_FOR_GUESTS.has(scope) || canReview(role));
}

// Hold membership through issuance. Only role-sensitive scopes need a role check.
export async function withApprovalScopeGuard<T>(
  input: { orgId: string; userId: string; scopes: string[]; roleAtConsent?: string; grantId?: string },
  issue: (tx: Pick<typeof db, 'insert' | 'update'>) => Promise<T>,
): Promise<T> {
  const needsReviewer = input.scopes.some(scope => NOT_FOR_GUESTS.has(scope));
  const checkRole = needsReviewer || input.scopes.includes('write:workspace');
  return db.transaction(async tx => {
    // Acquire the insert's foreign-key lock before the membership, in the
    // same order as lockMembership takes them for a role change.
    await tx.select({ id: users.id }).from(users).where(eq(users.id, input.userId)).for('key share');
    const [membership] = await tx.select({ role: orgMembers.role }).from(orgMembers).where(and(
      eq(orgMembers.org_id, input.orgId), eq(orgMembers.user_id, input.userId), eq(orgMembers.is_active, true),
    )).for('share');
    if (!membership) throw new OAuthMcpError(400, 'invalid_grant', 'Workspace membership ended');
    if ((needsReviewer && !canReview(membership.role))
      || (checkRole && input.roleAtConsent !== undefined && canReview(input.roleAtConsent) !== canReview(membership.role))) {
      throw new OAuthMcpError(400, 'invalid_scope', 'Review permissions again for your current workspace role.');
    }
    // An exchange or refresh may have read the grant before promotion.
    // Keep it live under the membership lock until both token rows exist.
    if (input.grantId) {
      const [grant] = await tx.select({ id: oauthGrants.id }).from(oauthGrants).where(and(
        eq(oauthGrants.id, input.grantId), eq(oauthGrants.org_id, input.orgId),
        eq(oauthGrants.user_id, input.userId), isNull(oauthGrants.revoked_at),
      )).for('share');
      if (!grant) throw new OAuthMcpError(400, 'invalid_grant', 'OAuth grant revoked');
    }
    return issue(tx);
  });
}

export function randomToken(prefix: string): string {
  return `${prefix}_${randomBytes(32).toString('base64url')}`;
}

// Reserved names are deliberately outside discovery, presets and grant types.
// Private App context already has a separate personal-token grant.
const unavailableOAuthScopes = new Set([
  'write:message-management', 'write:sharing', 'write:files', 'write:spaces',
  'write:personal', 'write:task-dispatch', 'write:attendees', 'write:bulk',
  'read:defty-history', 'read:app-private-resources',
]);

// Registration checks the names supplied, before normalization discards
// unknown entries. Mixed lists retain their existing registration behavior.
export function reservedOnlyRequest(scope?: string): string[] {
  const names = scope?.trim().split(/\s+/) ?? [];
  return names.every(name => unavailableOAuthScopes.has(name)) ? [...new Set(names)] : [];
}

export function normalizeScopes(value: string | string[] | undefined | null): string[] {
  const raw = Array.isArray(value) ? value.join(' ') : value ?? '';
  const requested = raw.split(/\s+/).map((s) => s.trim()).filter(Boolean);
  const allowed = new Set(REMOTE_MCP_AUTHORIZATION_SCOPES);
  const scopes = requested.filter((s) => allowed.has(s as RemoteMcpAuthorizationScope));
  if (requested.some(s => unavailableOAuthScopes.has(s)) && !scopes.some(s => s !== 'offline_access')) {
    return [];
  }
  return scopes.length > 0 ? Array.from(new Set(scopes)) : [...REMOTE_MCP_DEFAULT_READ_SCOPES];
}

export const isWritingScope = (scope: string) => REMOTE_MCP_WRITING_SCOPES.some((name) => name === scope);

export function authorizationScopeSelection(
  requestedScope: string | string[] | undefined | null,
  clientMetadata: Record<string, unknown> | null | undefined,
) {
  const registeredScope = typeof clientMetadata?.scope === 'string' && clientMetadata.scope.trim()
    ? clientMetadata.scope
    : null;
  const clientOmittedScope = registeredScope === null;
  const requestedScopes = normalizeScopes(requestedScope ?? registeredScope);
  const registeredScopes = registeredScope ? normalizeScopes(registeredScope) : null;
  if (!requestedScopes.length || registeredScopes?.length === 0) {
    throw new OAuthMcpError(400, 'invalid_scope', 'Choose a supported permission in your app and reconnect.');
  }
  // An app that registered without naming ask:defty neither gets nor sees it.
  const offered = REMOTE_MCP_AUTHORIZATION_SCOPES.filter((scope) => !isWritingScope(scope));
  const scopes = requestedScopes.filter((scope) => registeredScopes ? registeredScopes.includes(scope) : !isWritingScope(scope));

  return {
    scopes,
    availableScopes: clientOmittedScope
      ? offered
      : scopes,
    mode: (clientOmittedScope ? 'deft-choice' : 'client-requested') as AuthorizationScopeSelectionMode,
  };
}

export function profileForScopes(scopes: string[]): ConnectorProfile {
  if (scopes.includes('write:workspace') || scopes.includes('write:calendar')) {
    return 'workspace-operator';
  }
  return scopes.includes('invoke:apps')
    || scopes.some((scope) => REMOTE_MCP_WRITE_SCOPES.includes(scope as typeof REMOTE_MCP_WRITE_SCOPES[number]))
    ? 'task-helper'
    : 'knowledge';
}

export function pkceS256(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

/** The hosts a client may use plain http for: this machine only. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Whether `uri` may be a client's OAuth redirect URI: https, or http on a
 * loopback host (RFC 8252 §7.3), with no userinfo and no fragment (RFC 6749
 * §3.1.2). Checked at registration and again wherever a stored URI is used,
 * so a client registered before this rule is refused too.
 */
export function isSafeRedirectUri(uri: string): boolean {
  if (typeof uri !== 'string' || uri.includes('#')) return false;
  // No control characters or spaces anywhere: the URL parser drops or trims
  // some of them, and the checks below must read the same text it reads.
  if (/[\u0000- \u007f]/.test(uri)) return false;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.username || u.password || !u.hostname) return false;
  // The authority as written, right after `scheme://` (a backslash ends it, as
  // it does for the URL parser): present, and with no user name at all, not
  // even an empty one. It must not be empty, as it is after extra slashes.
  const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/\\?#]*)/i.exec(uri)?.[1];
  if (!authority || authority.includes('@')) return false;
  if (u.protocol === 'https:') return true;
  if (u.protocol !== 'http:' || !LOOPBACK_HOSTS.has(u.hostname)) return false;
  // http names its loopback host exactly as written in LOOPBACK_HOSTS, not in
  // another spelling the URL parser would read as the same address.
  const host = authority.startsWith('[')
    ? authority.slice(0, authority.indexOf(']') + 1)
    : authority.replace(/:\d*$/, '');
  return LOOPBACK_HOSTS.has(host.toLowerCase());
}

function assertSafeRedirectUri(uri: string, code: 'invalid_redirect_uri' | 'invalid_grant') {
  if (!isSafeRedirectUri(uri)) {
    throw new OAuthMcpError(400, code, 'redirect_uri must use https, or http on localhost, 127.0.0.1 or [::1]');
  }
}

export async function auditOAuth(event: {
  orgId?: string | null;
  userId?: string | null;
  clientId?: string | null;
  event: string;
  metadata?: Record<string, unknown>;
}) {
  try {
    await db.insert(oauthAuditEvents).values({
      org_id: event.orgId ?? null,
      user_id: event.userId ?? null,
      client_id: event.clientId ?? null,
      event: event.event,
      metadata: event.metadata ?? {},
    });
  } catch (err) {
    console.warn('[oauth-mcp] audit failed:');
  }
}

export async function getOAuthClient(clientId: string) {
  const [client] = await db.select().from(oauthClients).where(eq(oauthClients.client_id, clientId)).limit(1);
  return client ?? null;
}

const ALLOWED_OAUTH_MCP_PROFILES = new Set(['core', 'work', 'full']);

/**
 * Canonicalize an RFC 8707 `resource` parameter for Deft's Personal MCP OAuth
 * server. Clients configured with a focused profile URL (e.g.
 * `https://host/api/mcp/v1?profile=core`) may echo that URL as `resource`.
 * Accept exact canonical matches or a single valid `profile=core|work|full`
 * query parameter on the exact same origin and pathname, returning the
 * canonical resource URL. Return `null` for any other path, origin, credential,
 * fragment, or query parameter.
 */
export function canonicalizeOAuthMcpResource(
  rawResource: string | null | undefined,
  canonicalUrl: string = mcpResourceUrl(),
): string | null {
  if (!rawResource) return canonicalUrl;
  const trimmed = rawResource.trim();
  if (!trimmed) return canonicalUrl;
  if (trimmed.includes('#')) return null;
  if (trimmed === canonicalUrl) return canonicalUrl;
  try {
    const candidate = new URL(trimmed);
    const canonical = new URL(canonicalUrl);
    if (candidate.username || candidate.password || candidate.hash) return null;
    if (candidate.origin !== canonical.origin) return null;
    if (candidate.pathname !== canonical.pathname) return null;
    const entries = Array.from(candidate.searchParams.entries());
    if (entries.length === 0) return canonicalUrl;
    if (entries.length === 1 && entries[0]![0] === 'profile') {
      const profile = entries[0]![1].trim().toLowerCase();
      if (ALLOWED_OAUTH_MCP_PROFILES.has(profile)) {
        return canonicalUrl;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export async function validateAuthorizeRequest(params: {
  clientId: string;
  redirectUri: string;
  responseType: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  resource?: string | null;
}) {
  if (params.responseType !== 'code') {
    throw new OAuthMcpError(400, 'unsupported_response_type', 'Only response_type=code is supported');
  }
  if (params.codeChallengeMethod !== 'S256' || !params.codeChallenge) {
    throw new OAuthMcpError(400, 'invalid_request', 'PKCE S256 code_challenge is required');
  }
  const client = await getOAuthClient(params.clientId);
  if (!client) throw new OAuthMcpError(400, 'invalid_client', 'Unknown OAuth client');
  if (!client.redirect_uris.includes(params.redirectUri)) {
    throw new OAuthMcpError(400, 'invalid_redirect_uri', 'redirect_uri is not registered for this client');
  }
  // A client stored before the redirect rule may still hold one it breaks.
  assertSafeRedirectUri(params.redirectUri, 'invalid_redirect_uri');
  const resource = canonicalizeOAuthMcpResource(params.resource);
  if (!resource) {
    throw new OAuthMcpError(400, 'invalid_target', 'resource does not match this Deft MCP server');
  }
  return { client, resource };
}

export async function createAuthorizationCode(params: {
  orgId: string;
  userId: string;
  roleAtConsent?: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  resource: string;
  scopes: string[];
}) {
  const code = randomToken('deft_oac');
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
  await withApprovalScopeGuard(params, tx => tx.insert(oauthAuthorizationCodes).values({
    code_hash: sha256(code),
    org_id: params.orgId,
    user_id: params.userId,
    client_id: params.clientId,
    redirect_uri: params.redirectUri,
    code_challenge: params.codeChallenge,
    code_challenge_method: params.codeChallengeMethod,
    resource: params.resource,
    scopes: params.scopes,
    expires_at: expiresAt,
  }));
  await auditOAuth({
    orgId: params.orgId,
    userId: params.userId,
    clientId: params.clientId,
    event: 'authorization_code_issued',
    metadata: { scopes: params.scopes, resource: params.resource },
  });
  return { code, expiresAt };
}

export async function exchangeAuthorizationCode(params: {
  code: string;
  clientId: string;
  redirectUri: string;
  codeVerifier: string;
  resource?: string | null;
}) {
  const [row] = await db
    .select()
    .from(oauthAuthorizationCodes)
    .where(eq(oauthAuthorizationCodes.code_hash, sha256(params.code)))
    .limit(1);
  if (!row) throw new OAuthMcpError(400, 'invalid_grant', 'Invalid authorization code');
  if (row.used_at) throw new OAuthMcpError(400, 'invalid_grant', 'Authorization code already used');
  if (row.expires_at.getTime() < Date.now()) throw new OAuthMcpError(400, 'invalid_grant', 'Authorization code expired');
  if (row.client_id !== params.clientId) throw new OAuthMcpError(400, 'invalid_grant', 'client_id mismatch');
  if (row.redirect_uri !== params.redirectUri) throw new OAuthMcpError(400, 'invalid_grant', 'redirect_uri mismatch');
  // A code issued before the redirect rule may name a URI it breaks.
  assertSafeRedirectUri(row.redirect_uri, 'invalid_grant');
  const requestedResource = canonicalizeOAuthMcpResource(params.resource);
  const storedResource = canonicalizeOAuthMcpResource(row.resource) ?? row.resource;
  if (!requestedResource || storedResource !== requestedResource) {
    throw new OAuthMcpError(400, 'invalid_target', 'resource mismatch');
  }
  if (row.code_challenge !== pkceS256(params.codeVerifier)) {
    throw new OAuthMcpError(400, 'invalid_grant', 'PKCE verification failed');
  }

  // Spend the code in one statement, so two requests that arrive together
  // cannot both pass the check above: only one of them gets the row back.
  const client = await getOAuthClient(row.client_id);
  const [grant] = await withApprovalScopeGuard({ orgId: row.org_id, userId: row.user_id, scopes: row.scopes }, async tx => {
    const [spent] = await tx.update(oauthAuthorizationCodes)
      .set({ used_at: new Date() })
      .where(and(eq(oauthAuthorizationCodes.id, row.id), isNull(oauthAuthorizationCodes.used_at)))
      .returning({ id: oauthAuthorizationCodes.id });
    if (!spent) throw new OAuthMcpError(400, 'invalid_grant', 'Authorization code already used');
    return tx.insert(oauthGrants).values({
      org_id: row.org_id,
      user_id: row.user_id,
      client_id: row.client_id,
      app_name: client?.client_name ?? 'Remote AI app',
      connector_profile: profileForScopes(row.scopes),
      scopes: row.scopes,
    }).returning();
  });
  if (!grant) throw new OAuthMcpError(500, 'server_error', 'Failed to create OAuth grant');
  return issueTokensForGrant(grant.id, row.org_id, row.user_id, row.client_id, row.resource, row.scopes);
}

export async function issueTokensForGrant(
  grantId: string,
  orgId: string,
  userId: string,
  clientId: string,
  resource: string,
  scopes: string[],
  rotatedFromRefreshTokenId?: string,
) {
  const accessToken = randomToken('deft_oat');
  const refreshToken = randomToken('deft_ort');
  const accessExpiresAt = new Date(Date.now() + 60 * 60 * 1000);
  const refreshExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  await withApprovalScopeGuard({ orgId, userId, scopes, grantId }, async tx => {
    await tx.insert(oauthAccessTokens).values({
      token_hash: sha256(accessToken),
      grant_id: grantId,
      org_id: orgId,
      user_id: userId,
      client_id: clientId,
      resource,
      scopes,
      expires_at: accessExpiresAt,
    });
    await tx.insert(oauthRefreshTokens).values({
      token_hash: sha256(refreshToken),
      grant_id: grantId,
      rotated_from: rotatedFromRefreshTokenId,
      expires_at: refreshExpiresAt,
    });
  });
  await auditOAuth({ orgId, userId, clientId, event: 'token_issued', metadata: { grant_id: grantId, scopes, resource } });
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: 3600,
    refresh_token: refreshToken,
    scope: scopes.join(' '),
  };
}

export async function refreshOAuthAccessToken(params: {
  refreshToken: string;
  clientId: string;
  resource?: string | null;
}) {
  const [refresh] = await db
    .select()
    .from(oauthRefreshTokens)
    .where(eq(oauthRefreshTokens.token_hash, sha256(params.refreshToken)))
    .limit(1);
  if (!refresh) throw new OAuthMcpError(400, 'invalid_grant', 'Invalid refresh token');
  const [grant] = await db.select().from(oauthGrants).where(eq(oauthGrants.id, refresh.grant_id)).limit(1);
  if (!grant) throw new OAuthMcpError(400, 'invalid_grant', 'OAuth grant revoked');
  if (grant.client_id !== params.clientId) throw new OAuthMcpError(400, 'invalid_grant', 'client_id mismatch');
  if (refresh.revoked_at) {
    // RFC 9700 §4.14.2: replay of an already-rotated/revoked refresh token revokes the grant family.
    if (!grant.revoked_at) {
      await db.transaction(tx => revokeGrantsInTx(tx, grant.org_id, grant.user_id, { grantId: grant.id, reason: 'refresh_token_reuse' }));
    }
    throw new OAuthMcpError(400, 'invalid_grant', 'Invalid refresh token');
  }
  if (grant.revoked_at) throw new OAuthMcpError(400, 'invalid_grant', 'OAuth grant revoked');
  if (refresh.expires_at.getTime() < Date.now()) throw new OAuthMcpError(400, 'invalid_grant', 'Refresh token expired');
  const resource = canonicalizeOAuthMcpResource(params.resource);
  if (!resource) {
    throw new OAuthMcpError(400, 'invalid_target', 'resource does not match this Deft MCP server');
  }

  const accessToken = randomToken('deft_oat');
  const refreshToken = randomToken('deft_ort');
  const now = new Date();
  const accessExpiresAt = new Date(now.getTime() + 60 * 60 * 1000);
  const refreshExpiresAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
  let replayDetected = false;

  await withApprovalScopeGuard({ orgId: grant.org_id, userId: grant.user_id, scopes: grant.scopes, grantId: grant.id }, async tx => {
    const [claimed] = await tx
      .update(oauthRefreshTokens)
      .set({ revoked_at: now })
      .where(and(eq(oauthRefreshTokens.id, refresh.id), isNull(oauthRefreshTokens.revoked_at)))
      .returning({ id: oauthRefreshTokens.id });
    if (!claimed) {
      replayDetected = true;
      return;
    }
    await tx.insert(oauthAccessTokens).values({
      token_hash: sha256(accessToken),
      grant_id: grant.id,
      org_id: grant.org_id,
      user_id: grant.user_id,
      client_id: grant.client_id,
      resource,
      scopes: grant.scopes,
      expires_at: accessExpiresAt,
    });
    await tx.insert(oauthRefreshTokens).values({
      token_hash: sha256(refreshToken),
      grant_id: grant.id,
      rotated_from: refresh.id,
      expires_at: refreshExpiresAt,
    });
  });

  if (replayDetected) {
    // Another concurrent caller already consumed this refresh token; revoke the grant family outside the share lock.
    await db.transaction(tx => revokeGrantsInTx(tx, grant.org_id, grant.user_id, { grantId: grant.id, reason: 'refresh_token_reuse' }));
    throw new OAuthMcpError(400, 'invalid_grant', 'Invalid refresh token');
  }

  await auditOAuth({ orgId: grant.org_id, userId: grant.user_id, clientId: grant.client_id, event: 'token_issued', metadata: { grant_id: grant.id, scopes: grant.scopes, resource } });
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: 3600,
    refresh_token: refreshToken,
    scope: grant.scopes.join(' '),
  };
}

async function lookupOAuthAccessToken(bearer: string) {
  // Filter both indexed lookups before joining. A custom key may have the
  // OAuth prefix in any org. Keep every candidate even without an access
  // token and keep the access token even without a matching credential.
  const access = db.select().from(oauthAccessTokens)
    .where(eq(oauthAccessTokens.token_hash, sha256(bearer))).as('access');
  const prefix = db.select().from(mcpTokens)
    .where(eq(mcpTokens.token_prefix, bearer.slice(0, 18))).as('prefix');
  const rows = await db
    .select({
      id: access.id,
      grant_id: oauthGrants.id,
      org_id: access.org_id,
      user_id: access.user_id,
      client_id: access.client_id,
      scopes: access.scopes,
      resource: access.resource,
      revoked_at: access.revoked_at,
      expires_at: access.expires_at,
      last_used_at: access.last_used_at,
      profile: oauthGrants.connector_profile,
      active: orgMembers.is_active,
      role: orgMembers.role,
      candidate: {
        id: prefix.id, org_id: prefix.org_id, user_id: prefix.user_id,
        agent_employee_id: prefix.agent_employee_id, principal_kind: prefix.principal_kind,
        token_hash: prefix.token_hash, revoked_at: prefix.revoked_at,
      },
    })
    .from(access)
    .fullJoin(prefix, eq(prefix.org_id, access.org_id))
    .leftJoin(oauthGrants, and(
      eq(oauthGrants.id, access.grant_id),
      eq(oauthGrants.org_id, access.org_id),
      eq(oauthGrants.user_id, access.user_id),
      eq(oauthGrants.client_id, access.client_id),
      isNull(oauthGrants.revoked_at),
    ))
    .leftJoin(orgs, eq(orgs.id, access.org_id))
    .leftJoin(orgMembers, and(
      eq(orgMembers.org_id, orgs.id),
      eq(orgMembers.user_id, access.user_id),
    ));
  return {
    access: rows.find(row => row.id !== null),
    candidates: rows.flatMap(row => row.candidate?.id ? [row.candidate] : []),
  };
}

export async function resolveOAuthAccessToken(bearer: string): Promise<OAuthAccessPrincipal> {
  return finishOAuthAccessToken((await lookupOAuthAccessToken(bearer)).access);
}

export async function resolveUnambiguousOAuthToken(bearer: string) {
  const { access, candidates } = await lookupOAuthAccessToken(bearer);
  if (!access || candidates.length) return { candidates, hasOAuth: !!access };
  return finishOAuthAccessToken(access);
}

async function finishOAuthAccessToken(
  row: Awaited<ReturnType<typeof lookupOAuthAccessToken>>['access'],
): Promise<OAuthAccessPrincipal> {
  if (!row || row.revoked_at || row.id === null || row.org_id === null || row.user_id === null ||
      row.client_id === null || !row.scopes || !row.expires_at) {
    throw new OAuthMcpError(401, 'unauthorized', 'Invalid OAuth access token');
  }
  if (row.expires_at.getTime() < Date.now()) throw new OAuthMcpError(401, 'unauthorized', 'OAuth access token expired');
  if (row.resource !== mcpResourceUrl()) throw new OAuthMcpError(403, 'forbidden', 'OAuth token audience does not match this MCP server');
  if (row.grant_id === null) throw new OAuthMcpError(403, 'forbidden', 'OAuth grant revoked');
  if (!row.active || !row.role) throw new OAuthMcpError(403, 'forbidden', 'OAuth token owner is not an active org member');
  // The joined read determines authorization. The later usage write is
  // conditional bookkeeping and cannot grant or extend access.
  const usage = lastUseUpdate(oauthAccessTokens, { id: row.id, org_id: row.org_id, last_used_at: row.last_used_at });
  if (usage) await db.update(oauthAccessTokens).set(usage.values).where(usage.where);
  return {
    kind: 'oauth',
    token_id: row.id,
    grant_id: row.grant_id,
    org_id: row.org_id,
    user_id: row.user_id,
    role: row.role,
    client_id: row.client_id,
    scopes: personalScopesForRole(row.scopes, row.role),
    connector_profile: row.profile as ConnectorProfile,
  };
}

export function personalTokenRevocation(orgId: string, userId: string, tokenId: string, reason?: 'role_changed') {
  return {
    org_id: orgId, user_id: userId, client_id: `personal-token:${tokenId}`, event: 'token_revoked',
    metadata: { principal_kind: 'human', token_id: tokenId, surface: 'mcp-access', ...(reason && { reason }) },
  };
}

/** Retire only live grants, along with their bearer and refresh tokens and one audit event per grant. */
export async function revokeGrantsInTx(
  tx: Pick<typeof db, 'insert' | 'update'>, orgId: string, userId: string,
  selection:
    | { grantId: string; reason?: 'role_changed' | 'refresh_token_reuse' | 'revoked' }
    | { scopes: string[]; reason: 'role_changed' },
  now = new Date(),
) {
  const grants = await tx.update(oauthGrants).set({ revoked_at: now, updated_at: now }).where(and(
    eq(oauthGrants.org_id, orgId), eq(oauthGrants.user_id, userId), isNull(oauthGrants.revoked_at),
    'grantId' in selection ? eq(oauthGrants.id, selection.grantId) : arrayOverlaps(oauthGrants.scopes, selection.scopes),
  )).returning({ id: oauthGrants.id, client_id: oauthGrants.client_id });
  if (!grants.length) return false;
  const ids = grants.map(grant => grant.id);
  await tx.update(oauthAccessTokens).set({ revoked_at: now, updated_at: now }).where(and(
    eq(oauthAccessTokens.org_id, orgId), eq(oauthAccessTokens.user_id, userId),
    inArray(oauthAccessTokens.grant_id, ids), isNull(oauthAccessTokens.revoked_at),
  ));
  await tx.update(oauthRefreshTokens).set({ revoked_at: now, updated_at: now }).where(and(
    inArray(oauthRefreshTokens.grant_id, ids), isNull(oauthRefreshTokens.revoked_at),
  ));
  await tx.insert(oauthAuditEvents).values(grants.map(grant => ({
    org_id: orgId, user_id: userId, client_id: grant.client_id, event: 'grant_revoked',
    metadata: { grant_id: grant.id, ...('reason' in selection && selection.reason ? { reason: selection.reason } : {}) },
  })));
  return true;
}

export async function revokeGrant(grantId: string, orgId: string, userId: string) {
  return db.transaction(tx => revokeGrantsInTx(tx, orgId, userId, { grantId }));
}

/**
 * RFC 7009 token revocation. Validates client_id (when supplied) and revokes
 * the owning grant along with all companion access and refresh tokens.
 */
export async function revokeOAuthToken(params: {
  token: string;
  tokenTypeHint?: 'access_token' | 'refresh_token';
  clientId?: string;
}): Promise<void> {
  if (params.clientId !== undefined) {
    const client = await getOAuthClient(params.clientId);
    if (!client) throw new OAuthMcpError(400, 'invalid_client', 'Unknown OAuth client');
  }
  const tokenHash = sha256(params.token);

  const findAccess = async () => {
    const [row] = await db
      .select({ id: oauthAccessTokens.id, grant_id: oauthAccessTokens.grant_id, client_id: oauthAccessTokens.client_id })
      .from(oauthAccessTokens)
      .where(eq(oauthAccessTokens.token_hash, tokenHash))
      .limit(1);
    return row ?? null;
  };
  const findRefresh = async () => {
    const [row] = await db
      .select({ id: oauthRefreshTokens.id, grant_id: oauthRefreshTokens.grant_id })
      .from(oauthRefreshTokens)
      .where(eq(oauthRefreshTokens.token_hash, tokenHash))
      .limit(1);
    return row ?? null;
  };

  let accessRow: Awaited<ReturnType<typeof findAccess>> = null;
  let refreshRow: Awaited<ReturnType<typeof findRefresh>> = null;
  if (params.tokenTypeHint === 'refresh_token') {
    refreshRow = await findRefresh();
    if (!refreshRow) accessRow = await findAccess();
  } else {
    accessRow = await findAccess();
    if (!accessRow) refreshRow = await findRefresh();
  }

  const grantId = refreshRow?.grant_id ?? accessRow?.grant_id ?? null;
  if (!grantId) return;

  const [grant] = await db
    .select({ id: oauthGrants.id, org_id: oauthGrants.org_id, user_id: oauthGrants.user_id, client_id: oauthGrants.client_id })
    .from(oauthGrants)
    .where(eq(oauthGrants.id, grantId))
    .limit(1);
  const ownerClientId = grant?.client_id ?? accessRow?.client_id ?? null;
  // RFC 7009 §2.1: never revoke a token owned by a different client.
  if (params.clientId !== undefined && ownerClientId !== params.clientId) return;

  const now = new Date();
  await db.transaction(async tx => {
    if (grant) {
      await revokeGrantsInTx(tx, grant.org_id, grant.user_id, { grantId: grant.id, reason: 'revoked' }, now);
    }
    // Belt-and-suspenders: ensure any lingering unrevoked tokens on this grant are marked revoked even if grant was already revoked.
    await tx.update(oauthAccessTokens)
      .set({ revoked_at: now, updated_at: now })
      .where(and(eq(oauthAccessTokens.grant_id, grantId), isNull(oauthAccessTokens.revoked_at)));
    await tx.update(oauthRefreshTokens)
      .set({ revoked_at: now, updated_at: now })
      .where(and(eq(oauthRefreshTokens.grant_id, grantId), isNull(oauthRefreshTokens.revoked_at)));
  });
}

export function metadataUrls() {
  const issuer = oauthIssuerUrl();
  return {
    issuer,
    resource: mcpResourceUrl(),
    authorizationEndpoint: `${appPublicUrl()}/oauth/authorize`,
    tokenEndpoint: `${issuer}/oauth/token`,
    registrationEndpoint: `${issuer}/oauth/register`,
    revocationEndpoint: `${issuer}/oauth/revoke`,
    protectedResourceMetadata: `${issuer}/.well-known/oauth-protected-resource`,
    pathProtectedResourceMetadata: `${issuer}/.well-known/oauth-protected-resource/api/mcp/v1`,
    authorizationServerMetadata: `${issuer}/.well-known/oauth-authorization-server`,
  };
}

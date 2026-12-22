import { publicApiBase } from '../lib/public-api-base.js';
import { Hono } from 'hono';
import { z } from 'zod';
import { and, desc, eq, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { mcpTokens, oauthAccessTokens, oauthAuditEvents, oauthGrants } from '@deft/db/schema';
import { issuePersonalMcpToken } from '../lib/mcp-token.js';
import { OAuthMcpError, personalScopesForRole } from '../lib/oauth-mcp.js';
import { enrichOAuthAuditActions } from '../lib/oauth-audit-receipts.js';

export const mcpAccessRoutes = new Hono();

const ALLOWED_SCOPES = [
  'read:workspace',
  'read:wiki',
  'read:tasks',
  'read:messages',
  'read:calendar',
  'read:modules',
  'read:apps',
  'read:app-runs',
  'read:app-private-resources',
  'write:tasks',
  'write:messages',
  'write:wiki',
  'write:calendar',
  'write:modules',
  'write:workspace',
  'approve:actions',
  'invoke:apps',
] as const;

export const SUPPORTED_MCP_PROFILES = ['core', 'work', 'full'] as const;

export type McpProfileName = (typeof SUPPORTED_MCP_PROFILES)[number];

export type McpProfileUrls = Record<McpProfileName, string>;

export type McpProfileCapability = {
  profile: McpProfileName;
  label: string;
  summary: string;
  includes: readonly string[];
  omits: readonly string[];
};

export const MCP_PROFILE_CAPABILITIES: readonly McpProfileCapability[] = [
  {
    profile: 'core',
    label: 'Core (focused everyday)',
    summary: 'Compact everyday catalog for search, tasks, chat, reading Drive documents, wiki recall, calendar list, people, and inbox.',
    includes: [
      'Workspace search, fetch, and context',
      'Task lookup, creation, updates, status transitions, and comments',
      'Chat spaces, threads, and sending messages',
      'Drive document search, reading, comments, and wiki recall',
      'Calendar list, member lookup, and inbox list',
    ],
    omits: [
      'Document creation or editing, notes, spreadsheets, and calendar writes',
      'Approval review and approval decisions (approval_approve / approval_reject require ?profile=full and approve:actions or legacy write:workspace)',
      'Binary Drive file uploads (drive_upload_prepare / drive_upload_finalize require ?profile=full and write:workspace)',
      'Installed Apps and workspace administration tools',
    ],
  },
  {
    profile: 'work',
    label: 'Work (collaboration)',
    summary: 'Everything in Core plus Drive document and spreadsheet editing, personal notes, memory writes, calendar event changes, bulk task updates, and attention digest.',
    includes: [
      'All Core tools',
      'Drive listing, document creation and editing, spreadsheets, and personal notes',
      'Wiki memory writes, calendar event creation and updates, and inbox mark-read',
      'Project progress, bulk task updates, teams, and attention digest',
    ],
    omits: [
      'Approval review and approval decisions (approval_approve / approval_reject require ?profile=full and approve:actions or legacy write:workspace)',
      'Binary Drive file uploads (drive_upload_prepare / drive_upload_finalize require ?profile=full and write:workspace)',
      'Installed Apps and workspace administration tools',
    ],
  },
  {
    profile: 'full',
    label: 'Full (complete catalog)',
    summary: 'Complete catalog for every granted permission, including approval decisions, binary Drive file uploads, attention triage, installed Apps, and workspace administration.',
    includes: [
      'All Core and Work tools',
      'Approval review (read:workspace) and approval decisions (approval_approve / approval_reject require approve:actions or legacy write:workspace)',
      'Binary Drive file uploads (drive_upload_prepare / drive_upload_finalize require write:workspace)',
      'Attention triage, installed Apps, and workspace administration',
    ],
    omits: [
      'Tools whose required permission scope is not granted on the token or OAuth connection',
    ],
  },
];

export const MCP_RECOVERY_HINTS: readonly string[] = [
  'Missing approval tools (approval_approve / approval_reject): connect using ?profile=full (or the default MCP URL without a narrower profile) and ensure your token or OAuth connection includes approve:actions (or legacy write:workspace).',
  'Missing binary Drive file upload tools (drive_upload_prepare / drive_upload_finalize): connect using ?profile=full and ensure your token or OAuth connection includes the write:workspace scope.',
  'HTTP 401 or 403 errors: your token may be revoked or missing a required scope. Issue a fresh personal token with the needed permissions, or reconnect your OAuth app and refresh its tool list.',
  'HTTP 405 Method Not Allowed: this stateless Streamable HTTP MCP endpoint accepts JSON-RPC over POST with Content-Type: application/json only (GET event streams and DELETE session teardown are not offered).',
];

export type PersonalMcpDiagnostics = {
  canonical_mcp_url: string;
  focused_core_url: string;
  profile_urls: McpProfileUrls;
  profile_capabilities: readonly McpProfileCapability[];
  recovery_hints: readonly string[];
  protected_resource_metadata_url: string;
  path_protected_resource_metadata_url: string;
  active_token_count: number;
  active_oauth_grant_count: number;
  last_used_at: string | null;
  supported_profiles: readonly McpProfileName[];
};

const createTokenSchema = z.object({
  name: z.string().min(1).max(120).default('Personal AI client'),
  scopes: z.array(z.enum(ALLOWED_SCOPES)).min(1).max(ALLOWED_SCOPES.length),
});

function endpointUrl(): string {
  return `${publicApiBase()}/api/mcp/v1`;
}

function toTimestampMs(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Build a strictly credential-free diagnostics summary for Personal MCP.
 * Raw tokens, token prefixes, secrets, and authorization headers are never
 * included in the returned object.
 */
export function buildPersonalMcpDiagnostics(params: {
  baseUrl?: string;
  activeTokens: ReadonlyArray<{ last_used_at?: Date | string | null }>;
  activeGrants: ReadonlyArray<{ last_used_at?: Date | string | null }>;
}): PersonalMcpDiagnostics {
  const base = publicApiBase(params.baseUrl);
  const canonicalMcpUrl = `${base}/api/mcp/v1`;
  const profileUrls: McpProfileUrls = {
    core: `${canonicalMcpUrl}?profile=core`,
    work: `${canonicalMcpUrl}?profile=work`,
    full: `${canonicalMcpUrl}?profile=full`,
  };
  let latestMs: number | null = null;
  for (const item of [...params.activeTokens, ...params.activeGrants]) {
    const ms = toTimestampMs(item.last_used_at);
    if (ms !== null && (latestMs === null || ms > latestMs)) {
      latestMs = ms;
    }
  }
  return {
    canonical_mcp_url: canonicalMcpUrl,
    focused_core_url: profileUrls.core,
    profile_urls: profileUrls,
    profile_capabilities: MCP_PROFILE_CAPABILITIES.map((entry) => ({
      ...entry,
      includes: [...entry.includes],
      omits: [...entry.omits],
    })),
    recovery_hints: [...MCP_RECOVERY_HINTS],
    protected_resource_metadata_url: `${base}/.well-known/oauth-protected-resource`,
    path_protected_resource_metadata_url: `${base}/.well-known/oauth-protected-resource/api/mcp/v1`,
    active_token_count: params.activeTokens.length,
    active_oauth_grant_count: params.activeGrants.length,
    last_used_at: latestMs !== null ? new Date(latestMs).toISOString() : null,
    supported_profiles: [...SUPPORTED_MCP_PROFILES],
  };
}

async function activeOAuthGrantsSummary(orgId: string, userId: string) {
  return db
    .select({
      id: oauthGrants.id,
      last_used_at: sql<Date | string | null>`max(${oauthAccessTokens.last_used_at})`,
    })
    .from(oauthGrants)
    .leftJoin(oauthAccessTokens, eq(oauthAccessTokens.grant_id, oauthGrants.id))
    .where(and(
      eq(oauthGrants.org_id, orgId),
      eq(oauthGrants.user_id, userId),
      isNull(oauthGrants.revoked_at),
    ))
    .groupBy(oauthGrants.id);
}

async function recentActionsForPersonalToken(orgId: string, userId: string, tokenId: string, limit = 8) {
  const actions = await db
    .select({
      id: oauthAuditEvents.id,
      event: oauthAuditEvents.event,
      metadata: oauthAuditEvents.metadata,
      created_at: oauthAuditEvents.created_at,
    })
    .from(oauthAuditEvents)
    .where(and(
      ne(oauthAuditEvents.event, 'mcp_idempotency_pending'),
      eq(oauthAuditEvents.org_id, orgId),
      eq(oauthAuditEvents.user_id, userId),
      eq(oauthAuditEvents.client_id, `personal-token:${tokenId}`),
    ))
    .orderBy(desc(oauthAuditEvents.created_at))
    .limit(limit);
  return enrichOAuthAuditActions(orgId, userId, actions);
}

async function recentActionsForGrant(orgId: string, userId: string, clientId: string, grantId: string, limit = 8) {
  const actions = await db
    .select({
      id: oauthAuditEvents.id,
      event: oauthAuditEvents.event,
      metadata: oauthAuditEvents.metadata,
      created_at: oauthAuditEvents.created_at,
    })
    .from(oauthAuditEvents)
    .where(and(
      ne(oauthAuditEvents.event, 'mcp_idempotency_pending'),
      eq(oauthAuditEvents.org_id, orgId),
      eq(oauthAuditEvents.user_id, userId),
      eq(oauthAuditEvents.client_id, clientId),
      sql`${oauthAuditEvents.metadata}->>'grant_id' = ${grantId}`,
    ))
    .orderBy(desc(oauthAuditEvents.created_at))
    .limit(limit);
  return enrichOAuthAuditActions(orgId, userId, actions);
}

mcpAccessRoutes.get('/tokens', async (c) => {
  const user = c.get('user');
  const [rows, activeGrants] = await Promise.all([
    db
      .select({
        id: mcpTokens.id,
        name: mcpTokens.name,
        token_prefix: mcpTokens.token_prefix,
        scopes: mcpTokens.scopes,
        last_used_at: mcpTokens.last_used_at,
        created_at: mcpTokens.created_at,
      })
      .from(mcpTokens)
      .where(and(
        eq(mcpTokens.org_id, user.org_id),
        eq(mcpTokens.user_id, user.id),
        eq(mcpTokens.principal_kind, 'human'),
        isNull(mcpTokens.revoked_at),
      ))
      .orderBy(desc(mcpTokens.created_at)),
    activeOAuthGrantsSummary(user.org_id, user.id),
  ]);

  const tokens = await Promise.all(rows.map(async (token) => {
    const recentActions = await recentActionsForPersonalToken(user.org_id, user.id, token.id);
    return { ...token, recent_actions: recentActions };
  }));

  const isGuest = user.role === 'guest' ? true
    : user.role === 'owner' || user.role === 'admin' || user.role === 'member' ? false : null;
  const diagnostics = buildPersonalMcpDiagnostics({
    activeTokens: rows,
    activeGrants,
  });
  return c.json({
    tokens,
    is_guest: isGuest,
    mcp_endpoint_url: endpointUrl(),
    allowed_scopes: personalScopesForRole(ALLOWED_SCOPES, user.role),
    diagnostics,
  });
});

mcpAccessRoutes.get('/diagnostics', async (c) => {
  const user = c.get('user');
  const [activeTokens, activeGrants] = await Promise.all([
    db
      .select({ last_used_at: mcpTokens.last_used_at })
      .from(mcpTokens)
      .where(and(
        eq(mcpTokens.org_id, user.org_id),
        eq(mcpTokens.user_id, user.id),
        eq(mcpTokens.principal_kind, 'human'),
        isNull(mcpTokens.revoked_at),
      )),
    activeOAuthGrantsSummary(user.org_id, user.id),
  ]);
  return c.json({
    diagnostics: buildPersonalMcpDiagnostics({ activeTokens, activeGrants }),
  });
});

mcpAccessRoutes.get('/history', async (c) => {
  const user = c.get('user');
  const [tokenRows, grantRows] = await Promise.all([
    db
      .select({
        id: mcpTokens.id,
        name: mcpTokens.name,
        token_prefix: mcpTokens.token_prefix,
        scopes: mcpTokens.scopes,
        last_used_at: mcpTokens.last_used_at,
        created_at: mcpTokens.created_at,
        revoked_at: mcpTokens.revoked_at,
      })
      .from(mcpTokens)
      .where(and(
        eq(mcpTokens.org_id, user.org_id),
        eq(mcpTokens.user_id, user.id),
        eq(mcpTokens.principal_kind, 'human'),
        isNotNull(mcpTokens.revoked_at),
      ))
      .orderBy(desc(mcpTokens.revoked_at))
      .limit(20),
    db
      .select({
        id: oauthGrants.id,
        client_id: oauthGrants.client_id,
        app_name: oauthGrants.app_name,
        connector_profile: oauthGrants.connector_profile,
        scopes: oauthGrants.scopes,
        created_at: oauthGrants.created_at,
        updated_at: oauthGrants.updated_at,
        revoked_at: oauthGrants.revoked_at,
      })
      .from(oauthGrants)
      .where(and(
        eq(oauthGrants.org_id, user.org_id),
        eq(oauthGrants.user_id, user.id),
        isNotNull(oauthGrants.revoked_at),
      ))
      .orderBy(desc(oauthGrants.revoked_at))
      .limit(20),
  ]);

  const revokedTokens = await Promise.all(tokenRows.map(async (token) => ({
    ...token,
    recent_actions: await recentActionsForPersonalToken(user.org_id, user.id, token.id, 10),
  })));

  const revokedGrants = await Promise.all(grantRows.map(async (grant) => {
    const [lastUsed] = await db
      .select({ last_used_at: oauthAccessTokens.last_used_at })
      .from(oauthAccessTokens)
      .where(and(eq(oauthAccessTokens.grant_id, grant.id), isNotNull(oauthAccessTokens.last_used_at)))
      .orderBy(desc(oauthAccessTokens.last_used_at))
      .limit(1);
    return {
      ...grant,
      last_used_at: lastUsed?.last_used_at ?? null,
      recent_actions: await recentActionsForGrant(user.org_id, user.id, grant.client_id, grant.id, 10),
    };
  }));

  return c.json({ revoked_tokens: revokedTokens, revoked_grants: revokedGrants });
});

mcpAccessRoutes.post('/tokens', async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const parsed = createTokenSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Check the connection name and choose at least one supported permission.', code: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);
  }
  const scopes = personalScopesForRole(parsed.data.scopes, user.role);
  if (!scopes.length) return c.json({ error: 'Choose a permission available to your workspace role.', code: 'VALIDATION_ERROR' }, 400);
  let issued;
  try {
    issued = await issuePersonalMcpToken({
      orgId: user.org_id,
      userId: user.id,
      roleAtConsent: user.role ?? 'guest',
      createdBy: user.id,
      name: parsed.data.name,
      scopes,
    });
  } catch (error) {
    if (error instanceof OAuthMcpError) return c.json({ error: error.message, code: 'VALIDATION_ERROR' }, 400);
    throw error;
  }
  await db.insert(oauthAuditEvents).values({
    org_id: user.org_id,
    user_id: user.id,
    client_id: `personal-token:${issued.tokenId}`,
    event: 'token_issued',
    metadata: {
      principal_kind: 'human',
      token_id: issued.tokenId,
      token_name: parsed.data.name,
      scopes,
      surface: 'mcp-access',
    },
  });
  return c.json({
    token: issued.raw,
    token_id: issued.tokenId,
    token_prefix: issued.prefix,
    mcp_endpoint_url: endpointUrl(),
    scopes,
  }, 201);
});

mcpAccessRoutes.delete('/tokens/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const [row] = await db
    .update(mcpTokens)
    .set({ revoked_at: new Date() })
    .where(and(
      eq(mcpTokens.id, id),
      eq(mcpTokens.org_id, user.org_id),
      eq(mcpTokens.user_id, user.id),
      eq(mcpTokens.principal_kind, 'human'),
      isNull(mcpTokens.revoked_at),
    ))
    .returning({ id: mcpTokens.id });
  if (!row) return c.json({ error: 'Token not found', code: 'NOT_FOUND' }, 404);
  await db.insert(oauthAuditEvents).values({
    org_id: user.org_id,
    user_id: user.id,
    client_id: `personal-token:${row.id}`,
    event: 'token_revoked',
    metadata: {
      principal_kind: 'human',
      token_id: row.id,
      surface: 'mcp-access',
    },
  });
  return c.json({ ok: true });
});

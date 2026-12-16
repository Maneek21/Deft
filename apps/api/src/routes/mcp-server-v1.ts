import type { InstalledProgress } from '../lib/app-integration-tool-runtime.js';
import { RecordRecovery } from '../lib/headless-platform-records.js';
import { compactSchema, starterNames } from '../lib/headless-platform-catalog.js';
import { catalogPage, taskPage, type TaskAdapter } from '../lib/headless-platform-pages.js';
import * as taskDomain from '../lib/mcp-tools/human/domains/tasks.js';
import { domains } from '../lib/mcp-tools/human/registry.js';
import { createHmac, randomUUID } from 'node:crypto';
import { env } from '../lib/env.js';
import { wasReplayed } from '../lib/mcp-tools/human/idempotency.js';
import { ActorLimits, guestReceiptIsSafe, callOutcome, canonicalName, finalHints, permittedRole } from '../lib/headless-platform-policy.js';
import { PRIVATE_MCP_TOOL_NAMES, PRIVATE_MCP_WIRE_LIMITS, PrivateMcpReadInput, PrivateMcpCiteInput, PrivateMcpSearchInput } from '../lib/app-private-mcp-contract.js';
import { errorResult, textResult } from '../lib/mcp-tools/types.js';
import type { McpHumanPrincipal, ResolvedMcpPrincipal } from '../lib/mcp-token.js';
import { nativeMentionAgentToolScopes } from '../lib/native-mention-agent-contract.js';
import { isPostMessagesOnly, postingOnlyListedTool } from '../lib/agent-posting-only.js';
import { postingOnlyTargetRefusal } from '../lib/mcp-tools/writes.js';
/**
 * Phase 3 — MCP streamable-http server mounted at `/api/mcp/v1`.
 *
 * Endpoints:
 *   POST /initialize   — MCP handshake. No bearer required.
 *   POST /tools/list   — Returns the filtered tool catalog for the caller.
 *   POST /tools/call   — Dispatches a tool, returns ToolResult.
 *   POST /ping         — Gateway health check. Validates bearer.
 *   GET  /sse          — 501 Not Implemented (Phase 7 feature).
 *
 * The resolver pattern:
 *   1. Extract the bearer.
 *   2. Resolve the principal. Cold gateway checks can return a temporary
 *      429 with Retry-After when this source or the process is busy.
 *   3. On tools/call, bind the one employee authenticated by that token to
 *      ToolContext. Model-authored arguments never select identity.
 *   4. Dispatch to handler, wrap any thrown error as an MCP tool error.
 *
 * This file deliberately lives at `mcp-server-v1.ts` rather than overwriting
 * the existing `mcp-server.ts` (which hosts the earlier api-keys-based MCP
 * surface mounted at `/mcp`). See handoff notes for why.
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import { sql } from 'drizzle-orm';
import { db } from '../lib/db.js';
import {
  extractBearer,
  resolveMcpPrincipal,
  resolveAuthenticatedEmployee,
  McpAuthError,
  type ResolvedGateway,
} from '../lib/mcp-token.js';
import { agentMcpCallAudit, oauthAuditEvents } from '@deft/db/schema';
import { isMessageTooLong, MESSAGE_TOO_LONG_ERROR } from '@deft/shared';
import {
  ALL_TOOLS,
  READ_ONLY_TOOLS,
  WRITE_TOOLS,
  TOOL_ALIASES,
  agentAppToolHasRequiredScope,
  agentAppToolRequiredScopes,
  isAgentAppActionTool,
  toolSchemas,
  type ToolHandler,
} from '../lib/mcp-tools/index.js';
import type { ToolContext, ToolResult } from '../lib/mcp-tools/types.js';
import { discoverPersonalInstalledTools } from '../lib/mcp-tools/installed-apps.js';
import { captureRequestStart, observeMcpResponse, requestStart, responseHook } from '../lib/headless-platform-request.js';
import {
  HUMAN_TOOLS, HUMAN_WRITE_TOOLS,
  buildHumanToolSchemas,
  humanToolChallengeScope,
  humanToolHasRequiredScope,
  humanToolScopeError,
  type HumanToolContext,
} from '../lib/mcp-tools/human.js';
import { metadataUrls } from '../lib/oauth-mcp.js';
import {
  consumeAgentDailyActionBudget,
  shouldConsumeAgentDailyActionBudget,
  isAgentToolDisabled,
} from '../lib/agent-tool-policy.js';
import { MODULE_MCP_WRITE_TOOLS } from '../lib/mcp-tools/modules.js';
import { getActiveAgentChannelRuntimeCorrelation } from '../lib/agent-channel.js';
import { McpRequestBodyError, readMcpRequestJson } from '../lib/mcp-request-body.js';
import { dispatchPrivateMcpTool, isPrivateMcpTool, privateMcpCatalog } from '../lib/app-private-mcp-dispatch.js';
import { isRuntimeWorkflowTool, runtimeWorkflowHasScopes, RUNTIME_WORKFLOW_SCOPES } from '../lib/app-runtime-workflow-tools.js';
import { createRateLimitClientKey } from '../lib/invite-client-ip.js';
import { localDevelopmentWebOrigins } from '../lib/web-origins.js';
import { clientSafeErrorMessage, clientSafeErrorText } from '../lib/client-safe-error.js';

/**
 * A tool's error result with any database error text replaced
 * (lib/client-safe-error.ts). Some tools catch a database error and return
 * its message as their error result; that text must not reach the client.
 */
function clientSafeToolResult(result: ToolResult, toolName: string): ToolResult {
  if (!result.isError || !Array.isArray(result.content)) return result;
  return {
    ...result,
    content: result.content.map((item) => (typeof item.text === 'string'
      ? { ...item, text: clientSafeErrorText(item.text, `mcp tool ${toolName}`) }
      : item)),
  };
}

export const mcpServerV1Routes = new Hono();
mcpServerV1Routes.use('*', captureRequestStart);
mcpServerV1Routes.use('/', observeMcpResponse);
mcpServerV1Routes.use('/tools/call', observeMcpResponse);
const requestBodies = new WeakMap<Request, Promise<unknown>>();
function requestJson<T = unknown>(c: Context): Promise<T> {
  let body = requestBodies.get(c.req.raw);
  if (!body) {
    body = readMcpRequestJson(c.req.raw);
    requestBodies.set(c.req.raw, body);
  }
  return body as Promise<T>;
}
function requestBodyLimitResponse(c: Context, error: unknown) {
  return error instanceof McpRequestBodyError && error.status === 413
    ? c.json({ error: { code: 'request_too_large', message: error.message } }, 413)
    : null;
}
export const HERMES_MCP_ENDPOINT_PATH = '/api/mcp/hermes/v1';

export type McpResultProfile = 'canonical' | 'hermes';

export function mcpResultProfileForPath(path: string): McpResultProfile {
  return path === HERMES_MCP_ENDPOINT_PATH
    || path.startsWith(`${HERMES_MCP_ENDPOINT_PATH}/`)
    ? 'hermes'
    : 'canonical';
}

export function presentMcpToolResult(
  result: ToolResult,
  profile: McpResultProfile,
): ToolResult {
  if (profile !== 'hermes' || result.isError !== true) return result;

  const message = result.content
    .map((item) => item.text)
    .filter(Boolean)
    .join('\n')
    .trim()
    .slice(0, 4000) || 'Deft did not confirm a successful tool outcome.';

  return {
    content: [{
      type: 'text',
      text: [
        `DEFT_TOOL_FAILED: ${message}`,
        'This operation has no Deft-confirmed successful outcome. Do not claim success or retry the same tool with unchanged arguments.',
      ].join('\n\n'),
    }],
    structuredContent: {
      schema: 'deft.tool_outcome.v1',
      deft_status: 'failed',
      code: 'DEFT_TOOL_FAILED',
      message,
      retryable: false,
      outcome_confirmed: false,
    },
  };
}

const MODERN_PROTOCOL_VERSION = '2026-07-28';
const LEGACY_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const;
const DEFAULT_LEGACY_PROTOCOL_VERSION = '2024-11-05';
const LATEST_LEGACY_PROTOCOL_VERSION = LEGACY_PROTOCOL_VERSIONS[0];
const SERVER_INFO = {
  name: 'deft-mcp',
  version: '1.0.0',
  description: 'Deft workspace tools for people and agent employees.',
} as const;
const PROTOCOL_VERSION_META_KEY = 'io.modelcontextprotocol/protocolVersion';
const CLIENT_INFO_META_KEY = 'io.modelcontextprotocol/clientInfo';
const CLIENT_CAPABILITIES_META_KEY = 'io.modelcontextprotocol/clientCapabilities';
const SERVER_INFO_META_KEY = 'io.modelcontextprotocol/serverInfo';

type JsonRpcId = string | number | null;
type JsonRpcRequestBody = {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
};

type ClientInfo = {
  name: string;
  version: string;
  [key: string]: unknown;
};

type RequestProtocolMetadata = {
  era: 'legacy' | 'modern';
  protocolVersion?: string;
  clientInfo?: ClientInfo;
  clientCapabilities?: Record<string, unknown>;
};

class McpJsonRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly status: 200 | 400 = 200,
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'McpJsonRpcError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * An employee key's tools list: the native catalog and its private tools, less
 * what its employees' `disabled_tools` switch off (lib/agent-tool-policy.ts).
 * A "Post messages only" employee lists send_message and ping_alive; its
 * deprecated message_post stays callable but is not listed.
 */
function agentEmployeeCatalog(
  resolved: ResolvedGateway,
  principal: Parameters<typeof privateMcpCatalog>[0],
) {
  const shown = (name: string, source: 'native' | 'external') => resolved.gateway_employees.every((employee) => (
    !isAgentToolDisabled(employee.disabled_tools, name, TOOL_ALIASES, { source })
    && (!isPostMessagesOnly(employee.disabled_tools) || postingOnlyListedTool(name))
  ));
  return sortedCatalog([
    ...tokenBoundAgentCatalog(toolSchemas, resolved).filter((tool) => shown(tool.name, 'native')),
    ...privateMcpCatalog(principal).filter((tool) => shown(tool.name, 'external')),
  ]).map(tool => {
    const hints: Record<string,unknown> = 'annotations' in tool && isRecord(tool.annotations) ? tool.annotations : {};
    const external = isPrivateMcpTool(tool.name);
    return { ...compactSchema(tool, true), annotations: finalHints(tool.name, !external && !Object.hasOwn(READ_ONLY_TOOLS, tool.name),
      external || hints.openWorldHint === true, hints.destructiveHint === true) };
  });
}

function tokenBoundAgentCatalog(
  tools: typeof toolSchemas,
  principal: Pick<ResolvedGateway, 'token_id' | 'scopes'>,
): typeof toolSchemas {
  return tools.filter((tool) => {
    const nativeScopes = nativeMentionAgentToolScopes(tool.name);
    if (principal.token_id && nativeScopes && !nativeScopes.every(scope => principal.scopes?.includes(scope))) return false;
    return isRuntimeWorkflowTool(tool.name)
      ? Boolean(principal.token_id) && runtimeWorkflowHasScopes(tool.name, principal.scopes ?? [])
      : !isAgentAppActionTool(tool.name)
        || (Boolean(principal.token_id) && agentAppToolHasRequiredScope(principal.scopes ?? [], tool.name));
  }).map((tool) => {
    const inputSchema = { ...tool.inputSchema };
    const properties = isRecord(inputSchema.properties)
      ? { ...inputSchema.properties }
      : undefined;
    if (properties) delete properties.caller_employee_slug;
    const required = Array.isArray(inputSchema.required)
      ? inputSchema.required.filter((name) => name !== 'caller_employee_slug')
      : undefined;
    return {
      ...tool,
      inputSchema: {
        ...inputSchema,
        ...(properties ? { properties } : {}),
        ...(required ? { required } : {}),
      },
    };
  });
}

function normalizedOrigin(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function allowedMcpOrigins(): Set<string> {
  const candidates = [
    process.env.NEXT_PUBLIC_APP_URL,
    process.env.NEXT_PUBLIC_API_URL,
    process.env.DEFT_PUBLIC_URL,
    // Hosted mode: no local addresses (lib/web-origins.ts).
    ...localDevelopmentWebOrigins(),
  ];
  return new Set(
    candidates
      .filter((value): value is string => Boolean(value))
      .map(normalizedOrigin)
      .filter((value): value is string => value !== null),
  );
}

// Streamable HTTP requires Origin validation to prevent DNS rebinding. Keep
// the guard local to the MCP surface so regular API routes retain their
// existing CORS behavior. Non-browser MCP clients normally omit Origin.
mcpServerV1Routes.use('*', async (c, next) => {
  const origin = c.req.header('Origin');
  if (origin) {
    const normalized = normalizedOrigin(origin);
    if (!normalized || !allowedMcpOrigins().has(normalized)) {
      return c.json(
        { error: { code: 'invalid_origin', message: 'Origin is not allowed for this MCP endpoint' } },
        403,
      );
    }
  }
  return next();
});

// ─── helpers ──────────────────────────────────────────────────────────────

const clientKey = createRateLimitClientKey();

function credentialRetry(c: Context, status: number) {
  if (status !== 429 && status !== 503) return {};
  const seconds = Number(c.res.headers.get('Retry-After')) || 1;
  c.header('Retry-After', String(seconds));
  return { retry_after: seconds };
}

// Convenience typed JSON responder that also sets the status cleanly — Hono's
// c.json returns a Response so we short-circuit with it.
function errorResponse(c: Context, status: 400 | 401 | 403 | 404 | 429 | 500 | 503, code: string, message: string) {
  return c.json({ error: { code, message, ...credentialRetry(c, status) } }, status);
}

function jsonRpcErrorResponse(
  c: Context,
  id: JsonRpcId,
  code: number,
  message: string,
  status: 200 | 400 | 401 | 403 | 404 | 429 | 500 | 503,
  data?: Record<string, unknown>,
) {
  const error = data ? { code, message, data } : { code, message };
  return c.json({ jsonrpc: '2.0', id, error }, status);
}

function legacyProtocolVersion(params: unknown): string {
  const requested = isRecord(params) ? params.protocolVersion : undefined;
  if (typeof requested !== 'string' || requested.length === 0) {
    return DEFAULT_LEGACY_PROTOCOL_VERSION;
  }
  if ((LEGACY_PROTOCOL_VERSIONS as readonly string[]).includes(requested)) {
    return requested;
  }
  return LATEST_LEGACY_PROTOCOL_VERSION;
}

function legacyInitializeResult(params: unknown) {
  return {
    serverInfo: SERVER_INFO,
    protocolVersion: legacyProtocolVersion(params),
    capabilities: { tools: {} },
  };
}

function sortedCatalog<T extends { name?: unknown }>(catalog: readonly T[]): T[] {
  return [...catalog].sort((left, right) => {
    const leftName = String(left.name ?? '');
    const rightName = String(right.name ?? '');
    return leftName < rightName ? -1 : leftName > rightName ? 1 : 0;
  });
}

function completeModernResult(result: unknown): Record<string, unknown> {
  const source = isRecord(result) ? result : {};
  const resultMeta = isRecord(source._meta) ? source._meta : {};
  return {
    ...source,
    resultType: 'complete',
    _meta: {
      ...resultMeta,
      [SERVER_INFO_META_KEY]: SERVER_INFO,
    },
  };
}

function decodeMirroredHeader(value: string): string | null {
  const hasSentinelStart = value.startsWith('=?base64?');
  const hasSentinelEnd = value.endsWith('?=');
  if (hasSentinelStart || hasSentinelEnd) {
    const match = value.match(/^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/);
    if (!match) return null;
    try {
      const encoded = match[1]!;
      const decoded = Buffer.from(encoded, 'base64');
      if (decoded.toString('base64') !== encoded) return null;
      const text = decoded.toString('utf8');
      if (Buffer.from(text, 'utf8').compare(decoded) !== 0) return null;
      return text;
    } catch {
      return null;
    }
  }

  if (!/^[\x20-\x7E\t]*$/.test(value)) return null;
  if (value !== value.trim()) return null;
  return value;
}

function hasModernEnvelopeClaim(c: Context, method: string, body: JsonRpcRequestBody): boolean {
  const params = isRecord(body.params) ? body.params : undefined;
  const meta = params && isRecord(params._meta) ? params._meta : undefined;
  const bodyProtocolVersion = meta?.[PROTOCOL_VERSION_META_KEY];
  const headerProtocolVersion = c.req.header('MCP-Protocol-Version');

  if (method === 'server/discover') return true;
  if (typeof bodyProtocolVersion === 'string') return true;
  if (c.req.header('Mcp-Method') || c.req.header('Mcp-Name')) return true;
  return Boolean(
    headerProtocolVersion &&
      !(LEGACY_PROTOCOL_VERSIONS as readonly string[]).includes(headerProtocolVersion),
  );
}

function validateRequestProtocolMetadata(
  c: Context,
  body: JsonRpcRequestBody,
  method: string,
): RequestProtocolMetadata {
  if (!hasModernEnvelopeClaim(c, method, body)) {
    return {
      era: 'legacy',
      protocolVersion: c.req.header('MCP-Protocol-Version'),
    };
  }

  const params = isRecord(body.params) ? body.params : undefined;
  const meta = params && isRecord(params._meta) ? params._meta : undefined;
  const bodyProtocolVersion = meta?.[PROTOCOL_VERSION_META_KEY];
  const headerProtocolVersion = c.req.header('MCP-Protocol-Version');
  const headerMethod = c.req.header('Mcp-Method');

  if (!headerProtocolVersion) {
    throw new McpJsonRpcError(-32020, 'Header mismatch: missing MCP-Protocol-Version header', 400);
  }
  if (typeof bodyProtocolVersion !== 'string' || bodyProtocolVersion.length === 0) {
    throw new McpJsonRpcError(
      -32020,
      `Header mismatch: MCP-Protocol-Version header value '${headerProtocolVersion}' has no matching request metadata`,
      400,
    );
  }
  if (headerProtocolVersion !== bodyProtocolVersion) {
    throw new McpJsonRpcError(
      -32020,
      `Header mismatch: MCP-Protocol-Version header value '${headerProtocolVersion}' does not match body value '${bodyProtocolVersion}'`,
      400,
    );
  }
  if (!headerMethod) {
    throw new McpJsonRpcError(-32020, 'Header mismatch: missing Mcp-Method header', 400);
  }
  if (headerMethod !== method) {
    throw new McpJsonRpcError(
      -32020,
      `Header mismatch: Mcp-Method header value '${headerMethod}' does not match body value '${method}'`,
      400,
    );
  }

  if (method === 'tools/call') {
    const headerName = c.req.header('Mcp-Name');
    if (!headerName) {
      throw new McpJsonRpcError(-32020, 'Header mismatch: missing Mcp-Name header', 400);
    }
    const decodedHeaderName = decodeMirroredHeader(headerName);
    if (decodedHeaderName === null) {
      throw new McpJsonRpcError(-32020, 'Header mismatch: malformed Mcp-Name header', 400);
    }
    const bodyName = params?.name;
    if (typeof bodyName !== 'string' || decodedHeaderName !== bodyName) {
      throw new McpJsonRpcError(
        -32020,
        `Header mismatch: Mcp-Name header value '${headerName}' does not match body value '${String(bodyName ?? '')}'`,
        400,
      );
    }
  }

  if (bodyProtocolVersion !== MODERN_PROTOCOL_VERSION) {
    throw new McpJsonRpcError(
      -32022,
      `Unsupported protocol version: ${bodyProtocolVersion}`,
      400,
      { supported: [MODERN_PROTOCOL_VERSION], requested: bodyProtocolVersion },
    );
  }

  const clientCapabilities = meta?.[CLIENT_CAPABILITIES_META_KEY];
  if (!isRecord(clientCapabilities)) {
    throw new McpJsonRpcError(
      -32602,
      `Invalid params: missing ${CLIENT_CAPABILITIES_META_KEY} request metadata`,
      400,
    );
  }

  const rawClientInfo = meta?.[CLIENT_INFO_META_KEY];
  let clientInfo: ClientInfo | undefined;
  if (rawClientInfo !== undefined) {
    if (
      !isRecord(rawClientInfo) ||
      typeof rawClientInfo.name !== 'string' ||
      rawClientInfo.name.length === 0 ||
      typeof rawClientInfo.version !== 'string' ||
      rawClientInfo.version.length === 0
    ) {
      throw new McpJsonRpcError(
        -32602,
        `Invalid params: malformed ${CLIENT_INFO_META_KEY} request metadata`,
        400,
      );
    }
    clientInfo = rawClientInfo as ClientInfo;
  }

  return {
    era: 'modern',
    protocolVersion: bodyProtocolVersion,
    clientInfo,
    clientCapabilities,
  };
}

function requestAuditMetadata(metadata: RequestProtocolMetadata): Record<string, unknown> {
  return {
    protocol_version: metadata.protocolVersion ?? null,
    client_info: metadata.clientInfo ? { name: 'redacted' } : null,
  };
}

function setOAuthChallenge(c: Context, scope = 'read:workspace', error?: string) {
  const urls = metadataUrls();
  const errorParameter = error ? `error="${error}", ` : '';
  c.header(
    'WWW-Authenticate',
    `Bearer ${errorParameter}resource_metadata="${urls.protectedResourceMetadata}", scope="${scope}"`,
  );
}

// Retain sanitized rows only. A retry never executes a tool or mints a second ID.
type Attempt = {kind:'agent';row:typeof agentMcpCallAudit.$inferInsert}
  | {kind:'human';row:typeof oauthAuditEvents.$inferInsert};
async function persistAttempt(entry:Attempt) {
  if (entry.kind==='agent') await db.insert(agentMcpCallAudit).values(entry.row).onConflictDoNothing({target:agentMcpCallAudit.id});
  else await db.insert(oauthAuditEvents).values(entry.row).onConflictDoNothing({target:oauthAuditEvents.id});
}
const recovery = new RecordRecovery(persistAttempt);
const malformedRecovery = new RecordRecovery(persistAttempt);
let nextCapacityWarning=0;
async function recordAttempt(make:(id:string)=>Attempt,bounded=false){
  const entry=make(randomUUID());
  const metadata=entry.row.metadata as Record<string,unknown>;
  const queue=bounded?malformedRecovery:recovery;
  if (!await queue.write(entry,bounded||metadata.outcome==='throttled') && Date.now()>=nextCapacityWarning) {
    nextCapacityWarning=Date.now()+60000;
    console.warn('[mcp-v1] call record recovery capacity exceeded');
  }
}

async function auditMcpCall(params: {
  bounded?:boolean;
  ctx: ToolContext;
  toolName: string;
  success: boolean;
  error?: string | null;
  metadata?: Record<string, unknown>;
}) {
  try {
    await recordAttempt(id => ({kind:'agent',row:{
      id, org_id: params.ctx.org_id,
      employee_id: params.ctx.employee_id,
      tool_name: params.toolName==='tools/list' || isPrivateMcpTool(params.toolName) || Object.hasOwn(ALL_TOOLS, params.toolName) || Object.hasOwn(TOOL_ALIASES, params.toolName) ? params.toolName : 'unknown',
      success: params.success,
      error: params.success ? null : params.error === 'Unknown tool' ? 'Unknown tool' : 'Tool request failed',
      metadata: { outcome:params.success ? 'ok' : 'refused', ...params.metadata, request_id:id },
    }}),params.bounded);

    if (!params.success) return;
    await db.execute(sql`
      UPDATE agent_employees
      SET
        last_mcp_call_at = now(),
        last_work_outcome_at = CASE
          WHEN ${params.success} AND ${params.toolName} = 'record_outcome' THEN now()
          ELSE last_work_outcome_at
        END,
        certification_status = CASE
          WHEN certification_status IN ('draft', 'token_issued') THEN 'mcp_reachable'
          ELSE certification_status
        END,
        updated_at = now()
      WHERE id = ${params.ctx.employee_id}
        AND org_id = ${params.ctx.org_id}
    `);
  } catch (err) {
    console.warn('[mcp-v1] auditMcpCall failed:');
  }
}

async function auditMcpDiscovery(params: {
  resolved: ResolvedGateway;
  outcome: string;
  metadata?: Record<string, unknown>;
}) {
  for (const employee of params.resolved.gateway_employees) {
    try {
      await recordAttempt(id=>({kind:'agent',row:{
        id,org_id: params.resolved.org_id,
        employee_id: employee.employee_id,
        tool_name: 'tools/list',
        success: params.outcome==='ok',
        error: params.outcome==='ok'?null:'Catalog request failed',
        metadata: {...params.metadata,request_id:id,outcome:params.outcome},
      }}));

      if(params.outcome!=='ok')continue;
      await db.execute(sql`
        UPDATE agent_employees
        SET
          last_mcp_call_at = now(),
          certification_status = CASE
            WHEN certification_status IN ('draft', 'token_issued') THEN 'mcp_reachable'
            ELSE certification_status
          END,
          updated_at = now()
        WHERE id = ${employee.employee_id}
          AND org_id = ${params.resolved.org_id}
      `);
    } catch {
      console.warn('[mcp-v1] employee catalog recording failed');
    }
  }
}

async function dispatchTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
  metadata: Record<string, unknown>,
): Promise<ToolResult> {
  const canonicalToolName = canonicalName(toolName, TOOL_ALIASES);
  const handler: ToolHandler | undefined = ALL_TOOLS[canonicalToolName];
  const auditMetadata =
    canonicalToolName === toolName
      ? metadata
      : { ...metadata, requested_tool_name: toolName, canonical_tool_name: canonicalToolName };

  if (!handler) {
    const result = { isError: true, content: [{ type: 'text', text: `Unknown tool: ${toolName}` }] } satisfies ToolResult;
    await auditMcpCall({ ctx, toolName, success: false, error: `Unknown tool: ${toolName}`, metadata: auditMetadata });
    return result;
  }

  // A message refused for length is refused before it uses a daily action.
  if ((canonicalToolName === 'message_post' || canonicalToolName === 'send_message') && isMessageTooLong(args.content)) {
    await auditMcpCall({ ctx, toolName, success: false, error: MESSAGE_TOO_LONG_ERROR, metadata: auditMetadata });
    return { isError: true, content: [{ type: 'text', text: MESSAGE_TOO_LONG_ERROR }] } satisfies ToolResult;
  }

  try {
    // A "Post messages only" employee's target is checked before the daily
    // cap is charged, so a refused post never uses a slot. The executor checks
    // again at the insert, on the live employee row.
    if (canonicalToolName === 'send_message' || canonicalToolName === 'message_post') {
      const refusal = await postingOnlyTargetRefusal(canonicalToolName, args, ctx);
      if (refusal) {
        await auditMcpCall({ ctx, toolName, success: false, error: refusal, metadata: { ...auditMetadata, posting_only_refused: true } });
        return { isError: true, content: [{ type: 'text', text: refusal }] } satisfies ToolResult;
      }
    }
    // Module proposals do not consume an execution slot. The module handler
    // charges direct writes; queued writes are charged once by the canonical
    // approval executor after a human approves them.
    if (
      WRITE_TOOLS[canonicalToolName]
      && !MODULE_MCP_WRITE_TOOLS[canonicalToolName]
      && shouldConsumeAgentDailyActionBudget(canonicalToolName)
    ) {
      const budget = await consumeAgentDailyActionBudget(ctx.org_id, ctx.employee_id);
      if (!budget.allowed) {
        const result = {
          isError: true,
          content: [{ type: 'text', text: budget.error }],
        } satisfies ToolResult;
        await auditMcpCall({
          ctx,
          toolName,
          success: false,
          error: budget.error,
          metadata: { ...auditMetadata, budget_blocked: true },
        });
        return result;
      }
    }
    const rawResult = await handler(args, ctx);
    const replayed = wasReplayed(rawResult);
    const result = clientSafeToolResult(rawResult, toolName);
    const success = !result.isError;
    let resultAuditMetadata: Record<string, unknown> = {};
    if (success && canonicalToolName === 'memory_write') {
      const resultText = result.content?.find((item) => item.type === 'text')?.text;
      try {
        const payload = resultText ? JSON.parse(resultText) as Record<string, unknown> : {};
        const pageId = typeof payload.page_id === 'string' ? payload.page_id.slice(0, 256) : null;
        resultAuditMetadata = {
          memory_page_id: pageId,
          memory_replayed: payload.replayed === true,
        };
      } catch {
        resultAuditMetadata = { memory_result_unparseable: true };
      }
    }
    await auditMcpCall({
      ctx,
      toolName,
      success,
      error: success ? null : result.content?.map((c) => c.text).join('\n') || 'Tool returned an MCP error',
      metadata: { ...auditMetadata, ...resultAuditMetadata, outcome:resultAuditMetadata.memory_replayed===true ? 'replayed' : callOutcome(canonicalToolName,result,replayed) },
    });
    return result;
  } catch (err) {
    // A database error's text (SQL, table names, bound values) never reaches the client.
    const msg = clientSafeErrorMessage(err, `mcp tool ${toolName}`);
    await auditMcpCall({ ctx, toolName, success: false, error: msg, metadata: {...auditMetadata,outcome:'uncertain'} });
    return { isError: true, content: [{ type: 'text', text: `Tool "${toolName}" threw: ${msg}` }] } satisfies ToolResult;
  }
}

const actorLimits = new ActorLimits();
function admit(c: Context, principal: ResolvedMcpPrincipal, name: string, args: Record<string, unknown>) {
  if(principal.kind==='agent'&&principal.gateway_employees.length!==1){
    const wait=credentialLimits.take(JSON.stringify([principal.org_id,principal.token_id]),'credential',principal.gateway_employees.length);
    if(wait){
      c.header('Retry-After',String(Math.ceil(wait/1000)));
      throw new McpAuthError(429,'RATE_LIMITED','Wait for Retry-After before retrying.');
    }
  }
  const actor = principal.kind === 'agent' ? resolveAuthenticatedEmployee(principal).employee_id : principal.user_id;
  const items = name === 'task_bulk_update' ? args.task_ids : name === 'module_record_bulk_create' ? args.rows : null;
  const wait = actorLimits.take(JSON.stringify([principal.org_id, principal.kind === 'agent', actor]), name,
    Array.isArray(items) ? items.length : 1);
  if (wait) {
    c.header('Retry-After', String(Math.ceil(wait / 1000)));
    throw new McpAuthError(429, 'RATE_LIMITED', 'Wait for Retry-After, then retry with a small random delay.');
  }
}

function reservedNames() {
  return [...Object.keys(HUMAN_TOOLS), ...Object.keys(ALL_TOOLS), ...Object.keys(TOOL_ALIASES),
    ...PRIVATE_MCP_TOOL_NAMES, ...Object.getOwnPropertyNames(Object.prototype)];
}

// The domain adapter arrives separately. Never offer page inputs on a server
// which only understands the original array response.
const taskAdapter = 'boundedAssignedTaskPage' in taskDomain && 'taskBodyPage' in taskDomain
  ? taskDomain as unknown as TaskAdapter : undefined;

async function humanCatalog(principal: McpHumanPrincipal, register:(check:()=>Promise<void>)=>void, params: unknown) {
  const shortTasks = !principal.scopes.includes('write:workspace')
    || (isRecord(params) && isRecord(params._meta) && params._meta['deft/catalog'] === 'group:tasks');
  if (!permittedRole(principal.role, '')) return [];
  const native = buildHumanToolSchemas(toolSchemas as unknown as Array<Record<string, unknown>>)
    .filter(schema => permittedRole(principal.role, String(schema.name))
      && humanToolHasRequiredScope(principal.scopes, String(schema.name)))
    .map(schema => {
      const name = String(schema.name);
      const hints = isRecord(schema.annotations) ? schema.annotations : {};
      if (taskAdapter && name === 'list_my_tasks' && isRecord(schema.inputSchema) && isRecord(schema.inputSchema.properties)) {
        Object.assign(schema.inputSchema.properties, {
          paged: { type:'boolean', description:'Return pages. Repeat filters on continuation. Use task_id and field for full bodies.' },
          cursor: { type:'string' }, task_id:{type:'string'}, field:{enum:['title','description']},
        });
      }
      const compact = compactSchema(schema, false, shortTasks);
      if (name === 'list_my_tasks' && !taskAdapter) compact.description = 'List assigned tasks.';
      return { ...compact, name, annotations: finalHints(name, HUMAN_WRITE_TOOLS.has(name),
        hints.openWorldHint === true, hints.destructiveHint === true) };
    });
  const installed = await discoverPersonalInstalledTools({ ...principal, principal_kind: principal.kind }, reservedNames(),
    async (caller,names)=>(await import('../lib/app-installed-tool-discovery.js')).installedToolSchemas(caller,names,register));
  return [...native, ...installed.map(tool => ({ ...tool,
    annotations: finalHints(tool.name, !tool.annotations.readOnlyHint, true, true) })),
    ...privateMcpCatalog(principal).map(tool => ({ ...tool, annotations: finalHints(tool.name, false, true) }))];
}

function presentCatalog(principal: ResolvedMcpPrincipal, catalog: Array<{name:string}>, params:unknown) {
  const request = isRecord(params) ? params : {};
  const meta = isRecord(request._meta) ? request._meta : {};
  const selection = meta['deft/catalog'] ?? 'legacy';
  const cursor = request.cursor;
  const fixed = meta['deft/static'] ?? false;
  const group = typeof selection==='string' && selection.startsWith('group:') ? selection.slice(6) : '';
  const members=Object.hasOwn(domains,group)
    ? new Set(domains[group as keyof typeof domains].map(tool=>tool.name)) : undefined;
  if (typeof fixed!=='boolean' || (fixed && cursor!==undefined) || (cursor !== undefined && typeof cursor !== 'string') ||
      (selection !== 'legacy' && selection !== 'starter' && selection !== 'read' && !members)) {
    throw new McpJsonRpcError(-32602,'Invalid catalog request.');
  }
  const tools = members ? catalog.filter(tool=>members.has(tool.name)) : selection === 'legacy' ? catalog : catalog.filter(tool =>
    'annotations' in tool && isRecord(tool.annotations) && tool.annotations.readOnlyHint === true
      && (selection !== 'starter' || starterNames.has(tool.name)));
  const budget = (selection === 'starter' ? 24 : selection === 'read' ? 28 : members ? 48 : 64) * 1024 - 1024;
  if (cursor === undefined && Buffer.byteLength(JSON.stringify(tools)) <= budget) return { tools };
  if (fixed) throw new McpJsonRpcError(-32602,'Select a smaller tool group or enable pagination.');
  try {
    return catalogPage(principal, tools, cursor, budget, String(selection));
  } catch { throw new McpJsonRpcError(-32602,'Catalog changed or cursor invalid. Restart tools/list.'); }
}

async function employeeCall(c: Context, resolved: ResolvedGateway, requested: string,
  args: Record<string,unknown>, protocol?: RequestProtocolMetadata) {
  if(resolved.gateway_employees.length!==1){
    const principal={...resolved,kind:'agent' as const,scopes:resolved.scopes??[]};
    try{admit(c,principal,requested,args);}
    catch(error){
      await recordRefusal(principal,protocol?'jsonrpc':'legacy',requested,admissionOutcome(error));
      throw error;
    }
  }
  const employee = resolveAuthenticatedEmployee(resolved);
  const name = canonicalName(requested, TOOL_ALIASES);
  const ctx: ToolContext = {
    org_id:resolved.org_id, employee_id:employee.employee_id, employee_slug:employee.slug,
    trust_level:employee.trust_level, token_id:resolved.token_id, scopes:resolved.scopes ?? [],
  };
  const metadata = { surface:protocol ? 'jsonrpc' : 'legacy', principal_kind:'agent',
    ...(protocol ? requestAuditMetadata(protocol) : {}) };
  try {
    admit(c, { ...resolved, kind:'agent', scopes:resolved.scopes ?? [] }, name, args);
    if ((!Object.hasOwn(MODULE_MCP_WRITE_TOOLS,name) || isPostMessagesOnly(employee.disabled_tools))
      && isAgentToolDisabled(employee.disabled_tools,requested,TOOL_ALIASES)) {
      throw new McpAuthError(403,'forbidden','Tool is disabled for this agent employee');
    }
    if (!Object.hasOwn(ALL_TOOLS,name)) {
      if (protocol?.era === 'modern') throw new McpJsonRpcError(-32602,'Unknown tool',200);
      await auditMcpCall({ctx,toolName:'unknown',success:false,error:'Unknown tool',metadata:{...metadata,outcome:'refused'}});
      return errorResult('Unknown tool');
    }
    const scopes = resolved.scopes ?? [];
    const required = isAgentAppActionTool(name) ? agentAppToolRequiredScopes(name)
      : isRuntimeWorkflowTool(name) ? RUNTIME_WORKFLOW_SCOPES[name] : null;
    const mentionScopes = resolved.token_id ? nativeMentionAgentToolScopes(name) : null;
    const missing = (required ?? mentionScopes)?.find(scope => !scopes.includes(scope));
    if (mentionScopes && missing) {
      await auditMcpCall({ctx,toolName:name,success:false,metadata:{...metadata,outcome:'refused'}});
      return errorResult('Missing MCP scope: ' + missing);
    }
    if ((required && !resolved.token_id) || missing) {
      throw new McpAuthError(403,'insufficient_scope',resolved.token_id
        ? 'Missing MCP scope: ' + (required ?? mentionScopes)?.join(' and ')
        : 'App tools require a first-class employee MCP token', missing ?? required?.[0]);
    }
    Object.assign(ctx,await getActiveAgentChannelRuntimeCorrelation(resolved.org_id,employee.employee_id,
      name === 'record_progress' && typeof args.task_id === 'string' ? args.task_id : undefined));
  } catch (error) {
    await auditMcpCall({ctx,toolName:name,success:false,error:error instanceof McpJsonRpcError ? 'Unknown tool' : null,metadata:{
      ...metadata,outcome:error instanceof McpAuthError && error.status === 429 ? 'throttled' : 'refused',
    }});
    throw error;
  }
  const result = await dispatchTool(requested,{ ...args,caller_employee_slug:employee.slug },ctx,metadata);
  return presentMcpToolResult(result,mcpResultProfileForPath(c.req.path));
}

async function personalCall(c: Context, principal: McpHumanPrincipal, name: string, args: Record<string, unknown>,
  surface: 'jsonrpc' | 'legacy', modern = false) {
  let operation = 'unknown';
  let phase:InstalledProgress['phase']|undefined;
  let disclosure:(()=>Promise<void>)|undefined;
  let outcome = 'refused';
  try {
    const native = Object.hasOwn(HUMAN_TOOLS, name);
    if (native) operation = name;
    let requestStartedAtMs:number;
    try { requestStartedAtMs=requestStart(c); }
    catch { return {...errorResult('ATTEMPT_NOT_APPLIED: Missing request timing. No change was made.'),
      structuredContent:{code:'ATTEMPT_NOT_APPLIED',retryable:true}}; }
    admit(c, principal, name, args);
    if (!permittedRole(principal.role, name)) return errorResult('This role cannot use the requested tool.');
    const ctx: HumanToolContext = { ...principal, principal_kind: principal.kind, requestStartedAtMs, afterResponse:responseHook(c) };
    let result: ToolResult;
    if (native) {
      const source = name === 'native_mentions_publish' && isRecord(args.source) ? args.source.kind : null;
      const calendarFetch = name === 'fetch' && typeof args.id === 'string' && args.id.trim().startsWith('event:');
      const extra = calendarFetch ? 'read:calendar' : !source ? null : source === 'message' ? 'write:messages' : source === 'wiki_page' ? 'write:wiki'
        : source === 'document' || source === 'document_comment' ? 'write:workspace' : 'write:tasks';
      const base = humanToolHasRequiredScope(principal.scopes, name);
      if (!base || (extra && !principal.scopes.includes(extra))) {
        const scope = base && extra ? extra : humanToolChallengeScope(name, principal.scopes);
        const message = base && extra ? 'Missing MCP scope: ' + extra : humanToolScopeError(name) ?? 'Missing MCP scope';
        if (principal.kind === 'oauth') throw new McpAuthError(403, 'insufficient_scope', message, scope);
        return errorResult(message);
      }
      // PostgreSQL text cannot represent NUL. Reject before entering the cancellation path.
      if (name === 'calendar_event_cancel' &&
          typeof args.event_id === 'string' && args.event_id.includes('\0')) {
        return errorResult('Server error processing the event ID. Remove invalid characters. No cancellation was attempted.');
      }
      if (name === 'memory_write' && args.idempotency_key !== undefined) {
        outcome = 'uncertain';
        return uncertainResult('Check existing knowledge. This write has no verified receipt.');
      }
      if (name === 'list_my_tasks' && ['paged','cursor','task_id','field'].some(key => Object.hasOwn(args,key))) {
        if (!taskAdapter || args.paged !== true) return errorResult('Task paging is unavailable. Use the original task list.');
        const {paged, ...input} = args;
        try { result = textResult(await taskPage(principal,input,taskAdapter)); }
        catch { return errorResult('Task or page unavailable. Check access and restart from the first page.'); }
      } else if (name === 'workspace_capabilities') {
        // Installed tools are discovered only through tools/list.
        result = await HUMAN_TOOLS[name]!(args, { ...ctx, principal_kind:undefined });
        if (!result.isError) {
          const payload = JSON.parse(result.content[0]!.text);
          const available = new Set(payload.available_tools);
          payload.groups = Object.fromEntries(Object.entries(domains).map(([group,tools]) =>
            [group,tools.filter(tool => available.has(tool.name)).length]).filter(([,count]) => count));
          payload.guidance += ' Use tools/list for installed Apps and tool_describe for workspace examples.';
          result = textResult(payload);
        }
      } else {
        const scoped = (name === 'search' || name === 'fetch') && !ctx.scopes.includes('read:calendar')
          ? { ...ctx, scopes:ctx.scopes.filter(scope => scope !== 'read:workspace') } : ctx;
        result = name==='search' && !scoped.scopes.some(scope=>['read:wiki','read:tasks','read:messages','read:calendar','read:modules'].includes(scope))
          ? typeof args.query==='string' && args.query.trim() ? textResult([]) : errorResult('search requires query')
          : await HUMAN_TOOLS[name]!(args, scoped);
      }
    } else {
      phase='authority';
      let execute;
      try {
        execute = principal.kind === 'human' && name && !reservedNames().includes(name)
        ? await (await import('../lib/app-installed-tool-discovery.js')).resolveInstalledTool(name, {
          kind: 'personal_mcp', org_id: principal.org_id, user_id: principal.user_id, token_id: principal.token_id,
        }, reservedNames(), check=>{disclosure=check;}) : undefined;
      } catch(error) {
        if(error instanceof (await import('../lib/app-installed-tool-discovery.js')).InstalledRegistryUnavailable){
          c.status(503);
          c.header('Retry-After','1');
          return {...errorResult('Installed tools are temporarily unavailable. Retry after one second. No action was attempted.'),
            structuredContent:{code:'APP_REGISTRY_UNAVAILABLE',retryable:true,retry_after_ms:1000}};
        }
        return errorResult('Tool access could not be verified. Refresh tools/list. No action was attempted.');
      }
      if (!execute) {
        if (modern) throw new McpJsonRpcError(-32602, 'Unknown tool', 200);
        return errorResult('Unknown tool');
      }
      operation = name;
      const progress:InstalledProgress & {reference?:string}={phase:'authority',outcome:'refused'};
      try {
        result=textResult(await execute(args,event=>Object.assign(progress,event)));
      } catch {
        if(progress.outcome==='refused')return errorResult(progress.message??'Tool access could not be verified. No action was attempted.');
        return uncertainResult(undefined,progress.reference);
      } finally {
        phase=progress.phase;
        outcome=progress.outcome;
      }
      if(progress.outcome==='indeterminate')return uncertainResult(undefined,progress.reference);
      return clientSafeToolResult(result,name);
    }
    if (native && principal.role==='guest' && !guestReceiptIsSafe(result,wasReplayed(result))) {
      outcome='uncertain';
      return uncertainResult();
    }
    outcome = callOutcome(operation,result,wasReplayed(result),native);
    return clientSafeToolResult(result, name);
  } catch (err) {
    if (err instanceof McpAuthError || err instanceof McpJsonRpcError) {
      if (err instanceof McpAuthError && err.status === 429) outcome = 'throttled';
      throw err;
    }
    outcome = 'uncertain';
    return uncertainResult();
  } finally {
    const digest = typeof args.idempotency_key === 'string' && args.idempotency_key.length <= 128
      ? 'sha256:' + createHmac('sha256',env.JWT_SECRET).update(JSON.stringify([
        'call-record-v1',principal.org_id,principal.user_id,principal.kind,principal.client_id,principal.grant_id ?? principal.token_id,operation,args.idempotency_key,
      ])).digest('hex') : null;
    await recordPersonal(principal,operation,surface,outcome,digest,phase);
    if(disclosure){
      try {
        c.req.raw.signal.throwIfAborted();
        await disclosure();
        c.req.raw.signal.throwIfAborted();
      } catch {
        return errorResult('Tool access could not be verified. No action was attempted.');
      }
    }
  }
}

function uncertainResult(guidance='Check the current state or ask the workspace owner to verify the operation.',reference?:string):ToolResult {
  return {...errorResult('UNKNOWN_COMPLETION: Unable to confirm completion. Do not resubmit this operation. '+guidance+
    (reference?' Request ID '+reference:'')),
    structuredContent:{code:'UNKNOWN_COMPLETION',retryable:false,...(reference?{request_id:reference}:{})}};
}

async function recordPersonal(principal:McpHumanPrincipal,operation:string,surface:string,outcome:string,digest:string|null=null,phase?:InstalledProgress['phase'],bounded=false) {
    await recordAttempt(id => ({kind:'human',row:{
      id, org_id: principal.org_id, user_id: principal.user_id,
      client_id: principal.client_id ?? 'personal-token:' + principal.token_id, event: 'mcp_tool_call',
      metadata: { ...(phase?{phase}:{}),tool_name: operation, idempotency_key:null, idempotency_digest:digest, success: outcome === 'ok' || outcome === 'replayed', outcome, surface, request_id:id,
        principal_kind: principal.kind, token_id: principal.kind === 'human' ? principal.token_id : null,
        grant_id: principal.grant_id ?? null },
    }}),bounded);
}

function admissionOutcome(error:unknown){
  return error instanceof McpAuthError && error.status===429?'throttled':'refused';
}

async function malformedCall(c:Context,principal:ResolvedMcpPrincipal,surface:string){
  try { admit(c,principal,'unknown',{}); }
  catch(error){
    await recordRefusal(principal,surface,'unknown',admissionOutcome(error));
    if(error instanceof McpAuthError)return error;
    throw error;
  }
  await recordRefusal(principal,surface);
}

// Charge one bounded attempt before expanding an ambiguous credential.
// A retry uses the original per-employee keys in a single batch.
type CredentialRefusal={org:string;employees:string[];name:string;surface:string;outcome:string;keys?:string[]};
const credentialLimits=new ActorLimits();
const credentialRefusals=new RecordRecovery<CredentialRefusal>(async entry=>{
  const keys=entry.keys??=entry.employees.map(()=>randomUUID());
  const rows=entry.employees.map((employee_id,i)=>({
    id:keys[i]!,org_id:entry.org,employee_id,tool_name:entry.name,success:false,error:'Tool request failed',
    metadata:{surface:entry.surface,outcome:entry.outcome,principal_kind:'agent',request_id:keys[i]!,ambiguous_principal:true},
  }));
  await db.insert(agentMcpCallAudit).values(rows).onConflictDoNothing({target:agentMcpCallAudit.id});
});

async function recordRefusal(principal:ResolvedMcpPrincipal,surface:string,name='unknown',outcome='refused',bounded=false){
  if(principal.kind!=='agent')return recordPersonal(principal,name,surface,outcome,null,undefined,bounded);
  if(principal.gateway_employees.length!==1){
    const employees=principal.gateway_employees;
    if(!employees.length)return;
    // Bound work before constructing per-employee keys, rows or retained copies.
    const wait=outcome==='throttled'||(bounded&&credentialLimits.take(JSON.stringify([principal.org_id,principal.token_id]),'oversized',employees.length));
    if(wait||employees.length>32||employees.some(row=>typeof row.employee_id!=='string'||Buffer.byteLength(row.employee_id)>128)){
      if(Date.now()>=nextCapacityWarning){
        nextCapacityWarning=Date.now()+60000;
        console.warn('[mcp-v1] credential refusal exceeds recording capacity');
      }
      return;
    }
    const known=name==='tools/list'||isPrivateMcpTool(name)||Object.hasOwn(ALL_TOOLS,name)||Object.hasOwn(TOOL_ALIASES,name);
    if(!await credentialRefusals.write({org:principal.org_id,employees:employees.map(row=>row.employee_id),name:known?name:'unknown',surface,outcome},true)
      &&Date.now()>=nextCapacityWarning){
      nextCapacityWarning=Date.now()+60000;
      console.warn('[mcp-v1] credential record recovery capacity exceeded');
    }
    return;
  }
  const employee=resolveAuthenticatedEmployee(principal);
  await auditMcpCall({ctx:{org_id:principal.org_id,employee_id:employee.employee_id,employee_slug:employee.slug,
    trust_level:employee.trust_level,token_id:principal.token_id,scopes:principal.scopes},
    toolName:name,success:false,metadata:{surface,outcome,principal_kind:'agent'},bounded});
}

async function privateCall(c:Context, principal:ResolvedMcpPrincipal, name:typeof PRIVATE_MCP_TOOL_NAMES[number],
  args:Record<string,unknown>,surface:string){
  try{admit(c,principal,name,args);}
  catch(error){await recordRefusal(principal,surface,name,admissionOutcome(error));throw error;}
  const disabled=principal.kind==='agent' && principal.gateway_employees.some(employee=>
    isAgentToolDisabled(employee.disabled_tools,name,{}, {source:'external'}));
  const schema=name==='app_private_resource_read'?PrivateMcpReadInput:
    name==='app_private_resource_cite'?PrivateMcpCiteInput:PrivateMcpSearchInput;
  if(c.req.raw.signal.aborted||disabled||!privateMcpCatalog(principal).some(tool=>tool.name===name)
      ||Buffer.byteLength(JSON.stringify(args))>PRIVATE_MCP_WIRE_LIMITS.input_bytes||!schema.safeParse(args).success){
    await recordRefusal(principal,surface,name);
    return errorResult(disabled ? 'Tool is disabled for this agent employee' : 'Private App context is unavailable for this credential.');
  }
  // The private service owns its in-transaction record and final authority check.
  return dispatchPrivateMcpTool(principal,name,args,c.req.raw.signal);
}

async function recordedCatalog(c:Context,principal:ResolvedMcpPrincipal,surface:string,params:unknown,
  metadata:Record<string,unknown>={}){
  let outcome='refused';
  let disclosure:(()=>Promise<void>)|undefined;
  try {
    admit(c,principal,'tools/list',{});
    if(params!==undefined&&!isRecord(params))throw new McpJsonRpcError(-32602,'Invalid catalog request.');
    const tools=principal.kind==='agent'?agentEmployeeCatalog(principal,principal)
      :sortedCatalog(await humanCatalog(principal,check=>{disclosure=check;},params));
    const page=presentCatalog(principal,tools,params);
    outcome='ok';
    return page;
  } catch(error) {
    outcome=error instanceof McpAuthError?admissionOutcome(error):error instanceof McpJsonRpcError?'refused':'failed';
    throw error;
  } finally {
    if(principal.kind==='agent'&&principal.gateway_employees.length!==1)await recordRefusal(principal,surface,'tools/list',outcome);
    else if(principal.kind==='agent')await auditMcpDiscovery({resolved:principal,outcome,metadata:{...metadata,surface,method:'tools/list'}});
    else await recordPersonal(principal,'tools/list',surface,outcome);
    if(outcome==='ok'&&disclosure){
      c.req.raw.signal.throwIfAborted();
      await disclosure();
      c.req.raw.signal.throwIfAborted();
    }
  }
}

// ─── MCP streamable-http single-endpoint dispatcher ──────────────────────
//
// The MCP streamable-http spec (modelcontextprotocol.io) POSTs every
// JSON-RPC envelope to one URL — the mount path itself. Clients like
// Claude Code's `claude mcp add --transport http` target this root. We
// parse the envelope, dispatch to the matching handler, and wrap the
// response back into `{ jsonrpc: '2.0', id, result | error }`. The
// sub-path routes below (`/initialize`, `/tools/list`, etc.) remain for
// callers that happen to target them directly — they're not MCP-spec
// but harmless.
async function recordRejectedEnvelope(c:Context, oversized=false,id:string|number|null=null){
  const bearer=extractBearer(c.req.header('Authorization'));
  if(!bearer)return;
  // Reject the body first. Never parse again or use its method/name to attribute work.
  try{
    const principal=await resolveMcpPrincipal(bearer,()=>clientKey(c));
    if(oversized)await recordRefusal(principal,'jsonrpc','unknown','refused',true);
    else {
      const denied=await malformedCall(c,principal,'jsonrpc');
      if(denied)return jsonRpcErrorResponse(c,id,denied.status===401?-32001:denied.status===403?-32002:-32000,
        denied.message,denied.status,{status:denied.status,code:denied.code,...credentialRetry(c,denied.status)});
    }
  }catch{/* Invalid or unavailable credentials cannot establish an actor. */}
}

mcpServerV1Routes.post('/', async (c) => {
  const contentType = c.req.header('Content-Type') ?? '';
  if (!/^application\/json(?:\s*;|\s*$)/i.test(contentType)) {
    const denied=await recordRejectedEnvelope(c);
    if(denied)return denied;
    return c.json(
      { error: { code: 'unsupported_media_type', message: 'MCP POST requests require application/json' } },
      415,
    );
  }

  let body: JsonRpcRequestBody;
  try {
    body = await requestJson<JsonRpcRequestBody>(c);
  } catch (error) {
    const limited = requestBodyLimitResponse(c, error);
    const denied=await recordRejectedEnvelope(c,!!limited);
    if(denied)return denied;
    if (limited) return limited;
    return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
  }

  if(!isRecord(body)){
    const denied=await recordRejectedEnvelope(c);
    if(denied)return denied;
    return jsonRpcErrorResponse(c,null,-32600,'Invalid Request',400);
  }
  const id =
    typeof body.id === 'string' || typeof body.id === 'number' || body.id === null
      ? body.id
      : null;
  const method = body.method;
  if (body.jsonrpc !== '2.0' || !method || typeof method !== 'string') {
    const denied=await recordRejectedEnvelope(c,false,id);
    if(denied)return denied;
    return c.json({ jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request: missing method' } }, 400);
  }

  let requestMetadata: RequestProtocolMetadata;
  try {
    requestMetadata = validateRequestProtocolMetadata(c, body, method);
  } catch (err) {
    const denied=await recordRejectedEnvelope(c,false,id);
    if(denied)return denied;
    if (err instanceof McpJsonRpcError) {
      return jsonRpcErrorResponse(c, id, err.code, err.message, err.status, err.data);
    }
    return jsonRpcErrorResponse(c, id, -32603, 'Protocol metadata validation failed', 500);
  }

  // Helper: run a thunk, wrap success in { jsonrpc, id, result }, errors
  // in { jsonrpc, id, error }.
  const wrap = async <T>(fn: () => Promise<T>): Promise<Response> => {
    try {
      const result = await fn();
      return c.json({
        jsonrpc: '2.0',
        id,
        result: requestMetadata.era === 'modern' ? completeModernResult(result) : result,
      });
    } catch (err) {
      if (err instanceof McpJsonRpcError) {
        return jsonRpcErrorResponse(c, id, err.code, err.message, err.status, err.data);
      }
      if (err instanceof McpAuthError) {
        // JSON-RPC error codes: -32001 for auth, -32002 for forbidden.
        const code = err.status === 401 ? -32001 : err.status === 403 ? -32002 : -32000;
        if (err.status === 401) setOAuthChallenge(c);
        if (err.status === 403 && err.code === 'insufficient_scope') {
          setOAuthChallenge(c, err.scope ?? 'read:workspace', 'insufficient_scope');
        }
        return jsonRpcErrorResponse(
          c,
          id,
          code,
          err.message,
          err.status,
          { status: err.status, code: err.code, ...credentialRetry(c, err.status) },
        );
      }
      if(method==='tools/list'&&err instanceof (await import('../lib/app-installed-tool-discovery.js')).InstalledRegistryUnavailable)
        return jsonRpcErrorResponse(c,id,-32603,'Installed tools are temporarily unavailable. Retry after one second.',503,
          {code:'APP_REGISTRY_UNAVAILABLE',status:503,retryable:true,retry_after_ms:1000,...credentialRetry(c,503)});
      if(method==='tools/list')return jsonRpcErrorResponse(c,id,-32603,'Refresh the tool list and try again.',500,{code:'CATALOG_CHANGED'});
      const msg = clientSafeErrorMessage(err, `mcp ${method}`);
      return jsonRpcErrorResponse(c, id, -32603, msg, 500);
    }
  };

  if (method === 'server/discover') {
    return wrap(async () => ({
      supportedVersions: [MODERN_PROTOCOL_VERSION],
      capabilities: { tools: {} },
      instructions:
        'Use tools/list to discover Deft workspace tools. Employee identity is bound to the bearer token.',
      ttlMs: 0,
      cacheScope: 'private',
    }));
  }

  if (method === 'initialize' && requestMetadata.era === 'legacy') {
    return wrap(async () => legacyInitializeResult(body.params));
  }

  if (method === 'notifications/initialized' && requestMetadata.era === 'legacy') {
    // MCP clients send this post-initialize handshake as a JSON-RPC
    // notification. Notifications do not receive JSON-RPC responses; Codex's
    // streamable HTTP client treats a response object here as a handshake
    // protocol error.
    return c.body(null, 202);
  }

  if (method === 'ping' && requestMetadata.era === 'legacy') {
    return wrap(async () => {
      const bearer = extractBearer(c.req.header('Authorization'));
      if (!bearer) throw new McpAuthError(401, 'unauthorized', 'Missing bearer token');
      const principal = await resolveMcpPrincipal(bearer, () => clientKey(c));
      if (principal.kind !== 'agent') {
        return { ok: true, org_id: principal.org_id, principal_kind: 'human', user_id: principal.user_id };
      }
      return { ok: true, org_id: principal.org_id, principal_kind: 'agent', employee_count: principal.gateway_employees.length };
    });
  }

  if (method === 'tools/list') {
    return wrap(async () => {
      const bearer = extractBearer(c.req.header('Authorization'));
      if (!bearer) throw new McpAuthError(401, 'unauthorized', 'Missing bearer token');
      const principal = await resolveMcpPrincipal(bearer, () => clientKey(c));
      const page=await recordedCatalog(c,principal,'jsonrpc',body.params,requestAuditMetadata(requestMetadata));
      return {
        ...page,
        ...(requestMetadata.era === 'modern'
          ? { ttlMs: 0, cacheScope: 'private' as const }
          : {}),
      };
    });
  }

  if (method === 'tools/call') {
    return wrap(async () => {
      const bearer = extractBearer(c.req.header('Authorization'));
      if (!bearer) throw new McpAuthError(401, 'unauthorized', 'Missing bearer token');
      const principal = await resolveMcpPrincipal(bearer, () => clientKey(c));
      const params = isRecord(body.params) ? body.params : {};
      const toolName = params.name;
      if (!toolName || typeof toolName !== 'string') {
        const denied=await malformedCall(c,principal,'jsonrpc');
        if(denied)throw denied;
        throw new McpJsonRpcError(-32602, 'Invalid params: missing tools/call name');
      }
      if (params.arguments !== undefined && !isRecord(params.arguments)) {
        const denied=await malformedCall(c,principal,'jsonrpc');
        if(denied)throw denied;
        throw new McpJsonRpcError(-32602, 'Invalid params: tools/call arguments must be an object');
      }
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      const canonicalToolName = canonicalName(toolName, TOOL_ALIASES);
      if (principal.kind !== 'agent' && !isPrivateMcpTool(canonicalToolName)) {
        return personalCall(c, principal, canonicalToolName, args, 'jsonrpc', requestMetadata.era === 'modern');
      }
      if (isPrivateMcpTool(canonicalToolName)) {
        return privateCall(c,principal,canonicalToolName,args,'jsonrpc');
      }
      return employeeCall(c, principal as ResolvedGateway, toolName, args, requestMetadata);
    });
  }

  const denied=await recordRejectedEnvelope(c,false,id);
  if(denied)return denied;
  return jsonRpcErrorResponse(c, id, -32601, 'Method not found', 404);
});

// ─── Legacy sub-path endpoints (kept for pre-JSON-RPC callers) ───────────

mcpServerV1Routes.post('/initialize', async (c) => {
  let requestBody: unknown;
  try {
    requestBody = await requestJson(c);
  } catch (error) {
    const limited = requestBodyLimitResponse(c, error);
    if (limited) return limited;
    requestBody = undefined;
  }
  const params = isRecord(requestBody) && 'params' in requestBody
    ? requestBody.params
    : requestBody;
  return c.json(legacyInitializeResult(params));
});

mcpServerV1Routes.get('/sse', async (c) => {
  return c.json(
    {
      error: {
        code: 'not_implemented',
        message: 'SSE approval-queue stream is a Phase 7 feature',
      },
    },
    501,
  );
});

mcpServerV1Routes.post('/ping', async (c) => {
  const bearer = extractBearer(c.req.header('Authorization'));
  if (!bearer) {
    setOAuthChallenge(c);
    return errorResponse(c, 401, 'unauthorized', 'Missing bearer token');
  }
  try {
    const principal = await resolveMcpPrincipal(bearer, () => clientKey(c));
    if (principal.kind !== 'agent') {
      return c.json({ ok: true, org_id: principal.org_id, principal_kind: 'human', user_id: principal.user_id });
    }
    return c.json({ ok: true, org_id: principal.org_id, principal_kind: 'agent', employee_count: principal.gateway_employees.length });
  } catch (err) {
    if (err instanceof McpAuthError && err.status === 401) setOAuthChallenge(c);
    if (err instanceof McpAuthError) {
      return errorResponse(c, err.status, err.code, err.message);
    }
    return errorResponse(c, 500, 'internal', 'Auth resolver error');
  }
});

mcpServerV1Routes.post('/tools/list', async (c) => {
  const bearer = extractBearer(c.req.header('Authorization'));
  if (!bearer) {
    setOAuthChallenge(c);
    return errorResponse(c, 401, 'unauthorized', 'Missing bearer token');
  }

  let principal: Awaited<ReturnType<typeof resolveMcpPrincipal>>;
  try {
    principal = await resolveMcpPrincipal(bearer, () => clientKey(c));
  } catch (err) {
    if (err instanceof McpAuthError && err.status === 401) setOAuthChallenge(c);
    if (err instanceof McpAuthError) {
      return errorResponse(c, err.status, err.code, err.message);
    }
    return errorResponse(c, 500, 'internal', 'Auth resolver error');
  }

  let params:unknown;
  if (c.req.raw.body) {
    try {
      // Some Node adapters represent an empty POST as a non-null byte stream.
      let empty=true;
      const stream=c.req.raw.body.pipeThrough(new TransformStream<Uint8Array,Uint8Array>({
        transform(chunk,controller){if(chunk.byteLength)empty=false;controller.enqueue(chunk);},
        flush(controller){if(empty)controller.enqueue(new TextEncoder().encode('{}'));},
      }));
      params=await readMcpRequestJson(new Request(c.req.raw.url,{method:'POST',headers:c.req.raw.headers,
        body:stream,signal:c.req.raw.signal,duplex:'half'} as RequestInit));
    } catch(error){
      const limit=requestBodyLimitResponse(c,error);
      if(limit){
        await recordRefusal(principal,'legacy','tools/list','refused',true);
        return limit;
      }
      params=null;
    }
  }
  try {return c.json(await recordedCatalog(c,principal,'legacy',params));}
  catch(error){
    if(error instanceof McpAuthError)return errorResponse(c,error.status,error.code,error.message);
    if(error instanceof McpJsonRpcError)return errorResponse(c,400,'bad_request',error.message);
    if(error instanceof (await import('../lib/app-installed-tool-discovery.js')).InstalledRegistryUnavailable)
      return errorResponse(c,503,'APP_REGISTRY_UNAVAILABLE','Installed tools are temporarily unavailable. Retry after one second.');
    return errorResponse(c,500,'CATALOG_CHANGED','Refresh the tool list and try again.');
  }
});

mcpServerV1Routes.post('/tools/call', async (c) => {
  // 1. Bearer auth
  const bearer = extractBearer(c.req.header('Authorization'));
  if (!bearer) {
    setOAuthChallenge(c);
    return errorResponse(c, 401, 'unauthorized', 'Missing bearer token');
  }

  let principal: Awaited<ReturnType<typeof resolveMcpPrincipal>>;
  try {
    principal = await resolveMcpPrincipal(bearer, () => clientKey(c));
  } catch (err) {
    if (err instanceof McpAuthError && err.status === 401) setOAuthChallenge(c);
    if (err instanceof McpAuthError) {
      return errorResponse(c, err.status, err.code, err.message);
    }
    return errorResponse(c, 500, 'internal', 'Auth resolver error');
  }

  // 2. Parse body
  let body: { name?: string; arguments?: Record<string, unknown> };
  try {
    body = await requestJson<typeof body>(c);
  } catch (error) {
    const limited = requestBodyLimitResponse(c, error);
    if (limited) {
      await recordRefusal(principal,'legacy','unknown','refused',true);
      return limited;
    }
    const denied=await malformedCall(c,principal,'legacy');
    if(denied)return errorResponse(c,denied.status,denied.code,denied.message);
    return errorResponse(c, 400, 'bad_request', 'Invalid JSON body');
  }
  const toolName = body?.name;
  const args = body?.arguments ?? {};
  if (!toolName || typeof toolName !== 'string') {
    const denied=await malformedCall(c,principal,'legacy');
    if(denied)return errorResponse(c,denied.status,denied.code,denied.message);
    return errorResponse(c, 400, 'bad_request', 'Missing tools/call.name');
  }

  if (body.arguments!==undefined && !isRecord(body.arguments)) {
    const denied=await malformedCall(c,principal,'legacy');
    if(denied)return errorResponse(c,denied.status,denied.code,denied.message);
    return errorResponse(c, 400, 'bad_request', 'Expected an arguments object');
  }
  const privateToolName = canonicalName(toolName, TOOL_ALIASES);
  try {
    if (principal.kind !== 'agent' && !isPrivateMcpTool(privateToolName)) {
      return c.json(await personalCall(c, principal, privateToolName, args, 'legacy'));
    }
    if (isPrivateMcpTool(privateToolName)) {
      return c.json(await privateCall(c,principal,privateToolName,args,'legacy'));
    }
    return c.json(await employeeCall(c, principal as ResolvedGateway, toolName, args));
  } catch (err) {
    if (!(err instanceof McpAuthError)) return errorResponse(c, 500, 'internal', 'Unable to process tool request');
    if (err.code === 'insufficient_scope') setOAuthChallenge(c, err.scope, err.code);
    return errorResponse(c, err.status, err.code, err.message);
  }
});

// ─── exports used only for test composition ──────────────────────────────

export { READ_ONLY_TOOLS, WRITE_TOOLS };

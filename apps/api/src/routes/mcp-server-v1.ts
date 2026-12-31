import { runChargedTool } from '../lib/agent-daily-limit.js';
import { nativeMentionAgentToolScopes } from '../lib/native-mention-agent-contract.js';
import { isPostMessagesOnly, postingOnlyListedTool } from '../lib/agent-posting-only.js';
import { parseMcpToolProfile } from '../lib/mcp-tool-profiles.js';
import { humanCatalog } from '../lib/mcp-tools/human/catalog.js';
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
  type ResolvedMcpPrincipal,
  type McpHumanPrincipal,
  type GatewayEmployee,
} from '../lib/mcp-token.js';
import { APP_TOOL_NAMES } from '../lib/agent-tools.js';
import { workspaceHasApps } from '../lib/workspace-apps.js';
import { OWNER_LEFT_MESSAGE } from '../lib/agent-access-policy.js';
import { agentMcpCallAudit } from '@deft/db/schema';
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
import { errorResult, type RoomReads, type ToolContext, type ToolResult } from '../lib/mcp-tools/types.js';
import { roomToolRefusal } from '../lib/mcp-tools/room-writes.js';
import { loadRoomReads, READ_TOOL_PLACES, REQUEST_HEADER, ROOM_READ_NOTICE, WRITE_TOOL_PLACES } from '../lib/mcp-tools/room-reads.js';
import { guardStoppedRequestMcpCall } from '../lib/mcp-tools/stopped-request-guard.js';
import { PERSONAL_TOOL_REFUSAL, personalToolAllowed, withoutRefusedTools } from '../lib/mcp-tools/personal-access.js';
import { discoverPersonalInstalledTools, executePersonalInstalledTool } from '../lib/mcp-tools/installed-apps.js';
import {
  HUMAN_TOOLS,
  humanToolChallengeScope,
  humanToolHasRequiredScope,
  humanToolScopeError,
  type HumanToolContext,
} from '../lib/mcp-tools/human.js';
import { auditOAuth, metadataUrls } from '../lib/oauth-mcp.js';
import {
  consumeAgentDailyActionBudget,
  stoppedAgentRefusal,
  shouldConsumeAgentDailyActionBudget,
  isAgentToolDisabled,
} from '../lib/agent-tool-policy.js';
import { MODULE_MCP_WRITE_TOOLS } from '../lib/mcp-tools/modules.js';
import {
  humanModuleActor,
  moduleIdempotencyDigest,
} from '../lib/module-service.js';
import { getActiveAgentChannelRuntimeCorrelation } from '../lib/agent-channel.js';
import {
  MCP_OPEN_REQUEST_BYTES,
  MCP_REQUEST_BYTES,
  type McpRequestAdmission,
  McpRequestBodyError,
  McpRequestRefusedError,
  readMcpRequestJson,
} from '../lib/mcp-request-body.js';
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
const requestBodies = new WeakMap<Request, Promise<unknown>>();
function requestJson<T = unknown>(c: Context, maxBytes = MCP_REQUEST_BYTES, admission?: McpRequestAdmission): Promise<T> {
  let body = requestBodies.get(c.req.raw);
  if (!body) {
    body = readMcpRequestJson(c.req.raw, maxBytes, admission);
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

  const waitingForDelivery = result.structuredContent?.code === 'MESSAGE_DELIVERY_PENDING';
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
        waitingForDelivery
          ? 'No action was taken.'
          : 'This operation has no Deft-confirmed successful outcome. Do not claim success or retry the same tool with unchanged arguments.',
      ].join('\n\n'),
    }],
    structuredContent: {
      schema: 'deft.tool_outcome.v1',
      deft_status: 'failed',
      code: 'DEFT_TOOL_FAILED',
      message,
      retryable: waitingForDelivery,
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
async function agentEmployeeCatalog(
  resolved: ResolvedGateway,
  principal: Parameters<typeof privateMcpCatalog>[0],
) {
  const shown = (name: string, source: 'native' | 'external') => resolved.gateway_employees.every((employee) => (
    !isAgentToolDisabled(employee.disabled_tools, name, TOOL_ALIASES, { source })
    && (!isPostMessagesOnly(employee.disabled_tools) || postingOnlyListedTool(name))
    && (!employee.personal_agent || personalToolAllowed(name))
  ));
  // Without an App an employee can use, its tools have nothing to work on. A call to one still runs.
  const hasApps = await workspaceHasApps(resolved.org_id, { forEmployees: true });
  const catalog = sortedCatalog([
    ...tokenBoundAgentCatalog(toolSchemas, resolved).filter((tool) => shown(tool.name, 'native') && (hasApps || !APP_TOOL_NAMES.has(tool.name))),
    ...privateMcpCatalog(principal).filter((tool) => shown(tool.name, 'external')),
  ]);
  if (!resolved.gateway_employees.some((employee) => employee.personal_agent)) return catalog;
  return catalog.map((tool) => ({ ...tool, description: withoutRefusedTools(tool.description) }));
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

function humanIdempotencyAuditMetadata(params: {
  canonicalToolName: string;
  args: Record<string, unknown>;
  orgId: string;
  userId: string;
  role: HumanToolContext['role'];
  scopes: string[];
}): Record<string, unknown> {
  const key = params.args.idempotency_key;
  if (typeof key !== 'string') return { idempotency_key: null };
  if (!MODULE_MCP_WRITE_TOOLS[params.canonicalToolName]) {
    return { idempotency_key: key };
  }
  const actor = humanModuleActor({
    orgId: params.orgId,
    userId: params.userId,
    role: params.role,
    source: 'mcp',
    scopes: params.scopes,
  });
  return {
    idempotency_key: null,
    idempotency_digest: moduleIdempotencyDigest(actor, key),
  };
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
  if (status !== 429) return {};
  const seconds = 1;
  c.header('Retry-After', String(seconds));
  return { retry_after: seconds };
}

// Convenience typed JSON responder that also sets the status cleanly — Hono's
// c.json returns a Response so we short-circuit with it.
function errorResponse(c: Context, status: 400 | 401 | 403 | 404 | 429 | 500, code: string, message: string) {
  return c.json({ error: { code, message, ...credentialRetry(c, status) } }, status);
}

function jsonRpcErrorResponse(
  c: Context,
  id: JsonRpcId,
  code: number,
  message: string,
  status: 200 | 400 | 401 | 403 | 404 | 429 | 500,
  data?: Record<string, unknown>,
) {
  const error = data ? { code, message, data } : { code, message };
  return c.json({ jsonrpc: '2.0', id, error }, status);
}

function jsonRpcFailure(c: Context, id: JsonRpcId, method: string, err: unknown) {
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
  const msg = clientSafeErrorMessage(err, `mcp ${method}`);
  return jsonRpcErrorResponse(c, id, -32603, msg, 500);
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

  // Mcp-Method and Mcp-Name say nothing about the protocol: connection tools add them to the requests of older clients too.
  if (method === 'server/discover') return true;
  if (typeof bodyProtocolVersion === 'string') return true;
  return Boolean(
    headerProtocolVersion &&
      !(LEGACY_PROTOCOL_VERSIONS as readonly string[]).includes(headerProtocolVersion),
  );
}

function checkMethodHeader(c: Context, method: string): void {
  const headerMethod = c.req.header('Mcp-Method');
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
}

/** Of a tools/call: the tool named in the header is the one in the body. */
function checkNameHeader(c: Context, body: JsonRpcRequestBody): void {
  const headerName = c.req.header('Mcp-Name');
  if (!headerName) {
    throw new McpJsonRpcError(-32020, 'Header mismatch: missing Mcp-Name header', 400);
  }
  const decodedHeaderName = decodeMirroredHeader(headerName);
  if (decodedHeaderName === null) {
    throw new McpJsonRpcError(-32020, 'Header mismatch: malformed Mcp-Name header', 400);
  }
  const bodyName = isRecord(body.params) ? body.params.name : undefined;
  if (typeof bodyName !== 'string' || decodedHeaderName !== bodyName) {
    throw new McpJsonRpcError(
      -32020,
      `Header mismatch: Mcp-Name header value '${headerName}' does not match body value '${String(bodyName ?? '')}'`,
      400,
    );
  }
}

function validateRequestProtocolMetadata(
  c: Context,
  body: JsonRpcRequestBody,
  method: string,
): RequestProtocolMetadata {
  if (!hasModernEnvelopeClaim(c, method, body)) {
    // An older client needs no routing headers; those that came with its request must say what the request says.
    if (c.req.header('Mcp-Method')) checkMethodHeader(c, method);
    if (method === 'tools/call' && c.req.header('Mcp-Name')) checkNameHeader(c, body);
    return {
      era: 'legacy',
      protocolVersion: c.req.header('MCP-Protocol-Version'),
    };
  }

  const params = isRecord(body.params) ? body.params : undefined;
  const meta = params && isRecord(params._meta) ? params._meta : undefined;
  const bodyProtocolVersion = meta?.[PROTOCOL_VERSION_META_KEY];
  const headerProtocolVersion = c.req.header('MCP-Protocol-Version');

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
  checkMethodHeader(c, method);
  if (method === 'tools/call') checkNameHeader(c, body);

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
    client_info: metadata.clientInfo ?? null,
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

async function auditMcpCall(params: {
  ctx: ToolContext;
  toolName: string;
  success: boolean;
  error?: string | null;
  metadata?: Record<string, unknown>;
}) {
  try {
    await db.insert(agentMcpCallAudit).values({
      org_id: params.ctx.org_id,
      employee_id: params.ctx.employee_id,
      tool_name: params.toolName,
      success: params.success,
      error: params.error ?? null,
      metadata: params.metadata ?? null,
    });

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
  metadata?: Record<string, unknown>;
}) {
  try {
    for (const employee of params.resolved.gateway_employees) {
      await db.insert(agentMcpCallAudit).values({
        org_id: params.resolved.org_id,
        employee_id: employee.employee_id,
        tool_name: 'tools/list',
        success: true,
        error: null,
        metadata: params.metadata ?? null,
      });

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
    }
  } catch (err) {
    console.warn('[mcp-v1] auditMcpDiscovery failed:');
  }
}

/** App tools that change something; the App services own their approvals and budgets, so they are not in WRITE_TOOLS. */
const APP_WRITING_TOOLS: ReadonlySet<string> = new Set(['app_binding_invoke', 'app_action_batch_propose']);

// These handlers check their own request identity and return before any new write in replay-only mode.
const REPLAYABLE_WRITES = new Set([
  'memory_write', 'document_send', 'document_create', 'document_comment', 'document_edit', 'sheet_write_cells',
  'record_conversation_turn', 'record_decision', 'record_outcome', 'record_progress', 'record_reasoning_step',
  'record_action_attempt', 'request_external_decision', 'report_external_outcome',
]);

/** A personal agent alone with its owner: there is no conversation with others to mention. */
function readsForOwnerOnly(room: RoomReads): boolean {
  return room.personal !== undefined && room.audience.readerIds.every((id) => id === room.personal!.userId || id === room.personal!.ownerId);
}

// Private App reads have their own authority and audit, but an employee
// still needs permission to work on the request named by the caller.
async function dispatchPrivateRead(
  c: Context,
  principal: ResolvedMcpPrincipal,
  name: Parameters<typeof dispatchPrivateMcpTool>[1],
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const namedEventId = c.req.header(REQUEST_HEADER);
  if (principal.kind === 'agent') {
    const employee = resolveAuthenticatedEmployee(principal);
    if (employee.personal_agent && !personalToolAllowed(name)) return errorResult(PERSONAL_TOOL_REFUSAL);
    await guardStoppedRequestMcpCall({
      orgId: principal.org_id, employeeId: employee.employee_id,
      canonicalToolName: name, isWriteTool: false, args, namedEventId,
    });
  }
  return dispatchPrivateMcpTool(principal, name, args, c.req.raw.signal, namedEventId);
}

async function dispatchTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
  metadata: Record<string, unknown>,
): Promise<ToolResult> {
  const canonicalToolName = TOOL_ALIASES[toolName] ?? toolName;
  const handler: ToolHandler | undefined = ALL_TOOLS[canonicalToolName];
  if (isRuntimeWorkflowTool(canonicalToolName) && (!ctx.token_id || !runtimeWorkflowHasScopes(canonicalToolName, ctx.scopes ?? []))) {
    return { isError: true, content: [{ type: 'text', text: `Scoped employee credential required: ${RUNTIME_WORKFLOW_SCOPES[canonicalToolName].join(' and ')}` }] };
  }
  const auditMetadata =
    canonicalToolName === toolName
      ? metadata
      : { ...metadata, requested_tool_name: toolName, canonical_tool_name: canonicalToolName };

  if (!handler) {
    const result = { isError: true, content: [{ type: 'text', text: `Unknown tool: ${toolName}` }] } satisfies ToolResult;
    await auditMcpCall({ ctx, toolName, success: false, error: `Unknown tool: ${toolName}`, metadata: auditMetadata });
    return result;
  }

  if (ctx.personal_agent && !personalToolAllowed(canonicalToolName)) {
    await auditMcpCall({ ctx, toolName, success: false, error: PERSONAL_TOOL_REFUSAL, metadata: auditMetadata });
    return errorResult(PERSONAL_TOOL_REFUSAL);
  }

  // A message refused for length is refused before it uses a daily action.
  if ((canonicalToolName === 'message_post' || canonicalToolName === 'send_message') && isMessageTooLong(args.content)) {
    await auditMcpCall({ ctx, toolName, success: false, error: MESSAGE_TOO_LONG_ERROR, metadata: auditMetadata });
    return { isError: true, content: [{ type: 'text', text: MESSAGE_TOO_LONG_ERROR }] } satisfies ToolResult;
  }

  // Only a keyed retry can return a saved result for a stopped employee.
  // It still has to pass the same room and target checks as a new call.
  const stopped = WRITE_TOOLS[canonicalToolName] || APP_WRITING_TOOLS.has(canonicalToolName)
    ? await stoppedAgentRefusal(ctx.org_id, ctx.employee_id)
    : null;
  const refuseStopped = async (reason: string) => {
    await auditMcpCall({ ctx, toolName, success: false, error: reason, metadata: { ...auditMetadata, stopped: true } });
    return errorResult(reason);
  };
  if (stopped) {
    const mayReplay = MODULE_MCP_WRITE_TOOLS[canonicalToolName] || REPLAYABLE_WRITES.has(canonicalToolName);
    if (!mayReplay || typeof args.idempotency_key !== 'string' || !args.idempotency_key.trim()) return refuseStopped(stopped);
  }

  try {
    // While the agent works on a request, what it reads is held to everyone
    // who reads the answer (lib/mcp-tools/room-reads.ts).
    const place = READ_TOOL_PLACES[canonicalToolName] ?? WRITE_TOOL_PLACES[canonicalToolName];
    const room = place === 'work' ? undefined : await loadRoomReads(ctx);
    const refusal = await roomToolRefusal(canonicalToolName, args, { ...ctx, room });
    if (refusal) {
      await auditMcpCall({ ctx, toolName, success: false, error: refusal, metadata: { ...auditMetadata, room_readers_refused: true } });
      return errorResult(refusal);
    }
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
    if (stopped) {
      const replay = clientSafeToolResult(await handler(args, { ...ctx, room, replayOnly: stopped }), toolName);
      if (replay.isError) return refuseStopped(stopped);
      await auditMcpCall({ ctx, toolName, success: true, error: null, metadata: { ...auditMetadata, replayed: true } });
      return replay;
    }
    let charge;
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
      charge = budget;
    }
    const output = await runChargedTool(ctx.org_id, ctx.employee_id, charge, () => handler(args, { ...ctx, room }));
    const result = clientSafeToolResult(output, toolName);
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
      metadata: { ...auditMetadata, ...resultAuditMetadata },
    });
    // Keep the primary block machine-readable. Use identical wording for
    // empty, complete and filtered lookups, including a missing target.
    if (success && READ_TOOL_PLACES[canonicalToolName] && room && room.lookups !== 'all' && !readsForOwnerOnly(room) && (place === 'held' || place === 'members')) {
      return { ...result, content: [...result.content, { type: 'text', text: ROOM_READ_NOTICE }] };
    }
    return result;
  } catch (err) {
    if (stopped) return refuseStopped(stopped);
    // A database error's text (SQL, table names, bound values) never reaches the client.
    const msg = clientSafeErrorMessage(err, `mcp tool ${toolName}`);
    await auditMcpCall({ ctx, toolName, success: false, error: msg, metadata: auditMetadata });
    return { isError: true, content: [{ type: 'text', text: `Tool "${toolName}" threw: ${msg}` }] } satisfies ToolResult;
  }
}

function humanContext(c: Context, principal: McpHumanPrincipal): HumanToolContext {
  const { kind, ...identity } = principal;
  return {
    ...identity,
    principal_kind: kind,
    profile: parseMcpToolProfile(c.req.query('profile')),
    signal: c.req.raw.signal,
    // Private discovery needs the original, authenticated principal.
    private_tools: principal.role === 'guest' ? [] : privateMcpCatalog(principal),
  };
}

// This tool reports the management refusal as an MCP text error. Preserve
// the tool result on both transports while also reporting the HTTP conflict.
function ownerLeftConflict(tool: string, result: ToolResult) {
  return tool === 'agent_employee_update_state' && result.isError && result.content[0]?.text === OWNER_LEFT_MESSAGE;
}

async function dispatchHumanTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: HumanToolContext,
): Promise<ToolResult> {
  const canonicalToolName = TOOL_ALIASES[toolName] ?? toolName;
  const handler = HUMAN_TOOLS[canonicalToolName];
  if (!handler) {
    return executePersonalInstalledTool(canonicalToolName, args, ctx);
  }
  if (!humanToolHasRequiredScope(ctx.scopes, canonicalToolName)) {
    return { isError: true, content: [{ type: 'text', text: humanToolScopeError(canonicalToolName) ?? 'Missing MCP scope' }] };
  }
  try {
    return clientSafeToolResult(await handler(args, ctx), toolName);
  } catch (err) {
    // A database error's text (SQL, table names, bound values) never reaches the client.
    const msg = clientSafeErrorMessage(err, `mcp tool ${toolName}`);
    return { isError: true, content: [{ type: 'text', text: `Tool "${toolName}" threw: ${msg}` }] };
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
// Streamable HTTP transport probes: this stateless endpoint accepts JSON-RPC
// over POST only. Return spec-compliant 405 Method Not Allowed with Allow: POST
// for GET (2025 transport permits 405 when no GET SSE stream is offered; 2026
// transport removes the GET stream) and for DELETE (do not fabricate a 204
// teardown when there is no server-side session state).
mcpServerV1Routes.get('/', (c) => {
  c.header('Allow', 'POST');
  return c.json(
    {
      error: {
        code: 'method_not_allowed',
        message: 'Streamable HTTP GET stream is not offered on this stateless MCP endpoint; send JSON-RPC requests via POST with application/json.',
      },
    },
    405,
  );
});

mcpServerV1Routes.delete('/', (c) => {
  c.header('Allow', 'POST');
  return c.json(
    {
      error: {
        code: 'method_not_allowed',
        message: 'This stateless MCP endpoint does not manage server-side sessions to terminate via DELETE.',
      },
    },
    405,
  );
});

mcpServerV1Routes.post('/', async (c) => {
  const contentType = c.req.header('Content-Type') ?? '';
  if (!/^application\/json(?:\s*;|\s*$)/i.test(contentType)) {
    return c.json(
      { error: { code: 'unsupported_media_type', message: 'MCP POST requests require application/json' } },
      415,
    );
  }

  let body: JsonRpcRequestBody;
  try {
    body = await requestJson<JsonRpcRequestBody>(c, MCP_REQUEST_BYTES, {
      openBytes: MCP_OPEN_REQUEST_BYTES,
      // A large request needs a valid key before it is kept. This gives nobody
      // access: the method below checks the key again and works with that answer.
      async admitLarger() {
        const bearer = extractBearer(c.req.header('Authorization'));
        if (!bearer) throw new McpAuthError(401, 'unauthorized', 'Missing bearer token');
        await resolveMcpPrincipal(bearer, () => clientKey(c));
      },
    });
  } catch (error) {
    if (error instanceof McpRequestRefusedError) return jsonRpcFailure(c, null, 'request', error.reason);
    const limited = requestBodyLimitResponse(c, error);
    if (limited) return limited;
    return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
  }

  const id =
    typeof body.id === 'string' || typeof body.id === 'number' || body.id === null
      ? body.id
      : null;
  const method = body.method;
  if (body.jsonrpc !== '2.0' || !method || typeof method !== 'string') {
    return c.json({ jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request: missing method' } }, 400);
  }

  let requestMetadata: RequestProtocolMetadata;
  try {
    requestMetadata = validateRequestProtocolMetadata(c, body, method);
  } catch (err) {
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
      return jsonRpcFailure(c, id, method, err);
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
      if (principal.kind === 'human' || principal.kind === 'oauth') {
        const { available } = await humanCatalog(humanContext(c, principal));
        return {
          tools: sortedCatalog(available),
          ...(requestMetadata.era === 'modern'
            ? { ttlMs: 0, cacheScope: 'private' as const }
            : {}),
        };
      }
      const resolved = principal as ResolvedGateway;
      const catalog = await agentEmployeeCatalog(resolved, principal);
      await auditMcpDiscovery({
        resolved,
        metadata: {
          surface: 'jsonrpc',
          request_id: id,
          method: 'tools/list',
          ...requestAuditMetadata(requestMetadata),
        },
      });
      return {
        tools: catalog,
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
        throw new McpJsonRpcError(-32602, 'Invalid params: missing tools/call name');
      }
      if (params.arguments !== undefined && !isRecord(params.arguments)) {
        throw new McpJsonRpcError(-32602, 'Invalid params: tools/call arguments must be an object');
      }
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      const canonicalToolName = TOOL_ALIASES[toolName] ?? toolName;
      if (isPrivateMcpTool(canonicalToolName)) {
        return dispatchPrivateRead(c, principal, canonicalToolName, args);
      }
      if (principal.kind === 'human' || principal.kind === 'oauth') {
        if (principal.kind === 'oauth' && !humanToolHasRequiredScope(principal.scopes, canonicalToolName)) {
          const challengeScope = humanToolChallengeScope(canonicalToolName, principal.scopes);
          throw new McpAuthError(
            403,
            'insufficient_scope',
            humanToolScopeError(canonicalToolName) ?? 'Missing MCP scope',
            challengeScope,
          );
        }
        const ctx = humanContext(c, principal);
        let knownTool = Boolean(HUMAN_TOOLS[canonicalToolName]);
        if (!knownTool && requestMetadata.era === 'modern') {
          try {
            const installed = await discoverPersonalInstalledTools(ctx, Object.keys(HUMAN_TOOLS));
            knownTool = installed.some((tool) => tool.name === canonicalToolName);
          } catch {
            knownTool = false;
          }
          if (!knownTool) {
            await auditOAuth({
              orgId: principal.org_id,
              userId: principal.user_id,
              clientId: principal.client_id ?? `personal-token:${principal.token_id}`,
              event: 'mcp_tool_call',
              metadata: {
                tool_name: toolName,
                success: false,
                surface: 'jsonrpc',
                ...requestAuditMetadata(requestMetadata),
                principal_kind: principal.kind,
                token_id: principal.kind === 'human' ? principal.token_id : null,
                grant_id: principal.grant_id ?? null,
                target_id: null,
              },
            });
            throw new McpJsonRpcError(
              -32602,
              `Unknown tool: ${toolName}`,
              200,
              { name: toolName },
            );
          }
        }
        const result = await dispatchHumanTool(toolName, args, ctx);
        await auditOAuth({
          orgId: principal.org_id,
          userId: principal.user_id,
          clientId: principal.client_id ?? `personal-token:${principal.token_id}`,
          event: 'mcp_tool_call',
          metadata: {
            tool_name: toolName,
            success: !result.isError,
            surface: 'jsonrpc',
            ...requestAuditMetadata(requestMetadata),
            principal_kind: principal.kind,
            token_id: principal.kind === 'human' ? principal.token_id : null,
            grant_id: principal.grant_id ?? null,
            ...humanIdempotencyAuditMetadata({
              canonicalToolName,
              args,
              orgId: principal.org_id,
              userId: principal.user_id,
              role: principal.role,
              scopes: principal.scopes,
            }),
            target_id: typeof args.record_id === 'string'
              ? args.record_id
              : typeof args.task_id === 'string'
                ? args.task_id
                : typeof args.space_id === 'string'
                  ? args.space_id
                  : typeof args.project_id === 'string'
                    ? args.project_id
                    : null,
          },
        });
        if (ownerLeftConflict(canonicalToolName, result)) c.status(409);
        return result;
      }
      const resolved = principal as ResolvedGateway;
      const employee = resolveAuthenticatedEmployee(resolved);
      if (
        isAgentAppActionTool(canonicalToolName)
        && (!resolved.token_id || !agentAppToolHasRequiredScope(resolved.scopes ?? [], canonicalToolName))
      ) {
        const requiredScopes = agentAppToolRequiredScopes(canonicalToolName);
        const missingScope = requiredScopes.find((scope) => !(resolved.scopes ?? []).includes(scope));
        throw new McpAuthError(
          403,
          'insufficient_scope',
          resolved.token_id
            ? `Missing MCP scope: ${requiredScopes.join(' and ')}`
            : 'App tools require a first-class employee MCP token',
          missingScope ?? requiredScopes[0],
        );
      }
      const isModuleWrite = Boolean(MODULE_MCP_WRITE_TOOLS[canonicalToolName]);
      if ((!isModuleWrite || isPostMessagesOnly(employee.disabled_tools))
        && isAgentToolDisabled(employee.disabled_tools, toolName, TOOL_ALIASES)) {
        throw new McpAuthError(403, 'forbidden', `Tool '${toolName}' is disabled for this agent employee`);
      }
      const namedEventId = c.req.header(REQUEST_HEADER);
      const runtimeCorrelation = await getActiveAgentChannelRuntimeCorrelation(
        resolved.org_id,
        employee.employee_id,
        canonicalToolName === 'record_progress' && typeof args.task_id === 'string'
          ? args.task_id
          : undefined,
        canonicalToolName === 'record_progress' ? namedEventId : undefined,
      );
      const isWriteTool = Boolean(WRITE_TOOLS[canonicalToolName]) || APP_WRITING_TOOLS.has(canonicalToolName);
      const requestGuard = await guardStoppedRequestMcpCall({
        orgId: resolved.org_id,
        employeeId: employee.employee_id,
        canonicalToolName,
        isWriteTool,
        args,
        namedEventId,
        correlatedEventId: runtimeCorrelation?.channel_event_id,
        correlatedRuntimeRequestKey: runtimeCorrelation?.runtime_request_key,
      });
      const resolvedChannelEventId = requestGuard.channelEventId ?? runtimeCorrelation?.channel_event_id;
      const resolvedRuntimeRequestKey = requestGuard.explicitlyNamed
        ? requestGuard.runtimeRequestKey
        : (requestGuard.runtimeRequestKey
          ?? (runtimeCorrelation && resolvedChannelEventId === runtimeCorrelation.channel_event_id
            ? runtimeCorrelation.runtime_request_key
            : undefined));
      const boundArgs = { ...args, caller_employee_slug: employee.slug };
      const ctx: ToolContext = {
        org_id: resolved.org_id,
        employee_id: employee.employee_id,
        employee_slug: employee.slug,
        trust_level: employee.trust_level,
        personal_agent: employee.personal_agent,
        token_id: resolved.token_id,
        scopes: resolved.scopes ?? [],
        named_event_id: namedEventId,
        ...(resolvedChannelEventId ? { channel_event_id: resolvedChannelEventId } : {}),
        ...(requestGuard.inferred ? { channel_event_inferred: true } : {}),
        ...(resolvedRuntimeRequestKey ? { runtime_request_key: resolvedRuntimeRequestKey } : {}),
      };
      const knownTool = Boolean(ALL_TOOLS[canonicalToolName]);
      const result = await dispatchTool(toolName, boundArgs, ctx, {
        surface: 'jsonrpc',
        caller_employee_slug: employee.slug,
        request_id: id,
        ...requestAuditMetadata(requestMetadata),
      });
      if (requestMetadata.era === 'modern' && !knownTool) {
        throw new McpJsonRpcError(
          -32602,
          `Unknown tool: ${toolName}`,
          200,
          { name: toolName },
        );
      }
      return presentMcpToolResult(result, mcpResultProfileForPath(c.req.path));
    });
  }

  return jsonRpcErrorResponse(c, id, -32601, `Method not found: ${method}`, 404);
});

// Any other method, before the sign-in of the rest of the API would refuse it.
mcpServerV1Routes.all('/', (c) => {
  c.header('Allow', 'POST');
  return c.json({ error: { code: 'method_not_allowed', message: 'Send JSON-RPC requests to this MCP endpoint via POST with application/json.' } }, 405);
});

// ─── Legacy sub-path endpoints (kept for pre-JSON-RPC callers) ───────────

mcpServerV1Routes.post('/initialize', async (c) => {
  let requestBody: unknown;
  try {
    requestBody = await requestJson(c, MCP_OPEN_REQUEST_BYTES);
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

  if (principal.kind === 'human' || principal.kind === 'oauth') {
    const { available } = await humanCatalog(humanContext(c, principal));
    return c.json({ tools: sortedCatalog(available) });
  }

  const resolved = principal as ResolvedGateway;

  // Discovery describes capabilities; trust and approval policy is enforced
  // for the resolved caller at tools/call time. Conservative employees must
  // still be able to propose governed writes for human review.
  const catalog = await agentEmployeeCatalog(resolved, principal);

  await auditMcpDiscovery({
    resolved,
    metadata: { surface: 'legacy', method: 'tools/list' },
  });

  return c.json({ tools: catalog });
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
    if (limited) return limited;
    return errorResponse(c, 400, 'bad_request', 'Invalid JSON body');
  }
  const toolName = body?.name;
  const args = body?.arguments ?? {};
  if (!toolName || typeof toolName !== 'string') {
    return errorResponse(c, 400, 'bad_request', 'Missing tools/call.name');
  }

  const privateToolName = TOOL_ALIASES[toolName] ?? toolName;
  if (isPrivateMcpTool(privateToolName)) {
    try {
      return c.json(await dispatchPrivateRead(c, principal, privateToolName, args));
    } catch (error) {
      if (error instanceof McpAuthError) return errorResponse(c, error.status, error.code, error.message);
      throw error;
    }
  }

  if (principal.kind === 'human' || principal.kind === 'oauth') {
    const canonicalToolName = TOOL_ALIASES[toolName] ?? toolName;
    if (principal.kind === 'oauth' && !humanToolHasRequiredScope(principal.scopes, canonicalToolName)) {
      setOAuthChallenge(c, humanToolChallengeScope(canonicalToolName, principal.scopes), 'insufficient_scope');
      return errorResponse(
        c,
        403,
        'insufficient_scope',
        humanToolScopeError(canonicalToolName) ?? 'Missing MCP scope',
      );
    }
    const result = await dispatchHumanTool(toolName, args, humanContext(c, principal));
    await auditOAuth({
      orgId: principal.org_id,
      userId: principal.user_id,
      clientId: principal.client_id ?? `personal-token:${principal.token_id}`,
      event: 'mcp_tool_call',
      metadata: {
        tool_name: toolName,
        success: !result.isError,
        surface: 'legacy',
        principal_kind: principal.kind,
        token_id: principal.kind === 'human' ? principal.token_id : null,
        grant_id: principal.grant_id ?? null,
        ...humanIdempotencyAuditMetadata({
          canonicalToolName,
          args,
          orgId: principal.org_id,
          userId: principal.user_id,
          role: principal.role,
          scopes: principal.scopes,
        }),
        target_id: typeof args.record_id === 'string'
          ? args.record_id
          : typeof args.task_id === 'string'
            ? args.task_id
            : typeof args.space_id === 'string'
              ? args.space_id
              : typeof args.project_id === 'string'
                ? args.project_id
                : null,
      },
    });
    return c.json(result, ownerLeftConflict(canonicalToolName, result) ? 409 : 200);
  }

  // 3. Token-bound employee identity
  const resolved = principal as ResolvedGateway;
  let employee: GatewayEmployee;
  try {
    employee = resolveAuthenticatedEmployee(resolved);
  } catch (err) {
    if (err instanceof McpAuthError) {
      return errorResponse(c, err.status, err.code, err.message);
    }
    return errorResponse(c, 500, 'internal', 'Slug validation error');
  }
  const canonicalToolName = TOOL_ALIASES[toolName] ?? toolName;
  if (
    isAgentAppActionTool(canonicalToolName)
    && (!resolved.token_id || !agentAppToolHasRequiredScope(resolved.scopes ?? [], canonicalToolName))
  ) {
    const requiredScopes = agentAppToolRequiredScopes(canonicalToolName);
    const missingScope = requiredScopes.find((scope) => !(resolved.scopes ?? []).includes(scope));
    setOAuthChallenge(c, missingScope ?? requiredScopes[0], 'insufficient_scope');
    return errorResponse(
      c,
      403,
      'insufficient_scope',
      resolved.token_id
        ? `Missing MCP scope: ${requiredScopes.join(' and ')}`
        : 'App tools require a first-class employee MCP token',
    );
  }
  const isModuleWrite = Boolean(MODULE_MCP_WRITE_TOOLS[canonicalToolName]);
  if ((!isModuleWrite || isPostMessagesOnly(employee.disabled_tools))
    && isAgentToolDisabled(employee.disabled_tools, toolName, TOOL_ALIASES)) {
    return errorResponse(c, 403, 'forbidden', `Tool '${toolName}' is disabled for this agent employee`);
  }

  // 4. Tool dispatch — unknown tool => MCP-level error content (isError)
  const namedEventId = c.req.header(REQUEST_HEADER);
  const isWriteTool = Boolean(WRITE_TOOLS[canonicalToolName]) || APP_WRITING_TOOLS.has(canonicalToolName);
  let runtimeCorrelation: Awaited<ReturnType<typeof getActiveAgentChannelRuntimeCorrelation>>;
  let requestGuard: Awaited<ReturnType<typeof guardStoppedRequestMcpCall>>;
  try {
    runtimeCorrelation = await getActiveAgentChannelRuntimeCorrelation(
      resolved.org_id,
      employee.employee_id,
      canonicalToolName === 'record_progress' && typeof args.task_id === 'string'
        ? args.task_id
        : undefined,
      canonicalToolName === 'record_progress' ? namedEventId : undefined,
    );
    requestGuard = await guardStoppedRequestMcpCall({
      orgId: resolved.org_id,
      employeeId: employee.employee_id,
      canonicalToolName,
      isWriteTool,
      args,
      namedEventId,
      correlatedEventId: runtimeCorrelation?.channel_event_id,
      correlatedRuntimeRequestKey: runtimeCorrelation?.runtime_request_key,
    });
  } catch (error) {
    if (error instanceof McpAuthError) return errorResponse(c, error.status, error.code, error.message);
    throw error;
  }
  const resolvedChannelEventId = requestGuard.channelEventId ?? runtimeCorrelation?.channel_event_id;
  const resolvedRuntimeRequestKey = requestGuard.explicitlyNamed
    ? requestGuard.runtimeRequestKey
    : (requestGuard.runtimeRequestKey
      ?? (runtimeCorrelation && resolvedChannelEventId === runtimeCorrelation.channel_event_id
        ? runtimeCorrelation.runtime_request_key
        : undefined));
  const ctx: ToolContext = {
    org_id: resolved.org_id,
    employee_id: employee.employee_id,
    employee_slug: employee.slug,
    trust_level: employee.trust_level,
    personal_agent: employee.personal_agent,
    token_id: resolved.token_id,
    scopes: resolved.scopes ?? [],
    named_event_id: namedEventId,
    ...(resolvedChannelEventId ? { channel_event_id: resolvedChannelEventId } : {}),
    ...(requestGuard.inferred ? { channel_event_inferred: true } : {}),
    ...(resolvedRuntimeRequestKey ? { runtime_request_key: resolvedRuntimeRequestKey } : {}),
  };

  const result = await dispatchTool(toolName, { ...args, caller_employee_slug: employee.slug }, ctx, {
    surface: 'legacy',
    caller_employee_slug: employee.slug,
  });
  return c.json(presentMcpToolResult(result, mcpResultProfileForPath(c.req.path)));
});

// ─── exports used only for test composition ──────────────────────────────

export { READ_ONLY_TOOLS, WRITE_TOOLS };

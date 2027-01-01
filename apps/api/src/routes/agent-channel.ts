/**
 * Agent Channel API transport path v1, protocol contract v2.
 *
 * This is the live delivery plane for always-on BYOA runtimes. MCP remains the
 * tool plane; this route lets a runtime receive Deft workplace events, ack
 * them, post replies, and report status. Auth uses a channel-specific bearer
 * token so live delivery can be revoked independently of MCP tool access.
 */
import { Hono } from 'hono';
import { bodyLimit } from '../lib/request-body.js';
import type { Context } from 'hono';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { and, eq, getTableColumns, gt, inArray, isNotNull, ne, or, sql } from 'drizzle-orm';
import { db, type DbTransaction } from '../lib/db.js';
import { closeExpiredRequests } from '../lib/agent-work-lease.js';
import { logId } from '../lib/log-metadata.js';
import { employeeNotPostingOnlyCondition } from '../lib/agent-posting-only.js';
import {
  agentActions,
  agentChannelConnections,
  agentChannelDeliveryAttempts,
  agentChannelEvents,
  agentChannelTokens,
  agentEmployees,
  messages,
  projects,
  taskComments,
  tasks,
} from '@deft/db/schema';
import { documentCommentReplies } from '@deft/db/documents';
import { jsonToText, markdownToJson } from '@deft/doc-schema';
import {
  extractBearer,
  McpAuthError,
} from '../lib/mcp-token.js';
import {
  AGENT_CHANNEL_PROTOCOL_VERSION,
  AGENT_CHANNEL_CAPABILITIES,
  AGENT_CHANNEL_AUTONOMOUS_REQUIRED_RUNTIME_CAPABILITIES,
  AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES,
  AGENT_CHANNEL_DEFAULT_LEASE_MS,
  DEFT_BUILD_COMMIT,
  DEFT_RELEASE_VERSION,
  DEFT_SCHEMA_HEAD,
  findIdlePoll,
  getAgentChannelPrincipal,
  hasActiveAgentChannelClaim,
  listPendingChannelEvents,
  renewAgentChannelEventLease,
  resolveAgentChannelBearer,
  touchAgentChannelConnection as touchConnection,
  updateAgentChannelCursor,
  type AgentChannelPrincipal,
  type AgentChannelAdapterMode,
  type RefusedKeyRows,
} from '../lib/agent-channel.js';
import { emitTaskAgentProgress } from '../socket.js';
import { executeSendMessage, executeTaskUpdate, verifyParentMessageMatches } from '../lib/mcp-tools/writes.js';
import { employeeCanAccessSpace } from '../lib/mcp-tools/employee-space-access.js';
import { employeeCanAccessProject } from '../lib/mcp-tools/employee-project-access.js';
import { visibleTaskSql } from '../lib/task-visibility.js';
import {
  verifyDocumentCommentReplyAnchor,
  type DocumentCommentAnchorPosition,
} from '../lib/agent-document-comment-dispatch.js';
import { CommentRefusal, replyToComment } from '../lib/document-comments.js';
import { threadRootId } from '../lib/thread-root.js';
import { getActiveAgentToolPolicy, isAgentToolDisabled, stoppedAgentMessage } from '../lib/agent-tool-policy.js';
import { chargeEmployeeChatPostOncePerAttempt, checkEmployeeChatPost } from '../lib/employee-chat-post-guard.js';
import { agentMayActOnEventSql, ASKER_LOST_ACCESS_REASON, currentEmployeeMessageAuthoritySql } from '../lib/agent-channel-authority.js';
import { loadAgentEventConversation, loadAgentEventDecision, loadDecisionReplyPlace } from '../lib/agent-channel-conversation.js';
import { everyKeyReadsDocuments } from '../lib/agent-document-access.js';
import {
  PERSONAL_PROGRAM_CAPABILITY,
  activeChannelKey,
  channelWorkerId,
  checkHeldQueue,
  checkProgramQueue,
  isPersonalProgram,
  earlierProgramIsAnswering,
  lockProgram,
  olderBridge,
  olderBridgeRunning,
  warnAboutOlderBridge,
  STILL_RUNNING_MS,
  personalProgramOf,
  programPolls,
  takeOverFromEarlierProgram,
} from '../lib/agent-personal-program.js';
import { buildAgentChannelLifecyclePatch } from '../lib/agent-channel-lifecycle.js';
import { reconcileAgentChannelRuntimeAttempt } from '../lib/agent-channel-reconciliation.js';
import { atDailyLimit, returnDailyAction } from '../lib/agent-daily-limit.js';
import { refreshDeliveryLine, refreshDeliveryLines, RUNNING_MS } from '../lib/agent-delivery-line.js';

export const agentChannelRoutes = new Hono();
agentChannelRoutes.use('*', bodyLimit({
  maxSize: 1024 * 1024,
  onError: (c) => c.json({ error: 'Request body is too large', code: 'VALIDATION_ERROR' }, 413),
}));

const responseAuthority = new WeakMap<Context, { principal: AgentChannelPrincipal; eventIds: string[]; list?: boolean }>();
// `/reply` responses whose `result` may hold a posted message (a fresh reply,
// a stored replay, a recovered certification reply, a failed-attempt echo).
const replyResponseAuthority = new WeakMap<Context, AgentChannelPrincipal>();
// Replays and reconciliation can await several durable lookups after entry. Check
// the pinned canonical IDs again before returning any cached private result.
agentChannelRoutes.use('*', async (c, next) => {
  await next();
  const replyPrincipal = replyResponseAuthority.get(c);
  if (replyPrincipal) await finalizeReplyResponse(c, replyPrincipal);
  else await recheckEventAuthority(c);
});

/**
 * The last step of every `/reply` response (fresh reply, stored replay,
 * duplicate, failed-attempt echo, recovered certification reply). ONE
 * statement reads, from one snapshot, whether the event is still readable by
 * this employee (its source message included) and, for a chat reply, the
 * reply message's current text when it is undeleted and readable. That read
 * alone decides the body: an unreadable event gives 404 (or no reply body on
 * an error response), a deleted or unreadable reply gives its ids only.
 * Two separate checks would always leave a gap for one of the two deletes.
 */
async function finalizeReplyResponse(c: Context, principal: AgentChannelPrincipal) {
  const eventIds = responseAuthority.get(c)?.eventIds ?? [];
  const isJson = c.res.headers.get('content-type')?.includes('application/json') ?? false;
  const body = isJson
    ? await c.res.clone().json().catch(() => null) as Record<string, unknown> | null
    : null;
  const hasResult = Boolean(body && typeof body === 'object' && 'result' in body);
  const replyTarget = body && typeof body === 'object'
    ? (body.reply_target ?? body.transport_target ?? null)
    : null;
  const isChatReplyResult = replyTarget !== 'task_comment'
    && replyTarget !== 'document_comment_reply'
    && replyTarget !== 'notification_ack';
  const replyId = hasResult && isChatReplyResult ? replyMessageId(body!.result) : null;
  if (eventIds.length === 0) {
    if (hasResult) c.res = c.json({ ...body, result: replyIdsOnly(body!.result) }, c.res.status as 200);
    return;
  }
  const rows = await db.execute(sql`
    SELECT final_event.id AS event_id, final_reply.id AS reply_id, final_reply.content AS reply_content
    FROM agent_channel_events final_event
    LEFT JOIN messages final_reply
      ON ${replyId ? sql`final_reply.id = ${replyId}
        AND final_reply.org_id = ${principal.org_id}
        AND final_reply.is_deleted = false
        AND ${currentEmployeeMessageAuthoritySql(sql`${principal.org_id}`, sql`${principal.employee_id}`, sql`final_reply.id`)}` : sql`false`}
    WHERE final_event.id IN (${sql.join(eventIds.map((id) => sql`${id}`), sql`, `)})
      AND final_event.org_id = ${principal.org_id}
      AND final_event.agent_employee_id = ${principal.employee_id}
      AND ${agentMayActOnEventSql(sql`final_event.id`)}
  `);
  const found = (rows.rows ?? []) as Array<{ event_id: string; reply_id: string | null; reply_content: string | null }>;
  const eventReadable = eventIds.every((id) => found.some((row) => row.event_id === id));
  if (!eventReadable) {
    if (c.res.status < 400) c.res = errorResponse(c, 404, 'NOT_FOUND', 'Channel event not found');
    else if (hasResult) c.res = c.json({ ...body, result: replyIdsOnly(body!.result) }, c.res.status as 500);
    return;
  }
  if (!replyId) return;
  const reply = found.find((row) => row.reply_id === replyId);
  const result = reply
    ? { ...(body!.result as Record<string, unknown>), content: reply.reply_content }
    : replyIdsOnly(body!.result);
  c.res = c.json({ ...body, result }, c.res.status as 200);
}

async function recheckEventAuthority(c: Context) {
  const authority = responseAuthority.get(c);
  if (!authority || c.res.status >= 400 || authority.eventIds.length === 0) return;
  const rows = await db.select({ id: agentChannelEvents.id }).from(agentChannelEvents).where(and(
    inArray(agentChannelEvents.id, authority.eventIds),
    eq(agentChannelEvents.org_id, authority.principal.org_id),
    eq(agentChannelEvents.agent_employee_id, authority.principal.employee_id),
    agentMayActOnEventSql(agentChannelEvents.id),
  ));
  const allowed = new Set(rows.map((row) => row.id));
  if (authority.eventIds.every((id) => allowed.has(id))) return;
  if (authority.list) {
    const body = await c.res.json();
    const events = body.events.filter((event: { id: string }) => allowed.has(event.id));
    c.res = c.json({ ...body, events, cursor: events.at(-1)?.id ?? null });
  } else {
    c.res = errorResponse(c, 404, 'NOT_FOUND', 'Channel event not found');
  }
}

function channelContract() {
  return {
    protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION,
    server_release: DEFT_RELEASE_VERSION,
    server_commit: DEFT_BUILD_COMMIT,
    schema_head: DEFT_SCHEMA_HEAD,
    capabilities: [...AGENT_CHANNEL_CAPABILITIES],
    required_runtime_capabilities: [...AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES],
    adapter_modes: {
      supervised_runtime: {
        required_runtime_capabilities: [...AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES],
        delivery_acknowledgement: 'lease_bound',
      },
      autonomous_platform: {
        required_runtime_capabilities: [...AGENT_CHANNEL_AUTONOMOUS_REQUIRED_RUNTIME_CAPABILITIES],
        delivery_acknowledgement: 'transport_acceptance',
      },
    },
  };
}

/**
 * Task progress goes to every org socket as a neutral update: ids, position
 * and state, never the runtime's own text. Readers of the task get that text
 * from the audience-checked task read (GET /api/tasks/:id agent_progress).
 */
function emitTaskProgress(event: typeof agentChannelEvents.$inferSelect, employeeId: string, status: string) {
  if (event.source_kind !== 'task' || !event.source_id) return;
  const normalized = status === 'running' || status === 'working' || status === 'typing'
    ? 'started'
    : status;
  try {
    emitTaskAgentProgress(event.org_id, {
      task_id: event.source_id,
      agent_employee_id: employeeId,
      step_index: 0,
      total_steps: 1,
      step_description: 'Agent employee activity updated',
      status: normalized,
    });
  } catch (error) {
    console.warn('[agent-channel] task progress broadcast failed');
  }
}

const ackSchema = z.object({
  event_id: z.string().min(1),
  state: z.enum([
    'received',
    'completed',
    'needs_human',
    'blocked',
    'failed',
    'cancelled',
    'work_completed_handoff_uncertain',
  ]).default('received'),
  claim_token: z.string().min(1),
  lease_ms: z.number().int().positive().optional(),
  runtime_session_key: z.string().min(1).optional(),
  runtime_request_key: z.string().min(1).max(300).optional(),
  runtime_response_id: z.string().min(1).max(300).optional(),
  detail: z.string().max(2000).optional(),
  error: z.string().max(4000).optional(),
  caller_employee_slug: z.string().optional(),
});

const acceptSchema = z.object({
  event_id: z.string().min(1),
  // Omission is recovery-only. An already accepted event can be rehydrated
  // after an adapter restart; a live delivery still requires its lease claim.
  claim_token: z.string().min(1).optional(),
  recovery_capability: z.literal('accepted_event_terminal_reconciliation_v1').optional(),
  caller_employee_slug: z.string().optional(),
}).strict();

const replySchema = z.object({
  event_id: z.string().min(1),
  content: z.string().min(1).max(16000),
  thread_id: z.string().nullable().optional(),
  idempotency_key: z.string().min(1).max(300).optional(),
  claim_token: z.string().min(1).optional(),
  adapter_mode: z.literal('autonomous_platform').optional(),
  outcome: z.enum(['completed', 'needs_human', 'blocked', 'failed', 'cancelled']).default('completed'),
  summary: z.string().max(2000).optional(),
  runtime_session_key: z.string().min(1).optional(),
  runtime_request_key: z.string().min(1).max(300).optional(),
  runtime_response_id: z.string().min(1).max(300).optional(),
  caller_employee_slug: z.string().optional(),
});

const reconcileSchema = z.object({
  event_id: z.string().min(1),
  claim_token: z.string().min(1),
  runtime_request_key: z.string().min(1).max(300),
  caller_employee_slug: z.string().optional(),
});

const programState = z.enum(['ready', 'signed_out', 'not_installed']);
const statusSchema = z.object({
  program_state: programState.optional(),
  state: z.enum(['idle', 'typing', 'working', 'approval_pending', 'degraded', 'incompatible', 'error', 'offline']),
  event_id: z.string().optional(),
  claim_token: z.string().min(1).optional(),
  lease_ms: z.number().int().positive().optional(),
  detail: z.string().max(2000).optional(),
  worker_id: z.string().min(1).max(200).optional(),
  attestation: z.object({
    schema: z.literal('deft.hermes.runtime_attestation.v1'),
    ready: z.boolean(),
    checked_at: z.string().datetime(),
    hermes_version: z.string().max(64).nullable().optional(),
    configured_model: z.string().max(200).nullable().optional(),
    available_models: z.array(z.string().max(200)).max(20).optional(),
    responses_api: z.boolean().optional(),
    skills_api: z.boolean().optional(),
    enabled_toolsets: z.array(z.string().max(64)).max(50).optional(),
    error_code: z.string().max(100).optional(),
  }).strict().optional(),
  caller_employee_slug: z.string().optional(),
}).strict();

/** The chat message a reply result holds text from, if any. */
function replyMessageId(stored: unknown): string | null {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return null;
  const reply = stored as Record<string, unknown>;
  if (!('content' in reply)) return null;
  return typeof reply.message_id === 'string'
    ? reply.message_id
    : typeof reply.id === 'string' && typeof reply.space_id === 'string' ? reply.id : null;
}

/** A reply result reduced to its ids: no message, comment or other text. */
function replyIdsOnly(stored: unknown): unknown {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return stored ?? null;
  const reply = stored as Record<string, unknown>;
  const kept: Record<string, unknown> = { content: null, deleted: true };
  for (const key of ['id', 'message_id', 'comment_id', 'reply_id', 'document_id', 'task_id', 'space_id', 'parent_id', 'user_id', 'created_at']) {
    if (key in reply) kept[key] = reply[key];
  }
  return kept;
}

function errorResponse(c: Context, status: 400 | 401 | 403 | 404 | 409 | 426 | 500, code: string, message: string) {
  // A stop between authentication and the final write has the same wire code as a stop at authentication.
  if (code === 'EMPLOYEE_UNHEALTHY') return c.json({ error: message, code: 'AGENT_UNHEALTHY' }, 403);
  return c.json({ error: message, code }, status);
}

function programChanged(c: Context, workerId: unknown) {
  if (!workerId) return errorResponse(c, 409, 'AGENT_ACCESS_CHANGED', 'Access to this agent changed in Deft.');
  return c.json({
    error: 'This agent was started somewhere else.', code: 'AGENT_STARTED_ELSEWHERE', worker_id: workerId,
  }, 409);
}

function channelCompatibility(c: Context): {
  adapterVersion: string;
  capabilities: string[];
  adapterMode: AgentChannelAdapterMode;
} | Response {
  const protocolVersion = c.req.query('protocol_version')?.trim() ?? '';
  const adapterVersion = c.req.query('adapter_version')?.trim() ?? '';
  const capabilities = (c.req.query('capabilities') ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  const adapterMode: AgentChannelAdapterMode = capabilities.includes('autonomous_platform_adapter_v1')
    ? 'autonomous_platform'
    : 'supervised_runtime';
  const requiredCapabilities = adapterMode === 'autonomous_platform'
    ? AGENT_CHANNEL_AUTONOMOUS_REQUIRED_RUNTIME_CAPABILITIES
    : AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES;
  const missingCapabilities = requiredCapabilities
    .filter((capability) => !capabilities.includes(capability));

  if (protocolVersion !== AGENT_CHANNEL_PROTOCOL_VERSION || !adapterVersion || missingCapabilities.length > 0) {
    return c.json({
      error: [
        `Agent Channel runtime is incompatible with ${AGENT_CHANNEL_PROTOCOL_VERSION}.`,
        protocolVersion ? `Runtime requested ${protocolVersion}.` : 'Runtime did not declare a protocol version.',
        adapterVersion ? null : 'Runtime did not declare an adapter version.',
        missingCapabilities.length > 0 ? `Missing capabilities: ${missingCapabilities.join(', ')}.` : null,
        `Install the Hermes integration bundle for Deft ${DEFT_RELEASE_VERSION}.`,
      ].filter(Boolean).join(' '),
      code: 'INCOMPATIBLE_CHANNEL',
      protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION,
      server_release: DEFT_RELEASE_VERSION,
      server_commit: DEFT_BUILD_COMMIT,
      schema_head: DEFT_SCHEMA_HEAD,
      capabilities: [...AGENT_CHANNEL_CAPABILITIES],
      required_runtime_capabilities: [...AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES],
      adapter_modes: channelContract().adapter_modes,
    }, 426);
  }

  return { adapterVersion, capabilities, adapterMode };
}

async function resolveChannelPrincipal(
  c: Context,
  callerSlug?: string | null,
  onUnhealthy?: Parameters<typeof resolveAgentChannelBearer>[1],
  refused?: RefusedKeyRows,
): Promise<AgentChannelPrincipal | Response> {
  const bearer = extractBearer(c.req.header('Authorization'));
  if (!bearer) {
    return errorResponse(c, 401, 'UNAUTHORIZED', 'Missing bearer token');
  }

  try {
    const resolved = await resolveAgentChannelBearer(bearer, onUnhealthy, refused);
    if (callerSlug && resolved.employee_slug !== callerSlug) {
      return errorResponse(c, 403, 'FORBIDDEN', `Declared caller_employee_slug "${callerSlug}" is not registered for this channel token`);
    }
    const principal = await getAgentChannelPrincipal(resolved.employee_id, resolved.org_id);
    if (!principal) {
      return errorResponse(c, 403, 'AGENT_PAUSED', 'This agent is paused in Deft.');
    }
    return { ...principal, channel_token_id: resolved.channel_token_id };
  } catch (err) {
    if (err instanceof McpAuthError) {
      return errorResponse(c, err.status as 401 | 403 | 400, err.code.toUpperCase(), err.message);
    }
    console.error('[agent-channel] auth error:');
    return errorResponse(c, 500, 'INTERNAL_ERROR', 'Agent channel auth failed');
  }
}

async function keyStillActive(tx: DbTransaction, principal: AgentChannelPrincipal) {
  if (!principal.channel_token_id) return true;
  const [current] = await tx.select({ id: agentChannelTokens.id }).from(agentChannelTokens).where(activeChannelKey(principal));
  return !!current;
}

function isResponse<T>(value: T | Response): value is Response {
  return value instanceof Response;
}

async function getEventForPrincipal(eventId: string, principal: AgentChannelPrincipal, context?: Context) {
  const [event] = await db
    .select({
      ...getTableColumns(agentChannelEvents),
      server_time_ms: sql<number>`(extract(epoch from clock_timestamp()) * 1000)::float8`,
    })
    .from(agentChannelEvents)
    .where(
      and(
        eq(agentChannelEvents.id, eventId),
        eq(agentChannelEvents.org_id, principal.org_id),
        eq(agentChannelEvents.agent_employee_id, principal.employee_id),
        agentMayActOnEventSql(agentChannelEvents.id),
      ),
    )
    .limit(1);
  if (event && context) responseAuthority.set(context, { principal, eventIds: [event.id] });
  return event ?? null;
}

async function hasAutonomousPlatformConnection(principal: AgentChannelPrincipal, requiredCapability?: string) {
  const [connection] = await db
    .select({ status: agentChannelConnections.status, metadata: agentChannelConnections.metadata })
    .from(agentChannelConnections)
    .where(and(
      eq(agentChannelConnections.org_id, principal.org_id),
      eq(agentChannelConnections.agent_employee_id, principal.employee_id),
    ))
    .limit(1);
  const metadata = (connection?.metadata ?? {}) as Record<string, unknown>;
  const capabilities = Array.isArray(metadata.runtime_capabilities)
    ? metadata.runtime_capabilities.filter((value): value is string => typeof value === 'string')
    : [];
  return connection?.status === 'connected'
    && metadata.adapter_mode === 'autonomous_platform'
    && capabilities.includes('autonomous_platform_adapter_v1')
    && (!requiredCapability || capabilities.includes(requiredCapability));
}

async function startRuntimeAttempt(params: {
  event: typeof agentChannelEvents.$inferSelect;
  principal: AgentChannelPrincipal;
  runtimeRequestKey: string;
  runtimeSessionKey?: string | null;
}) {
  return db.transaction(async (tx) => {
    await tx.update(agentChannelDeliveryAttempts)
      .set({
        status: 'abandoned',
        error: 'Owning Agent Channel lease is no longer active',
        updated_at: new Date(),
      })
      .where(and(
        eq(agentChannelDeliveryAttempts.org_id, params.principal.org_id),
        eq(agentChannelDeliveryAttempts.agent_employee_id, params.principal.employee_id),
        eq(agentChannelDeliveryAttempts.direction, 'outbound_runtime'),
        eq(agentChannelDeliveryAttempts.status, 'started'),
        sql`(
          (
            ${agentChannelDeliveryAttempts.event_id} = ${params.event.id}
            AND ${agentChannelDeliveryAttempts.idempotency_key} IS DISTINCT FROM ${params.runtimeRequestKey}
          )
          OR NOT EXISTS (
            SELECT 1 FROM agent_channel_events active_event
            WHERE active_event.id = ${agentChannelDeliveryAttempts.event_id}
              AND active_event.org_id = ${params.principal.org_id}
              AND active_event.agent_employee_id = ${params.principal.employee_id}
              AND active_event.lease_expires_at > now()
              -- Closed because the person who asked lost access: this new run
              -- shows that the runtime has left it.
              AND NOT (active_event.status = 'cancelled' AND active_event.error IS NOT DISTINCT FROM ${ASKER_LOST_ACCESS_REASON})
          )
        )`,
      ));

    await tx.insert(agentChannelDeliveryAttempts)
      .values({
        org_id: params.principal.org_id,
        agent_employee_id: params.principal.employee_id,
        event_id: params.event.id,
        direction: 'outbound_runtime',
        idempotency_key: params.runtimeRequestKey,
        status: 'started',
        request_json: {
          event_id: params.event.id,
          delivery_count: params.event.delivery_count,
          runtime_session_key: params.runtimeSessionKey ?? null,
        },
      })
      .onConflictDoNothing();

    const [attempt] = await tx.select({ event_id: agentChannelDeliveryAttempts.event_id })
      .from(agentChannelDeliveryAttempts)
      .where(and(
        eq(agentChannelDeliveryAttempts.org_id, params.principal.org_id),
        eq(agentChannelDeliveryAttempts.agent_employee_id, params.principal.employee_id),
        eq(agentChannelDeliveryAttempts.idempotency_key, params.runtimeRequestKey),
      ))
      .limit(1);
    return attempt?.event_id === params.event.id;
  });
}

async function settleRuntimeAttempt(writer: DbTransaction | typeof db, params: {
  event: typeof agentChannelEvents.$inferSelect;
  principal: AgentChannelPrincipal;
  runtimeRequestKey?: string | null;
  status: string;
  runtimeResponseId?: string | null;
  reconciliation?: unknown;
  error?: string | null;
}) {
  if (!params.runtimeRequestKey) return;
  await writer.update(agentChannelDeliveryAttempts)
    .set({
      status: params.status,
      response_json: {
        runtime_response_id: params.runtimeResponseId ?? null,
        reconciliation: params.reconciliation ?? null,
      },
      error: params.error ?? null,
      updated_at: new Date(),
    })
    .where(and(
      eq(agentChannelDeliveryAttempts.org_id, params.principal.org_id),
      eq(agentChannelDeliveryAttempts.agent_employee_id, params.principal.employee_id),
      eq(agentChannelDeliveryAttempts.event_id, params.event.id),
      agentMayActOnEventSql(sql`${params.event.id}`),
      eq(agentChannelDeliveryAttempts.direction, 'outbound_runtime'),
      eq(agentChannelDeliveryAttempts.idempotency_key, params.runtimeRequestKey),
    ));
}

async function closeFallbackWorkForEvent(writer: DbTransaction | typeof db, params: {
  event: typeof agentChannelEvents.$inferSelect;
  principal: AgentChannelPrincipal;
  runtimeSessionKey?: string | null;
  detail?: string | null;
  outcome?: 'completed' | 'needs_human' | 'blocked' | 'failed' | 'cancelled' | 'work_completed_handoff_uncertain' | null;
  channelState?: 'acknowledged' | 'completed';
  transportReply?: 'sent' | null;
}) {
  const payload = (params.event.payload ?? {}) as Record<string, unknown>;
  const actionId = typeof payload.pending_action_id === 'string' ? payload.pending_action_id : null;
  if (!actionId) return;
  const now = new Date();
  await writer
    .update(agentActions)
    .set({
      approval_status: 'approved',
      approved_at: now,
      executed_at: now,
      result: {
        channel_event_id: params.event.id,
        channel_state: params.channelState ?? 'completed',
        work_outcome: params.outcome === undefined ? 'completed' : params.outcome,
        ...(params.transportReply ? { transport_reply: params.transportReply } : {}),
        runtime_session_key: params.runtimeSessionKey ?? null,
        detail: params.detail ?? null,
      },
      error: null,
      updated_at: now,
    })
    .where(and(
      eq(agentActions.id, actionId),
      eq(agentActions.org_id, params.principal.org_id),
      eq(agentActions.agent_employee_id, params.principal.employee_id),
      eq(agentActions.approval_status, 'pending'),
      agentMayActOnEventSql(sql`${params.event.id}`),
    ));
}

async function completeAutonomousReplyTransport(params: {
  event: typeof agentChannelEvents.$inferSelect;
  principal: AgentChannelPrincipal;
  runtimeSessionKey?: string | null;
  detail?: string | null;
  outcome?: null;
  channelState?: 'acknowledged';
  transportReply?: 'sent';
}) {
  const lifecyclePatch = buildAgentChannelLifecyclePatch(params.event, 'completed');
  if (Object.keys(lifecyclePatch).length > 0) {
    await db
      .update(agentChannelEvents)
      .set({ ...lifecyclePatch, claim_token: null, claim_owner: null, claimed_at: null, lease_expires_at: null })
      .where(and(
        eq(agentChannelEvents.id, params.event.id),
        agentMayActOnEventSql(agentChannelEvents.id),
        eq(agentChannelEvents.org_id, params.principal.org_id),
        eq(agentChannelEvents.agent_employee_id, params.principal.employee_id),
        sql`${agentChannelEvents.status} NOT IN ('completed', 'failed', 'cancelled')`,
      ));
  }
  await updateAgentChannelCursor({ principal: params.principal, lastAckedEventId: params.event.id });
  await closeFallbackWorkForEvent(db, {
    ...params,
    channelState: 'completed',
    transportReply: 'sent',
  });
  await sayWhereItStands(params.event.id);
}

/** The line under the question says what is true after this call. What the program did stands either way. */
async function recordConnection(...args: Parameters<typeof touchConnection>) {
  const [principal, opts] = args;
  const [prior] = await (opts?.executor ?? db).select({ live: sql<boolean>`status IN ('connected','degraded')
    AND last_seen_at > now() - ${RUNNING_MS} * interval '1 millisecond'` }).from(agentChannelConnections)
    .where(and(eq(agentChannelConnections.org_id, principal.org_id), eq(agentChannelConnections.agent_employee_id, principal.employee_id)));
  const connection = await touchConnection(...args);
  const changed = connection && Boolean(prior?.live) !== (opts?.status !== 'disconnected' && opts?.status !== 'incompatible');
  // Line readers use a separate connection. They must see the committed status and leases.
  const refresh = async () => {
    if (changed) await refreshDeliveryLines(principal.org_id, principal.employee_id);
  };
  return { connection, refresh };
}

async function touchAgentChannelConnection(...args: Parameters<typeof touchConnection>) {
  const { connection, refresh } = await recordConnection(...args);
  await refresh();
  return connection;
}

async function sayWhereItStands(eventId: string): Promise<void> {
  await refreshDeliveryLine(eventId).catch(() => console.warn('[agent-channel] could not bring the line under a question up to date'));
}

agentChannelRoutes.get('/contract', (c) => c.json(channelContract()));

agentChannelRoutes.get('/connect', async (c) => {
  const principal = await resolveChannelPrincipal(c, c.req.query('caller_employee_slug'));
  if (isResponse(principal)) return principal;
  const requestedWorker = c.req.query('worker_id')?.trim() ?? '';
  const workerId = channelWorkerId(requestedWorker);
  if (!workerId || requestedWorker.length > 200) {
    return errorResponse(c, 400, 'VALIDATION_ERROR', 'worker_id is required and must be at most 200 characters');
  }
  const compatibility = channelCompatibility(c);
  if (isResponse(compatibility)) {
    await touchAgentChannelConnection(principal, {
      status: 'incompatible',
      workerId,
      lastError: 'Runtime protocol or capabilities are incompatible with this Deft release.',
      metadata: {
        adapter_version: c.req.query('adapter_version')?.trim() ?? null,
        runtime_capabilities: (c.req.query('capabilities') ?? '').split(',').filter(Boolean),
        compatibility_error: 'INCOMPATIBLE_CHANNEL',
      },
    });
    return compatibility;
  }

  const personal = compatibility.capabilities.includes(PERSONAL_PROGRAM_CAPABILITY);
  const state = programState.optional().safeParse(c.req.query('program_state'));
  if (!state.success) return errorResponse(c, 400, 'VALIDATION_ERROR', 'Unknown program state.');
  const start = await db.transaction(async (tx) => {
    await lockProgram(tx, principal);
    // A setup code may have changed while this request waited to start.
    if (!await keyStillActive(tx, principal)) return null;
    if (olderBridge(compatibility.adapterVersion, compatibility.capabilities) && await warnAboutOlderBridge(tx, principal)) {
      return errorResponse(c, 409, 'AGENT_STARTED_ELSEWHERE', 'Close this older program. A new one is running.');
    }
    const older = personal && await olderBridgeRunning(tx, principal);
    const replaced = personal ? await takeOverFromEarlierProgram(tx, principal, workerId) : null;
    const recorded = await recordConnection(principal, {
      executor: tx,
      workerId,
      metadata: {
        connected_at: new Date().toISOString(),
        adapter_version: compatibility.adapterVersion,
        runtime_capabilities: compatibility.capabilities,
        program_state: personal ? state.data ?? 'ready' : null,
        older_program_running: older,
        adapter_mode: compatibility.adapterMode,
        server_release: DEFT_RELEASE_VERSION,
        server_commit: DEFT_BUILD_COMMIT,
        schema_head: DEFT_SCHEMA_HEAD,
      },
    });
    return { ...recorded, replaced, older };
  });
  if (!start) return errorResponse(c, 401, 'UNAUTHORIZED', 'This key is no longer active.');
  if (isResponse(start)) return start;
  await start.refresh();
  const { connection, replaced, older } = start;
  await updateAgentChannelCursor({ principal, connectionId: connection?.id ?? null });
  return c.json({
    ok: true,
    protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION,
    server_release: DEFT_RELEASE_VERSION,
    server_commit: DEFT_BUILD_COMMIT,
    schema_head: DEFT_SCHEMA_HEAD,
    capabilities: [...AGENT_CHANNEL_CAPABILITIES],
    adapter_mode: compatibility.adapterMode,
    employee: {
      id: principal.employee_id,
      slug: principal.employee_slug,
      runtime_kind: principal.runtime_kind,
      trust_level: principal.trust_level,
      owner_user_id: principal.owner_user_id ?? null,
      access_preset: principal.access_preset ?? null,
      allowed_user_count: principal.allowed_user_count ?? 0,
    },
    connection,
    ...(personal ? { replaced } : {}),
    ...(older ? { older_program_running: true } : {}),
  });
});

agentChannelRoutes.get('/events', async (c) => {
  const refused: RefusedKeyRows = new Map();
  return await answerIdlePoll(c, refused) ?? readChannelEvents(c, refused);
});

type PollMode = Exclude<ReturnType<typeof channelCompatibility>, Response>;

function pollKind(compatibility: PollMode, onlyKind: boolean) {
  return {
    personal: !onlyKind && compatibility.capabilities.includes(PERSONAL_PROGRAM_CAPABILITY),
    legacy: !onlyKind && olderBridge(compatibility.adapterVersion, compatibility.capabilities),
  };
}

function emptyPoll(c: Context, compatibility: PollMode, older = false) {
  // A program that keeps asking on this connection would hold up a server that is stopping.
  if (programPolls.stopping) c.header('Connection', 'close');
  return c.json({
    ok: true,
    protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION,
    capabilities: [...AGENT_CHANNEL_CAPABILITIES],
    adapter_mode: compatibility.adapterMode,
    cursor: null,
    events: [],
    ...(older ? { older_program_running: true } : {}),
  });
}

/**
 * The answer when there is nothing to do, from one read, and the place where a
 * person's own program waits. It never hands anything over and never refuses:
 * for work, or a key, agent or program that may not have it, it returns null
 * and the request starts again below with fresh authority.
 */
async function answerIdlePoll(c: Context, refused: RefusedKeyRows, afterWait = false): Promise<Response | null> {
  const bearer = extractBearer(c.req.header('Authorization'));
  const compatibility = channelCompatibility(c);
  const workerId = channelWorkerId(c.req.query('worker_id') ?? '');
  if (!bearer || isResponse(compatibility) || !workerId || c.req.query('kind')?.trim()) return null;
  const { personal, legacy } = pollKind(compatibility, false);
  const queue = await findIdlePoll(bearer, workerId, personal, compatibility.adapterMode, refused);
  const callerSlug = c.req.query('caller_employee_slug');
  if (!queue || (callerSlug && callerSlug !== queue.employee_slug)) return null;
  if (queue.available || !(personal || legacy || queue.runtime_kind === 'hermes')) return null;
  const current = isPersonalProgram(queue.metadata) ? queue.metadata?.worker_id : undefined;
  if (personal ? current !== workerId : legacy && current && queue.running) return null;

  const signal = c.req.raw.signal;
  const closed = () => signal.aborted || programPolls.stopping;
  const older = personal && queue.metadata?.older_program_running === true;
  if (personal && (closed() || (afterWait && queue.status === 'disconnected'))) return emptyPoll(c, compatibility);
  if (queue.heartbeat) await touchAgentChannelConnection(queue, { fromWorker: workerId, fromHeldPoll: afterWait });
  // Just after connect we don't yet know how long the program sleeps between polls.
  if (!afterWait && !queue.recent && !queue.heartbeat && personal
    && queue.runtime_kind !== 'hermes' && compatibility.adapterMode === 'supervised_runtime') {
    let heartbeatOnly = false;
    const changed = await programPolls.wait(queue, signal, async () => {
      const hint = await checkHeldQueue(queue.channel_token_id);
      const other = !hint || hint.available || hint.metadata?.worker_id !== workerId || !isPersonalProgram(hint.metadata)
        || (hint.metadata.older_program_running === true) !== older;
      heartbeatOnly = !other && hint.heartbeat;
      return other || hint.heartbeat;
    });
    if (closed()) return emptyPoll(c, compatibility);
    // A notification is only a hint. Repeat the entire request once with fresh authority.
    if (changed) return (heartbeatOnly ? await answerIdlePoll(c, refused, true) : null) ?? readChannelEvents(c, refused, true);
  }
  return emptyPoll(c, compatibility, older);
}

async function readChannelEvents(c: Context, refused: RefusedKeyRows, afterWait = false): Promise<Response> {
  const principal = await resolveChannelPrincipal(c, c.req.query('caller_employee_slug'), undefined, refused);
  if (isResponse(principal)) return principal;
  const compatibility = channelCompatibility(c);
  if (isResponse(compatibility)) return compatibility;

  const limit = Number.parseInt(c.req.query('limit') ?? '25', 10);
  const workerId = channelWorkerId(c.req.query('worker_id') ?? '');
  if (!workerId) {
    return errorResponse(c, 400, 'VALIDATION_ERROR', 'worker_id is required');
  }
  const leaseMs = Number.parseInt(c.req.query('lease_ms') ?? String(AGENT_CHANNEL_DEFAULT_LEASE_MS), 10);
  const afterEventId = c.req.query('cursor') ?? c.req.query('after_event_id') ?? null;
  const rawKind = c.req.query('kind')?.trim();
  if (rawKind && rawKind !== 'certification.challenge') {
    return errorResponse(c, 400, 'VALIDATION_ERROR', 'Unsupported kind filter; only certification.challenge is supported');
  }
  const onlyKind = rawKind === 'certification.challenge' ? 'certification.challenge' as const : undefined;
  const { personal, legacy } = pollKind(compatibility, !!onlyKind);
  const signal = c.req.raw.signal;
  const closed = () => signal.aborted || programPolls.stopping;
  const empty = (older = false) => emptyPoll(c, compatibility, older);
  const hermes = !onlyKind && principal.runtime_kind === 'hermes';
  if ((personal || legacy || hermes) && principal.channel_token_id) {
    const queue = await checkProgramQueue(principal, workerId, personal, compatibility.adapterMode);
    if (!queue) return errorResponse(c, 401, 'UNAUTHORIZED', 'This key is no longer active.');
    const current = isPersonalProgram(queue.metadata) ? queue.metadata?.worker_id : undefined;
    if (personal && current !== workerId) return programChanged(c, current);
    if (personal && (closed() || (afterWait && queue.status === 'disconnected'))) return empty();
    if (legacy && current && queue.running) {
      if (queue.metadata?.older_program_running !== true) await warnAboutOlderBridge(db, principal);
      return errorResponse(c, 409, 'AGENT_STARTED_ELSEWHERE', 'Close this older program. A new one is running.');
    }
    if (!queue.available) {
      if (queue.heartbeat) await touchAgentChannelConnection(principal, { fromWorker: workerId, fromHeldPoll: afterWait });
      return empty(personal && queue.metadata?.older_program_running === true);
    }
  }
  const cancelled = new Error('Channel poll closed');
  const checkOpen = () => { if (personal && closed()) throw cancelled; };
  const claim = async (tx?: DbTransaction) => {
    let waiting = false;
    if (tx) {
      await lockProgram(tx, principal);
      if (!await keyStillActive(tx, principal)) return errorResponse(c, 401, 'UNAUTHORIZED', 'This key is no longer active.');
    }
    if (tx && legacy && await warnAboutOlderBridge(tx, principal)) {
      return errorResponse(c, 409, 'AGENT_STARTED_ELSEWHERE', 'Close this older program. A new one is running.');
    }
    if (tx && personal) {
      const latest = await personalProgramOf(principal, tx);
      if (latest?.worker_id !== workerId) {
        return programChanged(c, latest?.worker_id);
      }
      if (afterWait && latest.disconnected) return empty();
      waiting = await earlierProgramIsAnswering(tx, principal, workerId);
    }
    checkOpen();
    const events = waiting ? [] : await listPendingChannelEvents({
      principal,
      limit: Number.isFinite(limit) ? limit : 25,
      afterEventId,
      workerId,
      leaseMs: Number.isFinite(leaseMs) ? leaseMs : AGENT_CHANNEL_DEFAULT_LEASE_MS,
      adapterMode: compatibility.adapterMode,
      onlyKind,
      executor: tx,
      beforeClaim: checkOpen,
    });
    checkOpen();
    const lastEventId = events.at(-1)?.id ?? null;
    const recorded = await recordConnection(principal, { lastEventId, fromWorker: workerId, executor: tx });
    checkOpen();
    return { events, lastEventId, ...recorded };
  };
  const batch = personal || legacy ? await db.transaction(claim).catch(error => {
    // Abort observed during the claim or connection write rolls the lease back.
    if (error === cancelled) return empty();
    throw error;
  }) : await claim();
  if (isResponse(batch)) return batch;
  await batch.refresh();
  const { events, lastEventId, connection } = batch;
  responseAuthority.set(c, { principal, eventIds: events.map((event) => event.id), list: true });
  if (lastEventId) {
    await updateAgentChannelCursor({
      principal,
      connectionId: connection?.id ?? null,
      lastDeliveredEventId: lastEventId,
    });
    for (const event of events) {
      if (event.kind === 'message.created' && event.payload?.pending_action_id) await sayWhereItStands(event.id);
    }
  }

  const delivered = [];
  for (const event of events) {
    // The claim is already made: an event without its conversation beats none.
    const conversation = await loadAgentEventConversation(event, principal).catch(() => {
      console.error(`[agent-channel] failed to load the conversation of event ${logId(event.id)}`);
      return null;
    });
    const decision = event.kind !== 'approval.resolved' ? null : await loadAgentEventDecision(event, principal).catch(() => {
      console.error(`[agent-channel] failed to load what the decision of event ${logId(event.id)} was about`);
      return null;
    });
    delivered.push({ ...event, conversation, ...(decision ? { decision } : {}) });
  }

  // Check once, after assembling the batch. Preserve the comment and its reply target,
  // including on a later decision, without changing the stored event.
  const comments = delivered.filter(event => event.kind === 'document.commented'
    || event.source_kind === 'document_comment' || event.decision?.asked.kind === 'document.commented');
  if (comments.length && !await everyKeyReadsDocuments(db, principal.org_id, principal.employee_id).catch(() => false)) {
    const notice = 'This agent has no access to documents.';
    for (const delivery of comments) {
      delivery.payload = { ...delivery.payload };
      delete delivery.payload.anchor_quote;
      delete delivery.payload.title;
      delete delivery.payload.document_title;
      if (delivery.conversation) delivery.conversation.title = notice;
      if (delivery.decision) delivery.decision.asked.title = notice;
      if (!delivery.conversation && !delivery.decision) delivery.payload.document_access = notice;
    }
  }

  return c.json({
    ok: true,
    protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION,
    capabilities: [...AGENT_CHANNEL_CAPABILITIES],
    adapter_mode: compatibility.adapterMode,
    cursor: lastEventId,
    events: delivered,
    ...(personal && connection?.metadata.older_program_running === true ? { older_program_running: true } : {}),
  });
}

/**
 * Settle transport delivery for an autonomous platform adapter without
 * claiming that the employee's business work is complete. Accepted events are
 * not redelivered to autonomous adapters, and no reasoning lease remains.
 */
agentChannelRoutes.post('/accept', async (c) => {
  const rawBody = await c.req.json().catch(() => ({}));
  const parsed = acceptSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);
  }

  const principal = await resolveChannelPrincipal(c, parsed.data.caller_employee_slug);
  if (isResponse(principal)) return principal;
  if (!(await hasAutonomousPlatformConnection(principal))) {
    return errorResponse(c, 409, 'AUTONOMOUS_CHANNEL_REQUIRED', 'Connect with autonomous_platform_adapter_v1 before accepting autonomous deliveries');
  }

  // A recovery-only caller can retire its own previously accepted terminal
  // journal entry without learning source content or the business result. The
  // negotiated capability keeps this additive shape away from older adapters.
  if (!parsed.data.claim_token
    && parsed.data.recovery_capability === 'accepted_event_terminal_reconciliation_v1'
    && await hasAutonomousPlatformConnection(
    principal, 'accepted_event_terminal_reconciliation_v1',
  )) {
    const [terminal] = await db.select({ id: agentChannelEvents.id })
      .from(agentChannelEvents).where(and(
        eq(agentChannelEvents.id, parsed.data.event_id),
        eq(agentChannelEvents.org_id, principal.org_id),
        eq(agentChannelEvents.agent_employee_id, principal.employee_id),
        isNotNull(agentChannelEvents.acked_at),
        inArray(agentChannelEvents.status, ['completed', 'failed', 'cancelled']),
      )).limit(1);
    if (terminal) return c.json({ transport_state: 'terminal', event_id: terminal.id });
  }

  const event = await getEventForPrincipal(parsed.data.event_id, principal, c);
  if (!event) return errorResponse(c, 404, 'NOT_FOUND', 'Channel event not found');
  if (event.status === 'acknowledged' && event.acked_at && !event.claim_token) {
    if (await closeExpiredRequests(principal.org_id, principal.employee_id, event.id)) {
      return errorResponse(c, 409, 'REQUEST_CLOSED', 'This request closed after six hours without a reply.');
    }
    await updateAgentChannelCursor({ principal, lastAckedEventId: event.id });
    return c.json({
      ok: true,
      idempotent: true,
      adapter_mode: 'autonomous_platform',
      transport_state: 'accepted',
      business_outcome: event.work_outcome ?? null,
      event,
    });
  }
  if (!hasActiveAgentChannelClaim(event, parsed.data.claim_token, new Date(event.server_time_ms ?? Date.now()))) {
    return errorResponse(c, 409, 'STALE_CLAIM', 'The Agent Channel claim is missing, expired, or owned by another worker');
  }

  const now = new Date();
  const lifecyclePatch = buildAgentChannelLifecyclePatch(event, 'acknowledged', now);
  const [accepted] = await db
    .update(agentChannelEvents)
    .set({
      ...lifecyclePatch,
      delivered_at: event.delivered_at ?? sql`now()`,
      acked_at: event.acked_at ?? sql`now()`,
      // Acceptance releases the delivery token, but its original lease still signals work in progress.
      payload: sql`${agentChannelEvents.payload} || jsonb_build_object('accepted_until', ${agentChannelEvents.lease_expires_at})`,
      updated_at: sql`now()`,
      claim_owner: null,
      claim_token: null,
      claimed_at: null,
      lease_expires_at: null,
    })
    .where(and(
      eq(agentChannelEvents.id, event.id),
      agentMayActOnEventSql(agentChannelEvents.id),
      eq(agentChannelEvents.org_id, principal.org_id),
      eq(agentChannelEvents.agent_employee_id, principal.employee_id),
      eq(agentChannelEvents.claim_token, parsed.data.claim_token!),
      sql`${agentChannelEvents.lease_expires_at} > now()`,
    ))
    .returning();
  if (!accepted) {
    return errorResponse(c, 409, 'STALE_CLAIM', 'The Agent Channel claim expired before transport acceptance committed');
  }

  await touchAgentChannelConnection(principal, {
    status: 'connected',
    lastEventId: event.id,
  });
  await updateAgentChannelCursor({ principal, lastAckedEventId: event.id });

  return c.json({
    ok: true,
    adapter_mode: 'autonomous_platform',
    transport_state: 'accepted',
    business_outcome: accepted.work_outcome ?? null,
    event: accepted,
  });
});

agentChannelRoutes.post('/reconcile', async (c) => {
  const rawBody = await c.req.json().catch(() => ({}));
  const parsed = reconcileSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);
  }

  const principal = await resolveChannelPrincipal(c, parsed.data.caller_employee_slug);
  if (isResponse(principal)) return principal;
  const event = await getEventForPrincipal(parsed.data.event_id, principal, c);
  if (!event) return errorResponse(c, 404, 'NOT_FOUND', 'Channel event not found');
  if (!hasActiveAgentChannelClaim(event, parsed.data.claim_token, new Date(event.server_time_ms ?? Date.now()))) {
    return errorResponse(c, 409, 'STALE_CLAIM', 'The Agent Channel claim is missing, expired, or owned by another worker');
  }

  const reconciliation = await reconcileAgentChannelRuntimeAttempt({
    event,
    orgId: principal.org_id,
    employeeId: principal.employee_id,
    runtimeRequestKey: parsed.data.runtime_request_key,
  });
  if (!reconciliation) {
    return errorResponse(c, 409, 'RUNTIME_ATTEMPT_NOT_FOUND', 'No matching runtime attempt exists for this event and request identity');
  }
  return c.json({ ok: true, ...reconciliation });
});

agentChannelRoutes.post('/ack', async (c) => {
  const rawBody = await c.req.json().catch(() => ({}));
  const parsed = ackSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);
  }

  const principal = await resolveChannelPrincipal(c, parsed.data.caller_employee_slug);
  if (isResponse(principal)) return principal;

  const event = await getEventForPrincipal(parsed.data.event_id, principal, c);
  if (!event) {
    return errorResponse(c, 404, 'NOT_FOUND', 'Channel event not found');
  }
  if (!hasActiveAgentChannelClaim(event, parsed.data.claim_token, new Date(event.server_time_ms ?? Date.now()))) {
    return errorResponse(c, 409, 'STALE_CLAIM', 'The Agent Channel claim is missing, expired, or owned by another worker');
  }

  if (parsed.data.state === 'received' && parsed.data.runtime_request_key) {
    const started = await startRuntimeAttempt({
      event,
      principal,
      runtimeRequestKey: parsed.data.runtime_request_key,
      runtimeSessionKey: parsed.data.runtime_session_key,
    });
    if (!started) {
      return errorResponse(c, 409, 'RUNTIME_REQUEST_KEY_CONFLICT', 'The runtime request identity belongs to another event');
    }
  }

  let reconciliation: Awaited<ReturnType<typeof reconcileAgentChannelRuntimeAttempt>> = null;
  if (parsed.data.state === 'work_completed_handoff_uncertain') {
    if (!parsed.data.runtime_request_key) {
      return errorResponse(c, 409, 'RUNTIME_REQUEST_KEY_REQUIRED', 'A runtime request identity is required for uncertain handoff reconciliation');
    }
    reconciliation = await reconcileAgentChannelRuntimeAttempt({
      event,
      orgId: principal.org_id,
      employeeId: principal.employee_id,
      runtimeRequestKey: parsed.data.runtime_request_key,
    });
    if (!reconciliation) {
      return errorResponse(c, 409, 'RUNTIME_ATTEMPT_NOT_FOUND', 'No matching runtime attempt exists for this event and request identity');
    }
    if (!reconciliation.has_durable_effects) {
      return errorResponse(c, 409, 'NO_DURABLE_EFFECTS', 'No durable Deft effects support an uncertain-completed outcome');
    }
  }

  const reportedOutcome = parsed.data.state === 'received' ? null : parsed.data.state;
  const lifecycleSignal = parsed.data.state === 'received'
    ? 'acknowledged'
    : parsed.data.state === 'failed'
      ? 'failed'
      : parsed.data.state === 'cancelled'
        ? 'cancelled'
        : 'completed';

  const patch = buildAgentChannelLifecyclePatch(
    event,
    lifecycleSignal,
    new Date(),
    parsed.data.error ?? parsed.data.detail,
  );
  const now = new Date();
  const requestedLeaseMs = parsed.data.lease_ms ?? AGENT_CHANNEL_DEFAULT_LEASE_MS;
  const leaseMs = Math.min(Math.max(requestedLeaseMs, 30_000), 600_000);
  const claimPatch = parsed.data.state === 'received'
    ? {
        runtime_session_key: parsed.data.runtime_session_key ?? event.runtime_session_key,
      }
    : {
        claim_token: null,
        claim_owner: null,
        claimed_at: null,
        lease_expires_at: null,
        work_outcome: reportedOutcome,
        outcome_detail: parsed.data.detail ?? parsed.data.error ?? null,
        outcome_at: now,
        runtime_session_key: parsed.data.runtime_session_key ?? event.runtime_session_key,
      };

  let duration = leaseMs;
  const updated = await db.transaction(async tx => {
    if (reportedOutcome) {
      // Lock the agent before its channel event to match the shared lock order
      // (agent -> events -> proposals) used by access changes and removals.
      await tx.select({ id: agentEmployees.id })
        .from(agentEmployees)
        .where(and(
          eq(agentEmployees.id, principal.employee_id),
          eq(agentEmployees.org_id, principal.org_id),
        ))
        .for('no key update');
    } else {
      await lockProgram(tx, principal);
      const latest = await personalProgramOf(principal, tx);
      if (latest && latest.worker_id !== event.claim_owner) duration = Math.min(duration, STILL_RUNNING_MS);
    }
    const [updatedRow] = await tx
      .update(agentChannelEvents)
      .set({
        ...patch,
        ...claimPatch,
        updated_at: sql`clock_timestamp()`,
        // A delayed received ack must not undo progress made while it was in flight.
        ...(reportedOutcome ? {} : {
          lease_expires_at: sql`clock_timestamp() + (${duration} * interval '1 millisecond')`,
          status: sql`CASE WHEN status = 'delivered' THEN 'acknowledged' ELSE status END`,
          acked_at: sql`COALESCE(acked_at, now())`,
        }),
      })
      .where(and(
        eq(agentChannelEvents.id, event.id),
        agentMayActOnEventSql(agentChannelEvents.id),
        eq(agentChannelEvents.org_id, principal.org_id),
        eq(agentChannelEvents.agent_employee_id, principal.employee_id),
        eq(agentChannelEvents.claim_token, parsed.data.claim_token),
        inArray(agentChannelEvents.status, ['delivered', 'acknowledged', 'running', 'approval_pending']),
        sql`${agentChannelEvents.lease_expires_at} > clock_timestamp()`,
      ))
      .returning();
    if (!updatedRow) return null;
    if (reportedOutcome) {
      await settleRuntimeAttempt(tx, {
        event,
        principal,
        runtimeRequestKey: parsed.data.runtime_request_key,
        status: reportedOutcome,
        runtimeResponseId: parsed.data.runtime_response_id,
        reconciliation,
        error: parsed.data.error ?? null,
      });
      await tx.update(agentEmployees)
        .set({ last_work_outcome_at: now, updated_at: now })
        .where(and(
          eq(agentEmployees.id, principal.employee_id),
          eq(agentEmployees.org_id, principal.org_id),
        ));
      await closeFallbackWorkForEvent(tx, {
        event,
        principal,
        runtimeSessionKey: parsed.data.runtime_session_key ?? null,
        detail: parsed.data.detail ?? null,
        outcome: reportedOutcome,
      });
    }
    return updatedRow;
  });
  if (!updated) {
    return errorResponse(c, 409, 'STALE_CLAIM', 'The Agent Channel claim expired before the acknowledgement committed');
  }

  if (reportedOutcome) {
    emitTaskProgress(updated, principal.employee_id, reportedOutcome);
    await sayWhereItStands(event.id);
  }
  await touchAgentChannelConnection(principal, {
    fromWorker: event.claim_owner,
    status: parsed.data.state === 'failed' ? 'degraded' : 'connected',
    lastEventId: event.id,
    lastError: parsed.data.state === 'failed' ? patch.error ?? 'Runtime reported failure' : null,
  });
  await updateAgentChannelCursor({ principal, lastAckedEventId: event.id });

  return c.json({ ok: true, event: updated, ...(!reportedOutcome ? { lease_ms: duration } : {}) });
});

agentChannelRoutes.post('/reply', async (c) => {
  const rawBody = await c.req.json().catch(() => ({}));
  const parsed = replySchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);
  }

  // A refused reply returns this delivery only. A newer worker keeps its claim.
  const returnDelivery = (
    tx: DbTransaction,
    agent: Pick<AgentChannelPrincipal, 'org_id' | 'employee_id'>,
    acceptedDelivery?: number,
  ) => tx.update(agentChannelEvents).set({
    status: 'pending', acked_at: null, claim_owner: null, claim_token: null, claimed_at: null, lease_expires_at: null,
  }).where(and(eq(agentChannelEvents.id, parsed.data.event_id), eq(agentChannelEvents.org_id, agent.org_id),
    eq(agentChannelEvents.agent_employee_id, agent.employee_id),
    acceptedDelivery !== undefined
      ? sql`status = 'acknowledged' AND claim_token IS NULL AND delivery_count = ${acceptedDelivery}`
      : and(eq(agentChannelEvents.claim_token, parsed.data.claim_token!), sql`status IN ('delivered', 'running', 'acknowledged')`)));
  const principal = await resolveChannelPrincipal(c, parsed.data.caller_employee_slug, async (agent) => {
    if (!parsed.data.claim_token || (parsed.data.caller_employee_slug && parsed.data.caller_employee_slug !== agent.employee_slug)) return;
    await db.transaction((tx) => returnDelivery(tx, agent));
  });
  if (isResponse(principal)) return principal;
  replyResponseAuthority.set(c, principal);
  // A "Post messages only" employee posts through send_message only; it has
  // no events to answer (lib/agent-posting-only.ts).
  const [replier] = await db
    .select({ id: agentEmployees.id, user_id: agentEmployees.user_id })
    .from(agentEmployees)
    .where(and(
      eq(agentEmployees.id, principal.employee_id),
      eq(agentEmployees.org_id, principal.org_id),
      employeeNotPostingOnlyCondition(),
    ))
    .limit(1);
  if (!replier) {
    return errorResponse(c, 403, 'FORBIDDEN', 'This employee can only post messages with send_message');
  }
  const employeeUserId = replier.user_id
    ?? principal.employee_user_id
    ?? (principal as { user_id?: string | null }).user_id
    ?? null;

  const event = await getEventForPrincipal(parsed.data.event_id, principal, c);
  if (!event) {
    return errorResponse(c, 404, 'NOT_FOUND', 'Channel event not found');
  }
  const autonomousReply = parsed.data.adapter_mode === 'autonomous_platform';
  if (autonomousReply) {
    if (!(await hasAutonomousPlatformConnection(principal))) {
      return errorResponse(c, 409, 'AUTONOMOUS_CHANNEL_REQUIRED', 'Connect with autonomous_platform_adapter_v1 before posting autonomous replies');
    }
    if (event.status === 'acknowledged' && await closeExpiredRequests(principal.org_id, principal.employee_id, event.id)) {
      return errorResponse(c, 409, 'REQUEST_CLOSED', 'This request closed after six hours without a reply.');
    }
    if (!event.acked_at || !['acknowledged', 'completed'].includes(event.status)) {
      return errorResponse(c, 409, 'DELIVERY_NOT_ACCEPTED', 'Autonomous replies require an accepted transport delivery');
    }
  }
  const autonomousTaskReply = autonomousReply
    && event.source_kind === 'task'
    && Boolean(event.source_id);
  const supervisedTaskReply = !autonomousReply
    && event.source_kind === 'task'
    && Boolean(event.source_id);
  const taskReply = autonomousTaskReply || supervisedTaskReply;
  const documentCommentReply = event.source_kind === 'document_comment'
    && Boolean(event.source_id);
  const autonomousNotificationReply = autonomousReply
    && event.kind === 'approval.resolved'
    && !event.space_id
    && !autonomousTaskReply
    && !documentCommentReply;
  if (!event.space_id && !taskReply && !documentCommentReply && !autonomousNotificationReply) {
    return errorResponse(c, 409, 'NO_REPLY_TARGET', 'Channel event has no Deft reply target');
  }
  // A decision is answered where its request was asked.
  const payload = ((event.kind === 'approval.resolved' ? await loadDecisionReplyPlace(event.id) : null)
    ?? event.payload ?? {}) as Record<string, unknown>;
  const documentCommentTarget = documentCommentReply
    ? {
        documentId: typeof payload.document_id === 'string' && payload.document_id.trim().length > 0
          ? payload.document_id.trim()
          : null,
        commentId: typeof payload.comment_id === 'string' && payload.comment_id.trim().length > 0
          ? payload.comment_id.trim()
          : (event.source_id ?? null),
        blockId: typeof payload.block_id === 'string' && payload.block_id.trim().length > 0
          ? payload.block_id
          : null,
        anchorQuote: typeof payload.anchor_quote === 'string' && payload.anchor_quote.trim().length > 0
          ? payload.anchor_quote
          : null,
        anchorPosition: payload.anchor_position && typeof payload.anchor_position === 'object' && !Array.isArray(payload.anchor_position)
          ? payload.anchor_position as DocumentCommentAnchorPosition
          : null,
        documentRevision: typeof payload.document_revision === 'number' && Number.isFinite(payload.document_revision)
          ? payload.document_revision
          : null,
      }
    : null;
  if (documentCommentReply && (!documentCommentTarget?.documentId || !documentCommentTarget.commentId)) {
    return errorResponse(c, 409, 'NO_REPLY_TARGET', 'Document comment event has no valid document reply target');
  }
  const replyTarget = taskReply
    ? 'task_comment' as const
    : documentCommentReply
      ? 'document_comment_reply' as const
      : autonomousNotificationReply
        ? 'notification_ack' as const
        : 'chat_message' as const;

  // Certification, task work, and targetless notifications each have one
  // immutable final reply slot per channel event. The server owns that key so
  // a lost response, regenerated text, or buggy client key cannot duplicate
  // the durable final effect.
  const idempotencyKey = event.source_kind === 'certification'
    ? `certification-reply:${event.id}:final`
    : autonomousTaskReply || autonomousNotificationReply || (autonomousReply && documentCommentReply)
      ? `autonomous-reply:${event.id}:final`
      : parsed.data.idempotency_key
        ?? `reply:${event.id}:${Buffer.from(parsed.data.content).toString('base64url').slice(0, 64)}`;
  const autonomousReplyEffectId = autonomousReply && event.source_kind !== 'certification'
    ? `agent-channel-autonomous-reply:${createHash('sha256')
      .update([principal.org_id, principal.employee_id, event.id, idempotencyKey].join('\0'))
      .digest('hex')}`
    : null;
  const isTopLevelDm = payload.is_dm === true && !payload.parent_id;
  const hasExplicitThreadId = Object.prototype.hasOwnProperty.call(parsed.data, 'thread_id');
  const requestedParentId = hasExplicitThreadId
    ? (parsed.data.thread_id ?? null)
    : (isTopLevelDm ? null : (event.thread_id ?? event.source_id ?? null));
  // A reply to a reply goes in that reply's thread, as everywhere in chat.
  const parentId = !taskReply && !documentCommentReply && !autonomousNotificationReply && requestedParentId
    ? await threadRootId(requestedParentId, principal.org_id)
    : null;
  const requestJson = {
    event_id: event.id,
    content: parsed.data.content,
    thread_id: parentId,
    outcome: autonomousReply ? null : parsed.data.outcome,
    adapter_mode: autonomousReply ? 'autonomous_platform' : 'supervised_runtime',
    reply_target: replyTarget,
    summary: parsed.data.summary ?? null,
    runtime_session_key: parsed.data.runtime_session_key ?? null,
    runtime_request_key: parsed.data.runtime_request_key ?? null,
    runtime_response_id: parsed.data.runtime_response_id ?? null,
    durable_effect_id: autonomousReplyEffectId,
    attempt_generation: randomUUID(),
  };
  const certificationMessageId = event.source_kind === 'certification'
    ? `agent-channel-certification-reply:${event.id}`
    : null;
  const loadDurableCertificationReply = async () => {
    if (!certificationMessageId || !event.space_id) return null;
    const [message] = await db
      .select({
        message_id: messages.id,
        space_id: messages.space_id,
        user_id: messages.user_id,
        content: messages.content,
        parent_id: messages.parent_id,
        created_at: messages.created_at,
      })
      .from(messages)
      .where(and(
        eq(messages.id, certificationMessageId),
        eq(messages.org_id, principal.org_id),
        eq(messages.space_id, event.space_id),
      ))
      .limit(1);
    return message
      ? { ...message, created_at: message.created_at.toISOString() }
      : null;
  };
  const settleRecoveredSupervisedCertificationReply = async (
    attempt: typeof agentChannelDeliveryAttempts.$inferSelect,
  ) => {
    const storedRequest = attempt.request_json && typeof attempt.request_json === 'object'
      ? attempt.request_json as Record<string, unknown>
      : {};
    if (storedRequest.adapter_mode !== 'supervised_runtime') {
      return { handled: false as const, outcome: null, runtimeSessionKey: null, summary: null };
    }
    const reportedOutcome = storedRequest.outcome;
    if (
      reportedOutcome !== 'completed'
      && reportedOutcome !== 'needs_human'
      && reportedOutcome !== 'blocked'
      && reportedOutcome !== 'failed'
      && reportedOutcome !== 'cancelled'
    ) {
      return { handled: true as const, error: 'The stored supervised certification outcome is invalid' };
    }
    const summary = typeof storedRequest.summary === 'string' ? storedRequest.summary : null;
    const runtimeSessionKey = typeof storedRequest.runtime_session_key === 'string'
      ? storedRequest.runtime_session_key
      : null;
    const signal = reportedOutcome === 'failed'
      ? 'failed'
      : reportedOutcome === 'cancelled'
        ? 'cancelled'
        : 'completed';
    const lifecyclePatch = buildAgentChannelLifecyclePatch(event, signal, new Date(), null);
    let settledEvent: typeof agentChannelEvents.$inferSelect = event;
    if (Object.keys(lifecyclePatch).length > 0) {
      const [settled] = await db
        .update(agentChannelEvents)
        .set({
          ...lifecyclePatch,
          claim_token: null,
          claim_owner: null,
          claimed_at: null,
          lease_expires_at: null,
          work_outcome: reportedOutcome,
          outcome_detail: summary,
          outcome_at: new Date(),
          runtime_session_key: runtimeSessionKey ?? event.runtime_session_key,
        })
        .where(and(
          eq(agentChannelEvents.id, event.id),
          agentMayActOnEventSql(agentChannelEvents.id),
          eq(agentChannelEvents.org_id, principal.org_id),
          eq(agentChannelEvents.agent_employee_id, principal.employee_id),
          eq(agentChannelEvents.status, event.status),
        ))
        .returning();
      if (!settled) {
        return { handled: true as const, error: 'The certification event changed before its durable reply could be reconciled' };
      }
      settledEvent = settled;
    } else if (event.status !== signal || event.work_outcome !== reportedOutcome) {
      return { handled: true as const, error: 'The certification event already has a conflicting terminal outcome' };
    }

    const outcomeAt = settledEvent.outcome_at ?? new Date();
    await db.update(agentEmployees)
      .set({ last_work_outcome_at: outcomeAt, updated_at: outcomeAt })
      .where(and(
        eq(agentEmployees.id, principal.employee_id),
        eq(agentEmployees.org_id, principal.org_id),
      ));
    await settleRuntimeAttempt(db, {
      event: settledEvent,
      principal,
      runtimeRequestKey: typeof storedRequest.runtime_request_key === 'string'
        ? storedRequest.runtime_request_key
        : null,
      status: reportedOutcome,
      runtimeResponseId: typeof storedRequest.runtime_response_id === 'string'
        ? storedRequest.runtime_response_id
        : null,
      error: reportedOutcome === 'failed' ? summary : null,
    });
    emitTaskProgress(settledEvent, principal.employee_id, reportedOutcome);
    await touchAgentChannelConnection(principal, {
      status: reportedOutcome === 'failed' ? 'degraded' : 'connected',
      lastEventId: event.id,
      lastError: reportedOutcome === 'failed' ? summary : null,
    });
    await updateAgentChannelCursor({ principal, lastAckedEventId: event.id });
    if (reportedOutcome !== 'failed') {
      await closeFallbackWorkForEvent(db, {
        event: settledEvent,
        principal,
        runtimeSessionKey,
        detail: summary ?? 'Runtime reply recovered from its durable certification message.',
        outcome: reportedOutcome,
      });
    }
    return { handled: true as const, outcome: reportedOutcome, runtimeSessionKey, summary };
  };
  const reconcileDurableCertificationReply = async (
    attempt: typeof agentChannelDeliveryAttempts.$inferSelect,
  ) => {
    const durableReply = await loadDurableCertificationReply();
    if (!durableReply) return null;
    const supervisedSettlement = await settleRecoveredSupervisedCertificationReply(attempt);
    if (supervisedSettlement.handled && 'error' in supervisedSettlement) {
      return { error: supervisedSettlement.error };
    }
    await db
      .update(agentChannelDeliveryAttempts)
      .set({
        status: 'completed',
        response_json: durableReply,
        error: null,
        updated_at: new Date(),
      })
      .where(and(
        eq(agentChannelDeliveryAttempts.id, attempt.id),
        eq(agentChannelDeliveryAttempts.org_id, principal.org_id),
        eq(agentChannelDeliveryAttempts.agent_employee_id, principal.employee_id),
        eq(agentChannelDeliveryAttempts.event_id, event.id),
        agentMayActOnEventSql(sql`${event.id}`),
      ));
    const storedRequest = attempt.request_json && typeof attempt.request_json === 'object'
      ? attempt.request_json as Record<string, unknown>
      : {};
    return {
      reply: durableReply,
      adapterMode: supervisedSettlement.handled ? 'supervised_runtime' as const : 'autonomous_platform' as const,
      outcome: supervisedSettlement.handled ? supervisedSettlement.outcome : null,
      runtimeSessionKey: typeof storedRequest.runtime_session_key === 'string'
        ? storedRequest.runtime_session_key
        : null,
      summary: typeof storedRequest.summary === 'string' ? storedRequest.summary : null,
    };
  };
  const attemptGenerationOf = (attempt: typeof agentChannelDeliveryAttempts.$inferSelect) => {
    const storedRequest = attempt.request_json && typeof attempt.request_json === 'object'
      ? attempt.request_json as Record<string, unknown>
      : {};
    return typeof storedRequest.attempt_generation === 'string'
      ? storedRequest.attempt_generation
      : '';
  };
  const attemptGenerationMatches = (attempt: typeof agentChannelDeliveryAttempts.$inferSelect) => (
    sql`COALESCE(${agentChannelDeliveryAttempts.request_json}->>'attempt_generation', '') = ${attemptGenerationOf(attempt)}`
  );
  const loadDurableAutonomousReply = async (
    attempt: typeof agentChannelDeliveryAttempts.$inferSelect,
  ): Promise<null | { error: string } | { reply: Record<string, unknown> }> => {
    if (!autonomousReply || event.source_kind === 'certification') return null;
    const storedRequest = attempt.request_json && typeof attempt.request_json === 'object'
      ? attempt.request_json as Record<string, unknown>
      : {};
    const expectedTarget = replyTarget;
    if (
      storedRequest.event_id !== event.id
      || storedRequest.adapter_mode !== 'autonomous_platform'
      || storedRequest.reply_target !== expectedTarget
    ) {
      return { error: 'The stored autonomous reply identity does not match this channel event' };
    }
    if (!attempt.idempotency_key || !autonomousReplyEffectId) {
      return { error: 'The stored autonomous reply has no deterministic effect identity' };
    }
    const storedEffectId = storedRequest.durable_effect_id;
    if (storedEffectId !== autonomousReplyEffectId) {
      return { error: 'The stored autonomous reply effect identity does not match its idempotency key' };
    }
    const storedContent = typeof storedRequest.content === 'string' ? storedRequest.content : null;
    if (!storedContent) {
      return { error: 'The stored autonomous reply has no original content to reconcile' };
    }
    if (autonomousNotificationReply) return null;

    const [employeeIdentity] = await db
      .select({ user_id: agentEmployees.user_id })
      .from(agentEmployees)
      .where(and(
        eq(agentEmployees.id, principal.employee_id),
        eq(agentEmployees.org_id, principal.org_id),
      ))
      .limit(1);
    if (!employeeIdentity) {
      return { error: 'The autonomous reply employee identity is unavailable' };
    }

    let reply: Record<string, unknown> | null = null;
    if (documentCommentReply) {
      const [stored] = await db
        .select({
          id: documentCommentReplies.id,
          org_id: documentCommentReplies.org_id,
          comment_id: documentCommentReplies.comment_id,
          author_user_id: documentCommentReplies.author_user_id,
          body_text: documentCommentReplies.body_text,
          is_deleted: documentCommentReplies.is_deleted,
          created_at: documentCommentReplies.created_at,
        })
        .from(documentCommentReplies)
        .where(and(
          eq(documentCommentReplies.id, autonomousReplyEffectId),
          eq(documentCommentReplies.org_id, principal.org_id),
        ))
        .limit(1);
      if (!stored) return null;
      if (
        stored.org_id !== principal.org_id
        || stored.comment_id !== documentCommentTarget?.commentId
        || stored.author_user_id !== employeeIdentity.user_id
        || stored.is_deleted
        || stored.body_text !== jsonToText(markdownToJson(storedContent))
      ) {
        return { error: 'The durable document reply does not match the original autonomous request' };
      }
      reply = {
        document_id: documentCommentTarget.documentId,
        comment_id: stored.comment_id,
        reply_id: stored.id,
        user_id: stored.author_user_id,
        created_at: stored.created_at.toISOString(),
      };
    } else if (autonomousTaskReply) {
      const [comment] = await db
        .select({
          id: taskComments.id,
          org_id: taskComments.org_id,
          task_id: taskComments.task_id,
          user_id: taskComments.user_id,
          content: taskComments.content,
          is_deleted: taskComments.is_deleted,
          created_at: taskComments.created_at,
        })
        .from(taskComments)
        .where(eq(taskComments.id, autonomousReplyEffectId))
        .limit(1);
      if (!comment) return null;
      if (
        comment.org_id !== principal.org_id
        || comment.task_id !== event.source_id
        || comment.user_id !== employeeIdentity.user_id
        || comment.content !== storedContent
        || comment.is_deleted
      ) {
        return { error: 'The durable task reply does not match the original autonomous request' };
      }
      reply = {
        comment_id: comment.id,
        task_id: comment.task_id,
        content: comment.content,
        created_at: comment.created_at.toISOString(),
      };
    } else {
      const storedThreadId = storedRequest.thread_id;
      if (storedThreadId !== null && typeof storedThreadId !== 'string') {
        return { error: 'The stored autonomous chat reply has an invalid thread target' };
      }
      const [message] = await db
        .select({
          id: messages.id,
          org_id: messages.org_id,
          space_id: messages.space_id,
          user_id: messages.user_id,
          content: messages.content,
          parent_id: messages.parent_id,
          is_deleted: messages.is_deleted,
          created_at: messages.created_at,
        })
        .from(messages)
        .where(eq(messages.id, autonomousReplyEffectId))
        .limit(1);
      if (!message) return null;
      // Asked for before replies were stored under their thread's first message.
      const storedRootId = storedThreadId
        ? await threadRootId(storedThreadId, principal.org_id)
        : null;
      if (
        message.org_id !== principal.org_id
        || message.space_id !== event.space_id
        || message.user_id !== employeeIdentity.user_id
        || message.content !== storedContent
        || (message.parent_id !== storedThreadId && message.parent_id !== storedRootId)
        || message.is_deleted
      ) {
        return { error: 'The durable chat reply does not match the original autonomous request' };
      }
      reply = {
        message_id: message.id,
        space_id: message.space_id,
        user_id: message.user_id,
        content: message.content,
        parent_id: message.parent_id,
        created_at: message.created_at.toISOString(),
      };
    }

    return { reply };
  };
  const reconcileDurableAutonomousReply = async (
    attempt: typeof agentChannelDeliveryAttempts.$inferSelect,
  ): Promise<null | { error: string } | { reply: Record<string, unknown> } | { lostRace: true }> => {
    const durable = await loadDurableAutonomousReply(attempt);
    if (!durable || 'error' in durable) return durable;
    const [reconciled] = await db
      .update(agentChannelDeliveryAttempts)
      .set({
        status: 'completed',
        response_json: durable.reply,
        error: null,
        updated_at: new Date(),
      })
      .where(and(
        eq(agentChannelDeliveryAttempts.id, attempt.id),
        eq(agentChannelDeliveryAttempts.org_id, principal.org_id),
        eq(agentChannelDeliveryAttempts.agent_employee_id, principal.employee_id),
        eq(agentChannelDeliveryAttempts.event_id, event.id),
        agentMayActOnEventSql(sql`${event.id}`),
        eq(agentChannelDeliveryAttempts.status, attempt.status),
        attemptGenerationMatches(attempt),
      ))
      .returning({ id: agentChannelDeliveryAttempts.id });
    return reconciled ? durable : { lostRace: true as const };
  };
  // One clock reading per request: guard eligibility, the effective target
  // and the reclaim itself must agree on whether a started lease expired.
  const leaseExpiredBefore = new Date(Date.now() - AGENT_CHANNEL_DEFAULT_LEASE_MS);
  const attemptCanReconcile = (attempt: typeof agentChannelDeliveryAttempts.$inferSelect) => (
    attempt.status === 'failed'
    || (attempt.status === 'started' && attempt.updated_at.getTime() <= leaseExpiredBefore.getTime())
  );
  const reclaimAutonomousAttempt = async (
    attempt: typeof agentChannelDeliveryAttempts.$inferSelect,
    tx: DbTransaction,
  ) => {
    if (!autonomousReply || !attemptCanReconcile(attempt)) return undefined;
    const reclaimableState = attempt.status === 'failed'
      ? eq(agentChannelDeliveryAttempts.status, 'failed')
      : and(
        eq(agentChannelDeliveryAttempts.status, 'started'),
        sql`${agentChannelDeliveryAttempts.updated_at} <= ${leaseExpiredBefore}`,
      );
    // Merge in SQL (not from the snapshot) so a marker the previous
    // generation wrote after this request read the row (the daily action
    // charge) is carried over.
    const [reclaimed] = await tx
      .update(agentChannelDeliveryAttempts)
      .set({
        status: 'started',
        request_json: sql`(case when jsonb_typeof(${agentChannelDeliveryAttempts.request_json}) = 'object' then ${agentChannelDeliveryAttempts.request_json} else '{}'::jsonb end) || jsonb_build_object('attempt_generation', ${randomUUID()}::text)`,
        response_json: null,
        error: null,
        updated_at: new Date(),
      })
      .where(and(
        eq(agentChannelDeliveryAttempts.id, attempt.id),
        eq(agentChannelDeliveryAttempts.org_id, principal.org_id),
        eq(agentChannelDeliveryAttempts.agent_employee_id, principal.employee_id),
        eq(agentChannelDeliveryAttempts.event_id, event.id),
        agentMayActOnEventSql(sql`${event.id}`),
        reclaimableState,
        attemptGenerationMatches(attempt),
      ))
      .returning();
    return reclaimed;
  };

  const [existingAttempt] = await db
    .select()
    .from(agentChannelDeliveryAttempts)
    .where(
      and(
        eq(agentChannelDeliveryAttempts.org_id, principal.org_id),
        eq(agentChannelDeliveryAttempts.agent_employee_id, principal.employee_id),
        eq(agentChannelDeliveryAttempts.idempotency_key, idempotencyKey),
      ),
    )
    .limit(1);
  if (existingAttempt && existingAttempt.event_id !== event.id) {
    return errorResponse(c, 409, 'IDEMPOTENCY_KEY_CONFLICT', 'The reply idempotency key belongs to another channel event');
  }
  if (autonomousReply && event.status === 'completed' && existingAttempt?.status !== 'completed') {
    return errorResponse(c, 409, 'DELIVERY_ALREADY_SETTLED', 'The autonomous delivery is already completed');
  }
  if (existingAttempt && attemptCanReconcile(existingAttempt)) {
    const reconciliation = await reconcileDurableCertificationReply(existingAttempt);
    if (reconciliation && 'error' in reconciliation && typeof reconciliation.error === 'string') {
      return errorResponse(c, 409, 'CERTIFICATION_REPLY_RECONCILIATION_CONFLICT', reconciliation.error);
    }
    if (reconciliation) {
      if (reconciliation.adapterMode === 'autonomous_platform') {
        await completeAutonomousReplyTransport({
          event,
          principal,
          runtimeSessionKey: reconciliation.runtimeSessionKey,
          detail: reconciliation.summary ?? 'Autonomous runtime reply recovered from its durable message.',
          outcome: null,
          channelState: 'acknowledged',
          transportReply: 'sent',
        });
      }
      return c.json({
        ok: true,
        idempotent: true,
        reconciled: true,
        adapter_mode: reconciliation.adapterMode,
        transport_reply: 'sent',
        business_outcome: reconciliation.outcome,
        result: reconciliation.reply,
      });
    }
    const autonomousReconciliation = await reconcileDurableAutonomousReply(existingAttempt);
    if (autonomousReconciliation && 'error' in autonomousReconciliation) {
      return errorResponse(c, 409, 'AUTONOMOUS_REPLY_RECONCILIATION_CONFLICT', autonomousReconciliation.error);
    }
    if (autonomousReconciliation && 'lostRace' in autonomousReconciliation) {
      return errorResponse(c, 409, 'IDEMPOTENCY_IN_PROGRESS', 'The autonomous reply attempt changed while its durable effect was being reconciled');
    }
    if (autonomousReconciliation) {
      await completeAutonomousReplyTransport({
        event,
        principal,
        runtimeSessionKey: parsed.data.runtime_session_key ?? null,
        detail: parsed.data.summary ?? 'Autonomous runtime reply recovered from its durable effect.',
        outcome: null,
        channelState: 'acknowledged',
        transportReply: 'sent',
      });
      return c.json({
        ok: true,
        idempotent: true,
        reconciled: true,
        adapter_mode: 'autonomous_platform',
        transport_reply: 'sent',
        business_outcome: null,
        result: autonomousReconciliation.reply,
      });
    }
  }
  let claim: typeof agentChannelDeliveryAttempts.$inferSelect | undefined;
  if (existingAttempt?.status === 'completed' && existingAttempt.response_json) {
    if (event.source_kind === 'certification') {
      const reconciliation = await reconcileDurableCertificationReply(existingAttempt);
      if (reconciliation && 'error' in reconciliation && typeof reconciliation.error === 'string') {
        return errorResponse(c, 409, 'CERTIFICATION_REPLY_RECONCILIATION_CONFLICT', reconciliation.error);
      }
      if (reconciliation) {
        if (reconciliation.adapterMode === 'autonomous_platform') {
          await completeAutonomousReplyTransport({
            event,
            principal,
            runtimeSessionKey: reconciliation.runtimeSessionKey,
            detail: reconciliation.summary ?? 'Autonomous runtime replied through the Agent Channel.',
            outcome: null,
            channelState: 'acknowledged',
            transportReply: 'sent',
          });
        }
        return c.json({ ok: true, idempotent: true, reconciled: true, result: reconciliation.reply });
      }
    }
    if (autonomousReply) {
      await completeAutonomousReplyTransport({
        event,
        principal,
        runtimeSessionKey: parsed.data.runtime_session_key ?? null,
        detail: parsed.data.summary ?? 'Autonomous runtime replied through the Agent Channel.',
        outcome: null,
        channelState: 'acknowledged',
        transportReply: 'sent',
      });
    }
    return c.json({ ok: true, idempotent: true, reply_target: replyTarget, result: existingAttempt.response_json, event });
  }
  if (!autonomousReply && (!parsed.data.claim_token || !hasActiveAgentChannelClaim(event, parsed.data.claim_token, new Date(event.server_time_ms ?? Date.now())))) {
    return errorResponse(c, 409, 'STALE_CLAIM', 'The Agent Channel claim is missing, expired, or owned by another worker');
  }
  // A chat reply posts a message as the employee: the same guard rails as
  // every other employee chat post. Replays were answered above without any
  // charge. For a request that will post, decide ONE effective target (a
  // reclaimed autonomous attempt executes its STORED thread; otherwise the
  // requested one), validate it and run the non-charging rails (active,
  // circuit breaker, reply storm) against it before anything is claimed, so
  // a refusal writes nothing. The daily action slot is charged only after
  // the idempotency claim is won (below), and the claim is released if the
  // charge is refused. These are 4xx: the bundled bridge retries only 429
  // and 5xx (it settles the event failed).
  const chatReply = !taskReply && !documentCommentReply && !autonomousNotificationReply;
  const replyWillExecute = !existingAttempt
    || (existingAttempt.status === 'failed' && (autonomousReply || event.source_kind === 'certification'))
    || (existingAttempt.status !== 'failed' && autonomousReply && attemptCanReconcile(existingAttempt));
  const attemptRequestOf = (attempt: typeof agentChannelDeliveryAttempts.$inferSelect) => (
    attempt.request_json && typeof attempt.request_json === 'object'
      ? attempt.request_json as Record<string, unknown>
      : {}
  );
  // Must match how `executionThreadId` is derived from the claimed request.
  const executionThreadOf = (request: Record<string, unknown>): string | null => (
    autonomousReply && (request.thread_id === null || typeof request.thread_id === 'string')
      ? request.thread_id
      : parentId
  );
  const effectiveThreadId = existingAttempt && autonomousReply && attemptCanReconcile(existingAttempt)
    ? executionThreadOf(attemptRequestOf(existingAttempt))
    : parentId;
  const releaseLease = (tx: DbTransaction) => returnDelivery(tx, principal, autonomousReply ? event.delivery_count : undefined);
  if (chatReply && replyWillExecute) {
    if (!(await employeeCanAccessSpace(principal.employee_id, principal.org_id, event.space_id!))) {
      return errorResponse(c, 403, 'FORBIDDEN', 'This agent employee cannot post in the channel event space');
    }
    if (effectiveThreadId && !(await verifyParentMessageMatches(effectiveThreadId, event.space_id!, principal.org_id))) {
      return errorResponse(c, 404, 'NOT_FOUND', 'Reply thread not found in the channel event space');
    }
    const guard = await checkEmployeeChatPost({
      orgId: principal.org_id,
      employeeId: principal.employee_id,
      parentId: effectiveThreadId,
    });
    if (!guard.ok) {
      if (guard.code === 'EMPLOYEE_INACTIVE' || guard.code === 'EMPLOYEE_UNHEALTHY') {
        await db.transaction(releaseLease);
        await sayWhereItStands(event.id);
      }
      return errorResponse(c, guard.status, guard.code, guard.message);
    }
  }
  if (supervisedTaskReply && replyWillExecute) {
    if (!employeeUserId) {
      return errorResponse(c, 403, 'FORBIDDEN', 'Agent employee identity is unavailable');
    }
    const [targetTask] = await db
      .select({
        id: tasks.id,
        project_id: tasks.project_id,
        visible: visibleTaskSql(employeeUserId),
      })
      .from(tasks)
      .innerJoin(projects, and(
        eq(projects.id, tasks.project_id),
        eq(projects.org_id, tasks.org_id),
      ))
      .where(and(
        eq(tasks.id, event.source_id!),
        eq(tasks.org_id, principal.org_id),
        eq(tasks.is_deleted, false),
        eq(projects.is_deleted, false),
      ))
      .limit(1);
    if (!targetTask) {
      return errorResponse(c, 404, 'NOT_FOUND', 'Task not found');
    }
    if (!targetTask.visible) {
      return errorResponse(c, 403, 'FORBIDDEN', 'This agent employee cannot access the channel event task');
    }
    const canAccessProject = await employeeCanAccessProject({
      org_id: principal.org_id,
      employee_id: principal.employee_id,
    }, targetTask.project_id);
    if (!canAccessProject) {
      return errorResponse(c, 403, 'FORBIDDEN', 'This agent employee cannot access the channel event task project');
    }
  }
  if (documentCommentReply && replyWillExecute) {
    if (!employeeUserId) {
      return errorResponse(c, 403, 'FORBIDDEN', 'Agent employee identity is unavailable');
    }
    const anchorCheck = await verifyDocumentCommentReplyAnchor({
      orgId: principal.org_id,
      documentId: documentCommentTarget!.documentId!,
      commentId: documentCommentTarget!.commentId!,
      employeeUserId,
      requiredRole: 'comment',
      expectedBlockId: documentCommentTarget!.blockId,
      expectedAnchorQuote: documentCommentTarget!.anchorQuote,
      expectedAnchorPosition: documentCommentTarget!.anchorPosition,
      expectedDocumentRevision: documentCommentTarget!.documentRevision,
    });
    if (!anchorCheck.ok) {
      if (anchorCheck.reason === 'access_revoked') {
        return errorResponse(c, 403, 'DOCUMENT_ACCESS_REVOKED', anchorCheck.detail);
      }
      if (anchorCheck.reason === 'comment_missing') {
        return errorResponse(c, 404, 'COMMENT_NOT_FOUND', anchorCheck.detail);
      }
      return errorResponse(c, 409, 'ANCHOR_STALE', anchorCheck.detail);
    }
  }
  // One delivery has one answer. Another one can arrive at the same moment
  // under its own key, also as a second try of an earlier key: the lock lets
  // one through. A try that ended or stopped before the delivery was given
  // out again does not count. A connection test has one key.
  const takeReply = <Row>(take: (tx: DbTransaction) => Promise<Row>) => db.transaction(async (tx): Promise<{ row?: Row; refused?: Response }> => {
    if (event.source_kind === 'certification') return { row: await take(tx) };
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-reply:${event.id}`}, 0))`);
    const [other] = await tx.select({ status: agentChannelDeliveryAttempts.status }).from(agentChannelDeliveryAttempts).where(and(
      eq(agentChannelDeliveryAttempts.org_id, principal.org_id),
      eq(agentChannelDeliveryAttempts.agent_employee_id, principal.employee_id),
      eq(agentChannelDeliveryAttempts.event_id, event.id),
      eq(agentChannelDeliveryAttempts.direction, 'inbound_reply'),
      ne(agentChannelDeliveryAttempts.idempotency_key, idempotencyKey),
      or(
        eq(agentChannelDeliveryAttempts.status, 'completed'),
        and(eq(agentChannelDeliveryAttempts.status, 'started'), gt(agentChannelDeliveryAttempts.updated_at, leaseExpiredBefore)),
      ),
      sql`${agentChannelDeliveryAttempts.updated_at} >= (
        SELECT coalesce(asked.claimed_at, asked.acked_at) FROM agent_channel_events asked WHERE asked.id = ${event.id})`,
    )).limit(1);
    if (other?.status === 'started') {
      return { refused: errorResponse(c, 409, 'IDEMPOTENCY_IN_PROGRESS', 'Another answer to this request is being posted') };
    }
    // An answer that settled a claimed delivery took its claim, and with it the time asked for above. The same answer
    // sent twice is not another one: it goes on to its own attempt.
    const [asked] = other || autonomousReply ? [] : await tx.select({
      claim_token: agentChannelEvents.claim_token,
      settled: sql<boolean>`${agentChannelEvents.status} IN ('completed', 'failed', 'cancelled')`,
      sent: sql<boolean>`EXISTS (SELECT 1 FROM agent_channel_delivery_attempts mine WHERE mine.org_id = ${principal.org_id}
        AND mine.agent_employee_id = ${principal.employee_id} AND mine.idempotency_key = ${idempotencyKey})`,
    }).from(agentChannelEvents).where(eq(agentChannelEvents.id, event.id));
    if (other || (asked?.settled && !asked.sent)) {
      return { refused: errorResponse(c, 409, 'DELIVERY_ALREADY_SETTLED', 'This request already has an answer') };
    }
    if (asked && !asked.sent && asked.claim_token !== parsed.data.claim_token) {
      return { refused: errorResponse(c, 409, 'STALE_CLAIM', 'The Agent Channel claim is missing, expired, or owned by another worker') };
    }
    return { row: await take(tx) };
  });
  // The row this request's claim replaced (null for a fresh insert), so a
  // claim whose charge is refused can be released exactly.
  let claimedFrom: typeof agentChannelDeliveryAttempts.$inferSelect | null = null;
  if (existingAttempt?.status === 'failed') {
    claimedFrom = existingAttempt;
    if (autonomousReply) {
      const taken = await takeReply((tx) => reclaimAutonomousAttempt(existingAttempt, tx));
      if (taken.refused) return taken.refused;
      claim = taken.row;
    } else if (event.source_kind !== 'certification') {
      return c.json({
        ok: false,
        idempotent: true,
        error: existingAttempt.error ?? 'The prior reply attempt failed',
        result: existingAttempt.response_json,
      }, 500);
    } else {
      const [retryClaim] = await db
        .update(agentChannelDeliveryAttempts)
        .set({
          status: 'started',
          request_json: requestJson,
          response_json: null,
          error: null,
          updated_at: new Date(),
        })
        .where(and(
          eq(agentChannelDeliveryAttempts.id, existingAttempt.id),
          eq(agentChannelDeliveryAttempts.status, 'failed'),
        ))
        .returning();
      claim = retryClaim;
    }
    if (!claim) {
      return errorResponse(c, 409, 'IDEMPOTENCY_IN_PROGRESS', 'The failed reply is already being retried');
    }
  } else if (existingAttempt && autonomousReply && attemptCanReconcile(existingAttempt)) {
    claimedFrom = existingAttempt;
    const taken = await takeReply((tx) => reclaimAutonomousAttempt(existingAttempt, tx));
    if (taken.refused) return taken.refused;
    claim = taken.row;
    if (!claim) {
      return errorResponse(c, 409, 'IDEMPOTENCY_IN_PROGRESS', 'The expired reply attempt was already reclaimed');
    }
  } else if (existingAttempt) {
    return errorResponse(c, 409, 'IDEMPOTENCY_IN_PROGRESS', 'A reply with this idempotency key is already in progress');
  }
  if (!claim) {
    claimedFrom = null;
    const inserted = await takeReply(async (tx) => (await tx
      .insert(agentChannelDeliveryAttempts)
      .values({
        org_id: principal.org_id,
        agent_employee_id: principal.employee_id,
        event_id: event.id,
        direction: 'inbound_reply',
        idempotency_key: idempotencyKey,
        status: 'started',
        request_json: requestJson,
      })
      .onConflictDoNothing({
        target: [
          agentChannelDeliveryAttempts.org_id,
          agentChannelDeliveryAttempts.agent_employee_id,
          agentChannelDeliveryAttempts.idempotency_key,
        ],
      })
      .returning())[0]);
    if (inserted.refused) return inserted.refused;
    claim = inserted.row;
  }

  if (!claim) {
    const [latestAttempt] = await db
      .select()
      .from(agentChannelDeliveryAttempts)
      .where(
        and(
          eq(agentChannelDeliveryAttempts.org_id, principal.org_id),
          eq(agentChannelDeliveryAttempts.agent_employee_id, principal.employee_id),
          eq(agentChannelDeliveryAttempts.idempotency_key, idempotencyKey),
        ),
      )
      .limit(1);
    if (latestAttempt && latestAttempt.event_id !== event.id) {
      return errorResponse(c, 409, 'IDEMPOTENCY_KEY_CONFLICT', 'The reply idempotency key belongs to another channel event');
    }
    if (latestAttempt && attemptCanReconcile(latestAttempt)) {
      const reconciliation = await reconcileDurableCertificationReply(latestAttempt);
      if (reconciliation && 'error' in reconciliation && typeof reconciliation.error === 'string') {
        return errorResponse(c, 409, 'CERTIFICATION_REPLY_RECONCILIATION_CONFLICT', reconciliation.error);
      }
      if (reconciliation) {
        if (reconciliation.adapterMode === 'autonomous_platform') {
          await completeAutonomousReplyTransport({
            event,
            principal,
            runtimeSessionKey: reconciliation.runtimeSessionKey,
            detail: reconciliation.summary ?? 'Autonomous runtime reply recovered from its durable message.',
            outcome: null,
            channelState: 'acknowledged',
            transportReply: 'sent',
          });
        }
        return c.json({
          ok: true,
          idempotent: true,
          reconciled: true,
          adapter_mode: reconciliation.adapterMode,
          transport_reply: 'sent',
          business_outcome: reconciliation.outcome,
          result: reconciliation.reply,
        });
      }
      const autonomousReconciliation = await reconcileDurableAutonomousReply(latestAttempt);
      if (autonomousReconciliation && 'error' in autonomousReconciliation) {
        return errorResponse(c, 409, 'AUTONOMOUS_REPLY_RECONCILIATION_CONFLICT', autonomousReconciliation.error);
      }
      if (autonomousReconciliation && 'lostRace' in autonomousReconciliation) {
        return errorResponse(c, 409, 'IDEMPOTENCY_IN_PROGRESS', 'The autonomous reply attempt changed while its durable effect was being reconciled');
      }
      if (autonomousReconciliation) {
        await completeAutonomousReplyTransport({
          event,
          principal,
          runtimeSessionKey: parsed.data.runtime_session_key ?? null,
          detail: parsed.data.summary ?? 'Autonomous runtime reply recovered from its durable effect.',
          outcome: null,
          channelState: 'acknowledged',
          transportReply: 'sent',
        });
        return c.json({
          ok: true,
          idempotent: true,
          reconciled: true,
          adapter_mode: 'autonomous_platform',
          transport_reply: 'sent',
          business_outcome: null,
          result: autonomousReconciliation.reply,
        });
      }
    }
    if (latestAttempt?.status === 'completed' && latestAttempt.response_json) {
      if (event.source_kind === 'certification') {
        const reconciliation = await reconcileDurableCertificationReply(latestAttempt);
        if (reconciliation && 'error' in reconciliation && typeof reconciliation.error === 'string') {
          return errorResponse(c, 409, 'CERTIFICATION_REPLY_RECONCILIATION_CONFLICT', reconciliation.error);
        }
        if (reconciliation) {
          if (reconciliation.adapterMode === 'autonomous_platform') {
            await completeAutonomousReplyTransport({
              event,
              principal,
              runtimeSessionKey: reconciliation.runtimeSessionKey,
              detail: reconciliation.summary ?? 'Autonomous runtime replied through the Agent Channel.',
              outcome: null,
              channelState: 'acknowledged',
              transportReply: 'sent',
            });
          }
          return c.json({ ok: true, idempotent: true, reconciled: true, result: reconciliation.reply });
        }
      }
      if (autonomousReply) {
        await completeAutonomousReplyTransport({
          event,
          principal,
          runtimeSessionKey: parsed.data.runtime_session_key ?? null,
          detail: parsed.data.summary ?? 'Autonomous runtime replied through the Agent Channel.',
          outcome: null,
          channelState: 'acknowledged',
          transportReply: 'sent',
        });
      }
      return c.json({ ok: true, idempotent: true, reply_target: replyTarget, result: latestAttempt.response_json, event });
    }
    if (latestAttempt?.status === 'failed') {
      claimedFrom = latestAttempt;
      if (autonomousReply) {
        const taken = await takeReply((tx) => reclaimAutonomousAttempt(latestAttempt, tx));
        if (taken.refused) return taken.refused;
        claim = taken.row;
      } else if (event.source_kind !== 'certification') {
        return c.json({
          ok: false,
          idempotent: true,
          error: latestAttempt.error ?? 'The prior reply attempt failed',
          result: latestAttempt.response_json,
        }, 500);
      } else {
        const [retryClaim] = await db
          .update(agentChannelDeliveryAttempts)
          .set({
            status: 'started',
            request_json: requestJson,
            response_json: null,
            error: null,
            updated_at: new Date(),
          })
          .where(and(
            eq(agentChannelDeliveryAttempts.id, latestAttempt.id),
            eq(agentChannelDeliveryAttempts.status, 'failed'),
          ))
          .returning();
        claim = retryClaim;
      }
      if (!claim) {
        return errorResponse(c, 409, 'IDEMPOTENCY_IN_PROGRESS', 'The failed reply is already being retried');
      }
    } else if (latestAttempt && autonomousReply && attemptCanReconcile(latestAttempt)) {
      claimedFrom = latestAttempt;
      const taken = await takeReply((tx) => reclaimAutonomousAttempt(latestAttempt, tx));
      if (taken.refused) return taken.refused;
      claim = taken.row;
      if (!claim) {
        return errorResponse(c, 409, 'IDEMPOTENCY_IN_PROGRESS', 'The expired reply attempt was already reclaimed');
      }
    } else {
      return errorResponse(c, 409, 'IDEMPOTENCY_IN_PROGRESS', 'A reply with this idempotency key is already in progress');
    }
  }

  if (chatReply || taskReply || documentCommentReply) {
    // Only the winning claimant reaches this point; charge its daily action
    // slot now. A refused charge, or a claim that turned out to carry a
    // different target than the one validated above (a concurrent request
    // changed the attempt), releases the claim exactly and posts nothing.
    const wonClaim = claim;
    const priorAttempt = claimedFrom;
    const releaseClaim = (held = false) => db.transaction(async (tx) => {
      const ownClaim = and(
        eq(agentChannelDeliveryAttempts.id, wonClaim.id),
        eq(agentChannelDeliveryAttempts.org_id, principal.org_id),
        eq(agentChannelDeliveryAttempts.agent_employee_id, principal.employee_id),
        eq(agentChannelDeliveryAttempts.event_id, event.id),
        eq(agentChannelDeliveryAttempts.status, 'started'),
        attemptGenerationMatches(wonClaim),
      );
      const released = !priorAttempt
        ? await tx.delete(agentChannelDeliveryAttempts).where(ownClaim)
        : await tx.update(agentChannelDeliveryAttempts).set({
          status: priorAttempt.status, request_json: priorAttempt.request_json,
          response_json: priorAttempt.response_json, error: priorAttempt.error, updated_at: priorAttempt.updated_at,
        }).where(ownClaim);
      if (held && released.rowCount) await releaseLease(tx);
    });
    if (taskReply || documentCommentReply) {
      const tool = taskReply ? 'task_update' : 'document_comment';
      const policy = await getActiveAgentToolPolicy(principal.org_id, principal.employee_id);
      if (!policy) {
        await releaseClaim(true);
        return errorResponse(c, 403, 'EMPLOYEE_INACTIVE', 'Agent employee is inactive or unavailable');
      }
      if (policy.unhealthy) {
        await releaseClaim(true);
        return errorResponse(c, 409, 'EMPLOYEE_UNHEALTHY', stoppedAgentMessage(policy.unhealthyReason));
      }
      if (isAgentToolDisabled(policy.disabledTools, tool)) {
        await releaseClaim();
        return errorResponse(c, 403, 'TOOL_DISABLED', 'This agent employee cannot use ' + tool);
      }
    }
    if (chatReply && executionThreadOf(claim.request_json && typeof claim.request_json === 'object'
      ? claim.request_json as Record<string, unknown>
      : requestJson) !== effectiveThreadId) {
      await releaseClaim();
      return errorResponse(c, 409, 'IDEMPOTENCY_IN_PROGRESS', 'The reply attempt changed while its target was being checked; retry the reply');
    }
    // At most one slot per attempt: a generation that reclaims an attempt an
    // earlier generation already charged is not charged again.
    const charge = event.kind === 'certification.challenge' ? { ok: true as const } : await chargeEmployeeChatPostOncePerAttempt({
      orgId: principal.org_id,
      employeeId: principal.employee_id,
      attemptId: claim.id,
      attemptGeneration: attemptGenerationOf(claim),
    });
    if (!charge.ok && charge.code === 'CLAIM_LOST') {
      return errorResponse(c, 409, 'REPLY_ATTEMPT_RECLAIMED', 'The reply attempt was reclaimed before this handler could charge it');
    }
    if (!charge.ok) {
      await releaseClaim(charge.code === 'DAILY_ACTION_LIMIT' || charge.code === 'EMPLOYEE_UNHEALTHY' || charge.code === 'EMPLOYEE_INACTIVE');
      if (chatReply) await sayWhereItStands(event.id);
      return errorResponse(c, charge.status, charge.code, charge.message);
    }
  }

  const claimedRequest = claim.request_json && typeof claim.request_json === 'object'
    ? claim.request_json as Record<string, unknown>
    : requestJson;
  const executionContent = autonomousReply && typeof claimedRequest.content === 'string'
    ? claimedRequest.content
    : parsed.data.content;
  const executionThreadId = autonomousReply
    && (claimedRequest.thread_id === null || typeof claimedRequest.thread_id === 'string')
    ? claimedRequest.thread_id
    : parentId;
  const executionSummary = autonomousReply && typeof claimedRequest.summary === 'string'
    ? claimedRequest.summary
    : parsed.data.summary ?? null;
  const executionRuntimeSessionKey = autonomousReply
    && typeof claimedRequest.runtime_session_key === 'string'
    ? claimedRequest.runtime_session_key
    : parsed.data.runtime_session_key ?? null;

  const toolContext = {
    org_id: principal.org_id,
    employee_id: principal.employee_id,
    employee_slug: principal.employee_slug,
    trust_level: principal.trust_level,
    channel_event_id: event.id,
  };
  const lostAccess = !(await getEventForPrincipal(event.id, principal, c));
  const effectId = certificationMessageId ?? autonomousReplyEffectId ?? randomUUID();
  let documentCommentRefusal: { status: 400 | 403 | 404; code: string; message: string } | null = null;
  let result: { content?: Array<{ type: string; text: string }>; isError?: boolean };
  if (lostAccess) {
    result = { isError: true, content: [{ type: 'text', text: 'Channel event not found' }] };
  } else if (autonomousNotificationReply) {
    result = {
      content: [{ type: 'text', text: JSON.stringify({ acknowledged: true, event_id: event.id }) }],
      isError: false,
    };
  } else if (taskReply) {
    result = await executeTaskUpdate({
      caller_employee_slug: principal.employee_slug,
      task_id: event.source_id!,
      patch: { comment: executionContent },
    }, toolContext, { commentId: effectId }).catch(() => ({ isError: true }));
  } else if (documentCommentReply) {
    try {
      const bodyJson = markdownToJson(executionContent) as Parameters<typeof replyToComment>[4];
      const created = await replyToComment(
        employeeUserId!,
        principal.org_id,
        documentCommentTarget!.documentId!,
        documentCommentTarget!.commentId!,
        bodyJson,
        { replyId: effectId, channelEventId: event.id },
      );
      result = {
        isError: false,
        content: [{
          type: 'text',
          text: JSON.stringify({
            document_id: documentCommentTarget!.documentId!,
            comment_id: documentCommentTarget!.commentId!,
            reply_id: created.id,
            user_id: employeeUserId!,
            created_at: new Date().toISOString(),
          }),
        }],
      };
    } catch (err) {
      if (err instanceof CommentRefusal) {
        documentCommentRefusal = {
          status: err.status,
          code: err.code,
          message: err.message,
        };
        result = {
          isError: true,
          content: [{
            type: 'text',
            text: JSON.stringify({ error: err.message, code: err.code }),
          }],
        };
      } else {
        const message = err instanceof Error ? err.message : String(err);
        result = {
          isError: true,
          content: [{
            type: 'text',
            text: JSON.stringify({ error: message, code: 'DOCUMENT_COMMENT_REPLY_FAILED' }),
          }],
        };
      }
    }
  } else {
    result = await executeSendMessage({
      orgId: principal.org_id,
      spaceId: event.space_id!,
      content: executionContent,
      parentId: executionThreadId,
      ctx: toolContext,
      messageId: effectId,
    }).catch(() => ({ isError: true }));
  }

  const text = result.content?.[0]?.text ?? '{}';
  let responseJson: Record<string, unknown>;
  try {
    responseJson = JSON.parse(text);
  } catch {
    responseJson = { raw: text };
  }
  const durableAutonomousReply = result.isError && autonomousReply && event.source_kind !== 'certification'
    ? await loadDurableAutonomousReply(claim)
    : null;
  const durableAutonomousReplyError = durableAutonomousReply && 'error' in durableAutonomousReply
    ? durableAutonomousReply.error
    : null;
  if (durableAutonomousReply && 'reply' in durableAutonomousReply) {
    responseJson = durableAutonomousReply.reply;
  }
  const durableCertificationReply = result.isError
    ? await loadDurableCertificationReply()
    : null;
  const replyFailed = Boolean(
    result.isError
    && !durableCertificationReply
    && !(durableAutonomousReply && 'reply' in durableAutonomousReply),
  );
  if (durableCertificationReply) responseJson = durableCertificationReply;
  // An executor can report an error after inserting the answer (e.g. while writing a receipt).
  const target = taskReply ? taskComments : documentCommentReply ? documentCommentReplies : messages;
  const refund = replyFailed && !autonomousNotificationReply && !certificationMessageId &&
    !(await db.select({ id: target.id }).from(target)
      .where(and(eq(target.id, effectId), eq(target.org_id, principal.org_id))).limit(1)).length;

  const finalize = (tx: DbTransaction) => tx
    .update(agentChannelDeliveryAttempts)
    .set({
      status: replyFailed ? 'failed' : 'completed',
      response_json: responseJson,
      error: replyFailed ? text : null,
      ...(refund ? { request_json: sql`${agentChannelDeliveryAttempts.request_json} - 'daily_action_charged'` } : {}),
      updated_at: new Date(),
    })
    .where(and(
      eq(agentChannelDeliveryAttempts.id, claim.id),
      eq(agentChannelDeliveryAttempts.org_id, principal.org_id),
      eq(agentChannelDeliveryAttempts.agent_employee_id, principal.employee_id),
      eq(agentChannelDeliveryAttempts.event_id, event.id),
      refund ? undefined : agentMayActOnEventSql(sql`${event.id}`),
      eq(agentChannelDeliveryAttempts.status, 'started'),
      attemptGenerationMatches(claim),
    ))
    .returning({
      chargedAt: sql<string | null>`request_json->>'daily_action_charged_at'`,
      atLimit: sql<boolean>`EXISTS (SELECT 1 FROM agent_employees WHERE id = ${principal.employee_id}
        AND org_id = ${principal.org_id} AND ${atDailyLimit(sql`agent_employees`)})`,
    });
  const finalizedAttempt = await db.transaction(async (tx) => {
    const [attempt] = await finalize(tx);
    if (!attempt) return null;
    const refresh = refund ? attempt.chargedAt && await returnDailyAction(principal.org_id, principal.employee_id, attempt.chargedAt, tx)
      : attempt.atLimit && attempt.chargedAt;
    return { refresh };
  });
  if (!finalizedAttempt) {
    return errorResponse(c, 409, 'REPLY_ATTEMPT_RECLAIMED', 'The reply attempt was reclaimed before this handler could finalize it');
  }
  if (finalizedAttempt.refresh) await refreshDeliveryLines(principal.org_id, principal.employee_id);
  if (lostAccess) {
    if (chatReply) await sayWhereItStands(event.id);
    return errorResponse(c, 404, 'NOT_FOUND', 'Channel event not found');
  }
  if (durableAutonomousReplyError) {
    return errorResponse(c, 409, 'AUTONOMOUS_REPLY_RECONCILIATION_CONFLICT', durableAutonomousReplyError);
  }

  if (autonomousReply) {
    if (replyFailed && chatReply) await sayWhereItStands(event.id);
    await touchAgentChannelConnection(principal, {
      status: replyFailed ? 'degraded' : 'connected',
      lastEventId: event.id,
      lastError: replyFailed ? text : null,
    });
    if (!replyFailed) {
      await completeAutonomousReplyTransport({
        event,
        principal,
        runtimeSessionKey: executionRuntimeSessionKey,
        detail: executionSummary ?? 'Autonomous runtime replied through the Agent Channel.',
        outcome: null,
        channelState: 'acknowledged',
        transportReply: 'sent',
      });
    }
    return c.json({
      ok: !replyFailed,
      idempotent: false,
      reconciled: Boolean(durableCertificationReply || (durableAutonomousReply && 'reply' in durableAutonomousReply)),
      adapter_mode: 'autonomous_platform',
      transport_reply: replyFailed ? 'failed' : 'sent',
      transport_target: replyTarget,
      business_outcome: event.work_outcome ?? null,
      result: responseJson,
    }, replyFailed ? (documentCommentRefusal?.status ?? 500) : 200);
  }

  const reportedOutcome = replyFailed ? 'failed' : parsed.data.outcome;
  const lifecyclePatch = buildAgentChannelLifecyclePatch(
    event,
    reportedOutcome === 'failed'
      ? 'failed'
      : reportedOutcome === 'cancelled'
        ? 'cancelled'
        : 'completed',
    new Date(),
    replyFailed ? text : null,
  );
  const outcomeAt = new Date();
  let settledEvent: typeof agentChannelEvents.$inferSelect = event;
  if (Object.keys(lifecyclePatch).length > 0) {
    const [settled] = await db
      .update(agentChannelEvents)
      .set({
        ...lifecyclePatch,
        claim_token: null,
        claim_owner: null,
        claimed_at: null,
        lease_expires_at: null,
        work_outcome: reportedOutcome,
        outcome_detail: parsed.data.summary ?? (replyFailed ? text : null),
        outcome_at: outcomeAt,
        runtime_session_key: parsed.data.runtime_session_key ?? event.runtime_session_key,
      })
      .where(and(
        eq(agentChannelEvents.id, event.id),
        agentMayActOnEventSql(agentChannelEvents.id),
        eq(agentChannelEvents.claim_token, parsed.data.claim_token!),
      ))
      .returning();
    if (!settled) {
      return errorResponse(c, 409, 'STALE_CLAIM', 'The Agent Channel claim changed before the reply could settle');
    }
    settledEvent = settled;
  }

  await db.update(agentEmployees)
    .set({ last_work_outcome_at: outcomeAt, updated_at: outcomeAt })
    .where(and(
      eq(agentEmployees.id, principal.employee_id),
      eq(agentEmployees.org_id, principal.org_id),
    ));

  await settleRuntimeAttempt(db, {
    event,
    principal,
    runtimeRequestKey: parsed.data.runtime_request_key,
    status: reportedOutcome,
    runtimeResponseId: parsed.data.runtime_response_id,
    error: replyFailed ? text : null,
  });

  emitTaskProgress(event, principal.employee_id, reportedOutcome);

  await touchAgentChannelConnection(principal, {
    fromWorker: event.claim_owner,
    status: replyFailed ? 'degraded' : 'connected',
    lastEventId: event.id,
    lastError: replyFailed ? text : null,
  });
  await updateAgentChannelCursor({ principal, lastAckedEventId: event.id });
  if (!replyFailed) {
    await closeFallbackWorkForEvent(db, {
      event,
      principal,
      runtimeSessionKey: parsed.data.runtime_session_key ?? null,
      detail: parsed.data.summary ?? 'Runtime replied through the Agent Channel.',
      outcome: reportedOutcome,
    });
  }
  if (chatReply) await sayWhereItStands(event.id);

  if (replyFailed && documentCommentRefusal) {
    return c.json({
      ok: false,
      error: documentCommentRefusal.message,
      code: documentCommentRefusal.code,
      idempotent: false,
      reconciled: false,
      outcome: reportedOutcome,
      reply_target: replyTarget,
      result: responseJson,
      event: settledEvent,
    }, documentCommentRefusal.status);
  }

  return c.json({
    ok: !replyFailed,
    idempotent: false,
    reconciled: Boolean(durableCertificationReply),
    outcome: reportedOutcome,
    reply_target: replyTarget,
    result: responseJson,
    event: settledEvent,
  }, replyFailed ? 500 : 200);
});

agentChannelRoutes.post('/status', async (c) => {
  const rawBody = await c.req.json().catch(() => ({}));
  const parsed = statusSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);
  }

  const principal = await resolveChannelPrincipal(c, parsed.data.caller_employee_slug);
  if (isResponse(principal)) return principal;

  const connectionStatus = parsed.data.state === 'offline'
    ? 'disconnected'
    : parsed.data.state === 'incompatible'
    ? 'incompatible'
    : parsed.data.state === 'error' || parsed.data.state === 'degraded'
      ? 'degraded'
      : 'connected';

  let renewedLeaseExpiresAt: Date | null = null;
  let renewedLeaseMs: number | undefined;
  let workerId = parsed.data.worker_id ? channelWorkerId(parsed.data.worker_id) : undefined;
  if (parsed.data.event_id) {
    const event = await getEventForPrincipal(parsed.data.event_id, principal, c);
    if (!event) return errorResponse(c, 404, 'NOT_FOUND', 'Agent Channel event not found');
    workerId = event.claim_owner ?? workerId;
    const signal = parsed.data.state === 'approval_pending'
      ? 'approval_pending'
      : parsed.data.state === 'working' || parsed.data.state === 'typing'
        ? 'running'
        : null;
    if (event && signal) {
      if (!parsed.data.claim_token) {
        return errorResponse(c, 409, 'STALE_CLAIM', 'claim_token is required for event progress updates');
      }
      const claimToken = parsed.data.claim_token;
      const renewed = await db.transaction(async (tx) => {
        await lockProgram(tx, principal);
        if (!await keyStillActive(tx, principal)) return errorResponse(c, 401, 'UNAUTHORIZED', 'This key is no longer active.');
        const latest = await personalProgramOf(principal, tx);
        const replaced = latest && latest.worker_id !== event.claim_owner;
        return renewAgentChannelEventLease({
          principal,
          executor: tx,
          eventId: event.id,
          signal,
          claimToken,
          leaseMs: replaced ? Math.min(parsed.data.lease_ms ?? STILL_RUNNING_MS, STILL_RUNNING_MS) : parsed.data.lease_ms,
        });
      });
      if (isResponse(renewed)) return renewed;
      if (!renewed) {
        return errorResponse(c, 409, 'STALE_CLAIM', 'The Agent Channel claim is missing, expired, or owned by another worker');
      }
      renewedLeaseExpiresAt = renewed.lease_expires_at ?? null;
      if (renewedLeaseExpiresAt && renewed.updated_at) {
        renewedLeaseMs = Math.max(0, renewedLeaseExpiresAt.getTime() - renewed.updated_at.getTime());
      }
      if (parsed.data.detail) {
        emitTaskProgress(renewed, principal.employee_id, renewed.status);
      }
    }
  }

  const report = (executor?: DbTransaction) => recordConnection(principal, {
    executor,
    status: connectionStatus,
    workerId,
    fromWorker: workerId ?? null,
    lastEventId: parsed.data.event_id ?? null,
    lastError: ['error', 'degraded', 'incompatible'].includes(parsed.data.state)
      ? parsed.data.detail ?? 'Runtime reported a degraded state'
      : null,
    metadata: {
      ...(parsed.data.attestation ? { runtime_attestation: parsed.data.attestation } : {}),
      ...(parsed.data.program_state ? { program_state: parsed.data.program_state } : {}),
    },
  });
  // A progress report already checked the key under the account lock.
  // A sign-in heartbeat or shutdown may race a reset just like a new start.
  const recorded = renewedLeaseExpiresAt || !principal.channel_token_id ? await report() : await db.transaction(async tx => {
    await lockProgram(tx, principal);
    if (!await keyStillActive(tx, principal)) return errorResponse(c, 401, 'UNAUTHORIZED', 'This key is no longer active.');
    const current = await report(tx);
    if (!current.connection && parsed.data.program_state) return programChanged(c, (await personalProgramOf(principal, tx))?.worker_id);
    return current;
  });
  if (isResponse(recorded)) return recorded;
  await recorded.refresh();
  const { connection } = recorded;

  return c.json({
    ok: true,
    state: parsed.data.state,
    detail: parsed.data.detail ?? null,
    lease_ms: renewedLeaseMs,
    lease_expires_at: renewedLeaseExpiresAt ? renewedLeaseExpiresAt.toISOString() : null,
    connection,
  });
});

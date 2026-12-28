import { prepareAgentChannelToken } from './agent-token-material.js';
import { parsePgTimestampUtc } from './pg-timestamp-utc.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import { keyHashing } from './password-hashing.js';
import { and, desc, eq, gt, inArray, isNotNull, isNull, notInArray, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { db, type DbTransaction } from './db.js';
import { personalAgentBlockedSql, channelKeyUseDueSql, channelWorkerId, PERSONAL_PROGRAM_CAPABILITY, programPolls, readIdlePolls, STILL_RUNNING_MS } from './agent-personal-program.js';
import { employeeNotPostingOnlyCondition } from './agent-posting-only.js';
import { currentEmployeeOwnerSql } from './agent-owner-rule.js';
import { readAgentAccessPolicy, type AgentAccessPreset } from './agent-access-policy.js';
import {
  currentTaskAssignmentEventSql,
  readTaskAssignmentRevisionId,
} from './task-assignment-revision.js';
import { answeredRequestSql, canTakeWorkSql, payloadHandedOutSql, remainingWorkSlots } from './agent-daily-limit.js';
import { acceptedAutonomousEventSql } from './agent-work-lease.js';
import {
  agentChannelConnections,
  agentChannelCursors,
  agentChannelDeliveryAttempts,
  agentChannelEvents,
  agentChannelTokens,
  agentEmployees,
  projects,
  tasks,
} from '@deft/db/schema';
import { McpAuthError } from './mcp-token.js';
import { agentMayActOnEventRowWithCteSql, agentMayActOnEventSql, agentPolicyCteSql, ASKER_LOST_ACCESS_REASON, askerAuthoritySql, askerMayStartEventSql, currentAgentChannelEventAuthoritySql } from './agent-channel-authority.js';
import { emitToVisiblePeople } from '../socket.js';
import {
  employeeCanAccessProject,
  employeeProjectAccessAllows,
  loadEmployeeProjectAccess,
} from './mcp-tools/employee-project-access.js';

export const AGENT_CHANNEL_PROTOCOL_VERSION = 'deft.agent_channel.v2';
export const AGENT_CHANNEL_CAPABILITIES = [
  'single_flight_claims',
  'renewable_leases',
  'fencing_tokens',
  'terminal_outcomes',
  'identity_bound_mcp',
  'wiki_memory_sync_v1',
  'runtime_reconciliation_v1',
  'runtime_attestation_v1',
  'autonomous_platform_adapter_v1',
  'accepted_event_rehydration_v1',
  'accepted_event_terminal_reconciliation_v1',
] as const;
export const AGENT_CHANNEL_REQUIRED_RUNTIME_CAPABILITIES = [
  'renewable_leases',
  'fencing_tokens',
  'terminal_outcomes',
  'runtime_reconciliation_v1',
  'runtime_attestation_v1',
] as const;
export const AGENT_CHANNEL_AUTONOMOUS_REQUIRED_RUNTIME_CAPABILITIES = [
  'autonomous_platform_adapter_v1',
  'accepted_event_rehydration_v1',
] as const;
export type AgentChannelAdapterMode = 'supervised_runtime' | 'autonomous_platform';
export const DEFT_RELEASE_VERSION = process.env.DEFT_RELEASE_VERSION || '0.3.0-preview.173';
export const DEFT_BUILD_COMMIT = process.env.DEFT_BUILD_COMMIT || process.env.VCS_REF || 'unknown';
export const DEFT_SCHEMA_HEAD = '0.3.0-preview.172.23';
export const AGENT_CHANNEL_DEFAULT_LEASE_MS = 120_000;
export const AGENT_CHANNEL_MIN_LEASE_MS = 30_000;
export const AGENT_CHANNEL_MAX_LEASE_MS = 600_000;

async function loadActiveAgentChannelTask(orgId: string, taskId: string, executor: Pick<typeof db, 'select'>) {
  const [task] = await executor
    .select({
      project_id: tasks.project_id,
      assignee_id: tasks.assignee_id,
      status: tasks.status,
      metadata: tasks.metadata,
    })
    .from(tasks)
    .innerJoin(projects, and(
      eq(projects.id, tasks.project_id),
      eq(projects.org_id, tasks.org_id),
    ))
    .where(and(
      eq(tasks.id, taskId),
      eq(tasks.org_id, orgId),
      eq(tasks.is_deleted, false),
      eq(projects.is_deleted, false),
    ))
    .limit(1);
  return task ?? null;
}

export async function getActiveAgentChannelRuntimeCorrelation(
  orgId: string,
  employeeId: string,
  autonomousTaskId?: string,
  namedEventId?: string,
): Promise<{ channel_event_id: string; runtime_request_key: string } | null> {
  const trimmedNamedId = typeof namedEventId === 'string' && namedEventId.trim()
    ? namedEventId.trim()
    : null;
  const projectAccess = await loadEmployeeProjectAccess({
    org_id: orgId,
    employee_id: employeeId,
  });
  if (!projectAccess.resolved) throw new McpAuthError(403, 'forbidden', 'The Agent Channel employee is no longer active');

  const rows = await db.select({
    channel_event_id: agentChannelEvents.id,
    runtime_request_key: agentChannelDeliveryAttempts.idempotency_key,
    source_kind: agentChannelEvents.source_kind,
    source_id: agentChannelEvents.source_id,
    current_authority: currentAgentChannelEventAuthoritySql(agentChannelEvents.id),
    asker_authority: askerAuthoritySql(sql`agent_channel_events.id`),
  })
    .from(agentChannelDeliveryAttempts)
    .innerJoin(agentChannelEvents, and(
      eq(agentChannelEvents.id, agentChannelDeliveryAttempts.event_id),
      eq(agentChannelEvents.org_id, agentChannelDeliveryAttempts.org_id),
      eq(agentChannelEvents.agent_employee_id, agentChannelDeliveryAttempts.agent_employee_id),
    ))
    .where(and(
      eq(agentChannelDeliveryAttempts.org_id, orgId),
      eq(agentChannelDeliveryAttempts.agent_employee_id, employeeId),
      eq(agentChannelDeliveryAttempts.direction, 'outbound_runtime'),
      eq(agentChannelDeliveryAttempts.status, 'started'),
      sql`${agentChannelEvents.lease_expires_at} > now()`,
      sql`NOT (${agentChannelEvents.status} = 'cancelled' AND ${agentChannelEvents.error} IS NOT DISTINCT FROM ${ASKER_LOST_ACCESS_REASON})`,
    ))
    .orderBy(desc(agentChannelDeliveryAttempts.created_at))
    .limit(2);
  // A revoked active context must not fall back to a legacy unbound MCP call.
  // When only the asker lost access, unrelated tool calls continue and the
  // stopped-request guard (lib/mcp-tools/stopped-request-guard.ts) blocks
  // writes into that request's place for one hour.
  if (rows.some((row) => !row.current_authority)) {
    throw new McpAuthError(403, 'forbidden', 'The active Agent Channel source is no longer accessible');
  }
  const authorizedRows = rows.filter((row) => row.asker_authority);
  if (
    rows.length === 1
    && authorizedRows.length === 1
    && authorizedRows[0]?.runtime_request_key
    && (!trimmedNamedId || !autonomousTaskId || authorizedRows[0].channel_event_id === trimmedNamedId)
  ) {
    if (authorizedRows[0].source_kind === 'task') {
      const task = authorizedRows[0].source_id
        ? await loadActiveAgentChannelTask(orgId, authorizedRows[0].source_id, db)
        : null;
      if (!task || !employeeProjectAccessAllows(projectAccess, task.project_id)) {
        throw new McpAuthError(403, 'forbidden', 'The active Agent Channel task is no longer accessible');
      }
    }
    return {
      channel_event_id: authorizedRows[0].channel_event_id,
      runtime_request_key: authorizedRows[0].runtime_request_key,
    };
  }
  if ((rows.length > 1 && !trimmedNamedId) || !autonomousTaskId) return null;

  // Drizzle unqualifies columns in single-table projections. Keep this
  // correlation explicit so the inner root cannot shadow the outer event.
  // An accepted assignment that was closed stays refused for one hour unless
  // another open authorized request exists on that task.
  const otherOpenTaskRequestSql = sql`exists (select 1 from agent_channel_events open_task_req
    where open_task_req.org_id = ${orgId}
      and open_task_req.agent_employee_id = ${employeeId}
      and open_task_req.completed_at is null
      and open_task_req.status in ('pending', 'delivered', 'acknowledged', 'running', 'approval_pending')
      and (
        (open_task_req.source_kind = 'task' and open_task_req.source_id = ${autonomousTaskId})
        or open_task_req.payload->>'task_id' = ${autonomousTaskId}
      )
      and ${agentMayActOnEventSql(sql`open_task_req.id`)})`;
  const boundTasks = await db.select({
    status: agentChannelEvents.status,
    current_authority: currentAgentChannelEventAuthoritySql(sql`agent_channel_events.id`),
    asker_authority: askerAuthoritySql(sql`agent_channel_events.id`),
    has_other_open: otherOpenTaskRequestSql,
  })
    .from(agentChannelEvents).where(and(
      eq(agentChannelEvents.org_id, orgId), eq(agentChannelEvents.agent_employee_id, employeeId),
      eq(agentChannelEvents.kind, 'task.assigned'), eq(agentChannelEvents.source_id, autonomousTaskId),
      or(
        and(eq(agentChannelEvents.status, 'acknowledged'), isNull(agentChannelEvents.completed_at), isNull(agentChannelEvents.work_outcome)),
        and(
          eq(agentChannelEvents.status, 'cancelled'), eq(agentChannelEvents.error, ASKER_LOST_ACCESS_REASON), isNotNull(agentChannelEvents.acked_at),
          sql`${agentChannelEvents.outcome_at} > now() - interval '1 hour'`,
          sql`not ${otherOpenTaskRequestSql}`,
        ),
      ),
    )).limit(2);
  if (boundTasks.some((row) => (row.status === 'acknowledged' && !row.current_authority) || (!row.asker_authority && !row.has_other_open))) {
    throw new McpAuthError(403, 'forbidden', 'The accepted Agent Channel source is no longer accessible');
  }

  const accepted = await db.select({ id: agentChannelEvents.id })
    .from(agentChannelEvents)
    .innerJoin(tasks, and(
      eq(tasks.id, agentChannelEvents.source_id),
      eq(tasks.org_id, agentChannelEvents.org_id),
    ))
    .innerJoin(projects, and(
      eq(projects.id, tasks.project_id),
      eq(projects.org_id, tasks.org_id),
    ))
    .innerJoin(agentEmployees, and(
      eq(agentEmployees.id, agentChannelEvents.agent_employee_id),
      eq(agentEmployees.user_id, tasks.assignee_id),
    ))
    .where(and(
      eq(agentChannelEvents.org_id, orgId),
      eq(agentChannelEvents.agent_employee_id, employeeId),
      inArray(agentChannelEvents.kind, ['task.assigned', 'task.commented', 'task.status_changed']),
      eq(agentChannelEvents.source_kind, 'task'),
      eq(agentChannelEvents.source_id, autonomousTaskId),
      eq(agentChannelEvents.status, 'acknowledged'),
      isNotNull(agentChannelEvents.acked_at),
      isNull(agentChannelEvents.completed_at),
      isNull(agentChannelEvents.work_outcome),
      eq(tasks.is_deleted, false),
      eq(projects.is_deleted, false),
      notInArray(tasks.status, ['done', 'cancelled']),
      agentMayActOnEventSql(agentChannelEvents.id),
      ...(projectAccess.unrestricted ? [] : [inArray(tasks.project_id, projectAccess.projectIds)]),
    ))
    .orderBy(
      ...(trimmedNamedId
        ? [sql`CASE WHEN ${agentChannelEvents.id} = ${trimmedNamedId} THEN 0 ELSE 1 END ASC`]
        : []),
      sql`CASE WHEN ${agentChannelEvents.kind} = 'task.assigned' THEN 0 ELSE 1 END ASC`,
      desc(agentChannelEvents.acked_at),
      desc(agentChannelEvents.created_at),
      desc(agentChannelEvents.id),
    )
    .limit(1);
  if (!accepted[0]) return null;
  return {
    channel_event_id: accepted[0].id,
    runtime_request_key: `autonomous:${accepted[0].id}`,
  };
}

function boundedLeaseMs(value?: number) {
  if (!Number.isFinite(value)) return AGENT_CHANNEL_DEFAULT_LEASE_MS;
  return Math.min(Math.max(Math.trunc(value!), AGENT_CHANNEL_MIN_LEASE_MS), AGENT_CHANNEL_MAX_LEASE_MS);
}

function resultRows(result: unknown): Array<Record<string, any>> {
  if (Array.isArray(result)) return result as Array<Record<string, any>>;
  if (result && typeof result === 'object' && 'rows' in result) {
    const rows = (result as { rows?: unknown }).rows;
    return Array.isArray(rows) ? rows as Array<Record<string, any>> : [];
  }
  return [];
}

export type AgentChannelEventKind =
  | 'message.created'
  | 'task.assigned'
  | 'task.commented'
  | 'task.status_changed'
  | 'document.commented'
  | 'approval.resolved'
  | 'certification.challenge'
  | 'heartbeat.tick'
  | 'webhook.triggered'
  | 'runtime.status';

export type PublishAgentChannelEventInput = {
  orgId: string;
  employeeId: string;
  kind: AgentChannelEventKind | string;
  sourceKind?: string | null;
  sourceId?: string | null;
  spaceId?: string | null;
  threadId?: string | null;
  actorUserId?: string | null;
  payload?: Record<string, unknown>;
  idempotencyKey: string;
  /** Run on the caller's transaction (lib/agent-management.ts) instead of a new connection. */
  executor?: Pick<typeof db, 'select' | 'insert'>;
};

export type AgentChannelPrincipal = {
  channel_token_id?: string;
  org_id: string;
  employee_id: string;
  employee_user_id?: string | null;
  employee_slug: string;
  trust_level: 'conservative' | 'standard' | 'autonomous';
  runtime_kind: string;
  owner_user_id?: string | null;
  access_preset?: AgentAccessPreset;
  allowed_user_count?: number;
};

export async function issueAgentChannelToken(params: {
  prepared?: Awaited<ReturnType<typeof prepareAgentChannelToken>>;
  /** Run on the caller's transaction (lib/agent-management.ts) instead of a new connection. */
  executor?: Pick<typeof db, 'select' | 'insert' | 'update' | 'delete'>;
  orgId: string;
  employeeId: string;
  employeeName: string;
  createdBy: string;
  deactivateExisting?: boolean;
}): Promise<{ raw: string; prefix: string; tokenId: string }> {
  const { raw, hash } = params.prepared ?? await prepareAgentChannelToken();
  const prefix = raw.slice(0, 18);
  const exec = params.executor ?? db;

  if (params.deactivateExisting ?? true) {
    await exec
      .update(agentChannelTokens)
      .set({ is_active: false, revoked_at: new Date() })
      .where(
        and(
          eq(agentChannelTokens.org_id, params.orgId),
          eq(agentChannelTokens.agent_employee_id, params.employeeId),
          eq(agentChannelTokens.is_active, true),
        ),
      );
  }

  const [row] = await exec
    .insert(agentChannelTokens)
    .values({
      org_id: params.orgId,
      agent_employee_id: params.employeeId,
      name: `${params.employeeName} Channel Token`,
      token_hash: hash,
      token_prefix: prefix,
      created_by: params.createdBy,
    })
    .returning({ id: agentChannelTokens.id });
  if (!row?.id) throw new Error('issueAgentChannelToken: insert returned no row');

  return { raw, prefix, tokenId: row.id };
}

// Only the expensive comparison is reusable. Read the active row and agent
// every time. Changing either the presented key or its stored hash is a miss.
const verifiedKeys = new Map<string, { digest: Buffer; until: number }>();
const MAX_VERIFIED_KEYS = 512;
const VERIFIED_KEY_MS = 60_000;

/** Rows, by id and hash, that the key of one request does not match. Never kept for another request. */
export type RefusedKeyRows = Map<string, string>;

async function matchesChannelKey(
  bearer: string, row: { token_id: string; token_hash: string }, refused?: RefusedKeyRows,
): Promise<false | 'remembered' | 'compared'> {
  if (refused?.get(row.token_id) === row.token_hash) return false;
  const digest = createHash('sha256').update(row.token_hash).update('\0').update(bearer).digest();
  const recent = verifiedKeys.get(row.token_id);
  if (recent && recent.until > performance.now() && timingSafeEqual(recent.digest, digest)) return 'remembered';
  if (!await keyHashing.compare(bearer, row.token_hash)) {
    refused?.set(row.token_id, row.token_hash);
    return false;
  }
  verifiedKeys.delete(row.token_id);
  if (verifiedKeys.size >= MAX_VERIFIED_KEYS) {
    const oldest = verifiedKeys.keys().next().value;
    if (oldest !== undefined) verifiedKeys.delete(oldest);
  }
  verifiedKeys.set(row.token_id, { digest, until: performance.now() + VERIFIED_KEY_MS });
  return 'compared';
}

async function recordKeyUse(row: { org_id: string; token_id: string }) {
  await db.update(agentChannelTokens)
    .set({ last_used_at: sql`clock_timestamp()` })
    .where(and(eq(agentChannelTokens.org_id, row.org_id), eq(agentChannelTokens.id, row.token_id)));
}

type IdlePoll = Omit<Awaited<ReturnType<typeof readIdlePolls>>[number], 'token_id' | 'token_hash' | 'trust_level'>
  & Pick<AgentChannelPrincipal, 'trust_level'> & { channel_token_id: string };

/** The queue behind a key that may poll. Undefined for any other key: the ordinary path says why. */
export async function findIdlePoll(
  bearer: string, workerId: string, personal: boolean, mode: AgentChannelAdapterMode, refused: RefusedKeyRows,
): Promise<IdlePoll | undefined> {
  if (!bearer.startsWith('deft_ch_') || bearer.length < 18) return undefined;
  for (const row of await readIdlePolls(bearer.slice(0, 18), workerId, personal, mode)) {
    // eslint-disable-next-line no-await-in-loop
    const match = await matchesChannelKey(bearer, row, refused);
    if (!match) continue;
    // A comparison takes a while, and the row was read before it. The key is remembered now, so this reads once more.
    if (match === 'compared') return findIdlePoll(bearer, workerId, personal, mode, refused);
    if (row.record_use) await recordKeyUse(row);
    const { token_id, token_hash: _, trust_level, ...rest } = row;
    return { ...rest, channel_token_id: token_id, trust_level: trust_level as AgentChannelPrincipal['trust_level'] };
  }
  return undefined;
}

export async function resolveAgentChannelBearer(
  bearer: string,
  onUnhealthy?: (agent: Pick<AgentChannelPrincipal, 'org_id' | 'employee_id' | 'employee_slug'>) => Promise<void>,
  refused: RefusedKeyRows = new Map(),
): Promise<AgentChannelPrincipal> {
  if (!bearer?.startsWith('deft_ch_') || bearer.length < 18) {
    throw new McpAuthError(401, 'unauthorized', 'Missing or malformed channel bearer token');
  }

  const candidates = await db
    .select({
      token_id: agentChannelTokens.id,
      record_use: channelKeyUseDueSql,
      token_hash: agentChannelTokens.token_hash,
      employee_id: agentEmployees.id,
      employee_user_id: agentEmployees.user_id,
      employee_slug: agentEmployees.slug,
      org_id: agentEmployees.org_id,
      trust_level: agentEmployees.trust_level,
      runtime_kind: agentEmployees.runtime_kind,
      name: agentEmployees.name,
      unhealthy: agentEmployees.unhealthy,
      is_active: agentEmployees.is_active,
      is_deleted: agentEmployees.is_deleted,
      blocked: personalAgentBlockedSql(),
    })
    .from(agentChannelTokens)
    .innerJoin(agentEmployees, eq(agentChannelTokens.agent_employee_id, agentEmployees.id))
    .where(
      and(
        eq(agentChannelTokens.is_active, true),
        eq(agentChannelTokens.org_id, agentEmployees.org_id),
        eq(agentChannelTokens.token_prefix, bearer.slice(0, 18)),
        isNull(agentChannelTokens.revoked_at),
      ),
    );

  for (const row of candidates) {
    // eslint-disable-next-line no-await-in-loop
    const ok = await matchesChannelKey(bearer, row, refused);
    if (!ok) continue;
    if (row.is_deleted) throw agentRemovedError();
    if (row.unhealthy) {
      // A verified caller may return its own delivery lease even when it can no longer reply.
      await onUnhealthy?.({ org_id: row.org_id, employee_id: row.employee_id, employee_slug: row.employee_slug });
      throw new McpAuthError(403, 'agent_unhealthy',
        `Deft stopped ${row.name} after repeated errors. An owner or admin can restart it on its Usage page.`);
    }
    // Its window stays open and carries on by itself once this is on again.
    if (!row.is_active || row.blocked) throw new McpAuthError(403, 'agent_paused', 'This agent is paused in Deft.');
    if (row.record_use) {
      await recordKeyUse(row);
    }
    return {
      org_id: row.org_id,
      employee_id: row.employee_id,
      employee_user_id: row.employee_user_id,
      channel_token_id: row.token_id,
      employee_slug: row.employee_slug,
      trust_level: row.trust_level as AgentChannelPrincipal['trust_level'],
      runtime_kind: row.runtime_kind,
    };
  }

  // Removing an agent ends its keys. Only someone who held one is told so.
  const ended = await db
    .select({ token_id: agentChannelTokens.id, token_hash: agentChannelTokens.token_hash })
    .from(agentChannelTokens)
    .innerJoin(agentEmployees, eq(agentChannelTokens.agent_employee_id, agentEmployees.id))
    .where(and(
      eq(agentChannelTokens.token_prefix, bearer.slice(0, 18)),
      eq(agentEmployees.is_deleted, true),
    ));
  for (const row of ended) {
    if (refused.get(row.token_id) === row.token_hash) continue;
    // eslint-disable-next-line no-await-in-loop
    if (await keyHashing.compare(bearer, row.token_hash)) throw agentRemovedError();
  }

  throw new McpAuthError(401, 'unauthorized', 'Invalid channel bearer token');
}

function agentRemovedError() {
  return new McpAuthError(401, 'agent_removed', 'This agent was removed from Deft.');
}

export async function publishAgentChannelEvent(input: PublishAgentChannelEventInput) {
  // Every read below goes through the caller's transaction: it already holds
  // one pooled connection, and waiting for a second one can stall the pool.
  const exec = input.executor ?? db;
  if (input.sourceKind === 'task') {
    const task = input.sourceId
      ? await loadActiveAgentChannelTask(input.orgId, input.sourceId, exec)
      : null;
    if (!task || !(await employeeCanAccessProject({
      org_id: input.orgId,
      employee_id: input.employeeId,
    }, task.project_id, exec))) {
      return { event: null, created: false };
    }
    if (input.kind === 'task.assigned') {
      if (task.status === 'done' || task.status === 'cancelled') {
        return { event: null, created: false };
      }
      const expectedAssigneeUserId = typeof input.payload?.assignee_user_id === 'string'
        ? input.payload.assignee_user_id.trim()
        : '';
      if (expectedAssigneeUserId && task.assignee_id !== expectedAssigneeUserId) {
        return { event: null, created: false };
      }
      const expectedRevisionId = typeof input.payload?.assignment_revision_id === 'string'
        ? input.payload.assignment_revision_id.trim()
        : '';
      const currentRevisionId = readTaskAssignmentRevisionId(task.metadata);
      if (expectedRevisionId && currentRevisionId && currentRevisionId !== expectedRevisionId) {
        return { event: null, created: false };
      }
    }
  }

  // A "Post messages only" employee gets no events (lib/agent-posting-only.ts),
  // and no request reaches an agent once the person who made it may not ask.
  const [recipient] = await exec
    .select({ id: agentEmployees.id })
    .from(agentEmployees)
    .where(and(
      eq(agentEmployees.id, input.employeeId),
      eq(agentEmployees.org_id, input.orgId),
      employeeNotPostingOnlyCondition(),
      askerMayStartEventSql({
        orgId: sql`${input.orgId}::text`,
        employeeId: sql`${input.employeeId}::text`,
        kind: sql`${input.kind}::text`,
        sourceId: sql`${input.sourceId ?? null}::text`,
        spaceId: sql`${input.spaceId ?? null}::text`,
        actorId: sql`${input.actorUserId ?? null}::text`,
      }),
    ))
    .limit(1);
  if (!recipient) return { event: null, created: false };

  const id = crypto.randomUUID();
  const insertRows = await exec
    .insert(agentChannelEvents)
    .values({
      id,
      org_id: input.orgId,
      agent_employee_id: input.employeeId,
      kind: input.kind,
      source_kind: input.sourceKind ?? null,
      source_id: input.sourceId ?? null,
      space_id: input.spaceId ?? null,
      thread_id: input.threadId ?? null,
      actor_user_id: input.actorUserId ?? null,
      payload: input.payload ?? {},
      idempotency_key: input.idempotencyKey,
      status: 'pending',
    })
    .onConflictDoNothing({
      target: [
        agentChannelEvents.org_id,
        agentChannelEvents.agent_employee_id,
        agentChannelEvents.idempotency_key,
      ],
    })
    .returning();

  if (insertRows[0]) {
    if (!input.executor) programPolls.notify(input.orgId, input.employeeId);
    return { event: insertRows[0], created: true };
  }

  const [existing] = await exec
    .select()
    .from(agentChannelEvents)
    .where(
      and(
        eq(agentChannelEvents.org_id, input.orgId),
        eq(agentChannelEvents.agent_employee_id, input.employeeId),
        eq(agentChannelEvents.idempotency_key, input.idempotencyKey),
      ),
    )
    .limit(1);

  return { event: existing ?? null, created: false };
}

export async function touchAgentChannelConnection(
  principal: AgentChannelPrincipal,
  opts?: {
    status?: 'connected' | 'degraded' | 'disconnected' | 'incompatible';
    lastEventId?: string | null;
    lastError?: string | null;
    metadata?: Record<string, unknown>;
    workerId?: string | null;
    /** A late answer or sign of life from an earlier window cannot speak for the current one. */
    fromWorker?: string | null;
    fromHeldPoll?: boolean;
    executor?: DbTransaction;
  },
) {
  const executor = opts?.executor ?? db;
  const now = new Date();
  const id = crypto.randomUUID();
  const insertMetadata = {
    ...(opts?.metadata ?? {}),
    ...(opts?.workerId ? { worker_id: opts.workerId, restart_count: 0 } : {}),
  };
  const mergedMetadata = opts?.workerId
    ? sql`(coalesce(${agentChannelConnections.metadata}, '{}'::jsonb) - 'program_reset')
        || ${JSON.stringify(opts.metadata ?? {})}::jsonb
        || jsonb_build_object(
          'worker_id', cast(${opts.workerId} as text),
          'restart_count', case
            when coalesce(${agentChannelConnections.metadata}->>'worker_id', '') <> ''
              and ${agentChannelConnections.metadata}->>'worker_id' <> cast(${opts.workerId} as text)
            then coalesce((${agentChannelConnections.metadata}->>'restart_count')::integer, 0) + 1
            else coalesce((${agentChannelConnections.metadata}->>'restart_count')::integer, 0)
          end,
          'last_restart_at', case
            when coalesce(${agentChannelConnections.metadata}->>'worker_id', '') <> ''
              and ${agentChannelConnections.metadata}->>'worker_id' <> cast(${opts.workerId} as text)
            then cast(${now.toISOString()} as text)
            else ${agentChannelConnections.metadata}->>'last_restart_at'
          end
        )`
    : opts?.metadata
      ? sql`coalesce(${agentChannelConnections.metadata}, '{}'::jsonb) || ${JSON.stringify(opts.metadata)}::jsonb`
      : sql`${agentChannelConnections.metadata}`;
  const [connection] = await executor
    .insert(agentChannelConnections)
    .values({
      id,
      org_id: principal.org_id,
      agent_employee_id: principal.employee_id,
      runtime_kind: principal.runtime_kind,
      status: opts?.status ?? 'connected',
      protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION,
      last_seen_at: sql`clock_timestamp()`,
      last_event_id: opts?.lastEventId ?? null,
      last_error: opts?.lastError ?? null,
      metadata: insertMetadata,
    })
    .onConflictDoUpdate({
      target: [
        agentChannelConnections.org_id,
        agentChannelConnections.agent_employee_id,
      ],
      setWhere: opts?.fromWorker === undefined ? undefined
        : opts.metadata?.program_state === 'not_installed' && opts.status === 'disconnected'
          ? sql`${agentChannelConnections.status} = 'disconnected' OR ${agentChannelConnections.last_seen_at} IS NULL
              OR ${agentChannelConnections.last_seen_at} <= clock_timestamp() - (${STILL_RUNNING_MS} * interval '1 millisecond')`
          : and(
              // An offline report can land between the queue read and this heartbeat.
              opts.fromHeldPoll ? sql`${agentChannelConnections.status} <> 'disconnected'` : undefined,
              sql`NOT (${agentChannelConnections.metadata} ? 'program_reset') AND (
                (${agentChannelConnections.metadata}->'runtime_capabilities' ? ${PERSONAL_PROGRAM_CAPABILITY}) IS NOT TRUE
                OR ${agentChannelConnections.metadata}->>'worker_id' = ${opts.fromWorker})`,
            ),
      set: {
        runtime_kind: principal.runtime_kind,
        status: opts?.status ?? 'connected',
        protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION,
        last_seen_at: sql`clock_timestamp()`,
        last_event_id: opts?.lastEventId ?? sql`${agentChannelConnections.last_event_id}`,
        last_error: opts?.lastError ?? null,
        metadata: mergedMetadata,
        updated_at: now,
      },
    })
    .returning();

  if (connection) {
    // Route presence by people visibility: org members and only guests who
    // share a space with this employee. Error text stays in owner/admin reads.
    let subjectUserId = principal.employee_user_id ?? null;
    if (!subjectUserId) {
      const [emp] = await executor
        .select({ user_id: agentEmployees.user_id })
        .from(agentEmployees)
        .where(and(eq(agentEmployees.id, principal.employee_id), eq(agentEmployees.org_id, principal.org_id)))
        .limit(1);
      subjectUserId = emp?.user_id ?? null;
    }
    if (subjectUserId) {
      emitToVisiblePeople(principal.org_id, subjectUserId, 'agent:presence', {
        employee_id: principal.employee_id,
        status: connection.status,
        runtime_kind: connection.runtime_kind,
        last_seen_at: connection.last_seen_at?.toISOString() ?? now.toISOString(),
        has_error: Boolean(connection.last_error),
      });
    }
  }
  return connection ?? null;
}

/**
 * Free text an employee run produced for one channel event (outcome detail,
 * error) is for readers of the event's source under the
 * employee source rule: the employee's current access to the source and the
 * reader's own access to it. An event without a space or task source has no
 * reader audience; its text stays with owners/admins.
 */
export function channelEventTextAudienceSql(eventId: SQLWrapper, readerUserId: SQLWrapper): SQL {
  return sql`exists (select 1 from agent_channel_events text_event
    where text_event.id = ${eventId}
      and (text_event.space_id is not null or (text_event.source_kind = 'task' and text_event.source_id is not null))
      and ${currentAgentChannelEventAuthoritySql(sql`text_event.id`, readerUserId)})`;
}

export async function updateAgentChannelCursor(params: {
  principal: AgentChannelPrincipal;
  connectionId?: string | null;
  lastDeliveredEventId?: string | null;
  lastAckedEventId?: string | null;
}) {
  const now = new Date();
  const [cursor] = await db
    .insert(agentChannelCursors)
    .values({
      id: crypto.randomUUID(),
      org_id: params.principal.org_id,
      agent_employee_id: params.principal.employee_id,
      connection_id: params.connectionId ?? null,
      last_delivered_event_id: params.lastDeliveredEventId ?? null,
      last_acked_event_id: params.lastAckedEventId ?? null,
    })
    .onConflictDoUpdate({
      target: [
        agentChannelCursors.org_id,
        agentChannelCursors.agent_employee_id,
      ],
      set: {
        connection_id: params.connectionId ?? sql`${agentChannelCursors.connection_id}`,
        last_delivered_event_id: params.lastDeliveredEventId ?? sql`${agentChannelCursors.last_delivered_event_id}`,
        last_acked_event_id: params.lastAckedEventId ?? sql`${agentChannelCursors.last_acked_event_id}`,
        updated_at: now,
      },
    })
    .returning();
  return cursor ?? null;
}

/** A waiting event must be available to the worker under the same rules as a claim. */
export function claimableChannelEventSql(): SQL {
  return sql`(
    NOT ${answeredRequestSql(sql`agent_channel_events`)}
    AND ${agentMayActOnEventSql(sql`agent_channel_events.id`)}
    AND EXISTS (
      SELECT 1
      FROM agent_employees AS scoped_employee
      WHERE scoped_employee.id = agent_channel_events.agent_employee_id
        AND scoped_employee.org_id = agent_channel_events.org_id
        AND scoped_employee.is_active = true
        AND scoped_employee.is_deleted = false
        AND (
          agent_channel_events.source_kind IS DISTINCT FROM 'task'
          OR EXISTS (
            SELECT 1
            FROM tasks AS scoped_task
            WHERE scoped_task.id = agent_channel_events.source_id
              AND scoped_task.org_id = agent_channel_events.org_id
              AND scoped_task.is_deleted = false
              AND EXISTS (
                SELECT 1
                FROM projects AS scoped_project
                WHERE scoped_project.id = scoped_task.project_id
                  AND scoped_project.org_id = scoped_task.org_id
                  AND scoped_project.is_deleted = false
              )
              AND (
                cardinality(COALESCE(scoped_employee.project_ids, ARRAY[]::text[])) = 0
                OR scoped_task.project_id = ANY(scoped_employee.project_ids)
              )
          )
        )
    )
    AND ${currentTaskAssignmentEventSql('agent_channel_events')}
    AND NOT ${acceptedAutonomousEventSql('agent_channel_events')}
    AND (claim_token IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= now())
  )`;
}

export async function listPendingChannelEvents(params: {
  principal: AgentChannelPrincipal;
  limit?: number;
  afterEventId?: string | null;
  workerId: string;
  leaseMs?: number;
  adapterMode?: AgentChannelAdapterMode;
  onlyKind?: 'certification.challenge';
  executor?: DbTransaction;
  beforeClaim?: () => void;
}) {
  const executor = params.executor ?? db;
  const limit = Math.min(Math.max(params.limit ?? 25, 1), 100);
  const workerId = channelWorkerId(params.workerId);
  if (!workerId) throw new Error('Agent Channel workerId is required');
  const leaseMs = boundedLeaseMs(params.leaseMs);
  let afterCreatedAt: Date | null = null;

  if (params.afterEventId) {
    const [cursorEvent] = await executor
      .select({ created_at: agentChannelEvents.created_at })
      .from(agentChannelEvents)
      .where(
        and(
          eq(agentChannelEvents.id, params.afterEventId),
          eq(agentChannelEvents.org_id, params.principal.org_id),
          eq(agentChannelEvents.agent_employee_id, params.principal.employee_id),
        ),
      )
      .limit(1);
    afterCreatedAt = cursorEvent?.created_at ?? null;
  }

  const claimToken = crypto.randomUUID();
  // Use the column encoder so the timestamp stays in UTC on non-UTC workers.
  const cursorFilter = afterCreatedAt
    ? sql`AND ${gt(agentChannelEvents.created_at, afterCreatedAt)}`
    : sql``;
  const kindFilter = params.onlyKind === 'certification.challenge'
    ? sql`AND agent_channel_events.kind = ${params.onlyKind}`
    : sql``;
  const stateFilter = params.adapterMode === 'autonomous_platform'
    ? sql`AND agent_channel_events.status IN ('pending', 'delivered')`
    : sql`AND agent_channel_events.status IN ('pending', 'delivered', 'acknowledged', 'running', 'approval_pending')`;
  const leaseFilter = sql`AND (agent_channel_events.claim_token IS NULL OR agent_channel_events.lease_expires_at IS NULL OR agent_channel_events.lease_expires_at <= now())`;
  // Agents ask every second, and mostly nothing waits. Planning the claim below costs far more than running it,
  // so first look for any row it could take. This only skips work: every rule is still decided by the claim.
  const candidates = await executor.execute(sql`
    SELECT 1 FROM agent_channel_events
    WHERE agent_channel_events.org_id = ${params.principal.org_id}
      AND agent_channel_events.agent_employee_id = ${params.principal.employee_id}
      ${stateFilter}
      ${kindFilter}
      ${leaseFilter}
      ${cursorFilter}
    LIMIT 1
  `);
  if (resultRows(candidates).length === 0) return [];
  const claim = async (tx: DbTransaction) => {
    const slots = params.onlyKind ? limit : await remainingWorkSlots(tx, params.principal.org_id, params.principal.employee_id);
    // The cursor and daily budget locks can outlast the HTTP caller.
    params.beforeClaim?.();
    return tx.execute(sql`
    WITH agent_ctx AS MATERIALIZED (
      ${agentPolicyCteSql(sql`${params.principal.org_id}`, sql`${params.principal.employee_id}`, { requireActiveNotPostingOnly: true })}
    ),
    claimable AS (
      SELECT agent_channel_events.id
      FROM agent_channel_events
      JOIN agent_ctx
        ON agent_ctx.id = agent_channel_events.agent_employee_id
       AND agent_ctx.org_id = agent_channel_events.org_id
      WHERE agent_channel_events.org_id = ${params.principal.org_id}
        AND agent_channel_events.agent_employee_id = ${params.principal.employee_id}
        AND ${canTakeWorkSql(sql`agent_channel_events`, sql`agent_ctx`, sql`NOT ${answeredRequestSql(sql`agent_channel_events`)}`)}
        ${stateFilter}
        ${slots ? kindFilter : sql`AND agent_channel_events.kind = 'certification.challenge'`}
        ${leaseFilter}
        ${cursorFilter}
        AND ${currentTaskAssignmentEventSql('agent_channel_events')}
        AND NOT ${acceptedAutonomousEventSql('agent_channel_events')}
        AND ${agentMayActOnEventRowWithCteSql('agent_channel_events', 'agent_ctx')}
      ORDER BY agent_channel_events.created_at ASC, agent_channel_events.id ASC
      LIMIT ${Math.min(limit, slots || limit)}
      FOR UPDATE OF agent_channel_events SKIP LOCKED
    )
    UPDATE agent_channel_events AS event
    SET status = CASE WHEN event.status = 'pending' THEN 'delivered' ELSE event.status END,
        delivered_at = COALESCE(event.delivered_at, now()),
        delivery_count = event.delivery_count + 1,
        claim_owner = ${workerId},
        claim_token = ${claimToken},
        claimed_at = now(),
        lease_expires_at = now() + (${leaseMs} * interval '1 millisecond'),
        payload = ${payloadHandedOutSql(sql`event`)},
        updated_at = now()
    FROM claimable
    WHERE event.id = claimable.id
    RETURNING event.*
    `);
  };
  const result = params.executor ? await claim(params.executor) : await db.transaction(claim);

  return resultRows(result).map(decodeChannelEvent).sort((left, right) =>
    left.created_at.getTime() - right.created_at.getTime() || left.id.localeCompare(right.id));
}

function decodeChannelEvent(row: Record<string, unknown>): typeof agentChannelEvents.$inferSelect {
  const created_at = parsePgTimestampUtc(row.created_at);
  const updated_at = parsePgTimestampUtc(row.updated_at);
  if (!created_at || !updated_at) throw new Error('Invalid channel event timestamps');
  return {
    ...row, created_at, updated_at,
    delivered_at: parsePgTimestampUtc(row.delivered_at),
    claimed_at: parsePgTimestampUtc(row.claimed_at),
    lease_expires_at: parsePgTimestampUtc(row.lease_expires_at),
    acked_at: parsePgTimestampUtc(row.acked_at),
    completed_at: parsePgTimestampUtc(row.completed_at),
    failed_at: parsePgTimestampUtc(row.failed_at),
    outcome_at: parsePgTimestampUtc(row.outcome_at),
  } as typeof agentChannelEvents.$inferSelect;
}

export function hasActiveAgentChannelClaim(
  event: Pick<typeof agentChannelEvents.$inferSelect, 'claim_token' | 'lease_expires_at'>,
  claimToken: string | null | undefined,
  now = new Date(),
) {
  return Boolean(
    claimToken
    && event.claim_token === claimToken
    && (parsePgTimestampUtc(event.lease_expires_at)?.getTime() ?? 0) > now.getTime(),
  );
}

export async function renewAgentChannelEventLease(params: {
  principal: AgentChannelPrincipal;
  eventId: string;
  claimToken: string;
  leaseMs?: number;
  signal?: 'running' | 'approval_pending';
  executor?: DbTransaction;
}) {
  const leaseMs = boundedLeaseMs(params.leaseMs);
  // Evaluate the monotonic transition on the locked row, including after a concurrent UPDATE.
  const progress = params.signal ? sql`
        status = CASE WHEN status = 'approval_pending' THEN status ELSE ${params.signal} END,
        delivered_at = COALESCE(delivered_at, now()),
        acked_at = COALESCE(acked_at, now()),` : sql``;
  const result = await (params.executor ?? db).execute(sql`
    UPDATE agent_channel_events
    SET lease_expires_at = clock_timestamp() + (${leaseMs} * interval '1 millisecond'),${progress}
        updated_at = clock_timestamp()
    WHERE id = ${params.eventId}
      AND org_id = ${params.principal.org_id}
      AND agent_employee_id = ${params.principal.employee_id}
      AND status IN ('delivered', 'acknowledged', 'running', 'approval_pending')
      AND claim_token = ${params.claimToken}
      AND lease_expires_at > clock_timestamp()
      AND ${agentMayActOnEventSql(sql`agent_channel_events.id`)}
      AND ${currentTaskAssignmentEventSql('agent_channel_events')}
    RETURNING *
  `);
  const [row] = resultRows(result);
  return row ? decodeChannelEvent(row) : null;
}

export async function getAgentChannelPrincipal(employeeId: string, orgId: string): Promise<AgentChannelPrincipal | null> {
  const [employee] = await db
    .select({
      id: agentEmployees.id,
      user_id: agentEmployees.user_id,
      org_id: agentEmployees.org_id,
      slug: agentEmployees.slug,
      trust_level: agentEmployees.trust_level,
      runtime_kind: agentEmployees.runtime_kind,
      ownerId: currentEmployeeOwnerSql(orgId),
      heartbeat_overrides: agentEmployees.heartbeat_overrides,
      project_ids: agentEmployees.project_ids,
      is_active: agentEmployees.is_active,
      is_deleted: agentEmployees.is_deleted,
      blocked: personalAgentBlockedSql(),
    })
    .from(agentEmployees)
    .where(and(eq(agentEmployees.id, employeeId), eq(agentEmployees.org_id, orgId)))
    .limit(1);

  if (!employee || !employee.is_active || employee.is_deleted || employee.blocked) return null;
  const accessPolicy = readAgentAccessPolicy(employee);
  return {
    org_id: employee.org_id,
    employee_id: employee.id,
    employee_user_id: employee.user_id,
    employee_slug: employee.slug,
    trust_level: employee.trust_level as AgentChannelPrincipal['trust_level'],
    runtime_kind: employee.runtime_kind,
    owner_user_id: employee.ownerId,
    access_preset: accessPolicy.preset,
    allowed_user_count: accessPolicy.allowed_user_ids.length,
  };
}

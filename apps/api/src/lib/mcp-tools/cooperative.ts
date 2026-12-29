/**
 * Self-hosted v1 — cooperative-knowledge + control MCP tools.
 *
 * Nine tools live here:
 *
 *   ── Cooperative knowledge (aspirational, no trust gating) ──
 *   record_conversation_turn  — inbound message the agent handled
 *   record_decision           — a choice the agent made with rationale
 *   record_outcome            — success/failure of an action taken
 *   record_reasoning_step     — an internal reasoning beat
 *   record_action_attempt     — an action the agent tried (approved or not)
 *   record_progress           — a bounded, task-linked employee milestone
 *
 *   ── Control surface (maps onto existing primitives) ──
 *   request_human_approval    — queue an agent_actions row for a human
 *   poll_pending_work         — what's pending for this employee
 *   ping_alive                — bump last_heartbeat_at
 *
 * The five general `record_*` tools append to `agent_cooperative_log` with the
 * same shape: summary + metadata + optional session_turn_id. They don't
 * gate on trust level — the point is to receive the agent's voice
 * verbatim. `record_progress` uses the same log with a stricter, correlated,
 * secret-safe contract and mirrors the milestone into task activity.
 *
 * The three control tools reuse primitives that already exist: agent
 * heartbeat timestamps (`ping_alive`), the agent_actions approval queue
 * (`request_human_approval` and `poll_pending_work`). That keeps the
 * self-hosted surface consistent with the native agent's action log.
 */
import { createHash } from 'node:crypto';
import { and, eq, inArray, isNull, notInArray, or, sql } from 'drizzle-orm';
import { actionPlanRoomsReadableSql } from '../plan-room-access.js';
import { db } from '../db.js';
import { currentEmployeeOwnerSql } from '../agent-owner-rule.js';
import { personalWorkAllowedSql } from '../agent-personal-work.js';
import { actionAskerAuthoritySql, currentAgentActionSourceAuthoritySql } from '../agent-channel-authority.js';
import { currentPendingTaskAssignmentActionSql } from '../task-assignment-revision.js';
import { documentTextParamsForViewer } from '../document-draft-params.js';
import { refreshDeliveryLines } from '../agent-delivery-line.js';
import {
  agentActions,
  agentChannelEvents,
  agentCooperativeLog,
  agentEmployees,
  taskActivity,
} from '@deft/db/schema';
import type { ToolContext, ToolResult } from './types.js';
import { errorResult, textResult } from './types.js';
import { citedMessageError, citedMessageRefusal, employeeCanReadCitedMessage } from './cited-message.js';
import { canReadTask } from './attachments.js';
import { roomToolRefusal } from './room-writes.js';
import { workForRoomSql } from './room-reads.js';
import { normalizeMcpApprovalAction } from '../mcp-approval-actions.js';
import { askedInValues, unansweredActionSql } from './request-space.js';
import { citedWikiSourceRefusal, wikiCreateProposalTarget, wikiTargetUnavailableResult, wikiUpdateProposalTarget } from './wiki-create.js';
import { waitingInAgentProjectsSql } from './employee-project-access.js';
import { loadAccessibleTaskForEmployee, projectForNewTask, taskReplyCommentRefusal } from './writes.js';
import { raiseApprovalAttention } from '../speed-inbox-refresh.js';
import { taskBasisValues } from '../task-proposal-basis.js';
import { emitTaskAgentProgress } from '../../socket.js';
import {
  upsertAttentionItem,
  type AttentionDraft,
} from '../attention.js';
import {
  cancelUnifiedWorkLease,
  claimManualPendingActions,
  filterUnclaimedChannelWork,
  loadActiveLeasedWorkRefs,
  ownNamedEventActionMatchSql,
  ownNamedEventActionOrUnboundWorkSql,
  renewUnifiedWorkLease,
  resolveOwnNamedChannelEvent,
  triggerOfferedSql,
  waitingWorkOrder,
} from '../agent-work-lease.js';
import { ownEventWorkItemForUnread } from './documents.js';

// ─── Cooperative knowledge ────────────────────────────────────────────────

type RecordArgs = {
  summary?: string;
  metadata?: Record<string, unknown> | null;
  session_turn_id?: string | null;
  idempotency_key?: string | null;
};

type ProgressArgs = {
  task_id?: string;
  summary?: string;
  status?: 'working' | 'retrying' | 'waiting_human' | 'needs_human' | 'blocked' | 'approval_pending';
  idempotency_key?: string;
  artifact_refs?: Array<{
    kind?: string;
    label?: string;
    reference?: string;
  }>;
};

export const PROGRESS_STATUSES = new Set([
  'working',
  'retrying',
  'waiting_human',
  'needs_human',
  'blocked',
  'approval_pending',
]);
const CREDENTIAL_LIKE_TEXT = /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)\s*[:=]/i;
const SAFE_ARTIFACT_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,499}$/;

function progressDigest(ctx: ToolContext, eventId: string, idempotencyKey: string): string {
  return `sha256:${createHash('sha256')
    .update(`${ctx.org_id}\u0000${ctx.employee_id}\u0000${eventId}\u0000${idempotencyKey}`)
    .digest('hex')}`;
}

export function cooperativeRecordDigest(
  orgId: string,
  employeeId: string,
  kind: string,
  idempotencyKey: string,
): string {
  return `sha256:${createHash('sha256')
    .update(`${orgId}\u0000${employeeId}\u0000${kind}\u0000${idempotencyKey}`)
    .digest('hex')}`;
}

export function progressAssistanceDraft(params: {
  orgId: string;
  userId: string | null;
  employeeId: string;
  employeeName: string;
  eventId: string;
  taskId: string;
  summary: string;
  status: string;
  idempotencyDigest: string;
}): AttentionDraft | null {
  if (
    !params.userId
    || !['waiting_human', 'needs_human', 'blocked'].includes(params.status)
  ) return null;
  return {
    orgId: params.orgId,
    userId: params.userId,
    kind: 'agent_assistance',
    lane: 'needs_you',
    priority: params.status === 'blocked' ? 'high' : 'normal',
    dedupeKey: `agent-assistance:${params.eventId}`,
    sourceType: 'agent_channel_event',
    sourceId: params.eventId,
    sourceEventId: `agent-progress-assistance:${params.idempotencyDigest}`,
    title: `${params.employeeName} needs help with a task`,
    body: params.summary,
    link: `/tasks?task=${encodeURIComponent(params.taskId)}`,
    metadata: {
      task_id: params.taskId,
      agent_employee_id: params.employeeId,
      channel_event_id: params.eventId,
      progress_status: params.status,
    },
  };
}

function safeArtifactReference(value: string): string | null {
  const trimmed = value.trim().slice(0, 500);
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      if (url.username || url.password || CREDENTIAL_LIKE_TEXT.test(url.pathname)) return null;
      url.search = '';
      url.hash = '';
      return url.toString().slice(0, 500);
    } catch {
      return null;
    }
  }
  if (CREDENTIAL_LIKE_TEXT.test(trimmed)) return null;
  return SAFE_ARTIFACT_REFERENCE.test(trimmed) ? trimmed : null;
}

function boundedArtifacts(value: ProgressArgs['artifact_refs']) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 10).flatMap((candidate) => {
    if (!candidate || typeof candidate !== 'object') return [];
    const kind = typeof candidate.kind === 'string' ? candidate.kind.trim().slice(0, 64) : '';
    const label = typeof candidate.label === 'string' ? candidate.label.trim().slice(0, 200) : '';
    const reference = typeof candidate.reference === 'string'
      ? safeArtifactReference(candidate.reference)
      : null;
    if (!kind || !label || !reference || CREDENTIAL_LIKE_TEXT.test(kind) || CREDENTIAL_LIKE_TEXT.test(label)) return [];
    return [{ kind, label, reference }];
  });
}

/**
 * Persist one meaningful, task-linked milestone for the currently executing
 * Agent Channel event. Supervised runtimes inherit the active lease. An
 * autonomous platform runtime may identify one of its own accepted task
 * assignments; the MCP bearer and Agent Channel row still bind organization,
 * employee, and task ownership server-side.
 */
export async function recordProgress(args: ProgressArgs, ctx: ToolContext): Promise<ToolResult> {
  const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
  const idempotencyKey = typeof args.idempotency_key === 'string' ? args.idempotency_key.trim() : '';
  const status = args.status ?? 'working';
  if (!summary || summary.length > 600) {
    return errorResult('summary is required and must be at most 600 characters');
  }
  if (CREDENTIAL_LIKE_TEXT.test(summary)) {
    return errorResult('summary must not contain credentials or secrets');
  }
  if (typeof status !== 'string' || !PROGRESS_STATUSES.has(status)) {
    return errorResult('status must be one of working, retrying, waiting_human, needs_human, blocked, or approval_pending');
  }
  if (!idempotencyKey || idempotencyKey.length > 300) {
    return errorResult('idempotency_key is required and must be at most 300 characters');
  }
  if (!ctx.channel_event_id || !ctx.runtime_request_key) {
    return errorResult('record_progress requires an active Agent Channel assignment');
  }

  const eventId = ctx.channel_event_id;
  const digest = progressDigest(ctx, eventId, idempotencyKey);
  const artifacts = boundedArtifacts(args.artifact_refs);
  const recorded = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-progress:${digest}`}, 0))`);
    const [event] = await tx.select({
      id: agentChannelEvents.id,
      org_id: agentChannelEvents.org_id,
      employee_id: agentChannelEvents.agent_employee_id,
      source_kind: agentChannelEvents.source_kind,
      source_id: agentChannelEvents.source_id,
      status: agentChannelEvents.status,
      actor_user_id: agentChannelEvents.actor_user_id,
      employee_name: agentEmployees.name,
      employee_owner_id: currentEmployeeOwnerSql(ctx.org_id),
    }).from(agentChannelEvents).innerJoin(
      agentEmployees,
      and(
        eq(agentEmployees.id, agentChannelEvents.agent_employee_id),
        eq(agentEmployees.org_id, agentChannelEvents.org_id),
      ),
    ).where(and(
      eq(agentChannelEvents.id, eventId),
      eq(agentChannelEvents.org_id, ctx.org_id),
      eq(agentChannelEvents.agent_employee_id, ctx.employee_id),
      personalWorkAllowedSql({ kind: 'event', id: agentChannelEvents.id }),
    )).limit(1);
    if (!event || event.source_kind !== 'task' || !event.source_id) {
      return { error: 'record_progress is only available for an active task assignment' } as const;
    }
    // The server can also infer an assignment without a task argument.
    if (ctx.room && !(await canReadTask(event.source_id, ctx, tx))) return { error: 'Task not found' } as const;
    if (['completed', 'failed', 'cancelled'].includes(event.status)) {
      return { error: 'record_progress cannot append to a terminal assignment' } as const;
    }
    const assistanceDraft = progressAssistanceDraft({
      orgId: ctx.org_id,
      userId: event.actor_user_id ?? event.employee_owner_id,
      employeeId: ctx.employee_id,
      employeeName: event.employee_name,
      eventId,
      taskId: event.source_id,
      summary,
      status,
      idempotencyDigest: digest,
    });

    const [existing] = await tx.select({
      id: agentCooperativeLog.id,
      created_at: agentCooperativeLog.created_at,
    }).from(agentCooperativeLog).where(and(
      eq(agentCooperativeLog.org_id, ctx.org_id),
      eq(agentCooperativeLog.employee_id, ctx.employee_id),
      eq(agentCooperativeLog.kind, 'milestone'),
      sql`${agentCooperativeLog.metadata}->>'idempotency_digest' = ${digest}`,
      sql`${agentCooperativeLog.metadata}->>'channel_event_id' = ${eventId}`,
    )).limit(1);
    if (existing) {
      return {
        replayed: true,
        log_id: existing.id,
        task_id: event.source_id,
        recorded_at: existing.created_at,
        assistance_draft: assistanceDraft,
      } as const;
    }

    if (ctx.replayOnly) return { error: ctx.replayOnly } as const;
    const [log] = await tx.insert(agentCooperativeLog).values({
      org_id: ctx.org_id,
      employee_id: ctx.employee_id,
      kind: 'milestone',
      summary,
      metadata: {
        status,
        task_id: event.source_id,
        channel_event_id: eventId,
        runtime_request_key: ctx.runtime_request_key,
        idempotency_digest: digest,
        artifacts,
      },
      session_turn_id: ctx.runtime_request_key,
    }).returning({ id: agentCooperativeLog.id, created_at: agentCooperativeLog.created_at });
    const [activity] = await tx.insert(taskActivity).values({
      org_id: ctx.org_id,
      task_id: event.source_id,
      user_id: null,
      action: 'agent_progress',
      field: 'progress',
      old_value: status,
      new_value: summary,
      acting_agent_employee_id: ctx.employee_id,
    }).returning({ id: taskActivity.id });
    return {
      replayed: false,
      log_id: log!.id,
      activity_id: activity!.id,
      task_id: event.source_id,
      recorded_at: log!.created_at,
      assistance_draft: assistanceDraft,
    } as const;
  });

  if ('error' in recorded && typeof recorded.error === 'string') return errorResult(recorded.error);
  if (!ctx.replayOnly && recorded.assistance_draft) {
    try {
      await upsertAttentionItem(recorded.assistance_draft);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return errorResult(
        `progress milestone was saved but the assistance request failed: ${message}. Retry with the same idempotency_key.`,
      );
    }
  }
  if (!recorded.replayed) {
    // Neutral progress to the org; readers of the task get the milestone
    // summary from the audience-checked task read.
    try {
      emitTaskAgentProgress(ctx.org_id, {
        task_id: recorded.task_id,
        agent_employee_id: ctx.employee_id,
        step_index: 0,
        total_steps: 1,
        step_description: 'Agent employee activity updated',
        status: status === 'working' || status === 'retrying'
          ? 'started'
          : status === 'waiting_human'
            ? 'needs_human'
            : status,
      });
    } catch (error) {
      console.warn('[record_progress] progress broadcast failed');
    }
  }

  const { assistance_draft: _assistanceDraft, ...result } = recorded;
  return textResult({
    ok: true,
    kind: 'milestone',
    status,
    assistance_requested: Boolean(recorded.assistance_draft),
    ...result,
  });
}

async function appendLog(
  ctx: ToolContext,
  kind:
    | 'conversation_turn'
    | 'decision'
    | 'outcome'
    | 'reasoning_step'
    | 'action_attempt',
  args: RecordArgs,
): Promise<ToolResult> {
  const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
  if (!summary) {
    return errorResult('summary is required');
  }
  const idempotencyKey = typeof args.idempotency_key === 'string'
    ? args.idempotency_key.trim()
    : '';
  if (idempotencyKey.length > 300) {
    return errorResult('idempotency_key must be at most 300 characters');
  }
  if (!idempotencyKey && ctx.replayOnly) return errorResult(ctx.replayOnly);
  if (!idempotencyKey) {
    const [row] = await db
      .insert(agentCooperativeLog)
      .values({
        org_id: ctx.org_id,
        employee_id: ctx.employee_id,
        kind,
        summary,
        metadata: args.metadata ?? null,
        session_turn_id: args.session_turn_id ?? null,
      })
      .returning({ id: agentCooperativeLog.id, created_at: agentCooperativeLog.created_at });
    return textResult({
      ok: true,
      id: row!.id,
      kind,
      replayed: false,
      recorded_at: row!.created_at,
    });
  }

  const digest = cooperativeRecordDigest(
    ctx.org_id,
    ctx.employee_id,
    kind,
    idempotencyKey,
  );
  const recorded = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-cooperative:${digest}`}, 0))`);
    const [existing] = await tx.select({
      id: agentCooperativeLog.id,
      created_at: agentCooperativeLog.created_at,
    }).from(agentCooperativeLog).where(and(
      eq(agentCooperativeLog.org_id, ctx.org_id),
      eq(agentCooperativeLog.employee_id, ctx.employee_id),
      eq(agentCooperativeLog.kind, kind),
      sql`${agentCooperativeLog.metadata}->>'idempotency_digest' = ${digest}`,
    )).limit(1);
    if (existing) return { ...existing, replayed: true };
    if (ctx.replayOnly) return null;

    const [row] = await tx.insert(agentCooperativeLog).values({
      org_id: ctx.org_id,
      employee_id: ctx.employee_id,
      kind,
      summary,
      metadata: { ...(args.metadata ?? {}), idempotency_digest: digest },
      session_turn_id: args.session_turn_id ?? null,
    }).returning({ id: agentCooperativeLog.id, created_at: agentCooperativeLog.created_at });
    return { ...row!, replayed: false };
  });
  if (!recorded) return errorResult(ctx.replayOnly!);
  return textResult({
    ok: true,
    id: recorded.id,
    kind,
    replayed: recorded.replayed,
    recorded_at: recorded.created_at,
  });
}

export const recordConversationTurn = (args: RecordArgs, ctx: ToolContext) =>
  appendLog(ctx, 'conversation_turn', args);

export const recordDecision = (args: RecordArgs, ctx: ToolContext) =>
  appendLog(ctx, 'decision', args);

export const recordOutcome = (args: RecordArgs, ctx: ToolContext) =>
  appendLog(ctx, 'outcome', args);

export const recordReasoningStep = (args: RecordArgs, ctx: ToolContext) =>
  appendLog(ctx, 'reasoning_step', args);

export const recordActionAttempt = (args: RecordArgs, ctx: ToolContext) =>
  appendLog(ctx, 'action_attempt', args);

// ─── Control ──────────────────────────────────────────────────────────────

export async function requestHumanApproval(
  args: {
    action?: string;
    summary?: string;
    params?: Record<string, unknown> | null;
  },
  ctx: ToolContext,
): Promise<ToolResult> {
  const action = typeof args.action === 'string' ? args.action.trim() : '';
  const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
  if (!action || !summary) {
    return errorResult('action and summary are required');
  }

  const normalized = normalizeMcpApprovalAction(
    action,
    args.params ?? {},
    ctx.employee_slug,
  );
  if (!normalized.ok) {
    return errorResult(normalized.error);
  }
  const refusal = await roomToolRefusal(normalized.action, normalized.params, ctx);
  if (refusal) return errorResult(refusal);

  if (normalized.action === 'task_update') {
    // As task_update itself does: a change is proposed only for a task the agent works with.
    const taskId = typeof normalized.params.task_id === 'string' ? normalized.params.task_id : '';
    if (!(await loadAccessibleTaskForEmployee(taskId, ctx))) return errorResult(ctx.room ? 'Task not found' : `task_update: task ${taskId} not found`);
    const duplicate = await taskReplyCommentRefusal(normalized.params, ctx);
    if (duplicate) return duplicate;
  }
  // A wiki update is frozen to the page revision this employee may update
  // now; a wiki create to the slug it will be created at.
  const frozenWikiTarget = normalized.action === 'wiki_update'
    ? await wikiUpdateProposalTarget(normalized.params, ctx.org_id, ctx.employee_id)
    : normalized.action === 'wiki_create' ? await wikiCreateProposalTarget(normalized.params, ctx.org_id, ctx.employee_id) : null;
  if ((normalized.action === 'wiki_update' || normalized.action === 'wiki_create') && !frozenWikiTarget) {
    return wikiTargetUnavailableResult(normalized.action);
  }
  if (normalized.action === 'wiki_update' || normalized.action === 'wiki_create') {
    const roomRefusal = await citedWikiSourceRefusal(normalized.action, normalized.params,
      normalized.action === 'wiki_update'
        ? (frozenWikiTarget as NonNullable<Awaited<ReturnType<typeof wikiUpdateProposalTarget>>>).page
        : null,
      ctx);
    if (roomRefusal) return roomRefusal;
  }

  // As task_create itself does: the project is settled now, not when it is approved.
  let taskProject: { project_id: string } | null = null, projectName: string | undefined;
  if (normalized.action === 'task_create') {
    const project = await projectForNewTask(ctx, normalized.params);
    if ('refusal' in project) return errorResult(project.refusal);
    taskProject = { project_id: project.projectId };
    projectName = project.projectName;
    delete normalized.params.project_name;
  }

  const [emp] = await db
    .select({
      user_id: agentEmployees.user_id,
    })
    .from(agentEmployees)
    .where(
      and(
        eq(agentEmployees.id, ctx.employee_id),
        eq(agentEmployees.org_id, ctx.org_id),
      ),
    )
    .limit(1);
  if (!emp) {
    return errorResult('employee lookup failed');
  }

  const requestedSourceMessageId = typeof normalized.params.source_message_id === 'string'
    ? normalized.params.source_message_id.trim()
    : '';
  let sourceMessageId: string | null = null;
  if (requestedSourceMessageId) {
    const refusal = await citedMessageRefusal(ctx, requestedSourceMessageId);
    if (refusal) return citedMessageError(refusal);
    sourceMessageId = await employeeCanReadCitedMessage(ctx.org_id, emp.user_id, requestedSourceMessageId)
      ? requestedSourceMessageId
      : null;
  }

  const [row] = await db
    .insert(agentActions)
    .values({
      ...(frozenWikiTarget || normalized.action === 'memory_update' ? askedInValues(ctx, frozenWikiTarget?.values.before_state) : {}),
      ...await taskBasisValues(db, normalized.action, normalized.params, ctx.org_id),
      org_id: ctx.org_id,
      user_id: emp.user_id,
      agent_employee_id: ctx.employee_id,
      channel_event_id: ctx.channel_event_id,
      runtime_request_key: ctx.runtime_request_key,
      message_id: sourceMessageId,
      source: 'mcp',
      action: normalized.action,
      params: {
        ...normalized.params,
        ...taskProject,
        summary,
        requested_by_agent: ctx.employee_slug,
      },
      approval_tier: 'full',
      approval_status: 'pending',
    })
    .returning({ id: agentActions.id });

  await raiseApprovalAttention(ctx.org_id, row!.id);
  return textResult({
    ok: true,
    action_id: row!.id,
    status: 'pending',
    ...(projectName ? { project_name: projectName } : {}),
    message:
      'Queued for human review. Poll `poll_pending_work` to check for a ' +
      'resolution.',
  });
}

export async function pollPendingWork(
  args: { limit?: number } | unknown,
  ctx: ToolContext,
): Promise<ToolResult> {
  console.warn('[mcp] poll_pending_work is deprecated; use fetch_unread (returns both unread messages + pending actions)');
  const requestedLimit =
    args && typeof args === 'object' && 'limit' in args && typeof (args as { limit?: unknown }).limit === 'number'
      ? (args as { limit: number }).limit
      : 25;
  const limit = Math.min(Math.max(1, Number.isFinite(requestedLimit) ? Math.trunc(requestedLimit) : 25), 100);

  // Load active leases FIRST so SQL exclusion runs before pagination limit
  // and newer leased items never hide older available work.
  const ownEvent = await resolveOwnNamedChannelEvent(ctx);
  const leased = await loadActiveLeasedWorkRefs(ctx.org_id, ctx.employee_id, new Date(), true, ownEvent?.id);
  const leasedActionIds = [...leased.actionIds];
  const leasedEventIds = [...leased.eventIds];
  const leasedMessageIds = [...leased.messageIds];

  const baseWhere = and(
    eq(agentActions.org_id, ctx.org_id),
    eq(agentActions.agent_employee_id, ctx.employee_id),
    eq(agentActions.approval_status, 'pending'),
    currentAgentActionSourceAuthoritySql(),
    actionAskerAuthoritySql(),
    currentPendingTaskAssignmentActionSql(),
    personalWorkAllowedSql({ kind: 'action' }),
    // A step of a plan whose creator lost one of its rooms is not
    // offered (DFX3), as a person no longer sees it.
    actionPlanRoomsReadableSql(),
    workForRoomSql(ctx),
    waitingInAgentProjectsSql(ctx.employee_id),
    triggerOfferedSql(),
    unansweredActionSql(ownEvent?.id),
  );

  const leaseExclusionConditions = [
    ...(leasedActionIds.length > 0 ? [notInArray(agentActions.id, leasedActionIds)] : []),
    ...(leasedEventIds.length > 0
      ? [or(isNull(agentActions.channel_event_id), notInArray(agentActions.channel_event_id, leasedEventIds))]
      : []),
    ...(leasedMessageIds.length > 0
      ? [or(isNull(agentActions.message_id), notInArray(agentActions.message_id, leasedMessageIds))]
      : []),
  ];

  const leaseMatchConditions = [
    ...(leasedActionIds.length > 0 ? [inArray(agentActions.id, leasedActionIds)] : []),
    ...(leasedEventIds.length > 0 ? [inArray(agentActions.channel_event_id, leasedEventIds)] : []),
    ...(leasedMessageIds.length > 0 ? [inArray(agentActions.message_id, leasedMessageIds)] : []),
  ];

  let sqlSkippedActiveLeases = 0;
  if (leaseMatchConditions.length > 0) {
    const [skippedRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(agentActions)
      .where(and(baseWhere, or(...leaseMatchConditions)));
    sqlSkippedActiveLeases = Number(skippedRow?.count ?? 0);
  }

  const fetchLimit = Math.min(limit + 10, 100);
  const pendingQueryWhere = ownEvent
    ? and(baseWhere, ownNamedEventActionOrUnboundWorkSql(ownEvent), ...leaseExclusionConditions)
    : leaseExclusionConditions.length > 0
      ? and(baseWhere, ...leaseExclusionConditions)
      : baseWhere;

  const pending = await db
    .select({
      id: agentActions.id,
      user_id: agentActions.user_id,
      channel_event_id: agentActions.channel_event_id,
      message_id: agentActions.message_id,
      action: agentActions.action,
      params: agentActions.params,
      status: agentActions.approval_status,
      created_at: agentActions.created_at,
    })
    .from(agentActions)
    .where(pendingQueryWhere)
    .orderBy(
      ...(ownEvent ? [sql`CASE WHEN ${ownNamedEventActionMatchSql(ownEvent)} THEN 0 ELSE 1 END`] : []),
      ...waitingWorkOrder,
    )
    .limit(fetchLimit);

  const unclaimedPending = filterUnclaimedChannelWork(
    pending,
    leased.eventIds,
    leased.actionIds,
    leased.messageIds,
  );
  const jsSkippedActiveLeases = pending.length - unclaimedPending.length;

  const { page, skipped: raceSkippedActiveLeases } = await claimManualPendingActions(unclaimedPending, ctx, limit, ownEvent?.id);
  if (page.length > 0 && !ownEvent) await refreshDeliveryLines(ctx.org_id, ctx.employee_id);
  const skippedActiveLeases =
    sqlSkippedActiveLeases + jsSkippedActiveLeases + raceSkippedActiveLeases;

  // M7 fix round 5: a draft's text reaches only its requester. The employee
  // reads as its own user (none found: as nobody), so a person's draft is
  // "Document draft, N bytes".
  const [employee] = await db
    .select({ user_id: agentEmployees.user_id })
    .from(agentEmployees)
    .where(and(eq(agentEmployees.id, ctx.employee_id), eq(agentEmployees.org_id, ctx.org_id)))
    .limit(1);
  const reader = employee?.user_id ?? '';

  let pendingActions: Array<Record<string, unknown>> = page.map((row) => {
    const {
      user_id: _requester,
      channel_event_id: channelEventId,
      message_id: _messageId,
      ...shown
    } = documentTextParamsForViewer(row, reader, 'agent');
    return (row.claim_token || (ownEvent && channelEventId === ownEvent.id)) && channelEventId
      ? { ...shown, channel_event_id: channelEventId }
      : shown;
  });
  const hasOwnAction = ownEvent ? page.some((row) => row.channel_event_id === ownEvent.id) : false;
  if (ownEvent && !hasOwnAction) {
    const eventWork = await ownEventWorkItemForUnread(ctx, ownEvent.id);
    if (eventWork) {
      pendingActions = [{
        ...eventWork,
        status: 'pending',
      }, ...pendingActions].slice(0, limit);
    }
  }

  return textResult({
    pending_actions: pendingActions,
    skipped_active_leases: skippedActiveLeases,
  });
}

export type RenewWorkLeaseArgs = {
  event_id?: string;
  claim_token?: string;
  lease_ms?: number;
};

/**
 * MCP-callable helper to extend a fenced unified work lease previously claimed
 * via `poll_pending_work` or Agent Channel v2.
 */
export async function renewWorkLease(
  args: RenewWorkLeaseArgs,
  ctx: ToolContext,
): Promise<ToolResult> {
  const eventId = typeof args?.event_id === 'string' ? args.event_id.trim() : '';
  const claimToken = typeof args?.claim_token === 'string' ? args.claim_token.trim() : '';
  if (!eventId || !claimToken) {
    return errorResult('event_id and claim_token are required');
  }
  const result = await renewUnifiedWorkLease({
    orgId: ctx.org_id,
    employeeId: ctx.employee_id,
    eventId,
    claimToken,
    leaseMs: args.lease_ms,
  });
  if (!result.ok) {
    return errorResult(`work lease renewal rejected: ${result.reason}`);
  }
  return textResult({
    ok: true,
    event_id: result.eventId,
    claim_token: result.claimToken,
    lease_expires_at: result.leaseExpiresAt.toISOString(),
  });
}

export type CancelWorkLeaseArgs = {
  event_id?: string;
  claim_token?: string;
  reason?: string | null;
};

/**
 * MCP-callable helper to explicitly cancel a live fenced unified work lease.
 */
export async function cancelWorkLease(
  args: CancelWorkLeaseArgs,
  ctx: ToolContext,
): Promise<ToolResult> {
  const eventId = typeof args?.event_id === 'string' ? args.event_id.trim() : '';
  const claimToken = typeof args?.claim_token === 'string' ? args.claim_token.trim() : '';
  if (!eventId || !claimToken) {
    return errorResult('event_id and claim_token are required');
  }
  const result = await cancelUnifiedWorkLease({
    orgId: ctx.org_id,
    employeeId: ctx.employee_id,
    eventId,
    claimToken,
    reason: args.reason,
  });
  if (!result.ok) {
    return errorResult(`work lease cancellation rejected: ${result.reason}`);
  }
  await refreshDeliveryLines(ctx.org_id, ctx.employee_id);
  return textResult({
    ok: true,
    event_id: result.eventId,
    status: result.status,
    reason: result.reason,
  });
}

export async function pingAlive(
  _args: unknown,
  ctx: ToolContext,
): Promise<ToolResult> {
  const now = new Date();
  await db
    .update(agentEmployees)
    .set({
      last_heartbeat_at: now,
    })
    .where(
      and(
        eq(agentEmployees.id, ctx.employee_id),
        eq(agentEmployees.org_id, ctx.org_id),
      ),
    );

  return textResult({
    ok: true,
    ts: now.toISOString(),
    employee_slug: ctx.employee_slug,
  });
}

import { logId } from './log-metadata.js';
import { ALREADY_DISMISSED_MESSAGE, alreadyApprovedMessage, EXPIRED_APPROVAL_MESSAGE, NOT_WAITING_APPROVAL_MESSAGE, REQUEST_CHANGED_MESSAGE } from './approval-decision-words.js';
import type { AppRunTransaction } from './app-run-repository.js';
/**
 * Phase 6.5 — approval resolver.
 *
 * When Phase 4 write tools queue an action (trust-gated), the row lives in
 * `agent_actions` with `approval_status='pending'`. This module is the
 * consumer: it loads a pending row, verifies the approver, re-builds a
 * ToolContext from the row's employee, dispatches to the matching
 * `execute*` inner function from `mcp-tools/writes.ts` or
 * `mcp-tools/memory-update.ts`, and stamps the row with the outcome.
 *
 * Idempotency: if the row is already approved/rejected, the call is a
 * no-op that returns the current status. This protects against double-clicks
 * from the UI and race conditions between the approve button and an
 * eventual expiry cron.
 *
 * Permission model: the requester (see agent-action-requester.ts) may approve
 * or reject their own proposed write. Org owners and admins may review any
 * proposal. An approver assignment counts when it names one of these
 * reviewers, so it never admits anyone else. Action-specific
 * rules stay stricter: record-mirror nominations are owner-only, App Run
 * releases keep their owner and web-session rules, and an agent's document
 * edit suggestion (`edit_document`, lib/document-suggestions.ts) is decided
 * only by the person who asked, with no owner or admin fallback. Internal
 * system flows must opt into the explicit `internal` bypass instead of
 * impersonating a human reviewer.
 *
 * Phase 7 hook point: the `generateReceipt({...})` call slots in right
 * after the inner executor returns (both on success and error paths).
 * Today we only mutate the `agent_actions` row; Phase 7 will also insert
 * into `action_receipts` with an HMAC signature.
 *
 * Trust elevation: the rebuilt ToolContext uses the employee's CURRENT
 * `trust_level`, NOT the user's permissions. This matters because the
 * inner `execute*` functions deliberately don't gate — the gating already
 * happened when the row was queued, and re-gating here would bounce
 * every conservative-trust employee's approved writes.
 */
import { clientSafeErrorMessage, clientSafeErrorText } from './client-safe-error.js';
import { eq, and, or, sql, isNull, inArray, type SQL } from 'drizzle-orm';
import {
  currentActionReviewerSql, EVERY_REVIEW_GATE_ACTION, readReviewGateScope, reviewableActionSql, type ReviewGateScope,
} from './agent-action-review-gate.js';
import {
  CAPTURE_ACTION_SOURCE,
  captureSourceUserId,
  loadActionRequesterId,
  loadActionRequesterIds,
  requesterActionColumns,
  type RequesterActionRow,
} from './agent-action-requester.js';
import { visibleCaptureActionSql } from './agent-action-visibility.js';
import { captureEvidenceAvailableSql } from './capture-evidence.js';
import { db, type DbAdvisoryLease } from './db.js';
import {
  APPROVAL_INTERRUPTED_ERROR,
  currentClaimToken,
  isInterruptedApproval,
  ownsClaim,
  recoverInterruptedApproval,
  tryWithApprovalLease,
  withApprovalLease,
  withApprovalLeaseWithin,
  type ClaimToken,
} from './agent-action-execution-lease.js';
import { AppError } from './app-errors.js';
import {
  agentActions,
  agentChannelEvents,
  agentEmployees,
  messages,
  orgMembers,
  webSessions,
} from '@deft/db/schema';
import type { ToolContext, ToolResult } from './mcp-tools/types.js';
import type { TrustLevel } from './agent-approval.js';
import {
  approvedMessageChat,
  executeTaskCreate,
  executeTaskUpdate,
  executeMessagePost,
  executeSendMessage,
  type TaskCreateArgs,
  type TaskUpdateArgs,
  type MessagePostArgs,
  type SendMessageArgs,
} from './mcp-tools/writes.js';
import {
  executeMemoryUpdate,
  type MemoryUpdateArgs,
} from './mcp-tools/memory-update.js';
import {
  executeWikiCreate,
  executeWikiUpdate,
  type WikiCreateArgs,
  type WikiUpdateArgs,
} from './mcp-tools/wiki-create.js';
import { proposerWithoutEmployee } from './approval-review-facts.js';
import { generateReceipt, type ReceiptProposer } from './receipts.js';
import { sanitizeModuleActionParamsForReceipt } from './receipt-params.js';
import {
  markWorkIntentConvertedForAction,
  markWorkIntentDismissedForAction,
  markWorkIntentFailedForAction,
  markWorkIntentsExpiredForActions,
} from './work-intents.js';
import {
  MCP_ACTION_KINDS,
  normalizeMcpApprovalAction,
} from './mcp-approval-actions.js';
import {
  executeAction as executeAgentAction,
  isModuleTaskLinkWriteAction,
  moduleBulkCreateActionIdempotencyDigest,
  normalizeAgentModuleBulkCreateParams,
  preflightAgentModuleAction,
  sanitizeModuleTaskLinkActionParamsForHistory,
  terminalModuleTaskLinkActionParams,
} from './agent-actions.js';
import {
  MODULE_RECORD_BULK_CREATE_ACTION,
  hasHumanMcpBulkProvenance,
  moduleBulkCreateInputDigest,
  sanitizeModuleBulkCreateParamsForHistory,
  type ModuleRecordBulkCreateParams,
} from './module-record-bulk-create.js';
import { ACTION_TOOLS } from './agent-tools.js';
import { WRITE_CANVAS_RETIRED_ERROR } from './legacy-notes.js';
import { emitDocumentUpdated } from './document-access-events.js';
import {
  DOCUMENT_EDIT_ACTION,
  NOT_REQUESTER_MESSAGE,
  prepareSuggestionForApproval,
  releaseSuggestionClaimInTx,
  suggestionApplyLeaseWaitMs,
  suggestionReviewerRefusal,
  suggestionRetryOf,
  suggestionRetryRefusal,
  syncSuggestionWithAction,
  type SuggestionApprovalCode,
  type SuggestionClaim,
} from './document-suggestions.js';
import { COMMENT_ON_DOCUMENT_ACTION, commentWaitsForSpreadsheets, endRefusedComment } from './document-comments.js';
import { taskBasisIn, taskEditedIn, type TaskBasis, type TaskReview } from './task-proposal-basis.js';
import {
  APP_RUN_APPROVAL_ACTION,
} from './app-run-approval-adapter.js';
import {
  EXTERNAL_DECISION_ACTION,
  authorizeExternalDecision,
  type AuthorizeExternalDecisionErrorCode,
} from './external-decisions.js';
import { getAppRunRuntime } from './app-run-runtime.js';
import type { PostgresAppRunApprovalResolver } from './app-run-approval-adapter.js';
import type { AppRunReviewRow } from './app-run-approval-review.js';

let appRunApprovalResolverForTest: PostgresAppRunApprovalResolver | null = null;

export function _setAppRunApprovalResolverForTest(
  resolver: PostgresAppRunApprovalResolver | null,
): void {
  appRunApprovalResolverForTest = resolver;
}

type ReviewerRecheckPoint = 'before_decision' | 'before_execute' | 'before_return';
let reviewerRecheckHookForTest: ((point: ReviewerRecheckPoint, actionId: string) => Promise<void>) | null = null;

/** Test seam: runs before each guarded decision statement, after an approval's claim before it executes, and before a result is re-authorized. */
export function _setReviewerRecheckHookForTest(
  hook: ((point: ReviewerRecheckPoint, actionId: string) => Promise<void>) | null,
): void {
  reviewerRecheckHookForTest = hook;
}

async function reviewerRecheckPoint(point: ReviewerRecheckPoint, actionId: string): Promise<void> {
  if (reviewerRecheckHookForTest) await reviewerRecheckHookForTest(point, actionId);
}

async function appRunApprovalResolver(): Promise<PostgresAppRunApprovalResolver> {
  return appRunApprovalResolverForTest ?? (await getAppRunRuntime()).approvalResolver;
}
import { isAgentActionDisabled, stoppedAgentMessage } from './agent-tool-policy.js';
import { mayChangeRecords, NO_RECORD_CHANGES } from './agent-document-access.js';
import { deliveryLine } from './agent-delivery-line.js';
import { mayRunApprovedAction } from './agent-personal-work.js';
import { personalActionRefusal } from './mcp-tools/personal-access.js';
import { agentManagementView, agentOwnerLeftSql } from './agent-management.js';
import { OWNER_LEFT_MESSAGE } from './agent-access-policy.js';
import { personMayGiveAgentWork } from './person-behind-agent.js';
import {
  MODULE_OPERATION_DEFINITIONS,
  MODULE_OPERATION_NAMES,
} from '@deft/shared/modules';
import {
  employeeModuleActor,
  moduleIdempotencyDigest,
  moduleMutationInputDigest,
  recoverModuleMutationByAgentActionId,
  sanitizeModuleActionParamsForHistory,
} from './module-service.js';
import { resolveAttentionBySource } from './attention.js';
import { publishAgentChannelEvent } from './agent-channel.js';
import { actionAskerAuthoritySql, currentAgentActionSourceAuthoritySql, type SourcePurpose } from './agent-channel-authority.js';
import { canonicalDeftyActionSql, isModuleWriteActionName, requesterKeepsSourceRoomsSql } from './module-action-visibility.js';
import { terminalModuleActionParams as sharedTerminalModuleActionParams } from './module-action-terminalization.js';
import { lockRoomAccessForClaim } from './room-access-lock.js';
import { againAfterDeadlock } from './deadlock.js';
import {
  wikiProposalRefusal,
  wikiProposalRefusalCode,
  type WikiProposalRefusalCode,
} from './wiki-proposal-target.js';
export { MCP_ACTION_KINDS } from './mcp-approval-actions.js';
export { sanitizeModuleActionParamsForReceipt };

/** Approval routes must send both MCP-owned writes and the App Run release
 * record through this resolver. App Runs remain outside MCP action catalogs
 * and budgets; this predicate only owns the human approval handoff. */
export function isApprovalResolverAction(action: string): boolean {
  // DOCUMENT_EDIT_ACTION: an agent's document edit suggestion (M6), which only its asker decides, here.
  return action === 'email_send' || action === 'app_record_mirror_nominate' || action === APP_RUN_APPROVAL_ACTION || action === DOCUMENT_EDIT_ACTION || action === EXTERNAL_DECISION_ACTION || MCP_ACTION_KINDS.has(action);
}

/** The action names `isApprovalResolverAction` accepts, for SQL filters. */
export const APPROVAL_RESOLVER_ACTION_NAMES: readonly string[] = Object.freeze([
  'email_send', 'app_record_mirror_nominate', APP_RUN_APPROVAL_ACTION, DOCUMENT_EDIT_ACTION, EXTERNAL_DECISION_ACTION, ...MCP_ACTION_KINDS,
]);

const MODULE_MUTATION_ACTIONS: ReadonlySet<string> = new Set(
  MODULE_OPERATION_NAMES.filter(
    (operation) => MODULE_OPERATION_DEFINITIONS[operation].mode === 'write',
  ),
);

function recordValue(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function shouldSkipGenericApprovalResolution(row: {
  action: string;
  approval_status: string;
}): boolean {
  return (
    row.action === APP_RUN_APPROVAL_ACTION
    || (row.action === EXTERNAL_DECISION_ACTION && row.approval_status === 'approved')
    || !['approved', 'rejected'].includes(row.approval_status)
  );
}

async function publishApprovalResolution(actionId: string, actorUserId: string): Promise<void> {
  try {
    const [row] = await db
      .select({
        id: agentActions.id,
        org_id: agentActions.org_id,
        agent_employee_id: agentActions.agent_employee_id,
        action: agentActions.action,
        params: agentActions.params,
        approval_status: agentActions.approval_status,
        executed_at: agentActions.executed_at,
        result: agentActions.result,
        error: agentActions.error,
        message_id: agentActions.message_id,
        channel_event_id: agentActions.channel_event_id,
      })
      .from(agentActions)
      .where(eq(agentActions.id, actionId))
      .limit(1);
    if (!row?.agent_employee_id || shouldSkipGenericApprovalResolution(row)) return;

    const [employee] = await db
      .select({ runtime_kind: agentEmployees.runtime_kind })
      .from(agentEmployees)
      .where(and(
        eq(agentEmployees.id, row.agent_employee_id),
        eq(agentEmployees.org_id, row.org_id),
      ))
      .limit(1);
    if (!employee || employee.runtime_kind === 'defty_system') return;
    const employeeId = row.agent_employee_id;

    const params = recordValue(row.params);
    const taskId = typeof params.task_id === 'string' && params.task_id.trim()
      ? params.task_id.trim()
      : null;
    let sourceKind: string = taskId ? 'task' : 'approval';
    let sourceId: string = taskId ?? row.id;
    let spaceId: string | null = null;
    let threadId: string | null = null;
    if (row.channel_event_id) {
      const [origin] = await db
        .select({
          source_kind: agentChannelEvents.source_kind,
          source_id: agentChannelEvents.source_id,
          space_id: agentChannelEvents.space_id,
          thread_id: agentChannelEvents.thread_id,
        })
        .from(agentChannelEvents)
        .where(and(
          eq(agentChannelEvents.id, row.channel_event_id),
          eq(agentChannelEvents.org_id, row.org_id),
          eq(agentChannelEvents.agent_employee_id, row.agent_employee_id),
        ))
        .limit(1);
      if (origin) {
        sourceKind = origin.source_kind ?? sourceKind;
        sourceId = origin.source_id ?? sourceId;
        spaceId = origin.space_id;
        threadId = origin.thread_id;
      }
    }
    if (!spaceId && sourceKind !== 'task' && row.message_id) {
      const [sourceMessage] = await db
        .select({ id: messages.id, space_id: messages.space_id })
        .from(messages)
        .where(and(eq(messages.id, row.message_id), eq(messages.org_id, row.org_id)))
        .limit(1);
      spaceId = sourceMessage?.space_id ?? null;
      threadId = sourceMessage?.id ?? null;
    }

    // The decision stands already. When the database stops this step for another one, the agent must still hear of it.
    await againAfterDeadlock(() => publishAgentChannelEvent({
      orgId: row.org_id,
      employeeId,
      kind: 'approval.resolved',
      sourceKind,
      sourceId,
      spaceId,
      threadId,
      actorUserId,
      idempotencyKey: `approval.resolved:${row.id}:${row.approval_status}`,
      payload: {
        action_id: row.id,
        action: row.action,
        decision: row.approval_status,
        summary: typeof params.summary === 'string' ? params.summary : null,
        task_id: taskId,
        execution_status: row.approval_status === 'rejected'
          ? 'not_executed'
          : row.executed_at
            ? row.error ? 'failed' : 'completed'
            : 'pending',
        reason: row.error ?? null,
      },
    }));
  } catch (error) {
    console.error(`[agent-approval-resolver] failed to publish resolution for ${logId(actionId)}:`);
  }
}

function terminalModuleActionParams(
  action: string,
  paramsValue: unknown,
  ctx?: ToolContext | null,
  identity?: { orgId: string; userId: string; agentEmployeeId?: string | null },
  preserveHumanMcpProvenance = false,
): Record<string, unknown> | null {
  const params = recordValue(paramsValue);
  if (isModuleTaskLinkWriteAction(action)) {
    const orgId = identity?.orgId ?? ctx?.org_id;
    const userId = identity?.userId;
    if (!orgId || !userId) return sanitizeModuleTaskLinkActionParamsForHistory(params);
    return terminalModuleTaskLinkActionParams(
      action,
      params,
      orgId,
      userId,
      identity?.agentEmployeeId ?? ctx?.employee_id ?? undefined,
    );
  }
  if (!MODULE_MUTATION_ACTIONS.has(action)) return null;
  if (action === MODULE_RECORD_BULK_CREATE_ACTION) {
    const input = normalizeAgentModuleBulkCreateParams(action, params) as ModuleRecordBulkCreateParams;
    const principal = recordValue(params.__deft_human_mcp_principal);
    const retryOfActionId = typeof params.__deft_bulk_retry_of_action_id === 'string'
      && /^[A-Za-z0-9_-]{1,128}$/.test(params.__deft_bulk_retry_of_action_id)
      ? params.__deft_bulk_retry_of_action_id
      : undefined;
    const clientId = typeof principal.client_id === 'string' ? principal.client_id : undefined;
    const orgId = identity?.orgId ?? ctx?.org_id;
    const userId = identity?.userId;
    const idempotencyDigest = orgId && userId
      ? moduleBulkCreateActionIdempotencyDigest({
        orgId,
        userId,
        ...(identity?.agentEmployeeId ? { agentEmployeeId: identity.agentEmployeeId } : {}),
        ...(clientId ? { clientId } : {}),
        idempotencyKey: input.idempotency_key,
      })
      : undefined;
    return {
      ...sanitizeModuleBulkCreateParamsForHistory(input),
      ...(idempotencyDigest ? { idempotency_digest: idempotencyDigest } : {}),
      input_digest: moduleBulkCreateInputDigest(input),
      ...(retryOfActionId ? { __deft_bulk_retry_of_action_id: retryOfActionId } : {}),
      ...(preserveHumanMcpProvenance && principal.kind === 'human_mcp_v1' && typeof principal.client_id === 'string'
        ? { __deft_human_mcp_principal: { kind: 'human_mcp_v1', client_id: principal.client_id } }
        : {}),
    };
  }
  const sanitized = sanitizeModuleActionParamsForHistory(action, params);
  if (typeof params.idempotency_key !== 'string') return sanitized;
  const inputDigest = moduleMutationInputDigest(
    action === 'module_record_create'
      ? 'create'
      : action === 'module_record_update'
        ? 'update'
        : 'archive',
    params,
  );
  // The key's digest too, so the employee's same call finds how its proposal ended. The trust level is not part of it.
  const orgId = ctx?.org_id ?? identity?.orgId;
  const employeeId = ctx?.employee_id ?? identity?.agentEmployeeId;
  if (!orgId || !employeeId) return { ...sanitized, input_digest: inputDigest };
  const actor = employeeModuleActor({ orgId, employeeId, trustLevel: ctx?.trust_level ?? 'conservative', source: 'mcp' });
  return {
    ...sanitized,
    idempotency_digest: moduleIdempotencyDigest(actor, params.idempotency_key),
    input_digest: inputDigest,
  };
}

const TERMINAL_REVIEWER_USER_ID = 'terminal_reviewer_user_id';
const TERMINAL_ATTENTION_RESOLUTION = 'terminal_attention_resolution';

function terminalReviewerUserId(paramsValue: unknown): string | null {
  const value = recordValue(paramsValue)[TERMINAL_REVIEWER_USER_ID];
  return typeof value === 'string' && value.trim() ? value : null;
}

function terminalAttentionResolution(
  paramsValue: unknown,
  fallback: string,
): string {
  const value = recordValue(paramsValue)[TERMINAL_ATTENTION_RESOLUTION];
  return typeof value === 'string' && value.trim() ? value : fallback;
}

function moduleProposer(row: typeof agentActions.$inferSelect): {
  proposer: ReceiptProposer;
  proposerId: string | null;
} {
  if (hasHumanMcpBulkProvenance(row)) {
    return { proposer: 'user', proposerId: row.user_id };
  }
  return row.agent_employee_id
    ? { proposer: 'employee', proposerId: row.agent_employee_id }
    : { proposer: proposerWithoutEmployee(row.source), proposerId: row.user_id };
}

export { hasHumanMcpBulkProvenance };

async function repairRejectedModuleTerminalState(
  row: typeof agentActions.$inferSelect,
  options: { repairWorkIntent?: boolean } = {},
): Promise<void> {
  if (
    !MODULE_MUTATION_ACTIONS.has(row.action)
    && !isModuleTaskLinkWriteAction(row.action)
  ) return;
  const reviewerId = terminalReviewerUserId(row.params);
  const proposer = moduleProposer(row);
  const postcommit: Array<Promise<unknown>> = [
    generateReceipt({
      actionId: row.id,
      orgId: row.org_id,
      employeeId: row.agent_employee_id ?? null,
      proposer: proposer.proposer,
      proposerId: proposer.proposerId,
      // Legacy rejected rows may pre-date durable reviewer attribution. Do
      // not misattribute a retrying caller as the original reviewer.
      approverId: reviewerId,
      decision: 'rejected',
      decisionReason: row.error,
      actionName: row.action,
      actionParams: sanitizeModuleActionParamsForReceipt(row.action, row.params),
      resultJson: null,
    }),
    resolveAttentionBySource({
      orgId: row.org_id,
      sourceType: 'agent_action',
      sourceId: row.id,
      resolution: terminalAttentionResolution(row.params, 'rejected'),
      ...(reviewerId ? { actorUserId: reviewerId } : {}),
    }),
  ];
  if (options.repairWorkIntent !== false && reviewerId) {
    postcommit.push(markWorkIntentDismissedForAction({
      actionId: row.id,
      orgId: row.org_id,
      actionParams: row.params,
      dismissedBy: reviewerId,
      reason: row.error,
    }));
  }
  await Promise.all(postcommit);
}

async function repairExpiredModuleTerminalState(
  row: typeof agentActions.$inferSelect,
  options: { repairWorkIntent?: boolean } = {},
): Promise<void> {
  if (!MODULE_MUTATION_ACTIONS.has(row.action)) return;
  const proposer = moduleProposer(row);
  const postcommit: Array<Promise<unknown>> = [
    generateReceipt({
      actionId: row.id,
      orgId: row.org_id,
      employeeId: row.agent_employee_id ?? null,
      proposer: proposer.proposer,
      proposerId: proposer.proposerId,
      approverId: row.approved_by_user_id ?? null,
      decision: 'expired',
      decisionReason: row.error,
      actionName: row.action,
      actionParams: sanitizeModuleActionParamsForReceipt(row.action, row.params),
      resultJson: null,
    }),
    resolveAttentionBySource({
      orgId: row.org_id,
      sourceType: 'agent_action',
      sourceId: row.id,
      resolution: terminalAttentionResolution(row.params, 'expired'),
    }),
  ];
  if (options.repairWorkIntent !== false) {
    postcommit.push(markWorkIntentsExpiredForActions({
      orgId: row.org_id,
      actions: [{ id: row.id, params: row.params }],
      reason: row.error,
    }));
  }
  await Promise.all(postcommit);
}

/**
 * DFX2: the params a pending action keeps once it is closed without a
 * decision, as the rejection path scrubs them: every governed module write
 * (create, update, archive, bulk create) loses its record values, task links
 * their raw keys. Null for any other action (its params are kept).
 */
export function closedPendingActionParams(
  row: typeof agentActions.$inferSelect,
  resolution: string,
): Record<string, unknown> | null {
  if (!MODULE_MUTATION_ACTIONS.has(row.action)) return null;
  try {
    // Create, update and archive keep their idempotency digest, as on TTL
    // expiry (lib/module-action-terminalization.ts); bulk create and task
    // links use the rejection path's sanitizer.
    const sanitized = isModuleWriteActionName(row.action)
      ? sharedTerminalModuleActionParams(row.action, row.params, {
        orgId: row.org_id, userId: row.user_id, employeeId: row.agent_employee_id,
      })
      : terminalModuleActionParams(row.action, row.params, null, {
        orgId: row.org_id,
        userId: row.user_id,
        agentEmployeeId: row.agent_employee_id,
      }, hasHumanMcpBulkProvenance(row)) ?? sanitizeModuleActionParamsForHistory(row.action, row.params);
    return { ...sanitized, [TERMINAL_ATTENTION_RESOLUTION]: resolution };
  } catch {
    // A stored proposal that no longer validates keeps none of its values,
    // and never blocks the access change that closes it.
    return { [TERMINAL_ATTENTION_RESOLUTION]: resolution };
  }
}

/**
 * DFX2: the receipt and attention artifacts of a module write closed
 * without a decision (idempotent; the work intent is closed with the row).
 */
export async function finishClosedModuleAction(row: typeof agentActions.$inferSelect): Promise<boolean> {
  if (!MODULE_MUTATION_ACTIONS.has(row.action)) return false;
  await repairExpiredModuleTerminalState(row, { repairWorkIntent: false });
  return true;
}

async function ensureApprovedModuleReceipt(
  row: typeof agentActions.$inferSelect,
): Promise<void> {
  if (!MODULE_MUTATION_ACTIONS.has(row.action)) return;
  const approverId = row.approved_by_user_id ?? null;
  const decision = row.approved_by_user_id ? 'approved' : 'auto_executed';
  const proposer = moduleProposer(row);
  await generateReceipt({
    actionId: row.id,
    orgId: row.org_id,
    employeeId: row.agent_employee_id ?? null,
    proposer: proposer.proposer,
    proposerId: proposer.proposerId,
    approverId,
    decision,
    decisionReason: row.error ? `execution failed: ${row.error}`.slice(0, 2_000) : null,
    actionName: row.action,
    actionParams: sanitizeModuleActionParamsForReceipt(row.action, row.params),
    resultJson: row.error ? null : row.result,
  });
}

async function expireModuleActionForEmployeePolicy(params: {
  row: typeof agentActions.$inferSelect;
  reason: string;
  ctx?: ToolContext | null;
}): Promise<boolean> {
  const terminalParams = terminalModuleActionParams(
    params.row.action,
    params.row.params,
    params.ctx,
    {
      orgId: params.row.org_id,
      userId: params.row.user_id,
      agentEmployeeId: params.row.agent_employee_id,
    },
    hasHumanMcpBulkProvenance(params.row),
  ) ?? sanitizeModuleActionParamsForHistory(params.row.action, params.row.params);
  terminalParams[TERMINAL_ATTENTION_RESOLUTION] = 'employee_policy_invalidated';
  const expired = await db.transaction(async (tx) => {
    const [claimed] = await tx
      .update(agentActions)
      .set({
        approval_status: 'expired',
        error: params.reason.slice(0, 2_000),
        params: terminalParams,
        executed_at: new Date(),
      })
      .where(and(
        eq(agentActions.id, params.row.id),
        eq(agentActions.org_id, params.row.org_id),
        or(
          eq(agentActions.approval_status, 'pending'),
          and(
            eq(agentActions.approval_status, 'approved'),
            sql`${agentActions.executed_at} IS NULL`,
          ),
        ),
      ))
      .returning();
    if (!claimed) return null;
    // Keep the raw work_intent_id available only until its terminal state is
    // committed atomically with the scrubbed action row.
    await markWorkIntentsExpiredForActions({
      orgId: params.row.org_id,
      actions: [{ id: params.row.id, params: params.row.params }],
      reason: params.reason,
    }, tx);
    return claimed;
  });
  if (!expired) {
    const [terminal] = await db
      .select()
      .from(agentActions)
      .where(and(
        eq(agentActions.id, params.row.id),
        eq(agentActions.org_id, params.row.org_id),
      ))
      .limit(1);
    if (terminal?.approval_status === 'rejected') {
      await repairRejectedModuleTerminalState(terminal);
    } else if (terminal?.approval_status === 'expired') {
      await repairExpiredModuleTerminalState(terminal);
    }
    return false;
  }

  await Promise.all([
    (() => {
      const proposer = moduleProposer(params.row);
      return generateReceipt({
        actionId: params.row.id,
        orgId: params.row.org_id,
        employeeId: params.row.agent_employee_id ?? null,
        proposer: proposer.proposer,
        proposerId: proposer.proposerId,
        // If the process died after the human approval claim but before the
        // module mutation completed, preserve the reviewer who made that
        // decision even when a later policy change terminalizes the action.
        approverId: params.row.approved_by_user_id ?? null,
        decision: 'expired',
        decisionReason: params.reason,
        actionName: params.row.action,
        actionParams: sanitizeModuleActionParamsForReceipt(params.row.action, terminalParams),
        resultJson: null,
      });
    })(),
    resolveAttentionBySource({
      orgId: params.row.org_id,
      sourceType: 'agent_action',
      sourceId: params.row.id,
      resolution: 'employee_policy_invalidated',
    }),
  ]);
  return true;
}

export type ApprovalResolverError =
  | { status: 'error'; code: 'NOT_FOUND'; message: string }
  /** Only the employee policy check writes guidance for the person reviewing a suggestion. */
  | { status: 'error'; code: 'FORBIDDEN'; message: string; employeeRefusal?: true }
  | { status: 'error'; code: 'INVALID_STATE'; message: string; employeeRefusal?: true }
  | { status: 'error'; code: 'EMPLOYEE_MISSING'; message: string; employeeRefusal?: true }
  | { status: 'error'; code: 'UNSUPPORTED_ACTION'; message: string }
  /** `refusalCode`: execution refused the write for a typed wiki proposal reason; the row is terminal. */
  | { status: 'error'; code: 'EXECUTE_FAILED'; message: string; refusalCode?: WikiProposalRefusalCode }
  /** This request's execution lease dropped: nothing was recorded and the
   *  approved action is left for recovery to settle. */
  | { status: 'error'; code: 'LEASE_LOST'; message: string }
  /** A document edit suggestion (lib/document-suggestions.ts) was not applied
   *  and its action is pending: the document moved since it was reviewed
   *  (REVIEW_IN_DOCUMENT from the card, REVISION_CHANGED from the review),
   *  another apply came first, nothing chosen can be applied, or live editing
   *  is busy. */
  | { status: 'error'; code: SuggestionApprovalCode; message: string }
  /** The task was edited after the agent proposed its change: nothing was written and the action is pending again. */
  | { status: 'error'; code: 'TASK_CHANGED'; message: string; task_change_mark: string }
  /** Someone other than the asker, who can open the document, on a document
   *  edit suggestion: only the asker reviews it (403 on every path). */
  | { status: 'error'; code: 'NOT_REQUESTER'; message: string }
  /** Reviewer or source authority predicate failed at atomic commit time. */
  | { status: 'error'; code: 'NOT_AUTHORIZED'; message: string }
  /** Typed voluntary external-decision refusal (drift, expiry, snapshot, conflict). */
  | { status: 'error'; code: AuthorizeExternalDecisionErrorCode; message: string };

/**
 * `decidedElsewhere` is set when the row was already settled or another
 * request won the claim: this call applied no decision of its own.
 */
export type ApprovalResolverSuccess =
  | { status: 'approved'; message?: string; result?: unknown; decidedElsewhere?: true }
  | { status: 'rejected'; message?: string; decidedElsewhere?: true };

export type ApprovalResolverResult =
  | ApprovalResolverSuccess
  | ApprovalResolverError;

function actionSourceAuthoritySql(
  readerUserId: string | undefined, purpose: SourcePurpose, scope: ReviewGateScope = EVERY_REVIEW_GATE_ACTION,
) {
  // Internal Defty keeps its established human-source boundary. External
  // employee proposals use only durable source columns, never model arguments.
  // A part a scope leaves out is true on every action in that scope (its
  // first test), so it is not planned (ReviewGateScope).
  const employeeSource = scope.employeeActions
    ? sql`(${agentActions.agent_employee_id} is null or ${canonicalDeftyActionSql()}
    or (${currentAgentActionSourceAuthoritySql('agent_actions', readerUserId ? sql`${readerUserId}` : undefined, undefined, false, purpose)}))`
    : sql`true`;
  const captureEvidence = scope.captures
    ? sql`(${agentActions.source} is distinct from 'defty_capture' or
      ${captureEvidenceAvailableSql(sql`${agentActions.params}->'metadata'`, agentActions.org_id,
        sql`coalesce(${agentActions.params}->>'source_space_id', ${agentActions.params}->>'space_id')`)})`
    : sql`true`;
  return sql`${employeeSource} and ${captureEvidence}`;
}

async function actionSourceIsCurrent(
  actionId: string, readerUserId: string | undefined, purpose: SourcePurpose, alsoAsker = false,
) {
  const [row] = await db.select({ id: agentActions.id }).from(agentActions)
    .where(and(eq(agentActions.id, actionId), actionSourceAuthoritySql(readerUserId, purpose), alsoAsker ? actionAskerAuthoritySql() : undefined)).limit(1);
  return Boolean(row);
}

/**
 * The source boundary of a decision. On the internal path a Defty capture
 * also needs its requester (`requesterId`, its author) to still see the
 * captured room. For a new decision on a pending action the requester must
 * also still read each room a Defty action came from (DFX2,
 * `requesterKeepsSourceRoomsSql`); this is part of the claiming UPDATE, so no
 * approval runs an action whose requester lost the room, whoever reviews it.
 * Recovery and replay of a decision already made keep their own checks.
 */
function decisionSourceSql(
  row: ReviewedActionRow,
  requesterId: string,
  readerUserId: string | undefined,
  internal: boolean | undefined,
  pendingDecision: boolean,
  purpose: SourcePurpose,
) {
  const requesterRooms = pendingDecision ? requesterKeepsSourceRoomsSql() : undefined;
  if (!internal || row.source !== CAPTURE_ACTION_SOURCE) {
    return and(actionSourceAuthoritySql(readerUserId, purpose), requesterRooms)!;
  }
  return and(
    actionSourceAuthoritySql(readerUserId, purpose),
    requesterRooms,
    visibleCaptureActionSql({ id: requesterId, org_id: row.org_id }),
  )!;
}

/** App Run releases and record-mirror nominations keep the resolver's own reviewer rule. */
function hasOwnReviewerRule(action: string): boolean {
  return action === APP_RUN_APPROVAL_ACTION || action === 'app_record_mirror_nominate';
}

/**
 * True when the user reviews the action now by the web's gate
 * (`currentActionReviewerSql`): its requester when an active human member,
 * otherwise an owner/admin, in both cases one who can see its room.
 */
async function reviewsActionNow(actionId: string, orgId: string, userId: string): Promise<boolean> {
  const reviewer = await currentActionReviewerSql({ id: userId, org_id: orgId });
  if (!reviewer) return false;
  const [row] = await db.select({ id: agentActions.id }).from(agentActions)
    .where(and(eq(agentActions.id, actionId), eq(agentActions.org_id, orgId), reviewer)).limit(1);
  return Boolean(row);
}

/**
 * Whether the caller may still receive a result about the action: the same
 * rule that let them decide it, applied again after the decision ran.
 */
async function callerMayReceiveResult(
  actionId: string,
  userId: string,
  decision: 'approve' | 'reject',
  internal: boolean | undefined,
): Promise<boolean> {
  await reviewerRecheckPoint('before_return', actionId);
  if (internal) return actionSourceIsCurrent(actionId, undefined, 'work');
  const [row] = await db.select().from(agentActions).where(eq(agentActions.id, actionId)).limit(1);
  if (!row) return false;
  if (hasOwnReviewerRule(row.action)) {
    const membership = await loadReviewMembership(userId, row.org_id);
    if (await reviewerRefusal(decision, row, userId, membership)) return false;
  } else if (!await reviewsActionNow(actionId, row.org_id, userId)) {
    return false;
  }
  return actionSourceIsCurrent(actionId, userId, 'review');
}

/** Results that say nothing about the action beyond its absence or a refusal. */
function carriesNoActionContent(result: ApprovalResolverResult): boolean {
  return result.status === 'error'
    && (result.code === 'NOT_FOUND'
      || result.code === 'FORBIDDEN'
      || result.code === 'LEASE_LOST'
      || result.code === 'NOT_REQUESTER'
      || result.code === 'NOT_AUTHORIZED');
}

/**
 * The reviewer rule's refusal for an action: an edit suggestion someone
 * else asked for is 403 NOT_REQUESTER when the caller can open its
 * document and 404 NOT_FOUND when they can't (nothing about it is told);
 * every other refusal is FORBIDDEN with its message.
 */
async function reviewerRefusalResult(row: { id: string; org_id: string; action: string }, userId: string, refusal: string): Promise<ApprovalResolverError> {
  if (row.action === DOCUMENT_EDIT_ACTION) {
    const refused = await suggestionReviewerRefusal(row.org_id, row.id, userId);
    if (refused === 'NOT_REQUESTER') return { status: 'error', code: 'NOT_REQUESTER', message: NOT_REQUESTER_MESSAGE };
    if (refused === 'NOT_FOUND') return { status: 'error', code: 'NOT_FOUND', message: `agent_actions row ${row.id} not found` };
  }
  return { status: 'error', code: 'FORBIDDEN', message: refusal };
}

const notReviewer = (): ApprovalResolverError => ({
  status: 'error', code: 'FORBIDDEN', message: 'only the reviewer of this action may decide it',
});

/** This request's lease dropped: nothing recorded, the row is left for recovery. */
const leaseLost = (actionId: string): ApprovalResolverError => ({
  status: 'error',
  code: 'LEASE_LOST',
  message: `approval of action ${actionId} lost its execution lease; it will be settled by recovery`,
});

const sourceUnavailable = (): ApprovalResolverError => ({
  status: 'error', code: 'FORBIDDEN', message: 'The action source is no longer available',
});

/**
 * Returns the active org membership used by the reviewer policy.
 */
async function loadReviewMembership(
  userId: string,
  orgId: string,
): Promise<{ role: string } | null> {
  const [row] = await db
    .select({ role: orgMembers.role })
    .from(orgMembers)
    .where(
      and(
        eq(orgMembers.user_id, userId),
        eq(orgMembers.org_id, orgId),
        eq(orgMembers.is_active, true),
      ),
    )
    .limit(1);
  return row ?? null;
}

type ReviewedActionRow = RequesterActionRow & { action: string };

/**
 * The reviewer rule of the approval resolver: who may approve or reject an
 * action it owns. Returns null when `userId` may take the decision, or the
 * refusal message. Approve and reject differ: a record-mirror nomination is
 * approved only by its owning user, and an App Run release is never approved
 * on the internal path. `membership` is the user's active membership in the
 * action's workspace (see loadReviewMembership). `requesterId` is the
 * action's requester when the caller has already loaded it.
 */
export async function reviewerRefusal(
  decision: 'approve' | 'reject',
  row: ReviewedActionRow,
  userId: string,
  membership: { role: string } | null,
  options: { internal?: boolean; requesterId?: string } = {},
): Promise<string | null> {
  // Record-mirror nominations are owner-only: an org admin or another member
  // must never approve a write against the owner's private mirror consent, and
  // the internal system path never stands in for the owning human.
  if (decision === 'approve' && row.action === 'app_record_mirror_nominate' && userId !== row.user_id) {
    return 'only the owning user may approve a record-mirror nomination';
  }
  // A document edit suggestion is its asker's alone (the 13 Nov rule; the M6
  // consult): no owner or admin fallback, and no internal stand-in, for
  // approval or rejection.
  if (row.action === DOCUMENT_EDIT_ACTION) {
    const asker = options.requesterId ?? await loadActionRequesterId(row);
    return membership !== null && asker === userId ? null : 'only the person who asked may review this suggestion';
  }
  const humanCanReview = membership !== null && (
    (options.requesterId ?? await loadActionRequesterId(row)) === userId
    || membership.role === 'owner'
    || membership.role === 'admin'
  );
  if (decision === 'reject') {
    return humanCanReview ? null : 'only the requester or an org owner/admin may reject this action';
  }
  const canReview = row.action === APP_RUN_APPROVAL_ACTION
    ? !options.internal && humanCanReview
    : options.internal || humanCanReview;
  return canReview ? null : 'only the requester or an org owner/admin may approve this action';
}

/** `viewer_can_approve` is absent when only the App Run approval path can tell (see `appRunReviewAuthority`). */
export type ViewerReviewAuthority = { viewer_can_approve?: boolean; viewer_can_reject: boolean };

/**
 * Whether a web viewer may approve and reject each of the given actions,
 * answered as the approve and reject routes would: the routes' reviewable
 * gate, then, for actions the resolver owns, its reviewer rule and a current
 * action source, and for App Run approvals the App Run release rules (one
 * more query and a bounded number of live checks, see `appRunReviewAuthority`).
 * Actions outside the viewer's workspace are absent from the result.
 */
export async function viewerReviewAuthority(
  viewer: { id: string; org_id: string; role?: string },
  actionIds: readonly string[],
): Promise<Map<string, ViewerReviewAuthority>> {
  const authority = new Map<string, ViewerReviewAuthority>();
  const ids = [...new Set(actionIds)];
  if (ids.length === 0) return authority;
  const these = and(inArray(agentActions.id, ids), eq(agentActions.org_id, viewer.org_id));
  // The review gate and source check planned only for the kinds of these
  // actions, read on the snapshot they run on. An action out of the scope
  // would read as not reviewable, so the scope covers every row read here;
  // source_current is read only where reviewable is true.
  const rows = await db.transaction(async (tx) => {
    const scope = await readReviewGateScope(tx, sql`FROM ${agentActions} WHERE ${these}`);
    return tx
      .select({
        ...requesterActionColumns,
        action: agentActions.action,
        reviewable: sql<boolean>`coalesce((${reviewableActionSql(viewer, scope)}), false)`,
        source_current: sql<boolean>`coalesce((${actionSourceAuthoritySql(viewer.id, 'review', scope)}), false)`,
      })
      .from(agentActions)
      .where(these);
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  const membership = await loadReviewMembership(viewer.id, viewer.org_id);
  const requesters = await loadActionRequesterIds(rows);
  const appRunRows: AppRunReviewRow[] = [];
  for (const row of rows) {
    const requesterId = requesters.get(row.id) ?? row.user_id;
    if (!row.reviewable) {
      authority.set(row.id, { viewer_can_approve: false, viewer_can_reject: false });
    } else if (row.action === APP_RUN_APPROVAL_ACTION) {
      // The resolver's reviewer rule and source, then the App Run release
      // rules (appRunRows, below).
      const general = async (decision: 'approve' | 'reject') => row.source_current
        && await reviewerRefusal(decision, row, viewer.id, membership, { requesterId }) === null;
      appRunRows.push({ ...row, approve: await general('approve'), reject: await general('reject') });
    } else if (!isApprovalResolverAction(row.action)) {
      // The routes' gate is the whole reviewer rule for ordinary actions.
      authority.set(row.id, { viewer_can_approve: true, viewer_can_reject: true });
    } else {
      const decide = async (decision: 'approve' | 'reject') => row.source_current
        && await reviewerRefusal(decision, row, viewer.id, membership, { requesterId }) === null;
      authority.set(row.id, { viewer_can_approve: await decide('approve'), viewer_can_reject: await decide('reject') });
    }
  }
  if (appRunRows.length > 0) {
    // Rows keep the caller's order, which decides which ones get the live approve check.
    appRunRows.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
    let resolver: PostgresAppRunApprovalResolver | null = null;
    try { resolver = await appRunApprovalResolver(); } catch { /* App Runs unavailable: the endpoint refuses too */ }
    const flags = resolver ? await resolver.reviewAuthority(viewer.org_id, viewer.id, appRunRows) : new Map();
    for (const row of appRunRows) {
      authority.set(row.id, flags.get(row.id) ?? { viewer_can_approve: false, viewer_can_reject: false });
    }
  }
  return authority;
}

/** Look up the employee row for a queued action so we can rebuild ctx. */
async function loadEmployeeForAction(employeeId: string, orgId: string) {
  const [row] = await db
    .select({
      id: agentEmployees.id,
      org_id: agentEmployees.org_id,
      user_id: agentEmployees.user_id,
      name: agentEmployees.name,
      slug: agentEmployees.slug,
      trust_level: agentEmployees.trust_level,
      disabled_tools: agentEmployees.disabled_tools,
      unhealthy: agentEmployees.unhealthy,
      unhealthy_reason: agentEmployees.unhealthy_reason,
      ownerLeft: agentOwnerLeftSql(orgId),
      is_active: agentEmployees.is_active,
      is_deleted: agentEmployees.is_deleted,
      runtime_kind: agentEmployees.runtime_kind,
    })
    .from(agentEmployees)
    .where(eq(agentEmployees.id, employeeId))
    .limit(1);
  return row ?? null;
}

function buildCtxFromEmployee(emp: {
  id: string;
  org_id: string;
  slug: string;
  trust_level: string;
  disabled_tools: string[] | null;
  unhealthy: boolean;
  unhealthy_reason: string | null;
  is_active: boolean;
  is_deleted: boolean;
  runtime_kind: string;
}): ToolContext {
  return {
    org_id: emp.org_id,
    employee_id: emp.id,
    employee_slug: emp.slug,
    trust_level: emp.trust_level as TrustLevel,
  };
}

/** Check the proposing employee before any new decision, including approvals
 * that have their own executor. Human proposals have no employee to check. */
export async function approvalEmployeeContext(
  row: typeof agentActions.$inferSelect,
): Promise<ToolContext | ApprovalResolverError | null> {
  if (!row.agent_employee_id) return null;
  const emp = await loadEmployeeForAction(row.agent_employee_id, row.org_id);
  if (emp && emp.org_id !== row.org_id) {
    return { status: 'error', code: 'FORBIDDEN', message: 'This agent does not belong to this workspace.' };
  }
  const ctx = emp ? {
    ...buildCtxFromEmployee(emp),
    ...(row.channel_event_id ? { channel_event_id: row.channel_event_id } : {}),
    ...(row.runtime_request_key ? { runtime_request_key: row.runtime_request_key } : {}),
  } : null;
  const isModule = MODULE_MUTATION_ACTIONS.has(row.action);
  async function refuse(code: 'EMPLOYEE_MISSING' | 'INVALID_STATE' | 'FORBIDDEN', message: string): Promise<ApprovalResolverError> {
    // Module proposals expire with a scrubbed record and receipt. Other
    // proposals can still be declined or reviewed after the agent returns.
    if (isModule) {
      await expireModuleActionForEmployeePolicy({ row, reason: message, ctx });
      return { status: 'error', code: 'INVALID_STATE', message, employeeRefusal: true };
    }
    return { status: 'error', code, message, employeeRefusal: true };
  }

  // Defty's system row is hidden from the employee list, but still runs.
  if (!emp || (emp.is_deleted && emp.runtime_kind !== 'defty_system')) {
    return refuse('EMPLOYEE_MISSING', 'This agent was removed. Ask another agent to do this.');
  }
  const stopped = emp.unhealthy && (isModule || emp.runtime_kind !== 'defty_system');
  if (stopped || !emp.is_active) {
    // Both restart and resume require a current owner, even on older active agents.
    if (emp.ownerLeft) return refuse('EMPLOYEE_MISSING', OWNER_LEFT_MESSAGE);
    const { owner_only } = await agentManagementView({ orgId: row.org_id, userId: row.user_id, role: null }, emp.user_id);
    if (stopped) return refuse('INVALID_STATE', stoppedAgentMessage(emp.unhealthy_reason, emp.name, owner_only));
    return refuse('EMPLOYEE_MISSING', deliveryLine(emp.name, 'paused', 'here', owner_only));
  }
  if (await isAgentActionDisabled(emp.disabled_tools, row.org_id, row.action, row.params)) {
    const { owner_only } = await agentManagementView({ orgId: row.org_id, userId: row.user_id, role: null }, emp.user_id);
    const manager = owner_only ? 'the workspace owner' : 'an owner or admin';
    return refuse('FORBIDDEN', `This tool is disabled for ${emp.name}. Ask ${manager} to turn it on.`);
  }
  // A step of a plan is work its maker gave to this agent.
  if (row.plan_id && !await personMayGiveAgentWork(row.org_id, row.user_id, row.agent_employee_id)) {
    return refuse('FORBIDDEN', `${emp.name} no longer takes work from the person who made this plan.`);
  }
  if (isModule && !await mayChangeRecords(db, row.org_id, emp.id)) {
    return refuse('FORBIDDEN', NO_RECORD_CHANGES);
  }
  return ctx;
}

async function dispatchAction(
  actionName: string,
  params: Record<string, unknown>,
  ctx: ToolContext,
  actionId?: string,
  dispatchOpts?: { sourceReaderUserId?: string | null; requesterUserId?: string; taskBasis?: TaskBasis | null; taskReview?: TaskReview },
): Promise<ToolResult> {
  // Phase 7 — skipReceipt=true: the approval resolver owns receipt
  // generation for approved actions (it knows the approver_id). The inner
  // executors only emit receipts in the auto-exec path.
  const opts = {
    skipReceipt: true,
    actionId,
    sourceReaderUserId: dispatchOpts?.sourceReaderUserId ?? null,
  } as const;

  // Outbound connector tools use the same execution boundary as the web
  // approval surface. That boundary rechecks the employee, assignment,
  // connection allowlist, per-tool disable, and transport policy at the
  // instant of execution.
  if (actionName.startsWith('mcp__')) {
    if (!actionId) {
      return {
        content: [{ type: 'text', text: 'Outbound MCP approval is missing an action id' }],
        isError: true,
      };
    }
    const executed = await executeAgentAction(
      actionId,
      actionName,
      params,
      ctx.org_id,
      dispatchOpts?.requesterUserId ?? ctx.employee_id,
      { agentEmployeeId: ctx.employee_id },
    );
    return {
      content: [{
        type: 'text',
        text: JSON.stringify(executed.success ? executed.result : {
          error: executed.error ?? 'MCP tool execution failed',
          result: executed.result,
        }),
      }],
      isError: !executed.success,
    };
  }

  // Dedicated module tools validate + preflight before queueing. Keep these
  // out of normalizeMcpApprovalAction (and therefore out of the generic
  // request_human_approval tool), while still resolving them through this
  // signed approval boundary.
  if (MODULE_MUTATION_ACTIONS.has(actionName)) {
    if (!actionId) {
      return {
        content: [{
          type: 'text',
          text: `${actionName} approval is missing an action id`,
        }],
        isError: true,
      };
    }
    const executed = await executeAgentAction(
      actionId,
      actionName,
      params,
      ctx.org_id,
      dispatchOpts?.requesterUserId ?? ctx.employee_id,
      { agentEmployeeId: ctx.employee_id },
    );
    return {
      content: [{
        type: 'text',
        text: JSON.stringify(executed.success ? executed.result : {
          error: executed.error ?? 'Module mutation execution failed',
          result: executed.result,
        }),
      }],
      isError: !executed.success,
    };
  }

  const normalized = normalizeMcpApprovalAction(
    actionName,
    params,
    ctx.employee_slug,
    'stored',
  );
  if (!normalized.ok) {
    return {
      content: [{ type: 'text', text: normalized.error }],
      isError: true,
    };
  }

  switch (normalized.action) {
    case 'task_create':
      return executeTaskCreate(
        normalized.params as unknown as TaskCreateArgs,
        ctx,
        opts,
      );
    case 'task_update':
      return executeTaskUpdate(
        normalized.params as unknown as TaskUpdateArgs,
        ctx,
        { ...opts, basis: dispatchOpts?.taskBasis, review: dispatchOpts?.taskReview },
      );
    case 'message_post':
      return executeMessagePost(
        normalized.params as unknown as MessagePostArgs,
        ctx,
        opts,
      );
    case 'send_message': {
      const p = normalized.params as unknown as SendMessageArgs & {
        resolved_space_id?: string;
        parent_id?: string | null;
      };
      const target = (p.target ?? {}) as Partial<{ space_id: string }>;
      let spaceId =
        p.resolved_space_id ??
        target.space_id;
      if (!spaceId) {
        return {
          content: [{
            type: 'text',
            text: 'send_message approval is missing resolved_space_id',
          }],
          isError: true,
        };
      }
      if (p.resolved_space_id) {
        const chat = await approvedMessageChat(normalized.params, p.resolved_space_id, ctx);
        if ('refusal' in chat) return { content: [{ type: 'text', text: chat.refusal }], isError: true };
        spaceId = chat.spaceId;
      }
      return executeSendMessage(
        {
          orgId: ctx.org_id,
          spaceId,
          content: p.content,
          parentId: p.parent_id ?? null,
          ctx,
        },
        opts,
      );
    }
    case 'memory_update':
      return executeMemoryUpdate(
        normalized.params as unknown as MemoryUpdateArgs,
        ctx,
        opts,
      );
    case 'wiki_create':
      return executeWikiCreate(
        normalized.params as unknown as WikiCreateArgs,
        ctx,
        opts,
      );
    case 'wiki_update':
      return executeWikiUpdate(
        normalized.params as unknown as WikiUpdateArgs,
        ctx,
        opts,
      );
  }
}

/**
 * Approve a pending action. Idempotent: already-approved actions return
 * the stored result; already-rejected actions return the current status.
 *
 * Permission: the requester or an org owner/admin may review an action.
 */
export async function approveAction(
  actionId: string,
  approverUserId: string,
  options: {
    internal?: boolean;
    appRunFinalGuard?: (tx: AppRunTransaction) => Promise<void>;
    humanWebSessionId?: string;
    taskChangeMark?: string;
    /** Set only by applySuggestion (lib/document-suggestions.ts): the asker's choice, which the claim under the lease takes. */
    suggestionClaim?: SuggestionClaim;
  } = {},
): Promise<ApprovalResolverResult> {
  const seen: { suggestionToken?: string } = {};
  const locked = async (lease: DbAdvisoryLease) => {
    let outcome: ApprovalResolverResult | undefined;
    try {
      outcome = await approveActionLocked(actionId, approverUserId, { ...options, seen }, lease);
      return outcome;
    } finally {
      // An edit suggestion this request claimed, for an approval that didn't
      // start, goes back to pending before the lease is released: only its own
      // claim (the token), and not once the lease is lost (fix rounds 1 and 2,
      // I1). Also when the approval threw (M7 consult O-F9): the release only
      // touches a claim whose action is still pending.
      const released = outcome === undefined || (outcome.status === 'error' && outcome.code !== 'LEASE_LOST');
      if (seen.suggestionToken && released && !lease.lost) {
        await releaseSuggestionClaimInTx(db, actionId, seen.suggestionToken);
      }
    }
  };
  // The execution lease is held for the whole approval so a recovery can
  // tell a live executor from one that is gone. An apply from the document
  // review waits for it at most suggestionApplyLeaseWaitMs (N2), then answers
  // that the suggestion is being resolved, having changed nothing.
  let result: ApprovalResolverResult;
  if (options.suggestionClaim) {
    const held = await withApprovalLeaseWithin(actionId, suggestionApplyLeaseWaitMs(), locked);
    if (!held.acquired) return { status: 'error', code: 'SUGGESTION_ALREADY_RESOLVING', message: 'This suggestion is already being applied, or has been settled' };
    result = held.value;
  } else {
    result = await withApprovalLease(actionId, locked);
  }
  if (result.status === 'approved' || result.status === 'rejected' || result.code === 'EXECUTE_FAILED') {
    await publishApprovalResolution(actionId, approverUserId);
  }
  if (!carriesNoActionContent(result)
    && !await callerMayReceiveResult(actionId, approverUserId, 'approve', options.internal)) return notReviewer();
  return result;
}

async function approveActionLocked(
  actionId: string,
  approverUserId: string,
  options: {
    internal?: boolean;
    appRunFinalGuard?: (tx: AppRunTransaction) => Promise<void>;
    humanWebSessionId?: string;
    taskChangeMark?: string;
    /** Maintenance resume of a decision already recorded under `approverUserId`. */
    resume?: boolean;
    suggestionClaim?: SuggestionClaim;
    /** This request's claim token once it has claimed the action's edit suggestion, for approveAction. */
    seen?: { suggestionToken?: string };
  },
  lease: DbAdvisoryLease,
): Promise<ApprovalResolverResult> {
  // Pre-checks read immutable fields so they are safe to run before the
  // atomic claim. If any pre-check fails we return without ever flipping
  // the row.
  const [row] = await db
    .select()
    .from(agentActions)
    .where(eq(agentActions.id, actionId))
    .limit(1);

  if (!row) {
    return {
      status: 'error',
      code: 'NOT_FOUND',
      message: `agent_actions row ${actionId} not found`,
    };
  }

  const isModuleMutation = MODULE_MUTATION_ACTIONS.has(row.action);
  const isModuleTaskLink = isModuleTaskLinkWriteAction(row.action);

  // Authorize before returning or repairing any durable terminal state. A
  // terminal retry may create missing receipts/attention artifacts, so it is
  // not a side-effect-free read and must not be reachable cross-org.
  const membership = await loadReviewMembership(approverUserId, row.org_id);
  const requesterId = await loadActionRequesterId(row);
  const refusal = await reviewerRefusal('approve', row, approverUserId, membership, { internal: options.internal, requesterId });
  if (refusal) return reviewerRefusalResult(row, approverUserId, refusal);

  // A maintenance resume carries out a decision already made; the reviewer
  // rule applies to new decisions and to every other read of the row.
  const resumesRecordedDecision = options.resume === true
    && row.approval_status === 'approved' && row.executed_at === null;
  // The reviewer rule is part of the predicate of the claim below, so a
  // reviewer who loses the right after this read cannot claim the action.
  let reviewerGuard: SQL | undefined;
  if (!options.internal && !hasOwnReviewerRule(row.action) && !resumesRecordedDecision) {
    const reviewer = await currentActionReviewerSql({ id: approverUserId, org_id: row.org_id });
    if (!reviewer) return notReviewer();
    reviewerGuard = and(eq(agentActions.org_id, row.org_id), reviewer)!;
    const [reviewable] = await db.select({ id: agentActions.id }).from(agentActions)
      .where(and(eq(agentActions.id, actionId), reviewerGuard)).limit(1);
    if (!reviewable) return notReviewer();
  }

  const sourceReaderId = options.internal ? undefined : approverUserId;
  const decisionSourceFor = (purpose: SourcePurpose) => and(
    decisionSourceSql(row, requesterId, sourceReaderId, options.internal,
      // Every decision that still executes: a pending one, and the resume or
      // retry of an approval that recorded no outcome (DFX3: nothing runs for
      // a requester who lost the room). Terminal rows keep their answers.
      row.approval_status === 'pending' || (row.approval_status === 'approved' && row.executed_at === null), purpose),
    reviewerGuard,
  )!;
  // A human can read a decision or learn why it cannot run. Any actual
  // claim or dispatch below still requires the live employee's authority.
  const decisionSource = decisionSourceFor('work');
  const reviewSource = sourceReaderId ? decisionSourceFor('review') : decisionSource;
  const [sourceCurrent] = await db.select({ id: agentActions.id }).from(agentActions)
    .where(and(eq(agentActions.id, actionId), reviewSource)).limit(1);
  if (!sourceCurrent) return sourceUnavailable();

  const pendingCtx = row.approval_status === 'pending' ? await approvalEmployeeContext(row) : null;
  if (pendingCtx && 'status' in pendingCtx) return pendingCtx;
  if ((row.approval_status === 'pending' || resumesRecordedDecision)
    && !await mayRunApprovedAction(row, resumesRecordedDecision ? row.approved_by_user_id : approverUserId)) return notReviewer();

  if (row.action === APP_RUN_APPROVAL_ACTION) {
    return (await appRunApprovalResolver()).approve(actionId, approverUserId, options.appRunFinalGuard);
  }

  // This call holds the action's lease, so an approval that was claimed but
  // never recorded an outcome has no live executor. It is not re-run.
  if (isInterruptedApproval(row, 'resolver')) {
    const recovery = await recoverInterruptedApproval(row, {}, 'resolver', lease);
    if (recovery.kind === 'settled_failed') {
      return { status: 'error', code: 'EXECUTE_FAILED', message: APPROVAL_INTERRUPTED_ERROR };
    }
    if (recovery.kind === 'lease_lost') return leaseLost(actionId);
    return {
      status: 'error',
      code: 'INVALID_STATE',
      message: REQUEST_CHANGED_MESSAGE,
    };
  }

  const resumesApprovedModule = isModuleMutation
    && row.approval_status === 'approved'
    && row.executed_at === null;

  // A module mutation is durable/idempotent, so approved-but-unexecuted rows
  // are safe to resume after a process crash. Completed approvals also retry
  // receipt generation, which is itself idempotent.
  if (row.approval_status === 'approved' && !resumesApprovedModule) {
    if (isModuleMutation || isModuleTaskLink) await ensureApprovedModuleReceipt(row);
    if (row.action === 'app_record_mirror_nominate' && row.result == null) {
      return {
        status: 'error',
        code: 'EXECUTE_FAILED',
        message: row.error ? row.error.slice(0, 2000) : 'earlier approval attempt failed',
      };
    }
    return {
      status: 'approved',
      decidedElsewhere: true, message: alreadyApprovedMessage(row.approved_by_user_id, approverUserId),
      result: row.result ?? undefined,
    };
  }
  if (row.approval_status === 'rejected') {
    if (isModuleMutation) await repairRejectedModuleTerminalState(row);
    return {
      status: 'rejected',
      decidedElsewhere: true, message: ALREADY_DISMISSED_MESSAGE,
    };
  }
  if (row.approval_status === 'expired') {
    if (isModuleMutation) await repairExpiredModuleTerminalState(row);
    if (row.action === 'app_record_mirror_nominate') {
      return {
        status: 'error',
        code: 'EXECUTE_FAILED',
        message: row.error ? row.error.slice(0, 2000) : 'nomination can no longer be approved',
      };
    }
    return {
      status: 'error',
      code: 'NOT_FOUND',
      message: EXPIRED_APPROVAL_MESSAGE,
    };
  }
  if (row.approval_status !== 'pending' && !resumesApprovedModule) {
    return {
      status: 'error',
      code: 'INVALID_STATE',
      message: NOT_WAITING_APPROVAL_MESSAGE,
    };
  }

  // Record-mirror nominations resolve by re-running the owner's ordinary human
  // review()/confirm() authority — never from the agent's grant — so a receipt
  // is only ever issued after a fresh consent/account/policy re-check.
  if (row.action === 'app_record_mirror_nominate') {
    // No recovery settles a record-mirror approval, so its claim fence alone
    // guards these writes.
    return resolveRecordMirrorNominationAction(row, approverUserId, options);
  }

  // Voluntary 4-state external decisions (accepted -> authorized -> reported -> verified).
  // Deft never executes the external account call itself; authorization re-checks
  // pinned target coordinates and expiry before issuing the authorization digest.
  if (row.action === EXTERNAL_DECISION_ACTION) {
    await reviewerRecheckPoint('before_decision', actionId);
    const extraWhere: SQL[] = [
      ...(reviewerGuard ? [reviewerGuard] : []),
      ...(decisionSource ? [decisionSource] : []),
    ];
    const authResult = await authorizeExternalDecision({
      orgId: row.org_id,
      decisionId: row.id,
      actorUserId: approverUserId,
      extraWhere,
    });
    if (!authResult.ok) {
      if (authResult.code === 'CONFLICT') {
        const [winner] = await db
          .select()
          .from(agentActions)
          .where(and(eq(agentActions.id, actionId), eq(agentActions.org_id, row.org_id)))
          .limit(1);
        if (winner?.approval_status === 'approved') {
          return {
            status: 'approved',
            decidedElsewhere: true,
            message: alreadyApprovedMessage(winner.approved_by_user_id, approverUserId),
            result: winner.result ?? undefined,
          };
        }
        if (winner?.approval_status === 'rejected') {
          return {
            status: 'rejected',
            decidedElsewhere: true,
            message: ALREADY_DISMISSED_MESSAGE,
          };
        }
        if (winner?.approval_status === 'expired') {
          return {
            status: 'error',
            code: 'NOT_FOUND',
            message: EXPIRED_APPROVAL_MESSAGE,
          };
        }
        if (winner?.approval_status === 'pending') {
          if (reviewerGuard) {
            const [stillReviewer] = await db
              .select({ id: agentActions.id })
              .from(agentActions)
              .where(and(eq(agentActions.id, actionId), reviewerGuard))
              .limit(1);
            if (!stillReviewer) {
              return {
                status: 'error',
                code: 'NOT_AUTHORIZED',
                message: 'only the reviewer of this action may decide it',
              };
            }
          }
          return {
            status: 'error',
            code: 'NOT_AUTHORIZED',
            message: 'The action source is no longer available',
          };
        }
        return {
          status: 'error',
          code: 'INVALID_STATE',
          message: NOT_WAITING_APPROVAL_MESSAGE,
        };
      }
      return { status: 'error', code: authResult.code, message: authResult.reason };
    }
    await resolveAttentionBySource({
      orgId: row.org_id,
      sourceType: 'agent_action',
      sourceId: row.id,
      resolution: 'approved',
      actorUserId: approverUserId,
    }).catch(() => {});
    return { status: 'approved', result: authResult.decision };
  }

  // Retained native proposals remain audit records, never replacement sends.
  if(row.source==='native_email'||row.action==='email_send')return {status:'error',code:'UNSUPPORTED_ACTION',message:'The built-in mailbox action is retired'};
  // write_canvas is retired (CONN-A1): a row queued before it was is refused, and nothing is written.
  if (row.action === 'write_canvas') return { status: 'error', code: 'UNSUPPORTED_ACTION', message: WRITE_CANVAS_RETIRED_ERROR };
  // An edit suggestion's executor is executeAction's: edit_document is a registered action tool (M7).
  const isNativeAction = ACTION_TOOLS.has(row.action);
  if (!MCP_ACTION_KINDS.has(row.action) && !row.action.startsWith('mcp__') && !isNativeAction) {
    return {
      status: 'error',
      code: 'UNSUPPORTED_ACTION',
      message: `approval resolver does not handle action kind "${row.action}"`,
    };
  }

  const requiresEmployee = row.action.startsWith('mcp__') || (
    MCP_ACTION_KINDS.has(row.action) && !isModuleMutation
  );
  if (!row.agent_employee_id && requiresEmployee) {
    return {
      status: 'error',
      code: 'EMPLOYEE_MISSING',
      message: 'queued MCP action has no agent_employee_id',
    };
  }

  let claimToken: ClaimToken | null = resumesApprovedModule
    ? await currentClaimToken(row.id, row.org_id)
    : null;
  if (resumesApprovedModule && !claimToken) {
    return { status: 'error', code: 'INVALID_STATE', message: REQUEST_CHANGED_MESSAGE };
  }

  if (resumesApprovedModule) {
    const committed = await recoverModuleMutationByAgentActionId(row.org_id, row.id);
    if (committed) {
      if (lease.lost) return leaseLost(actionId);
      const recoveredParams = {
        ...sanitizeModuleActionParamsForHistory(row.action, row.params),
        idempotency_digest: committed.idempotencyDigest,
        input_digest: committed.inputDigest,
      };
      const recoveredRow = await db.transaction(async (tx) => {
        const [stamped] = await tx
          .update(agentActions)
          .set({
            executed_at: new Date(),
            result: committed.mutation,
            after_state: committed.mutation,
            error: null,
            params: recoveredParams,
          })
          .where(and(
            eq(agentActions.id, row.id),
            eq(agentActions.org_id, row.org_id),
            eq(agentActions.approval_status, 'approved'),
            sql`${agentActions.executed_at} IS NULL`,
            ownsClaim(claimToken!),
          ))
          .returning();
        if (!stamped) return null;
        // The terminal action payload is scrubbed, so use the original
        // proposal params while atomically closing its linked WorkIntent.
        await markWorkIntentConvertedForAction({
          actionId: row.id,
          orgId: row.org_id,
          actionParams: row.params,
          result: committed.mutation,
          convertedBy: row.approved_by_user_id ?? approverUserId,
        }, tx);
        return stamped;
      });
      if (recoveredRow) {
        await ensureApprovedModuleReceipt(recoveredRow);
        // This request resumed an approval another request had already decided.
        return { status: 'approved', decidedElsewhere: true, result: committed.mutation };
      }
    }
  }

  // Recover a committed module result even if the employee later changed.
  // Only an outstanding mutation needs permission to run now.
  const ctx = resumesApprovedModule ? await approvalEmployeeContext(row) : pendingCtx;
  if (ctx && 'status' in ctx) return ctx;

  if (isModuleMutation) {
    try {
      await preflightAgentModuleAction(
        row.action,
        recordValue(row.params),
        row.org_id,
        row.user_id,
        row.agent_employee_id ?? undefined,
        { trustedHumanMcpPrincipal: hasHumanMcpBulkProvenance(row) },
      );
    } catch (error) {
      const reason = `Module action no longer passes execution policy: ${
        error instanceof Error ? error.message : String(error)
      }`;
      await expireModuleActionForEmployeePolicy({ row, reason, ctx });
      return { status: 'error', code: 'INVALID_STATE', message: reason };
    }
  }

  // A comment on a spreadsheet while spreadsheets are switched off: refused before the claim, so nothing is
  // written and the comment stays pending with its text (lib/document-comments.ts).
  if (row.action === COMMENT_ON_DOCUMENT_ACTION && await commentWaitsForSpreadsheets(row.org_id, row.id)) {
    return { status: 'error', code: 'NOT_FOUND', message: 'Document not found' };
  }

  // A document edit suggestion is claimed with the blocks to apply, under
  // this request's lease, after the reviewer rule and as late as it can be
  // before the action is (lib/document-suggestions.ts): the document must
  // still be at the revision the asker saw, or nothing changes.
  if (row.action === DOCUMENT_EDIT_ACTION && !resumesApprovedModule) {
    if (lease.lost) return leaseLost(actionId);
    const claim = await prepareSuggestionForApproval(row.org_id, row.id, options.suggestionClaim ?? null, lease);
    if (claim.refusal) return { status: 'error', code: claim.refusal.code, message: claim.refusal.message };
    if (claim.claimToken && options.seen) options.seen.suggestionToken = claim.claimToken;
  }

  // Phase 12 review fix — atomic claim. Two concurrent callers could both
  // pass the `status === 'pending'` read above; the UPDATE … WHERE … AND
  // approval_status = 'pending' only succeeds for one of them. If this
  // returns zero rows, we lost the race and return the idempotent result.
  if (!resumesApprovedModule) {
    await reviewerRecheckPoint('before_decision', actionId);
    // An edit suggestion's approval doesn't claim the action once its lease is lost.
    if (row.action === DOCUMENT_EDIT_ACTION && lease.lost) return leaseLost(actionId);
    // The requester's room-access lock (shared) first, so the claiming
    // statement never reads access from before a loss that commits while it
    // waits (lib/room-access-lock.ts).
    const claimed = await db.transaction(async (tx) => {
      await lockRoomAccessForClaim(tx, row.org_id, requesterId, row.id);
      return tx.execute(
      // The executing marker is the one the ordinary approval claim writes:
      // approval surfaces show the row as executing until an outcome write
      // (or recovery) replaces `result`.
      sql`UPDATE agent_actions
             SET approval_status = 'approved',
                 approved_at = clock_timestamp(),
                 approved_by_user_id = ${approverUserId},
                 result = jsonb_build_object('lifecycle_state', 'executing', 'started_at', ${new Date().toISOString()}::text)
           WHERE id = ${actionId} AND approval_status = 'pending'
             AND ${decisionSource}
           RETURNING approved_at::text AS token`,
      );
    });
    const claimedRows =
      (claimed as { rows?: any[] }).rows ?? (claimed as unknown as any[]);
    claimToken = typeof claimedRows[0]?.token === 'string' ? claimedRows[0].token : null;
    if (claimedRows.length === 0 || !claimToken) {
      const [winner] = await db
        .select()
        .from(agentActions)
        .where(and(eq(agentActions.id, actionId), actionSourceAuthoritySql(sourceReaderId, sourceReaderId ? 'review' : 'work')))
        .limit(1);
      if (winner?.approval_status === 'approved') {
        if (isModuleMutation && winner.executed_at === null) {
          return {
            status: 'error',
            code: 'INVALID_STATE',
            message: `${alreadyApprovedMessage(winner.approved_by_user_id, approverUserId)} Try again if it has not finished.`,
          };
        }
        if (isModuleMutation || isModuleTaskLink) await ensureApprovedModuleReceipt(winner);
        return {
          status: 'approved',
          decidedElsewhere: true, message: alreadyApprovedMessage(winner.approved_by_user_id, approverUserId),
          result: winner.result ?? undefined,
        };
      }
      if (winner?.approval_status === 'rejected') {
        if (isModuleMutation) await repairRejectedModuleTerminalState(winner);
        return { status: 'rejected', decidedElsewhere: true, message: ALREADY_DISMISSED_MESSAGE };
      }
      if (winner?.approval_status === 'expired') {
        if (isModuleMutation) await repairExpiredModuleTerminalState(winner);
        return {
          status: 'error',
          code: 'NOT_FOUND',
          message: EXPIRED_APPROVAL_MESSAGE,
        };
      }
      // Still pending: the claim's source rule failed in the statement (for
      // example the requester lost the room between the read and the claim).
      if (winner?.approval_status === 'pending') return sourceUnavailable();
      return {
        status: 'error',
        code: 'INVALID_STATE',
        message: NOT_WAITING_APPROVAL_MESSAGE,
      };
    }
  } else {
    // A reviewer's retry, or the maintenance resume, of an approved module
    // write runs only while the caller still reviews the action and the
    // requester keeps its rooms (DFX3), checked as late as the claim would be
    // and under the same locks: the requester's room-access lock and the
    // source rooms' row locks.
    if (reviewerGuard) await reviewerRecheckPoint('before_decision', actionId);
    const stillCurrent = await db.transaction(async (tx) => {
      await lockRoomAccessForClaim(tx, row.org_id, requesterId, actionId);
      const [current] = await tx.select({ id: agentActions.id }).from(agentActions)
        .where(and(eq(agentActions.id, actionId), decisionSource)).limit(1);
      return Boolean(current);
    });
    if (!stillCurrent) return reviewerGuard ? notReviewer() : sourceUnavailable();
  }

  await reviewerRecheckPoint('before_execute', actionId);
  let toolResult: ToolResult;
  let caughtError: Error | null = null;
  let personalRefusal: string | null = null;
  try {
    let actionParams = (row.params ?? {}) as Record<string, unknown>;
    // A card made from a chat message took its name and its id from one project, which may have another name by now.
    if (row.source === CAPTURE_ACTION_SOURCE && actionParams.project_id) actionParams = { ...actionParams, project_name: undefined };
    const sourceReaderUserId = captureSourceUserId(row);
    if (!await mayRunApprovedAction(row, resumesRecordedDecision ? row.approved_by_user_id : approverUserId)
      || !await actionSourceIsCurrent(actionId, sourceReaderId, 'work', true)) {
      toolResult = { content: [{ type: 'text', text: sourceUnavailable().message }], isError: true };
    } else if ((personalRefusal = await personalActionRefusal(row.org_id, actionId))) {
      await endRefusedComment(row.org_id, actionId, row.action);
      toolResult = { content: [{ type: 'text', text: personalRefusal }], isError: true };
    } else if (
      isNativeAction
      && (!MCP_ACTION_KINDS.has(row.action) || (isModuleMutation && !ctx))
    ) {
      const executed = await executeAgentAction(
        row.id,
        row.action,
        actionParams,
        row.org_id,
        row.user_id,
        {
          agentEmployeeId: row.agent_employee_id ?? undefined,
          approvedByUserId: approverUserId,
          trustedHumanMcpPrincipal: hasHumanMcpBulkProvenance(row),
          // The edit suggestion this approval claimed: the executor writes only under it.
          ...(options.seen?.suggestionToken ? { suggestionClaimToken: options.seen.suggestionToken } : {}),
        },
      );
      toolResult = {
        content: [{
          type: 'text',
          text: JSON.stringify(executed.success ? executed.result : {
            error: executed.error ?? 'Action execution failed',
            result: executed.result,
          }),
        }],
        isError: !executed.success,
      };
    } else {
      toolResult = await dispatchAction(
        row.action,
        actionParams,
        ctx!,
        row.id,
        {
          sourceReaderUserId, requesterUserId: row.user_id, taskBasis: taskBasisIn(row.before_state),
          taskReview: { actionId, reviewerId: approverUserId, mark: options.taskChangeMark },
        },
      );
    }
  } catch (err) {
    // Raw exception text (a database error carries SQL and values) never
    // reaches the approver: it is logged and replaced with a reference.
    caughtError = new Error(clientSafeErrorMessage(err, `approval ${row.action}`));
    toolResult = {
      content: [{ type: 'text', text: caughtError.message }],
      isError: true,
    };
  }

  const isError = toolResult.isError === true;
  const rawResultText = toolResult.content?.[0]?.text ?? '';
  // Tool error text can wrap a raw exception (as JSON or as "x failed: …").
  const resultText = isError ? clientSafeErrorText(rawResultText, `approval ${row.action}`) : rawResultText;
  // A typed wiki proposal refusal is recorded with its code, so every answer
  // for this action can name it.
  const wikiRefusal = isError && !caughtError ? wikiProposalRefusalCode(row.action, toolResult.structuredContent, resultText) : null;
  let parsedResult: unknown = resultText;
  try {
    parsedResult = JSON.parse(rawResultText);
  } catch {
    // leave as string
  }

  // An edit suggestion the executor could not apply with nothing written
  // (the document moved since the revision the asker saw, live editing was
  // busy, or nothing chosen is left): the action and the suggestion go back
  // to pending under this request's claim, as a retryable failure leaves an
  // ordinary approval, and the asker is sent to review it again.
  const suggestionRetry = row.action === DOCUMENT_EDIT_ACTION && isError && !caughtError ? suggestionRetryOf(parsedResult) : null;
  if (suggestionRetry) {
    if (lease.lost) return leaseLost(actionId);
    const reopened = await db.transaction(async (tx) => {
      const [back] = await tx.update(agentActions)
        .set({ approval_status: 'pending', approved_at: null, approved_by_user_id: null, executed_at: null, result: null, error: null })
        .where(and(
          eq(agentActions.id, actionId),
          eq(agentActions.org_id, row.org_id),
          eq(agentActions.approval_status, 'approved'),
          ownsClaim(claimToken!),
        ))
        .returning({ id: agentActions.id });
      if (!back) return false;
      if (options.seen?.suggestionToken) await releaseSuggestionClaimInTx(tx, actionId, options.seen.suggestionToken);
      return true;
    });
    if (reopened) {
      const refused = suggestionRetryRefusal(suggestionRetry, options.suggestionClaim?.fromReview === true);
      return { status: 'error', code: refused.code, message: refused.message };
    }
  }

  // Return only our own claim. The proposal keeps its original basis for every reviewer.
  const taskEdited = row.action === 'task_update' && isError && !caughtError ? taskEditedIn(toolResult.structuredContent) : null;
  if (taskEdited) {
    if (lease.lost) return leaseLost(actionId);
    const [back] = await db.update(agentActions)
      .set({ approval_status: 'pending', approved_at: row.approved_at, approved_by_user_id: row.approved_by_user_id, result: row.result })
      .where(and(eq(agentActions.id, actionId), eq(agentActions.org_id, row.org_id), eq(agentActions.approval_status, 'approved'), ownsClaim(claimToken!)))
      .returning({ id: agentActions.id });
    if (!back) return leaseLost(actionId);
    return { status: 'error', ...taskEdited };
  }

  const partialBulkResult = row.action === MODULE_RECORD_BULK_CREATE_ACTION
    && isError
    && parsedResult !== null
    && typeof parsedResult === 'object'
    && !Array.isArray(parsedResult)
    && (parsedResult as Record<string, unknown>).result !== null
    && typeof (parsedResult as Record<string, unknown>).result === 'object'
    ? (parsedResult as Record<string, unknown>).result
    : null;

  // Stamp exec outcome on the row. approval_status is already 'approved'
  // from the atomic claim; we only touch executed_at + result/error here.
  const now = new Date();
  const terminalParams = terminalModuleActionParams(row.action, row.params, ctx, {
    orgId: row.org_id,
    userId: row.user_id,
    agentEmployeeId: row.agent_employee_id,
  }, hasHumanMcpBulkProvenance(row));
  if (lease.lost) return leaseLost(actionId);
  const stampedAction = await db.transaction(async (tx) => {
    const [stamped] = await tx
      .update(agentActions)
      .set({
        executed_at: now,
        result: (partialBulkResult ?? (wikiRefusal ? wikiProposalRefusal(wikiRefusal) : isError ? null : parsedResult)) as any,
        error: isError ? String(resultText).slice(0, 2000) : null,
        ...(terminalParams ? { params: terminalParams } : {}),
      })
      .where(and(
        eq(agentActions.id, actionId),
        eq(agentActions.org_id, row.org_id),
        eq(agentActions.approval_status, 'approved'),
        ownsClaim(claimToken!),
      ))
      .returning({ id: agentActions.id });
    if (!stamped) return null;
    if (isError) {
      await markWorkIntentFailedForAction({
        actionId: row.id,
        orgId: row.org_id,
        actionParams: row.params,
        reason: resultText || caughtError?.message || 'execution failed',
      }, tx);
      // A failed approval closes its edit suggestion in this commit, whatever
      // stopped it: the source check above, or anything the executor didn't
      // settle itself (fix round 1, I3).
      if (row.action === DOCUMENT_EDIT_ACTION && options.seen?.suggestionToken) {
        await syncSuggestionWithAction(tx, row.id, 'cancelled', options.seen.suggestionToken);
      }
    } else {
      await markWorkIntentConvertedForAction({
        actionId: row.id,
        orgId: row.org_id,
        actionParams: row.params,
        result: parsedResult,
        convertedBy: row.approved_by_user_id ?? approverUserId,
      }, tx);
    }
    return stamped;
  });

  // Installation disable/write-revoke may have terminalized this action while
  // the executor was waiting for the same installation lock. In that case the
  // lifecycle decision won: do not overwrite its history, emit a contradictory
  // approval receipt, or change the linked WorkIntent a second time.
  if (!stampedAction) {
    const [terminal] = await db
      .select({ approval_status: agentActions.approval_status, error: agentActions.error })
      .from(agentActions)
      .where(and(eq(agentActions.id, actionId), eq(agentActions.org_id, row.org_id)))
      .limit(1);
    return {
      status: 'error',
      code: 'INVALID_STATE',
      message: terminal?.error ?? `action ${actionId} was terminalized while execution was in progress`,
    };
  }

  // Invalidate platform_context cache for the employee so the next turn
  // sees the new state. executeTaskCreate etc. already do this, but we
  // call it again in case the exec failed before that point.
  try {
    const { invalidatePlatformContextCacheFor } = await import(
      './mcp-tools/context.js'
    );
    if (ctx) invalidatePlatformContextCacheFor(ctx.employee_id);
  } catch {
    // best-effort
  }

  // ── Phase 7 — signed approval receipt ────────────────────────────────
  // The approval decision itself is audit-recorded regardless of whether
  // the inner executor succeeded. decision_reason captures the failure
  // message so a compliance officer can read "approved but execution
  // failed: X" instead of silently losing the decision.
  const proposer = isModuleMutation
    ? moduleProposer(row)
    : row.source === 'defty_capture'
      ? { proposer: 'defty' as const, proposerId: row.user_id }
      : { proposer: 'employee' as const, proposerId: ctx?.employee_id ?? null };
  await generateReceipt({
    actionId: row.id,
    orgId: row.org_id,
    employeeId: ctx?.employee_id ?? null,
    proposer: proposer.proposer,
    proposerId: proposer.proposerId,
    approverId: row.approved_by_user_id ?? approverUserId,
    decision: 'approved',
    decisionReason: isError
      ? `execution failed: ${resultText || caughtError?.message || 'unknown'}`.slice(0, 2000)
      : null,
    actionName: row.action,
    actionParams: sanitizeModuleActionParamsForReceipt(row.action, row.params),
    resultJson: isError ? null : parsedResult,
  });

  if (isError) {
    return {
      status: 'error',
      code: 'EXECUTE_FAILED',
      message: resultText || caughtError?.message || 'execution failed',
      ...(wikiRefusal ? { refusalCode: wikiRefusal } : {}),
    };
  }

  return {
    status: 'approved',
    // Resuming an already-approved module action: the decision was made by an earlier request.
    ...(resumesApprovedModule ? { decidedElsewhere: true as const } : {}),
    result: parsedResult,
  };
}

/** Owner-only approval of an agent-nominated record mirror. The nomination is
 * resolved by re-running the owner's ordinary human review()/confirm() authority
 * under the owner's current web session, so a receipt is never issued from the
 * agent's grant. Any consent/account/policy drift fails closed with a clear
 * app-neutral reason and no receipt. Idempotent: a second approve returns the
 * stored receipt. */
async function resolveRecordMirrorNominationAction(
  row: typeof agentActions.$inferSelect,
  approverUserId: string,
  options: { internal?: boolean; humanWebSessionId?: string },
): Promise<ApprovalResolverResult> {
  // Only a person approving in the Deft web app can approve: MCP tokens, agents
  // and internal callers never carry a web session, so they are refused before
  // the card is claimed.
  if (options.internal || !options.humanWebSessionId) {
    return { status: 'error', code: 'FORBIDDEN', message: 'Approve this request in Deft' };
  }
  const [session] = await db
    .select({ id: webSessions.id, expires_at: webSessions.expires_at })
    .from(webSessions)
    .where(and(
      eq(webSessions.id, options.humanWebSessionId),
      eq(webSessions.user_id, approverUserId),
      eq(webSessions.org_id, row.org_id),
      isNull(webSessions.revoked_at),
    ))
    .limit(1);
  if (!session || session.expires_at.getTime() <= Date.now()) {
    return { status: 'error', code: 'FORBIDDEN', message: 'No active web session for the approving owner' };
  }

  const claimed = await db.execute(
    sql`UPDATE agent_actions
           SET approval_status = 'approved', approved_at = clock_timestamp(), approved_by_user_id = ${approverUserId}
         WHERE id = ${row.id} AND org_id = ${row.org_id} AND approval_status = 'pending'
         RETURNING approved_at::text AS token`,
  );
  const claimedRows = (claimed as { rows?: Array<{ token?: unknown }> }).rows ?? [];
  const claimToken = typeof claimedRows[0]?.token === 'string' ? claimedRows[0].token : null;
  if (claimedRows.length === 0 || !claimToken) {
    const [winner] = await db.select().from(agentActions).where(and(eq(agentActions.id, row.id), eq(agentActions.org_id, row.org_id))).limit(1);
    if (winner?.approval_status === 'approved') {
      if (winner.result != null) {
        return { status: 'approved', decidedElsewhere: true, message: alreadyApprovedMessage(winner.approved_by_user_id, approverUserId), result: winner.result ?? undefined };
      }
      return { status: 'error', code: 'EXECUTE_FAILED', message: winner.error ? winner.error.slice(0, 2000) : 'earlier approval attempt failed' };
    }
    if (winner?.approval_status === 'rejected') return { status: 'rejected', decidedElsewhere: true, message: ALREADY_DISMISSED_MESSAGE };
    if (winner?.approval_status === 'expired') {
      return { status: 'error', code: 'EXECUTE_FAILED', message: winner.error ? winner.error.slice(0, 2000) : 'nomination can no longer be approved' };
    }
    return { status: 'error', code: 'INVALID_STATE', message: NOT_WAITING_APPROVAL_MESSAGE };
  }

  const approver = { org_id: row.org_id, user_id: approverUserId, sid: session.id, access_expires_at: session.expires_at.getTime() };
  // Every outcome write below is fenced on this request's claim.
  const ownedClaim = and(
    eq(agentActions.id, row.id),
    eq(agentActions.org_id, row.org_id),
    eq(agentActions.approval_status, 'approved'),
    ownsClaim(claimToken),
  );
  try {
    const { approveRecordMirrorNomination } = await import('./app-record-mirror-service.js');
    const receipt = await approveRecordMirrorNomination(approver, row.params);
    await db.update(agentActions).set({ executed_at: new Date(), result: receipt as never, error: null })
      .where(ownedClaim);
    return { status: 'approved', result: receipt };
  } catch (error) {
    const phase = (error as { phase?: unknown } | null)?.phase;
    const isReviewPhase = phase === 'review';
    const isAccessDenied = error instanceof AppError
      ? error.code === 'APP_ACCESS_DENIED'
      : (error as { code?: unknown } | null)?.code === 'APP_ACCESS_DENIED';
    const rawReason = error instanceof Error ? error.message : String(error);
    let reason: string;
    if (isAccessDenied) {
      reason = 'App data access ended';
    } else if (error instanceof AppError) {
      reason = rawReason;
    } else {
      reason = 'The approval could not be completed. Try again.';
      console.error('[agent-approval-resolver] approveRecordMirrorNomination failed:');
    }
    const sanitized = reason.replace(/\s+/g, ' ').trim().slice(0, 500);
    const uncertain = !isReviewPhase || isAccessDenied;
    if (uncertain) {
      await db.update(agentActions).set({
        approval_status: 'expired',
        approved_at: null,
        approved_by_user_id: null,
        executed_at: new Date(),
        result: null,
        error: sanitized.slice(0, 2000),
      }).where(ownedClaim);
    } else {
      await db.update(agentActions).set({
        approval_status: 'pending',
        approved_at: null,
        approved_by_user_id: null,
        executed_at: null,
        result: null,
        error: sanitized.slice(0, 2000),
      }).where(ownedClaim);
    }
    return { status: 'error', code: 'EXECUTE_FAILED', message: sanitized };
  }
}

export type ModuleResumeOutcome = 'resumed' | 'held' | 'busy' | 'skipped';

/**
 * Maintenance: resume an approved module mutation that recorded no outcome
 * (its request lost its lease, or stopped), through the same idempotent
 * resume an approve retry takes, acting as the stored approver. Never
 * waits for a lease: a live holder means the executor is still running.
 */
export async function resumeApprovedModuleActionForMaintenance(
  actionId: string,
  orgId: string,
  acquireTimeoutMs: number,
): Promise<ModuleResumeOutcome> {
  const [row] = await db
    .select({
      action: agentActions.action,
      approval_status: agentActions.approval_status,
      executed_at: agentActions.executed_at,
      approved_by_user_id: agentActions.approved_by_user_id,
      app_run_id: agentActions.app_run_id,
    })
    .from(agentActions)
    .where(and(eq(agentActions.id, actionId), eq(agentActions.org_id, orgId)))
    .limit(1);
  const approverId = row?.approved_by_user_id;
  if (!row || !approverId || row.approval_status !== 'approved' || row.executed_at !== null
    || row.app_run_id !== null || !MODULE_MUTATION_ACTIONS.has(row.action)
    || !isApprovalResolverAction(row.action)) return 'skipped';
  const held = await tryWithApprovalLease(actionId, { acquireTimeoutMs }, async (lease) => {
    // Re-check under the lease: another request may have settled it.
    const [current] = await db
      .select({ approval_status: agentActions.approval_status, executed_at: agentActions.executed_at })
      .from(agentActions)
      .where(and(eq(agentActions.id, actionId), eq(agentActions.org_id, orgId)))
      .limit(1);
    if (!current || current.approval_status !== 'approved' || current.executed_at !== null) return null;
    return approveActionLocked(actionId, approverId, { resume: true }, lease);
  });
  if (!held.acquired) return held.reason === 'pool_busy' ? 'busy' : 'held';
  const result = held.value;
  if (!result) return 'skipped';
  if (result.status === 'approved' || result.status === 'rejected' || result.code === 'EXECUTE_FAILED') {
    await publishApprovalResolution(actionId, approverId);
    return 'resumed';
  }
  return 'skipped';
}

/** Publish the resolution of an approval settled outside a request. */
export async function publishSettledApprovalResolution(actionId: string, actorUserId: string): Promise<void> {
  await publishApprovalResolution(actionId, actorUserId);
}

/**
 * Reject a pending action. Idempotent.
 *
 * Permission: rejecter must be a member of the action's org.
 * Schema has no `rejected_at` column — we use `updated_at` (auto-managed)
 * plus stash the reason in the `error` column so the UI can surface it.
 */
export async function rejectAction(
  actionId: string,
  rejecterUserId: string,
  reason?: string,
): Promise<ApprovalResolverResult> {
  const result = await rejectActionOnce(actionId, rejecterUserId, reason);
  if (result.status === 'approved' || result.status === 'rejected') {
    await publishApprovalResolution(actionId, rejecterUserId);
  }
  if (!carriesNoActionContent(result)
    && !await callerMayReceiveResult(actionId, rejecterUserId, 'reject', false)) return notReviewer();
  return result;
}

async function rejectActionOnce(
  actionId: string,
  rejecterUserId: string,
  reason?: string,
): Promise<ApprovalResolverResult> {
  const [row] = await db
    .select()
    .from(agentActions)
    .where(eq(agentActions.id, actionId))
    .limit(1);

  if (!row) {
    return {
      status: 'error',
      code: 'NOT_FOUND',
      message: `agent_actions row ${actionId} not found`,
    };
  }

  const isModuleMutation = MODULE_MUTATION_ACTIONS.has(row.action);
  const isModuleTaskLink = isModuleTaskLinkWriteAction(row.action);

  // Terminal-state repair can write receipts and attention state. Apply the
  // same reviewer boundary before any early return or repair side effect.
  const membership = await loadReviewMembership(rejecterUserId, row.org_id);
  const refusal = await reviewerRefusal('reject', row, rejecterUserId, membership);
  if (refusal) return reviewerRefusalResult(row, rejecterUserId, refusal);
  // As on approval, the reviewer rule is also part of the rejection's predicate.
  let reviewerGuard: SQL | undefined;
  if (!hasOwnReviewerRule(row.action)) {
    const reviewer = await currentActionReviewerSql({ id: rejecterUserId, org_id: row.org_id });
    if (!reviewer) return notReviewer();
    reviewerGuard = reviewer;
    const [reviewable] = await db.select({ id: agentActions.id }).from(agentActions)
      .where(and(eq(agentActions.id, actionId), eq(agentActions.org_id, row.org_id), reviewerGuard)).limit(1);
    if (!reviewable) return notReviewer();
  }

  if (!await actionSourceIsCurrent(actionId, rejecterUserId, 'review')) return sourceUnavailable();

  if (row.action === APP_RUN_APPROVAL_ACTION) {
    return (await appRunApprovalResolver()).reject(actionId, rejecterUserId);
  }

  if (row.approval_status === 'rejected') {
    if (isModuleMutation) await repairRejectedModuleTerminalState(row);
    return { status: 'rejected', decidedElsewhere: true, message: ALREADY_DISMISSED_MESSAGE };
  }
  if (row.approval_status === 'approved') {
    return {
      status: 'approved',
      decidedElsewhere: true, message: alreadyApprovedMessage(row.approved_by_user_id, rejecterUserId, true),
      result: row.result ?? undefined,
    };
  }
  if (row.approval_status === 'expired') {
    if (isModuleMutation) await repairExpiredModuleTerminalState(row);
    return {
      status: 'error',
      code: 'NOT_FOUND',
      message: EXPIRED_APPROVAL_MESSAGE,
    };
  }

  if (row.agent_employee_id) {
    const emp = await loadEmployeeForAction(row.agent_employee_id, row.org_id);
    if (!emp || emp.org_id !== row.org_id) {
      return {
        status: 'error',
        code: 'FORBIDDEN',
        message: 'agent employee does not belong to the action org',
      };
    }
  }

  const rejectionReason = reason ? reason.slice(0, 2_000) : null;
  const rejectedParams = isModuleMutation
    ? {
      ...(terminalModuleActionParams(row.action, row.params, null, {
        orgId: row.org_id,
        userId: row.user_id,
        agentEmployeeId: row.agent_employee_id,
      }, hasHumanMcpBulkProvenance(row)) ?? sanitizeModuleActionParamsForHistory(row.action, row.params)),
      [TERMINAL_REVIEWER_USER_ID]: rejecterUserId,
      [TERMINAL_ATTENTION_RESOLUTION]: 'rejected',
    }
    : isModuleTaskLink
      // With the digests of its key and content, so the same call hears that it was rejected.
      ? terminalModuleActionParams(row.action, row.params, null, { orgId: row.org_id, userId: row.user_id, agentEmployeeId: row.agent_employee_id })
      : null;
  const rejectedExternalResult = row.action === EXTERNAL_DECISION_ACTION
    ? (() => {
        const existing = recordValue(row.result);
        const existingHistory = Array.isArray(existing.history) ? existing.history : [];
        const rejectedAt = new Date().toISOString();
        return {
          ...existing,
          state: 'rejected',
          verified: false,
          rejected_by_user_id: rejecterUserId,
          rejected_at: rejectedAt,
          rejection_reason: rejectionReason,
          history: [
            ...existingHistory,
            {
              state: 'rejected',
              at: rejectedAt,
              actor: { kind: 'user', id: rejecterUserId },
              ...(rejectionReason ? { detail: rejectionReason } : {}),
            },
          ],
        };
      })()
    : null;
  await reviewerRecheckPoint('before_decision', actionId);
  let rejectedDocumentId: string | null = null;
  const updated = await db.transaction(async (tx) => {
    const [claimed] = await tx
      .update(agentActions)
      .set({
        approval_status: 'rejected',
        error: rejectionReason,
        ...(rejectedParams ? { params: rejectedParams } : {}),
        ...(rejectedExternalResult ? { result: rejectedExternalResult } : {}),
      })
      .where(and(
        eq(agentActions.id, actionId),
        eq(agentActions.org_id, row.org_id),
        eq(agentActions.approval_status, 'pending'),
        reviewerGuard,
      ))
      .returning();
    if (!claimed) return null;
    // The module row is scrubbed by this same commit, so the WorkIntent must
    // consume the original proposal params inside the transaction.
    await markWorkIntentDismissedForAction({
      actionId: row.id,
      orgId: row.org_id,
      actionParams: row.params,
      dismissedBy: rejecterUserId,
      reason: rejectionReason,
    }, tx);
    // A document edit suggestion is rejected with its action, in this commit.
    if (row.action === DOCUMENT_EDIT_ACTION) rejectedDocumentId = await syncSuggestionWithAction(tx, row.id, 'rejected');
    return claimed;
  });

  if (!updated) {
    const [winner] = await db
      .select()
      .from(agentActions)
      .where(eq(agentActions.id, actionId))
      .limit(1);
    if (winner?.approval_status === 'approved') {
      return {
        status: 'approved',
        decidedElsewhere: true, message: alreadyApprovedMessage(winner.approved_by_user_id, rejecterUserId, true),
        result: winner.result ?? undefined,
      };
    }
    if (winner?.approval_status === 'rejected') {
      if (isModuleMutation) await repairRejectedModuleTerminalState(winner);
      return { status: 'rejected', decidedElsewhere: true, message: ALREADY_DISMISSED_MESSAGE };
    }
    if (winner?.approval_status === 'expired') {
      if (isModuleMutation) await repairExpiredModuleTerminalState(winner);
      return {
        status: 'error',
        code: 'NOT_FOUND',
        message: EXPIRED_APPROVAL_MESSAGE,
      };
    }
    return {
      status: 'error',
      code: 'INVALID_STATE',
      message: NOT_WAITING_APPROVAL_MESSAGE,
    };
  }

  // Receipts and Attention are post-commit and independently idempotent. A
  // retry of a terminal module row repairs either artifact after a crash.
  if (isModuleMutation) {
    await repairRejectedModuleTerminalState(updated, { repairWorkIntent: false });
  } else {
    const isDeftyCapture = row.source === 'defty_capture';
    await Promise.all([
      generateReceipt({
        actionId: row.id,
        orgId: row.org_id,
        employeeId: row.agent_employee_id ?? null,
        proposer: isDeftyCapture ? 'defty' : 'employee',
        proposerId: isDeftyCapture ? row.user_id : row.agent_employee_id ?? null,
        approverId: rejecterUserId,
        decision: 'rejected',
        decisionReason: rejectionReason,
        actionName: row.action,
        actionParams: sanitizeModuleActionParamsForReceipt(row.action, row.params),
        resultJson: null,
      }),
      resolveAttentionBySource({
        orgId: row.org_id,
        sourceType: 'agent_action',
        sourceId: row.id,
        resolution: 'rejected',
        actorUserId: rejecterUserId,
      }),
    ]);
  }

  if (rejectedDocumentId) await emitDocumentUpdated(row.org_id, [rejectedDocumentId]);

  return { status: 'rejected', message: reason };
}

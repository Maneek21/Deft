import { isRecurrenceTerminalStatus, spawnNextRecurringTaskIfNeeded } from '../lib/task-recurrence-service.js';
import { roomMessageDeleted } from '../lib/room-notices.js';
import { isConversationMessageSql, isNotHiddenMessageSql } from '../lib/thread-turns.js';
import { emitCurrentMessageToSpaceViewers } from '../lib/agent-message-run-details.js';
import { actionRequesterIdSql, actionReviewerSql, loadActionRequesterIds } from '../lib/agent-action-requester.js';
import { canUndoAgentAction } from '../lib/agent-action-visibility.js';
import { readReviewGateScope, reviewableActionSql, reviewsActionSql } from '../lib/agent-action-review-gate.js';
import { readActionRuleScope, visibleActionSql } from '../lib/agent-action-rule-scope.js';
import type { AppRunTransaction } from '../lib/app-run-repository.js';
import { mayRunApprovedAction, personalWorkAllowedSql } from '../lib/agent-personal-work.js';
import { reconcileApprovalReplyText, sameAnswerAgain } from '../lib/agent-approval-copy.js';
import { emitMessageToSpaceViewers, projectMessagesForViewer } from '../lib/agent-message-run-details.js';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { AppRunError } from '../lib/app-run-errors.js';
import { getModuleInstallation, getModuleRecord, humanModuleActor, listModuleRecordReferences } from '../lib/module-service.js';
import { parseModuleRecordResourceId } from '@deft/shared/modules';
import { appHttpFailure } from './app-http-errors.js';
import { randomUUID } from 'node:crypto';
import { ensureFallbackActionApprovers } from '../lib/action-fallback-approvers.js';
import { contentVisibleActionIds, listWithContent, withContentVisible } from '../lib/action-content.js';
import { eq, and, asc, desc, sql, inArray, isNull, notInArray, isNotNull } from 'drizzle-orm';
import { getActiveOrgMembership } from '../lib/org-membership.js';
import { receiptTold } from '../lib/agent-action-people.js';
import { isGuestRole, peopleViewer, personVisibleSql } from '../lib/people-visibility.js';
import { buildConditionalTaskAssignmentRevisionMetadataSql } from '../lib/task-assignment-revision.js';
import { clearAdditionalAssigneeForPrimary } from '../lib/task-additional-assignees.js';
import { holdAccounts, isMissingHeldAccountError, MissingHeldAccountError } from '../lib/task-held.js';
import { ADVISORY_LEASE_ACQUIRE_TIMEOUT_MS, db, type DbAdvisoryLease } from '../lib/db.js';
import {
  agentActions,
  appRuns,
  appNativeBindings,
  appRuntimeBindings,
  appRuntimeRegistrations,
  appVersions,
  agentActionApprovers,
  agentEmployees,
  actionReceipts,
  orgs,
  orgMembers,
  tasks,
  projects,
  messages,
  taskActivity,
  taskAssignees,
  users,
  spaces,
  spaceMembers,
  webSessions,
} from '@deft/db/schema';
import { isMcpBulkImportApprovalWebOnly } from '../lib/env.js';
import { ensureDeftyMembership } from '../lib/ensure-defty-membership.js';
import { deftyConversationAudience } from '../lib/defty-audience.js';
import { DEFTY_EMAIL, DEFTY_SYSTEM_RUNTIME_KIND } from '../lib/defty-identity.js';
import { ensureAgentConversationSpace } from '../lib/ensure-agent-conversation-space.js';
import {
  endedModuleProposalParams,
  isModuleTaskLinkWriteAction,
  moduleBulkCreateParamsRunnable,
  resolveTaskIdentifier,
} from '../lib/agent-actions.js';
import { logAuditEvent } from '../lib/audit.js';
import { startTaskRules } from '../lib/task-rules.js';
import {
  alreadyApprovedMessage,
  ALREADY_DISMISSED_MESSAGE,
  ALREADY_RUNNING_MESSAGE,
  EXPIRED_APPROVAL_MESSAGE,
  NOT_WAITING_APPROVAL_MESSAGE,
  SUPERSEDED_APPROVAL_MESSAGE,
} from '../lib/approval-decision-words.js';
import {
  approveAction as resolveApproveAction,
  approvalEmployeeContext,
  APPROVAL_RESOLVER_ACTION_NAMES,
  isApprovalResolverAction,
  rejectAction as resolveRejectAction,
  publishSettledApprovalResolution,
  resumeApprovedModuleActionForMaintenance,
  sanitizeModuleActionParamsForReceipt,
  hasHumanMcpBulkProvenance,
  viewerReviewAuthority,
} from '../lib/agent-approval-resolver.js';
import { checkUndo, dismissalSql, undoKindFor, undoKindOf, undoRefusalText, withActionReceipts } from '../lib/agent-action-receipts.js';
import { activeInOrgSql, mayAssign } from '../lib/resolve-assignee.js';
import { actionsInRoomSql } from '../lib/agent-action-placement.js';
import { pendingApprovalSql, waitingApprovalSql } from '../lib/pending-approval-audience.js';
import { approvalReviewFacts, isConnectedToolAction, proposerWithoutEmployee, withApprovalReviewFacts } from '../lib/approval-review-facts.js';
import { isSuggestionApprovalCode, NOT_REQUESTER_MESSAGE, suggestionReviewerRefusal } from '../lib/document-suggestions.js';
import { clearPendingCommentInTx, COMMENT_ON_DOCUMENT_ACTION, commentWaitsForSpreadsheets, pendingCommentPreview } from '../lib/document-comments.js';
import { generateReceipt } from '../lib/receipts.js';
import { markWorkIntentDismissedForAction } from '../lib/work-intents.js';
import { emitOrgTaskEvent, getIO } from '../socket.js';
import { QUEUED_WORK_ACTIONS } from '../lib/agent-usage.js';
import { formatApprovalConfirmation } from '../lib/agent-action-confirmation.js';
import { actionsNamedToAll, isOwnChat } from '../lib/approval-line-names.js';
import { resolveViewerTimezone } from '../lib/task-dates.js';
import { recordActionApproverDecision, resolveAttentionBySource } from '../lib/attention.js';
import {
  claimPendingApproval,
  executeClaimedApproval,
  finalizeApprovalOutcome,
  recoverInterruptedApproval,
  approvalSweepDueSql,
  recoverInterruptedApprovals,
  tryWithApprovalLease,
  type ApprovalFinaliserHooks,
  type OwnedExecutionOutcome,
} from '../lib/agent-action-execution-lease.js';
import { WIKI_PROPOSAL_REFUSALS, wikiProposalRefusal, wikiProposalRefusalCode } from '../lib/wiki-proposal-target.js';
import {
  canonicalDeftyActionSql,
  isModuleWriteActionName,
  moduleActionCandidateSql,
  REDACTED_ACTION_ERROR,
  redactActionContent,
  redactReceiptContent,
  visibleReceiptActionSql,
} from '../lib/module-action-visibility.js';
import { canReadSpace } from '../lib/space-membership.js';
import { visibleTaskCondition } from '../lib/task-visibility.js';
import { sanitizeAgentMetadataForStorage } from '../lib/module-agent-history.js';
import {
  durableAgentActionResult,
  durableAgentActionResultHistoryText,
} from '../lib/agent-tool-result.js';
import {
  isModuleRecordBulkCreateAction,
} from '../lib/module-record-bulk-create.js';
import {
  sanitizeWorkspacePlanImportParams,
  WORKSPACE_PLAN_IMPORT_ACTION,
} from '../lib/workspace-plan-import.js';
import {
  DOCUMENT_SEND_ACTION,
  sanitizeDocumentSendParams,
} from '../lib/document-send.js';
import { clientSafeErrorText } from '../lib/client-safe-error.js';
import {
  DOCUMENT_DRAFT_ACTION, actionResultForPerson, documentTextParamsForViewer, draftOutcomeReferences, isDraftTextAction, receiptForViewer, scrubDocumentDraftItems,
  settledDocumentDraftParamsSql,
} from '../lib/document-draft-params.js';

export const agentRoutes = new Hono();

/** Their line in a room never names the document (lib/agent-action-confirmation.ts): it says whether an edit went in whole, and links what only those who may open it can open. */
const DOCUMENT_LINE_ACTIONS: ReadonlySet<string> = new Set(['create_document', 'create_note', 'comment_on_document', 'edit_document', 'write_canvas']);

async function maybePostApprovalConfirmation(params: {
  orgId: string;
  actionMessageId: string | null;
  /** Who proposed the action. */
  actorUserId: string;
  /** Who approved or rejected it: a personal agent speaks only after its owner's own decision. */
  decidedByUserId: string;
  action?: string;
}) {
  if (!params.actionMessageId) return;
  // Document sends and plan imports report through their own delivered
  // message; their source message is not an approval group.
  if (params.action === DOCUMENT_SEND_ACTION || params.action === WORKSPACE_PLAN_IMPORT_ACTION) return;
  const actionMessageId = params.actionMessageId;
  const posted = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(
      ${`approval-confirmation:${params.orgId}:${actionMessageId}`}, 0
    ))`);
    const [approvalMessage] = await tx
      .select({
        id: messages.id,
        space_id: messages.space_id,
        space_type: spaces.type,
        parent_id: messages.parent_id,
        user_id: messages.user_id,
        content: messages.content,
        metadata: messages.metadata,
      })
      .from(messages)
      .innerJoin(spaces, eq(spaces.id, messages.space_id))
      .where(and(
        eq(messages.id, actionMessageId),
        eq(messages.org_id, params.orgId),
        eq(messages.is_deleted, false),
      ))
      .limit(1);
    if (!approvalMessage) return null;
    // Said where an agent answers: in the thread of the request, and beside it only in a direct conversation.
    const direct = approvalMessage.space_type !== 'public' && approvalMessage.space_type !== 'private';

    const [existingConfirmation] = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(and(
        eq(messages.org_id, params.orgId),
        eq(messages.space_id, approvalMessage.space_id),
        sql`${messages.metadata}->>'approval_confirmation_for_message_id' = ${actionMessageId}`,
      ))
      .limit(1);
    if (existingConfirmation) return null;

    const actionsOfMessage = await tx
      .select()
      .from(agentActions)
      .where(and(
        eq(agentActions.org_id, params.orgId),
        eq(agentActions.message_id, actionMessageId),
        notInArray(agentActions.action, [DOCUMENT_SEND_ACTION, WORKSPACE_PLAN_IMPORT_ACTION]),
      ))
      .orderBy(asc(agentActions.created_at));
    // What an agent did by itself from the same message was decided by nobody here.
    const siblingActions = actionsOfMessage.filter((row) => !(
      row.approval_status === 'approved' && row.agent_employee_id && !row.approved_by_user_id
    ));
    if (siblingActions.length === 0) return null;
    if (siblingActions.some((row) => row.approval_status === 'pending')) return null;

    const approvedActions = siblingActions.filter((row) => row.approval_status === 'approved');
    const rejectedActions = siblingActions.filter((row) => row.approval_status === 'rejected');
    if (approvedActions.length === 0 && rejectedActions.length === 0) return null;

    // Most approved actions execute synchronously, so approval alone is not a
    // settled group outcome. App Runs are the deliberate exception: approval
    // durably releases an asynchronous run, and their safe result records that
    // release even though the provider attempt has not executed yet.
    const releasedAppActions = approvedActions.filter((row) => (
      row.action === 'app_run_invoke'
      && row.executed_at === null
      && row.result !== null
      && typeof row.result === 'object'
      && !Array.isArray(row.result)
      && (row.result as Record<string, unknown>).execution_released === true
    ));
    const releasedAppActionIds = new Set(releasedAppActions.map((row) => row.id));
    if (approvedActions.some((row) => (
      row.executed_at === null && !releasedAppActionIds.has(row.id)
    ))) return null;

    const requesterOf = await loadActionRequesterIds(siblingActions, tx);
    const ownChat = (approvalMessage.space_type === 'dm' || approvalMessage.space_type === 'agent_conversation')
      && await isOwnChat(tx, params.orgId, approvalMessage.space_id, siblingActions, requesterOf);
    // What a connected agent asked for is on its card, for those who may read it: a room reads what kind of thing it
    // was. What Defty did is said by its task, project or room only when everybody in the room can open that.
    const ofAgents = ownChat ? new Set<string>() : new Set((await tx.select({ id: agentActions.id }).from(agentActions)
      .where(and(inArray(agentActions.id, siblingActions.map((row) => row.id)), isNotNull(agentActions.agent_employee_id), sql`NOT ${canonicalDeftyActionSql()}`)))
      .map((row) => row.id));
    const audience = ownChat ? null : await deftyConversationAudience(params.orgId, approvalMessage.space_id, siblingActions[0]!.user_id, tx);
    const named = audience && await actionsNamedToAll(tx, {
      ...audience,
      shared: audience.shared || !siblingActions.every(row => requesterOf.get(row.id) === audience.askerId),
    }, siblingActions.filter(row => !ofAgents.has(row.id)));
    const said = <T extends (typeof siblingActions)[number]>(row: T) => !named || named.has(row.id)
      ? row : { ...row, params: null, result: DOCUMENT_LINE_ACTIONS.has(row.action) ? row.result : null };
    const rejectedCountSummary = `${rejectedActions.length} proposed action${rejectedActions.length === 1 ? '' : 's'}`;
    const rejectedDetails = rejectedActions.length === 0
      ? ''
      : `\n${rejectedActions.map((row) => `- ${rejectedActionLabel(said(row), ownChat)}.`).join('\n')}`;
    const rejectedSummary = rejectedActions.length === 0
      ? ''
      : `Rejected ${rejectedCountSummary}.${rejectedDetails}`;
    const executedApprovedActions = approvedActions.filter((row) => row.executed_at !== null);
    const releasedAppSummary = releasedAppActions.length === 0
      ? ''
      : releasedAppActions.length === 1
        ? 'Approved the app action and queued it for execution.'
        : `Approved ${releasedAppActions.length} app actions and queued them for execution.`;
    const reminder = executedApprovedActions.find((row) => row.action === 'create_reminder');
    const approvedSummary = [
      executedApprovedActions.length > 0 ? formatApprovalConfirmation(executedApprovedActions.map(said), {
        timezone: reminder ? await resolveViewerTimezone({ userId: reminder.user_id, orgId: params.orgId, reader: tx }) : undefined,
        ownChat,
      }) : '',
      releasedAppSummary,
    ].filter(Boolean).join('\n');
    const content = approvedActions.length === 0
      ? `Done - rejected ${rejectedCountSummary}.${rejectedDetails}`
      : [approvedSummary, rejectedSummary].filter(Boolean).join('\n');
    // In a direct conversation an edit's outcome goes under its own suggestion once anything was said after it: at the
    // end it would stand below another suggestion, and read as that one's.
    const [saidSince] = direct && siblingActions.every((row) => row.action === 'edit_document')
      ? await tx.select({ id: messages.id }).from(messages).where(and(
          eq(messages.org_id, params.orgId), eq(messages.space_id, approvalMessage.space_id), eq(messages.is_deleted, false),
          isNull(messages.parent_id), isConversationMessageSql(messages.metadata), sql`${messages.metadata}->>'kind' IS DISTINCT FROM 'tool_result'`,
          sql`${messages.created_at} > (SELECT proposal.created_at FROM messages proposal WHERE proposal.id = ${approvalMessage.id} AND proposal.org_id = ${params.orgId})`,
        )).limit(1)
      : [];
    const proposingEmployeeId = siblingActions.find((row) => row.agent_employee_id)?.agent_employee_id;
    const [proposingEmployee] = proposingEmployeeId
      ? await tx
          .select({ user_id: agentEmployees.user_id })
          .from(agentEmployees)
          .where(and(
            eq(agentEmployees.id, proposingEmployeeId),
            personalWorkAllowedSql({ kind: 'operator', orgId: params.orgId, employeeId: proposingEmployeeId, actor: params.decidedByUserId }),
            eq(agentEmployees.org_id, params.orgId),
          ))
          .limit(1)
      : [];
    if (proposingEmployeeId && !proposingEmployee) return null;
    const confirmationAuthorId = proposingEmployee?.user_id
      ?? approvalMessage.user_id
      ?? params.actorUserId;
    const [actor] = await tx
      .select({ name: users.name, avatar_url: users.avatar_url })
      .from(users)
      .where(eq(users.id, confirmationAuthorId))
      .limit(1);
    const [confirmation] = await tx
      .insert(messages)
      .values({
        org_id: params.orgId,
        space_id: approvalMessage.space_id,
        user_id: confirmationAuthorId,
        content,
        parent_id: approvalMessage.parent_id ?? (direct && !saidSince ? null : approvalMessage.id),
        metadata: {
          is_agent_reply: true,
          subtype: 'approval_confirmation',
          approval_confirmation_for_message_id: actionMessageId,
          confirmed_action_ids: approvedActions.filter((row) => !row.error).map((row) => row.id),
          failed_action_ids: approvedActions.filter((row) => row.error).map((row) => row.id),
          rejected_action_ids: rejectedActions.map((row) => row.id),
          requested_by_user_id: params.actorUserId,
        } as any,
      })
      .returning();
    const originalMetadata = (approvalMessage.metadata ?? {}) as Record<string, unknown>;
    const [canonicalDeftyAuthor] = !proposingEmployeeId
      ? await tx.select({ id: users.id }).from(users).where(and(
          eq(users.id, approvalMessage.user_id), eq(users.email, DEFTY_EMAIL),
          eq(users.kind, 'agent'), eq(users.is_agent, true),
        )).limit(1)
      : [];
    // Only reconcile an agent's own proposal. A human request can also be the
    // action source; its body and metadata belong to that human unchanged.
    const canReconcileSource = proposingEmployee?.user_id === approvalMessage.user_id
      || Boolean(canonicalDeftyAuthor);
    if (!canReconcileSource) return { confirmation, approvalMessage, actor, reconciledMessage: undefined };
    // Strip the now-stale approval-prompt prose from the proposal, but do not
    // append the outcome: the separate confirmation message below is the
    // canonical "Done" summary, and repeating it here rendered the summary
    // twice in the thread after the last card was approved.
    // A proposal made only of approval prose would be left empty; keep the
    // outcome there rather than an empty message.
    const reconciledContent = reconcileApprovalReplyText(approvalMessage.content, '') || content;
    const oldBlocks = Array.isArray(originalMetadata.agent_blocks) ? originalMetadata.agent_blocks : [];
    const [reconciledMessage] = await tx.update(messages).set({
      content: reconciledContent,
      metadata: {
        ...originalMetadata,
        approval_proposal_original_content: approvalMessage.content,
        approval_resolution_message_id: confirmation!.id,
        agent_blocks: [{ type: 'text', text: reconciledContent },
          ...oldBlocks.filter((block: any) => block?.type !== 'text')],
      } as any,
    }).where(and(eq(messages.id, actionMessageId), eq(messages.org_id, params.orgId),
      eq(messages.space_id, approvalMessage.space_id))).returning();
    return { confirmation, approvalMessage, actor, reconciledMessage };
  });

  const io = getIO();
  if (io && posted?.confirmation) {
    if (posted.reconciledMessage) await emitMessageToSpaceViewers(io, { orgId: params.orgId, spaceId: posted.approvalMessage.space_id, event: 'message:edited', message: posted.reconciledMessage });
    await emitCurrentMessageToSpaceViewers(io, posted.approvalMessage.space_id, 'message:new', {
      ...posted.confirmation,
      user_name: posted.actor?.name ?? 'Defty',
      user_avatar: posted.actor?.avatar_url ?? null,
    });
    const { parent_id: parentId, space_id: spaceId } = posted.confirmation;
    if (parentId) {
      const [replies] = await db.select({
        reply_count: sql<number>`count(*)::int`,
        latest_reply_at: sql<string | null>`to_char(max(${messages.created_at}), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
      }).from(messages).where(and(eq(messages.parent_id, parentId), eq(messages.is_deleted, false), isConversationMessageSql(messages.metadata), isNotHiddenMessageSql(messages.metadata)));
      io.to(`space:${spaceId}`).emit('thread:updated', { parent_id: parentId, ...replies });
    }
  }
}


/**
 * True when this request's own decision is what the resolver applied: the
 * resolver answered with the requested status and did not report that the
 * row was already settled or that another request won the claim.
 */
function resolverDecidedHere(
  requested: 'approved' | 'rejected',
  result: { status: string; decidedElsewhere?: true },
): boolean {
  return result.status === requested && result.decidedElsewhere !== true;
}

/**
 * Who Attention records as resolving the action. This request only when it
 * applied the decision; otherwise the stored approver of an approval, or no
 * one, so a retry never changes attribution.
 */
async function resolutionActor(
  actionId: string,
  user: { id: string; org_id: string },
  result: { status: string; decidedElsewhere?: true },
  requested: 'approved' | 'rejected',
): Promise<{ actorUserId?: string }> {
  if (resolverDecidedHere(requested, result)) return { actorUserId: user.id };
  if (result.status !== 'approved') return {};
  const [row] = await db
    .select({ approved_by_user_id: agentActions.approved_by_user_id })
    .from(agentActions)
    .where(and(eq(agentActions.id, actionId), eq(agentActions.org_id, user.org_id)))
    .limit(1);
  return row?.approved_by_user_id ? { actorUserId: row.approved_by_user_id } : {};
}

function actionParamString(params: unknown, key: string): string | null {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return null;
  const value = (params as Record<string, unknown>)[key];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function rejectedActionLabel(action: { action: string; params: unknown }, ownChat = false): string {
  // M7 fix round 1 (I3): posted in the room, so a document draft or edit is
  // never named; nor, since fix round 5, a note or canvas draft.
  if (action.action === DOCUMENT_DRAFT_ACTION) return 'Defty\'s document draft';
  if (action.action === 'create_note') return 'Defty\'s note draft';
  if (action.action === 'write_canvas') return 'Defty\'s canvas draft';
  if (action.action === 'edit_document') return 'Defty\'s document edit';
  const actionLabel = action.action.replace(/_/g, ' ');
  // Nor is a Knowledge page (lib/agent-action-confirmation.ts), but in the person's own chat.
  if (!ownChat && ['wiki_write', 'add_knowledge', 'note_to_wiki'].includes(action.action)) return actionLabel;
  const target = actionParamString(action.params, 'title')
    ?? actionParamString(action.params, 'task_identifier')
    ?? actionParamString(action.params, 'resource_id');
  return target ? `${actionLabel} "${target}"` : actionLabel;
}

async function recordRejectedActionDecisionContext(action: {
  id: string;
  org_id: string;
  conversation_id: string | null;
  tool_use_id: string | null;
  action: string;
  params: unknown;
}, actorUserId: string) {
  if (!action.conversation_id) return;
  const conversationId = action.conversation_id;
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(
      ${`approval-rejection-result:${action.org_id}:${action.id}`}, 0
    ))`);
    const [existing] = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(and(
        eq(messages.org_id, action.org_id),
        eq(messages.space_id, conversationId),
        sql`${messages.metadata}->>'approval_rejection_result_for_action_id' = ${action.id}`,
      ))
      .limit(1);
    if (existing) return;
    const toolResultNames = action.tool_use_id
      ? new Map([[action.tool_use_id, action.action]])
      : new Map<string, string>();
    const agentBlocks: unknown[] = [];
    if (action.tool_use_id) {
      agentBlocks.push({
        type: 'tool_result',
        tool_use_id: action.tool_use_id,
        is_error: true,
        content: JSON.stringify({
          status: 'rejected',
          action: action.action,
          retry_requires_explicit_user_request: true,
        }),
      });
    }
    agentBlocks.push({
      type: 'text',
      text: `The user rejected the ${rejectedActionLabel(action)} action. It did not execute. Retry this rejected action only after a new explicit user request.`,
    });
    await tx.insert(messages).values({
      org_id: action.org_id,
      space_id: conversationId,
      user_id: actorUserId,
      content: '',
      metadata: {
        kind: 'tool_result',
        hidden: true,
        approval_rejection_result_for_action_id: action.id,
        agent_blocks: sanitizeAgentMetadataForStorage(
          { agent_blocks: agentBlocks },
          toolResultNames,
        ).agent_blocks,
      } as any,
    });
  });
}

async function recordApprovedActionExecutionContext(action: {
  id: string;
  org_id: string;
  conversation_id: string | null;
  message_id: string | null;
  tool_use_id: string | null;
  action: string;
}, actorUserId: string, executionResult: unknown) {
  if (!action.conversation_id || !action.message_id) return;
  const durableResult = durableAgentActionResult(action.action, executionResult);
  if (!durableResult) return;
  const conversationId = action.conversation_id;
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(
      ${`approval-execution-result:${action.org_id}:${action.id}`}, 0
    ))`);
    const [sourceMessage] = await tx
      .select({ parent_id: messages.parent_id })
      .from(messages)
      .where(and(
        eq(messages.id, action.message_id!),
        eq(messages.org_id, action.org_id),
        eq(messages.space_id, conversationId),
      ))
      .limit(1);
    if (!sourceMessage) return;
    const [existing] = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(and(
        eq(messages.org_id, action.org_id),
        eq(messages.space_id, conversationId),
        sql`${messages.metadata}->>'approval_execution_result_for_action_id' = ${action.id}`,
      ))
      .limit(1);
    if (existing) return;

    const toolResultNames = action.tool_use_id
      ? new Map([[action.tool_use_id, action.action]])
      : new Map<string, string>();
    const agentBlocks = action.tool_use_id
      ? [{
        type: 'tool_result' as const,
        tool_use_id: action.tool_use_id,
        content: JSON.stringify(executionResult),
      }]
      : [{
        type: 'text' as const,
        text: durableAgentActionResultHistoryText(durableResult),
      }];
    await tx.insert(messages).values({
      org_id: action.org_id,
      space_id: conversationId,
      user_id: actorUserId,
      content: '',
      parent_id: sourceMessage.parent_id,
      metadata: {
        kind: 'tool_result',
        hidden: true,
        approval_execution_result_for_action_id: action.id,
        approval_execution_result: durableResult,
        agent_blocks: sanitizeAgentMetadataForStorage(
          { agent_blocks: agentBlocks },
          toolResultNames,
        ).agent_blocks,
      } as any,
    });
  });
}

/**
 * The message each action was asked in, beside the action. In the fields of one of Deft's own too, where its card
 * reads it; never in a connected tool's, which are what the tool is sent.
 */
async function attachSourceMessagePreviews<T extends { action: string; params: unknown; mcp_connection_id: string | null }>(
  user: { id: string; org_id: string },
  rows: T[],
): Promise<Array<T & { source_message_content: string | null; source_message_space_id: string | null }>> {
  const sourceIds = Array.from(new Set(
    rows
      .map((row) => actionParamString(row.params, 'source_message_id'))
      .filter((id): id is string => Boolean(id)),
  ));
  if (sourceIds.length === 0) {
    return rows.map((row) => ({
      ...row,
      source_message_content: null,
      source_message_space_id: null,
    }));
  }

  const sourceRows = await db
    .select({
      id: messages.id,
      content: messages.content,
      space_id: messages.space_id,
    })
    .from(messages)
    .innerJoin(spaces, and(
      eq(spaces.id, messages.space_id),
      eq(spaces.org_id, user.org_id),
      eq(spaces.is_archived, false),
    ))
    .innerJoin(spaceMembers, and(
      eq(spaceMembers.space_id, messages.space_id),
      eq(spaceMembers.user_id, user.id),
    ))
    .where(and(
      eq(messages.org_id, user.org_id),
      eq(messages.is_deleted, false),
      inArray(messages.id, sourceIds),
    ));
  const byId = new Map(sourceRows.map((row) => [row.id, row]));

  return rows.map((row) => {
    const sourceId = actionParamString(row.params, 'source_message_id');
    const source = sourceId ? byId.get(sourceId) : undefined;
    const enrichedParams = !isConnectedToolAction(row) && row.params && typeof row.params === 'object' && !Array.isArray(row.params)
      ? {
          ...(row.params as Record<string, unknown>),
          source_message_content: source?.content ?? null,
          source_message_space_id: source?.space_id ?? null,
        }
      : row.params;

    return {
      ...row,
      params: enrichedParams,
      source_message_content: source?.content ?? null,
      source_message_space_id: source?.space_id ?? null,
    };
  });
}

// ── Legacy conversation API (retired 2026-11-10, W1-a) ──
//
// Chat (spaces/messages + the agent-reply worker) is the only agent
// conversation surface. The routes that ran an in-process streaming agent
// loop (POST /conversations/:id/messages, POST /conversations/:id/continue)
// and the generic rename/archive writes (PATCH/DELETE /conversations/:id)
// are retired: they resolved "the agent" as any other space member, ran
// writes under the org trust level during an interactive turn, and let any
// member rename or archive any space. They now answer 410 without touching
// the database. Post a message to POST /api/messages/:spaceId instead;
// rename/archive go through the spaces routes and their creator checks.
//
// Kept: read-only listing/detail/history/trace export, limited to
// agent_conversation spaces in the caller's org that the caller belongs to,
// and conversation creation (the only way to open a user-owned agent
// conversation, which the private-Defty review flow requires).

const RETIRED_CONVERSATION_ROUTE = {
  error: 'This endpoint has been retired. Post a message in the conversation with POST /api/messages/:spaceId instead.',
  code: 'ENDPOINT_RETIRED',
} as const;

const retiredConversationRoute = (c: Context) => c.json(RETIRED_CONVERSATION_ROUTE, 410);

agentRoutes.post('/conversations/:id/messages', retiredConversationRoute);
agentRoutes.post('/conversations/:id/continue', retiredConversationRoute);
agentRoutes.patch('/conversations/:id', retiredConversationRoute);
agentRoutes.delete('/conversations/:id', retiredConversationRoute);

type AgentConversation = {
  id: string;
  org_id: string;
  title: string;
  created_at: Date;
  updated_at: Date;
  agentUserId: string | null;
  agentEmployeeId: string | null;
};

/**
 * Resolve an agent conversation the caller may read: a space of type
 * `agent_conversation` in the caller's org that the caller is a member of.
 * The assistant identity is the member that is an agent user (never "the
 * first other member"), and its employee row is looked up in the caller's
 * org only, so another org's per-org Defty system employee is never used.
 */
async function findReadableAgentConversation(
  user: { id: string; org_id: string },
  id: string,
  opts: { includeArchived: boolean },
): Promise<AgentConversation | null> {
  const [space] = await db
    .select({
      id: spaces.id,
      org_id: spaces.org_id,
      name: spaces.name,
      created_at: spaces.created_at,
      updated_at: spaces.updated_at,
    })
    .from(spaces)
    .innerJoin(spaceMembers, and(
      eq(spaceMembers.space_id, spaces.id),
      eq(spaceMembers.user_id, user.id),
    ))
    .where(and(
      eq(spaces.id, id),
      eq(spaces.org_id, user.org_id),
      eq(spaces.type, 'agent_conversation'),
      ...(opts.includeArchived ? [] : [eq(spaces.is_archived, false)]),
    ))
    .limit(1);
  if (!space) return null;

  const [agentMember] = await db
    .select({ user_id: spaceMembers.user_id })
    .from(spaceMembers)
    .innerJoin(users, eq(users.id, spaceMembers.user_id))
    .where(and(
      eq(spaceMembers.space_id, space.id),
      sql`${spaceMembers.user_id} != ${user.id}`,
      sql`(${users.is_agent} = true OR ${users.kind} = 'agent')`,
    ))
    .orderBy(asc(spaceMembers.joined_at))
    .limit(1);
  const agentUserId = agentMember?.user_id ?? null;

  let agentEmployeeId: string | null = null;
  if (agentUserId) {
    const [emp] = await db
      .select({ id: agentEmployees.id })
      .from(agentEmployees)
      .where(and(
        eq(agentEmployees.user_id, agentUserId),
        eq(agentEmployees.org_id, user.org_id),
        eq(agentEmployees.is_deleted, false),
        sql`${agentEmployees.runtime_kind} IS DISTINCT FROM ${DEFTY_SYSTEM_RUNTIME_KIND}`,
      ))
      .limit(1);
    agentEmployeeId = emp?.id ?? null;
  }

  return {
    id: space.id,
    org_id: space.org_id,
    title: space.name,
    created_at: space.created_at,
    updated_at: space.updated_at,
    agentUserId,
    agentEmployeeId,
  };
}

agentRoutes.get('/conversations', async (c) => {
  const user = c.get('user');
  const employeeIdFilter = c.req.query('employee') ?? c.req.query('agent_employee_id') ?? null;

  // Resolve the agent's user_id so we can filter by space membership. The
  // employee must belong to the caller's org.
  let agentFilterUserId: string | null = null;
  if (employeeIdFilter) {
    const [emp] = await db.select({ user_id: agentEmployees.user_id })
      .from(agentEmployees)
      .where(and(
        eq(agentEmployees.id, employeeIdFilter),
        eq(agentEmployees.org_id, user.org_id),
        eq(agentEmployees.is_deleted, false),
      ))
      .limit(1);
    agentFilterUserId = emp?.user_id ?? null;
  } else {
    // No employee filter → Defty conversations.
    agentFilterUserId = await ensureDeftyMembership(user.org_id);
  }

  if (!agentFilterUserId) return c.json([], 200);

  // Find spaces of type agent_conversation where BOTH the current user
  // AND the target agent are members.
  const result = await db.execute(sql`
    SELECT s.id, s.name AS title, s.created_at, s.updated_at, s.org_id
    FROM spaces s
    WHERE s.org_id = ${user.org_id}
      AND s.type = 'agent_conversation'
      AND s.is_archived = false
      AND EXISTS (SELECT 1 FROM space_members sm WHERE sm.space_id = s.id AND sm.user_id = ${user.id})
      AND EXISTS (SELECT 1 FROM space_members sm WHERE sm.space_id = s.id AND sm.user_id = ${agentFilterUserId})
    ORDER BY s.updated_at DESC NULLS LAST
    LIMIT 100
  `);

  return c.json((result.rows as any[]).map((r) => ({
    id: r.id,
    user_id: user.id,
    org_id: r.org_id,
    agent_employee_id: employeeIdFilter ?? null,
    title: r.title,
    created_at: r.created_at,
    updated_at: r.updated_at,
  })));
});

const createConversationSchema = z.object({
  agent_employee_id: z.string().min(1).max(200).optional(),
  title: z.string().max(500).optional(),
}).strict();

agentRoutes.post('/conversations', async (c) => {
  const user = c.get('user');
  const raw = await c.req.json().catch(() => ({}));
  const parsed = createConversationSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    return c.json({ error: 'Invalid conversation request', code: 'VALIDATION_ERROR' }, 400);
  }
  const body = parsed.data;

  const conversationId = randomUUID();
  let agentUserId: string;
  if (body.agent_employee_id) {
    // Only an active employee of the caller's own org can join the new space,
    // and, for a guest, only one they already share a space with
    // (lib/people-visibility.ts); any other is answered like an unknown id.
    const viewer = await peopleViewer(user.org_id, user.id);
    const [emp] = await db.select({
      user_id: agentEmployees.user_id,
      mayInvite: personalWorkAllowedSql({ kind: 'operator', orgId: user.org_id, employeeId: body.agent_employee_id, actor: user.id }),
    }).from(agentEmployees)
      .where(and(
        eq(agentEmployees.id, body.agent_employee_id),
        eq(agentEmployees.org_id, user.org_id),
        eq(agentEmployees.is_active, true),
        eq(agentEmployees.is_deleted, false),
        personVisibleSql(viewer, agentEmployees.user_id),
      ))
      .limit(1);
    if (!emp) {
      return c.json({ error: 'Unknown agent employee', code: 'NOT_FOUND' }, 404);
    }
    if (!emp.mayInvite) return c.json({ error: 'Only the owner of this personal agent can send it work.', code: 'FORBIDDEN' }, 403);
    agentUserId = emp.user_id;
  } else {
    agentUserId = await ensureDeftyMembership(user.org_id);
  }

  const title = body.title?.trim() ? body.title : 'New conversation';
  await ensureAgentConversationSpace({
    orgId: user.org_id,
    userId: user.id,
    agentUserId,
    conversationId,
    title,
  });

  return c.json({
    id: conversationId,
    user_id: user.id,
    org_id: user.org_id,
    agent_employee_id: body.agent_employee_id ?? null,
    title,
    created_at: new Date(),
    updated_at: new Date(),
  }, 201);
});

agentRoutes.get('/conversations/:id', async (c) => {
  const user = c.get('user');
  const conv = await findReadableAgentConversation(user, c.req.param('id'), { includeArchived: false });
  if (!conv) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  return c.json({
    id: conv.id,
    user_id: user.id,
    org_id: conv.org_id,
    agent_employee_id: conv.agentEmployeeId,
    title: conv.title,
    created_at: conv.created_at,
    updated_at: conv.updated_at,
  });
});

agentRoutes.get('/conversations/:id/messages', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');

  const conv = await findReadableAgentConversation(user, id, { includeArchived: false });
  if (!conv) {
    return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  }

  // P2-7: Read from unified messages table (space_id = conversation id).
  const rows = await db
    .select()
    .from(messages)
    .where(and(
      eq(messages.space_id, id),
      eq(messages.org_id, user.org_id),
      eq(messages.is_deleted, false),
    ))
    .orderBy(asc(messages.created_at));

  const agentUserId = conv.agentUserId;

  // Filter out tool_result rows and explicitly hidden rows (user-visible list only).
  const visible = rows.filter((r) => {
    const m = (r.metadata as any) || {};
    return m.kind !== 'tool_result' && m.hidden !== true;
  });

  // Fetch all actions for this conversation
  const actionList = (await withContentVisible(user, await db
    .select()
    .from(agentActions)
    .where(and(
      eq(agentActions.conversation_id, id),
      eq(agentActions.org_id, user.org_id),
      visibleActionSql(user),
    )))).map(redactActionContent);

  const actionFacts = await approvalReviewFacts(user, actionList.map((action) => action.id));

  // Map to the shape AgentChat expects and attach pending_actions.
  const visibleToolNames = new Map<string, string>();
  const messagesWithActions = (await projectMessagesForViewer(user, visible)).map((r) => {
    const m = sanitizeAgentMetadataForStorage(r.metadata, visibleToolNames);
    const role = (agentUserId && r.user_id === agentUserId) ? 'assistant' : 'user';
    return {
      id: r.id,
      conversation_id: id,
      role,
      content: r.content,
      content_blocks: m.agent_blocks ?? [{ type: 'text', text: r.content }],
      citations: m.citations ?? null,
      tool_calls: m.tool_calls ?? null,
      hidden: m.hidden ?? false,
      model: m.model ?? null,
      tokens_in: m.tokens_in ?? null,
      tokens_out: m.tokens_out ?? null,
      created_at: r.created_at,
      pending_actions: actionList
        .filter((a) => a.message_id === r.id)
        .map((a) => {
          // M7 fix round 3: a document draft's text only for the person who
          // asked; fix round 5: a draft tool's result as references. A row
          // D-003 redacted (content_redacted) keeps its redaction as is.
          const shown = a.content_redacted ? a : documentTextParamsForViewer(a, user.id);
          return {
            id: a.id,
            action: a.action,
            params: shown.params,
            approval_tier: a.approval_tier,
            status: a.approval_status,
            result: shown.result,
            executed_at: a.executed_at,
            error: a.error,
            ...(a.content_redacted ? { content_redacted: true as const } : {}),
            ...actionFacts.get(a.id),
          };
        }),
    };
  });

  return c.json(messagesWithActions);
});

// ── Action approval / rejection / undo ──

async function withReviewAuthority<T extends { id: string }>(
  viewer: { id: string; org_id: string; role?: string },
  rows: T[],
) {
  const flags = await viewerReviewAuthority(viewer, rows.map((row) => row.id));
  return rows.map((row) => ({
    ...row,
    ...(flags.get(row.id) ?? { viewer_can_approve: false, viewer_can_reject: false }),
  }));
}

// Phase 6.5 — Pending approvals list for the Settings → Agent pending
// approvals section. Returns the current user's org's pending MCP-sourced
// actions (the new employee-write kinds) plus the legacy Defty actions.
// The UI uses the `proposer` field + `employee_name` to show a source badge.
agentRoutes.get('/actions/pending', async (c) => {
  const user = c.get('user');
  // Asked by every open page, so the rules are planned only for the kinds of action waiting here, and what a reader
  // may read of them is asked only of those listed. All on one snapshot.
  const { rows: requested, answers } = await listWithContent(user, async (tx) => {
    // Auto-tier rows are routing/queue entries (chat_mention, heartbeat,
    // trigger, task assignment) that BYOA runtimes pull via MCP. Not
    // user-actionable — excluded from approvals view (waitingApprovalSql).
    const scope = await readReviewGateScope(tx, sql`FROM ${agentActions} WHERE ${waitingApprovalSql(user.org_id)}`);
    return scope.empty ? [] : tx
      .select({
        id: agentActions.id,
        user_id: agentActions.user_id,
        action: agentActions.action,
        params: agentActions.params,
        source: agentActions.source,
        approval_tier: agentActions.approval_tier,
        created_at: agentActions.created_at,
        agent_employee_id: agentActions.agent_employee_id,
        mcp_connection_id: agentActions.mcp_connection_id,
        employee_name: agentEmployees.name,
        employee_slug: agentEmployees.slug,
        employee_avatar: agentEmployees.avatar_url,
      })
      .from(agentActions)
      .leftJoin(
        agentEmployees,
        and(
          eq(agentActions.agent_employee_id, agentEmployees.id),
          eq(agentEmployees.org_id, user.org_id),
        ),
      )
      .where(pendingApprovalSql(user, undefined, scope))
      .orderBy(desc(agentActions.created_at))
      .limit(50);
  }, { reviewed: true, assignFallback: true });
  // M7 fix round 3: a document draft's text only for the person who asked (a fallback reviewer sees its size).
  const rows = requested.map((row) => {
    const { user_id: _requester, ...shown } = documentTextParamsForViewer(row, user.id);
    return shown;
  });

  // The pending queue is reviewer-gated (the gate's room check included), so
  // this redacts nothing in practice; it keeps the one rule on every list.
  const rowsWithSources = (await attachSourceMessagePreviews(user, rows)).map(({ mcp_connection_id: _connection, ...row }) => redactActionContent(row));
  return c.json({ actions: await withApprovalReviewFacts(user, await withReviewAuthority(user, rowsWithSources), answers) });
});

// P4-4 — Pending actions keyed by message, scoped to a space.
// The SpaceChat component polls this to render inline approval cards
// directly below the message that triggered the action.
// Use the room's current read audience, including public rooms.
agentRoutes.get('/actions/pending-by-space', async (c) => {
  const user = c.get('user');
  const spaceId = c.req.query('space_id');
  if (!spaceId) {
    return c.json({ error: 'space_id required', code: 'VALIDATION_ERROR' }, 400);
  }

  if (!(await canReadSpace(spaceId, user.id, user.org_id))) return c.json([]);

  // The place alone; the usual reviewer gate below decides who sees the card.
  const pendingInRoom = sql`
    FROM ${actionsInRoomSql(user.org_id, spaceId)}
    WHERE a.approval_status = 'pending'
      AND a.approval_tier IN ('quick', 'full')
      AND a.source IS DISTINCT FROM 'defty_capture'
      AND (${user.role !== 'guest'} OR a.action NOT IN (
        'module_record_create',
        'module_record_bulk_create',
        'module_record_update',
        'module_record_archive',
        'module_record_task_link',
        'module_record_task_unlink'
      ))`;
  // Polled every few seconds by each open room, so the review gate is planned
  // only for the kinds of action pending here (read on the same snapshot): the
  // source check only when an outside agent's action is among them. The gate
  // is the user's capture, source and room checks with
  // actionReviewAssignmentSql, as these two conditions were before (a capture
  // is never listed here, so its check is true).
  const rows = await db.transaction(async (tx) => {
    const scope = await readReviewGateScope(tx, pendingInRoom, 'a');
    return scope.empty ? [] : (await tx.execute(sql`
      SELECT
        a.*,
        msg.id AS placement_message_id,
        -- The action stays listed when its source message was deleted; the text does not.
        CASE WHEN msg.is_deleted THEN NULL ELSE msg.content END AS source_message_content,
        msg.space_id AS source_message_space_id,
        -- DOCS-UI polish2 P11: the proposing agent's name, as GET /api/inbox and /actions/pending already give the same
        -- reviewer (the room card read "Connected agent" where the Inbox read the agent's name).
        (SELECT ae.name FROM agent_employees ae WHERE ae.id = a.agent_employee_id AND ae.org_id = ${user.org_id}) AS employee_name
      ${pendingInRoom}
        AND COALESCE((SELECT ${reviewsActionSql(user.id, scope)} FROM agent_actions WHERE agent_actions.id = a.id), false)
      ORDER BY a.created_at DESC
      LIMIT 100
    `)).rows;
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });

  const visibleRows = await withContentVisible(user, rows as Array<Record<string, any> & { id: string }>, { reviewed: true });
  const normalizedRows = visibleRows.map((raw: any) => {
    // M7 fix round 3: a document draft's text only for the person who asked (a fallback reviewer sees its size).
    const { placement_message_id, ...action } = raw;
    const row = documentTextParamsForViewer(action, user.id);
    const normalizeTimestamp = (value: unknown) => {
      if (value instanceof Date) return value.toISOString();
      if (typeof value !== 'string' || value.length === 0) return value;
      if (value.includes('T')) return value;
      return new Date(`${value.replace(' ', 'T')}Z`).toISOString();
    };
    return redactActionContent({
      ...row,
      message_id: placement_message_id,
      params: !isConnectedToolAction(row) && row.params && typeof row.params === 'object' && !Array.isArray(row.params)
        ? {
            ...row.params,
            source_message_content: row.source_message_content ?? null,
            source_message_space_id: row.source_message_space_id ?? null,
          }
        : row.params,
      created_at: normalizeTimestamp(row.created_at),
      updated_at: normalizeTimestamp(row.updated_at),
      approved_at: normalizeTimestamp(row.approved_at),
      executed_at: normalizeTimestamp(row.executed_at),
      undone_at: normalizeTimestamp(row.undone_at),
    });
  });

  return c.json(await withApprovalReviewFacts(user, await withReviewAuthority(user, normalizedRows as Array<{ id: string }>)));
});

/** The most messages one read of a room's receipts names (apps/web/src/lib/room-receipt-messages.ts). */
const SETTLED_MESSAGES_PER_READ = 150;
const settledBySpaceSchema = z.object({
  space_id: z.string().min(1),
  since: z.string().datetime({ offset: true }).optional(),
  message_ids: z.string().transform((ids) => [...new Set(ids.split(',').filter(Boolean))])
    .pipe(z.array(z.string().max(100)).max(SETTLED_MESSAGES_PER_READ)).optional(),
});

// The finished actions of a room, each with its receipt, so a receipt stays
// with its message. For every reader of the room who may see the action at
// all (`visibleActionSql`), not only for the person who reviewed it. A capture
// is never listed in a room, as in pending-by-space. A proposal that somebody
// dismissed is listed too, so a line of it stays where its card was. With
// `message_ids`, separated by commas, only those placed at these messages of
// the room; a page names the ones it shows.
agentRoutes.get('/actions/settled-by-space', async (c) => {
  const user = c.get('user');
  const query = settledBySpaceSchema.safeParse({ space_id: c.req.query('space_id'), since: c.req.query('since'), message_ids: c.req.query('message_ids') });
  if (!query.success) {
    return c.json({ error: 'space_id is required, since must be a date and time, and message_ids at most 150 ids', code: 'VALIDATION_ERROR' }, 400);
  }
  const { space_id: spaceId, since, message_ids: messageIds } = query.data;
  // An empty list rather than a 403, as in pending-by-space.
  if (!(await canReadSpace(spaceId, user.id, user.org_id))) return c.json([]);

  // What was settled in this room, and when. Read before anything else (OFFSET 0), so that who may see an action is
  // asked only of these. A failure is for the person who approved it, whose own screen keeps it: it is not something
  // that was done. What an agent did by itself is listed only with a message it named, not with every answer it gave.
  const settledInRoom = sql`(
    SELECT a.id, msg.id AS message_id, dismissal.user_id AS dismissed_by,
      CASE a.approval_status WHEN 'rejected' THEN dismissal.at ELSE a.executed_at END AS settled_at
    FROM ${actionsInRoomSql(user.org_id, spaceId, messageIds)}
    LEFT JOIN LATERAL ${dismissalSql('a')} dismissal ON a.approval_status = 'rejected'
    WHERE (a.approval_status = 'rejected' OR (a.approval_status = 'approved' AND a.error IS NULL
        AND (a.message_id IS NOT NULL OR a.approved_by_user_id IS NOT NULL)))
      AND a.source IS DISTINCT FROM 'defty_capture'
      AND a.action NOT IN (${sql.join(QUEUED_WORK_ACTIONS.map((name) => sql`${name}`), sql`, `)})
    OFFSET 0
  ) placed`;
  const settledInTime = since ? sql`placed.settled_at >= ${sql.param(new Date(since), agentActions.executed_at)}` : sql`placed.settled_at IS NOT NULL`;
  // Most rooms have none, and the access rules below take long to plan: they are asked only when there is one, and
  // only for the kinds of action there are.
  const settled = await db.execute(sql`SELECT 1 FROM ${settledInRoom} WHERE ${settledInTime} LIMIT 1`);
  if (settled.rows.length === 0) return c.json([]);
  const { rows, answers } = await listWithContent(user, async (tx) => {
    const scope = await readActionRuleScope(tx, sql`FROM ${settledInRoom} JOIN ${agentActions} ON ${agentActions.id} = placed.id WHERE ${settledInTime}`);
    return !scope ? [] : tx
      .select({
        id: agentActions.id,
        message_id: sql<string>`placed.message_id`,
        dismissed_by: sql<string | null>`placed.dismissed_by`,
        user_id: agentActions.user_id,
        action: agentActions.action,
        params: agentActions.params,
        result: agentActions.result,
        error: agentActions.error,
        source: agentActions.source,
        approval_tier: agentActions.approval_tier,
        approval_status: agentActions.approval_status,
        created_at: agentActions.created_at,
        executed_at: agentActions.executed_at,
        agent_employee_id: agentActions.agent_employee_id,
        employee_name: agentEmployees.name,
        employee_slug: agentEmployees.slug,
        employee_avatar: agentEmployees.avatar_url,
        // Whether this reader is one of its reviewers, so only they are sent back to its review.
        viewer_can_approve: actionReviewerSql(sql`${user.id}`, undefined, actionRequesterIdSql(undefined, scope.gate.employeeActions ? 'any' : 'defty')),
      })
      .from(agentActions)
      .innerJoin(settledInRoom, eq(agentActions.id, sql`placed.id`))
      .leftJoin(agentEmployees, and(
        eq(agentActions.agent_employee_id, agentEmployees.id),
        eq(agentEmployees.org_id, user.org_id),
      ))
      .where(and(
        eq(agentActions.org_id, user.org_id),
        settledInTime,
        visibleActionSql(user, scope),
      ))
      .orderBy(sql`placed.settled_at DESC`, desc(agentActions.id))
      .limit(200);
  });

  // The same hiding as the other lists: a draft's text only for the person who asked,
  // and D-003 last, so it always wins.
  const shown = rows.map(({ dismissed_by: dismissedBy, ...row }) => {
    const dismissed = row.approval_status === 'rejected';
    // Others in the room never had a proposal that was dismissed. They read that there was one, not what it held.
    const hadIt = !dismissed || row.viewer_can_approve || row.user_id === user.id || dismissedBy === user.id;
    const { user_id: _requester, ...rest } = redactActionContent({
      ...documentTextParamsForViewer(row, user.id), content_visible: hadIt ? row.content_visible : false,
      // Of a dismissed one these hold the reason the reviewer gave.
      ...(dismissed ? { result: null, error: null } : {}),
    });
    return rest;
  });
  return c.json(await withActionReceipts(user, await withApprovalReviewFacts(user, shown, answers)));
});

// Block 3.8 — Agent trace export. Downloads the full tool-call tree
// for every assistant message in a conversation as a single JSON
// document: conversation metadata + each message's content_blocks +
// tool_calls + citations. Ownership: caller must be a member of the
// agent conversation in their own org; agent_actions attached to each message are
// also joined in so the downloaded trace matches what renders in
// the session inspector.
agentRoutes.get('/conversations/:id/trace.json', async (c) => {
  const user = c.get('user');
  const convoId = c.req.param('id');

  // Only an agent_conversation space in the caller's org that the caller is a
  // member of can be exported. Archived conversations stay exportable for audit.
  const convo = await findReadableAgentConversation(user, convoId, { includeArchived: true });
  if (!convo) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);

  // P2-7: Read from unified messages table. Trace export keeps full fidelity —
  // includes hidden + tool_result rows for audit purposes. A deleted message
  // keeps its place in the trace, marked `deleted`, without what it said.
  const msgRows = await db
    .select()
    .from(messages)
    .where(and(
      eq(messages.space_id, convoId),
      eq(messages.org_id, user.org_id),
      isConversationMessageSql(messages.metadata),
    ))
    .orderBy(asc(messages.created_at));

  const traceAgentUserId = convo.agentUserId;

  const traceToolNames = new Map<string, string>();
  const msgs = (await projectMessagesForViewer(user, msgRows)).map((r) => {
    const m = sanitizeAgentMetadataForStorage(r.metadata, traceToolNames);
    const role = (traceAgentUserId && r.user_id === traceAgentUserId) ? 'assistant' : 'user';
    const deleted = r.is_deleted === true;
    return {
      id: r.id,
      role,
      content: deleted ? '' : r.content,
      content_blocks: deleted ? null : m.agent_blocks ?? null,
      citations: deleted ? null : m.citations ?? null,
      tool_calls: deleted ? null : m.tool_calls ?? null,
      deleted,
      hidden: m.hidden ?? false,
      model: m.model ?? null,
      tokens_in: m.tokens_in ?? null,
      tokens_out: m.tokens_out ?? null,
      created_at: r.created_at,
    };
  });

  const actionRows = await db
    .select({
      id: agentActions.id,
      user_id: agentActions.user_id,
      // Which agent it is, for `withContentVisible`.
      agent_employee_id: agentActions.agent_employee_id,
      message_id: agentActions.message_id,
      action: agentActions.action,
      params: agentActions.params,
      result: agentActions.result,
      error: agentActions.error,
      approval_tier: agentActions.approval_tier,
      approval_status: agentActions.approval_status,
      executed_at: agentActions.executed_at,
      created_at: agentActions.created_at,
    })
    .from(agentActions)
    .where(and(
      eq(agentActions.conversation_id, convoId),
      eq(agentActions.org_id, user.org_id),
      visibleActionSql(user),
    ))
    .orderBy(agentActions.created_at);
  // M7 fix round 3: a document draft's text only for the person who asked.
  // D-003 last, so it always wins: content the reader may not read is redacted.
  const actions = (await withContentVisible(user, actionRows)).map((row) => {
    const { user_id: _requester, agent_employee_id: _agent, ...shown } = redactActionContent(documentTextParamsForViewer(row, user.id));
    return shown;
  });

  const trace = {
    format: 'deft.agent_trace.v1',
    exported_at: new Date().toISOString(),
    conversation: {
      id: convo.id,
      org_id: convo.org_id,
      created_at: convo.created_at,
      updated_at: convo.updated_at,
    },
    messages: msgs,
    actions,
  };

  const filename = `agent-trace-${convoId.slice(0, 8)}.json`;
  return new Response(JSON.stringify(trace, null, 2), {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="${filename}"`,
      // The whole conversation: no browser or proxy may keep it (check 14.3).
      'cache-control': 'private, no-store',
    },
  });
});

// Block 2.8 — dashboard "Agent Activity" widget. Returns the most recent
// actions across all employees in the org regardless of status, joined
// with the employee row so the UI can show name + avatar + kind.
agentRoutes.get('/actions/recent', async (c) => {
  const user = c.get('user');
  const limitParam = parseInt(c.req.query('limit') ?? '5', 10);
  const limit = Math.min(Math.max(isNaN(limitParam) ? 5 : limitParam, 1), 50);

  const visibilityConditions = [
    eq(agentActions.org_id, user.org_id),
    // Wider than the rules below, which decide: it only spares hidden rows their lookups.
    moduleActionCandidateSql(user.role, { userId: user.id, orgId: user.org_id }),
    visibleActionSql(user),
  ];

  const { rows, answers } = await listWithContent(user, async (tx) => tx
    .select({
      id: agentActions.id,
      user_id: agentActions.user_id,
      action: agentActions.action,
      params: agentActions.params,
      source: agentActions.source,
      approval_tier: agentActions.approval_tier,
      approval_status: agentActions.approval_status,
      error: agentActions.error,
      created_at: agentActions.created_at,
      executed_at: agentActions.executed_at,
      agent_employee_id: agentActions.agent_employee_id,
      employee_name: agentEmployees.name,
      employee_slug: agentEmployees.slug,
      employee_avatar: agentEmployees.avatar_url,
    })
    .from(agentActions)
    .leftJoin(agentEmployees, and(
      eq(agentActions.agent_employee_id, agentEmployees.id),
      eq(agentEmployees.org_id, user.org_id),
    ))
    .where(and(...visibilityConditions))
    .orderBy(desc(agentActions.created_at))
    .limit(limit));

  return c.json({
    actions: await withApprovalReviewFacts(user, rows.map((r) => {
      // M7 fix round 3: a document draft's text only for the person who asked.
      // D-003 last, so it always wins: content the reader may not read is redacted.
      const { user_id: _requester, ...shown } = redactActionContent(documentTextParamsForViewer(r, user.id));
      return shown;
    }), answers),
  });
});

// Resolve task-link targets only for the current human reviewer. Target labels
// and URLs are intentionally absent from the shared action params/history.
agentRoutes.get('/actions/:id/task-link-review', async (c) => {
  c.header('Cache-Control', 'no-store');
  try {
    const user = c.get('user');
    const [membership] = await db.select({ role: orgMembers.role }).from(orgMembers).where(and(
      eq(orgMembers.org_id, user.org_id), eq(orgMembers.user_id, user.id), eq(orgMembers.is_active, true),
    )).limit(1);
    if (!membership || membership.role === 'guest') return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
    const [action] = await db.select().from(agentActions).where(and(
      eq(agentActions.id, c.req.param('id')), eq(agentActions.org_id, user.org_id),
      inArray(agentActions.action, ['module_record_task_link', 'module_record_task_unlink']),
      eq(agentActions.approval_status, 'pending'), reviewableActionSql({ ...user, role: membership.role }),
    )).limit(1);
    if (!action) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
    const params = action.params && typeof action.params === 'object' && !Array.isArray(action.params)
      ? action.params as Record<string, unknown>
      : {};
    const resourceId = typeof params.resource_id === 'string' ? params.resource_id : '';
    const taskIdentifier = typeof params.task_identifier === 'string' ? params.task_identifier : '';
    const record = await getModuleRecord(humanModuleActor({ orgId: user.org_id, userId: user.id, role: membership.role, source: 'ui' }), parseModuleRecordResourceId(resourceId));
    const installation = await getModuleInstallation(humanModuleActor({ orgId: user.org_id, userId: user.id, role: membership.role, source: 'ui' }), { moduleId: record.module_id });
    const [reference] = await listModuleRecordReferences(humanModuleActor({ orgId: user.org_id, userId: user.id, role: membership.role, source: 'ui' }), installation.slug, record.collection_key, [record.id]);
    const taskId = await resolveTaskIdentifier(taskIdentifier, user.org_id);
    if (!taskId) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
    const [task] = await db.select({ id: tasks.id, title: tasks.title, number: tasks.number, prefix: projects.prefix, project_name: projects.name }).from(tasks)
      .innerJoin(projects, and(eq(projects.id, tasks.project_id), eq(projects.org_id, tasks.org_id), eq(projects.is_deleted, false)))
      .where(and(eq(tasks.org_id, user.org_id), eq(tasks.id, taskId), eq(tasks.is_deleted, false), visibleTaskCondition(user.id)!)).limit(1);
    if (!reference || !task) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
    return c.json({ record: { label: reference.label, href: `/modules/${encodeURIComponent(installation.slug)}/${encodeURIComponent(record.collection_key)}/${encodeURIComponent(record.id)}` }, task: { identifier: `${task.prefix}-${task.number}`, title: task.title, project_name: task.project_name, href: `/tasks?task=${encodeURIComponent(task.id)}` } });
  } catch {
    return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  }
});

// 6b final review I1: an agent's pending document comment, as its approval card
// shows it, for the person who asked only (lib/document-comments.ts's
// pendingCommentPreview; the action itself keeps ids only, rule C4). Anyone
// else, and the requester once they can't open the document, gets 404 with
// nothing of the comment or its document.
const actionIdParam = z.string().trim().min(1).max(200);
agentRoutes.get('/actions/:id/comment-preview', async (c) => {
  c.header('Cache-Control', 'no-store');
  const notFound = () => c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  const actionId = actionIdParam.safeParse(c.req.param('id'));
  if (!actionId.success) return notFound();
  try {
    const user = c.get('user');
    const preview = await pendingCommentPreview(user.id, user.org_id, actionId.data);
    return preview ? c.json({ comment: preview }) : notFound();
  } catch {
    console.error('[agent] a pending comment preview could not be read');
    return notFound();
  }
});

/**
 * The reviewer deciding an action: the web user, or the person a personal MCP
 * token belongs to. Only a web request carries `sid`; the approvals that need
 * a web session refuse a caller without one.
 */
export type ActionReviewer = { id: string; org_id: string; role?: string; sid?: string };

/**
 * Whether this reviewer is a person approving in the Deft web app: their
 * request carries a web session that is theirs, in this workspace, and still
 * live. The personal MCP tools never carry one.
 */
async function approvesFromLiveWebSession(user: ActionReviewer, orgId: string): Promise<boolean> {
  if (!user.sid) return false;
  const [session] = await db
    .select({ expires_at: webSessions.expires_at })
    .from(webSessions)
    .where(and(
      eq(webSessions.id, user.sid),
      eq(webSessions.user_id, user.id),
      eq(webSessions.org_id, orgId),
      isNull(webSessions.revoked_at),
    ))
    .limit(1);
  return Boolean(session && session.expires_at.getTime() > Date.now());
}

/**
 * The answer for an action `user` doesn't review: 404, except that an agent's
 * document edit suggestion someone else asked for is 403 NOT_REQUESTER for
 * anyone who can open its document (lib/document-suggestions.ts), on the
 * card, the Inbox and MCP alike.
 */
async function notReviewableAnswer(c: Context, user: ActionReviewer, actionId: string): Promise<Response> {
  if (await suggestionReviewerRefusal(user.org_id, actionId, user.id) === 'NOT_REQUESTER') {
    return c.json({ error: NOT_REQUESTER_MESSAGE, code: 'NOT_REQUESTER' }, 403);
  }
  return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
}

agentRoutes.post('/actions/:id/approve', async (c) => {
  const user = c.get('user');
  const actionId = c.req.param('id');
  const body = await c.req.json().catch(() => null);
  const response = await approveActionAsReviewer(c, user, actionId, body?.task_change_mark);
  if (!response.ok) return response;
  // What the card needs to say once it is approved, with the answer. The
  // action is done: when this cannot be read, the answer goes without it.
  try {
    const [receipted] = await withActionReceipts(user, [{ id: actionId }]);
    const facts = (await approvalReviewFacts(user, [actionId])).get(actionId);
    return c.json({ ...await response.clone().json() as Record<string, unknown>, ...facts, receipt: receipted?.receipt ?? null }, response.status as 200 | 202);
  } catch {
    console.warn('[approve] The receipt could not be read');
    return response;
  }
});

/** Approve an action for `user`: the web approve route and the personal MCP tool. */
export async function approveActionAsReviewer(c: Context, user: ActionReviewer, actionId: string, mark?: unknown): Promise<Response> {
  const [action] = await db
    .select()
    .from(agentActions)
    .where(and(
      eq(agentActions.id, actionId),
      eq(agentActions.org_id, user.org_id),
      reviewableActionSql(user),
    ))
    .limit(1);
  if (!action) return notReviewableAnswer(c, user, actionId);

  // A bulk import a person proposed with their own MCP token (stored
  // provenance, never the request) is approved in Deft by a person signed in
  // to the web app, so an assistant holding that token cannot propose and
  // approve it alone. Checked before the claim: a refused approval leaves the
  // action pending. Both the web route and the MCP approval tool come here,
  // and this action never goes through the resolver's own approve entry.
  if (
    isMcpBulkImportApprovalWebOnly()
    && hasHumanMcpBulkProvenance(action)
    && !await approvesFromLiveWebSession(user, action.org_id)
  ) {
    return c.json({ error: 'Approve this bulk import in Deft', code: 'FORBIDDEN' }, 403);
  }

  if (action.approval_status === 'pending' && action.approval_tier !== 'auto') {
    await ensureFallbackActionApprovers(user, [action.id]);
  }

  // Resolver-owned MCP writes and App Run releases enter the shared approval
  // boundary. Legacy Defty actions (create_task/update_task_status/…) still
  // use the original executeAction path.
  if (isApprovalResolverAction(action.action)) {
    let nativeGuard: ((tx: AppRunTransaction) => Promise<void>) | undefined;
    if (action.app_run_id) {
      // Native proposal participant IDs are immutable. Approval authorization
      // locks and revalidates this exact set before the final SID fence; carry
      // its locator here so no membership lock is discovered after App.
      const [run] = await db.select({ provider_kind: appRuns.provider_kind,
        owner_user_id: appNativeBindings.owner_user_id, manager_user_id: appNativeBindings.stage_manager_user_id,
        input_expires_at: appRuns.input_expires_at, result_expires_at: appRuns.result_expires_at }).from(appRuns)
        .leftJoin(appNativeBindings, and(eq(appNativeBindings.org_id, appRuns.org_id),
          eq(appNativeBindings.id, appRuns.origin_native_binding_id)))
        .where(and(eq(appRuns.org_id, user.org_id), eq(appRuns.id, action.app_run_id))).limit(1);
      if (run?.provider_kind === 'native') {
        try {
          const { assertNativeCalendarEnabled } = await import('../lib/app-native-authority.js');
          const { nativeFinalAuthorityIsCurrent } = await import('../lib/app-native-final-authority.js');
          const { resourceSyncWebAuthority } = await import('../lib/app-resource-sync-web-authority.js');
          assertNativeCalendarEnabled();
          if (!user.sid || !run.owner_user_id || !run.manager_user_id) throw new AppRunError('APP_RUN_ACCESS_DENIED');
          const participantIds = [run.owner_user_id, run.manager_user_id];
          const { guard } = await resourceSyncWebAuthority(c.req.header('authorization'), { org_id: user.org_id, user_id: user.id, sid: user.sid });
          nativeGuard = async tx => {
            if (!await nativeFinalAuthorityIsCurrent(tx, participantIds, { guard,
              expires_at: [run.input_expires_at, run.result_expires_at] })) throw new AppRunError('APP_RUN_AUTHORIZATION_STALE');
          };
        } catch (error) {
          if (error && typeof error === 'object' && 'status' in error && 'code' in error
            && typeof error.status === 'number' && [400, 401, 403, 409, 503].includes(error.status)) {
            return c.json({ error: 'Native Calendar approval unavailable', code: String(error.code) }, error.status as 400 | 401 | 403 | 409 | 503);
          }
          return appHttpFailure(c, error, 'App Run', 'app-runs');
        }
      } else if (run?.provider_kind === 'app_runtime') {
        const [runtime] = await db.select({ protocol_version: appVersions.protocol_version,
          operator_user_id: appRuntimeRegistrations.operator_user_id,
          initiating_actor_type: appRuns.initiating_actor_type, initiating_actor_id: appRuns.initiating_actor_id })
          .from(appRuns).innerJoin(appVersions, and(eq(appVersions.org_id, appRuns.org_id),
            eq(appVersions.id, appRuns.origin_app_version_id)))
          .innerJoin(appRuntimeBindings, and(eq(appRuntimeBindings.org_id, appRuns.org_id),
            eq(appRuntimeBindings.id, appRuns.origin_runtime_binding_id)))
          .innerJoin(appRuntimeRegistrations, and(eq(appRuntimeRegistrations.org_id, appRuntimeBindings.org_id),
            eq(appRuntimeRegistrations.id, appRuntimeBindings.runtime_registration_id)))
          .where(and(eq(appRuns.org_id, user.org_id), eq(appRuns.id, action.app_run_id))).limit(1);
        if (runtime?.protocol_version === '7') {
          try {
            if (!user.sid || runtime.initiating_actor_type !== 'human' || runtime.initiating_actor_id !== user.id) {
              throw new AppRunError('APP_RUN_ACCESS_DENIED');
            }
            const { resourceSyncWebAuthority } = await import('../lib/app-resource-sync-web-authority.js');
            const { attachmentFinalAuthorityIsCurrent } = await import('../lib/app-attachment-authority.js');
            const { isAppV5RuntimeActionsEnabled } = await import('../lib/env.js');
            const { guard } = await resourceSyncWebAuthority(c.req.header('authorization'),
              { org_id: user.org_id, user_id: user.id, sid: user.sid });
            nativeGuard = async tx => {
              if (!await attachmentFinalAuthorityIsCurrent(tx, [user.id, runtime.operator_user_id],
                { guard, expires_at: [run.input_expires_at, run.result_expires_at] })
                || !isAppV5RuntimeActionsEnabled()) throw new AppRunError('APP_RUN_AUTHORIZATION_STALE');
            };
          } catch (error) {
            if (error && typeof error === 'object' && 'status' in error && 'code' in error
              && typeof error.status === 'number' && [401, 403, 409, 503].includes(error.status)) {
              return c.json({ error: 'Attachment App approval unavailable', code: String(error.code) }, error.status as 401 | 403 | 409 | 503);
            }
            return appHttpFailure(c, error, 'App Run', 'app-runs');
          }
        }
      }
    }
    let result: Awaited<ReturnType<typeof resolveApproveAction>>;
    try {
      const checked = z.string().length(24).safeParse(mark);
      result = await resolveApproveAction(actionId, user.id, { ...(checked.success ? { taskChangeMark: checked.data } : {}), appRunFinalGuard: nativeGuard, ...(user.sid ? { humanWebSessionId: user.sid } : {}) });
    }
    catch (error) { return appHttpFailure(c, error, 'App Run', 'app-runs'); }
    if (result.status === 'error' && result.code === 'LEASE_LOST') {
      // The action stays claimed; recovery settles it and the card follows
      // the server status from there. No bookkeeping happens here.
      return c.json({ status: 'executing', message: ALREADY_RUNNING_MESSAGE }, 202);
    }
    if (result.status === 'error') {
      // A settled failure still gets its decision, Attention, receipt and
      // sibling confirmation. A row that is not settled is left untouched.
      if (result.code === 'EXECUTE_FAILED') {
        await finalizeApprovalOutcome({ actionId, orgId: user.org_id, receipt: 'resolver', hooks: approvalFinaliserHooks });
        // A typed refusal ended the approval: answer with the failed result a replay gives.
        if (result.refusalCode) return approvalFailureResponse(c, user, actionId, approvedButFailedBody(result.message, action.action, wikiProposalRefusal(result.refusalCode)));
        // A failed execution is an answer, not a server error. A failure that
        // left the action pending can be approved again.
        const settled = await loadOrgAction(actionId, user.org_id);
        if (settled?.approval_status === 'pending') return approvalFailureResponse(c, user, actionId, approvalRetryableBody(result.message, action.action));
        return approvalFailureResponse(c, user, actionId, approvedButFailedBody(result.message, action.action, settled?.result));
      }
      // A document edit suggestion that wasn't applied is still pending: the
      // card sends the asker to review it in the document (lib/document-suggestions.ts).
      const statusCode =
        result.code === 'NOT_FOUND' ? 404
        : result.code === 'FORBIDDEN' || result.code === 'NOT_REQUESTER' ? 403
        : result.code === 'BUSY' ? 503
        : isSuggestionApprovalCode(result.code) || result.code === 'TASK_CHANGED' ? 409
        : 400;
      return c.json(
        { error: result.message, code: result.code, ...(result.code === 'TASK_CHANGED' ? { task_change_mark: result.task_change_mark } : {}) },
        statusCode,
      );
    }
    // The resolver's answer is the decision of record: a request that lost a
    // race to the opposite decision must not record its own.
    if (action.approval_status === 'pending' && resolverDecidedHere('approved', result)) {
      await recordActionApproverDecision({
        orgId: user.org_id,
        actionId,
        userId: user.id,
        decision: 'approved',
      });
    }
    if (result.status === 'approved' && 'result' in result) {
      try {
        await recordApprovedActionExecutionContext(action, user.id, result.result);
      } catch (err) {
        console.warn('[agent-routes] Failed to record approved action result context');
      }
    }
    try {
      await maybePostApprovalConfirmation({
        orgId: user.org_id,
        actionMessageId: action.message_id,
        actorUserId: action.user_id,
        decidedByUserId: user.id,
      });
    } catch (err) {
      console.warn('[agent-routes] Failed to post approval confirmation');
    }
    await resolveAttentionBySource({
      orgId: user.org_id,
      sourceType: 'agent_action',
      sourceId: actionId,
      resolution: result.status,
      ...await resolutionActor(actionId, user, result, 'approved'),
    });
    if (result.status === 'approved') {
      // Repairs an approver decision a crash left pending, attributed to the
      // stored approver rather than to this request.
      await finalizeApprovalOutcome({ actionId, orgId: user.org_id, receipt: 'resolver' });
    }
    // A stored outcome (decided by an earlier request) is answered only while
    // this viewer may still review the action: they may have lost one of its
    // rooms during this request's bookkeeping (DFX3).
    if (result.status === 'approved' && result.decidedElsewhere === true
      && !await loadReviewableAction(actionId, user)) {
      return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
    }
    // An action approved earlier whose execution failed is reported as
    // failed, not as a fresh success. The settled row is read again: this
    // request's first read may predate the outcome another request recorded.
    if (result.status === 'approved' && !action.app_run_id && result.decidedElsewhere === true) {
      const settled = await loadOrgAction(actionId, user.org_id);
      if (settled?.approval_status === 'approved' && settled.error) {
        return approvalFailureResponse(c, user, actionId, approvedButFailedBody(settled.error, settled.action, settled.result));
      }
    }
    return approvalResultResponse(c, user, action, {
      status: result.status,
      message: 'message' in result ? result.message : undefined,
      result: 'result' in result ? result.result : undefined,
    });
  }

  const leased = await tryWithApprovalLease(actionId, {}, (lease) => approveOrdinaryActionLeased(c, user, actionId, lease));
  if (!leased.acquired) {
    // Another request holds this action's execution lease, so its executor
    // (or a recovery) is alive; or every advisory connection is busy. Either
    // way nothing was claimed or changed: answer with the retryable busy.
    // Never take over a live execution.
    if (leased.reason === 'pool_busy') {
      // Nothing was claimed, so no recovery will move this action: answer
      // with a retryable refusal (not "executing") so the card offers its
      // approve and reject controls again.
      c.header('Retry-After', String(APPROVAL_BUSY_RETRY_AFTER_SECONDS));
      return c.json({ error: 'Approvals are busy right now. Try again in a moment.', code: 'APPROVAL_BUSY' }, 503);
    }
    const current = await loadReviewableAction(actionId, user);
    if (!current) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
    if (current.approval_status === 'pending'
      || (current.approval_status === 'approved' && current.executed_at === null)) {
      return c.json({ status: 'executing', message: ALREADY_RUNNING_MESSAGE }, 202);
    }
    return settledApprovalResponse(c, user, current);
  }
  return leased.value;
}

/** Matches the lease's connection wait: a retry after this has a fair chance. */
const APPROVAL_BUSY_RETRY_AFTER_SECONDS = Math.ceil(ADVISORY_LEASE_ACQUIRE_TIMEOUT_MS / 1000);

/** Finaliser hooks shared by the approve route and the maintenance sweep. */
export const approvalFinaliserHooks: ApprovalFinaliserHooks = {
  postConfirmation: maybePostApprovalConfirmation,
};

/** One bounded maintenance pass over approvals interrupted after their claim. */
export function recoverInterruptedApprovalsNow() {
  return recoverInterruptedApprovals({
    hooks: approvalFinaliserHooks,
    isResolverAction: isApprovalResolverAction,
    resolverActionNames: APPROVAL_RESOLVER_ACTION_NAMES,
    onResolverRecovered: publishSettledApprovalResolution,
    resumeResolverModuleAction: resumeApprovedModuleActionForMaintenance,
  });
}

/** Whether that pass has any approval to look at. */
export function interruptedApprovalsDueSql() {
  return approvalSweepDueSql({ isResolverAction: isApprovalResolverAction, resolverActionNames: APPROVAL_RESOLVER_ACTION_NAMES });
}

async function loadOrgAction(actionId: string, orgId: string) {
  const [row] = await db
    .select()
    .from(agentActions)
    .where(and(eq(agentActions.id, actionId), eq(agentActions.org_id, orgId)))
    .limit(1);
  return row ?? null;
}

/** Whether this reader is told the action's content, read under their current active membership. */
async function approvalContentVisible(user: ActionReviewer, actionId: string): Promise<boolean> {
  try {
    const membership = await getActiveOrgMembership(user.org_id, user.id);
    if (!membership) return false;
    const [row] = await withContentVisible({ ...user, role: membership.role }, [{ id: actionId }]);
    return row?.content_visible === true;
  } catch {
    console.warn('[approve] The action content visibility could not be read');
    return false;
  }
}

/** Read the settled action as the reviewer's card would, including on a second approval. */
async function approvalResultResponse(
  c: Context,
  user: ActionReviewer,
  action: typeof agentActions.$inferSelect,
  body: Record<string, unknown> & { result: unknown },
) {
  if (body.result === undefined) return c.json(body);
  const visible = await approvalContentVisible(user, action.id);
  return c.json({ ...body, result: visible ? actionResultForPerson(action.action, action.params, body.result) : undefined });
}

/** The answer to an approval that was not carried out: why it was not, as the reviewer's card says it. */
async function approvalFailureResponse(
  c: Context,
  user: ActionReviewer,
  actionId: string,
  body: ReturnType<typeof approvedButFailedBody> | ReturnType<typeof approvalRetryableBody>,
) {
  if (await approvalContentVisible(user, actionId)) return c.json(body);
  const { code: _code, ...rest } = body as Record<string, unknown>;
  return c.json({ ...rest, error: REDACTED_ACTION_ERROR });
}

async function settledApprovalResponse(c: Context, user: ActionReviewer, row: typeof agentActions.$inferSelect): Promise<Response> {
  if (row.approval_status === 'approved') {
    if (row.error) return approvalFailureResponse(c, user, row.id, approvedButFailedBody(row.error, row.action, row.result));
    // M7 fix round 5: a draft tool's result as references, whenever it was stored.
    return approvalResultResponse(c, user, row, { status: 'approved', message: alreadyApprovedMessage(row.approved_by_user_id, user.id), result: draftOutcomeReferences(row.action, row.result) ?? undefined });
  }
  if (row.approval_status === 'rejected') return c.json({ status: 'rejected', message: ALREADY_DISMISSED_MESSAGE });
  if (row.approval_status === 'expired') return c.json({ error: EXPIRED_APPROVAL_MESSAGE, code: 'NOT_FOUND' }, 404);
  return c.json({ error: NOT_WAITING_APPROVAL_MESSAGE, code: 'INVALID_STATE' }, 409);
}

/**
 * The caller's review right as it stands now: their current active role,
 * checked by the same predicate as the first read. Null when they are no
 * longer an active member of the org.
 */
async function currentReviewerSql(user: { id: string; org_id: string }, purpose: 'review' | 'work' = 'review') {
  const [membership] = await db.select({ role: orgMembers.role }).from(orgMembers).where(and(
    eq(orgMembers.org_id, user.org_id), eq(orgMembers.user_id, user.id), eq(orgMembers.is_active, true),
  )).limit(1);
  if (!membership) return null;
  // The role is re-read inside the statement that uses it, so a change after
  // the read above fails the decision instead of applying the older role.
  return and(
    reviewableActionSql({ ...user, role: membership.role }, undefined, undefined, purpose),
    sql`EXISTS (
      SELECT 1 FROM ${orgMembers} reviewer_membership
      WHERE reviewer_membership.org_id = ${user.org_id}
        AND reviewer_membership.user_id = ${user.id}
        AND reviewer_membership.is_active = true
        AND reviewer_membership.role = ${membership.role}
    )`,
  )!;
}

/** The action as the caller may currently review it, or null. */
async function loadReviewableAction(actionId: string, user: { id: string; org_id: string }) {
  const reviewer = await currentReviewerSql(user);
  if (!reviewer) return null;
  const [row] = await db.select().from(agentActions)
    .where(and(eq(agentActions.id, actionId), eq(agentActions.org_id, user.org_id), reviewer))
    .limit(1);
  return row ?? null;
}

/** Ordinary (non-resolver) approval, run while holding the action's lease. */
async function approveOrdinaryActionLeased(
  c: Context,
  user: { id: string; org_id: string },
  actionId: string,
  lease: DbAdvisoryLease,
): Promise<Response> {
  // Review rights are checked again now that the lease is held.
  const current = await loadReviewableAction(actionId, user);
  if (!current) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);

  if (current.approval_status === 'approved') {
    // Holding the lease proves no executor is running this approval.
    const recovery = await recoverInterruptedApproval(current, approvalFinaliserHooks, 'legacy', lease);
    if (recovery.kind === 'reexecuted') return ownedApprovalResponse(c, current, user, recovery.outcome);
    if (recovery.kind === 'lease_lost' || lease.lost) {
      // Claimed and not settled: recovery settles it later. Answer before any
      // settled-state response or bookkeeping.
      return c.json({ status: 'executing', message: ALREADY_RUNNING_MESSAGE }, 202);
    }
    if (recovery.kind === 'not_interrupted') {
      // Repairs bookkeeping that a crash after the outcome write left undone.
      await finalizeApprovalOutcome({ actionId, orgId: user.org_id, receipt: 'legacy', hooks: approvalFinaliserHooks });
    }
    const settled = await loadReviewableAction(actionId, user);
    if (!settled) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
    return settledApprovalResponse(c, user, settled);
  }
  if (current.approval_status !== 'pending') return settledApprovalResponse(c, user, current);
  // A bulk create left pending after its rows were scrubbed (by an older
  // failure) cannot run: refuse it before the claim, so it stays as it is.
  if (isModuleRecordBulkCreateAction(current.action) && !moduleBulkCreateParamsRunnable(current.params)) {
    return c.json({ error: 'This bulk import can no longer run. Reject it and propose it again.', code: 'INVALID_STATE' }, 409);
  }

  // A comment on a spreadsheet while spreadsheets are switched off: refused before the claim, so nothing is
  // written and the comment stays pending with its text (lib/document-comments.ts).
  if (current.action === COMMENT_ON_DOCUMENT_ACTION && await commentWaitsForSpreadsheets(user.org_id, actionId)) {
    return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  }

  const employee = await approvalEmployeeContext(current);
  if (employee && 'status' in employee) {
    return c.json({ error: employee.message, code: employee.code }, employee.code === 'FORBIDDEN' ? 403 : 400);
  }

  // Recheck the reviewer and the employee's live source authority in the
  // claim itself, in case either lost access after the checks above.
  const reviewer = await currentReviewerSql(user, 'work');
  if (!reviewer) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  if (!await mayRunApprovedAction(current, user.id)) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  const token = await claimPendingApproval(current, user.id, reviewer);
  if (!token) {
    const winner = await loadReviewableAction(actionId, user);
    if (!winner || winner.approval_status === 'pending') return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
    return settledApprovalResponse(c, user, winner);
  }
  const outcome = await executeClaimedApproval(
    { ...current, approval_status: 'approved', approved_by_user_id: user.id },
    token,
    approvalFinaliserHooks,
    lease,
  );
  return ownedApprovalResponse(c, current, user, outcome);
}

async function ownedApprovalResponse(
  c: Context,
  action: typeof agentActions.$inferSelect,
  reviewer: { id: string; org_id: string },
  outcome: OwnedExecutionOutcome,
): Promise<Response> {
  const actorUserId = reviewer.id;
  if (outcome.kind === 'lease_lost') {
    // Nothing was recorded; recovery settles the action once it can tell
    // this request is gone.
    return c.json({ status: 'executing', message: ALREADY_RUNNING_MESSAGE }, 202);
  }
  if (outcome.kind === 'superseded') {
    return c.json({
      error: SUPERSEDED_APPROVAL_MESSAGE,
      code: 'APPROVAL_SUPERSEDED',
    }, 409);
  }
  const execResult = outcome.kind === 'succeeded'
    ? { success: true as const, result: outcome.result }
    : { success: false as const, result: outcome.result, error: outcome.error };

  // Insert a hidden tool_result message into the unified messages table so
  // the next agent turn in this conversation sees a valid Anthropic tool_use →
  // tool_result pair. This eliminates the "messages repeated over and over"
  // disclaimers — the model can see its own prior call and its real result.
  const durableExecutionResult = execResult.success
    ? durableAgentActionResult(action.action, execResult.result)
    : null;
  if (durableExecutionResult) {
    try {
      await recordApprovedActionExecutionContext(action, actorUserId, execResult.result);
    } catch (err) {
      console.warn('[agent-routes] Failed to record approved action result context');
    }
  } else if (action.tool_use_id && action.conversation_id) {
    const preservedToolFailure = execResult.result
      && typeof execResult.result === 'object'
      && !Array.isArray(execResult.result)
      ? execResult.result as Record<string, unknown>
      : { upstream_result: execResult.result ?? null };
    const toolResultBlock = {
      type: 'tool_result' as const,
      tool_use_id: action.tool_use_id,
      content: JSON.stringify(
        execResult.success
          ? execResult.result
          : { ...preservedToolFailure, error: execResult.error || 'Action failed' }
      ),
      ...(execResult.success ? {} : { is_error: true }),
    };
    const toolResultNames = new Map([[action.tool_use_id, action.action]]);
    await db.insert(messages).values({
      org_id: action.org_id,
      space_id: action.conversation_id,
      user_id: action.user_id,
      content: '',
      metadata: {
        kind: 'tool_result',
        hidden: true,
        // Who gets its details is asked of the action, as for the results above.
        agent_action_id: action.id,
        agent_blocks: sanitizeAgentMetadataForStorage(
          { agent_blocks: [toolResultBlock] },
          toolResultNames,
        ).agent_blocks,
      } as any,
    });
  }

  // The outcome is returned only to a caller who may still review the action.
  if (!await loadReviewableAction(action.id, reviewer)) {
    return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  }

  const legacyResultBody = {
    ...execResult,
    executed_at: new Date().toISOString(),
  };

  if (!execResult.success) {
    const error = execResult.error ?? 'Action failed';
    // A retryable failure left the action pending: it can be approved again.
    if (outcome.kind === 'reopened') return approvalFailureResponse(c, reviewer, action.id, approvalRetryableBody(error, action.action));
    // A typed refusal ended the approval: answer with the failed result a replay gives.
    const refusal = wikiProposalRefusalCode(action.action, execResult.result, execResult.error);
    return approvalFailureResponse(c, reviewer, action.id, approvedButFailedBody(refusal ? WIKI_PROPOSAL_REFUSALS[refusal] : error, action.action, execResult.result));
  }

  return approvalResultResponse(c, reviewer, action, legacyResultBody);
}

agentRoutes.post('/actions/:id/reject', async (c) => {
  const body = await c.req.json().catch(() => ({} as { reason?: string }));
  const reason = typeof body?.reason === 'string' ? body.reason : undefined;
  return rejectActionAsReviewer(c, c.get('user'), c.req.param('id'), reason);
});

/** Reject an action for `user`: the web reject route and the personal MCP tool. */
export async function rejectActionAsReviewer(
  c: Context,
  user: ActionReviewer,
  actionId: string,
  reason?: string,
): Promise<Response> {
  const [action] = await db
    .select()
    .from(agentActions)
    .where(and(
      eq(agentActions.id, actionId),
      eq(agentActions.org_id, user.org_id),
      reviewableActionSql(user),
    ))
    .limit(1);

  if (!action) return notReviewableAnswer(c, user, actionId);

  if (action.approval_status === 'pending' && action.approval_tier !== 'auto') {
    await ensureFallbackActionApprovers(user, [action.id]);
  }

  // Resolver-owned MCP writes and App Run releases use the same idempotent,
  // permission-checked rejection boundary.
  if (isApprovalResolverAction(action.action)) {
    const result = await resolveRejectAction(actionId, user.id, reason);
    if (result.status === 'error') {
      const statusCode =
        result.code === 'NOT_FOUND' ? 404
        : result.code === 'FORBIDDEN' || result.code === 'NOT_REQUESTER' ? 403
        : 400;
      return c.json({ error: result.message, code: result.code }, statusCode);
    }
    if (action.approval_status === 'pending' && resolverDecidedHere('rejected', result)) {
      await recordActionApproverDecision({
        orgId: user.org_id,
        actionId,
        userId: user.id,
        decision: 'rejected',
      });
    }
    if (result.status === 'rejected') {
      await recordRejectedActionDecisionContext(action, user.id);
    }
    try {
      await maybePostApprovalConfirmation({
        orgId: user.org_id,
        actionMessageId: action.message_id,
        actorUserId: action.user_id,
        decidedByUserId: user.id,
      });
    } catch (err) {
      console.warn('[agent-routes] Failed to post approval confirmation');
    }
    await resolveAttentionBySource({
      orgId: user.org_id,
      sourceType: 'agent_action',
      sourceId: actionId,
      resolution: result.status,
      ...await resolutionActor(actionId, user, result, 'rejected'),
    });
    return c.json({ status: result.status, ...('decidedElsewhere' in result && result.decidedElsewhere ? { message: result.message } : {}) });
  }

  if (action.approval_status === 'rejected') {
    await recordRejectedActionDecisionContext(action, user.id);
    return c.json({ success: true, status: 'rejected', message: ALREADY_DISMISSED_MESSAGE });
  }
  if (action.approval_status === 'approved') {
    return c.json({ success: true, status: 'approved', message: alreadyApprovedMessage(action.approved_by_user_id, user.id, true) });
  }
  if (action.approval_status === 'expired') {
    return c.json({ error: EXPIRED_APPROVAL_MESSAGE, code: 'NOT_FOUND' }, 404);
  }
  if (action.approval_status !== 'pending') {
    return c.json({ error: NOT_WAITING_APPROVAL_MESSAGE, code: 'INVALID_STATE' }, 409);
  }

  // A bulk create and a task link keep the digests of their key and content, so the same call hears that it was rejected.
  const rejectedParams = endedModuleProposalParams(action)
    ?? (isModuleWriteActionName(action.action)
      ? sanitizeModuleActionParamsForReceipt(action.action, action.params)
      : action.action === WORKSPACE_PLAN_IMPORT_ACTION
        ? sanitizeWorkspacePlanImportParams(action.params)
        : action.action === DOCUMENT_SEND_ACTION
          ? sanitizeDocumentSendParams(action.params)
          : action.params);
  // The rejection applies only while the caller still holds the review right.
  const reviewer = await currentReviewerSql(user);
  if (!reviewer) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  const [updatedAction] = await db.transaction(async (tx) => {
    const rejected = await tx
      .update(agentActions)
      .set({
        approval_status: 'rejected',
        error: reason ?? null,
        // M7 fix round 1 (I3): a rejected document draft keeps no title or Markdown.
        ...(action.action === DOCUMENT_DRAFT_ACTION ? { params: settledDocumentDraftParamsSql() } : {}),
        ...(isModuleTaskLinkWriteAction(action.action)
          || isModuleWriteActionName(action.action)
          || isModuleRecordBulkCreateAction(action.action)
          || action.action === WORKSPACE_PLAN_IMPORT_ACTION
          || action.action === DOCUMENT_SEND_ACTION
          ? { params: rejectedParams, executed_at: new Date() }
          : {}),
      })
      .where(and(
        eq(agentActions.id, actionId),
        eq(agentActions.org_id, user.org_id),
        eq(agentActions.approval_status, 'pending'),
        reviewer,
      ))
      .returning({ id: agentActions.id });
    // M7 fix round 3 (I3): and its approval items name nothing, in this same
    // commit (a note or canvas draft's too, fix round 5).
    if (rejected.length > 0 && isDraftTextAction(action.action)) await scrubDocumentDraftItems(tx, [actionId]);
    // Owner review (e): a rejected agent comment keeps no text, in this same commit.
    if (rejected.length > 0 && action.action === COMMENT_ON_DOCUMENT_ACTION) await clearPendingCommentInTx(tx, user.org_id, actionId);
    return rejected;
  });
  if (!updatedAction) {
    const latest = await loadReviewableAction(actionId, user);
    if (!latest || latest.approval_status === 'pending') return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
    const error = latest.approval_status === 'approved' ? alreadyApprovedMessage(latest.approved_by_user_id, user.id, true)
      : latest.approval_status === 'rejected' ? ALREADY_DISMISSED_MESSAGE
      : latest.approval_status === 'expired' ? EXPIRED_APPROVAL_MESSAGE
      : NOT_WAITING_APPROVAL_MESSAGE;
    return c.json({ error, code: 'INVALID_STATE' }, 409);
  }
  await recordActionApproverDecision({
    orgId: user.org_id,
    actionId,
    userId: user.id,
    decision: 'rejected',
  });
  await recordRejectedActionDecisionContext(action, user.id);
  await resolveAttentionBySource({
    orgId: user.org_id,
    sourceType: 'agent_action',
    sourceId: actionId,
    resolution: 'rejected',
    actorUserId: user.id,
  });

  if (
    action.source === 'defty_capture'
    || isModuleTaskLinkWriteAction(action.action)
    || isModuleWriteActionName(action.action)
    || isModuleRecordBulkCreateAction(action.action)
    || action.action === WORKSPACE_PLAN_IMPORT_ACTION
    || action.action === DOCUMENT_SEND_ACTION
  ) {
    await generateReceipt({
      actionId,
      orgId: action.org_id,
      employeeId: action.agent_employee_id ?? null,
      // A person's own bulk create is signed as theirs, as on the approve path.
      proposer: hasHumanMcpBulkProvenance(action) ? 'user' : action.agent_employee_id ? 'employee' : proposerWithoutEmployee(action.source),
      proposerId: action.agent_employee_id ?? action.user_id,
      approverId: user.id,
      decision: 'rejected',
      decisionReason: reason ?? null,
      actionName: action.action,
      actionParams: rejectedParams,
      resultJson: null,
    });
  }
  if (action.source === 'defty_capture') {
    await markWorkIntentDismissedForAction({
      actionId,
      orgId: action.org_id,
      actionParams: action.params,
      dismissedBy: user.id,
      reason: reason ?? null,
    });
  }
  try {
    await maybePostApprovalConfirmation({
      orgId: user.org_id,
      actionMessageId: action.message_id,
      actorUserId: action.user_id,
      decidedByUserId: user.id,
      action: action.action,
    });
  } catch (err) {
    console.warn('[agent-routes] Failed to post approval confirmation');
  }
  return c.json({ success: true });
}

class UndoRefusal extends Error {
  constructor(readonly refused: { status: 400 | 404 | 409; code: string; message: string; agent_id?: string; task_id?: string }) {
    super(refused.message);
  }
}

/**
 * Answer for an approved action that did not complete. A typed wiki proposal
 * refusal recorded in `result` adds its code.
 */
function approvedButFailedBody(error: string, actionName: string, result?: unknown) {
  const refusal = wikiProposalRefusalCode(actionName, result, error);
  return {
    status: 'failed' as const,
    message: 'approved, but it did not complete',
    // Stored errors from before the executor sanitised them are checked too.
    error: clientSafeErrorText(error, `approval ${actionName}`),
    ...(refusal ? { code: refusal } : {}),
  };
}

/**
 * Answer for an approval whose execution failed in a way that can be retried:
 * the action is still pending, and approving it again runs it again.
 */
function approvalRetryableBody(error: string, actionName: string) {
  const noUse = sameAnswerAgain(actionName, error);
  return {
    status: 'pending' as const,
    retryable: true as const,
    message: noUse ? 'approved, but it did not complete; it is still pending, and approving it again would not change that'
      : 'approved, but it did not complete; it is still pending and can be approved again',
    ...(noUse ? { approve_again: false as const } : {}),
    error: clientSafeErrorText(error, 'approval retry'),
  };
}

agentRoutes.post('/actions/:id/undo', async (c) => {
  const user = c.get('user');
  const actionId = c.req.param('id');

  const [action] = await db
    .select()
    .from(agentActions)
    .where(and(
      eq(agentActions.id, actionId),
      eq(agentActions.org_id, user.org_id),
      visibleActionSql(user),
    ))
    .limit(1);
  // close_task / reopen_task are stored under their own names but executed
  // (and reversed) as a status change.
  const targetKind = action ? undoKindOf(action.action) : undefined;
  // Only the requester or an owner/admin who can still see the target may
  // undo; anyone else gets the same answer as for a missing action.
  if (!action || !(await canUndoAgentAction(user, { ...action, action: targetKind ?? action.action }))) {
    return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  }

  const preBeforeState = action.before_state as Record<string, any> | null;
  const preResult = action.result as Record<string, any> | null;
  const preStatusTaskId = targetKind === 'update_task_status' && isRecurrenceTerminalStatus(preBeforeState?.status)
    ? (typeof preBeforeState?.task_id === 'string' ? preBeforeState.task_id : typeof preResult?.task_id === 'string' ? preResult.task_id : null)
    : null;
  const [preRecurringTask] = preStatusTaskId
    ? await db.select({ assignee_id: tasks.assignee_id, recurrence: tasks.recurrence })
      .from(tasks)
      .where(and(eq(tasks.id, preStatusTaskId), eq(tasks.org_id, user.org_id)))
      .limit(1)
    : [];

  // The undone_at stamp, the checks, the reversal and the audit entry commit
  // together. The stamp is a conditional claim, so two undos cannot both run,
  // and it holds the action's row: the checks read that row, not the one read
  // above, and lock what they read. An undo never throws away what came after
  // the action (lib/agent-action-receipts.ts).
  let sent: (() => void) | undefined;
  const extraHold = new Set<string>();
  try {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        sent = await db.transaction(async (tx) => {
          const [claimed] = await tx
            .update(agentActions)
            .set({ undone_at: new Date() })
            .where(and(
              eq(agentActions.id, actionId),
              eq(agentActions.org_id, user.org_id),
              isNull(agentActions.undone_at),
            ))
            .returning();
          if (!claimed) throw new UndoRefusal({ status: 400, code: 'ALREADY_UNDONE', message: 'Already undone' });

          // The action may have finished since it was read, and say only now what it made.
          if (!(await canUndoAgentAction(user, { ...claimed, action: targetKind ?? claimed.action }, tx))) {
            throw new UndoRefusal({ status: 404, code: 'NOT_FOUND', message: 'Not found' });
          }

          const [employee] = claimed.agent_employee_id
            ? await tx.select({ slug: agentEmployees.slug, runtime_kind: agentEmployees.runtime_kind, is_byoa: agentEmployees.is_byoa })
              .from(agentEmployees)
              .where(and(eq(agentEmployees.id, claimed.agent_employee_id), eq(agentEmployees.org_id, user.org_id)))
            : [];
          const undoable = undoKindFor({ ...claimed, undone_at: null, employee });
          if (!undoable.ok) throw new UndoRefusal(undoable);
          const undoKind = undoable.kind;
          const beforeState = claimed.before_state as Record<string, any> | null;
          const afterState = claimed.after_state as Record<string, any> | null;
          const oldAssigneeId = undoKind === 'assign_task' && typeof beforeState?.assignee_id === 'string' && beforeState.assignee_id.length > 0
            ? beforeState.assignee_id
            : null;
          const restoredAdditionalAssigneeId = undoKind === 'assign_task' && typeof beforeState?.removed_additional_assignee_id === 'string' && beforeState.removed_additional_assignee_id.length > 0
            ? beforeState.removed_additional_assignee_id
            : null;
          const recurrenceAssigneeId = undoKind === 'update_task_status' && isRecurrenceTerminalStatus(beforeState?.status) && preRecurringTask?.recurrence
            ? preRecurringTask.assignee_id
            : null;
          const held = new Set([user.id, oldAssigneeId, restoredAdditionalAssigneeId, recurrenceAssigneeId, ...extraHold].filter((id): id is string => typeof id === 'string' && id.length > 0));
          await holdAccounts(tx, [...held]);
          const check = await checkUndo(tx, undoKind, claimed, true);
          // Asked again with everything held: this person may have been removed, got another role, or lost the task, while the undo waited.
          const [membership] = await tx.select({ role: orgMembers.role }).from(orgMembers)
            .where(and(eq(orgMembers.org_id, user.org_id), eq(orgMembers.user_id, user.id), eq(orgMembers.is_active, true))).limit(1);
          if (!membership || !(await canUndoAgentAction({ ...user, role: membership.role }, { ...claimed, action: targetKind ?? claimed.action }, tx))) {
            throw new UndoRefusal({ status: 404, code: 'NOT_FOUND', message: 'Not found' });
          }
          if (!check.ok) throw new UndoRefusal(check);
          const [targetId, ...subtaskIds] = check.ids;
          if (undoKind === 'update_task_status' && isRecurrenceTerminalStatus(beforeState?.status) && targetId) {
            const [liveTask] = await tx.select({ assignee_id: tasks.assignee_id, recurrence: tasks.recurrence })
              .from(tasks).where(and(eq(tasks.id, targetId), eq(tasks.org_id, user.org_id))).limit(1);
            if (liveTask?.recurrence && liveTask.assignee_id && !held.has(liveTask.assignee_id)) {
              throw new MissingHeldAccountError([liveTask.assignee_id]);
            }
          }
      const logUndo = (entityType: 'task' | 'message', undoneState: unknown, metadata: Record<string, unknown> = {}) => logAuditEvent({
        orgId: user.org_id,
        actorType: 'user',
        actorId: user.id,
        action: `undo_${undoKind}`,
        entityType,
        entityId: targetId,
        beforeState: afterState,
        afterState: undoneState,
        metadata: { action_id: actionId, ...metadata },
      }, tx);

      switch (undoKind) {
        case 'create_task': {
          // Subtasks this action created go with their parent.
          await tx.update(tasks).set({ is_deleted: true, updated_at: new Date() })
            .where(and(inArray(tasks.id, check.ids), eq(tasks.org_id, user.org_id)));
          await tx.insert(taskActivity).values(check.ids.map((id) => ({
            org_id: user.org_id,
            task_id: id,
            user_id: user.id,
            action: 'deleted',
          })));
          await logUndo('task', { is_deleted: true }, { deleted_subtask_ids: subtaskIds });
          return () => { for (const id of check.ids) emitOrgTaskEvent(user.org_id, 'task:deleted', { id }); };
        }

        case 'update_task_status': {
          const [back] = await tx.update(tasks).set({ status: beforeState?.status, updated_at: new Date() })
            .where(and(eq(tasks.id, targetId), eq(tasks.org_id, user.org_id))).returning();
          await tx.insert(taskActivity).values({
            org_id: user.org_id,
            task_id: targetId,
            user_id: user.id,
            action: 'status_changed',
            field: 'status',
            old_value: afterState?.status,
            new_value: beforeState?.status,
          });
          // Done again: a task that repeats by now has its next one, unless that is there already.
          const next = back && await spawnNextRecurringTaskIfNeeded({ task: back, nextStatus: back.status, actorUserId: user.id }, tx);
          await startTaskRules(tx, {
            orgId: user.org_id, actorUserId: user.id,
            changes: [{ taskId: targetId!, start: 'task.status_changed', status: beforeState?.status }],
          });
          await logUndo('task', beforeState);
          return () => {
            emitOrgTaskEvent(user.org_id, 'task:updated', { id: targetId, changed_fields: ['status'] });
            if (back && next?.nextTaskId) emitOrgTaskEvent(user.org_id, 'task:created', { id: next.nextTaskId, project_id: back.project_id });
          };
        }

        case 'assign_task': {
          const oldAssigneeId = beforeState?.assignee_id ?? null;
          const restoredAdditionalAssigneeId = typeof beforeState?.removed_additional_assignee_id === 'string' && beforeState.removed_additional_assignee_id.length > 0
            ? beforeState.removed_additional_assignee_id
            : null;
          if (oldAssigneeId) {
            const [formerActive] = await tx.select({ id: users.id }).from(users)
              .where(and(eq(users.id, oldAssigneeId), activeInOrgSql(user.org_id, users.id)))
              .limit(1);
            if (!formerActive || !(await mayAssign(oldAssigneeId, user.org_id, { visibleTo: user.id }, tx))) {
              throw new UndoRefusal({
                status: 409,
                code: 'UNDO_CONFLICT',
                message: 'The previous assignee can no longer be assigned to this task.',
              });
            }
          }
          await tx.update(tasks).set({
            assignee_id: oldAssigneeId,
            updated_at: new Date(),
            metadata: buildConditionalTaskAssignmentRevisionMetadataSql(
              oldAssigneeId,
              globalThis.crypto.randomUUID(),
            ),
          })
            .where(and(eq(tasks.id, targetId), eq(tasks.org_id, user.org_id)));
          if (oldAssigneeId) {
            await clearAdditionalAssigneeForPrimary(tx, user.org_id, targetId!, oldAssigneeId);
          }
          if (restoredAdditionalAssigneeId && restoredAdditionalAssigneeId !== oldAssigneeId) {
            const [stillActive] = await tx.select({ id: users.id }).from(users)
              .where(and(eq(users.id, restoredAdditionalAssigneeId), activeInOrgSql(user.org_id, users.id)))
              .limit(1);
            if (stillActive && await mayAssign(restoredAdditionalAssigneeId, user.org_id, { visibleTo: user.id }, tx)) {
              await tx.insert(taskAssignees)
                .values({ task_id: targetId!, user_id: restoredAdditionalAssigneeId })
                .onConflictDoNothing();
            }
          }
          await tx.insert(taskActivity).values({
            org_id: user.org_id,
            task_id: targetId,
            user_id: user.id,
            action: 'field_changed',
            field: 'assignee',
            old_value: afterState?.assignee_id ?? null,
            new_value: oldAssigneeId,
          });
          if (oldAssigneeId) {
            await startTaskRules(tx, { orgId: user.org_id, actorUserId: user.id, changes: [{ taskId: targetId!, start: 'task.assigned' }] });
          }
          await logUndo('task', beforeState);
          return () => emitOrgTaskEvent(user.org_id, 'task:updated', { id: targetId, changed_fields: ['assignee_id'] });
        }

        case 'post_message': {
          const [deleted] = await tx.update(messages).set({ is_deleted: true })
            .where(and(eq(messages.id, targetId), eq(messages.org_id, user.org_id), eq(messages.is_deleted, false)))
            .returning({ space_id: messages.space_id });
          await logUndo('message', { is_deleted: true });
          return () => {
            if (!deleted) return;
            getIO()?.to(`space:${deleted.space_id}`).emit('message:deleted', { id: targetId, space_id: deleted.space_id });
            void roomMessageDeleted({ orgId: user.org_id, spaceId: deleted.space_id, messageId: targetId! });
          };
        }
      }
        });
        break;
      } catch (err) {
        if (isMissingHeldAccountError(err) && err.accountIds.length > 0 && attempt < 4) {
          for (const id of err.accountIds) extraHold.add(id);
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    if (err instanceof UndoRefusal) {
      return c.json({ error: await undoRefusalText(user, err.refused), code: err.refused.code }, err.refused.status);
    }
    console.error('[undo] Failed to reverse action:');
    return c.json({ error: 'Failed to undo action', code: 'UNDO_FAILED' }, 500);
  }

  // Only once it is committed, to the people a normal delete or edit tells.
  try { sent?.(); } catch { console.warn('[undo] Live update failed'); }
  return c.json({ success: true });
});

agentRoutes.get('/actions', async (c) => {
  const user = c.get('user');

  // Phase 7 — LEFT JOIN action_receipts so the UI can show a "View receipt"
  // button only when there's something to show. We materialize has_receipt
  // via EXISTS rather than DISTINCT-on to keep one row per action regardless
  // of how many receipts are attached (future-proofing for re-execution).
  type Listed = { id: string; action: string; params?: unknown; user_id?: string | null };
  const { rows, answers } = await listWithContent(user, async (tx) => (await tx.execute(sql`
    SELECT agent_actions.*,
           EXISTS (SELECT 1 FROM action_receipts r WHERE r.action_id = agent_actions.id) AS has_receipt
    FROM agent_actions
    WHERE agent_actions.org_id = ${user.org_id}
      AND ${and(moduleActionCandidateSql(user.role, { userId: user.id, orgId: user.org_id }), visibleActionSql(user))}
    ORDER BY agent_actions.created_at DESC
    LIMIT 100
  `)).rows as Listed[]);
  // M7 fix round 3: a document draft's text only for the person who asked.
  // D-003 last, so it always wins: content the reader may not read is redacted.
  // Whose account it ran on and who approved it are people, not told to a guest by an id either.
  const people = isGuestRole(user.role) ? { user_id: null, approved_by_user_id: null } : {};
  return c.json(await withApprovalReviewFacts(user, rows.map((row) => ({ ...redactActionContent(documentTextParamsForViewer(row, user.id)), ...people })), answers));
});

// One action as it is now, with its facts and its receipt, to the people the
// list above shows it to. A card reads it again here when the answer to a
// press could not be read, or when somebody else was first.
agentRoutes.get('/actions/:id', async (c) => {
  const user = c.get('user');
  const [row] = await db
    .select({
      id: agentActions.id,
      message_id: agentActions.message_id,
      user_id: agentActions.user_id,
      action: agentActions.action,
      params: agentActions.params,
      result: agentActions.result,
      error: agentActions.error,
      source: agentActions.source,
      approval_tier: agentActions.approval_tier,
      approval_status: agentActions.approval_status,
      created_at: agentActions.created_at,
      executed_at: agentActions.executed_at,
      undone_at: agentActions.undone_at,
      agent_employee_id: agentActions.agent_employee_id,
      employee_name: agentEmployees.name,
      employee_slug: agentEmployees.slug,
      employee_avatar: agentEmployees.avatar_url,
      // The action keeps how its App Run stood when it was approved; the run itself says how it ended.
      run_state: appRuns.state,
      // Whether this reader made the decision that stands.
      decided_by_viewer: sql<boolean>`(${agentActions.approval_status} IN ('approved', 'rejected') AND (
        ${agentActions.approved_by_user_id} IS NOT DISTINCT FROM ${user.id}
        OR EXISTS (SELECT 1 FROM ${agentActionApprovers} mine WHERE mine.action_id = ${agentActions.id}
          AND mine.org_id = ${agentActions.org_id} AND mine.user_id = ${user.id} AND mine.decision = ${agentActions.approval_status}::text)))`,
    })
    .from(agentActions)
    .leftJoin(appRuns, and(eq(appRuns.id, agentActions.app_run_id), eq(appRuns.org_id, agentActions.org_id)))
    .leftJoin(agentEmployees, and(
      eq(agentActions.agent_employee_id, agentEmployees.id),
      eq(agentEmployees.org_id, user.org_id),
    ))
    .where(and(eq(agentActions.id, c.req.param('id')), eq(agentActions.org_id, user.org_id), visibleActionSql(user)))
    .limit(1);
  if (!row) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  const { run_state: runState, ...stored } = (await withContentVisible(user, [row]))[0]!;
  const current = runState && stored.result && typeof stored.result === 'object'
    ? { ...stored, result: { ...stored.result, run_state: runState } } : stored;
  const { user_id: _requester, error, ...shown } = redactActionContent(documentTextParamsForViewer(current, user.id));
  const authorized = await withReviewAuthority(user, [{
    ...shown, error: error ? clientSafeErrorText(error, `action ${row.action}`) : null,
  }]);
  const [answer] = await withActionReceipts(user, await withApprovalReviewFacts(user, authorized));
  return c.json(answer);
});

// Phase 7 — fetch the most-recent receipt for an action and report whether
// the HMAC still verifies. The action log UI hits this on "View receipt".
//
// 404 semantics: if the action exists but has no receipt, we return 404 —
// this is how a compliance officer expects a missing record to surface.
// 403 semantics: if the action belongs to another org, also 404-like but
// we use 403 so the UI can distinguish "hidden by ACL" from "missing".
agentRoutes.get('/actions/:id/receipt', async (c) => {
  const user = c.get('user');
  const actionId = c.req.param('id');

  const [action] = await db
    .select({ id: agentActions.id, org_id: agentActions.org_id })
    .from(agentActions)
    .where(eq(agentActions.id, actionId))
    .limit(1);

  if (!action) {
    return c.json({ error: 'action not found', code: 'NOT_FOUND' }, 404);
  }
  if (action.org_id !== user.org_id) {
    return c.json({ error: 'forbidden', code: 'FORBIDDEN' }, 403);
  }

  const [visibleAction] = await db
    .select({ id: agentActions.id })
    .from(agentActions)
    .where(and(eq(agentActions.id, actionId), visibleReceiptActionSql(user)))
    .limit(1);
  if (!visibleAction) {
    return c.json({ error: 'action not found', code: 'NOT_FOUND' }, 404);
  }
  const [receipt] = await db
    .select()
    .from(actionReceipts)
    .where(eq(actionReceipts.action_id, actionId))
    .orderBy(desc(actionReceipts.created_at))
    .limit(1);

  if (!receipt) {
    return c.json({ error: 'no receipt for action', code: 'NOT_FOUND' }, 404);
  }

  // Resolve approver + proposer display names so the viewer doesn't have
  // to probe /api/members separately. A guest is told the approver and the
  // agent only when they share a space with them (lib/people-visibility.ts).
  const told = await receiptTold(user, receiptForViewer(receipt));
  let approver_name: string | null = null;
  if (receipt.approver_id) {
    const [u] = await db
      .select({ name: users.name })
      .from(users)
      .where(eq(users.id, receipt.approver_id))
      .limit(1);
    approver_name = told.approver ? u?.name ?? null : 'A collaborator';
  }
  let proposer_name: string | null = null;
  if (receipt.employee_id) {
    const [e] = await db
      .select({ name: agentEmployees.name })
      .from(agentEmployees)
      .where(eq(agentEmployees.id, receipt.employee_id))
      .limit(1);
    proposer_name = told.proposer ? e?.name ?? null : 'Connected agent';
  }

  const { verifyReceipt } = await import('../lib/receipts.js');
  const verified = await verifyReceipt(receipt);

  return c.json({
    // The receipt carries the action's params and result: the same rule.
    // M7 fix round 5: a draft tool's receipt names the document and sizes,
    // whenever it was signed (verified above from the stored row). D-003's
    // redaction applies last, so it always wins.
    receipt: redactReceiptContent({
      ...told.receipt,
      approver_name,
      proposer_name,
    }, (await contentVisibleActionIds(user, [actionId])).has(actionId)),
    verified,
  });
});

// ── Trust level settings ──

agentRoutes.get('/settings', async (c) => {
  const user = c.get('user');
  const [org] = await db
    .select({ trust_level: orgs.trust_level })
    .from(orgs)
    .where(eq(orgs.id, user.org_id))
    .limit(1);
  return c.json({ trust_level: org?.trust_level || 'conservative' });
});

const trustSettingsSchema = z.object({
  trust_level: z.enum(['conservative', 'standard', 'autonomous']),
}).strict();

// The org trust level governs only Defty's approved plans that no agent
// employee owns (lib/agent-plans.ts executePlan: whether a step later steps
// depend on runs without its own approval) and the background recovery run
// for a failed plan step (agent-runner.ts background mode). Agent employees
// use their own trust level, and Defty's interactive chat turns propose
// writes for approval regardless of it. Changing it is an org-admin decision.
agentRoutes.patch('/settings', async (c) => {
  const user = c.get('user');

  // Authorize from current active membership, not the session's role claim.
  const [membership] = await db
    .select({ role: orgMembers.role })
    .from(orgMembers)
    .where(and(
      eq(orgMembers.org_id, user.org_id),
      eq(orgMembers.user_id, user.id),
      eq(orgMembers.is_active, true),
    ))
    .limit(1);
  if (!membership || (membership.role !== 'owner' && membership.role !== 'admin')) {
    return c.json({ error: 'Only workspace owners and admins can change the trust level', code: 'FORBIDDEN' }, 403);
  }

  const raw = await c.req.json().catch(() => null);
  const parsed = trustSettingsSchema.safeParse(raw);
  if (!parsed.success) {
    return c.json({ error: 'Invalid trust level', code: 'VALIDATION_ERROR' }, 400);
  }
  const { trust_level } = parsed.data;

  await db
    .update(orgs)
    .set({ trust_level })
    .where(eq(orgs.id, user.org_id));

  return c.json({ success: true, trust_level });
});

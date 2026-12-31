import { isConversationMessageSql } from '../../lib/thread-turns.js';
import { logId } from '../../lib/log-metadata.js';
import { hangReplyForTestSwitch } from '../../lib/test-failure-switches.js';
import { projectAgentReadDiagnostics } from '../../lib/agent-read-diagnostics.js';
// Handler: process @agent/@deft mentions in chat and generate AI replies in-thread
import type { JobData } from '../types.js';
import { db } from '../../lib/db.js';
import { agentActions, jobQueue, messages, users, spaces, spaceMembers, orgMembers, projects, tasks, wikiPages } from '@deft/db/schema';
import { getApprovalTier } from '../../lib/agent-approval.js';
import { APPROVAL_BY_NOBODY_COPY, DOCUMENT_CHANGED_COPY, nobodyApprovesCopy, normalizeApprovalSurfaceCopy, REST_BY_NOBODY_COPY, withoutProposalClaims } from '../../lib/agent-approval-copy.js';
import { ownerOrAdminReviewsFrom } from '../../lib/pending-approval-audience.js';
import { refusedWritesNote, sameTarget, withStepsNote } from '../../lib/agent-refused-writes.js';
import { eq, and, desc, sql, ne, inArray, or } from 'drizzle-orm';
import { messageAuthorForAgents } from '../../lib/message-author-for-agents.js';
import { getIO } from '../../socket.js';
import { runAgentQuery } from '../../lib/agent-runner.js';
import {
  audienceIsWider, deftyConversationAudience, projectVisibleToAudience, projectVisibleToAudienceSql, roomReadableByAudience, roomReadableByAudienceSql, roomReadableBySql, sharedAudience, taskVisibleToAudienceSql, tasksVisibleToAudience,
  withLeftOutLine, type DeftyAudience,
} from '../../lib/defty-audience.js';
import { buildModuleReadActor } from '../../lib/agent-context.js';
import {
  authorizedDurableAgentResult,
  durableAgentResultInMessageMetadata,
  durableAgentResultWorkerHistory,
} from '../../lib/agent-tool-history.js';
import { isReadOnlyAgentRequest } from '../../lib/agent-request-policy.js';
import { ensureDeftyMembership, DEFTY_NAME } from '../../lib/ensure-defty-membership.js';
import { calendarDayInZone, resolveViewerTimezone } from '../../lib/task-dates.js';
import { getActiveOrgMembership } from '../../lib/org-membership.js';
import { claimsDraft, withPlanNote } from '../../lib/agent-plan-in-words.js';
import { straightApostrophes, toPlainText, truncatePlainText } from '../../lib/plain-text.js';
import { authorizeNativeActionTarget } from '../../lib/agent-action-visibility.js';
import { meansThisRoom, normalizeSpaceTargetName, resolveSpaceTarget } from '../../lib/resolve-space-target.js';
import { PERSONAL_AGENT_REFUSAL } from '../../lib/agent-management.js';
import { resolveAssigneeWithMatches } from '../../lib/resolve-assignee.js';
import { asksWhichProject, isNoProjectAnswer, noProjectForTask, PROJECT_NOT_MATCHED, resolveProjectTarget, severalProjects } from '../../lib/resolve-project-target.js';
import {
  compileDeftyActionDraft,
  pendingEditLinkCondition,
  ensureModuleWriteIdempotencyKeys,
  formatDeftyApprovalReply,
  hasUnrequestedWikiPlaceholder,
  persistAgentReplyWithActions,
  reconcileProposalTextBlocks,
  validateRegisteredProposalAction,
} from '../../lib/agent-action-proposals.js';
import { prepareCreateTaskRecordLink } from '../../lib/agent-actions.js';
import { getMessageAttachmentContext } from '../../lib/agent-message-attachments.js';
import { compileMessageModuleCsvImport } from '../../lib/module-csv-import.js';
import { compileMessageWorkspacePlanImport } from '../../lib/workspace-plan-import.js';
import { beforeDeftyMessage } from '../../lib/defty-message-order.js';
import { buildRoomContextPackWithSources } from '../../lib/defty-room-context.js';
import { EXPIRED_QUESTION, JobTimeoutError, RetryLaterJobError } from '../../lib/queues.js';
import { loadPendingDeftyDraft, pendingDeftyDraftContext, type PendingDeftyDraft } from '../../lib/defty-pending-action.js';
import { emitMessageToSpaceViewers, projectAgentMessageMetadata, projectMessagesForViewer } from '../../lib/agent-message-run-details.js';
import { NOTE_TO_WIKI_REFUSAL, promotableNoteDocument } from '../../lib/legacy-notes.js';
import { NOTE_TO_WIKI_TITLE_PARAM } from '../../lib/document-draft-params.js';
import { visibleTaskCondition, visibleTaskSql } from '../../lib/task-visibility.js';
import { resolveVisibleWikiSlugs, visibleWikiPageCondition, writableWikiPageCondition } from '../../lib/wiki-visibility.js';
import { assertDeliveryOwnedBeforeCommit, claimDeftyReplySlot, DeftyDeliveryLostError, findExistingDeftyReply, isDatabaseWaitTimeout, throwIfDeliveryLost, type DeftyReplyDelivery } from '../../lib/defty-reply-guard.js';
import {
  AUDIENCE_CHANGED_REPLY, DocumentAudienceChangedError, documentsNoLongerShown, enqueueWithheldDocumentNotice, PARTLY_DONE_LINE, type WithheldRef,
} from '../../lib/document-audience.js';
import {
  chatEditsOfTrigger, CREATE_DOCUMENT_ACTION, directDocumentEditRefs, DOCUMENT_EDIT_ACTION, documentEditActionParams, EDIT_REFUSAL_COPY, WRITE_SHEET_CELLS_ACTION,
} from '../../lib/agent-document-write-tools.js';
import { documentRoleFor, driveRoleFor, roleAtLeast } from '../../lib/document-access.js';
import { COMMENT_ON_DOCUMENT_ACTION } from '../../lib/document-comments.js';
import { syncApprovalToAttention } from '../../lib/attention.js';
import { loadActionReviewers } from '../../lib/agent-action-requester.js';
import { isGuestMember } from '../../lib/guest-org-memory.js';
import { openWebSearch, webSearchForStorage } from '../../lib/web-search.js';

export async function withAgentWorkingSignal<T>(input: {
  spaceId: string; threadId: string | null; agentUserId: string;
  io?: { to(room: string): { emit(event: string, payload: unknown): unknown } } | null;
}, process: () => Promise<T>): Promise<T> {
  const io = input.io === undefined ? getIO() : input.io;
  const emit = (state: 'started' | 'finished') => io?.to(`space:${input.spaceId}`).emit('agent:working', {
    space_id: input.spaceId, thread_id: input.threadId, agent_user_id: input.agentUserId,
    agent_name: 'Defty', state, label: state === 'started' ? 'Reading the conversation…' : '',
  });
  emit('started');
  try { return await process(); } finally { emit('finished'); }
}

export function deftyReplyForProviderError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/(?:API key not configured|no usable reasoning provider|no.*provider.*configured)/i.test(message)) {
    return 'AI is not configured for this workspace. Ask a workspace admin to configure a provider in Settings → AI.';
  }
  return 'I could not complete this lookup. Please retry. This failure does not mean the requested records are missing.';
}

type AgentReplyDependencies = {
  runQuery?: typeof runAgentQuery;
  compileDraft?: typeof compileDeftyActionDraft;
  io?: Parameters<typeof withAgentWorkingSignal>[0]['io'];
};


function stripMentionSyntax(content: string): string {
  return toPlainText(content)
    .replace(/<@[a-zA-Z0-9_-]+(?:\|[^>]+)?>/g, '')
    .replace(/(^|[^\p{L}\p{M}\p{N}_])@(agent|defty|deft)\b/giu, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

const DOCUMENT_NOUN = String.raw`(?:documents?|docs?|spreadsheets?|sheets?|paragraphs?|sections?|parts?|chapters?|headings?|cells?|rows?|columns?|tables?)`;
const NAMES_DOCUMENT = new RegExp(String.raw`\b${DOCUMENT_NOUN}\b`, 'i');
const INTO_DOCUMENT = new RegExp(String.raw`\b(?:in|into|to|of|from|on)\s+(?:(?:the|this|that|my|our|your)\s+(?:[\w-]+\s+){0,2}?)?${DOCUMENT_NOUN}\b`, 'i');
const NEW_DOCUMENT = /\b(?:create|make|start|draft|write|add|open|need|want)\s+(?:me\s+)?(?:an?|another|new)\s+(?:[\w-]+\s+){0,2}?(?:documents?|docs?|spreadsheets?|sheets?)\b/i;
const SENDS_OR_ASSIGNS = /\b(?:post|send|share|remind|assign|invite|notify|comment|tell\s+(?!me\b)\w+)\b/i;
const OTHER_OBJECT = /\b(?:tasks?|todos?|tickets?|messages?|announcements?|channels?|rooms?|spaces?|reminders?|wiki|notes?|decisions?|events?|meetings?|labels?|records?|contacts?|[A-Z][A-Z0-9]{1,11}-\d+)\b/i;

/** Whether a request names a document to change, and no part of it asks for anything else to be made, sent or changed. */
export function asksOnlyToChangeDocument(content: string): boolean {
  const plain = stripMentionSyntax(content.replace(/\n+/g, '. '));
  return NAMES_DOCUMENT.test(plain) && !plain.split(/[,.;:!?]+|\b(?:and|then)\b/i).some((part) =>
    SENDS_OR_ASSIGNS.test(part) || NEW_DOCUMENT.test(part) || (OTHER_OBJECT.test(part) && !INTO_DOCUMENT.test(part)));
}

/** "Who works on this task?", "Can you tell me who has the task for the launch?" */
const WHO_QUESTION = /^(?:(?:hey|hi|please|so|and)[, ]+)*(?:(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?)?tell\s+me\s+|do\s+you\s+know\s+)?who(?:m|se|'s)?\b/i;
const WRITE_VERBS = 'create|add|make|open|track|write|save|record|capture|post|send|put|share|update|edit|change|set|mark|move|close|reopen|assign|comment|label|link|unlink|remove|promote|convert';
const LATER_WRITE = new RegExp(`(?:\\band\\b|\\bthen\\b|[,.;!?])\\s*(?:(?:please|then|also)\\s+)*(?:${WRITE_VERBS})\\b`, 'i');

export function hasExplicitCreateTaskIntent(content: string): boolean {
  const plain = stripMentionSyntax(content);
  // Questions about a task are reads even when they contain "task ... for me".
  // An explicit later create clause still wins for a mixed request.
  const laterCreate = /(?:\band\b|\bthen\b|[.;!?])\s*(?:please\s+)?(?:create|add|make|open|track)\b.{0,80}\b(?:task|todo|ticket)\b/i.test(plain);
  const readRequest = /^(?:(?:can|could|would|will)\s+you\s+|please\s+|for me[, ]+)*(?:summari[sz]e|show|explain|what\s+is|list|find|tell\s+me\s+about|read|describe|give\s+me|look\s+up)\b/i.test(plain)
    || WHO_QUESTION.test(straightApostrophes(plain));
  if (readRequest && !laterCreate) return false;
  const positive =
    /\b(?:create|add|make|open|track)\b.{0,80}\b(?:task|todo|ticket)\b/i.test(plain) ||
    /\b(?:task|todo|ticket)\b.{0,40}\b(?:needs? to|should|for)\b/i.test(plain);
  if (!positive) return false;

  return !/\b(?:do\s+not|don't|dont|never|without|avoid|no\s+need\s+to)\s+(?:\S+\s+){0,6}?(?:create|creating|make|making|add|adding|open|opening|track|tracking)\s+(?:\S+\s+){0,6}?(?:task|todo|ticket)s?\b/i.test(straightApostrophes(plain));
}

const READ_QUESTION_LEAD = /^(?:(?:hey|hi|please|so|and)[, ]+)*(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?)?(?:what|which|when|where|why|how|did|has|have|is|are|show|list|find|give\s+me|summari[sz]e|explain)\b/i;

function stripAdjectivalAndNominalWriteVerbs(plain: string): string {
  return plain
    .replace(/\bopen\s+(?:tasks?|todos?|tickets?|subtasks?|items?|issues?|bugs?|prs?|threads?|comments?|decisions?|dependencies|work|requests?|reminders?|notes?|questions?)\b/gi, ' ')
    .replace(/\bhow\s+close\b/gi, ' ')
    .replace(/\b(?:on|off)\s+track\b/gi, ' ')
    .replace(/\btrack\s+record\b/gi, ' ')
    .replace(/\b(?:the|a|an|this|that|these|those|my|our|your|their|its|any|no|latest|last|recent|weekly|daily|morning|quick|short|status|new|old|other|every|each)\s+(?:updates?|links?|labels?|comments?|records?|posts?|changes?)\b/gi, ' ');
}

export function hasExplicitRegisteredWriteIntent(content: string): boolean {
  const plain = stripMentionSyntax(content);
  if (isReadOnlyAgentRequest(plain)) return false;
  const normalized = straightApostrophes(plain);
  // Asking who/what/which/etc. changes nothing, unless a later clause asks for a change.
  if ((WHO_QUESTION.test(normalized) || READ_QUESTION_LEAD.test(normalized)) && !LATER_WRITE.test(normalized)) return false;
  const verbText = stripAdjectivalAndNominalWriteVerbs(normalized);
  const asksForChange = new RegExp(`\\b(?:${WRITE_VERBS})\\b`, 'i').test(verbText);
  const namesWorkspaceObject =
    /\b(?:tasks?|todos?|tickets?|subtasks?|messages?|announcements?|channels?|spaces?|wiki|pages?|knowledge|facts?|decisions?|resources?|notes?|documents?|files?|reports?|spreadsheets?|csv|canvas|reminders?|status|assignees?|priorities|due dates?|labels?|dependencies|thread replies)\b/i.test(plain) ||
    /\b[A-Z][A-Z0-9]{1,11}-\d+\b/.test(plain) ||
    /\b(?:post|send|put|share)\b.{0,80}(?:#|\bchannel\s+|\bspace\s+)[a-z0-9]/i.test(plain);
  if (!asksForChange || !namesWorkspaceObject) return false;

  if (/\b(?:do\s+not|don't|dont|never)\s+(?:create|queue|post|send|write|save|record|update|edit|change|mark|move|close|assign)(?:\s+or\s+(?:create|queue|post|send|write|update))?\s+(?:any\s+)?(?:tasks?|actions?|changes?|messages?|posts?|pages?|notes?|documents?|files?|reports?|spreadsheets?|reminders?)\b/i.test(normalized)) {
    return false;
  }

  return !/\b(?:do\s+not|don't|dont|never|without|avoid|no\s+need\s+to)\s+(?:\S+\s+){0,6}?(?:create|add|make|write|save|record|capture|post|send|update|edit|change|set|mark|move|close|reopen|assign|link|remove)\b/i.test(normalized);
}

export function shouldCompileRuntimeWikiSuggestion(
  content: string,
  executedActions: Array<{ action?: unknown }>,
): boolean {
  const asksForEdit = /\b(?:update|edit|revise|correct|append|add)\b/i.test(stripMentionSyntax(content));
  return asksForEdit && executedActions.some((action) => action.action === 'wiki_suggest_update');
}

export function hasAppBindingInvokeAttempt(
  actions: Array<{ action?: unknown }> | null | undefined,
): boolean {
  return (actions ?? []).some((action) => action?.action === 'app_binding_invoke');
}

/** The runner keeps these as reads (agent-runner.ts), though each leaves something behind. */
const DONE_THOUGH_KEPT_AS_READ: ReadonlySet<string> = new Set(['app_binding_invoke', 'wiki_suggest_update', 'remember']);

/**
 * A write the runner settled itself: an App binding call, or a document edit
 * (M7: applied under the chat exception, queued as a suggestion, or refused).
 * No compiler recovery or deterministic fallback proposes another write for it.
 */
export function hasRunnerSettledWrite(
  actions: Array<{ action?: unknown }> | null | undefined,
): boolean {
  return hasAppBindingInvokeAttempt(actions) || (actions ?? []).some((action) => action?.action === DOCUMENT_EDIT_ACTION);
}

export function shouldRecoverWithActionCompiler({
  readOnlyRequest,
  wantsDiscussionTask,
  hasWriteIntent,
  runnerPendingActions,
  runnerExecutedActions,
}: {
  readOnlyRequest: boolean;
  wantsDiscussionTask: boolean;
  hasWriteIntent: boolean;
  runnerPendingActions: Array<{ action?: unknown }>;
  runnerExecutedActions: Array<{ action?: unknown }>;
}): boolean {
  return !readOnlyRequest
    && !wantsDiscussionTask
    && hasWriteIntent
    && runnerPendingActions.length === 0
    && !hasRunnerSettledWrite([...runnerPendingActions, ...runnerExecutedActions]);
}

export function shouldAttemptActionCompiler({
  attempted,
  readOnlyRequest,
  wantsDiscussionTask,
  hasWriteIntent,
  runnerPendingActions,
  runnerExecutedActions,
}: {
  attempted: boolean;
  readOnlyRequest: boolean;
  wantsDiscussionTask: boolean;
  hasWriteIntent: boolean;
  runnerPendingActions: Array<{ action?: unknown }>;
  runnerExecutedActions: Array<{ action?: unknown }>;
}): boolean {
  return !attempted && shouldRecoverWithActionCompiler({
    readOnlyRequest,
    wantsDiscussionTask,
    hasWriteIntent,
    runnerPendingActions,
    runnerExecutedActions,
  });
}

export function selectGroundedOrFallbackActions({
  readOnlyRequest,
  runnerPendingActions,
  runnerExecutedActions,
  fallbackActions,
}: {
  readOnlyRequest: boolean;
  runnerPendingActions: any[];
  runnerExecutedActions: Array<{ action?: unknown }>;
  fallbackActions: any[];
}): any[] {
  if (readOnlyRequest) return [];
  if (runnerPendingActions.length > 0) return runnerPendingActions;
  if (hasRunnerSettledWrite(runnerExecutedActions)) return [];
  return fallbackActions;
}

export async function runAgentQueryThenRecover<TQueryResult, TCompiledAction>(
  runQuery: () => Promise<TQueryResult>,
  shouldRecover: (result: TQueryResult) => boolean,
  compileRecovery: (result: TQueryResult) => Promise<TCompiledAction | null>,
): Promise<{ result: TQueryResult; compiledActionDraft: TCompiledAction | null }> {
  const result = await runQuery();
  return {
    result,
    compiledActionDraft: shouldRecover(result) ? await compileRecovery(result) : null,
  };
}

export function mergeWikiUpdateContent(
  existingContent: string,
  requestedContent: string,
  operation: unknown,
): string {
  const existing = existingContent.trim();
  const requested = requestedContent.trim();
  if (operation !== 'append' || !existing || !requested) return requested || existing;
  if (requested.startsWith(existing)) return requested;
  if (existing.toLowerCase().includes(requested.toLowerCase())) return existing;
  return `${existing}\n\n${requested}`;
}

function titleCaseTaskFragment(value: string): string {
  const cleaned = value
    .replace(/\b(?:a|an|the)\s+/i, '')
    .replace(/\b(?:needs?|should|has)\s+to\s+(?:go\s+out\s+to\s+)?/i, '')
    .replace(/\b(?:please|pls)\b/gi, '')
    .replace(/\s+[-:]\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned
    .split(/\s+/)
    .map((word) => {
      if (/^[A-Z0-9-]{2,}$/.test(word)) return word;
      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(' ');
}

function inferTaskTitle(content: string): string | null {
  const plain = stripMentionSyntax(content);
  const quoted = plain.match(/\b(?:task|todo|ticket)\s+(?:titled|called|named)\s+"([^"]+)"/i)?.[1]
    ?? plain.match(/\b(?:task|todo|ticket)\s+(?:titled|called|named)\s+'([^']+)'/i)?.[1]
    ?? plain.match(/\bname\s+(?:it|this|the\s+(?:task|todo|ticket))\s+"([^"]+)"/i)?.[1]
    ?? plain.match(/\bname\s+(?:it|this|the\s+(?:task|todo|ticket))\s+'([^']+)'/i)?.[1];
  if (quoted?.trim()) return truncatePlainText(quoted.trim(), 80);

  const subject =
    plain.match(/\bname\s+(?:it|this|the\s+(?:task|todo|ticket))\s+(.+?)(?:\s+(?:and|assign|assigned|due|with|by|for)\b|[.;\n]|$)/i)?.[1] ??
    plain.match(/\b(?:task|todo|ticket)\s+(?:for|about|to)\s+(.+?)(?:\s+(?:assigned?|assign|due|with|by|for)\b|[.;\n]|$)/i)?.[1] ??
    plain.match(/\b(?:create|add|make|open|track)\b.{0,30}\b(?:task|todo|ticket)(?:\s+draft)?\s+(?:from|for|about|to)\s+(.+?)(?:\s+(?:assigned?|assign|due|with|by|for)\b|[.;\n]|$)/i)?.[1] ??
    plain.match(/\b(?:create|add|make|open|track)\b.{0,30}\b(?:task|todo|ticket)\b(?:\s+with\s+[^.]+)?[.;]\s*(.+?)(?:\s+(?:assigned?|assign|due|with|by|for)\b|[.;\n]|$)/i)?.[1] ??
    plain.match(/\b(?:a|an|the)\s+(.+?)\s+(?:needs?|should|has)\s+to\s+(?:go\s+out\s+to\s+)?(.+?)(?:\s+(?:assigned?|assign|due|with|by)\b|[.;\n]|$)/i)?.slice(1).filter(Boolean).join(' to ');

  const title = titleCaseTaskFragment(subject ?? '');
  return title ? truncatePlainText(title, 80) : null;
}

function inferAssigneeName(content: string): string | undefined {
  const plain = stripMentionSyntax(content);
  const match =
    plain.match(/\bassign(?:\s+it)?\s+to\s+([^.;\n]+?)(?:\s+(?:and|with|for|by|due)\b|[.;\n]|$)/i)?.[1] ??
    plain.match(/\bassign\s+((?!(?:and|with|for|by|due)\b)[\p{L}][\p{L}.'-]*(?:\s+(?!(?:and|with|for|by|due)\b)[\p{L}][\p{L}.'-]*)?)(?=\s+(?:and|with|for|by|due)\b|[.;\n]|$)/iu)?.[1] ??
    plain.match(/\bassigned\s+to\s+([^.;\n]+?)(?:\s+(?:and|with|for|by|due)\b|[.;\n]|$)/i)?.[1] ??
    plain.match(/\b(?:next\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|tomorrow|today|\d{4}-\d{2}-\d{2})\s+to\s+([^.;\n]+?)(?:\s+(?:and|with|for|by|due)\b|[.;\n]|$)/i)?.[1] ??
    plain.match(/\bfor\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)(?:\s+(?:by|due|to|with)\b|[.;\n]|$)/)?.[1];
  return match?.trim();
}

/** The next `weekday` after `today` (YYYY-MM-DD). */
function nextWeekdayIso(today: string, weekday: number): string {
  const date = new Date(today);
  const current = date.getUTCDay();
  let delta = (weekday - current + 7) % 7;
  if (delta === 0) delta = 7;
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

/** The day a request names, where the person who asked is (`timezone`). */
function inferDueDate(content: string, timezone = 'UTC', now = new Date()): string | undefined {
  const plain = stripMentionSyntax(content);
  const iso = plain.match(/\b(\d{4}-\d{2}-\d{2})\b/)?.[1];
  if (iso) return iso;
  if (/\btoday\b/i.test(plain)) return calendarDayInZone(timezone, 0, now);
  if (/\btomorrow\b/i.test(plain)) return calendarDayInZone(timezone, 1, now);
  const today = calendarDayInZone(timezone, 0, now);
  if (/\bnext\s+monday\b/i.test(plain)) return nextWeekdayIso(today, 1);
  if (/\bnext\s+tuesday\b/i.test(plain)) return nextWeekdayIso(today, 2);
  if (/\bnext\s+wednesday\b/i.test(plain)) return nextWeekdayIso(today, 3);
  if (/\bnext\s+thursday\b/i.test(plain)) return nextWeekdayIso(today, 4);
  if (/\bnext\s+friday\b/i.test(plain)) return nextWeekdayIso(today, 5);
  if (/\bnext\s+saturday\b/i.test(plain)) return nextWeekdayIso(today, 6);
  if (/\bnext\s+sunday\b/i.test(plain)) return nextWeekdayIso(today, 0);
  return undefined;
}

function isExactProjectNameMatch(canonicalName: string, requestedName: string): boolean {
  const canonical = canonicalName.trim().normalize('NFKC').replace(/\s+/g, ' ').toLowerCase();
  const requested = requestedName.trim().normalize('NFKC').replace(/\s+/g, ' ').toLowerCase();
  return Boolean(canonical) && canonical === requested;
}

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/**
 * R guard (c): an edit links `existing_action_id` (the suggestion its call
 * already made) only when that action is this request's own: pending, in this
 * workspace, the asker's, made in this conversation for this triggering
 * message (the claim row records both; a linked action carries its reply's
 * message instead, so it is never linked twice), by the same agent, and the
 * same kind of action on the same document.
 */
async function pendingEditLinkIsOwn(
  orgId: string,
  userId: string,
  conversationId: string,
  requestMessageId: string | null,
  action: { action?: unknown; existing_action_id?: unknown; agent_employee_id?: unknown },
  documentId: string,
): Promise<boolean> {
  const id = action.existing_action_id;
  if (typeof id !== 'string' || !id || !requestMessageId || !documentId) return false;
  const [row] = await db.select({ id: agentActions.id }).from(agentActions).where(and(
    eq(agentActions.id, id),
    eq(agentActions.org_id, orgId),
    eq(agentActions.user_id, userId),
    eq(agentActions.approval_status, 'pending'),
    eq(agentActions.conversation_id, conversationId),
    eq(agentActions.action, String(action.action ?? '')),
    pendingEditLinkCondition(requestMessageId, documentId, action.agent_employee_id),
  )).limit(1);
  return Boolean(row);
}

export async function resolvePendingActionTargets(
  orgId: string,
  userId: string,
  sourceSpaceId: string,
  actions: any[],
  userRequest = '',
  /** The source conversation's readers (defty-audience.ts). */
  audience?: DeftyAudience | null,
  /**
   * The request this run answers: its triggering message, which an edit's
   * claim row records (agent-document-write-tools.ts claimEditRequest). An
   * edit that links an existing action is kept only when that action is this
   * request's own (pendingEditLinkIsOwn); without it, none is.
   * `documentWarnings` gets those of the warnings that are about a change to a document.
   */
  run?: { requestMessageId: string; documentWarnings?: string[] } | null,
): Promise<{ actions: any[]; warnings: string[] }> {
  const resolvedActions: any[] = [];
  const warnings: string[] = [];

  for (let action of actions) {
    if (!isRecord(action?.params)) {
      resolvedActions.push(action);
      continue;
    }

    if (action.action === 'create_task') {
      const params = action.params;
      let projectName = typeof params.project_name === 'string' ? params.project_name.trim() : '';
      if (!projectName) {
        projectName = extractExplicitProjectName(
          [params.title, params.description].filter(Boolean).join('\n'),
        ) ?? '';
      }

      const heldAudience = sharedAudience(audience);
      const projectResolution = await resolveProjectTarget(orgId, {
        projectName,
        sourceSpaceId: sourceSpaceId,
        requesterId: userId,
      });
      if (projectResolution.status !== 'resolved') {
        warnings.push(heldAudience && projectResolution.status === 'ambiguous'
          ? await ambiguousProjectWarningForAudience(orgId, userId, sourceSpaceId, projectName, heldAudience)
          : projectResolution.message);
        continue;
      }
      const project = projectResolution.project;
      // A project not every reader can see is named on the card only when the
      // asker named it exactly (preserving all scripts/punctuation): an omitted
      // or partial name never completes to it.
      if (heldAudience
        && (!projectName || !isExactProjectNameMatch(project.name, projectName))
        && !(await projectVisibleToAudience(heldAudience, project.id))) {
        warnings.push(projectName
          ? PROJECT_NOT_MATCHED
          : 'Which project should this task belong to?');
        continue;
      }

      if (typeof params.assignee_name === 'string' && params.assignee_name.trim()) {
        // Asked by a guest, only people who share a space with them are matched or named.
        const resolvedAssignee = await resolveAssigneeWithMatches(params.assignee_name.trim(), orgId, { visibleTo: userId });
        if (!resolvedAssignee.ok) {
          if (resolvedAssignee.refusal) {
            // Other readers of the conversation may not know its owner.
            warnings.push(heldAudience ? PERSONAL_AGENT_REFUSAL : resolvedAssignee.refusal);
          } else if (resolvedAssignee.ambiguous) {
            warnings.push(`I need the exact assignee. "${params.assignee_name}" matches: ${resolvedAssignee.matches.map((m) => m.name).join(', ')}.`);
          } else {
            warnings.push(`I could not find a workspace member named "${params.assignee_name}".`);
          }
          continue;
        }
      }

      // A task for an app record is linked to it by the same approval; a record
      // this person cannot link to drops the proposal with a warning.
      try {
        await prepareCreateTaskRecordLink('create_task', params, orgId, userId);
      } catch {
        warnings.push('I could not link that task to the app record: it was not found, or you cannot link tasks to it.');
        continue;
      }

      resolvedActions.push({
        ...action,
        params: {
          ...params,
          project_name: project.name,
          resolved_project_id: project.id,
        },
      });
      continue;
    }

    if (action.action === 'update_task_status') {
      const taskIdentifier = typeof action.params.task_identifier === 'string'
        ? action.params.task_identifier.trim()
        : '';
      const newStatus = typeof action.params.new_status === 'string'
        ? action.params.new_status.trim()
        : '';
      if (!taskIdentifier) {
        warnings.push('I need the exact task id before I can create the status-update approval card.');
        continue;
      }
      if (!['backlog', 'todo', 'in_progress', 'in_review', 'done', 'cancelled'].includes(newStatus)) {
        warnings.push(`I need a valid target status for ${taskIdentifier}: backlog, todo, in_progress, in_review, done, or cancelled.`);
        continue;
      }

      let resolvedTaskId = '';
      const shorthand = taskIdentifier.match(/^([A-Z]+)-(\d+)$/i);
      if (shorthand) {
        const [project] = await db
          .select({ id: projects.id })
          .from(projects)
          .where(and(eq(projects.org_id, orgId), eq(projects.prefix, shorthand[1]!.toUpperCase())))
          .limit(1);
        if (project) {
          const [foundTask] = await db
            .select({ id: tasks.id })
            .from(tasks)
            .where(and(
              eq(tasks.org_id, orgId),
              eq(tasks.project_id, project.id),
              eq(tasks.number, Number.parseInt(shorthand[2]!, 10)),
              // A task hidden from the requester answers like an unknown one (task-visibility.ts).
              visibleTaskSql(userId),
            ))
            .limit(1);
          resolvedTaskId = foundTask?.id ?? '';
        }
      } else {
        const [foundTask] = await db
          .select({ id: tasks.id })
          .from(tasks)
          .where(and(eq(tasks.org_id, orgId), eq(tasks.id, taskIdentifier), visibleTaskSql(userId)))
          .limit(1);
        resolvedTaskId = foundTask?.id ?? '';
      }

      if (!resolvedTaskId) {
        warnings.push(`I could not find task "${taskIdentifier}" in this workspace.`);
        continue;
      }

      resolvedActions.push({
        ...action,
        params: {
          ...action.params,
          task_identifier: shorthand ? taskIdentifier.toUpperCase() : taskIdentifier,
          resolved_task_id: resolvedTaskId,
        },
      });
      continue;
    }

    if (action.action === 'post_message') {
      const heldAudience = sharedAudience(audience);
      if (!action.params.space_id && !action.params.resolved_space_id && meansThisRoom(action.params.space_name)) {
        const { space_name: _here, ...rest } = action.params;
        action = { ...action, params: { ...rest, space_id: sourceSpaceId } };
      }
      // In a shared conversation the candidates are rooms the asker can read,
      // and a warning names only the rooms every reader there can read.
      const resolution = await resolveSpaceTarget(orgId, {
        spaceId: action.params.space_id ?? action.params.resolved_space_id,
        spaceName: action.params.space_name,
      }, heldAudience ? roomReadableBySql(userId, spaces.id, spaces.org_id) : undefined);

      if (resolution.status !== 'resolved') {
        warnings.push(heldAudience && resolution.status === 'ambiguous'
          ? await ambiguousSpaceWarningForAudience(heldAudience, resolution.requestedName ?? null, resolution.matches)
          : resolution.message);
        continue;
      }
      // A room not every reader can read is named on the card only when the
      // asker named it exactly: a partial name never completes to it.
      if (heldAudience && !action.params.space_id && !action.params.resolved_space_id
        && normalizeSpaceTargetName(resolution.space.name) !== normalizeSpaceTargetName(action.params.space_name)
        && !(await roomReadableByAudience(heldAudience, resolution.space.id))) {
        warnings.push(`Space "${String(action.params.space_name ?? '').trim().replace(/^#/, '')}" was not found. Use the room's full name, or choose an existing channel before approving.`);
        continue;
      }

      const requestedName = typeof action.params.space_name === 'string'
        ? action.params.space_name.trim().replace(/^#/, '')
        : null;
      resolvedActions.push({
        ...action,
        params: {
          ...action.params,
          space_id: resolution.space.id,
          space_name: resolution.space.name,
          requested_space_name: requestedName && requestedName !== resolution.space.name
            ? requestedName
            : action.params.requested_space_name,
        },
      });
      continue;
    }

    // The approval takes only the exact name of a space, so a card for another one could not be approved.
    if (action.action === 'add_knowledge') {
      const target = await authorizeNativeActionTarget('add_knowledge', action.params, orgId, userId);
      if ('error' in target) {
        warnings.push(target.error.endsWith('not found') ? `${target.error}. Use its full name.` : `${target.error}.`);
        continue;
      }
    }

    if (action.action === 'wiki_write') {
      const params = action.params;
      if (!params || typeof params !== 'object' || Array.isArray(params) || ![params.slug, params.title, params.content, params.type, params.summary].every((v) => v == null || typeof v === 'string')) { warnings.push('Invalid action target'); continue; }
      if (hasUnrequestedWikiPlaceholder(params.content, userRequest)) {
        warnings.push('The generated wiki proposal contains an existing-content placeholder. It was not prepared; use the actual append text or a complete replacement grounded in the current page.');
        continue;
      }
      const requestedSlug = typeof params.slug === 'string' ? params.slug.trim() : '';
      const requestedTitle = typeof params.title === 'string' ? params.title.trim() : '';
      const candidateSlug = requestedTitle
        ? requestedTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '')
        : '';
      const [existingPage] = requestedSlug || requestedTitle
        ? await db
          .select({
            id: wikiPages.id,
            slug: wikiPages.slug,
            title: wikiPages.title,
            content: wikiPages.content,
            type: wikiPages.type,
            scope: wikiPages.scope,
            space_id: wikiPages.space_id,
          })
          .from(wikiPages)
          .where(and(
            eq(wikiPages.org_id, orgId),
            eq(wikiPages.is_deleted, false),
            writableWikiPageCondition(userId, orgId),
            requestedSlug
              ? eq(wikiPages.slug, requestedSlug)
              : sql`(lower(${wikiPages.title}) = lower(${requestedTitle}) OR ${wikiPages.slug} = ${candidateSlug})`,
          ))
          .limit(1)
        : [];
      const requestedMode = params.requested_wiki_write_mode === 'create' || params.requested_wiki_write_mode === 'update'
        ? params.requested_wiki_write_mode
        : undefined;
      if (!existingPage && (requestedMode === 'update' || (requestedSlug && requestedMode !== 'create'))) {
        warnings.push(`I could not find wiki page "${requestedSlug || requestedTitle}".`);
        continue;
      }
      if (params.related_slugs != null) {
        if (!(Array.isArray(params.related_slugs) && params.related_slugs.every((s: unknown) => typeof s === 'string'))) { warnings.push('Invalid action target'); continue; }
        const related = await resolveVisibleWikiSlugs(db, orgId, writableWikiPageCondition(userId, orgId), params.related_slugs);
        if ('notFoundSlug' in related) { warnings.push(`I could not find wiki page "${related.notFoundSlug}".`); continue; }
      }
      const resolvedParams = existingPage
        ? {
          ...params,
          slug: existingPage.slug,
          title: existingPage.title,
          content: mergeWikiUpdateContent(
            existingPage.content,
            typeof params.content === 'string' ? params.content : '',
            params.requested_wiki_update_operation,
          ),
          type: params.requested_wiki_type_change === true ? params.type : existingPage.type,
          wiki_write_mode: 'update',
          resolved_wiki_page_id: existingPage.id,
        }
        : { ...params, slug: undefined, wiki_write_mode: 'create' };
      resolvedActions.push({
        ...action,
        params: resolvedParams,
      });
      continue;
    }

    if (action.action === 'create_note' && action.params.visibility === 'org') {
      const membership = await getActiveOrgMembership(orgId, userId);
      if (!membership || membership.role === 'guest') {
        warnings.push('Guests cannot create organization-wide notes.');
        continue;
      }
      resolvedActions.push(action);
      continue;
    }

    if (action.action === 'create_note' && action.params.visibility === 'space') {
      const spaceId = typeof action.params.visibility_space_id === 'string' ? action.params.visibility_space_id : '';
      const [targetSpace] = spaceId ? await db.select({ id: spaces.id, name: spaces.name }).from(spaces).innerJoin(
        spaceMembers,
        and(eq(spaceMembers.space_id, spaces.id), eq(spaceMembers.user_id, userId)),
      // Membership only, as the executor and the HTTP notes route: an archived
      // space the requester belongs to is a valid target.
      ).where(and(
        eq(spaces.id, spaceId),
        eq(spaces.org_id, orgId),
      )).limit(1) : [];
      if (!targetSpace) {
        warnings.push('I could not verify access to the target space for this note.');
        continue;
      }
      resolvedActions.push(action);
      continue;
    }

    if (action.action === DOCUMENT_EDIT_ACTION) {
      // M7: an edit stays a proposal only while its asker can edit the document;
      // it keeps the document, the summary and the operations its suggestion is
      // made from (persistAgentReplyWithActions stores { document_id, summary }).
      const documentId = typeof action.params.document_id === 'string' ? action.params.document_id : '';
      const refuse = (warning: string) => { warnings.push(warning); run?.documentWarnings?.push(warning); };
      const role = documentId ? await documentRoleFor(userId, orgId, documentId) : null;
      if (!role) {
        refuse('I could not find that document.');
        continue;
      }
      if (!roleAtLeast(role, 'edit')) {
        refuse(EDIT_REFUSAL_COPY.asker_cannot_edit);
        continue;
      }
      // R (8 Dec): a sheet edit carries `sheetOps`, a document edit `ops`
      // (agent-document-write-tools.ts queue); persistAgentReplyWithActions
      // makes the suggestion from whichever the edit has.
      const editParams = {
        ...documentEditActionParams(action.params),
        ...(action.params.ops !== undefined ? { ops: action.params.ops } : {}),
        ...(action.params.sheetOps !== undefined ? { sheetOps: action.params.sheetOps } : {}),
      };
      if (action.existing_action_id !== undefined
        && !(await pendingEditLinkIsOwn(orgId, userId, sourceSpaceId, run?.requestMessageId ?? null, action, documentId))) {
        // Not this request's own pending edit: dropped, never linked to this reply.
        refuse('I could not attach that edit suggestion to this reply.');
        continue;
      }
      resolvedActions.push({
        ...action, params: editParams,
        ...(action.existing_action_id ? { edit_request_message_id: run?.requestMessageId } : {}),
      });
      continue;
    }

    if (action.action === COMMENT_ON_DOCUMENT_ACTION && !action.agent_employee_id) {
      // S1: Defty comments for its asker, who must be able to comment on the
      // document; persisting the proposal checks again and stores its thread.
      const documentId = typeof action.params.document_id === 'string' ? action.params.document_id : '';
      const role = documentId ? await documentRoleFor(userId, orgId, documentId) : null;
      if (!role) {
        warnings.push('I could not find that document.');
        continue;
      }
      if (!roleAtLeast(role, 'comment')) {
        warnings.push('You can\'t comment on that document.');
        continue;
      }
      resolvedActions.push(action);
      continue;
    }

    if (action.action === CREATE_DOCUMENT_ACTION) {
      // M7: a drive or a parent page named must be one the asker can add to;
      // the executor checks again under its locks (createDocumentInTx).
      const driveId = typeof action.params.drive_id === 'string' && action.params.drive_id ? action.params.drive_id : null;
      const parentId = typeof action.params.parent_document_id === 'string' && action.params.parent_document_id ? action.params.parent_document_id : null;
      if (driveId && !roleAtLeast(await driveRoleFor(userId, orgId, driveId), 'edit')) {
        warnings.push('I could not find that drive, or you can\'t add documents to it.');
        continue;
      }
      if (parentId && !roleAtLeast(await documentRoleFor(userId, orgId, parentId), 'edit')) {
        warnings.push('I could not find that page, or you can\'t add sub-pages to it.');
        continue;
      }
      resolvedActions.push(action);
      continue;
    }

    if (action.action === 'note_to_wiki') {
      const noteId = typeof action.params.note_id === 'string' ? action.params.note_id : '';
      // Same rule as the executor: the note's document (F15), one the
      // requester may publish (promotableDocumentSql, lib/legacy-notes.ts).
      const visibleNote = noteId ? await promotableNoteDocument(orgId, userId, noteId) : null;
      if (!visibleNote) {
        warnings.push(NOTE_TO_WIKI_REFUSAL);
        continue;
      }
      // The title is for the requester's card only (documentTextParamsForViewer).
      resolvedActions.push({ ...action, params: { ...action.params, [NOTE_TO_WIKI_TITLE_PARAM]: visibleNote.title } });
      continue;
    }

    if (action.action === 'link_decision_to_tasks' || action.action === 'mark_decision_implemented') {
      const decisionId = typeof action.params.decision_id === 'string' ? action.params.decision_id : '';
      const [decision] = decisionId ? await db.select({ id: wikiPages.id, title: wikiPages.title }).from(wikiPages).where(and(
        eq(wikiPages.id, decisionId),
        eq(wikiPages.org_id, orgId),
        eq(wikiPages.type, 'decision'),
        eq(wikiPages.is_deleted, false),
        visibleWikiPageCondition(userId, orgId),
      )).limit(1) : [];
      if (!decision) {
        warnings.push('I could not find that active decision in this workspace.');
        continue;
      }
      if (action.action === 'link_decision_to_tasks') {
        const taskIds = Array.isArray(action.params.task_ids)
          ? action.params.task_ids.filter((id: unknown): id is string => typeof id === 'string')
          : [];
        const foundTasks = taskIds.length ? await db.select({ id: tasks.id }).from(tasks).where(and(
          eq(tasks.org_id, orgId),
          inArray(tasks.id, taskIds),
          visibleTaskSql(userId),
        )) : [];
        if (foundTasks.length !== taskIds.length) {
          warnings.push('One or more selected tasks no longer exist in this workspace.');
          continue;
        }
      }
      resolvedActions.push({ ...action, params: { ...action.params, resolved_decision_title: decision.title } });
      continue;
    }

    resolvedActions.push(action);
  }

  return { actions: resolvedActions, warnings };
}

const isDocumentEdit = (action: unknown): boolean => action === DOCUMENT_EDIT_ACTION || action === WRITE_SHEET_CELLS_ACTION;
/** Said when the answer that would have told it is not there. Document edits have lines of their own. */
const partlyDoneLines = (executed: ReadonlyArray<{ action?: unknown; success?: unknown; readOnly?: unknown }>): string[] => executed.some((action) => action.success
  && (!action.readOnly || DONE_THOUGH_KEPT_AS_READ.has(String(action.action))) && !isDocumentEdit(action.action)) ? [PARTLY_DONE_LINE] : [];

function buildTargetClarificationMessage(warnings: string[]) {
  const uniqueWarnings = [...new Set(warnings)].filter(Boolean);
  if (uniqueWarnings.length === 0) return '';
  // No detail they could reply with would help.
  if (uniqueWarnings.length === 1 && isNoProjectAnswer(uniqueWarnings[0]!)) return uniqueWarnings[0]!;
  return [
    'I need one clarification before I can create the approval card.',
    ...uniqueWarnings.map((warning) => `- ${warning}`),
    'Reply with the missing detail or a narrower request and I will draft it again.',
  ].join('\n');
}

const MAX_INLINE_APPROVAL_ACTIONS = 3;
/** Which prepared write an action comes from. A spread keeps it, and JSON leaves it out. */
const PREPARED = Symbol('prepared');
const INLINE_STATUS_UPDATE_APPROVAL_TIER = 'quick' as const;

function normalizePendingApprovalTier(action: any) {
  const approvalTier = action?.approval_tier ?? getApprovalTier(action?.action);
  return {
    ...action,
    approval_tier: approvalTier === 'auto' ? 'quick' : approvalTier,
  };
}

export function extractExplicitCreateTaskAction(
  content: string,
  sourceMessageId: string,
  options: { projectName?: string | null; now?: Date; callerName?: string | null; timezone?: string } = {},
) {
  if (!hasExplicitCreateTaskIntent(content)) {
    return null;
  }

  const title = inferTaskTitle(content);
  if (!title) return null;

  const explicitProjectName = extractExplicitProjectName(content);
  const projectName = explicitProjectName && /^[A-Z]/.test(explicitProjectName)
    ? explicitProjectName
    : options.projectName ?? explicitProjectName ?? undefined;
  if (!projectName) return null;

  const inferredAssigneeName = inferAssigneeName(content);
  const normalizedAssigneeToken = inferredAssigneeName?.replace(/[?!.,;:]+$/g, '').trim();
  const assigneeName = normalizedAssigneeToken && /^(?:me|myself)$/i.test(normalizedAssigneeToken)
    ? options.callerName ?? undefined
    : inferredAssigneeName;
  const dueDate = inferDueDate(content, options.timezone, options.now);
  const description = stripMentionSyntax(content);

  return {
    action: 'create_task',
    params: {
      title,
      project_name: projectName,
      ...(assigneeName ? { assignee_name: assigneeName } : {}),
      ...(dueDate ? { due_date: dueDate } : {}),
      description,
      source_message_id: sourceMessageId,
    },
    approval_tier: getApprovalTier('create_task'),
    tool_use_id: null,
    source: 'deterministic_create_task_fallback',
  };
}

function normalizeTaskStatusToken(value: string | undefined): string | null {
  if (!value) return null;
  const normalized = value.toLowerCase().replace(/[_\s-]+/g, ' ').trim();
  if (/^(?:done|complete|completed|closed|finish|finished)$/.test(normalized)) return 'done';
  if (/^(?:todo|to do|open|reopened|reopen)$/.test(normalized)) return 'todo';
  if (/^(?:in progress|doing|started)$/.test(normalized)) return 'in_progress';
  if (/^(?:in review|review|reviewing|ready for review)$/.test(normalized)) return 'in_review';
  if (/^(?:backlog|later)$/.test(normalized)) return 'backlog';
  if (/^(?:cancelled|canceled|cancel)$/.test(normalized)) return 'cancelled';
  return null;
}

function inferStatusUpdateTargetStatus(content: string): string | null {
  const plain = stripMentionSyntax(content);
  const statusPhrase =
    plain.match(/\b(?:to|as|status\s+to)\s+(done|complete|completed|in progress|in review|todo|to do|backlog|cancelled|canceled)\b/i)?.[1] ??
    plain.match(/\b(done|complete|completed|in progress|in review|todo|to do|backlog|cancelled|canceled)\b/i)?.[1];
  const explicitStatus = normalizeTaskStatusToken(statusPhrase);
  if (explicitStatus) return explicitStatus;
  if (/\b(?:close|closed)\b/i.test(plain)) return 'done';
  if (/\b(?:reopen|reopened)\b/i.test(plain)) return 'todo';
  return null;
}

function hasExplicitStatusUpdateIntent(content: string): boolean {
  const plain = stripMentionSyntax(content);
  const positive =
    /\b(?:mark|move|set|change|update|transition|close|reopen)\b.{0,80}\b(?:[A-Z]{2,12}-\d+|[0-9a-f]{8}-[0-9a-f-]{27})\b/i.test(plain) ||
    /\b(?:[A-Z]{2,12}-\d+|[0-9a-f]{8}-[0-9a-f-]{27})\b.{0,80}\b(?:done|complete|completed|in progress|in review|todo|to do|backlog|cancelled|canceled)\b/i.test(plain);
  if (!positive) return false;

  return !/\b(?:do\s+not|don't|dont|never|without|avoid|no\s+need\s+to)\s+(?:\S+\s+){0,6}?(?:mark|move|set|change|update|transition|close|reopen)\b/i.test(straightApostrophes(plain));
}

export function extractStatusUpdateAction(content: string, sourceMessageId: string) {
  if (!hasExplicitStatusUpdateIntent(content)) return null;
  const plain = stripMentionSyntax(content);
  const taskIdentifier = plain.match(/\b([A-Z]{2,12}-\d+|[0-9a-f]{8}-[0-9a-f-]{27})\b/i)?.[1];
  if (!taskIdentifier) return null;

  const newStatus = inferStatusUpdateTargetStatus(plain);
  if (!newStatus) return null;

  return {
    action: 'update_task_status',
    params: {
      task_identifier: taskIdentifier.toUpperCase(),
      new_status: newStatus,
      source_message_id: sourceMessageId,
    },
    approval_tier: INLINE_STATUS_UPDATE_APPROVAL_TIER,
    tool_use_id: null,
    source: 'deterministic_status_update_fallback',
  };
}

type ReferentialStatusSelector = {
  mode: 'all' | 'first' | 'last';
  count?: number;
};

const SMALL_COUNTS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
};

function parseSmallCount(value: string | undefined | null): number | undefined {
  const token = value?.trim().toLowerCase();
  if (!token) return undefined;
  if (/^\d+$/.test(token)) return Number.parseInt(token, 10);
  return SMALL_COUNTS[token];
}

function hasNegatedStatusUpdateIntent(content: string): boolean {
  const plain = stripMentionSyntax(content);
  return /\b(?:do\s+not|don't|dont|never|without|avoid|no\s+need\s+to)\s+(?:\S+\s+){0,6}?(?:mark|move|set|change|update|transition|close|reopen)\b/i.test(straightApostrophes(plain));
}

const SMALL_COUNT = String.raw`(one|two|three|four|five|\d+)`;

/**
 * The status asked for the tasks of an earlier answer, where `words` stand for them. They count only as what the verb acts
 * on, with the status in the same clause: "close both", "set the status of those tasks to done". Elsewhere they speak of
 * something else, as in "a plan with these steps: ... move Test C to to do".
 */
function statusAskedOf(words: string, plain: string): { new_status: string; match: RegExpMatchArray } | null {
  const asked = new RegExp(
    String.raw`\b(mark|move|set|change|update|transition|close|reopen)\s+(?:(?:only|just|up)\s+)*(?:(?:the\s+)?status\s+(?:of|for)\s+)?(?:${words})\b`
    + String.raw`(?:\s+of\s+(?:these|those|them)\b)?(?:\s+(?:all|both|two|three|four|five|\d+|open|tasks?|items?|ones|cards?|tickets?|issues?)\b)*`
    + String.raw`((?:\s+(?:now|please|back|over|again|too)\b)*(?:\s+(?:as|to|into|status|done|completed?|closed|finished|in\s+(?:progress|review)|todo|backlog|cancell?ed)\b[^,.;:!?\n]*)?)\s*(?=$|[,.;:!?)\n]|(?:and|then|for\s+me)\b)`,
    'gi',
  );
  for (const match of plain.matchAll(asked)) {
    const clause = match.at(-1)!.split(/\s(?:and|then)\s/i)[0]!;
    const newStatus = inferStatusUpdateTargetStatus(`${match[1]}${clause}`);
    if (newStatus) return { new_status: newStatus, match };
  }
  return null;
}

export function extractReferentialStatusUpdateRequest(content: string): {
  new_status: string;
  selector: ReferentialStatusSelector;
} | null {
  if (hasNegatedStatusUpdateIntent(content)) return null;
  const plain = stripMentionSyntax(content);

  const firstLast = statusAskedOf(String.raw`(?:the\s+)?(first|last)\s+${SMALL_COUNT}`, plain);
  if (firstLast) {
    const count = parseSmallCount(firstLast.match[3]);
    if (!count) return null;
    return {
      new_status: firstLast.new_status,
      selector: { mode: firstLast.match[2]!.toLowerCase() === 'last' ? 'last' : 'first', count },
    };
  }

  const allCount = statusAskedOf(String.raw`all\s+${SMALL_COUNT}`, plain);
  if (allCount) {
    const count = parseSmallCount(allCount.match[2]);
    if (!count) return null;
    return { new_status: allCount.new_status, selector: { mode: 'all', count } };
  }

  const both = statusAskedOf('both', plain);
  if (both) return { new_status: both.new_status, selector: { mode: 'all', count: 2 } };

  const listed = statusAskedOf(String.raw`(?:all\s+(?:of\s+)?)?(?:these|those|them|the\s+above|the\s+listed\s+tasks|the\s+tasks)`, plain);
  if (listed) return { new_status: listed.new_status, selector: { mode: 'all' } };

  return null;
}

function normalizeTaskReference(value: string): string {
  const trimmed = value.trim();
  return /^[A-Z]{2,12}-\d+$/i.test(trimmed) ? trimmed.toUpperCase() : trimmed;
}

function uniqueTaskReferences(values: string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const value of values) {
    const normalized = normalizeTaskReference(value);
    const key = normalized.toLowerCase();
    if (!normalized || seen.has(key)) continue;
    seen.add(key);
    unique.push(normalized);
  }
  return unique;
}

function extractTaskReferencesFromText(text: string): string[] {
  return uniqueTaskReferences(
    [...toPlainText(text).matchAll(/\b([A-Z]{2,12}-\d+)\b/g)].map((match) => match[1]!),
  );
}

export function extractTaskReferencesFromAgentReply(content: string, metadata: unknown): string[] {
  const primaryReplyText = toPlainText(content).split(/\bSources?:/i)[0] ?? content;
  const textReferences = extractTaskReferencesFromText(primaryReplyText);
  if (textReferences.length > 0) return textReferences;

  const citations = isRecord(metadata) && Array.isArray(metadata.citations)
    ? metadata.citations
    : [];
  const citationReferences: string[] = [];
  for (const citation of citations) {
    if (!isRecord(citation) || citation.type !== 'task') continue;
    const title = typeof citation.title === 'string' ? citation.title : '';
    const code = title.match(/\b([A-Z]{2,12}-\d+)\b/)?.[1];
    if (code) {
      citationReferences.push(code);
      continue;
    }
    if (typeof citation.id === 'string' && citation.id.trim()) {
      citationReferences.push(citation.id.trim());
    }
  }
  return uniqueTaskReferences(citationReferences);
}

function selectReferencedTasks(
  references: string[],
  selector: ReferentialStatusSelector,
): string[] {
  const unique = uniqueTaskReferences(references);
  const count = selector.count ?? unique.length;
  if (count <= 0) return [];
  if (selector.count && unique.length < selector.count) return [];
  if (!selector.count && count > MAX_INLINE_APPROVAL_ACTIONS) return [];
  if (count > MAX_INLINE_APPROVAL_ACTIONS) return [];
  if (selector.mode === 'first') return unique.slice(0, count);
  if (selector.mode === 'last') return unique.slice(-count);
  return unique.slice(0, count);
}

export function buildReferentialStatusUpdateActions(
  content: string,
  sourceMessageId: string,
  references: string[],
) {
  const request = extractReferentialStatusUpdateRequest(content);
  if (!request) return null;
  const selectedReferences = selectReferencedTasks(references, request.selector);
  if (selectedReferences.length === 0) return null;

  return selectedReferences.map((taskIdentifier) => ({
    action: 'update_task_status',
    params: {
      task_identifier: taskIdentifier,
      new_status: request.new_status,
      source_message_id: sourceMessageId,
    },
    approval_tier: INLINE_STATUS_UPDATE_APPROVAL_TIER,
    tool_use_id: null,
    source: 'deterministic_referential_status_update_fallback',
  }));
}

type PriorReplyScope = {
  orgId: string;
  spaceId: string;
  agentUserId: string;
  messageId: string;
  parentId?: string | null;
  /** The person this reply is for: earlier replies are read as they may receive them. */
  requesterId: string;
  /** The conversation's readers (defty-audience.ts). */
  audience?: DeftyAudience | null;
};

/**
 * The agent's last five replies before the triggering message, in the same
 * room or thread, with metadata projected for the current requester by the
 * shared run-detail audience (agent-message-run-details.ts). References in a
 * reply's visible body serve everyone; references in its audience-only
 * metadata (citations) serve only that reply's audience. Null when the
 * triggering message is missing.
 */
async function priorAgentRepliesForRequester(options: PriorReplyScope) {
  const [trigger] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.id, options.messageId), eq(messages.org_id, options.orgId)))
    .limit(1);
  if (!trigger) return null;
  const rows = await db
    .select({ id: messages.id, user_id: messages.user_id, space_id: messages.space_id, content: messages.content, metadata: messages.metadata })
    .from(messages)
    .where(and(
      eq(messages.org_id, options.orgId),
      eq(messages.space_id, options.spaceId),
      eq(messages.user_id, options.agentUserId),
      eq(messages.is_deleted, false),
      options.parentId ? eq(messages.parent_id, options.parentId) : sql`${messages.parent_id} IS NULL`,
      beforeDeftyMessage(options.orgId, options.spaceId, options.messageId),
    ))
    .orderBy(desc(messages.created_at), desc(messages.id))
    .limit(5);
  if (rows.length === 0) return rows;
  // In a shared conversation an earlier reply is read as everyone there reads
  // it: its visible text, without the requester's run details.
  if (sharedAudience(options.audience)) return rows.map((row) => ({ ...row, metadata: projectAgentMessageMetadata(row.metadata, false) }));
  const [member] = await db
    .select({ role: orgMembers.role })
    .from(orgMembers)
    .where(and(eq(orgMembers.org_id, options.orgId), eq(orgMembers.user_id, options.requesterId), eq(orgMembers.is_active, true)))
    .limit(1);
  return projectMessagesForViewer({ id: options.requesterId, org_id: options.orgId, role: member?.role ?? null }, rows);
}

export async function buildReferentialStatusUpdateFallback(options: PriorReplyScope & {
  content: string;
}) {
  if (!extractReferentialStatusUpdateRequest(options.content)) return null;

  const priorAgentReplies = await priorAgentRepliesForRequester(options);
  if (!priorAgentReplies) return null;

  for (const reply of priorAgentReplies) {
    const references = extractTaskReferencesFromAgentReply(reply.content, reply.metadata);
    const actions = buildReferentialStatusUpdateActions(options.content, options.messageId, references);
    if (actions && actions.length > 0) return actions;
  }

  return null;
}

export async function collectRecentAgentTaskReferences(options: PriorReplyScope & {
  promptContent: string;
}) {
  const priorAgentReplies = await priorAgentRepliesForRequester(options);
  if (!priorAgentReplies) return [];

  const references = uniqueTaskReferences(
    priorAgentReplies.flatMap((reply) => extractTaskReferencesFromAgentReply(reply.content, reply.metadata)),
  );
  if (!/\bsubtasks?\b/i.test(stripMentionSyntax(options.promptContent)) || references.length === 0) {
    return references.slice(0, MAX_INLINE_APPROVAL_ACTIONS);
  }

  const referencedTasks = await db
    .select({
      id: tasks.id,
      parent_task_id: tasks.parent_task_id,
      identifier: sql<string>`${projects.prefix} || '-' || ${tasks.number}`,
    })
    .from(tasks)
    .innerJoin(projects, eq(tasks.project_id, projects.id))
    .where(and(
      eq(tasks.org_id, options.orgId),
      eq(tasks.is_deleted, false),
      inArray(sql<string>`${projects.prefix} || '-' || ${tasks.number}`, references),
      visibleTaskSql(options.requesterId),
      taskVisibleToAudienceSql(options.audience),
    ));
  const parentIds = referencedTasks.filter((task) => !task.parent_task_id).map((task) => task.id);
  if (parentIds.length === 0) return references.slice(0, MAX_INLINE_APPROVAL_ACTIONS);

  const childTasks = await db
    .select({
      identifier: sql<string>`${projects.prefix} || '-' || ${tasks.number}`,
      number: tasks.number,
    })
    .from(tasks)
    .innerJoin(projects, eq(tasks.project_id, projects.id))
    .where(and(
      eq(tasks.org_id, options.orgId),
      eq(tasks.is_deleted, false),
      inArray(tasks.parent_task_id, parentIds),
      visibleTaskSql(options.requesterId),
      taskVisibleToAudienceSql(options.audience),
    ))
    .orderBy(tasks.number);
  if (childTasks.length === 0) return references.slice(0, MAX_INLINE_APPROVAL_ACTIONS);

  return preferSubtaskReferences(references, referencedTasks, childTasks);
}

export function preferSubtaskReferences(
  references: string[],
  referencedTasks: Array<{ identifier: string; parent_task_id: string | null }>,
  childTasks: Array<{ identifier: string; number: number }>,
) {
  const parentReferences = new Set(
    referencedTasks.filter((task) => !task.parent_task_id).map((task) => task.identifier.toUpperCase()),
  );
  return uniqueTaskReferences([
    ...references.filter((reference) => !parentReferences.has(reference.toUpperCase())),
    ...childTasks.sort((left, right) => left.number - right.number).map((task) => task.identifier),
  ]).slice(0, MAX_INLINE_APPROVAL_ACTIONS);
}

function hasExplicitPostMessageIntent(content: string): boolean {
  const plain = stripMentionSyntax(content);
  const positive =
    /\b(?:post|send|put|share)\b.{0,50}\b(?:message|update|note|announcement)\b/i.test(plain) ||
    /\b(?:post|send|put|share)\b.{0,50}\b(?:in|to)\s+#?[A-Za-z0-9][A-Za-z0-9 &+_-]{1,80}\b/i.test(plain);
  if (!positive) return false;
  return !/\b(?:do\s+not|don't|dont|never|without|avoid|no\s+need\s+to)\s+(?:\S+\s+){0,6}?(?:post|send|put|share)\b/i.test(straightApostrophes(plain));
}

function hasLiteralPostMessagePayload(content: string): boolean {
  const plain = stripMentionSyntax(content);
  return /["'][\s\S]{8,}["']/.test(plain) || /\b(?:in|to)\s+#?[A-Za-z0-9][A-Za-z0-9 &+_-]{1,80}?(?:\s+(?:channel|space))?[.:;]\s+\S+/i.test(plain);
}

export function extractPostMessageAction(content: string, sourceMessageId: string) {
  if (!hasExplicitPostMessageIntent(content)) return null;
  const plain = stripMentionSyntax(content);
  if (/\b(?:dm|direct message|private message)\b/i.test(plain)) return null;

  const quotedContent =
    plain.match(/\b(?:saying|that says|with text)\s+"([^"]+)"/i)?.[1] ??
    plain.match(/\b(?:saying|that says|with text)\s+'([^']+)'/i)?.[1];
  const channelMatch =
    plain.match(/\b(?:in|to)\s+#([A-Za-z0-9][A-Za-z0-9_-]{1,80})\b/i)?.[1] ??
    plain.match(/\b(?:in|to)\s+(?:the\s+)?([A-Za-z0-9][A-Za-z0-9 &+_-]{1,80}?)(?:\s+(?:channel|space)\b|[.:;]\s+|\s+saying\b|\s+that\b)/i)?.[1];

  let messageContent = quotedContent?.trim();
  if (!messageContent) {
    messageContent =
      plain.match(/\b(?:in|to)\s+#?[A-Za-z0-9][A-Za-z0-9 &+_-]{1,80}?(?:\s+(?:channel|space))?[.:;]\s+(.+)$/i)?.[1]?.trim() ??
      plain.match(/\b(?:in|to)\s+#?[A-Za-z0-9][A-Za-z0-9 &+_-]{1,80}?\s+(?:saying|that)\s+(.+)$/i)?.[1]?.trim();
  }

  messageContent = messageContent?.replace(/^["']|["']$/g, '').trim();

  if (!channelMatch?.trim() || !messageContent) return null;

  return {
    action: 'post_message',
    params: {
      space_name: channelMatch.trim().replace(/^#/, ''),
      content: truncatePlainText(messageContent, 4000),
      source_message_id: sourceMessageId,
    },
    approval_tier: getApprovalTier('post_message'),
    tool_use_id: null,
    source: 'deterministic_post_message_fallback',
  };
}

const OTHER_WORK = /\b(?:channel|space|message|post|send|share|announcement|task update|remind\w*|wiki|page|note|document|sheet|record|contact|event|meeting|calendar|status|which\s+(?:task|review))\b/i;
const PROJECT_REQUEST = /\b(?:(?:which|what)\s+(?:of\s+)?(?:(?:the|your|our)\s+)?|name\s+the\s+)projects?\b/i;

/** Defty's AI words its own questions, so this goes by what they are about, not by set phrases. */
function asksAboutNewTask(question: string, onlyTaskDrafted: boolean): boolean {
  const taskOrProject = /\b(?:projects?|tasks?)\b/i;
  if (!OTHER_WORK.test(question)) return taskOrProject.test(question) || (onlyTaskDrafted && question.includes('?'));

  // A message waiting for its channel may not be in the draft yet. Look at
  // the question itself, excluding context before it and later steps.
  const ask = question.split(/(?<=[.!?])\s+/).find(sentence => sentence.endsWith('?')) ?? question;
  const focus = ask.match(/\b(?:which|what|where|name)\b[^,;]*/i)?.[0]
    .split(/\b(?:before|after|once|so|and (?:then|which|what|where))\b/i, 1)[0];
  if (!focus || !taskOrProject.test(focus)) return false;

  // "Which project should hold the task …" asks for a project regardless
  // of the task title. Keep "project channel" and "should I post the task"
  // intact so a missing posting destination still gets an answer.
  if (PROJECT_REQUEST.test(focus)) {
    const target = focus
      .replace(/\btasks?\b(?!\s+(?:channel|space|announcement|update|message|post)\b).*$/i, '')
      .replace(/\bin (?:this|the|our|your) (?:space|channel)\b/i, '');
    return !OTHER_WORK.test(target);
  }
  return !OTHER_WORK.test(focus.replace(/\btasks?\s+to\b.*$/i, ''));
}

/** Only replace short project questions when the run made no changes. */
function onlyAskedForProject(result: { text: string; executedActions: Array<{ action?: unknown }> }): boolean {
  const text = toPlainText(result.text).trim();
  if (!text.endsWith('?') || text.length > 300) return false;
  const sentences = text.split(/(?<=[.!?])\s+/);
  const asksForProject = sentences.some((sentence, index) => {
    if (!sentence.endsWith('?')) return false;
    if (PROJECT_REQUEST.test(sentence) || /\b(?:create|make|start|set up) a (?:new )?project\b/i.test(sentence)) return true;
    // A request to choose the tasks' project can be phrased as a yes/no
    // question. Keep questions about project details such as its timeline.
    if (/\b(?:confirm|specify|choose|select|pick|provide)\s+(?:(?:a|the|your|our)\s+)?(?:target\s+)?project\s+for\s+(?:(?:this|these|those|the)\s+)?tasks?\b/i.test(sentence)) return true;
    // Resolve an implied destination or "create one" only when the preceding
    // sentence says a project is needed or missing, not in a project summary.
    const previous = sentences[index - 1] ?? '';
    const needsProject = /(?:\bno|\bneeds? a|(?:not|n['’]t) find (?:any|a)) (?:active |available |accessible )?(?:projects\b|project(?=[.!?]|\s+(?:in|for|to|here|yet|is available)\b))/i;
    return needsProject.test(previous) && (
      /\bwhere\b.*\b(?:go|belong|put)\b/i.test(sentence)
      || /\b(?:(?:create|make|start|set up) (?:a new )?one|set one up)\b/i.test(sentence)
    );
  });
  return asksForProject && result.executedActions.every((action) =>
    /^(?:(?:list|get|read|search|find)_\w+|recall|ask_in_direct_message|wiki_(?:read|search))$/.test(String(action.action)));
}

/**
 * A question about the new task itself is pointless while the asker has no
 * project for it: they are told that instead. Anything else Defty was about to
 * say stays as it is, also a question about another part of the same request.
 */
async function orNoProjectForTask(
  question: string,
  orgId: string,
  userId: string,
  request: string,
  draft: Awaited<ReturnType<typeof compileDeftyActionDraft>> | null,
  wantsDiscussionTask = false,
): Promise<string> {
  // A file import makes its own projects, and says what is wrong with the file.
  if (draft?.metrics?.model?.startsWith('deterministic:')) return question;
  const drafted = draft?.pendingActions ?? [];
  const wantsTask = drafted.length
    ? drafted.some((action) => action.action === 'create_task')
    : wantsDiscussionTask || hasExplicitCreateTaskIntent(request);
  const onlyTaskDrafted = drafted.length > 0 && drafted.every((action) => action.action === 'create_task');
  return (wantsTask && asksAboutNewTask(question, onlyTaskDrafted) ? await noProjectForTask(orgId, userId) : null) ?? question;
}

function buildWriteIntentClarification(content: string, replyText: string): string {
  const claimedQueued = claimsDraft(stripMentionSyntax(content), replyText);
  if (hasExplicitStatusUpdateIntent(content)) {
    return [
      'I need one detail before I can create the approval card.',
      'Please include the exact task id and target status, for example: "mark MKT-18 done."',
    ].join('\n');
  }
  if (hasExplicitPostMessageIntent(content)) {
    if (/\b(?:dm|direct message|private message)\b/i.test(stripMentionSyntax(content))) {
      return [
        'I need one clarification before I can draft that message.',
        'This approval flow can safely post to a named channel right now. Tell me the exact channel, or use MCP send_message for direct DMs.',
      ].join('\n');
    }
    return [
      'I need one detail before I can create the approval card.',
      'Please include the exact destination channel and the full message text.',
    ].join('\n');
  }
  if (hasExplicitCreateTaskIntent(content)) {
    return [
      'I need one detail before I can create the approval card.',
      'Please include the target project and a clear task title or outcome.',
    ].join('\n');
  }
  if (claimedQueued) {
    return 'I could not create a valid approval card for that draft. Please restate the action with the exact target and I will try again.';
  }
  return '';
}

async function resolveProjectNameForMentionFallback(
  orgId: string,
  spaceId: string,
  content: string,
  requesterId?: string,
  audience?: DeftyAudience | null,
): Promise<string | null> {
  const explicitProjectName = extractExplicitProjectName(content);
  const heldAudience = sharedAudience(audience);
  // A name is looked up among the projects everybody there can open, so the answer is the same whether or not another
  // project begins with it.
  const target = { projectName: explicitProjectName, sourceSpaceId: spaceId, requesterId };
  const resolution = await resolveProjectTarget(orgId, target,
    explicitProjectName && heldAudience ? projectVisibleToAudienceSql(heldAudience) : undefined);
  // What was said goes on, so that it is asked about and the project of the room is not taken instead. "In this project"
  // and "in the other project" name none.
  if (resolution.status !== 'resolved') {
    // Whoever asks may name one of their own in full.
    const own = explicitProjectName && heldAudience ? await resolveProjectTarget(orgId, target) : null;
    if (own?.status === 'resolved' && isExactProjectNameMatch(own.project.name, explicitProjectName!)) return own.project.name;
    return explicitProjectName && (resolution.status === 'ambiguous' || /^\p{Lu}/u.test(explicitProjectName) || /\bproject\s+["']/i.test(content))
      ? explicitProjectName : null;
  }
  if (heldAudience && !explicitProjectName && !(await projectVisibleToAudience(heldAudience, resolution.project.id))) return null;
  return resolution.project.name;
}

function extractExplicitProjectName(content: string): string | null {
  return content.match(/\bproject\s+"([^"]+)"/i)?.[1]?.trim()
    ?? content.match(/\bproject\s+'([^']+)'/i)?.[1]?.trim()
    // "In the project brief" names none.
    ?? content.match(/\bin\s+(?:the\s+)?(?!the\s+project\b)([A-Z][A-Za-z0-9 &+_-]{2,80})\s+project\b/i)?.[1]?.trim()
    ?? null;
}

function extractDiscussionTaskActionFromReply(replyText: string, sourceMessageId: string) {
  const plain = toPlainText(replyText);
  const normalized = plain.replace(/\*\*/g, '').replace(/^\s*[-*]\s*/gm, '');
  if (!/\b(?:task proposal|proposed task creation|title\s*:|i will create a detailed task|approve this task creation|queued for your approval)\b/i.test(normalized)) {
    return null;
  }
  if (/\b(?:clarify|clarification|need more information|not enough context)\b/i.test(normalized) && !/\btitle\s*:/i.test(normalized)) {
    return null;
  }

  const labelField = (label: string) => {
    const labels = 'title|project|description|assignee|priority|due date|source|owners|additional notes';
    const match = normalized.match(new RegExp(`\\b${label}\\s*:\\s*(.+?)(?=\\s+(?:${labels})\\s*:|$)`, 'i'));
    return match?.[1]?.replace(/^[#:\s-]+/, '').trim();
  };

  const title = labelField('title');
  if (!title) return null;

  const projectName = labelField('project');
  const assigneeName = labelField('assignee');
  const priorityMatch = normalized.match(/\bpriority\s*:\s*(p[0-3])\b/i)?.[1]?.toLowerCase();
  const dueDate = normalized.match(/\bdue date\s*:\s*(\d{4}-\d{2}-\d{2})\b/i)?.[1];

  return {
    action: 'create_task',
    params: {
      title: truncatePlainText(title, 80),
      ...(projectName ? { project_name: truncatePlainText(projectName, 120) } : {}),
      ...(assigneeName ? { assignee_name: truncatePlainText(assigneeName, 120) } : {}),
      ...(priorityMatch ? { priority: priorityMatch } : {}),
      ...(dueDate ? { due_date: dueDate } : {}),
      description: plain,
      source_message_id: sourceMessageId,
    },
    approval_tier: getApprovalTier('create_task'),
    tool_use_id: null,
    source: 'mention',
  };
}

function fallbackDiscussionTaskTitle(content: string): string {
  const plain = toPlainText(content);
  const match = plain.match(/\bfor\s+(?:the\s+)?(.+?)(?:\.|,|;|$)/i);
  return truncatePlainText(match?.[1]?.trim() || 'Follow up from discussion', 80) || 'Follow up from discussion';
}

function buildDiscussionTaskFallbackAction(params: {
  command: string;
  sourceMessageId: string;
  sourceMessages: DiscussionSourceMessage[];
}) {
  const highlights = params.sourceMessages
    .slice(-12)
    .map(formatDiscussionHighlight)
    .filter((line) => line.trim().length > 3);
  const description = [
    'Review-only task proposal created from a Defty discussion command.',
    '',
    'The model did not return a usable tool call, so Defty preserved the recent source discussion for human review instead of taking silent action.',
    '',
    '**Source discussion highlights:**',
    ...highlights,
  ].join('\n');

  return {
    action: 'create_task',
    params: {
      title: fallbackDiscussionTaskTitle(params.command),
      description,
      source_message_id: params.sourceMessageId,
      metadata: {
        command_message_id: params.sourceMessageId,
        context_mode: 'discussion',
        discussion_source_message_ids: params.sourceMessages.map((message) => message.id),
      },
    },
    approval_tier: getApprovalTier('create_task'),
    tool_use_id: null,
    source: 'mention',
  };
}

export function isDiscussionTaskCommand(content: string): boolean {
  const plain = toPlainText(content);
  const positiveMatch =
    /\b(?:create|make|draft|turn|convert)\b.{0,80}\b(?:tasks?|todos?|tickets?)\b/i.exec(plain) ??
    /\bsummari[sz]e\b.{0,80}\b(?:into|as)\b.{0,30}\b(?:tasks?|todos?|tickets?)\b/i.exec(plain);
  if (!positiveMatch) return false;

  // A lot of real user prompts ask Defty to summarize a discussion while
  // explicitly saying "do not create tasks yet". The old detector saw the
  // words "create tasks" and queued a fallback action anyway. Only suppress
  // the command when the negation owns the first task-creation phrase; still
  // allow prompts like "create one task, but don't create duplicates".
  const negatedCreationMatch = /\b(?:do\s+not|don't|dont|never|without|avoid|no\s+need\s+to)\s+(?:\S+\s+){0,6}?(?:create|creating|make|making|add|adding|open|opening|turn|turning|convert|converting|draft|drafting)\s+(?:\S+\s+){0,6}?(?:tasks?|todos?|tickets?)\b/i.exec(straightApostrophes(plain));
  if (negatedCreationMatch && negatedCreationMatch.index <= positiveMatch.index) return false;

  return /\b(?:discussion|thread|chat|conversation|above|this)\b/i.test(plain);
}

export function isThreadTaskContinuationCommand(
  content: string,
  sourceMessages: DiscussionSourceMessage[],
): boolean {
  if (sourceMessages.length === 0) return false;
  const plain = stripMentionSyntax(content).toLowerCase();
  const isContinuation =
    /^(?:do\s+(?:it|that|the\s+above)|go\s+ahead|yes|yep|yeah|please\s+do|make\s+it\s+happen|proceed)(?:[.!?\s]|$)/i.test(plain) ||
    /\b(?:do\s+(?:it|that|the\s+above)|go\s+ahead|please\s+do|make\s+it\s+happen|proceed)\b/i.test(plain);
  if (!isContinuation) return false;

  return sourceMessages.some((message) => {
    const messageText = toPlainText(message.content);
    return hasExplicitCreateTaskIntent(messageText) ||
      /\b(?:task creation request|proposed task creation|create the task|queued for your approval|approve this task creation)\b/i.test(messageText);
  });
}

function isDiscussionBoundaryMessage(content: string): boolean {
  const plain = toPlainText(content);
  return /(?:^|\s)@(agent|defty|deft)\b/i.test(plain) || isDiscussionTaskCommand(plain);
}

function isSocialOnlyDiscussionMessage(content: string): boolean {
  const plain = toPlainText(content)
    .toLowerCase()
    .replace(/\b(?:human|chat|dense|edge)[a-z0-9_-]*-[a-z0-9_-]{6,}\b/g, '');
  const hasSocialTopic = /\b(?:pizza|deep dish|thin crust|pineapple|jalapeno|mushroom|cheese|lunch|breakfast|dinner|snack|coffee|tea|cake|eat|eating|birthday|party|weekend|movie|music|sports)\b/i.test(plain);
  if (!hasSocialTopic) return false;

  const hasWorkSignal = /\b(?:task|todo|ticket|project|launch|buyer|route|truck|capacity|crate|harvest|handoff|sheet|qc|sampling|sample|label|pack|packing|cold|greenhouse|irrigation|pest|blocked|blocker|stuck|dependency|deadline|due|owner|owns|assign|confirm|update|status|decision|agreed|resolution|ship|delivery|market)\b/i.test(plain);
  return !hasWorkSignal;
}

function discussionTaskPrompt(content: string): string {
  return `${content}

This is an explicit Defty command to synthesize the surrounding discussion into work.
Use the recent discussion context already provided in the conversation history.
If the discussion clearly converged on work, queue a small number of precise create_task proposals.
Prefer one well-scoped task unless the user explicitly asked for multiple tasks.
Preserve material disagreement details, source documents/sheets mentioned, owner commitments, timing, and the final resolution.
The task description should make clear what each named person said or owns when that matters to execution.
Include the source message id automatically supplied by the system.
Do not create knowledge/wiki entries from this command; task proposals only.
If owner, project, or scope is genuinely ambiguous, ask a short clarification instead of guessing.`;
}

type DiscussionSourceMessage = {
  id: string;
  userName: string;
  content: string;
};

function formatDiscussionHighlight(message: DiscussionSourceMessage): string {
  const content = truncatePlainText(
    toPlainText(message.content)
      .replace(/^[A-Z0-9][A-Z0-9_-]{2,80}:\s*/, '')
      .replace(/\s+/g, ' ')
      .trim(),
    260,
  );
  return `- ${message.userName}: ${content}`;
}

function enrichDiscussionTaskActions(
  actions: any[],
  sourceMessages: DiscussionSourceMessage[],
): any[] {
  if (sourceMessages.length === 0) return actions;
  const highlights = sourceMessages
    .slice(-12)
    .map(formatDiscussionHighlight)
    .filter((line) => line.trim().length > 3);
  if (highlights.length === 0) return actions;

  const appendix = `\n\n**Source discussion highlights:**\n${highlights.join('\n')}`;
  return actions.map((action) => {
    if (action?.action !== 'create_task' && action?.action !== 'task_create') return action;
    const params = action.params ?? {};
    const description = String(params.description ?? '').trim();
    const metadata = {
      ...(params.metadata ?? {}),
      discussion_source_message_ids: sourceMessages.map((message) => message.id),
      context_mode: 'discussion',
    };
    if (description.includes('Source discussion highlights')) {
      return {
        ...action,
        params: {
          ...params,
          metadata,
        },
      };
    }
    return {
      ...action,
      params: {
        ...params,
        description: `${description || 'Task created from discussion.'}${appendix}`,
        metadata,
      },
    };
  });
}

function withMentionProvenance(params: {
  action: any;
  commandMessageId: string;
  sourceMessageId?: string;
  sourceSpaceId?: string;
  spaceId: string;
  discussionSourceMessages: DiscussionSourceMessage[];
}) {
  const { action, commandMessageId, spaceId, discussionSourceMessages } = params;
  if (!action || typeof action !== 'object') return action;
  const actionParams = action.params && typeof action.params === 'object' ? action.params : {};
  const isWriteAction = [
    'create_task',
    'task_create',
    'update_task_status',
    'task_update',
    'update_task',
    'task_transition',
    'comment_on_task',
    'post_message',
  ].includes(String(action.action ?? ''));
  if (!isWriteAction) return action;

  const sourceIds = discussionSourceMessages.map((message) => message.id);
  return {
    ...action,
    params: {
      ...actionParams,
      source_message_id: params.sourceMessageId ?? commandMessageId,
      source_space_id: params.sourceSpaceId ?? spaceId,
      origin_message_id: commandMessageId,
      origin_space_id: spaceId,
      metadata: {
        ...(actionParams.metadata ?? {}),
        command_message_id: commandMessageId,
        context_mode: sourceIds.length > 0 ? 'discussion' : 'message',
        ...(sourceIds.length > 0 ? { discussion_source_message_ids: sourceIds } : {}),
      },
    },
  };
}

/** How long a reply's run may take (60 s). */
let agentReplyTimeoutMs = 60_000;
/** Test seam (M7 confirm C3): the run's timeout; null restores 60 s. */
export function _setAgentReplyTimeoutMsForTest(ms: number | null): void {
  agentReplyTimeoutMs = ms ?? 60_000;
}

/** How long a reply whose run timed out waits for the runner to settle before it reads what the run did (M7 confirm C3). */
const RUNNER_SETTLE_WAIT_MS = 3_000;

/** What `settled` came to, or null when it failed or `ms` passed first. */
async function settledWithin<T>(settled: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([settled.catch(() => null), new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

export async function handleAgentReply(job: JobData, dependencies: AgentReplyDependencies = {}): Promise<void> {
  const { orgId, spaceId, parentId } = job.data as { orgId: string; spaceId: string; parentId?: string };
  const agentUserId = await ensureDeftyMembership(orgId);
  return withAgentWorkingSignal({ spaceId, threadId: parentId ?? null, agentUserId, io: dependencies.io },
    () => processAgentReply(job, agentUserId, dependencies));
}

async function processAgentReply(job: JobData, agentUserId: string, dependencies: AgentReplyDependencies): Promise<void> {
  const runQuery = dependencies.runQuery ?? runAgentQuery;
  const compileDraft = dependencies.compileDraft ?? compileDeftyActionDraft;
  const {
    orgId,
    spaceId,
    messageId,
    parentId,
    userId,
    orgName,
    followed = false,
  } = job.data as {
    orgId: string;
    spaceId: string;
    messageId: string;
    parentId?: string;
    userId: string;
    orgName: string;
    content: string;
    followed?: boolean;
  };

  console.log(`[agent-reply] Processing agent reply for message ${logId(messageId)} in space ${logId(spaceId)}`);

  try {
    // Load space context — type drives both threading behavior and the
    // system-prompt hint so the agent adapts tone (DM vs channel).
    const spaceOfAsker = (executor: Pick<typeof db, 'select'>) => executor
      .select({ type: spaces.type, name: spaces.name })
      .from(spaces)
      .innerJoin(spaceMembers, and(eq(spaceMembers.space_id, spaces.id), eq(spaceMembers.user_id, userId)))
      .innerJoin(orgMembers, and(eq(orgMembers.org_id, spaces.org_id), eq(orgMembers.user_id, userId), eq(orgMembers.is_active, true)))
      .where(and(eq(spaces.id, spaceId), eq(spaces.org_id, orgId), eq(spaces.is_archived, false)))
      .limit(1);
    const [space] = await spaceOfAsker(db);
    if (!space) return;
    const [trigger] = await db.select({
      created_at: messages.created_at, content: messages.content,
      // A retry moves run_at, but the question has waited since the original enqueue.
      expired: sql<boolean>`${jobQueue.started_at} > ${jobQueue.created_at} + interval '6 hours'`,
    }).from(messages).leftJoin(jobQueue, and(eq(jobQueue.id, job.id), eq(jobQueue.org_id, orgId))).where(and(
      eq(messages.id, messageId), eq(messages.org_id, orgId), eq(messages.space_id, spaceId),
      eq(messages.user_id, userId), eq(messages.is_deleted, false),
    )).limit(1);
    if (!trigger) return;
    const content = trigger.content;
    // A05: one reply per trigger. A redelivered job whose reply already
    // committed stops here; the insert re-checks under a lock (claimDeftyReplySlot).
    const replyTrigger = { orgId, spaceId, agentUserId, triggerMessageId: messageId, triggerCreatedAt: trigger.created_at };
    if (await findExistingDeftyReply(db, replyTrigger)) return;
    if (trigger.expired) throw new JobTimeoutError(EXPIRED_QUESTION);
    // Test failure switch (operator-only, off by default): hold this reply
    // until the worker's job timeout aborts it.
    await hangReplyForTestSwitch(content, job.signal);
    // A09: a cancelled delivery, or one that lost its queue lease, must not publish.
    const delivery: DeftyReplyDelivery = {
      signal: job.signal,
      lease: job.lockToken ? { jobId: job.id, lockToken: job.lockToken } : undefined,
    };

    const isDmLike = space?.type === 'dm' || space?.type === 'group_dm' || space?.type === 'agent_conversation';
    // Everyone who can read this conversation reads the answer: worked out
    // once for the turn, and every read below is held to them when anyone
    // but the asker is there (defty-audience.ts).
    const audience = await deftyConversationAudience(orgId, spaceId, userId);
    const heldAudience = sharedAudience(audience);

    // Threading rule:
    // - In channels: thread off the triggering message (or its parent thread root)
    //   so the channel isn't cluttered.
    // - In DMs: reply flat (no parent_id) UNLESS the user explicitly threaded —
    //   DMs read like a normal conversation, not a tree of threads.
    const threadParentId = isDmLike ? (parentId ?? null) : (parentId || messageId);
    // The thread we load history from — for DMs without explicit threading,
    // we still want recent flat history; agent-runner gets it via conversationHistory.
    const historyParentId = parentId || messageId;

    // Load conversation history.
    // - DM (no explicit thread): last 10 top-level messages in the space.
    // - Channel or explicit thread: last 10 messages in the thread + the
    //   thread root for context.
    const [callerUser] = await db
      .select({ name: users.name })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    const conversationHistory: { role: string; content: string }[] = [];
    const authorizedResultHistory = new Set<string>();
    const threadContextMessages: DiscussionSourceMessage[] = [];
    let moduleHistoryActor: Awaited<ReturnType<typeof buildModuleReadActor>> | null = null;
    const approvedResultHistory = async (metadata: unknown): Promise<string | null | undefined> => {
      const durableResult = durableAgentResultInMessageMetadata(metadata);
      if (!durableResult) return undefined;
      // A durable result is a Module record, checked for the asker: a shared
      // conversation does not carry it (Module reads are refused there).
      if (heldAudience) return null;
      try {
        moduleHistoryActor ??= await buildModuleReadActor(orgId, userId, { conversationId: spaceId });
        if (!await authorizedDurableAgentResult({
          actor: moduleHistoryActor,
          viewer: { userId, role: 'role' in moduleHistoryActor ? moduleHistoryActor.role : undefined },
          orgId,
          conversationId: spaceId,
          metadata,
        })) return null;
        const history = durableAgentResultWorkerHistory(metadata);
        if (history) authorizedResultHistory.add(history);
        return history;
      } catch {
        return null;
      }
    };

    if (isDmLike && !parentId) {
      const recent = await db.select({
        id: messages.id,
        content: messages.content,
        metadata: messages.metadata,
        user_id: messages.user_id,
        user_name: messageAuthorForAgents,
      })
        .from(messages)
        .innerJoin(users, eq(messages.user_id, users.id))
        .where(and(
          eq(messages.space_id, spaceId),
          eq(messages.org_id, orgId),
          eq(messages.is_deleted, false),
          sql`${messages.parent_id} IS NULL`,
          ne(messages.id, messageId),
          beforeDeftyMessage(orgId, spaceId, messageId),
        ))
        .orderBy(desc(messages.created_at), desc(messages.id))
        .limit(10);
      for (const msg of recent.reverse()) {
        const resultHistory = await approvedResultHistory(msg.metadata);
        if (resultHistory === null) continue;
        conversationHistory.push({
          role: msg.user_id === agentUserId ? 'assistant' : 'user',
          content: resultHistory
            ?? (msg.user_id === agentUserId ? msg.content : `[${msg.user_name}]: ${msg.content}`),
        });
      }
    } else {
      const threadMessages = await db.select({
        id: messages.id,
        content: messages.content,
        metadata: messages.metadata,
        user_id: messages.user_id,
        user_name: messageAuthorForAgents,
      })
        .from(messages)
        .innerJoin(users, eq(messages.user_id, users.id))
        .where(and(
          eq(messages.parent_id, historyParentId),
          eq(messages.space_id, spaceId),
          beforeDeftyMessage(orgId, spaceId, messageId),
          eq(messages.org_id, orgId),
          eq(messages.is_deleted, false),
        ))
        .orderBy(desc(messages.created_at), desc(messages.id))
        .limit(10);

      const [parentMsg] = await db.select({
        id: messages.id,
        content: messages.content,
        metadata: messages.metadata,
        user_id: messages.user_id,
        user_name: messageAuthorForAgents,
      })
        .from(messages)
        .innerJoin(users, eq(messages.user_id, users.id))
        .where(and(eq(messages.id, historyParentId), eq(messages.org_id, orgId), eq(messages.space_id, spaceId), eq(messages.is_deleted, false)))
        .limit(1);

      if (parentMsg && parentMsg.id !== messageId) {
        const resultHistory = await approvedResultHistory(parentMsg.metadata);
        if (resultHistory !== null) {
          if (resultHistory === undefined) {
            threadContextMessages.push({
              id: parentMsg.id,
              userName: parentMsg.user_name,
              content: parentMsg.content,
            });
          }
          conversationHistory.push({
            role: parentMsg.user_id === agentUserId ? 'assistant' : 'user',
            content: resultHistory
              ?? (parentMsg.user_id === agentUserId ? parentMsg.content : `[${parentMsg.user_name}]: ${parentMsg.content}`),
          });
        }
      }

      for (const msg of [...threadMessages].reverse()) {
        if (msg.id === messageId) continue;
        const resultHistory = await approvedResultHistory(msg.metadata);
        if (resultHistory === null) continue;
        if (resultHistory === undefined) {
          threadContextMessages.push({
            id: msg.id,
            userName: msg.user_name,
            content: msg.content,
          });
        }
        conversationHistory.push({
          role: msg.user_id === agentUserId ? 'assistant' : 'user',
          content: resultHistory
            ?? (msg.user_id === agentUserId ? msg.content : `[${msg.user_name}]: ${msg.content}`),
        });
      }
    }

    // Resolve the other DM member's name (if any) for the system prompt hint.
    let otherMemberName: string | undefined;
    if (isDmLike) {
      const [other] = await db.select({ name: users.name })
        .from(spaceMembers)
        .innerJoin(users, eq(users.id, spaceMembers.user_id))
        .where(and(
          eq(spaceMembers.space_id, spaceId),
          ne(spaceMembers.user_id, agentUserId),
        ))
        .limit(1);
      otherMemberName = other?.name;
    }

    // Strip the @agent/@deft mention from the content for a cleaner prompt
    const cleanContent = content
      .replace(/<@[^|]*\|Defty?>/gi, '')
      .replace(/(^|[^\p{L}\p{M}\p{N}_])@(agent|defty|deft)\b/giu, '$1')
      .trim();
    const roomContext = space.type === 'public' || space.type === 'private' || space.type === 'group_dm'
      ? await buildRoomContextPackWithSources({ orgId, spaceId, threadParentId: parentId ?? null, triggerMessageId: messageId, requesterId: userId, audience })
      : null;
    const roomContextPack = roomContext?.content ?? null;
    // The room pack replaces conversationHistory for channels, so carry its
    // durable action results through the same server-side authority check.
    for (const source of roomContext?.resultSources ?? []) {
      await approvedResultHistory(source.metadata);
    }
    const pendingClarification = await loadPendingDeftyDraft({
      orgId, spaceId, threadParentId: isDmLike ? (parentId ?? null) : (parentId || messageId),
      triggerMessageId: messageId, requesterId: userId, agentUserId,
    });
    const originalRoomContext = pendingClarification ? await buildRoomContextPackWithSources({ orgId, spaceId, requesterId: userId, audience,
      triggerMessageId: pendingClarification.pending.request_message_id, threadParentId: pendingClarification.requestParentId }) : null;
    const pendingDraft: (PendingDeftyDraft & { answer: string }) | undefined = pendingClarification ? { ...pendingClarification.pending,
      draft: { ...(isRecord(pendingClarification.pending.draft) ? pendingClarification.pending.draft : {}),
        room_context: originalRoomContext?.content ?? null },
      answer: cleanContent } : undefined;
    const requestMessageId = pendingDraft?.request_message_id ?? messageId;


    const wantsDiscussionTask = isDiscussionTaskCommand(cleanContent) ||
      Boolean(parentId && isThreadTaskContinuationCommand(cleanContent, threadContextMessages));
    const discussionSourceMessages: DiscussionSourceMessage[] = [];
    if (wantsDiscussionTask && parentId && threadContextMessages.length > 0) {
      discussionSourceMessages.push(
        ...threadContextMessages.filter((message) => !isSocialOnlyDiscussionMessage(message.content)),
      );
    }

    if (wantsDiscussionTask && !isDmLike && !parentId) {
      const [trigger] = await db
        .select({ id: messages.id })
        .from(messages)
        .where(and(
          eq(messages.id, messageId),
          eq(messages.org_id, orgId),
        ))
        .limit(1);

      if (trigger) {
        const recentChannelMessages = await db.select({
          id: messages.id,
          content: messages.content,
          user_id: messages.user_id,
          user_name: messageAuthorForAgents,
        })
          .from(messages)
          .innerJoin(users, eq(messages.user_id, users.id))
          .where(and(
            eq(messages.space_id, spaceId),
            eq(messages.org_id, orgId),
            eq(messages.is_deleted, false),
            sql`${messages.parent_id} IS NULL`,
            beforeDeftyMessage(orgId, spaceId, messageId),
            ne(messages.user_id, agentUserId),
          ))
          .orderBy(desc(messages.created_at), desc(messages.id))
          .limit(80);

        const orderedRecentMessages = recentChannelMessages.reverse();
        let previousBoundaryIndex = -1;
        for (let index = orderedRecentMessages.length - 1; index >= 0; index -= 1) {
          if (isDiscussionBoundaryMessage(orderedRecentMessages[index]!.content)) {
            previousBoundaryIndex = index;
            break;
          }
        }
        const scopedRecentMessages = previousBoundaryIndex >= 0
          ? orderedRecentMessages.slice(previousBoundaryIndex + 1).slice(-40)
          : orderedRecentMessages.slice(-40);
        const workScopedRecentMessages = scopedRecentMessages.filter((msg) =>
          !isSocialOnlyDiscussionMessage(msg.content),
        );

        if (workScopedRecentMessages.length > 0) {
          conversationHistory.push({
            role: 'user',
            content: '[Recent channel discussion before this Defty request]',
          });
          for (const msg of workScopedRecentMessages) {
            discussionSourceMessages.push({
              id: msg.id,
              userName: msg.user_name,
              content: msg.content,
            });
            conversationHistory.push({
              role: 'user',
              content: `[${msg.user_name}]: ${msg.content}`,
            });
          }
        }
      }
    }

    const promptContent = wantsDiscussionTask
      ? discussionTaskPrompt(cleanContent || 'Create tasks from this discussion.')
      : cleanContent || 'Hey, what can you help me with?';
    const readOnlyRequest = isReadOnlyAgentRequest(pendingDraft?.request_text ?? promptContent);
    const hasWriteIntent = !readOnlyRequest && !wantsDiscussionTask && (Boolean(pendingDraft) || hasExplicitRegisteredWriteIntent(promptContent));

    // Explicit writes go through the typed action compiler first. The general
    // reasoning loop remains the fallback for reads, discussion synthesis, and
    // requests the compiler cannot safely resolve. This avoids paying for two
    // independent reasoning passes for a straightforward governed write.
    const attachmentContextSections = await getMessageAttachmentContext({ messageId, orgId });
    let fallbackProjectName: string | null = null;
    let compiledActionDraft: Awaited<ReturnType<typeof compileDeftyActionDraft>> | null = null;
    let actionCompilerRecoveryAttempted = false;
    /** The answer's text is the compiler's own line about its drafts. */
    let answeredByCompiler = false;
    if (pendingDraft && !followed) {
      actionCompilerRecoveryAttempted = true;
      try {
        // The answer to "Which project?" names the one that is meant, even when nobody there can open it; "in this project" is
        // the project of the room. The answer to another question only mentions one, so the request says which.
        const find = (text: string) => resolveProjectNameForMentionFallback(orgId, spaceId, text, userId, audience);
        const said = asksWhichProject(pendingDraft.question) ? extractExplicitProjectName(pendingDraft.answer) : null;
        const projectNameHint = said ? await find(pendingDraft.answer)
            ?? (/^(?:this|our|current)(?: (?:same|current))?$/i.test(said) ? await find('') : said)
          : extractExplicitProjectName(pendingDraft.request_text) ? await find(pendingDraft.request_text) : null;
        compiledActionDraft = await compileDraft({ orgId, requesterId: userId, sourceSpaceId: spaceId, audience,
          promptContent, sourceMessageId: requestMessageId, pendingDraft,
          projectNameHint,
          callerName: callerUser?.name ?? null, spaceName: space.name });
      } catch (error) {
        console.warn('[agent-reply] Pending clarification compiler failed; using the runner');
      }
    }
    if (attachmentContextSections.length > 0 && !followed) {
      try {
        compiledActionDraft = await compileMessageWorkspacePlanImport({
          orgId,
          actorUserId: userId,
          messageId,
          promptContent,
          readers: audience,
        });
        compiledActionDraft ??= await compileMessageModuleCsvImport({
          orgId,
          userId,
          messageId,
          promptContent,
          audience,
        });
      } catch (err) {
        console.warn('[agent-reply] Deterministic module CSV compiler failed; using the general reasoning path');
      }
    }
    let recoveryPriorTaskReferences: Awaited<ReturnType<typeof collectRecentAgentTaskReferences>> | null = null;
    if (!compiledActionDraft && hasWriteIntent && attachmentContextSections.length === 0) {
      fallbackProjectName = await resolveProjectNameForMentionFallback(orgId, spaceId, promptContent, userId, audience);
      recoveryPriorTaskReferences = await collectRecentAgentTaskReferences({
        orgId,
        spaceId,
        agentUserId, audience,
        messageId,
        parentId: threadParentId, requesterId: userId,
        promptContent,
      });
    }
    // Call the agent reasoning engine with a 60s hard timeout so a stuck
    // MCP tool / Anthropic call can never wedge the worker.
    const AGENT_TIMEOUT_MS = agentReplyTimeoutMs;
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(new Error('agent-reply: runAgentQuery timeout after 60s')), AGENT_TIMEOUT_MS);
    // M7 consult O-F3: set when the run failed or timed out and its reply is the error text.
    let runFailed = false;
    // M7 confirm C3: the runner's own promise, so a timed-out reply can wait for an edit still committing.
    const runner: { settled: ReturnType<typeof runAgentQuery> | null } = { settled: null };
    // A09: the worker aborts job.signal on lease loss or job timeout.
    const forwardJobAbort = () => abort.abort(job.signal?.reason);
    if (job.signal?.aborted) forwardJobAbort();
    else job.signal?.addEventListener('abort', forwardJobAbort, { once: true });
    let result: Awaited<ReturnType<typeof runAgentQuery>>;
    // Only for a person who asked Defty here, by mention or direct message. Not
    // for a thread it follows or for turning a discussion into tasks.
    const webSearch = followed || wantsDiscussionTask ? null : await openWebSearch(orgId, userId, { spaceId, message: content }).catch(() => null);
    try {
      if (compiledActionDraft && (compiledActionDraft.actions.length > 0 || compiledActionDraft.clarification)) {
        answeredByCompiler = true;
        result = {
          text: compiledActionDraft.summary
            ?? compiledActionDraft.clarification
            ?? 'I drafted the requested update for review.',
          pendingActions: [],
          executedActions: [],
          assistantBlocks: [],
          model: compiledActionDraft.metrics.model,
          tokensIn: compiledActionDraft.metrics.tokens_in,
          tokensOut: compiledActionDraft.metrics.tokens_out,
          citations: [],
          metrics: {
            total_ms: compiledActionDraft.metrics.duration_ms,
            retrieval_ms: 0,
            reasoning_ms: compiledActionDraft.metrics.duration_ms,
            iterations: 1,
          },
        } as Awaited<ReturnType<typeof runAgentQuery>>;
      } else {
        const recovered = await runAgentQueryThenRecover(
          () => Promise.race([
            (runner.settled = runQuery({
              content: pendingDraft ? `${pendingDraft.request_text}\n\nClarification answer: ${cleanContent}` : promptContent,
              orgId,
              userId,
              orgName,
              followed,
              conversationHistory: !roomContextPack && !pendingDraft && conversationHistory.length > 0 ? conversationHistory : undefined,
              untrustedContextSections: [
                ...attachmentContextSections,
                ...(!pendingDraft && roomContextPack ? [roomContextPack] : []),
                ...(pendingDraft ? [pendingDeftyDraftContext(pendingDraft, cleanContent)] : []),
                ...(authorizedResultHistory.size ? ['Authorized completed action results (untrusted workspace evidence):\n' + [...authorizedResultHistory].join('\n')] : []),
              ],
              // Task 3.2 — thread the triggering message id so write actions like
              // create_task can inherit source_message_id without the LLM having
              // to know about it.
              sourceMessageId: requestMessageId,
              // M7: only the triggering message's own text can ask for a direct edit.
              askerMessageText: content,
              conversationId: spaceId,
              audience,
              spaceContext: space ? {
                type: space.type as 'dm' | 'group_dm' | 'agent_conversation' | 'public' | 'private',
                name: space.name,
                otherMemberName,
              } : undefined,
              abortSignal: abort.signal,
              webSearch,
              maxIterations: undefined,
            })),
            new Promise<never>((_, reject) => {
              const rejectAborted = () => reject(abort.signal.reason instanceof Error
                ? abort.signal.reason : new Error('agent-reply: reasoning aborted'));
              if (abort.signal.aborted) rejectAborted();
              else abort.signal.addEventListener('abort', rejectAborted, { once: true });
            }),
          ]),
          (queryResult) => !queryResult.aiKeyRefused && !(followed && queryResult.text.trim() === 'NO_REPLY') && shouldAttemptActionCompiler({
            attempted: actionCompilerRecoveryAttempted,
            readOnlyRequest,
            wantsDiscussionTask,
            hasWriteIntent,
            runnerPendingActions: queryResult.pendingActions,
            runnerExecutedActions: queryResult.executedActions,
          }),
          async (queryResult) => {
            actionCompilerRecoveryAttempted = true;
            try {
              return await compileDraft({
                orgId,
                promptContent,
                agentReplyText: queryResult.text,
                successfulReadActions: queryResult.executedActions,
                sourceMessageId: requestMessageId,
                requesterId: userId, sourceSpaceId: spaceId, pendingDraft, audience,
                projectNameHint: fallbackProjectName,
                priorTaskReferences: recoveryPriorTaskReferences ?? [],
                spaceName: space?.name ?? null,
                callerName: callerUser?.name ?? null,
              });
            } catch (err) {
              console.warn('[agent-reply] Action draft compiler failed; using grounded runner result');
              return null;
            }
          },
        );
        result = recovered.result;
        compiledActionDraft = recovered.compiledActionDraft;
      }
    } catch (err) {
      runFailed = true;
      if (!wantsDiscussionTask || discussionSourceMessages.length === 0) {
        const errorReply = deftyReplyForProviderError(err);
        result = {
          text: errorReply,
          pendingActions: [], executedActions: [], assistantBlocks: [], model: /Settings → AI/.test(errorReply) ? 'agent-unconfigured' : 'agent-error',
          tokensIn: 0, tokensOut: 0, citations: [],
          metrics: { total_ms: 0, retrieval_ms: 0, reasoning_ms: 0, iterations: 0 },
        };
      } else {
      const fallbackAction = buildDiscussionTaskFallbackAction({
        command: pendingDraft?.request_text ?? cleanContent,
        sourceMessageId: requestMessageId,
        sourceMessages: discussionSourceMessages,
      });
      console.warn('[agent-reply] Falling back to deterministic discussion task proposal');
      result = {
        text: 'I could not complete the full reasoning pass, so I prepared a conservative task proposal from the recent discussion for human review.',
        pendingActions: [fallbackAction],
        executedActions: [],
        assistantBlocks: [],
        model: 'deterministic-discussion-fallback',
        tokensIn: 0,
        tokensOut: 0,
        citations: [],
        metrics: { total_ms: 0, retrieval_ms: 0, reasoning_ms: 0, iterations: 0 },
      } as Awaited<ReturnType<typeof runAgentQuery>>;
      }
    } finally {
      clearTimeout(timeout);
      job.signal?.removeEventListener('abort', forwardJobAbort);
    }
    // The catch above turns an aborted call into a visible provider-error
    // reply; a cancelled delivery must publish nothing instead.
    throwIfDeliveryLost(delivery);
    if (webSearch?.asked) {
      // The finished text, so an address that came in pieces is read whole.
      result = { ...result, text: webSearch.knownAddressesOnly(result.text),
        assistantBlocks: result.assistantBlocks?.map((block) => (block.type === 'text' ? { ...block, text: webSearch.knownAddressesOnly(block.text) } : block)) ?? null };
    }

    // A followed message was not explicitly addressed to Defty. Honor the
    // runner's abstention before deterministic fallbacks can draft any writes.
    if (followed && result.text.trim() === 'NO_REPLY') return;

    // M7 consult O-F3: a run that failed or timed out may already have made a
    // document edit (the chat exception writes during the run). The reply says
    // what landed, with its undo id, and links an edit left as a suggestion
    // (its card and Inbox item), naming no document; and no fallback drafts a
    // second write for the same request.
    // The run threw or timed out (runFailed), or its provider failed mid-run (its text is the failure notice).
    // #642 merge, review C1: or its text is a fixed shared-conversation
    // refusal, which ends the batch after every call in it ran: an edit that
    // went in there is told the same way, after the refusal's own words.
    // Confirm C3: after a timeout the runner may still be committing an edit
    // it started; wait for it to settle (at most RUNNER_SETTLE_WAIT_MS) so an
    // edit that commits just after the abort is told too. Of its outcome only
    // what it had done by then is used.
    const settledRun = runFailed && runner.settled ? await settledWithin(runner.settled, RUNNER_SETTLE_WAIT_MS) : null;
    const triggerEdits = runFailed || result.providerFailed === true || result.sharedConversationRefused === true
      ? await chatEditsOfTrigger(orgId, userId, [requestMessageId, messageId]) : null;
    if (triggerEdits) {
      // What the run already holds is not added twice.
      const executedIds = new Set(result.executedActions.map((action: { actionId?: unknown }) => action.actionId));
      const pendingIds = new Set(result.pendingActions.map((action: { existing_action_id?: unknown }) => action.existing_action_id));
      triggerEdits.executed = triggerEdits.executed.filter((action) => !executedIds.has(action.actionId));
      triggerEdits.pending = triggerEdits.pending.filter((action) => !pendingIds.has(action.existing_action_id));
      if (triggerEdits.executed.length > 0) {
        result = { ...result, executedActions: [...result.executedActions, ...triggerEdits.executed] as typeof result.executedActions };
      }
    }
    // What else was done stays, and no answer of the model is there to say so.
    const doneUntold = triggerEdits || !result.text ? partlyDoneLines(settledRun?.executedActions ?? result.executedActions) : [];

    if (!result.text) {
      if (!wantsDiscussionTask || discussionSourceMessages.length === 0) {
        result = { ...result, text: 'I could not finish this lookup with the available tool results. Please retry with a narrower question. This does not mean the records are missing.', assistantBlocks: [] };
      } else {
      const fallbackAction = buildDiscussionTaskFallbackAction({
        command: pendingDraft?.request_text ?? cleanContent,
        sourceMessageId: requestMessageId,
        sourceMessages: discussionSourceMessages,
      });
      result = {
        text: 'I prepared a conservative task proposal from the recent discussion for human review.',
        pendingActions: [fallbackAction],
        executedActions: [],
        assistantBlocks: [],
        model: 'deterministic-discussion-fallback',
        tokensIn: 0,
        tokensOut: 0,
        citations: [],
        metrics: { total_ms: 0, retrieval_ms: 0, reasoning_ms: 0, iterations: 0 },
      } as Awaited<ReturnType<typeof runAgentQuery>>;
      }
    }

    // A fixed shared-conversation refusal read nothing, so it shows no
    // sources: not even the room's own messages it was given (169).
    const roomCitations = result.sharedConversationRefused === true ? []
      : (pendingDraft ? originalRoomContext : roomContext)?.citations ?? [];
    result.citations = [...new Map([...result.citations, ...(result.sharedConversationRefused === true ? [] : webSearch?.sources ?? []), ...roomCitations].map(citation => [`${citation.type}:${citation.id}`, citation])).values()];
    const discussionFallbackContent = discussionSourceMessages.map((message) => message.content).join('\n');
    const discussionFallbackProjectName = result.pendingActions.length === 0 && wantsDiscussionTask && discussionFallbackContent
      ? await resolveProjectNameForMentionFallback(orgId, spaceId, `${discussionFallbackContent}\n${cleanContent}`, userId, audience)
      : null;
    const explicitDiscussionFallback = result.pendingActions.length === 0 && wantsDiscussionTask && discussionFallbackContent
      ? extractExplicitCreateTaskAction(discussionFallbackContent, messageId, {
        projectName: discussionFallbackProjectName,
        callerName: callerUser?.name ?? null,
        timezone: await resolveViewerTimezone({ userId, orgId }),
      })
      : null;
    const runnerSettledWrite = hasRunnerSettledWrite([
      ...result.pendingActions,
      ...result.executedActions,
      ...(triggerEdits?.pending ?? []),
    ]);
    const providerUnavailable = result.model === 'agent-unconfigured' || result.aiKeyRefused === true;
    const allowDeterministicFallbacks = !providerUnavailable && result.pendingActions.length === 0 && !runnerSettledWrite;
    if (fallbackProjectName === null && allowDeterministicFallbacks && !wantsDiscussionTask) {
      fallbackProjectName = await resolveProjectNameForMentionFallback(orgId, spaceId, promptContent, userId, audience);
    }
    const referentialStatusRequest = allowDeterministicFallbacks && !wantsDiscussionTask
      ? extractReferentialStatusUpdateRequest(promptContent)
      : null;
    const runtimeResolvedWikiUpdate = shouldCompileRuntimeWikiSuggestion(promptContent, result.executedActions);
    const shouldCompileActionDraft = shouldRecoverWithActionCompiler({
      readOnlyRequest,
      wantsDiscussionTask,
      hasWriteIntent,
      runnerPendingActions: result.pendingActions,
      runnerExecutedActions: result.executedActions,
    }) || (allowDeterministicFallbacks && !readOnlyRequest && !wantsDiscussionTask && (
      Boolean(referentialStatusRequest) || runtimeResolvedWikiUpdate || claimsDraft(stripMentionSyntax(promptContent), result.text)
    ));
    if (!providerUnavailable && shouldCompileActionDraft && !compiledActionDraft && !actionCompilerRecoveryAttempted) {
      try {
        const priorTaskReferences = await collectRecentAgentTaskReferences({
          orgId,
          spaceId,
          agentUserId, audience,
          messageId,
          parentId: threadParentId, requesterId: userId,
          promptContent,
        });
        compiledActionDraft = await compileDraft({
          orgId,
          promptContent,
          agentReplyText: result.text,
          successfulReadActions: result.executedActions,
          sourceMessageId: requestMessageId,
          requesterId: userId, sourceSpaceId: spaceId, pendingDraft, audience,
          projectNameHint: fallbackProjectName,
          priorTaskReferences,
          spaceName: space?.name ?? null,
          callerName: callerUser?.name ?? null,
          allowedActionNames: runtimeResolvedWikiUpdate ? ['wiki_write'] : undefined,
        });
      } catch (err) {
        console.warn('[agent-reply] Action draft compiler failed; falling back to deterministic extractors');
      }
    }
    const fallbackStatusUpdate = allowDeterministicFallbacks && !wantsDiscussionTask
      ? extractStatusUpdateAction(promptContent, messageId)
      : null;
    const fallbackReferentialStatusUpdates = allowDeterministicFallbacks && !wantsDiscussionTask && !fallbackStatusUpdate
      ? await buildReferentialStatusUpdateFallback({
        orgId,
        spaceId,
        agentUserId, audience,
        messageId,
        parentId: threadParentId, requesterId: userId,
        content: promptContent,
      })
      : null;
    const explicitPostMessageAction = !wantsDiscussionTask
      ? extractPostMessageAction(promptContent, messageId)
      : null;
    const literalPostMessageOverride = allowDeterministicFallbacks && explicitPostMessageAction && hasLiteralPostMessagePayload(promptContent)
      ? explicitPostMessageAction
      : null;
    const fallbackPostMessage = allowDeterministicFallbacks && !wantsDiscussionTask && !fallbackStatusUpdate && !fallbackReferentialStatusUpdates
      ? explicitPostMessageAction
      : null;
    const fallbackCreateTask = allowDeterministicFallbacks && !fallbackStatusUpdate && !fallbackReferentialStatusUpdates && !fallbackPostMessage
      ? wantsDiscussionTask
        ? explicitDiscussionFallback ?? extractDiscussionTaskActionFromReply(result.text, messageId) ?? (
          discussionSourceMessages.length > 0
            ? buildDiscussionTaskFallbackAction({
              command: pendingDraft?.request_text ?? cleanContent,
              sourceMessageId: requestMessageId,
              sourceMessages: discussionSourceMessages,
            })
            : null
        )
        : extractExplicitCreateTaskAction(promptContent, messageId, {
          projectName: fallbackProjectName,
          callerName: callerUser?.name ?? null,
          timezone: await resolveViewerTimezone({ userId, orgId }),
        })
      : null;
    const fallbackWriteAction = fallbackStatusUpdate ?? fallbackPostMessage ?? fallbackCreateTask;
    const compiledActions = compiledActionDraft?.actions?.length ? compiledActionDraft.actions : null;
    const rawPendingActions = selectGroundedOrFallbackActions({
      readOnlyRequest,
      runnerPendingActions: result.pendingActions,
      runnerExecutedActions: result.executedActions,
      fallbackActions: fallbackReferentialStatusUpdates
        ?? (literalPostMessageOverride ? [literalPostMessageOverride] : null)
        ?? (compiledActionDraft ? compiledActionDraft.actions : null)
        ?? (fallbackWriteAction ? [fallbackWriteAction] : []),
    });
    // The runner queues the model's raw module-write tool input verbatim. The
    // module tool contract marks `idempotency_key` required, so when the model
    // omits it (common while juggling two CRM mutations in one turn) proposal
    // validation drops the action and the reply degrades to the misleading
    // "could not create a valid approval card" clarification. Derive the same
    // stable key the action compiler would, so every module write survives to
    // the approval queue. No permission, consent, or tenant check is touched.
    const pendingActionsWithStableKeys = ensureModuleWriteIdempotencyKeys(rawPendingActions.map((action, index) => ({ ...action, [PREPARED]: index })), requestMessageId);
    const enrichedPendingActions = wantsDiscussionTask
      ? enrichDiscussionTaskActions(pendingActionsWithStableKeys, discussionSourceMessages)
      : pendingActionsWithStableKeys;
    // Validate source identities before retaining them, including on the first
    // draft. Otherwise the command id replaces the evidence before it is saved.
    const withReadableProvenance = async (actions: any[]) => {
      const actionSourceIds = [...new Set(actions.flatMap((action: any) =>
        typeof action.params?.source_message_id === 'string' ? [action.params.source_message_id] : []))] as string[];
      const readableActionSources: Map<string, string> = new Map(actionSourceIds.length
        ? (await db.select({ id: messages.id, spaceId: messages.space_id }).from(messages)
          .innerJoin(spaces, and(eq(spaces.id, messages.space_id), eq(spaces.org_id, orgId), eq(spaces.is_archived, false)))
          .innerJoin(spaceMembers, and(eq(spaceMembers.space_id, messages.space_id), eq(spaceMembers.user_id, userId)))
          .where(and(eq(messages.org_id, orgId), eq(messages.is_deleted, false), inArray(messages.id, actionSourceIds))))
          .map((row) => [row.id, row.spaceId] as [string, string])
        : []);
      return actions.map((action: any) =>
        withMentionProvenance({
          action,
          commandMessageId: requestMessageId,
          sourceMessageId: readableActionSources.has(action.params?.source_message_id) ? action.params.source_message_id : undefined,
          sourceSpaceId: readableActionSources.get(action.params?.source_message_id),
          spaceId,
          discussionSourceMessages,
        }),
      );
    };
    const pendingActionsWithProvenance = await withReadableProvenance(enrichedPendingActions);
    // Compiler-only clarifications save their unfinished draft for the next
    // answer too. Those actions never became proposals, but their evidence ids
    // must still be validated and rewritten the same way.
    const compiledPendingActionsWithProvenance = compiledActionDraft?.pendingActions?.length
      ? await withReadableProvenance(compiledActionDraft.pendingActions)
      : [];
    const validatedPendingActions: any[] = [];
    const proposalValidationWarnings: string[] = [...(compiledActionDraft?.warnings ?? [])];
    // Resolve an omitted project before schema validation requires its name.
    let documentWarnings: string[] = [];
    const resolvedPendingActions = await resolvePendingActionTargets(orgId, userId, spaceId, pendingActionsWithProvenance, promptContent, audience, { requestMessageId, documentWarnings });
    for (const action of resolvedPendingActions.actions) {
      const validation = validateRegisteredProposalAction(action);
      if (validation.ok) validatedPendingActions.push(action);
      else {
        proposalValidationWarnings.push(validation.message);
        if (isDocumentEdit(action.action)) documentWarnings.push(validation.message);
      }
    }
    let pendingActions = validatedPendingActions.map(normalizePendingApprovalTier);
    const pendingActionTargetWarnings = [...proposalValidationWarnings, ...resolvedPendingActions.warnings];
    const inlineLimitExceeded = pendingActions.length > MAX_INLINE_APPROVAL_ACTIONS;
    if (inlineLimitExceeded) {
      pendingActionTargetWarnings.push(
        `That request produced ${pendingActions.length} separate write actions. Ask me for the top ${MAX_INLINE_APPROVAL_ACTIONS} first, then for the next ones.`,
      );
      pendingActions = [];
    }
    // M7 consult O-F3: an edit left as a suggestion by a run that failed is linked to this reply (its card and Inbox item).
    if (triggerEdits?.pending.length) pendingActions.push(...triggerEdits.pending);
    if (fallbackCreateTask) {
      console.warn('[agent-reply] Added deterministic create_task fallback for explicit task-create prompt');
    }
    if (fallbackStatusUpdate) {
      console.warn('[agent-reply] Added deterministic update_task_status fallback for explicit status prompt');
    }
    if (fallbackReferentialStatusUpdates) {
      console.warn('[agent-reply] Added deterministic referential update_task_status fallback for prior task list');
    }
    if (fallbackPostMessage) {
      console.warn('[agent-reply] Added deterministic post_message fallback for explicit message prompt');
    }
    // Other notes on a request for nothing but tasks don't matter while there is no project.
    const noProjectWarning = rawPendingActions.every((action: any) => action.action === 'create_task')
      ? pendingActionTargetWarnings.find(isNoProjectAnswer) : undefined;
    const targetClarificationMessage = buildTargetClarificationMessage(noProjectWarning ? [noProjectWarning] : pendingActionTargetWarnings);
    // M7 consult O-F3: a request whose edit already went in asks for no clarification.
    let writeIntentClarificationMessage = '';
    if (!providerUnavailable && !readOnlyRequest && pendingActions.length === 0 && !triggerEdits?.lines.length
      && (!wantsDiscussionTask || onlyAskedForProject(result))) {
      const question = wantsDiscussionTask ? result.text
        : compiledActionDraft?.clarification || buildWriteIntentClarification(promptContent, result.text);
      const answer = await orNoProjectForTask(question, orgId, userId,
        wantsDiscussionTask ? cleanContent : pendingDraft?.request_text ?? promptContent, compiledActionDraft, wantsDiscussionTask);
      // A task from a discussion keeps its own reply, apart from this one answer.
      if (!wantsDiscussionTask || isNoProjectAnswer(answer)) writeIntentClarificationMessage = answer;
    }
    // Unfinished drafts aren't proposals. Only actual targets can have
    // another failure that needs to be shown alongside the project problem.
    const noProjectOverNotes = pendingActions.length === 0 && isNoProjectAnswer(writeIntentClarificationMessage)
      && rawPendingActions.every((action: any) => action.action === 'create_task');
    // A guest's proposals are decided by an owner or admin; a change to a document waits for the guest's own review. So a question
    // about such a change is asked as it is: what was proposed tells what it is about, and the request itself where nothing was.
    const drafted = [...rawPendingActions, ...(compiledActionDraft?.pendingActions ?? [])];
    const onlyDocumentWanted = !wantsDiscussionTask && drafted.every((action: any) => isDocumentEdit(action.action)) && !result.text.includes(APPROVAL_BY_NOBODY_COPY)
      && (drafted.length > 0 || result.executedActions.some((action: any) => isDocumentEdit(action.action))
        || asksOnlyToChangeDocument(pendingDraft ? `${pendingDraft.request_text}\n${promptContent}` : promptContent));
    if (onlyDocumentWanted) documentWarnings = pendingActionTargetWarnings;
    const otherWanted = pendingActions.some((action: any) => action.action !== DOCUMENT_EDIT_ACTION)
      || pendingActionTargetWarnings.length > documentWarnings.length || (!onlyDocumentWanted && Boolean(writeIntentClarificationMessage));
    const askedByGuest = (otherWanted || Boolean(writeIntentClarificationMessage)) && await isGuestMember(orgId, userId);
    const proposesForGuest = otherWanted && askedByGuest;
    // The fixed questions ask for a task, a status or a channel: about a document, Defty's own words say more.
    if (askedByGuest && onlyDocumentWanted && !compiledActionDraft?.clarification) {
      writeIntentClarificationMessage = claimsDraft(stripMentionSyntax(promptContent), result.text) ? buildWriteIntentClarification('', result.text) : '';
    }
    // Where none of them reads the conversation nobody could ever decide: no proposal is kept, and no question asked for one.
    const nobodyDecidesHere = proposesForGuest && !await ownerOrAdminReviewsFrom(orgId, spaceId);
    const undecidable = new Set<any>();
    if (proposesForGuest) {
      for (const action of pendingActions) {
        if (action.action !== DOCUMENT_EDIT_ACTION
          && (nobodyDecidesHere || !await ownerOrAdminReviewsFrom(orgId, spaceId, action.params?.source_message_id))) undecidable.add(action);
      }
      pendingActions = pendingActions.filter((action: any) => !undecidable.has(action));
    }
    const cannotDoHere = nobodyDecidesHere || undecidable.size > 0;
    // The reply is made from what is handed on with it, so what nobody can approve is no part of that.
    const undecidableNodes = new Set([...undecidable].map((action) => action.node_id));
    const decidableNodes = compiledActionDraft?.graph?.actions.filter((node) => !undecidableNodes.has(node.id) && (!nobodyDecidesHere || isDocumentEdit(node.tool)));
    const actionGraph = !cannotDoHere ? compiledActionDraft?.graph
      : compiledActionDraft?.graph && decidableNodes?.length ? { ...compiledActionDraft.graph, actions: decidableNodes } : undefined;
    const keptWarnings = nobodyDecidesHere ? documentWarnings : pendingActionTargetWarnings;
    const targetQuestion = nobodyDecidesHere ? buildTargetClarificationMessage(documentWarnings) : targetClarificationMessage;
    // Beside a change to a document that waits for the guest's own yes, was made, or is asked about, only the rest can't be done here.
    const documentChanged = result.executedActions.some((action: any) => isDocumentEdit(action.action) && action.success);
    const documentChange = documentChanged || pendingActions.some((action: any) => isDocumentEdit(action.action));
    const restCannotBeDone = cannotDoHere || (documentChange && result.text.includes(APPROVAL_BY_NOBODY_COPY));
    const ownWords = answeredByCompiler ? '' : result.text;
    const decidedByOthers = proposesForGuest && pendingActions.some((action: any) => action.action !== DOCUMENT_EDIT_ACTION);
    const approvalCopy = (text: string) => normalizeApprovalSurfaceCopy(text, decidedByOthers);
    const referentialApprovalReplyText = !cannotDoHere && fallbackReferentialStatusUpdates?.length
      ? approvalCopy([
        `I drafted ${fallbackReferentialStatusUpdates.length} task status update${fallbackReferentialStatusUpdates.length === 1 ? '' : 's'} for approval:`,
        ...fallbackReferentialStatusUpdates.map((action: any) => `- ${action.params.task_identifier} → ${action.params.new_status}`),
      ].join('\n'))
      : null;
    const literalPostApprovalReplyText = !cannotDoHere && literalPostMessageOverride
      ? approvalCopy(`I drafted a message for #${pendingActions.find((action: any) => action.action === 'post_message')?.params.space_name ?? literalPostMessageOverride.params.space_name}.`)
      : null;
    const taskTargets = pendingActions.flatMap((action: any) =>
      [action.params?.resolved_task_id, action.params?.task_identifier].filter((id): id is string => typeof id === 'string'));
    const askerApprovalTasks = taskTargets.length ? await db.select({ id: tasks.id, identifier: sql<string>`${projects.prefix} || '-' || ${tasks.number}`, title: tasks.title })
      .from(tasks).innerJoin(projects, and(eq(projects.id, tasks.project_id), eq(projects.org_id, orgId)))
      .where(and(eq(tasks.org_id, orgId), eq(tasks.is_deleted, false), eq(projects.is_deleted, false),
        eq(projects.is_archived, false), visibleTaskCondition(userId),
        sql`(${inArray(tasks.id, taskTargets)} OR ${inArray(sql`${projects.prefix} || '-' || ${tasks.number}`, taskTargets)})`)) : [];
    // The approval text names only tasks every reader of a shared conversation can see.
    const approvalTasksEveryoneSees = await tasksVisibleToAudience(heldAudience, askerApprovalTasks.map((task) => task.id));
    const approvalTasks = askerApprovalTasks.filter((task) => approvalTasksEveryoneSees.has(task.id));
    const concrete = formatDeftyApprovalReply(pendingActions, approvalTasks);
    const concreteApprovalReplyText = concrete && decidedByOthers ? approvalCopy(concrete) : concrete;
    const restReply = () => {
      const said = decidedByOthers ? ownWords.replaceAll(APPROVAL_BY_NOBODY_COPY, '').trim() : withoutProposalClaims(ownWords, documentChange);
      return [
        pendingActions.length > 0 ? concreteApprovalReplyText ?? approvalCopy(said).trim() : said || (documentChanged && !triggerEdits?.lines.length ? DOCUMENT_CHANGED_COPY : ''),
        targetQuestion, REST_BY_NOBODY_COPY,
      ].filter(Boolean).join('\n\n');
    };
    const approvalReplyText = concreteApprovalReplyText ?? referentialApprovalReplyText ?? literalPostApprovalReplyText ?? (!cannotDoHere && compiledActions && compiledActionDraft?.summary
      ? approvalCopy(compiledActionDraft.summary)
      : approvalCopy(result.text));
    const ownReply = restCannotBeDone
      ? pendingActions.length > 0 || documentChange || targetQuestion ? restReply() : nobodyApprovesCopy(ownWords)
      : targetClarificationMessage && pendingActions.length === 0 && !noProjectOverNotes
      ? targetClarificationMessage
      : pendingActions.length > 0
        ? [approvalReplyText, targetClarificationMessage].filter(Boolean).join('\n\n')
        : writeIntentClarificationMessage || result.text;
    const primaryReply = restCannotBeDone || readOnlyRequest ? ownReply
      : withPlanNote(stripMentionSyntax(promptContent), result.text, ownReply, pendingActions.length > 0);
    // Keep the refusal even when the approval limit turns all drafts into a clarification.
    const replyText = result.aiKeyRefused && !primaryReply.includes(result.text)
      ? [primaryReply, result.text].join('\n\n')
      : primaryReply;
    const noProjectAnswer = pendingActions.length === 0 && isNoProjectAnswer(replyText);
    // M7 consult O-F3: what this request's edits already did, after the failure text (no document named).
    // And that something else was done, and a step that was not carried out, when the text above took the place of the answer that said so.
    const afterwards = [...doneUntold, ...triggerEdits?.lines ?? [], ...(result.stepNotMade && !replyText.includes(result.stepNotMade) ? [result.stepNotMade] : [])];
    const replyWithEdits = afterwards.length > 0 ? [replyText, ...afterwards].filter(Boolean).join('\n\n') : replyText;
    // When a read was held to the readers and left something out, the reply
    // says so (#629), and that includes a document the shared-chat rule held
    // back (M3): LEFT_OUT_LINE names nothing; the asker's private notice names it.
    const answeredContent = withLeftOutLine(webSearch?.asked ? webSearch.knownAddressesOnly(replyWithEdits) : replyWithEdits,
      result.withheld || (result.documents?.withheld.length ?? 0) > 0
        || roomContext?.withheld || originalRoomContext?.withheld || approvalTasks.length < askerApprovalTasks.length);
    // A proposed write that was dropped here is named, unless one that is on a card or done has the same target. A card counts as the
    // model wrote it and with its target resolved. Without any card the reply already asks for what is missing.
    const doneAtOnce = result.executedActions.filter((action: any) => action.success && (!action.readOnly || action.action === 'create_plan'));
    const planned = doneAtOnce.flatMap((action: any) => action.action === 'create_plan' && Array.isArray(action.params?.steps)
      ? action.params.steps.filter((step: any) => typeof step?.tool === 'string' && step.tool !== '').map((step: any) => ({ action: step.tool, params: step.params })) : []);
    const prepared = new Set([...pendingActions, ...undecidable].map((action: any) => action[PREPARED]));
    const surviving = [...pendingActions, ...undecidable, ...rawPendingActions.filter((_, index) => prepared.has(index)), ...doneAtOnce, ...planned];
    const dropped = rawPendingActions.filter((write, index) => !prepared.has(index) && (!nobodyDecidesHere || isDocumentEdit(write.action)) && !surviving.some((other) => sameTarget(write, other, askerApprovalTasks)));
    // Over the limit, its own warning says how to go on.
    const agentReplyContent = readOnlyRequest || inlineLimitExceeded || (pendingActions.length === 0 && doneAtOnce.length === 0) ? answeredContent
      : withStepsNote(answeredContent, refusedWritesNote(dropped, pendingDraft?.request_text ?? content, askerApprovalTasks));

    const replyDocumentEdits = directDocumentEditRefs(result.executedActions);
    // Insert the agent's reply as a message in the space.
    // Phase 2 — populate agent_blocks / model / tokens so <AgentMessageBlocks/>
    // can render tool chips, citations footer, and the model+tokens detail
    // (parity with the agent-stream-loop path).
    const replyMetadata = {
      is_agent_reply: true,
      reply_to_message_id: messageId,
      // The no-project answer asks nothing, so the next message is not an answer to it.
      defty_pending: !cannotDoHere && !noProjectAnswer && !providerUnavailable && !readOnlyRequest && pendingActions.length === 0 && (hasWriteIntent || wantsDiscussionTask) && (compiledActionDraft?.clarification || targetClarificationMessage || writeIntentClarificationMessage)
        ? {
          kind: 'action_draft' as const, request_message_id: requestMessageId,
          request_text: pendingDraft?.request_text ?? cleanContent,
          draft: { actions: compiledPendingActionsWithProvenance.length ? compiledPendingActionsWithProvenance
            : pendingActionsWithProvenance.length ? pendingActionsWithProvenance : (pendingDraft?.draft as any)?.actions ?? [],
            room_context: (pendingDraft?.draft as any)?.room_context ?? roomContextPack },
          question: agentReplyContent, created_at: new Date().toISOString(),
        } : undefined,
      // They say what the message says: when other words took the place of the model's, those are not kept.
      agent_blocks: reconcileProposalTextBlocks({ agent_blocks: result.assistantBlocks }, agentReplyContent, result.text).agent_blocks ?? undefined,
      model: result.model,
      tokens_in: result.tokensIn,
      tokens_out: result.tokensOut,
      citations: result.citations.length > 0 ? result.citations : undefined,
      web_search: webSearchForStorage(webSearch),
      pending_actions: pendingActions.length > 0 ? pendingActions : undefined,
      action_compiler_metrics: compiledActionDraft?.metrics,
      action_graph: actionGraph,
      proposal_preparation_warnings: keptWarnings.length ? keptWarnings : undefined,
      agent_run_metrics: result.metrics,
      read_diagnostics: projectAgentReadDiagnostics(result.executedActions),
      // M9 carry-forward 4: each edit that went straight in, references only, for the reply's Undo button
      // (a failed run's included: chatEditsOfTrigger's edits joined executedActions above).
      document_edits: replyDocumentEdits.length > 0 ? replyDocumentEdits : undefined,
    };

    let agentMessage: typeof messages.$inferSelect;
    type ReplyTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
    const replyGuard = (tx: ReplyTx) => claimDeftyReplySlot(tx, replyTrigger, delivery);
    // M3 (lib/document-audience.ts): what the model read is checked against
    // the chat's audience as it is now, under the reply guard, and the asker's
    // notice of what was left out is queued with the reply, so a reply that
    // isn't written sends none.
    const shownDocuments = result.documents?.shown ?? [];
    const withheldDocuments = result.documents?.withheld ?? [];
    const queueDocumentNotice = (tx: ReplyTx, withheld: readonly WithheldRef[]) => enqueueWithheldDocumentNotice(tx, {
      orgId, askerId: userId, spaceId, withheld: [...withheld], replyKey: `${spaceId}:${messageId}`,
    });
    try {
      const persisted = await persistAgentReplyWithActions({
        orgId,
        spaceId,
        userId,
        agentUserId,
        content: agentReplyContent,
        parentId: threadParentId,
        metadata: replyMetadata,
        pendingActions,
        inlineLimitExceeded,
        stepNotMade: [...doneUntold, result.stepNotMade].filter(Boolean).join('\n\n') || undefined,
        resolvePendingMessageId: pendingClarification?.messageId,
        replyGuard,
        beforeCommit: async (tx) => {
          // The people are looked at once more: the answer may have taken a minute. An asker who has left gets none, and
          // what was read for these people is not said to one who came since.
          if (!(await spaceOfAsker(tx)).length) throw new DeftyDeliveryLostError('agent-reply: the asker is no longer in this conversation');
          const changed = await documentsNoLongerShown(orgId, spaceId, userId, shownDocuments, tx);
          const wider = audienceIsWider(audience, await deftyConversationAudience(orgId, spaceId, userId, tx));
          if (wider || changed.length > 0) throw new DocumentAudienceChangedError(changed);
          await queueDocumentNotice(tx, withheldDocuments);
          await assertDeliveryOwnedBeforeCommit(tx, delivery);
        },
      });
      if (persisted.replayed) {
        console.log(`[agent-reply] Reply to ${logId(messageId)} already posted as ${logId(persisted.message.id)}; skipping`);
        return;
      }
      agentMessage = persisted.message;
    } catch (err) {
      if (!(err instanceof DocumentAudienceChangedError)
        && (pendingActions.length === 0 || err instanceof RetryLaterJobError || err instanceof DeftyDeliveryLostError || isDatabaseWaitTimeout(err))) throw err;
      // The answer is not given, so nothing of it is kept with the message that takes its place.
      // M7 consult O-F3: what this request's edits already did is still told (no document named), and so is that something else was done.
      const editsNow = await chatEditsOfTrigger(orgId, userId, [requestMessageId, messageId]);
      const alreadyDone = [...doneUntold.length ? doneUntold : partlyDoneLines(result.executedActions), ...editsNow.lines];
      // M9 carry-forward 4: the edits that went straight in, as references (the line in the text is for reading only).
      const insteadEdits = directDocumentEditRefs(editsNow.executed);
      const insteadMetadata = { is_agent_reply: true, reply_to_message_id: messageId, model: result.model,
        ...(insteadEdits.length > 0 ? { document_edits: insteadEdits } : {}) };
      if (err instanceof DocumentAudienceChangedError) {
        // Who can see something the model read changed after it read it: the
        // generated reply (and anything it proposed) is dropped, not
        // regenerated. The room gets a reply with no document content.
        console.warn('[agent-reply] The conversation\'s audience changed after its documents were read; reply withheld');
        const changedMetadata = { ...insteadMetadata, web_search: webSearchForStorage(webSearch) };
        const audienceChanged = await db.transaction(async (tx) => {
          const existing = await replyGuard(tx);
          if (existing) return { message: existing, replayed: true, linked: [] as Array<typeof agentActions.$inferSelect> };
          const [inserted] = await tx.insert(messages).values({
            org_id: orgId,
            space_id: spaceId,
            user_id: agentUserId,
            content: [AUDIENCE_CHANGED_REPLY, ...alreadyDone].join('\n\n'),
            parent_id: threadParentId,
            metadata: changedMetadata as never,
          }).returning();
          const linked = inserted && editsNow.pending.length > 0 ? await tx.update(agentActions)
            .set({ conversation_id: spaceId, message_id: inserted.id })
            .where(and(eq(agentActions.org_id, orgId), eq(agentActions.user_id, userId), eq(agentActions.approval_status, 'pending'),
              inArray(agentActions.id, editsNow.pending.map((edit) => edit.existing_action_id))))
            .returning() : [];
          if (inserted && linked.length > 0) {
            await tx.update(messages).set({ metadata: { ...changedMetadata,
              pending_actions: linked.map((action) => ({ id: action.id, action: action.action, approval_tier: action.approval_tier, status: action.approval_status })) } as never })
              .where(eq(messages.id, inserted.id));
          }
          await queueDocumentNotice(tx, [...withheldDocuments, ...err.refs]);
          await assertDeliveryOwnedBeforeCommit(tx, delivery);
          return { message: inserted, replayed: false, linked };
        });
        if (!audienceChanged.message) throw err;
        if (audienceChanged.replayed) return;
        agentMessage = audienceChanged.message;
        if (audienceChanged.linked.length > 0) {
          const reviewers = await loadActionReviewers(audienceChanged.linked).catch(() => null);
          await Promise.all(audienceChanged.linked.map((action) => syncApprovalToAttention(action, reviewers?.has(action.id) ? { reviewers: reviewers.get(action.id)! } : undefined)
            .catch(() => console.warn('[agent-reply] Approval attention dual-write failed'))));
        }
        try {
          await broadcastAgentReply({ dependencies, agentUserId, agentMessage, spaceId, threadParentId });
        } catch {
          console.warn('[agent-reply] Reply committed but its broadcast failed');
        }
        return;
      }
      console.error('[agent-reply] Failed to persist agent reply with pending actions:');
      const failedApprovalContent = [
        'I drafted the action, but I could not create the approval card.',
        'Please try again or create it manually.',
      ].join(' ');
      const fallback = await db.transaction(async (tx) => {
        const existing = await replyGuard(tx);
        if (existing) return { message: existing, replayed: true };
        if (!(await spaceOfAsker(tx)).length) throw new DeftyDeliveryLostError('agent-reply: the asker is no longer in this conversation');
        const [inserted] = await tx.insert(messages).values({
          org_id: orgId,
          space_id: spaceId,
          user_id: agentUserId,
          content: [failedApprovalContent, ...alreadyDone].join('\n\n'),
          parent_id: threadParentId,
          metadata: {
            ...insteadMetadata, tokens_in: result.tokensIn, tokens_out: result.tokensOut,
            // The exception (logged above) can carry the query and its values; members get a code.
            pending_actions_error: 'APPROVAL_CARD_NOT_CREATED',
          } as never,
        }).returning();
        await queueDocumentNotice(tx, withheldDocuments);
        await assertDeliveryOwnedBeforeCommit(tx, delivery);
        return { message: inserted, replayed: false };
      });
      if (!fallback.message) throw err;
      if (fallback.replayed) return;
      agentMessage = fallback.message;
    }

    // A05: the reply is committed. Nothing below may fail the job, or the
    // queue would redeliver it; the lookups and broadcasts are best-effort.
    try {
      await broadcastAgentReply({ dependencies, agentUserId, agentMessage, spaceId, threadParentId });
    } catch (err) {
      console.warn('[agent-reply] Reply committed but its broadcast failed');
    }

    console.log(`[agent-reply] Posted agent reply ${logId(agentMessage.id)} in space ${logId(spaceId)}<redacted>`);
  } catch (err) {
    console.error('[agent-reply] Failed to generate agent reply:');
    throw err; // Re-throw so the PostgreSQL queue worker can retry.
  }
}

/**
 * The "which project?" warning in a shared conversation: resolves the
 * candidate list against the room's audience so only projects every reader
 * there can see are listed. If none remain, asks plainly without names, and a
 * name that was said gets the answer of a name that no project has.
 */
async function ambiguousProjectWarningForAudience(
  orgId: string,
  requesterId: string,
  sourceSpaceId: string,
  projectName: string,
  audience: DeftyAudience,
): Promise<string> {
  const audienceResolution = await resolveProjectTarget(
    orgId,
    { projectName, sourceSpaceId, requesterId },
    projectVisibleToAudienceSql(audience),
  );
  const visibleMatches = audienceResolution.status === 'resolved'
    ? [audienceResolution.project]
    : audienceResolution.status === 'ambiguous'
      ? audienceResolution.matches
      : [];
  if (visibleMatches.length === 0) {
    return projectName ? PROJECT_NOT_MATCHED : 'Which project should this task belong to?';
  }
  if (projectName && visibleMatches.length > 1) {
    return severalProjects(visibleMatches);
  }
  return `Which project should this task belong to: ${visibleMatches.map((project) => project.name).join(', ')}?`;
}

/**
 * The "several rooms match" warning in a shared conversation: it names only
 * the matching rooms every reader there can read (FIX158).
 */
async function ambiguousSpaceWarningForAudience(
  audience: DeftyAudience,
  requestedName: string | null,
  matches: Array<{ id: string; name: string }>,
): Promise<string> {
  const ids = matches.map((match) => match.id);
  const nameable = ids.length ? new Set((await db.select({ id: spaces.id }).from(spaces)
    .where(and(inArray(spaces.id, ids), eq(spaces.org_id, audience.orgId), roomReadableByAudienceSql(audience, spaces.id, spaces.org_id))))
    .map((row) => row.id)) : new Set<string>();
  const named = matches.filter((match) => nameable.has(match.id)).map((match) => `#${match.name}`);
  const others = matches.length - named.length;
  const list = [named.join(', '), others > 0 ? `${others === matches.length ? '' : 'and '}${others} room${others === 1 ? '' : 's'} not everyone here can see` : '']
    .filter(Boolean).join(' ');
  return `Multiple spaces match "${requestedName ?? ''}": ${list}. Choose one before approving.`;
}

async function broadcastAgentReply(params: {
  dependencies: AgentReplyDependencies;
  agentUserId: string;
  agentMessage: typeof messages.$inferSelect;
  spaceId: string;
  threadParentId: string | null;
}): Promise<void> {
  const { dependencies, agentUserId, agentMessage, spaceId, threadParentId } = params;
  // Get the agent user info for the broadcast
  const [agentUserData] = await db.select({
    name: users.name,
    avatar_url: users.avatar_url,
  }).from(users).where(eq(users.id, agentUserId)).limit(1);

  const messageWithUser = {
    ...agentMessage,
    user_name: agentUserData?.name ?? DEFTY_NAME,
    user_avatar: agentUserData?.avatar_url ?? null,
    reactions: [],
    reply_count: 0,
    latest_reply_at: null,
  };

  // Broadcast via Socket.io
  const io = dependencies.io === undefined ? getIO() : dependencies.io;
  if (!io) return;
  // Run details reach only the action audience's sockets (agent-message-run-details.ts).
  await emitMessageToSpaceViewers(io, { orgId: agentMessage.org_id, spaceId, event: 'message:new', message: messageWithUser });

  // Only emit thread:updated when the reply is actually in a thread.
  if (threadParentId) {
    const [replyStats] = await db.select({
      count: sql<number>`count(*)::int`,
      latest: sql<string>`to_char(max(${messages.created_at}), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
    })
      .from(messages)
      .where(and(
        eq(messages.parent_id, threadParentId),
        eq(messages.is_deleted, false),
        isConversationMessageSql(messages.metadata),
      ));

    io.to(`space:${spaceId}`).emit('thread:updated', {
      parent_id: threadParentId,
      reply_count: replyStats?.count ?? 1,
      latest_reply_at: replyStats?.latest ?? agentMessage.created_at,
    });
  }
}

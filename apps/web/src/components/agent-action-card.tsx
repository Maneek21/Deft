'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { api } from '@/lib/api';
import {
  AlertTriangle,
  CheckCircle2,
  CircleHelp,
  Clock3,
  ExternalLink,
  Lock,
  Plug,
  ReceiptText,
  RotateCcw,
  XCircle,
} from 'lucide-react';
import { ReceiptViewer } from './receipt-viewer';
import { AppRunInspector } from './apps/app-run-inspector';
import { RuntimeAppInputReview, type RuntimeReviewIdentity } from './runtime-app-input-review';
import { NativeAppInputReview, type NativeReviewIdentity } from './native-app-input-review';
import { neutralDocumentEditParams } from './documents/document-edit-preview';
import { DocumentSuggestionCard } from './documents/document-suggestion-card';
import { PendingCommentPreview, type CommentPreviewState } from './documents/pending-comment-preview';
import { ApprovalContentView, ApprovalTime, OPENED_GUARD_MS } from './approval-content-view';
import { Callout } from './controls/callout';
import ConfirmDialog from './confirm-dialog';
import { suggestionReviewHref } from '@/lib/suggestion-review';
import { acceptedSome, REVIEW_IN_DOCUMENT, SUGGESTED_EDIT, SUGGESTION_ACCEPTED, SUGGESTION_EXPIRED, SUGGESTION_REJECTED } from '@/lib/document-copy';
import { getActiveSessionCacheScope } from '@/lib/session-cache';
import { useAuth } from '@/lib/auth-context';
import type { ApprovalFacts } from '@/lib/approval-action';
import { approvalContent, compactBlocks } from '@/lib/approval-content';
import { approvalPress, type ApprovalContentState } from '@/lib/approval-press';
import { useChatContext } from '@/lib/chat-context';
import { loadTaskReviewLabels, taskReviewDisplayParams, taskReviewTargets, type TaskReviewLabels } from '@/lib/agent-task-review-labels';
import { humanizeToolName } from '@/lib/tool-display';
import { stripHtml } from '@/lib/strip-html';
import {
  approvalAudience,
  approvalErrorText,
  getAgentActionDisplayStatus,
  getAgentActionPresentation,
  getAgentActionProposerName,
  getApprovalMutationStatus,
  getAppRunApprovalCompletionLabel,
  getAppRunInspectorLabel,
  getAppRunReference,
  retryableApprovalMessage,
  normalizeTaskLinkReview,
} from '@/lib/agent-action-presentation';

const NO_PLACE = 'Deft cannot tell where this will go.';
const RUNS_OUTSIDE = 'This runs in a connected tool. Deft cannot undo it.';
/** Verbs that take something away, so the box that asks has a red button. */
const TAKES_AWAY = /^(?:remove|delete|archive|cancel|unlink|revoke|clear|void|refund)\b/i;

export type AgentAction = {
  id: string;
  action: string;
  params: Record<string, any>;
  result?: unknown;
  status?: string;
  approval_status?: string;
  error?: string | null;
  created_at?: string;
  executed_at?: string;
  has_receipt?: boolean;
  approval_tier?: 'auto' | 'quick' | 'full' | string | null;
  source?: string | null;
  employee_name?: string | null;
  proposer?: 'user' | 'employee' | 'defty' | 'unknown' | string | null;
  /** What the thing is like now, when the server keeps it for a change. */
  before_state?: unknown;
  /** Sent by the Inbox: whether this viewer may approve or reject. */
  viewer_can_approve?: boolean;
  viewer_can_reject?: boolean;
} & Partial<ApprovalFacts>;

/**
 * The review controls this viewer gets. When the server sends the viewer's
 * review flags they decide; without them (older servers, and surfaces that
 * do not send them) both controls stay as before.
 */
function getViewerReviewControls(action: { viewer_can_approve?: boolean; viewer_can_reject?: boolean }) {
  const approve = action.viewer_can_approve !== false;
  const reject = action.viewer_can_reject !== false;
  return { approve, reject, waiting: !approve && !reject };
}

type LocalStatus = 'approving' | 'rejecting' | 'approved' | 'rejected' | 'failed' | 'executing' | null;
type AgentActionCardVariant = 'review' | 'compact';
export type AgentActionMutationResult = {
  status?: string;
  approval_status?: string;
  success?: boolean;
  result?: unknown;
  error?: string;
} | void;

const ACTION_LABELS: Record<string, string> = {
  create_task: 'Create task',
  task_create: 'Create task',
  task_update: 'Update task',
  memory_update: 'Update memory',
  wiki_create: 'Save knowledge',
  update_task_status: 'Update status',
  assign_task: 'Assign task',
  post_message: 'Post message',
  email_send: 'Send email',
  edit_document: SUGGESTED_EDIT,
  module_record_bulk_create: 'Import App records',
};

const CAPTURE_LABELS: Record<string, string> = {
  task_candidate: 'Source: chat message that sounds like follow-up work.',
  blocker_candidate: 'Source: chat message that sounds like a blocker.',
  decision_candidate: 'Source: chat message that sounds like a decision.',
  resource_candidate: 'Source: chat message that includes a useful resource.',
  note_candidate: 'Source: chat message that sounds like useful team memory.',
};

const INTENT_STATUS_LABELS: Record<string, string> = {
  proposed: 'Intent proposed',
  converted: 'Intent converted',
  dismissed: 'Intent dismissed',
  expired: 'Intent expired',
  failed: 'Intent failed',
};

function InlineSpinner() {
  return (
    <div className="relative flex items-center justify-center w-4 h-4 flex-shrink-0">
      <div
        className="absolute w-4 h-4 rounded-full border-2 border-t-transparent animate-spin"
        style={{ borderColor: 'var(--primary)', borderTopColor: 'transparent' }}
      />
    </div>
  );
}

function getRecord(value: unknown): Record<string, any> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, any>
    : null;
}

function getApprovedResult(value: unknown): Record<string, any> | null {
  const record = getRecord(value);
  if (!record) return null;
  const nested = getRecord(record.result);
  return nested ?? record;
}

function getCaptureAction(actionName: string, captureKind: unknown) {
  if (actionName === 'wiki_create') {
    if (captureKind === 'decision_candidate') return 'save this decision';
    if (captureKind === 'resource_candidate') return 'save this resource';
    if (captureKind === 'note_candidate') return 'save this as team memory';
    return 'save this knowledge';
  }
  if (actionName === 'task_create' || actionName === 'create_task') {
    if (captureKind === 'blocker_candidate') return 'create a blocker task';
    return 'create a task';
  }
  return null;
}

function getStateLabel(actionName: string, captureKind: unknown, fallbackLabel: string) {
  if (actionName === 'wiki_create') {
    if (captureKind === 'decision_candidate') return 'Decision saved';
    if (captureKind === 'resource_candidate') return 'Resource saved';
    return 'Knowledge saved';
  }
  if (actionName === 'task_create' || actionName === 'create_task') return 'Task created';
  if (actionName === 'task_update') return 'Task updated';
  if (actionName === 'memory_update') return 'Memory updated';
  return `${fallbackLabel} done`;
}

function truncate(value: string, max = 140) {
  const cleaned = value.replace(/\s+/g, ' ').trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 3)}...` : cleaned;
}

function getStringParam(params: Record<string, any>, keys: string[]) {
  for (const key of keys) {
    const value = params[key];
    if (typeof value === 'string' && value.trim()) return stripHtml(value);
  }
  return '';
}

function getNumberParam(params: Record<string, any>, keys: string[]) {
  for (const key of keys) {
    const value = params[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
  }
  return null;
}

function formatConfidence(value: number | null) {
  if (value === null) return null;
  const normalized = value > 1 ? value / 100 : value;
  const clamped = Math.max(0, Math.min(1, normalized));
  if (clamped >= 0.8) return `${Math.round(clamped * 100)}% confidence`;
  if (clamped >= 0.55) return `${Math.round(clamped * 100)}% confidence - review source`;
  return `${Math.round(clamped * 100)}% confidence - verify carefully`;
}

function getScopeLabel(params: Record<string, any>) {
  const scope = getStringParam(params, ['scope']);
  if (scope === 'org') return 'Team-wide memory';
  if (scope === 'space') return params.space_name ? `Only #${stripHtml(String(params.space_name))}` : 'Space memory';
  if (scope === 'user') return 'Personal memory';
  if (scope) return `${scope.replaceAll('_', ' ')} scope`;
  if (params.source_space_id || params.space_id) return 'Space source';
  return null;
}

function getExtractionLabel(params: Record<string, any>) {
  const extraction = getStringParam(params, ['extraction']);
  if (!extraction) return null;
  if (extraction === 'llm') return 'LLM classified';
  if (extraction === 'deterministic') return 'Rule matched';
  if (extraction === 'classifier') return 'Classifier';
  return extraction.replaceAll('_', ' ');
}

function getSourceQuote(params: Record<string, any>) {
  return getStringParam(params, [
    'source_message_content',
    'source_message_preview',
    'source_content',
    'origin_message_content',
  ]);
}

function getDisplaySourceQuote(params: Record<string, any>) {
  const quote = getSourceQuote(params)
    .replace(/\*\*/g, '')
    .replace(/^\s*[-*]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!quote) return '';
  const lower = quote.toLowerCase();
  if (
    lower.includes('queued for your approval') ||
    lower.includes('review the approval card') ||
    lower.includes('where you can approve') ||
    lower.includes('you can approve it')
  ) {
    return '';
  }

  return quote;
}

function getTierLabel(tier?: string | null) {
  if (tier === 'quick') return 'Quick approval';
  if (tier === 'full') return 'Full review';
  if (tier === 'auto') return 'Auto tier';
  return null;
}

/** A finished, failed or running action on one line, in the colour of how it went. */
const LINE_TONES = {
  done: { background: 'var(--status-done-bg)', color: 'var(--status-done-fg)' },
  error: { background: 'var(--status-blocked-bg)', color: 'var(--status-blocked-fg)' },
  wait: { background: 'var(--status-review-bg)', color: 'var(--status-review-fg)' },
  quiet: { background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)' },
} as const;

function ActionLine({ tone, icon, children }: { tone: keyof typeof LINE_TONES; icon: ReactNode; children: ReactNode }) {
  return (
    <div className="mt-2.5 flex min-h-12 w-full max-w-[540px] flex-wrap items-center gap-x-2.5 gap-y-1 rounded-[var(--radius-xl)] py-2 pl-3.5 pr-2 text-[13px] leading-[18px]"
      style={{ background: LINE_TONES[tone].background, color: 'var(--on-surface)' }}>
      <span aria-hidden="true" className="flex shrink-0" style={{ color: LINE_TONES[tone].color }}>{icon}</span>
      {children}
    </div>
  );
}

const LINE_LINK = 'inline-flex min-h-8 items-center gap-1 underline underline-offset-2 pointer-coarse:min-h-11';

/** A line of the card that has to be read: where it runs, what cannot be told or shown. */
function CardNotice({ icon, children }: { icon?: ReactNode; children: ReactNode }) {
  return (
    <p className="flex min-w-0 gap-2 rounded-[var(--radius-md)] px-2.5 py-2 text-[13px] leading-[18px]"
      style={{ background: 'var(--status-review-bg)', color: 'var(--status-review-fg)' }}>
      {icon && <span aria-hidden="true" className="mt-px flex shrink-0">{icon}</span>}
      <span className="min-w-0 break-words [overflow-wrap:anywhere]">{children}</span>
    </p>
  );
}

/**
 * Local card state on top of the server's. An in-flight approve/reject is
 * always shown; an outcome the card learned from its own request is shown
 * only while the server still reports the state it had when the request
 * started. Once refreshed server props differ, they win and the local
 * outcome is dropped, so a 202 'executing' answer cannot pin the card.
 */
function useAgentActionLocalStatus(serverStatus: string) {
  const [local, setLocal] = useState<{ status: Exclude<LocalStatus, null>; base: string } | null>(null);
  const inFlight = local?.status === 'approving' || local?.status === 'rejecting';
  const stale = local !== null && !inFlight && local.base !== serverStatus;
  useEffect(() => {
    if (stale) setLocal(null);
  }, [stale]);
  const set = useCallback((next: LocalStatus) => {
    setLocal(next ? { status: next, base: serverStatus } : null);
  }, [serverStatus]);
  return [local && !stale ? local.status : null, set] as const;
}

export function AgentActionCard({
  action: givenAction,
  onApprove,
  onReject,
  onUndo,
  variant = 'review',
}: {
  action: AgentAction;
  onApprove: () => AgentActionMutationResult | Promise<AgentActionMutationResult>;
  onReject: () => AgentActionMutationResult | Promise<AgentActionMutationResult>;
  onUndo?: () => void;
  variant?: AgentActionCardVariant;
}) {
  // M9 fix round 2 (I1): once the review route refuses this viewer an edit's review (403, 404), the card shows the
  // neutral "Document edit" in place of the private summary, in both variants, as the server shows anyone but the asker.
  const [refusedEditId, setRefusedEditId] = useState<string | null>(null);
  const onEditRefused = useCallback(() => setRefusedEditId(givenAction.id), [givenAction.id]);
  const action: AgentAction = givenAction.action === 'edit_document' && refusedEditId === givenAction.id
    ? { ...givenAction, params: neutralDocumentEditParams(givenAction.params) }
    : givenAction;
  const serverStatus = getAgentActionDisplayStatus(action);
  const [localStatus, setLocalStatus] = useAgentActionLocalStatus(serverStatus);
  const [localError, setLocalError] = useState<string | null>(null);
  // DOCS-UI U7: "Accept {n} of {m}" from the suggestion card settles the card as accepted in part.
  const [partialAccept, setPartialAccept] = useState<{ actionId: string; applied: number; total: number } | null>(null);
  const onPartiallyAccepted = useCallback((applied: number, total: number) => {
    setPartialAccept({ actionId: givenAction.id, applied, total });
    setLocalStatus('approved');
  }, [givenAction.id, setLocalStatus]);
  const [localResult, setLocalResult] = useState<unknown>(null);
  const [taskLinkReview, setTaskLinkReview] = useState<{ actionId: string; record: { label: string; href: string }; task: { identifier: string; title: string; project_name: string; href: string } } | null>(null);
  const [reviewLoading, setReviewLoading] = useState(false);
  const { user, org, sessionCacheScope } = useAuth();
  const chat = useChatContext();
  // Retired historical effects stay visible, but cannot be approved as a new action.
  const retiredEmailAction=action.action==='email_send'||(action.action==='app_run_invoke'&&action.params.capability_label==='send_email'&&action.params.safe_preview?.fields?.provider_kind!=='app_runtime');
  const [nativeReviewed, setNativeReviewed] = useState<(NativeReviewIdentity & { actionId: string }) | null>(null);
  const [runtimeReviewed, setRuntimeReviewed] = useState<(RuntimeReviewIdentity & { actionId: string }) | null>(null);
  const needsRuntimeReview = action.action === 'app_run_invoke'
    && action.params.safe_preview?.fields?.provider_kind === 'app_runtime';
  const runtimeRunId = typeof action.params.run_id === 'string' ? action.params.run_id : null;
  const runtimeBindingId = typeof action.params.safe_preview?.fields?.runtime_binding_id === 'string'
    ? action.params.safe_preview.fields.runtime_binding_id : null;
  const runtimeReviewReady = needsRuntimeReview && runtimeReviewed?.actionId === action.id
    && runtimeReviewed.runId === runtimeRunId && runtimeReviewed.bindingId === runtimeBindingId;
  const onRuntimeReviewed = useCallback((identity: RuntimeReviewIdentity | null) => {
    setRuntimeReviewed(identity ? { actionId: action.id, ...identity } : null);
  }, [action.id]);
  const needsNativeReview = action.action === 'app_run_invoke' && action.params.safe_preview?.fields?.provider_kind === 'native';
  const nativeBindingId = typeof action.params.safe_preview?.fields?.native_binding_id === 'string' ? action.params.safe_preview.fields.native_binding_id : null;
  const nativeOperation = action.params.safe_preview?.fields?.operation_name === 'calendar.events.create.v1' ? 'calendar.events.create.v1' as const
    : action.params.safe_preview?.fields?.operation_name === 'calendar.events.cancel.v1' ? 'calendar.events.cancel.v1' as const : null;
  const nativeScope = user && org && sessionCacheScope ? JSON.stringify([user.id, org.id, sessionCacheScope]) : null;
  const nativeReviewReady = needsNativeReview && nativeReviewed?.actionId === action.id && nativeReviewed.runId === runtimeRunId
    && nativeReviewed.bindingId === nativeBindingId && nativeReviewed.operation === nativeOperation && nativeReviewed.scope === nativeScope
    && Date.now() < nativeReviewed.expiresAt;
  const onNativeReviewed = useCallback((identity: NativeReviewIdentity | null) => {
    setNativeReviewed(identity ? { actionId: action.id, ...identity } : null);
  }, [action.id]);
  const needsTaskLinkReview = action.action === 'module_record_task_link' || action.action === 'module_record_task_unlink';
  const reviewedTaskLink = taskLinkReview?.actionId === action.id ? taskLinkReview : null;
  const [showReceipt, setShowReceipt] = useState(false);
  const [showAppRunInspector, setShowAppRunInspector] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [fits, onFits] = useState<boolean | null>(null);
  const [commentState, setCommentState] = useState<CommentPreviewState>('loading');
  const cardRef = useRef<HTMLElement>(null);
  const approveRef = useRef<HTMLButtonElement>(null);
  const openedAt = useRef(0);
  const detailsId = useId();
  // The button that was pressed goes with the other view, so the card itself keeps the place.
  const shownFor = useRef(openedFor);
  useEffect(() => {
    if (shownFor.current === openedFor) return;
    shownFor.current = openedFor;
    cardRef.current?.focus({ preventScroll: true });
  }, [openedFor]);
  const [taskReviewLabels, setTaskReviewLabels] = useState<TaskReviewLabels | null>(null);
  const isTaskReview = ['create_task', 'task_create', 'task_update'].includes(action.action);
  const taskTargetsJson = JSON.stringify(isTaskReview ? taskReviewTargets(action.params) : []);
  const taskLabelKey = user && org && sessionCacheScope && isTaskReview
    ? JSON.stringify([user.id, org.id, sessionCacheScope, action.id, action.action, taskTargetsJson]) : null;
  const currentTaskLabels = taskReviewLabels?.key === taskLabelKey
    && getActiveSessionCacheScope() === sessionCacheScope ? taskReviewLabels : null;
  useEffect(() => {
    if (!taskLabelKey || !sessionCacheScope) return;
    const lookup = loadTaskReviewLabels({
      key: taskLabelKey,
      targets: JSON.parse(taskTargetsJson),
      current: () => getActiveSessionCacheScope() === sessionCacheScope,
      request: (path, options) => api.fetch(path, options),
      publish: setTaskReviewLabels,
    });
    return lookup.dispose;
  }, [taskLabelKey, taskTargetsJson, sessionCacheScope]);

  const humanized = humanizeToolName(action.action);
  const displayParams = isTaskReview ? taskReviewDisplayParams(action.params, currentTaskLabels) : action.params;
  const presentation = getAgentActionPresentation({ ...action, params: displayParams }, chat);
  const displayLabel = ACTION_LABELS[action.action] ?? humanized.full;
  const captureLabel = typeof action.params.capture_kind === 'string'
    ? CAPTURE_LABELS[action.params.capture_kind] ?? null
    : null;
  const isCapture = Boolean(captureLabel || action.params.proposed_by === 'defty' || action.params.source_message_id || action.source === 'defty_capture');
  const captureAction = getCaptureAction(action.action, action.params.capture_kind);
  const doneLabel = presentation.doneLabel || getStateLabel(action.action, action.params.capture_kind, displayLabel);
  const captureReason = getStringParam(action.params, ['capture_reason', 'policy_reason']);
  const workIntentStatus = typeof action.params.work_intent_status === 'string'
    ? INTENT_STATUS_LABELS[action.params.work_intent_status] ?? null
    : null;
  const sourceMessageId = typeof action.params.source_message_id === 'string' ? action.params.source_message_id : null;
  const sourceSpaceId = typeof action.params.source_space_id === 'string'
    ? action.params.source_space_id
    : typeof action.params.space_id === 'string'
      ? action.params.space_id
      : null;
  const resolvedStatus = localStatus ?? serverStatus;
  const reviewControls = getViewerReviewControls(action);
  const waitingForReview = reviewControls.waiting ? (
    <p role="status" className="text-[12px]" style={{ color: 'var(--muted)' }}>Waiting for review</p>
  ) : null;
  const isBusy = resolvedStatus === 'approving' || resolvedStatus === 'rejecting' || resolvedStatus === 'executing';
  const hasReceipt = action.has_receipt === true;
  const isAppRunAction = action.action === 'app_run_invoke' || action.source === 'app_run';
  const appRunReference = isAppRunAction
    ? getAppRunReference(action.params, localResult ?? action.result)
    : null;
  const completedLabel = isAppRunAction
    ? getAppRunApprovalCompletionLabel(appRunReference?.runState ?? null)
    : doneLabel;
  const appRunTerminalFailure = isAppRunAction && [
    'failed',
    'cancelled',
    'expired',
    'unknown_outcome',
  ].includes(appRunReference?.runState ?? '');
  const appRunPendingOutcome = isAppRunAction && [
    'pending',
    'pending_approval',
    'running',
    'waiting_external',
  ].includes(appRunReference?.runState ?? '');
  const appRunOutcomeUnavailable = isAppRunAction && appRunReference?.runState == null;
  const sourceQuote = getDisplaySourceQuote(action.params);
  const confidence = formatConfidence(getNumberParam(action.params, ['confidence', 'capture_confidence', 'classification_confidence']));
  const extraction = getExtractionLabel(action.params);
  const tierLabel = getTierLabel(action.approval_tier ?? (typeof action.params.approval_tier === 'string' ? action.params.approval_tier : null));
  const scopeLabel = getScopeLabel(action.params);
  const metaChips = [scopeLabel, confidence, extraction, tierLabel].filter(Boolean) as string[];
  const approvedResult = getApprovedResult(localResult ?? action.result);
  const approvedTaskId = typeof approvedResult?.task_id === 'string'
    ? approvedResult.task_id
    : typeof approvedResult?.id === 'string' && action.action.includes('task')
      ? approvedResult.id
      : null;
  const approvedWikiSlug = typeof approvedResult?.slug === 'string' ? approvedResult.slug : null;
  const approvedWikiId = typeof approvedResult?.wiki_id === 'string'
    ? approvedResult.wiki_id
    : typeof approvedResult?.knowledge_id === 'string'
      ? approvedResult.knowledge_id
      : null;
  const createdAtMs = action.created_at ? new Date(action.created_at).getTime() : null;
  const isPossiblyStale = resolvedStatus === 'pending' && createdAtMs != null && Date.now() - createdAtMs > 60 * 60 * 1000;

  // What this card shows, and so what its main button does (lib/approval-press.ts). Nobody approves what they have
  // not been shown: the compact card approves only when all of it is on screen, else the whole card opens in place.
  const view = variant === 'compact' && openedFor !== action.id ? 'compact' : 'full';
  const content = useMemo(() => approvalContent(action, currentTaskLabels), [action, currentTaskLabels]);
  const compactContent = useMemo(() => compactBlocks(content.blocks), [content.blocks]);
  // Read by a panel of their own, which says when it has the exact input.
  const special = retiredEmailAction || needsTaskLinkReview || needsRuntimeReview || needsNativeReview;
  const specialReady = needsTaskLinkReview ? reviewedTaskLink !== null : needsRuntimeReview ? runtimeReviewReady : nativeReviewReady;
  // What these are goes beyond their parameters, so it is said on both cards.
  const disclosed = isAppRunAction || needsTaskLinkReview || presentation.fullSummary === true || typeof action.params.__deft_bulk_retry_of_action_id === 'string';
  const isComment = action.action === 'comment_on_document';
  const readsComment = isComment && reviewControls.approve && !action.content_withheld && !action.content_redacted;
  const compactCut = view === 'compact' && (compactContent.cut || (fits !== true && (content.blocks.length > 0 || isComment)));
  const contentState: ApprovalContentState = action.content_redacted ? 'unseen'
    : retiredEmailAction ? 'loading'
    : special ? (view === 'compact' ? 'cut' : specialReady ? 'complete' : 'loading')
    : isComment && (!readsComment || commentState === 'refused') ? 'withheld'
    : isComment && commentState !== 'shown' ? commentState
    : content.partial ? 'withheld'
    : compactCut ? 'cut' : 'complete';
  const press = approvalPress({ view, content: contentState, level: action.review_level ?? 'confirm', unnamed: content.unnamed });
  // An agent's suggested document edit (M9; DOCS-UI U7): DocumentSuggestionCard while it is pending, the review's words once settled.
  const isDocumentEdit = action.action === 'edit_document';
  const documentEditIds = isDocumentEdit && typeof action.params.document_id === 'string' && typeof action.params.suggestion_id === 'string'
    ? { documentId: action.params.document_id as string, suggestionId: action.params.suggestion_id as string } : null;
  const documentEditPartial = isDocumentEdit && partialAccept?.actionId === action.id && partialAccept.applied < partialAccept.total
    ? partialAccept : null;
  // The settled card links back to the review only for a viewer who may have asked (never after a refusal).
  const documentEditReviewHref = documentEditIds && reviewControls.approve && refusedEditId !== givenAction.id
    ? suggestionReviewHref(documentEditIds.documentId, documentEditIds.suggestionId) : null;

  const loadTaskLinkReview = useCallback(async () => {
    setReviewLoading(true);
    setLocalError(null);
    setTaskLinkReview(null);
    try {
      const response = await api.get(`/api/agent/actions/${encodeURIComponent(action.id)}/task-link-review`);
      if (!response.ok) throw new Error('Task link review unavailable');
      const value = normalizeTaskLinkReview(await response.json());
      if (!value) throw new Error('Task link review unavailable');
      setTaskLinkReview({ actionId: action.id, ...value });
    } catch {
      setLocalError('Task link review is unavailable. The request may have expired or your access may have changed.');
    } finally {
      setReviewLoading(false);
    }
  }, [action.id]);

  useEffect(() => {
    if (needsTaskLinkReview && resolvedStatus === 'pending' && view === 'full') void loadTaskLinkReview();
  }, [loadTaskLinkReview, needsTaskLinkReview, resolvedStatus, view]);

  const taskLinkReviewPanel = needsTaskLinkReview ? (
    <section aria-label="Task link review" className="min-w-0 rounded-[var(--radius-md)] px-3 py-2.5 text-[14px]" style={{ background: 'var(--surface-container-low)' }}>
      {reviewedTaskLink ? (
        <dl className="space-y-2 break-words [overflow-wrap:anywhere]"><div><dt className="font-medium">App record</dt><dd><a className="underline" href={reviewedTaskLink.record.href}>{reviewedTaskLink.record.label}</a></dd></div><div><dt className="font-medium">Task</dt><dd><a className="underline" href={reviewedTaskLink.task.href}>{reviewedTaskLink.task.identifier}: {reviewedTaskLink.task.title}</a></dd></div><div><dt className="font-medium">Project</dt><dd>{reviewedTaskLink.task.project_name}</dd></div></dl>
      ) : <p>Resolve the current record and task before approving this link change.</p>}
      <button type="button" onClick={loadTaskLinkReview} disabled={reviewLoading || isBusy} className="deft-btn deft-btn-secondary mt-2">{reviewLoading ? 'Loading targets…' : reviewedTaskLink ? 'Refresh target review' : 'Review link targets'}</button>
    </section>
  ) : null;
  // 6b final review I1: an agent's comment on a document shows its words to the person who asked, before they approve
  // it (the action keeps ids only; pending-comment-preview.tsx reads them, and the server answers no one else).
  const commentPreviewPanel = readsComment ? (
    <PendingCommentPreview actionId={action.id} canReview={serverStatus === 'pending' && resolvedStatus === 'pending'}
      scope={sessionCacheScope} onState={setCommentState} />
  ) : null;
  const runtimeReviewPanel = needsRuntimeReview ? (
    <RuntimeAppInputReview runId={runtimeRunId} bindingId={runtimeBindingId}
      busy={isBusy} onReviewed={onRuntimeReviewed} />
  ) : null;

  const nativeReviewPanel = needsNativeReview ? <NativeAppInputReview runId={runtimeRunId} bindingId={nativeBindingId}
    operation={nativeOperation} ownerId={user?.id ?? null} scope={nativeScope} busy={isBusy} onReviewed={onNativeReviewed} /> : null;

  const appRunInspectorButton = isAppRunAction && appRunReference ? (
    <button
      type="button"
      onClick={() => setShowAppRunInspector(true)}
      className="deft-btn deft-btn-ghost"
    >
      <ReceiptText size={12} strokeWidth={1.7} />
      {getAppRunInspectorLabel(resolvedStatus, appRunReference.runState)}
    </button>
  ) : null;
  const appRunInspector = isAppRunAction ? (
    <AppRunInspector
      runId={showAppRunInspector ? appRunReference?.runId ?? null : null}
      onClose={() => setShowAppRunInspector(false)}
    />
  ) : null;

  async function handleApprove() {
    if (isBusy || retiredEmailAction
      || (needsTaskLinkReview && !reviewedTaskLink)
      || (needsRuntimeReview && !runtimeReviewReady) || (needsNativeReview && (!nativeReviewReady
        || !nativeReviewed || Date.now() >= nativeReviewed.expiresAt))) return;
    setLocalError(null);
    setLocalStatus('approving');
    try {
      const result = await onApprove();
      // A retryable failure leaves the action pending: keep the controls and say so.
      const retryMessage = retryableApprovalMessage(result);
      if (retryMessage) {
        setLocalStatus(null);
        setLocalError(retryMessage);
        return;
      }
      const status = getApprovalMutationStatus(result, 'approved');
      if (result && typeof result === 'object' && 'result' in result) {
        setLocalResult(result.result);
      }
      if (status === 'failed') {
        setLocalError(result && typeof result.error === 'string' ? result.error : 'The approved action did not complete.');
      }
      setLocalStatus(status);
    } catch (err) {
      setLocalStatus(null);
      setLocalError(err instanceof Error ? err.message : 'Approval failed.');
    }
  }

  function openFull() {
    openedAt.current = Date.now();
    setOpenedFor(action.id);
  }

  function pressMain() {
    if (press === 'review') openFull();
    else if (Date.now() - openedAt.current < OPENED_GUARD_MS) return;
    else if (press === 'confirm') setConfirming(true);
    else if (press === 'approve') void handleApprove();
  }

  async function handleReject() {
    if (isBusy) return;
    setLocalError(null);
    setLocalStatus('rejecting');
    try {
      const result = await onReject();
      const status = getApprovalMutationStatus(result, 'rejected');
      setLocalStatus(status);
    } catch (err) {
      setLocalStatus(null);
      setLocalError(err instanceof Error ? err.message : 'Rejection failed.');
    }
  }

  // DOCS-UI U7: a pending suggested edit is DocumentSuggestionCard in both variants, also while its Accept all or Reject is
  // in flight (busy). It drives the same handleApprove and handleReject and shows their localError (P5); its content is
  // read and drawn only for the requester (C4).
  if (isDocumentEdit && (resolvedStatus === 'pending' || resolvedStatus === 'approving' || resolvedStatus === 'rejecting')) {
    return (
      <DocumentSuggestionCard
        action={{ id: action.id, action: 'edit_document', params: action.params, created_at: action.created_at ?? null,
          source: action.source, employee_name: action.employee_name, proposer: action.proposer }}
        variant={variant}
        canReview={reviewControls.approve && serverStatus === 'pending'}
        scope={sessionCacheScope}
        busy={isBusy}
        error={localError}
        onAcceptAll={handleApprove}
        onReject={handleReject}
        onPartiallyAccepted={onPartiallyAccepted}
        onRefused={onEditRefused}
      />
    );
  }

  if (resolvedStatus === 'executing' || resolvedStatus === 'approving' || resolvedStatus === 'rejecting') {
    const verb = resolvedStatus === 'rejecting'
      ? 'Rejecting'
      : resolvedStatus === 'approving'
        ? 'Approving'
        : 'Executing';
    return (
      <ActionLine tone="quiet" icon={<InlineSpinner />}>
        <span role="status" className="min-w-0 break-words font-medium [overflow-wrap:anywhere]">
          {verb} {isCapture && captureAction ? captureAction : displayLabel.toLowerCase()}...
        </span>
      </ActionLine>
    );
  }

  if (resolvedStatus === 'approved') {
    const canUndo = action.executed_at && (Date.now() - new Date(action.executed_at).getTime() < 5 * 60 * 1000);
    return (
      <>
        <ActionLine tone={appRunTerminalFailure ? 'error' : appRunPendingOutcome ? 'wait' : appRunOutcomeUnavailable ? 'quiet' : 'done'}
          icon={appRunTerminalFailure ? <AlertTriangle size={16} strokeWidth={1.8} />
            : appRunPendingOutcome ? <Clock3 size={16} strokeWidth={1.8} />
            : appRunOutcomeUnavailable ? <ReceiptText size={16} strokeWidth={1.8} />
            : <CheckCircle2 size={16} strokeWidth={1.8} />}>
          <span className="font-medium">
            {documentEditPartial ? acceptedSome(documentEditPartial.applied, documentEditPartial.total) : isDocumentEdit ? SUGGESTION_ACCEPTED : completedLabel}
          </span>
          {documentEditReviewHref && (
            <a href={documentEditReviewHref} className={LINE_LINK}>
              <ExternalLink size={12} strokeWidth={1.7} />
              {REVIEW_IN_DOCUMENT}
            </a>
          )}
          {isAppRunAction && appRunReference ? appRunInspectorButton : !isAppRunAction && hasReceipt && (
            <button onClick={() => setShowReceipt(true)} className={LINE_LINK}>
              <ReceiptText size={12} strokeWidth={1.7} />
              View receipt
            </button>
          )}
          {approvedTaskId && (
            <a href={`/tasks?task=${approvedTaskId}`} className={LINE_LINK}>
              <ExternalLink size={12} strokeWidth={1.7} />
              Open task
            </a>
          )}
          {approvedWikiSlug && (
            <a href={`/knowledge?slug=${approvedWikiSlug}`} className={LINE_LINK}>
              <ExternalLink size={12} strokeWidth={1.7} />
              Open knowledge
            </a>
          )}
          {!approvedWikiSlug && approvedWikiId && (
            <a href={`/knowledge?id=${approvedWikiId}`} className={LINE_LINK}>
              <ExternalLink size={12} strokeWidth={1.7} />
              Open knowledge
            </a>
          )}
          {canUndo && onUndo && (
            <button onClick={onUndo} className={LINE_LINK}>
              <RotateCcw size={12} strokeWidth={1.7} />
              Undo
            </button>
          )}
        </ActionLine>
        {!isAppRunAction && <ReceiptViewer actionId={action.id} isOpen={showReceipt} onClose={() => setShowReceipt(false)} />}
        {appRunInspector}
      </>
    );
  }

  if (resolvedStatus === 'failed') {
    const failedAction = captureAction ?? (action.action === 'task_update' ? 'update a task' : 'complete this action');
    return (
      <>
        <ActionLine tone="error" icon={<AlertTriangle size={16} strokeWidth={1.8} />}>
          <div className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
            <p className="font-medium">
              {isAppRunAction
                ? 'App action could not run.'
                : isCapture
                  ? `${getAgentActionProposerName(action)} could not ${failedAction}.`
                  : `Approved, but ${displayLabel.toLowerCase()} did not complete.`}
            </p>
            <p className="mt-0.5" style={{ color: 'var(--on-surface-variant)' }}>
              {(action.error ?? localError) ? truncate(stripHtml((action.error ?? localError)!), 160) : 'The proposal is preserved for review.'}
            </p>
            {isAppRunAction ? appRunInspectorButton : isCapture ? (
              <a href="/inbox?lane=activity" className={LINE_LINK} style={{ color: 'var(--primary)' }}>
                Open Inbox activity
                <ExternalLink size={12} strokeWidth={1.7} aria-hidden="true" />
              </a>
            ) : null}
          </div>
        </ActionLine>
        {appRunInspector}
      </>
    );
  }

  if (resolvedStatus === 'expired') {
    return (
      <>
        <ActionLine tone="quiet" icon={<Clock3 size={16} strokeWidth={1.7} />}>
          <span className="min-w-0 flex-1 break-words">{isAppRunAction ? 'App action expired before review.' : isDocumentEdit ? SUGGESTION_EXPIRED
            : `${presentation.headline}. It expired before review. Check the source before recreating it.`}</span>
          {appRunInspectorButton}
        </ActionLine>
        {appRunInspector}
      </>
    );
  }

  if (resolvedStatus === 'undone') {
    return (
      <ActionLine tone="quiet" icon={<RotateCcw size={16} strokeWidth={1.8} />}><span>{displayLabel} undone</span></ActionLine>
    );
  }

  if (resolvedStatus === 'rejected') {
    return (
      <>
        <ActionLine tone="quiet" icon={<XCircle size={16} strokeWidth={1.8} />}>
          <span>{isAppRunAction ? 'App action rejected' : isDocumentEdit ? SUGGESTION_REJECTED : isCapture ? 'Capture dismissed' : `${displayLabel} rejected`}</span>
          {isAppRunAction ? appRunInspectorButton : hasReceipt && (
            <button onClick={() => setShowReceipt(true)} className={LINE_LINK}>
              <ReceiptText size={12} strokeWidth={1.7} />
              View receipt
            </button>
          )}
        </ActionLine>
        {!isAppRunAction && <ReceiptViewer actionId={action.id} isOpen={showReceipt} onClose={() => setShowReceipt(false)} />}
        {appRunInspector}
      </>
    );
  }

  const agent = getAgentActionProposerName(action);
  const reader = action.requested_by_name?.trim() || 'the person who asked';
  const notShown = contentState === 'unseen' ? 'Someone who can open this has to approve it.'
    : contentState !== 'withheld' ? null
    : action.action === 'comment_on_document' ? 'You cannot open this document, so the comment is not shown.'
    : action.action === 'note_to_wiki' ? 'You are not shown which document this is.'
    : action.content_withheld ? `Only ${reader} can read this draft.`
    : 'Deft cannot show all of this here.';
  const connected = action.connected_tool === true || action.action.startsWith('mcp__');
  const lead = content.blocks.find((block) => block.kind === 'text' && block.lead);
  const firstField = content.blocks.find((block) => block.kind === 'field');
  const thing = disclosed && presentation.title ? presentation.title
    : lead?.kind === 'text' ? lead.text
    : firstField?.kind === 'field' ? `${firstField.label} ${firstField.value}` : '';
  const confirmText = [
    `${presentation.headline}${thing ? `: ${truncate(thing, 160)}` : ''}.`,
    notShown ? `You have not been shown all of it. ${notShown}` : '',
    content.unnamed ? NO_PLACE : '',
    connected ? RUNS_OUTSIDE : '',
  ].filter(Boolean).join(' ');
  const time = action.created_at ? <ApprovalTime at={action.created_at} /> : null;
  const audience = approvalAudience(action);
  const chips = disclosed ? [presentation.badge, ...presentation.chips.map((chip) => chip.label), isAppRunAction ? presentation.sourceLabel : null]
    .filter((label, index, all): label is string => Boolean(label) && all.indexOf(label) === index) : [];
  const shownBlocks = special ? [] : view === 'compact' ? compactContent.blocks : content.blocks;
  const reviewAbove = view === 'full' && <>{taskLinkReviewPanel}{runtimeReviewPanel}{nativeReviewPanel}</>;

  return (
    <section ref={cardRef} tabIndex={-1} aria-label={presentation.headline} data-approval-view={view}
      className="deft-soft-card mt-2.5 grid w-full min-w-0 max-w-[460px] gap-2.5 px-4 py-3.5 outline-none sm:max-w-[540px]"
      style={{ color: 'var(--on-surface)' }}>
      <header className="min-w-0">
        <p className="break-words text-[14px] font-semibold leading-5 [overflow-wrap:anywhere]">{presentation.headline}</p>
        {(time || audience) && (
          <p className="mt-0.5 break-words text-[12px] leading-4 [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>
            {time}{time && audience ? ', ' : ''}{audience}
          </p>
        )}
      </header>

      {disclosed && (
        <div className="min-w-0 break-words text-[13px] leading-[18px] [overflow-wrap:anywhere]">
          <p className="font-medium">{presentation.title}</p>
          {presentation.summary && <p className="mt-0.5" style={{ color: 'var(--on-surface-variant)' }}>{presentation.summary}</p>}
          {chips.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {chips.map((label) => <span key={label} className="deft-chip max-w-full whitespace-normal break-words">{label}</span>)}
            </div>
          )}
        </div>
      )}

      {contentState !== 'unseen' && !special && (shownBlocks.length > 0 || commentPreviewPanel) ? (
        <ApprovalContentView blocks={shownBlocks} compact={view === 'compact'} onFits={onFits}>{commentPreviewPanel}</ApprovalContentView>
      ) : !special && !disclosed && !notShown && (
        <p className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Nothing more was sent with this.</p>
      )}
      {reviewAbove}
      {notShown && <CardNotice icon={<Lock size={14} strokeWidth={1.9} />}>{notShown}</CardNotice>}
      {content.unnamed && <CardNotice icon={<CircleHelp size={14} strokeWidth={1.9} />}>{NO_PLACE}</CardNotice>}
      {connected && <CardNotice icon={<Plug size={14} strokeWidth={1.9} />}>{RUNS_OUTSIDE}</CardNotice>}
      {retiredEmailAction && <p role="status" className="text-[13px]">This historical action is unavailable. Use the installed connected app to review a new action.</p>}

      {showDetails && (
        <div id={detailsId} className="grid min-w-0 gap-1.5 break-words border-t pt-2.5 text-[12px] leading-4 [overflow-wrap:anywhere]"
          style={{ borderColor: 'var(--ghost-border)', color: 'var(--on-surface-variant)' }}>
          <p>{isAppRunAction ? presentation.sourceLabel : `Source: ${agent}`}{action.requested_by_name && action.proposer !== 'user' ? `, asked by ${action.requested_by_name}` : ''}</p>
          {captureLabel && <p>{captureLabel}</p>}
          {captureReason && <p>Why: {captureReason}</p>}
          {sourceQuote && <p>“{sourceQuote}”</p>}
          {!sourceQuote && !captureLabel && (action.proposer === 'employee' || action.source === 'mcp') && <p>Proposed through MCP. No chat source message is attached.</p>}
          {workIntentStatus && action.params.work_intent_status !== 'proposed' && <p>Status: {workIntentStatus}</p>}
          {metaChips.length > 0 && <p>{metaChips.join(', ')}</p>}
          {isPossiblyStale && <p>This draft is older than an hour. Re-read the thread if the work has moved on.</p>}
          <p>Nothing changes until you approve.</p>
          {sourceMessageId && sourceSpaceId && (
            <a href={`/chat?space=${sourceSpaceId}&message=${sourceMessageId}`} className={LINE_LINK} style={{ color: 'var(--primary)' }}>
              Open source message
              <ExternalLink size={12} strokeWidth={1.7} aria-hidden="true" />
            </a>
          )}
        </div>
      )}

      {localError && <Callout tone="error" urgent><span className="break-words [overflow-wrap:anywhere]">{approvalErrorText(localError)}</span></Callout>}

      <div className="flex flex-wrap items-center gap-2">
        {reviewControls.approve && press !== 'none' && (
          <button type="button" ref={approveRef} onClick={pressMain} disabled={isBusy || press === 'wait'} className="deft-btn deft-btn-primary">
            {press === 'review' ? 'Review' : presentation.approveLabel}
          </button>
        )}
        {reviewControls.reject && (
          <button type="button" onClick={handleReject} disabled={isBusy} className="deft-btn deft-btn-secondary">
            Dismiss
          </button>
        )}
        {waitingForReview}
        {!reviewControls.approve && press === 'review' && (
          <button type="button" onClick={openFull} className="deft-btn deft-btn-secondary">Show all</button>
        )}
        {appRunInspectorButton}
        <button type="button" onClick={() => setShowDetails((value) => !value)} aria-expanded={showDetails} aria-controls={showDetails ? detailsId : undefined}
          className="deft-btn deft-btn-ghost">
          Details
        </button>
        {variant === 'compact' && view === 'full' && (
          <button type="button" onClick={() => setOpenedFor(null)} className="deft-btn deft-btn-ghost">Show less</button>
        )}
      </div>
      {appRunInspector}
      {confirming && press === 'confirm' && (
        <ConfirmDialog title={`${presentation.approveLabel}?`} message={confirmText} confirmLabel={presentation.approveLabel}
          danger={TAKES_AWAY.test(presentation.approveLabel)} returnFocusRef={approveRef}
          onCancel={() => setConfirming(false)}
          onConfirm={() => { setConfirming(false); void handleApprove(); }} />
      )}
    </section>
  );
}

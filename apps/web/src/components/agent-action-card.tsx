'use client';

import { useCallback, useEffect, useEffectEvent, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import Link from 'next/link';
import { api } from '@/lib/api';
import {
  AlertTriangle,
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
import { ExternalDecisionCard } from './external-decision-card';
import { partOnDemand } from '@/lib/load-part';
import { RuntimeAppInputReview, type RuntimeReviewIdentity } from './runtime-app-input-review';
import { NativeAppInputReview, type NativeReviewIdentity } from './native-app-input-review';
import { neutralDocumentEditParams } from './documents/document-edit-preview';
import { DocumentSuggestionCard } from './documents/document-suggestion-card';
import { PendingCommentPreview, type CommentPreviewState } from './documents/pending-comment-preview';
import { ActionLine, ActionReceipt, LINE_LINK, pressedAction, usePassFocusOn } from './action-receipt';
import { ApprovalContentView, ApprovalTime, ConnectedToolConfirm, OPENED_GUARD_MS } from './approval-content-view';
import { Callout } from './controls/callout';
import ConfirmDialog from './confirm-dialog';
import { suggestionReviewHref } from '@/lib/suggestion-review';
import { acceptedSome, REVIEW_IN_DOCUMENT, SUGGESTION_ACCEPTED_IN_PART, SUGGESTED_EDIT, SUGGESTION_ACCEPTED, SUGGESTION_EXPIRED, SUGGESTION_REJECTED, SUGGESTION_REVIEWED } from '@/lib/document-copy';
import { getActiveSessionCacheScope } from '@/lib/session-cache';
import { useAuth } from '@/lib/auth-context';
import type { AgentActionReceipt } from '@/lib/agent-action-undo';
import type { ApprovalFacts } from '@/lib/approval-action';
import { approvalContent, compactBlocks, namedIn } from '@/lib/approval-content';
import { TaskChangedError, checkApproval, decidedMeanwhile, isCheckingApproval, keepAcceptedInPart, readRestOf, watchApprovals, type ActionNow } from '@/lib/approval-decision';
import { approvalPress, type ApprovalContentState } from '@/lib/approval-press';
import { useChatContext } from '@/lib/chat-context';
import { loadTaskReviewLabels, namesDeftTasks, taskIdFields, taskKeyFields, taskReviewDisplayParams, taskReviewTargets, type TaskReviewLabels } from '@/lib/agent-task-review-labels';
import { humanizeToolName } from '@/lib/tool-display';
import { stripHtml } from '@/lib/strip-html';
import { externalDecisionViewModelFromAgentAction } from '@/lib/external-decision-ui';
import {
  approvalAudience,
  guestsLosePage,
  approvalErrorText,
  approvalLevel,
  getAgentActionDisplayStatus,
  getAgentActionPresentation,
  getAgentActionProposerName,
  getApprovalMutationStatus,
  getAppRunApprovalCompletionLabel,
  getAppRunInspectorLabel,
  getAppRunReference,
  approvalRequest,
  retryableApprovalMessage,
  newPageScope,
  normalizeTaskLinkReview,
  retriesImport,
  stricterLevel,
} from '@/lib/agent-action-presentation';

/** The receipts of an app's run, with the code that checks them: fetched when they are opened. */
const AppRunInspector = partOnDemand(() => import('./apps/app-run-inspector').then((part) => part.AppRunInspector));

/** How often a waiting card reads the names of its tasks again: as often as a room reads its approvals. */
const TASK_NAMES_READ_MS = 30_000;
/** The names that waiting cards had, for their receipts, of the one who is signed in. */
let namesHad: { scope: string; byAction: Map<string, TaskReviewLabels> } | null = null;
const namesBefore = (scope: string | null, actionId: string) => namesHad !== null && namesHad.scope === scope && getActiveSessionCacheScope() === scope ? namesHad.byAction.get(actionId) ?? null : null;
function keepNames(scope: string, actionId: string, labels: TaskReviewLabels) {
  if (namesHad?.scope !== scope) namesHad = { scope, byAction: new Map() };
  namesHad.byAction.delete(actionId);
  namesHad.byAction.set(actionId, labels);
  if (namesHad.byAction.size > 100) namesHad.byAction.delete(namesHad.byAction.keys().next().value!);
}
const NO_PLACE = 'Deft cannot tell where this will go.';
const NO_THREAD = 'Deft cannot tell which thread this answers.';
const ONLY_REQUESTER = 'Only the person who asked can review this.';
const GONE = 'This is no longer here.';
const LOST_DOCUMENT = 'This document can no longer be opened.';
const RUNS_OUTSIDE = 'This runs in a connected tool. Deft cannot undo it.';
/** Verbs that take something away, so the box that asks has a red button. */
const TAKES_AWAY = /^(?:remove|delete|archive|cancel|unlink|revoke|clear|void|refund)\b/i;

const EMPLOYEE_STATE_LABEL = {
  paused: 'This agent is paused.',
  stopped: 'This agent was stopped.',
  owner_left: "This agent's owner has left.",
  removed: 'This agent was removed.',
  posting_only: 'This agent can only post messages.',
};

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
  employee_state?: keyof typeof EMPLOYEE_STATE_LABEL | null;
  proposer?: 'user' | 'employee' | 'defty' | 'unknown' | string | null;
  /** What the thing is like now, when the server keeps it for a change. */
  before_state?: unknown;
  /** Sent by the Inbox: whether this viewer may approve or reject. */
  viewer_can_approve?: boolean;
  viewer_can_reject?: boolean;
  /** Whether this viewer may confirm what an agent reported outside Deft. */
  viewer_can_verify?: boolean;
  /** Who approved it, when it ran and whether it can be undone, once it is finished. */
  receipt?: AgentActionReceipt | null;
  /** Said beside how it ended when the press here did not decide it: somebody else was first. */
  decision_note?: string;
  /** The message it was asked in and its room, from a list that adds them; to the `params` of Deft's own actions too. */
  source_message_content?: string | null;
  source_message_space_id?: string | null;
  /** What this card looked up by id, for the words of its receipt. Not from the server. */
  names?: Record<string, string>;
  /** Kept from a press on this screen (lib/approval-decision.ts), so its line may still look up the task it names. Not from the server. */
  decided_here?: boolean;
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

type LocalStatus = 'approving' | 'rejecting' | ReturnType<typeof getApprovalMutationStatus> | null;
type AgentActionCardVariant = 'review' | 'compact';
export type AgentActionMutationResult = {
  status?: string;
  approval_status?: string;
  success?: boolean;
  result?: unknown;
  error?: string;
  receipt?: AgentActionReceipt | null;
  decision_note?: string;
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

/** A suggested edit of which only some changes were taken, as the server keeps the decision. */
function wasAcceptedInPart(result: unknown): boolean {
  const outer = result !== null && typeof result === 'object' ? result as Record<string, unknown> : {};
  const inner = outer.result !== null && typeof outer.result === 'object' ? outer.result as Record<string, unknown> : {};
  return outer.status === 'partially_accepted' || inner.status === 'partially_accepted';
}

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
  variant = 'review',
  keepIn,
  onInUse,
}: {
  action: AgentAction;
  onApprove: (taskChangeMark?: string) => AgentActionMutationResult | Promise<AgentActionMutationResult>;
  onReject: () => AgentActionMutationResult | Promise<AgentActionMutationResult>;
  variant?: AgentActionCardVariant;
  /** Where this card is shown (an Inbox lane, a message id), when what is decided on it stays there after its list is read again. */
  keepIn?: string;
  /** Told when the person starts and stops using the card (a decision out, a review, confirm step or details open). */
  onInUse?: (inUse: boolean) => void;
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
  const [error, setLocalError] = useState<string | TaskChangedError | null>(null);
  const warning = error instanceof TaskChangedError && error.actionId === action.id ? error : null;
  const localError = typeof error === 'string' ? error : warning?.message ?? null;
  const [verifyingExternal, setVerifyingExternal] = useState(false);
  // DOCS-UI U7: "Accept {n} of {m}" from the suggestion card settles the card as accepted in part.
  const [partialAccept, setPartialAccept] = useState<{ actionId: string; applied: number; total: number } | null>(null);
  const [localResult, setLocalResult] = useState<unknown>(null);
  // What the answer to this card's own approval said, until the list it is in is read again.
  const [localReceipt, setLocalReceipt] = useState<AgentActionReceipt | null>(null);
  const [localNote, setLocalNote] = useState<string | null>(null);
  const checking = useSyncExternalStore(watchApprovals, () => isCheckingApproval(givenAction.id), () => false);
  const [taskLinkReview, setTaskLinkReview] = useState<{ actionId: string; record: { label: string; href: string }; task: { identifier: string; title: string; project_name: string; href: string } } | null>(null);
  const [reviewLoading, setReviewLoading] = useState(false);
  const { user, org, sessionCacheScope } = useAuth();
  const onPartiallyAccepted = useCallback((applied: number, total: number) => {
    setPartialAccept({ actionId: givenAction.id, applied, total });
    setLocalStatus('approved');
    if (keepIn !== undefined && applied < total) keepAcceptedInPart(sessionCacheScope, keepIn, givenAction);
  }, [givenAction, keepIn, sessionCacheScope, setLocalStatus]);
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
  // Its preview is gone with the words, so the card remembers which comment it may not show.
  const [refusedComment, setRefusedComment] = useState<string | null>(null);
  const onCommentState = useCallback((state: CommentPreviewState) => {
    setCommentState(state);
    if (state === 'refused') setRefusedComment(givenAction.id);
  }, [givenAction.id]);
  // What the read of the whole action answered, when the list sent only a part of it: the action, `gone`, or null
  // when it could not be read. Nothing until then.
  const [whole, setWhole] = useState<{ id: string; now: ActionNow | 'gone' | null } | null>(null);
  const cardRef = useRef<HTMLElement>(null);
  const approveRef = useRef<HTMLButtonElement>(null);
  const openedAt = useRef(0);
  // One decision at a time, also before React has drawn the disabled button.
  const deciding = useRef(false);
  usePassFocusOn(cardRef);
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
  // Tasks are looked up for a decision that is still to be made, and their names are kept for its receipt. A list of
  // what was decided long ago asks for none.
  const [waitedFor, setWaitedFor] = useState(serverStatus === 'pending' || action.decided_here ? action.id : null);
  if (serverStatus === 'pending' && waitedFor !== action.id) setWaitedFor(action.id);
  const taskIds = taskIdFields(action);
  const namedTasks = [...taskIds, ...taskKeyFields(action)];
  const taskTargets = [...(isTaskReview ? taskReviewTargets(action.params) : []),
    ...(waitedFor === action.id ? namedTasks.map(({ id }) => ({ kind: 'tasks' as const, id })) : [])];
  const taskTargetsJson = JSON.stringify(taskTargets);
  // A settled card keeps the names it had: what was decided may have deleted the task.
  const settledNames = serverStatus !== 'pending' && waitedFor === action.id ? namesBefore(sessionCacheScope, action.id) : null;
  const taskLabelKey = user && org && sessionCacheScope && taskTargets.length > 0 && !settledNames
    ? JSON.stringify([user.id, org.id, sessionCacheScope, action.id, action.action, taskTargetsJson]) : null;
  const currentTaskLabels = settledNames ?? (taskReviewLabels?.key === taskLabelKey
    && getActiveSessionCacheScope() === sessionCacheScope ? taskReviewLabels : null);
  const actionId = action.id;
  const lookUpTasks = useCallback((again: boolean) => {
    let unread = false;
    return loadTaskReviewLabels({
      key: taskLabelKey!,
      targets: JSON.parse(taskTargetsJson),
      current: () => getActiveSessionCacheScope() === sessionCacheScope,
      // The main button waits for this, so one that never answers counts as one without a name.
      request: async (path, options) => {
        try {
          const response = await api.fetch(path, { ...options, requestTimeoutMs: 10_000 });
          unread ||= response.status >= 500 || response.status === 429 || response.status === 408;
          return response;
        } catch (err) { unread = true; throw err; }
      },
      // A later look that could not be read says nothing new.
      publish: (labels) => {
        if (again && unread) return;
        if (!unread) keepNames(sessionCacheScope!, actionId, labels);
        setTaskReviewLabels(labels);
      },
    });
  }, [taskLabelKey, taskTargetsJson, sessionCacheScope, actionId]);
  useEffect(() => taskLabelKey && sessionCacheScope ? lookUpTasks(false).dispose : undefined, [taskLabelKey, sessionCacheScope, lookUpTasks]);
  // A task can get another title while its card waits for a decision.
  const taskNamesCanChange = serverStatus === 'pending' && localStatus === null && namedTasks.length > 0 && currentTaskLabels !== null;
  useEffect(() => {
    if (!taskNamesCanChange) return;
    let lookup: ReturnType<typeof lookUpTasks> | null = null;
    let last = 0;
    const lookAgain = () => {
      // Coming back to the page gives two events, for one look.
      if (document.visibilityState === 'hidden' || Date.now() - last < 300) return;
      last = Date.now();
      lookup?.dispose();
      lookup = lookUpTasks(true);
    };
    window.addEventListener('focus', lookAgain);
    document.addEventListener('visibilitychange', lookAgain);
    const timer = setInterval(lookAgain, TASK_NAMES_READ_MS);
    return () => {
      lookup?.dispose();
      window.removeEventListener('focus', lookAgain);
      document.removeEventListener('visibilitychange', lookAgain);
      clearInterval(timer);
    };
  }, [taskNamesCanChange, lookUpTasks]);
  // Nobody presses before the look-up has said which task it is, or that its id is all there is to say.
  const tasksUnread = namedTasks.length > 0 && !currentTaskLabels;
  const names = waitedFor === action.id ? currentTaskLabels?.names : undefined;

  const humanized = humanizeToolName(action.action);
  const displayParams = isTaskReview ? taskReviewDisplayParams(action.params, currentTaskLabels) : action.params;
  const presentation = getAgentActionPresentation({ ...action, params: displayParams, names }, chat);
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
  const connected = action.connected_tool === true || action.action.startsWith('mcp__');
  // A connected tool's fields are its own, whatever they are called.
  const source: Record<string, any> = connected
    ? { ...action.params, source_message_content: action.source_message_content, source_message_space_id: action.source_message_space_id } : action.params;
  const sourceSpaceId = typeof action.params.source_space_id === 'string'
    ? action.params.source_space_id
    : typeof source.source_message_space_id === 'string'
    ? source.source_message_space_id
    : typeof action.params.space_id === 'string'
      ? action.params.space_id
      : null;
  const resolvedStatus = localStatus ?? serverStatus;
  // The read of the rest is newer than the list, so what it says of this viewer and of the care it needs holds too.
  const rest = whole?.id === action.id ? whole : null;
  const fresh = rest?.now && rest.now !== 'gone' ? rest.now : null;
  const reviewControls = getViewerReviewControls(fresh?.viewer_can_approve === false
    ? { viewer_can_approve: false, viewer_can_reject: fresh.viewer_can_reject === true } : action);
  const waitingForReview = reviewControls.waiting ? (
    <p role="status" className="text-[12px]" style={{ color: 'var(--muted)' }}>Waiting for review</p>
  ) : null;
  const isBusy = resolvedStatus === 'approving' || resolvedStatus === 'rejecting' || resolvedStatus === 'executing';
  // In use: a decision out, or made here and not yet in the server's list; a review or confirm step open on a waiting
  // card; details open on it (only the waiting card draws them, so details left open never hold a receipt); a receipt
  // or run opened. A chat that moves cards holds this one where it is until then (hooks/use-held-placement.ts).
  const inUse = localStatus !== null || verifyingExternal || (showDetails && resolvedStatus === 'pending') || showReceipt || showAppRunInspector
    || (serverStatus === 'pending' && (confirming || openedFor === action.id));
  const reportInUse = useEffectEvent((value: boolean) => onInUse?.(value));
  useEffect(() => { reportInUse(inUse); }, [inUse]);
  useEffect(() => () => reportInUse(false), []);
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
  const sourceQuote = getDisplaySourceQuote(source);
  const confidence = formatConfidence(getNumberParam(action.params, ['confidence', 'capture_confidence', 'classification_confidence']));
  const extraction = getExtractionLabel(action.params);
  const tierLabel = getTierLabel(action.approval_tier ?? (typeof action.params.approval_tier === 'string' ? action.params.approval_tier : null));
  const scopeLabel = getScopeLabel(action.params);
  const metaChips = [scopeLabel, confidence, extraction, tierLabel].filter(Boolean) as string[];
  const createdAtMs = action.created_at ? new Date(action.created_at).getTime() : null;
  const isPossiblyStale = resolvedStatus === 'pending' && createdAtMs != null && Date.now() - createdAtMs > 60 * 60 * 1000;

  // What this card shows, and so what its main button does (lib/approval-press.ts). Nobody approves what they have
  // not been shown: the compact card approves only when all of it is on screen, else the whole card opens in place.
  const view = variant === 'compact' && openedFor !== action.id ? 'compact' : 'full';
  const sent = useMemo(() => approvalContent(action, currentTaskLabels), [action, currentTaskLabels]);
  // Only a read that worked stands in the place of what was sent, also when it still has less than all of it. One that
  // failed can be tried again. One that was refused, or says that this person may not read the rest, ends it.
  const [content, restRefused] = useMemo((): [typeof sent, 'failed' | 'gone' | 'unseen' | 'withheld' | null] => {
    if (!sent.part || !rest) return [sent, null];
    if (rest.now === null) return [sent, 'failed'];
    if (rest.now === 'gone') return [{ ...sent, blocks: [] }, 'gone'];
    const { params, content_redacted, content_withheld } = rest.now;
    if (content_redacted) return [sent, 'unseen'];
    const all = approvalContent({ ...action, params, content_withheld }, currentTaskLabels);
    return all.withheld ? [sent, 'withheld'] : [all, null];
  }, [sent, rest, action, currentTaskLabels]);
  const restWanted = view === 'full' && sent.part !== null && !sent.withheld && rest === null && resolvedStatus === 'pending';
  const onRest = useEffectEvent((now: ActionNow | 'gone' | null) => {
    setWhole({ id: action.id, now });
    if (!now || now === 'gone' || now.approval_status === 'pending') return;
    if (cardRef.current?.contains(document.activeElement)) pressedAction(action.id);
    settle(decidedMeanwhile(sessionCacheScope, keepIn, action, now) as AgentActionMutationResult, 'approved');
  });
  const readRest = useEffectEvent(() => readRestOf(action));
  useEffect(() => {
    if (!restWanted) return;
    let here = true;
    const scope = getActiveSessionCacheScope();
    void readRest().then((now) => {
      if (here && scope === getActiveSessionCacheScope()) onRest(now);
    });
    return () => { here = false; };
  }, [restWanted, action.id]);
  const compactContent = useMemo(() => compactBlocks(content.blocks), [content.blocks]);
  // Read by a panel of their own, which says when it has the exact input.
  const special = retiredEmailAction || needsTaskLinkReview || needsRuntimeReview || needsNativeReview;
  const specialReady = needsTaskLinkReview ? reviewedTaskLink !== null : needsRuntimeReview ? runtimeReviewReady : nativeReviewReady;
  // What these are goes beyond their parameters, so it is said on both cards.
  const disclosed = isAppRunAction || needsTaskLinkReview || presentation.fullSummary === true || retriesImport(action);
  const isComment = action.action === 'comment_on_document';
  const commentRefused = isComment && refusedComment === action.id;
  // The comment is withheld from the very person who asked for it only when they can no longer open the document.
  const lostDocument = isComment && action.content_withheld === true && reviewControls.approve && action.requested_by_viewer === true;
  const readsComment = isComment && reviewControls.approve && !action.content_withheld && !action.content_redacted && !commentRefused;
  const compactCut = view === 'compact' && (compactContent.cut || (fits !== true && (content.blocks.length > 0 || isComment)));
  const contentState: ApprovalContentState = action.content_redacted || restRefused === 'unseen' ? 'unseen'
    : retiredEmailAction ? 'loading'
    : special ? (view === 'compact' ? 'cut' : specialReady ? 'complete' : 'loading')
    : lostDocument || restRefused === 'gone' || restRefused === 'withheld' ? 'refused'
    : isComment && action.content_withheld ? 'withheld'
    : isComment && !readsComment ? 'refused'
    : isComment && commentState !== 'shown' ? (commentState === 'failed' ? 'failed' : 'loading')
    : content.withheld ? 'withheld'
    : restWanted || tasksUnread ? 'loading'
    : restRefused === 'failed' && view === 'full' ? 'failed'
    : content.part ? 'part'
    : compactCut ? 'cut' : 'complete';
  const restUnread = restRefused === 'failed' && view === 'full';
  const press = restUnread ? 'none' : approvalPress({ view, content: contentState, level: fresh ? stricterLevel(approvalLevel(action), approvalLevel(fresh)) : approvalLevel(action), unnamed: content.unnamed });
  // An agent's suggested document edit (M9; DOCS-UI U7): DocumentSuggestionCard while it is pending, the review's words once settled.
  const isDocumentEdit = action.action === 'edit_document';
  const isExternalDecision = action.action === 'external_decision';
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
      scope={sessionCacheScope} onState={onCommentState} />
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
  const appRunInspector = isAppRunAction && showAppRunInspector && appRunReference?.runId ? (
    <AppRunInspector
      runId={appRunReference.runId}
      onClose={() => setShowAppRunInspector(false)}
      onReopen={() => setShowAppRunInspector(true)}
    />
  ) : null;

  /** Shows the answer until the list this card is in is read again. */
  function settle(result: AgentActionMutationResult, asked: 'approved' | 'rejected') {
    const status = getApprovalMutationStatus(result, asked);
    if (result && typeof result === 'object') {
      if ('result' in result) setLocalResult(result.result);
      if (result.receipt) setLocalReceipt(result.receipt);
      setLocalNote(result.decision_note ?? null);
    }
    if (status === 'failed') {
      setLocalError(result && typeof result.error === 'string' ? result.error : 'The approved action did not complete.');
    }
    setLocalStatus(status);
  }

  async function checkAgain() {
    setLocalError(null);
    pressedAction(action.id);
    try {
      const now = await checkApproval(action.id);
      if (now.status === 'pending') setLocalStatus(null);
      else settle(now as AgentActionMutationResult, 'approved');
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Could not check. Try again.');
    }
  }

  async function handleApprove() {
    if (deciding.current || isBusy || retiredEmailAction
      || (needsTaskLinkReview && !reviewedTaskLink)
      || (needsRuntimeReview && !runtimeReviewReady) || (needsNativeReview && (!nativeReviewReady
        || !nativeReviewed || Date.now() >= nativeReviewed.expiresAt))) return;
    deciding.current = true;
    setLocalError(null);
    setLocalStatus('approving');
    pressedAction(action.id);
    try {
      const result = await onApprove(action.action === 'task_update' ? warning?.mark : undefined);
      // A retryable failure leaves the action pending: keep the controls and say so.
      const retryMessage = retryableApprovalMessage(result);
      if (retryMessage) {
        setLocalStatus(null);
        setLocalError(retryMessage);
        return;
      }
      settle(result, 'approved');
    } catch (err) {
      setLocalStatus(null);
      setLocalError(action.action === 'task_update' && err instanceof TaskChangedError
        ? err : err instanceof Error ? err.message : 'Approval failed.');
    } finally {
      deciding.current = false;
    }
  }

  function openFull() {
    openedAt.current = Date.now();
    if (restRefused === 'failed') setWhole(null);
    setOpenedFor(action.id);
  }

  /** Reads the rest again. The button goes with the press, so the card keeps the place. */
  function tryRestAgain() {
    openedAt.current = Date.now();
    setWhole(null);
    cardRef.current?.focus({ preventScroll: true });
  }

  function pressMain() {
    if (press === 'review') openFull();
    else if (Date.now() - openedAt.current < OPENED_GUARD_MS) return;
    else if (press === 'confirm') setConfirming(true);
    else if (press === 'approve') void handleApprove();
  }

  async function handleReject() {
    if (deciding.current || isBusy) return;
    deciding.current = true;
    setLocalError(null);
    setLocalStatus('rejecting');
    pressedAction(action.id);
    try {
      settle(await onReject(), 'rejected');
    } catch (err) {
      setLocalStatus(null);
      setLocalError(err instanceof Error ? err.message : 'Rejection failed.');
    } finally {
      deciding.current = false;
    }
  }

  async function handleVerifyExternalDecision() {
    if (deciding.current || isBusy || verifyingExternal) return;
    deciding.current = true;
    setVerifyingExternal(true);
    setLocalError(null);
    try {
      const response = await api.post(
        `/api/work-records/external-decisions/${encodeURIComponent(action.id)}/verify`,
        { verification_source: 'operator_ui' },
      );
      const payload = await response.json().catch(() => null) as {
        error?: unknown;
        decision?: { result?: unknown };
        result?: unknown;
      } | null;
      if (!response.ok) {
        setLocalError(
          typeof payload?.error === 'string' && payload.error.trim()
            ? payload.error
            : 'Could not verify this external decision. Try again.',
        );
        return;
      }
      setLocalResult(payload?.decision?.result ?? payload?.decision ?? payload?.result ?? payload);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Could not verify this external decision. Try again.');
    } finally {
      setVerifyingExternal(false);
      deciding.current = false;
    }
  }

  const note = action.decision_note ?? localNote;
  const dismissed = resolvedStatus === 'rejected' && action.receipt?.dismissed_at;
  // Its own card is drawn from its content: who does not get that reads one line, as after a dismissal.
  if (isExternalDecision && (dismissed || (action.content_redacted && resolvedStatus === 'approved'))) return <ActionReceipt action={action} note={note} />;
  if (isExternalDecision) {
    const externalDecision = externalDecisionViewModelFromAgentAction({
      ...action,
      approval_status:
        localStatus === 'approved' || localStatus === 'rejected' || localStatus === 'expired'
          ? localStatus
          : action.approval_status,
      result: localResult ?? action.result,
    });
    const externalBusy = isBusy || verifyingExternal;
    const externalErrorText = localError ? approvalErrorText(localError) : null;
    return (
      <div className="mt-2.5 grid w-full min-w-0 max-w-[460px] gap-2 sm:max-w-[540px]">
        <ExternalDecisionCard
          decision={externalDecision}
          busy={externalBusy}
          onAuthorize={reviewControls.approve ? () => { void handleApprove(); } : undefined}
          onReject={reviewControls.reject ? () => { void handleReject(); } : undefined}
          onVerify={action.viewer_can_verify ? () => { void handleVerifyExternalDecision(); } : undefined}
        />
        {externalErrorText && (
          <Callout tone="error" urgent>
            <span className="break-words [overflow-wrap:anywhere]">{externalErrorText}</span>
          </Callout>
        )}
      </div>
    );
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
    const what = isCapture && captureAction ? captureAction : displayLabel.toLowerCase();
    return (
      <ActionLine tone="quiet" icon={<InlineSpinner />} focusFor={action.id}>
        <span className="min-w-0 break-words font-medium [overflow-wrap:anywhere]">
          {checking ? 'We could not read the answer. Checking…'
            : resolvedStatus === 'executing' ? `Approved. Running… ${presentation.headline}.`
            : `${resolvedStatus === 'rejecting' ? 'Rejecting' : 'Approving'} ${what}...`}
        </span>
      </ActionLine>
    );
  }

  const noted = note ? <span className="min-w-0 break-words">{note}</span> : null;
  if (resolvedStatus === 'unknown') {
    return (
      <ActionLine tone="wait" icon={<CircleHelp size={16} strokeWidth={1.8} />} focusFor={action.id}>
        <div className="min-w-40 flex-1 break-words [overflow-wrap:anywhere]">
          <p className="font-medium">{checking ? 'We could not read the answer. Checking…' : 'We could not read the answer, so this may or may not be done.'}</p>
          <p style={{ color: 'var(--on-surface-variant)' }}>{presentation.headline}.{note ? ` ${note}` : ''}</p>
          {localError && <p role="alert" style={{ color: 'var(--error)' }}>{approvalErrorText(localError)}</p>}
        </div>
        <button type="button" onClick={() => { void checkAgain(); }} disabled={checking} className="deft-btn deft-btn-secondary">Check again</button>
      </ActionLine>
    );
  }

  const finished: AgentAction = { ...action, names, result: localResult ?? action.result, receipt: action.receipt ?? localReceipt };
  const signedReceiptLink = !isAppRunAction && hasReceipt && (
    <button type="button" onClick={() => setShowReceipt(true)} className={LINE_LINK}>
      <ReceiptText size={12} strokeWidth={1.7} aria-hidden="true" />
      View receipt
    </button>
  );
  if (resolvedStatus === 'approved') {
    // How much of a suggested edit was accepted; one that went straight in was never suggested.
    const said = documentEditPartial ? acceptedSome(documentEditPartial.applied, documentEditPartial.total)
      : isDocumentEdit && wasAcceptedInPart(finished.result) ? SUGGESTION_ACCEPTED_IN_PART
      // How much of it is part of its content.
      : isDocumentEdit && !finished.receipt?.ran_without_approval ? action.content_redacted ? SUGGESTION_REVIEWED : SUGGESTION_ACCEPTED
      : isAppRunAction ? completedLabel : undefined;
    const unsettledRun = appRunTerminalFailure || appRunPendingOutcome || appRunOutcomeUnavailable;
    return (
      <>
        {unsettledRun ? (
          <ActionLine tone={appRunTerminalFailure ? 'error' : appRunPendingOutcome ? 'wait' : 'quiet'}
            icon={appRunTerminalFailure ? <AlertTriangle size={16} strokeWidth={1.8} />
              : appRunPendingOutcome ? <Clock3 size={16} strokeWidth={1.8} />
              : <ReceiptText size={16} strokeWidth={1.8} />} focusFor={action.id}>
            <span className="font-medium">{completedLabel}</span>
            {noted}
            {appRunInspectorButton}
          </ActionLine>
        ) : (
          <ActionReceipt action={finished} label={completedLabel} said={said} note={note}>
            {documentEditReviewHref && (
              <Link href={documentEditReviewHref} className={LINE_LINK}>
                <ExternalLink size={12} strokeWidth={1.7} aria-hidden="true" />
                {REVIEW_IN_DOCUMENT}
              </Link>
            )}
            {appRunInspectorButton}
            {signedReceiptLink}
          </ActionReceipt>
        )}
        {!isAppRunAction && <ReceiptViewer actionId={action.id} isOpen={showReceipt} onClose={() => setShowReceipt(false)} />}
        {appRunInspector}
      </>
    );
  }

  if (resolvedStatus === 'failed') {
    // The answer to this card's own approval, not what was noted while it waited.
    const reason = localStatus === 'failed' ? localError : action.error ?? localError;
    const failedAction = captureAction ?? (action.action === 'task_update' ? 'update a task' : 'complete this action');
    return (
      <>
        <ActionLine tone="error" icon={<AlertTriangle size={16} strokeWidth={1.8} />} focusFor={action.id}>
          <div className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
            <p className="font-medium">
              {isAppRunAction
                ? 'App action could not run.'
                : isCapture
                  ? `${getAgentActionProposerName(action)} could not ${failedAction}.`
                  : `Approved, but ${displayLabel.toLowerCase()} did not complete.`}
            </p>
            <p className="mt-0.5" style={{ color: 'var(--on-surface-variant)' }}>
              {reason ? truncate(stripHtml(reason), 160) : 'The proposal is preserved for review.'}
            </p>
            {note && <p className="mt-0.5">{note}</p>}
            {isAppRunAction ? appRunInspectorButton : isCapture ? (
              <Link href="/inbox?lane=activity" className={LINE_LINK} style={{ color: 'var(--primary)' }}>
                Open Notifications
                <ExternalLink size={12} strokeWidth={1.7} aria-hidden="true" />
              </Link>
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
        <ActionLine tone="quiet" icon={<Clock3 size={16} strokeWidth={1.7} />} focusFor={action.id}>
          <span className="min-w-0 flex-1 break-words">{isAppRunAction ? 'App action expired before review.' : isDocumentEdit ? SUGGESTION_EXPIRED
            : `${presentation.headline}. This expired before anyone decided. Check the source before recreating it.`}</span>
          {noted}
          {appRunInspectorButton}
        </ActionLine>
        {appRunInspector}
      </>
    );
  }

  if (resolvedStatus === 'undone') {
    return finished.receipt ? <ActionReceipt action={finished} note={note} /> : (
      <ActionLine tone="quiet" icon={<RotateCcw size={16} strokeWidth={1.8} />} focusFor={action.id}><span>{displayLabel} undone</span>{noted}</ActionLine>
    );
  }

  if (resolvedStatus === 'rejected') {
    const said = isAppRunAction ? 'App action rejected' : isDocumentEdit ? SUGGESTION_REJECTED : undefined;
    return (
      <>
        {dismissed ? (
          <ActionReceipt action={finished} said={said} note={note}>
            {appRunInspectorButton}
            {signedReceiptLink}
          </ActionReceipt>
        ) : (
          <ActionLine tone="quiet" icon={<XCircle size={16} strokeWidth={1.8} />} focusFor={action.id}>
            <span>{said ?? (isCapture ? 'Capture dismissed' : `${displayLabel} rejected`)}</span>
            {noted}
            {appRunInspectorButton}
            {signedReceiptLink}
          </ActionLine>
        )}
        {!isAppRunAction && <ReceiptViewer actionId={action.id} isOpen={showReceipt} onClose={() => setShowReceipt(false)} />}
        {appRunInspector}
      </>
    );
  }

  const agent = getAgentActionProposerName(action);
  const reader = action.requested_by_name?.trim() || 'the person who asked';
  const notShown = contentState === 'unseen' ? 'Someone who can open this has to approve it.'
    : contentState === 'refused' ? (commentRefused || restRefused === 'gone' ? GONE : lostDocument ? LOST_DOCUMENT
      : restRefused === 'withheld' ? `Only ${reader} can read the rest of this.` : ONLY_REQUESTER)
    : restUnread ? `${content.part} The rest could not be loaded.`
    : !special && content.part ? content.part
    : contentState !== 'withheld' ? null
    : action.content_withheld ? `Only ${reader} can read this draft.`
    : 'Deft cannot show all of this here.';
  const noPlace = action.target?.kind === 'thread' && action.target.name ? NO_THREAD : NO_PLACE;
  const thing = connected ? '' : disclosed && presentation.title ? truncate(presentation.title, 160) : namedIn(content.blocks);
  const asked = taskIds.length > 0 ? approvalRequest({ ...action, names }, chat, true).headline : presentation.headline;
  const confirmText = [
    `${asked}${thing ? `: ${thing}` : ''}.`,
    !notShown ? '' : content.part === notShown ? notShown : `You have not been shown all of it. ${notShown}`,
    content.unnamed ? noPlace : '',
    action.action === 'wiki_create' && newPageScope(action.params) === 'unknown' ? 'Everyone in the workspace will see it.' : '',
    connected ? RUNS_OUTSIDE : '',
  ].filter(Boolean).join(' ');
  const time = action.created_at ? <ApprovalTime at={action.created_at} /> : null;
  const audience = approvalAudience(action);
  const closes = guestsLosePage(action);
  const chips = disclosed ? [presentation.badge, ...presentation.chips.map((chip) => chip.label), isAppRunAction ? presentation.sourceLabel : null]
    .filter((label, index, all): label is string => Boolean(label) && all.indexOf(label) === index) : [];
  const shownBlocks = special ? [] : view === 'compact' ? compactContent.blocks : content.blocks;
  const reviewAbove = view === 'full' && <>{taskLinkReviewPanel}{runtimeReviewPanel}{nativeReviewPanel}</>;

  return (
    <section ref={cardRef} tabIndex={-1} aria-label={presentation.headline} data-approval-card="" data-approval-view={view}
      className="deft-soft-card mt-2.5 grid w-full min-w-0 max-w-[460px] gap-2.5 px-4 py-3.5 outline-none sm:max-w-[540px]"
      style={{ color: 'var(--on-surface)' }}>
      <header className="min-w-0">
        <p className="break-words text-[14px] font-semibold leading-5 [overflow-wrap:anywhere]">{presentation.headline}</p>
        {(time || audience) && (
          <p className="mt-0.5 break-words text-[12px] leading-4 [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>
            {time}{time && audience ? ', ' : ''}{audience}
          </p>
        )}
        {resolvedStatus === 'pending' && action.employee_state && (
          <p className="mt-1 text-[12px] font-medium leading-4">{EMPLOYEE_STATE_LABEL[action.employee_state]}</p>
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
        <ApprovalContentView blocks={shownBlocks} compact={view === 'compact'} onFits={onFits}
          onShowAll={compactCut && (compactContent.cut || fits === false) ? openFull : undefined}>{commentPreviewPanel}</ApprovalContentView>
      ) : !special && !disclosed && !notShown && taskIds.length === 0 && (
        <p className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Nothing more was sent with this.</p>
      )}
      {reviewAbove}
      {notShown && <CardNotice icon={<Lock size={14} strokeWidth={1.9} />}>{notShown}</CardNotice>}
      {content.unnamed && <CardNotice icon={<CircleHelp size={14} strokeWidth={1.9} />}>{noPlace}</CardNotice>}
      {closes && <CardNotice icon={<Lock size={14} strokeWidth={1.9} />}>{closes}</CardNotice>}
      {connected && <CardNotice icon={<Plug size={14} strokeWidth={1.9} />}>{RUNS_OUTSIDE}</CardNotice>}
      {retiredEmailAction && <p role="status" className="text-[13px]">This historical action is unavailable. Use the installed connected app to review a new action.</p>}

      {showDetails && (
        <div id={detailsId} className="grid min-w-0 gap-1.5 break-words border-t pt-2.5 text-[12px] leading-4 [overflow-wrap:anywhere]"
          style={{ borderColor: 'var(--ghost-border)', color: 'var(--on-surface-variant)' }}>
          <p>{isAppRunAction ? presentation.sourceLabel : `Proposed by ${agent}`}{action.requested_by_name && action.asked !== false && action.proposer !== 'user' ? `, asked by ${action.requested_by_name}` : ''}</p>
          {namesDeftTasks(action) && typeof action.params.requested_by_agent === 'string' && <p>Requested by agent {action.params.requested_by_agent}</p>}
          {taskIds.map(({ key, id }) => <p key={id}>{key.startsWith('parent_') ? 'Parent task' : key.startsWith('target_') ? 'Other task' : 'Task'} ID: {id}</p>)}
          {content.codes.map(({ label, id }) => <p key={`${label}:${id}`}>{label}: {id}</p>)}
          {captureLabel && <p>{captureLabel}</p>}
          {captureReason && <p>Why: {captureReason}</p>}
          {sourceQuote && <p>“{sourceQuote}”</p>}
          {!sourceQuote && !captureLabel && (action.proposer === 'employee' || action.source === 'mcp') && <p>No chat message came with this proposal.</p>}
          {workIntentStatus && action.params.work_intent_status !== 'proposed' && <p>Status: {workIntentStatus}</p>}
          {metaChips.length > 0 && <p>{metaChips.join(', ')}</p>}
          {isPossiblyStale && <p>This draft is older than an hour. Re-read the thread if the work has moved on.</p>}
          <p>Nothing changes until you approve.</p>
          {sourceMessageId && sourceSpaceId && (
            <Link href={`/chat?space=${sourceSpaceId}&message=${sourceMessageId}`} className={LINE_LINK} style={{ color: 'var(--primary)' }}>
              Open source message
              <ExternalLink size={12} strokeWidth={1.7} aria-hidden="true" />
            </Link>
          )}
        </div>
      )}

      {localError && <Callout tone="error" urgent><span className="break-words [overflow-wrap:anywhere]">{approvalErrorText(localError)}</span></Callout>}

      <div className="flex flex-wrap items-center gap-2">
        {reviewControls.approve && restUnread && (
          <button type="button" onClick={tryRestAgain} disabled={isBusy} className="deft-btn deft-btn-secondary">Try again</button>
        )}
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
        {appRunInspectorButton}
        <button type="button" onClick={() => setShowDetails((value) => !value)} aria-expanded={showDetails} aria-controls={showDetails ? detailsId : undefined}
          className="deft-btn deft-btn-ghost deft-slim">
          Details
        </button>
        {variant === 'compact' && view === 'full' && (
          <button type="button" onClick={() => setOpenedFor(null)} className="deft-btn deft-btn-ghost deft-slim">Show less</button>
        )}
      </div>
      {appRunInspector}
      {confirming && press === 'confirm' && connected && (
        <ConnectedToolConfirm title={`${presentation.approveLabel}?`} message={confirmText} blocks={content.blocks} confirmLabel={presentation.approveLabel}
          danger={TAKES_AWAY.test(presentation.approveLabel)} returnFocusRef={approveRef}
          onCancel={() => setConfirming(false)}
          onConfirm={() => { setConfirming(false); void handleApprove(); }} />
      )}
      {confirming && press === 'confirm' && !connected && (
        <ConfirmDialog title={`${presentation.approveLabel}?`} message={confirmText} confirmLabel={presentation.approveLabel}
          danger={TAKES_AWAY.test(presentation.approveLabel)} returnFocusRef={approveRef}
          onCancel={() => setConfirming(false)}
          onConfirm={() => { setConfirming(false); void handleApprove(); }} />
      )}
    </section>
  );
}

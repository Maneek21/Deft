import { stripHtml } from '@/lib/strip-html';
import { ACCEPT_ALL, SUGGESTED_EDIT, SUGGESTION_ACCEPTED } from '@/lib/document-copy';
import { formatDueDate } from '@/lib/due-date';
import type { AgentActionReceipt } from '@/lib/agent-action-undo';
import type { ApprovalReviewLevel, ApprovalTarget, RecordFacts } from '@/lib/approval-action';
import { isRawId, shortTaskName, TASK_KEY } from '@/lib/agent-task-review-labels';
import { humanizeToolName } from '@/lib/tool-display';

export type AgentActionForPresentation = {
  action: string;
  params: Record<string, any>;
  approval_tier?: 'auto' | 'quick' | 'full' | string | null;
  source?: string | null;
  employee_name?: string | null;
  /** False when nobody asked: `requested_by_name` is then only who reviews it. Absent otherwise. */
  asked?: boolean;
  /** On a change to an app record. */
  record_facts?: RecordFacts;
  /** The person who asked, when this reader may be told. */
  requested_by_name?: string | null;
  proposer?: 'user' | 'employee' | 'defty' | 'unknown' | string | null;
  connected_tool?: boolean;
  /** The server left out what it holds: a field that is missing says nothing then. */
  content_redacted?: boolean;
  created_at?: string;
  /** Where it lands, as the server says. Absent from a server that does not say. */
  target?: ApprovalTarget | null;
  /** The guests a change to a Knowledge page concerns: of which room, and whether they read it afterwards. */
  guest_readers?: { room_name: string | null; reads: boolean };
  /**
   * What the card has looked up for this reader (lib/agent-task-review-labels.ts), by `kind:id`. Never from the
   * proposal. Absent until the look-up has ended; a task that is not in it has no name this reader can be told.
   */
  names?: Record<string, string>;
};

export type ApprovalIconName =
  | 'task'
  | 'message'
  | 'knowledge'
  | 'note'
  | 'calendar'
  | 'canvas'
  | 'module'
  | 'plan'
  | 'admin'
  | 'generic';

export type ApprovalChipIconName =
  | 'user'
  | 'calendar'
  | 'project'
  | 'book'
  | 'task'
  | 'message'
  | 'shield'
  | 'clock'
  | 'tag';

export type ApprovalCardPresentation = {
  kind:
    | 'task_create'
    | 'task_update'
    | 'message'
    | 'knowledge'
    | 'note'
    | 'calendar'
    | 'canvas'
    | 'module'
    | 'app_run'
    | 'plan'
    | 'admin'
    | 'generic';
  icon: ApprovalIconName;
  eyebrow: string;
  headline: string;
  title: string;
  summary: string;
  /** The card shows the whole summary instead of its first two lines. */
  fullSummary?: true;
  approveLabel: string;
  doneLabel: string;
  sourceLabel: string;
  detailsLabel: string;
  emptyDetails: string;
  badge?: string;
  badgeTone?: 'neutral' | 'caution' | 'danger';
  chips: Array<{ label: string; icon?: ApprovalChipIconName }>;
};

const APP_RUN_STATES = new Set([
  'pending',
  'pending_approval',
  'running',
  'waiting_external',
  'succeeded',
  'failed',
  'cancelled',
  'expired',
  'unknown_outcome',
]);

export type AppRunReference = {
  runId: string;
  runState: string | null;
};

function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/**
 * The action row's host-written run_id is authoritative. A returned safe
 * result can refine its state only when it names that same run.
 */
export function getAppRunReference(
  params: Record<string, unknown>,
  result: unknown,
): AppRunReference | null {
  const runId = params.run_id;
  if (typeof runId !== 'string' || !runId.trim()) return null;
  const outer = objectValue(result);
  const candidates = [outer, objectValue(outer?.result), params];
  for (const candidate of candidates) {
    if (candidate?.run_id !== runId) continue;
    const runState = candidate?.run_state;
    return {
      runId,
      runState: typeof runState === 'string' && APP_RUN_STATES.has(runState) ? runState : null,
    };
  }
  return { runId, runState: null };
}

export function getAppRunApprovalCompletionLabel(runState: string | null): string {
  if (runState === null) return 'App action approved — outcome unavailable';
  if (runState === 'succeeded') return 'App action completed';
  if (runState === 'failed') return 'App action failed after approval';
  if (runState === 'cancelled') return 'App action cancelled after approval';
  if (runState === 'expired') return 'App action expired after approval';
  if (runState === 'unknown_outcome') return 'App action outcome is unknown';
  return 'App action approved — delivery pending';
}

export function getAppRunInspectorLabel(approvalStatus: string, runState: string | null): string {
  if (approvalStatus === 'pending') return 'Inspect pending App Run';
  if (approvalStatus === 'rejected') return 'Inspect rejected App Run';
  if (runState === 'succeeded' || runState === 'failed' || runState === 'cancelled'
    || runState === 'expired' || runState === 'unknown_outcome') {
    return 'Inspect outcome and receipts';
  }
  return 'Inspect App Run receipts';
}

export type AgentActionDisplayStatus = 'pending' | 'unknown' | 'approved' | 'rejected' | 'expired' | 'undone' | 'failed' | 'executing' | string;

/**
 * The state an approval surface shows for an action row. An approved
 * action whose execution failed (`error` set) is failed, never done; an
 * approval still being carried out is executing. App Run actions keep their
 * own run-state presentation.
 */
export function getAgentActionDisplayStatus(action: {
  action: string;
  source?: string | null;
  status?: string;
  approval_status?: string;
  error?: string | null;
  result?: unknown;
}): AgentActionDisplayStatus {
  const status = action.status ?? action.approval_status ?? 'pending';
  if (status !== 'approved') return status;
  if (action.action === 'app_run_invoke' || action.source === 'app_run') return status;
  if (typeof action.error === 'string' && action.error.trim()) return 'failed';
  if (objectValue(action.result)?.lifecycle_state === 'executing') return 'executing';
  return status;
}

/**
 * The state to show after an approve or reject call returns. `fallback` is
 * the decision that was requested.
 */
export function getApprovalMutationStatus(
  result: unknown,
  fallback: 'approved' | 'rejected',
): 'approved' | 'rejected' | 'failed' | 'executing' | 'unknown' | 'undone' | 'expired' {
  const body = objectValue(result);
  const status = body?.status ?? body?.approval_status;
  if (status === 'rejected' || status === 'failed' || status === 'executing' || status === 'unknown' || status === 'undone' || status === 'expired') return status;
  if (status === 'approved') return body?.success === false ? 'failed' : 'approved';
  return fallback;
}

/**
 * The message to show when an approve answered that the action did not
 * complete but is still pending and can be approved again. Null for any
 * other answer.
 */
export function retryableApprovalMessage(result: unknown): string | null {
  const body = objectValue(result);
  if (body?.status !== 'pending' || body.retryable !== true) return null;
  // Some reasons start with a code for programs ("TASK_NOT_FOUND: …").
  const why = typeof body.error === 'string' ? body.error.trim().replace(/^[A-Z]+(?:_[A-Z]+)+: /, '') : '';
  const reason = why ? ` Reason: ${why}` : '';
  if (body.approve_again === false) return `This did not complete, and approving it again will not change that. You can dismiss it.${reason}`;
  return `This did not complete. It is still waiting for approval, so you can approve it again.${reason}`;
}

/**
 * The action to keep on screen after its approve answered "failed": approved,
 * with the reason from the answer. Null for any other answer.
 */
export function failedApprovalSnapshot<T extends { id: string }>(action: T, result: unknown) {
  if (getApprovalMutationStatus(result, 'approved') !== 'failed') return null;
  const error = objectValue(result)?.error;
  return {
    ...action,
    status: 'approved',
    approval_status: 'approved',
    error: typeof error === 'string' && error.trim() ? error : 'The approved action did not complete.',
  };
}

/**
 * The action to keep on screen after a decision was answered: failed with its
 * reason, done with its receipt, still running, or with an answer nobody could
 * read. One that somebody else had already decided is kept however it ended,
 * with the line that says so. Its error is the answer's, or none: what was
 * noted while it waited says nothing about how it ended. Null when there is
 * nothing to show: it still waits, or was dismissed here. `replaces`: something of it already stands on
 * the screen ("Running…"), so a dismissal is said too.
 */
export function settledApprovalSnapshot<T extends { id: string; action?: string; source?: string | null; params?: Record<string, unknown> }>(action: T, answer: unknown, replaces = false) {
  const body = objectValue(answer);
  const note = typeof body?.decision_note === 'string' ? { decision_note: body.decision_note } : {};
  const failed = failedApprovalSnapshot(action, answer);
  if (failed) return { ...failed, ...note };
  if (!body || typeof body.status !== 'string' || body.status === 'pending') return null;
  if (!['approved', 'executing', 'unknown', 'expired', 'undone'].includes(body.status) && !replaces && !body.decision_note) return null;
  return {
    ...action,
    ...note,
    status: body.status,
    approval_status: body.status === 'executing' ? 'approved' : body.status,
    error: typeof body.error === 'string' && body.error.trim() ? body.error : null,
    ...(body.result === undefined ? {} : { result: body.result }),
    ...(body.target === undefined ? {} : { target: body.target as ApprovalTarget | null }),
    ...(objectValue(body.receipt) ? { receipt: body.receipt as AgentActionReceipt } : {}),
  };
}

export type TaskLinkReview = {
  record: { label: string; href: string };
  task: { identifier: string; title: string; project_name: string; href: string };
};

function safeReviewHref(value: unknown, kind: 'record' | 'task'): string | null {
  if (typeof value !== 'string' || value.length > 2_048 || !value.startsWith('/') || value.startsWith('//')) return null;
  try {
    const url = new URL(value, 'https://deft.invalid');
    if (url.origin !== 'https://deft.invalid' || url.hash) return null;
    if (kind === 'record') {
      const match = /^\/modules\/([^/]+)\/([^/]+)\/([^/]+)$/u.exec(url.pathname);
      if (!match || url.search) return null;
      const decoded = match.slice(1).map((part) => decodeURIComponent(part!));
      if (decoded.some((part) => !part || part.includes('/') || part.includes('\\'))) return null;
    } else {
      const task = url.searchParams.get('task');
      if (url.pathname !== '/tasks' || !task || task.length > 128 || url.searchParams.getAll('task').length !== 1) return null;
      if ([...url.searchParams.keys()].some((key) => key !== 'task')) return null;
    }
    return `${url.pathname}${url.search}`;
  } catch {
    return null;
  }
}

function reviewText(value: unknown, maximum: number): string | null {
  const text = cleanText(value);
  return text && text.length <= maximum ? text : null;
}

export function normalizeTaskLinkReview(value: unknown): TaskLinkReview | null {
  const body = objectValue(value);
  const record = objectValue(body?.record);
  const task = objectValue(body?.task);
  const recordLabel = reviewText(record?.label, 300);
  const recordHref = safeReviewHref(record?.href, 'record');
  const taskIdentifier = reviewText(task?.identifier, 128);
  const taskTitle = reviewText(task?.title, 500);
  const projectName = reviewText(task?.project_name, 200);
  const taskHref = safeReviewHref(task?.href, 'task');
  if (!recordLabel || !recordHref || !taskIdentifier || !taskTitle || !projectName || !taskHref) return null;
  return {
    record: { label: recordLabel, href: recordHref },
    task: { identifier: taskIdentifier, title: taskTitle, project_name: projectName, href: taskHref },
  };
}

const INTERNAL_APPROVAL_PARAM_KEYS = new Set([
  'idempotency_key',
  'expected_manifest_digest',
  'expected_revision',
  'manifest_digest',
  'proposal_node_id',
  'proposal_depends_on',
  'source_message_id',
  'source_space_id',
  'origin_space_id',
  'requested_by_user_id',
  'agent_employee_id',
  'org_id',
  'user_id',
  // The title the server keeps for a note_to_wiki's requester: the card's summary names the document from it.
  'resolved_note_title',
]);

export function getSafeGenericParams(params: Record<string, unknown>) {
  return Object.entries(params).filter(([key, value]) => {
    if (value === undefined || value === null || value === '') return false;
    if (INTERNAL_APPROVAL_PARAM_KEYS.has(key)) return false;
    if (key.startsWith('proposal_') || key.startsWith('debug_') || key.startsWith('__deft_')) return false;
    if (key.endsWith('_id') || key.endsWith('_ids')) return false;
    return true;
  });
}

function cleanText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return stripHtml(value).replace(/\s+/g, ' ').trim();
}

export function truncateApprovalText(value: string, max = 140) {
  const cleaned = value.replace(/\s+/g, ' ').trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 3)}...` : cleaned;
}

/** The most of an approval's error a card shows. No refusal the server writes comes near it. */
export const APPROVAL_ERROR_TEXT_LIMIT = 1000;

/**
 * What a card shows when an approve or a reject failed or was refused: the
 * whole message on one line of text. The reason is what the reviewer acts
 * on (a note_to_wiki refusal states its rule in a second sentence), so it is
 * cut only when it runs past APPROVAL_ERROR_TEXT_LIMIT, which keeps a
 * runaway text from filling the card.
 */
export function approvalErrorText(message: string): string {
  return truncateApprovalText(message, APPROVAL_ERROR_TEXT_LIMIT);
}

export function getStringParam(params: Record<string, any>, keys: string[]) {
  for (const key of keys) {
    const value = params[key];
    if (typeof value === 'string' && value.trim()) return cleanText(value);
  }
  return '';
}

function getNestedStringParam(params: Record<string, any>, keys: string[]) {
  for (const key of keys) {
    const parts = key.split('.');
    let value: unknown = params;
    for (const part of parts) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        value = undefined;
        break;
      }
      value = (value as Record<string, unknown>)[part];
    }
    if (typeof value === 'string' && value.trim()) return cleanText(value);
  }
  return '';
}

function getSubtaskDrafts(params: Record<string, any>): Array<{ title: string }> {
  const subtasks = params.subtasks;
  if (!Array.isArray(subtasks)) return [];
  return subtasks
    .map((subtask) => {
      if (!subtask || typeof subtask !== 'object') return { title: '' };
      return { title: cleanText((subtask as Record<string, unknown>).title) };
    })
    .filter((subtask) => subtask.title.length > 0);
}

function getNumberParam(params: Record<string, any>, keys: string[]) {
  for (const key of keys) {
    const value = params[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
  }
  return null;
}

function getDueLabel(params: Record<string, any>) {
  // A task's due date is a calendar date, the same in every time zone (lib/due-date.ts).
  const dueDate = getNestedStringParam(params, ['due_date', 'dueDate', 'deadline', 'patch.due_date']);
  if (dueDate) {
    return formatDueDate(dueDate, { year: 'numeric', month: 'short', day: 'numeric' }, undefined) ?? formatApprovalDateTime(dueDate);
  }
  const value = getNestedStringParam(params, ['due_at', 'scheduled_for', 'remind_at']);
  if (!value) return '';
  return formatApprovalDateTime(value);
}

/**
 * A date or date-time a reviewer approves, in full: a date-only value as a
 * calendar date, anything with a time as date, time and time zone.
 */
export function formatApprovalDateTime(value: string): string {
  const trimmed = value.trim();
  const parsed = new Date(trimmed);
  if (!/^\d{4}-\d{2}-\d{2}/.test(trimmed) || !Number.isFinite(parsed.getTime())) {
    return truncateApprovalText(trimmed, 40);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return parsed.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
  }
  return parsed.toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  });
}

const TASK_PATCH_HANDLED_KEYS = new Set([
  'status', 'assignee_name', 'priority', 'due_date', 'label_name', 'comment', 'task_identifier',
]);

function humanizeField(key: string) {
  return key.replace(/_id$/, '').replaceAll('_', ' ');
}

/**
 * Every change a task mutation will make, including fields it clears, so a
 * reviewer never approves a write they cannot see.
 */
export function getTaskChangeList(params: Record<string, any>, actionName = ''): string[] {
  const changes: string[] = [];
  const add = (change: string) => {
    if (change && !changes.includes(change)) changes.push(change);
  };
  const status = getNestedStringParam(params, ['new_status', 'status', 'patch.status']);
  if (status) add(`move to ${status.replaceAll('_', ' ')}`);
  const assignee = getNestedStringParam(params, ['assignee_name', 'assignee', 'patch.assignee_name']);
  if (assignee) add(`assign to ${assignee}`);
  const priority = getNestedStringParam(params, ['priority', 'patch.priority']);
  if (priority) add(`set priority ${priority.toUpperCase()}`);
  const due = getDueLabel(params);
  if (due) add(`set due ${due}`);
  const label = getNestedStringParam(params, ['label_name', 'patch.label_name']);
  if (label) add(`add label ${label}`);
  const comment = getNestedStringParam(params, ['comment', 'content', 'patch.comment']);
  if (comment) add('add a comment');
  if (actionName === 'set_due_date' && 'due_date' in params && (params.due_date === null || params.due_date === '')) {
    add('clear due date');
  }
  if (actionName === 'assign_task' && !assignee && 'assignee_name' in params
    && (params.assignee_name === null || params.assignee_name === '')) {
    add('clear assignee');
  }
  const patch = objectValue(params.patch);
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === null || (typeof value === 'string' && !value.trim())) {
      add(`clear ${humanizeField(key)}`);
      continue;
    }
    if (TASK_PATCH_HANDLED_KEYS.has(key)) continue;
    if (key === 'assignee_id') {
      if (!assignee) add('change assignee');
    } else if (key === 'title' && typeof value === 'string') {
      add(`rename to "${truncateApprovalText(cleanText(value), 40)}"`);
    } else if (typeof value === 'string' && /(_date|_at)$/.test(key)) {
      add(`set ${humanizeField(key)} ${formatApprovalDateTime(value)}`);
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      add(`set ${humanizeField(key)} to ${String(value)}`);
    } else {
      add(`update ${humanizeField(key)}`);
    }
  }
  return changes;
}

function getScopeLabel(params: Record<string, any>) {
  const scope = getStringParam(params, ['scope', 'visibility']);
  if (scope === 'org') return 'Team-wide';
  if (scope === 'space') return params.space_name ? `#${cleanText(params.space_name)}` : 'Space scoped';
  if (scope === 'user') return 'Personal';
  if (scope === 'private') return 'Private';
  if (scope) return scope.replaceAll('_', ' ');
  if (params.source_space_id || params.space_id) return 'Space source';
  return '';
}

function formatConfidence(value: number | null) {
  if (value === null) return '';
  const normalized = value > 1 ? value / 100 : value;
  const clamped = Math.max(0, Math.min(1, normalized));
  if (clamped >= 0.8) return `${Math.round(clamped * 100)}% confidence`;
  if (clamped >= 0.55) return `${Math.round(clamped * 100)}% confidence`;
  return `${Math.round(clamped * 100)}% confidence`;
}

function formatAge(createdAt?: string) {
  if (!createdAt) return '';
  const ageMs = Date.now() - new Date(createdAt).getTime();
  if (!Number.isFinite(ageMs) || ageMs < 0) return '';
  const minutes = Math.floor(ageMs / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m old`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h old`;
  const days = Math.floor(hours / 24);
  return `${days}d old`;
}

function pushChip(
  chips: ApprovalCardPresentation['chips'],
  label: string,
  icon?: ApprovalChipIconName,
) {
  if (!label) return;
  if (chips.some((chip) => chip.label.toLowerCase() === label.toLowerCase())) return;
  chips.push({ label: truncateApprovalText(label, 34), icon });
}

function getTaskIdentity(params: Record<string, any>) {
  return getNestedStringParam(params, [
    'task_identifier',
    'task_id',
    'task_number',
    'id',
    'patch.task_identifier',
  ]);
}

function getTaskPatchSummary(params: Record<string, any>, actionName = '') {
  const task = getTaskIdentity(params) || 'task';
  const status = getNestedStringParam(params, ['new_status', 'status', 'patch.status']);
  const assignee = getNestedStringParam(params, ['assignee_name', 'assignee', 'patch.assignee_name']);
  const priority = getNestedStringParam(params, ['priority', 'patch.priority']);
  const due = getDueLabel(params);
  const label = getNestedStringParam(params, ['label_name', 'patch.label_name']);
  const comment = getNestedStringParam(params, ['comment', 'content', 'patch.comment']);

  if (actionName === 'close_task') return `Mark ${task} done`;
  if (actionName === 'reopen_task') return `Reopen ${task}`;
  // Several changes (or any clear) are listed in full; one change keeps the
  // short phrasing below.
  const changes = getTaskChangeList(params, actionName);
  const singlePhrased = ['move to ', 'assign to ', 'set priority ', 'set due ', 'add label ', 'add a comment'];
  if (changes.length > 1 || (changes.length === 1 && !singlePhrased.some((prefix) => changes[0]!.startsWith(prefix)))) {
    return `Update ${task}: ${changes.join('; ')}`;
  }
  if (status) return `Move ${task} to ${status.replaceAll('_', ' ')}`;
  if (assignee) return `Assign ${task} to ${assignee}`;
  if (priority) return `Set ${task} to ${priority.toUpperCase()}`;
  if (due) return `Set ${task} due ${due}`;
  if (label) return `Add ${label} to ${task}`;
  if (comment) return `Comment on ${task}`;
  return `Update ${task}`;
}

function actionKind(actionName: string): ApprovalCardPresentation['kind'] {
  if (['create_task', 'task_create'].includes(actionName)) return 'task_create';
  if (
    [
      'task_update',
      'update_task',
      'update_task_status',
      'assign_task',
      'comment_on_task',
      'set_due_date',
      'set_priority',
      'add_label',
      'close_task',
      'reopen_task',
      'add_dependency',
      'remove_dependency',
      'task_transition',
    ].includes(actionName)
  ) return 'task_update';
  if (['post_message', 'message_post', 'send_message', 'post_thread_reply'].includes(actionName)) return 'message';
  if (
    [
      'wiki_create',
      'wiki_update',
      'wiki_write',
      'memory_update',
      'add_knowledge',
      'note_to_wiki',
      'link_decision_to_tasks',
      'mark_decision_implemented',
    ].includes(actionName)
  ) return 'knowledge';
  if (['create_note'].includes(actionName)) return 'note';
  if (['create_reminder', 'app_reminder_propose', 'schedule_meeting', 'calendar_create', 'calendar_update'].includes(actionName)) return 'calendar';
  if (['write_canvas'].includes(actionName)) return 'canvas';
  if (
    ['module_record_create', 'module_record_bulk_create', 'module_record_update', 'module_record_archive'].includes(actionName)
  ) return 'module';
  if (['create_plan'].includes(actionName)) return 'plan';
  if (
    [
      'manage_agent_employee',
      'manage_mcp_connection',
      'manage_triggers',
      'remove_member',
    ].includes(actionName) ||
    actionName.startsWith('delete_')
  ) return 'admin';
  return 'generic';
}

type MessageDirectory = {
  spaces: readonly { id: string; name: string; type: string }[];
  orgMembers: readonly { id: string; name: string }[];
};

/**
 * Where a message goes, in words. The server's answer is the only one read
 * when it gives one: it follows the same order the post does, so the card
 * can't name a different room. An older server gives none, and then the params
 * are read in that order.
 */
function getMessageTarget(action: AgentActionForPresentation, directory?: MessageDirectory) {
  const { params, target } = action;
  if (target !== undefined) {
    const name = cleanText(target?.name);
    const start = target?.kind === 'thread' ? cleanText(target.starts_with) : '';
    if (!target || (!name && !start)) return target?.kind === 'thread' ? 'thread' : 'chat';
    if (target.kind !== 'space' && target.kind !== 'thread') return name;
    const destination = !name || target.direct ? name : `#${name}`;
    if (target.kind !== 'thread') return destination;
    return `${start ? `the thread that starts with “${start}”` : 'a thread'}${destination ? ` in ${destination}` : ''}`;
  }
  const spaceId = getNestedStringParam(params, action.action === 'post_message' || action.action === 'message_post'
    ? ['space_id', 'resolved_space_id']
    : ['resolved_space_id', 'target.space_id', 'space_id']);
  const space = spaceId ? directory?.spaces.find((item) => item.id === spaceId) : undefined;
  const userId = getNestedStringParam(params, ['target.user_id', 'user_id']);
  const member = userId ? directory?.orgMembers.find((item) => item.id === userId) : undefined;
  const user = cleanText(member?.name) || getNestedStringParam(params, ['target.user_name', 'user_name']);
  const name = cleanText(space?.name) || getNestedStringParam(params, ['space_name', 'target.space_name']);
  const thread = getNestedStringParam(params, ['parent_message_id', 'parent_id', 'thread_id', 'target.thread_id']);
  if (name) {
    const destination = space?.type === 'dm' || space?.type === 'group_dm' ? user || name : `#${name}`;
    return thread ? `a thread in ${destination}` : destination;
  }
  if (user) return user;
  if (thread) return 'thread';
  return 'chat';
}

/** Who proposed it, as the server says. Without its word, an agent: whatever the source or a name that came along, nobody is named. */
export function getAgentActionProposerName(action: AgentActionForPresentation): string {
  const employee = cleanText(action.employee_name);
  if (action.proposer === 'user') return cleanText(action.requested_by_name) || 'Workspace user';
  if (action.proposer === 'employee') return employee || 'Connected agent';
  if (action.proposer === 'defty') return 'Defty';
  return 'An agent';
}

const TOOL_VERBS = new Set(['add', 'archive', 'assign', 'book', 'cancel', 'change', 'close', 'comment', 'create', 'delete', 'find', 'get', 'invite',
  'list', 'move', 'open', 'pay', 'post', 'publish', 'read', 'refund', 'remove', 'reply', 'run', 'save', 'schedule', 'search', 'send', 'set', 'share', 'start', 'update', 'upload', 'write']);
const sentenceCase = (words: string) => words ? words[0]!.toUpperCase() + words.slice(1) : words;
const plural = (count: number, one: string) => `${count || 'some'} ${one}${count === 1 ? '' : 's'}`;

/**
 * What is asked, in one line that starts with who asks ("Defty wants to post
 * in #beacon-2-launch"), and the verb on the button that does it. A place
 * nobody can name is left out of the line; the card says so on its own. A task
 * without a name goes by its id: its start on the card, `wholeIds` in the box.
 */
export function approvalRequest(action: AgentActionForPresentation, directory?: MessageDirectory, wholeIds = false): { headline: string; verb: string } {
  const [wants, verb] = requestWords(action, directory, wholeIds);
  return { headline: `${whoAsks(action)} wants to ${wants}`, verb: retriesImport(action) ? 'Try again' : verb };
}

/** The first words of a line about an action. */
const whoAsks = (action: AgentActionForPresentation): string =>
  action.proposer === 'user' ? cleanText(action.requested_by_name) || 'A workspace member' : getAgentActionProposerName(action);

/** Deft's own key on its own import. In a connected tool's input the same name is a field like any other. */
export const retriesImport = ({ action, params }: Pick<AgentActionForPresentation, 'action' | 'params'>): boolean =>
  action === 'module_record_bulk_create' && typeof params.__deft_bulk_retry_of_action_id === 'string';

/** Both ends of a dependency, as the proposal has them. */
const bothEnds = (params: Record<string, any>): [string, string] =>
  [getStringParam(params, ['source_task_identifier', 'source_task_id']), getStringParam(params, ['target_task_identifier', 'target_task_id'])];

/** The task an action is on: its key, or the raw id. An id the server has settled on goes before words it was found by. */
function taskActedOn(params: Record<string, any>): string {
  const given = getTaskIdentity(params);
  const settled = getStringParam(params, ['resolved_task_id']);
  return !TASK_KEY.test(given) && isRawId(settled) ? settled : given;
}

const SAYS_THE_TASK = new Set(['task_update', 'update_task', 'task_transition', 'update_task_status', 'assign_task', 'comment_on_task', 'add_task_comment',
  'set_due_date', 'set_priority', 'add_label', 'close_task', 'reopen_task', 'delete_task']);

/** The raw ids of the tasks that the first line of the card already speaks of, by name or as "a task". */
export function taskIdsInHeadline({ action, params }: Pick<AgentActionForPresentation, 'action' | 'params'>): string[] {
  return (SAYS_THE_TASK.has(action) ? [taskActedOn(params)] : action === 'add_dependency' || action === 'remove_dependency' ? bothEnds(params) : []).filter(isRawId);
}

/** A task update that changes nothing and adds a comment. */
function commentsOnly({ params }: AgentActionForPresentation): boolean {
  const patch = objectValue(params.patch);
  return Boolean(cleanText(params.comment) || cleanText(patch?.comment))
    && Object.entries(patch ?? {}).every(([key, value]) => key === 'comment' || value === undefined)
    && !['status', 'new_status', 'title', 'description', 'priority', 'assignee_id', 'assignee_name', 'due_date'].some((key) => params[key] !== undefined);
}

function requestWords(action: AgentActionForPresentation, directory?: MessageDirectory, wholeIds = false): [string, string] {
  const { params, target } = action;
  const name = action.action;
  const place = cleanText(target?.name);
  const appRecord = target?.kind === 'place' && cleanText(target.record) ? `"${truncateApprovalText(cleanText(target.record), 80)}"` : 'a record';
  const into = (preposition: string, fallback = '') => place ? ` ${preposition} ${place}` : fallback ? ` ${preposition} ${fallback}` : '';
  // `BCN-11 "Press embargo list"`, or without a title this reader may see: the key, or the id. Nothing before an id is looked up.
  const called = (ref: string) => {
    const known = action.names?.[`tasks:${ref}`];
    if (known) return shortTaskName(known);
    if (TASK_KEY.test(ref)) return ref;
    return isRawId(ref) && action.names ? `task ${wholeIds ? ref : `${ref.slice(0, 8)}…`}` : '';
  };
  // The task the server settled on is the one that changes, so its name goes first.
  const settled = getStringParam(params, ['resolved_task_id']);
  const task = called(settled && action.names?.[`tasks:${settled}`] ? settled : taskActedOn(params)) || 'a task';
  /** The first two of several tasks, and how many more there are. */
  const listed = (refs: unknown) => {
    const all: unknown[] = Array.isArray(refs) ? refs : [];
    const first = all.slice(0, 2).map((ref) => called(cleanText(ref)) || cleanText(ref));
    // A settled card looks nothing up: a key says which task it is, an id does not.
    if (!action.names && first.some(isRawId)) return '';
    return all.length > 2 ? `${first.join(', ')} and ${all.length - 2} more` : first.join(' and ');
  };

  if (action.connected_tool || name.startsWith('mcp__')) {
    const { tool, connection } = humanizeToolName(name);
    const words = tool.toLowerCase();
    const known = TOOL_VERBS.has(words.split(' ')[0]!);
    const where = connection ? ` with ${connection}` : '';
    return known ? [`${words}${where}`, sentenceCase(words)] : [`run ${tool}${where}`, `Run ${words}`];
  }

  switch (name) {
    case 'post_message': case 'message_post': case 'send_message': case 'post_thread_reply': case 'document_send': {
      const to = getMessageTarget(action, directory);
      const file = name === 'document_send';
      if (to === 'chat') return [file ? 'send a file' : 'post', file ? 'Send file' : 'Post message'];
      if (to === 'thread') return [file ? 'send a file in a thread' : 'reply in a thread', file ? 'Send file' : 'Post reply'];
      if (/^(?:a|the) thread /.test(to)) return [file ? `send a file in ${to}` : `reply in ${to}`, file ? 'Send file' : 'Post reply'];
      if (to.startsWith('#')) return [file ? `send a file in ${to}` : `post in ${to}`, file ? 'Send file' : 'Post message'];
      return [file ? `send a file to ${to}` : `send a message to ${to}`, file ? 'Send file' : 'Send message'];
    }
    case 'create_task': case 'task_create':
      return [`create a task${into('in', getNestedStringParam(params, target === undefined ? ['project_name'] : []))}`, 'Create task'];
    case 'task_update': case 'update_task': case 'task_transition':
      return commentsOnly(action) ? [`comment on ${task}${into('in')}`, 'Post comment'] : [`change ${task}${into('in')}`, 'Update task'];
    case 'bulk_update_tasks': {
      const which = listed(params.task_identifiers);
      return [`change ${plural(Array.isArray(params.task_identifiers) ? params.task_identifiers.length : 0, 'task')}${which ? `: ${which}` : ''}`, 'Update tasks'];
    }
    case 'delete_task': return [`delete ${task}`, 'Delete task'];
    case 'update_task_status': return [`move ${task}`, 'Update task'];
    case 'assign_task': return action.content_redacted ? [`change who has ${task}`, 'Change assignee'] : [params.assignee_name ? `assign ${task}` : `clear who has ${task}`, params.assignee_name ? 'Assign task' : 'Clear assignee'];
    case 'comment_on_task': case 'add_task_comment': return [`comment on ${task}${into('in')}`, 'Post comment'];
    case 'set_due_date': return action.content_redacted ? [`change when ${task} is due`, 'Change due date'] : [params.due_date ? `set when ${task} is due` : `clear when ${task} is due`, params.due_date ? 'Set due date' : 'Clear due date'];
    case 'set_priority': return [`set the priority of ${task}`, 'Set priority'];
    case 'add_label': return [`label ${task}`, 'Add label'];
    case 'close_task': return [`close ${task}`, 'Close task'];
    case 'reopen_task': return [`reopen ${task}`, 'Reopen task'];
    case 'add_dependency': case 'remove_dependency': {
      const [source, target] = bothEnds(params);
      const one = called(source) || (isRawId(source) ? '' : source) || 'one task';
      const other = called(target) || (isRawId(target) ? '' : target) || 'another task';
      if (name === 'remove_dependency') return [`unlink ${one} and ${other}`, 'Remove dependency'];
      // "blocks": the first has to be finished before the other.
      const words = params.type === 'blocks' ? `make ${other} wait for ${one}` : params.type === 'blocked_by' ? `make ${one} wait for ${other}`
        : params.type === 'duplicates' ? `mark ${one} as a duplicate of ${other}` : `link ${one} with ${other}`;
      return [words, 'Add dependency'];
    }
    case 'workspace_plan_import': return [`import a plan${into('into')}`, 'Import plan'];
    case 'wiki_create': case 'wiki_write': case 'add_knowledge': {
      const kind = params.capture_kind === 'decision_candidate' ? 'decision' : params.capture_kind === 'resource_candidate' ? 'resource' : '';
      const where = place && target?.kind === 'space' ? ` from #${place}` : '';
      return kind ? [`save this ${kind}`, `Save ${kind}`] : [`save a page to Knowledge${where}`, 'Save page'];
    }
    case 'wiki_update': case 'memory_update': return ['change a page in Knowledge', 'Update page'];
    case 'note_to_wiki': return ['publish a document', 'Publish to workspace'];
    case 'link_decision_to_tasks': return [`link a decision to ${listed(params.task_ids) || 'tasks'}`, 'Link decision'];
    case 'mark_decision_implemented': return ['mark a decision as done', 'Mark as done'];
    case 'create_note': return [`save a note${target?.kind === 'space' && place ? ` in #${place}` : into('in')}`, 'Save note'];
    case 'create_document': return action.content_redacted ? [`create a document or a sheet${into('in')}`, 'Create'] : [`create a ${params.kind === 'spreadsheet' ? 'sheet' : 'document'}${into('in')}`, params.kind === 'spreadsheet' ? 'Create sheet' : 'Create document'];
    case 'edit_document': return [`change ${place || 'a document'}`, 'Accept'];
    case 'comment_on_document': return [`comment on ${place || 'a document'}`, 'Post comment'];
    case 'write_sheet_cells': return ['change a sheet', 'Change sheet'];
    case 'write_canvas': return [`change the canvas${place ? ` of #${place}` : ''}`, 'Update canvas'];
    case 'create_reminder': return [`set a reminder${into('for')}`, 'Set reminder'];
    case 'app_reminder_propose': return [`set a reminder${into('in', getNestedStringParam(params, ['module_name']))}`, 'Set reminder'];
    case 'module_record_create': return [`add a record${into('to', getNestedStringParam(params, ['module_name']))}`, 'Add record'];
    case 'module_record_bulk_create': {
      const count = Math.max(Array.isArray(params.rows) ? params.rows.length : 0, typeof params.row_count === 'number' ? params.row_count : 0);
      return [`import ${plural(count, 'record')}${into('into', getNestedStringParam(params, ['module_name']))}`, 'Import records'];
    }
    case 'module_record_update': return [`change ${appRecord}${into('in', getNestedStringParam(params, ['module_name']))}`, 'Update record'];
    case 'module_record_archive': return [`archive ${appRecord}${into('in', getNestedStringParam(params, ['module_name']))}`, 'Archive record'];
    case 'module_record_task_link': return ['link an app record to a task', 'Link record'];
    case 'module_record_task_unlink': return ['unlink an app record from a task', 'Unlink record'];
    case 'create_plan': return ['start a plan', 'Start plan'];
    case 'create_github_issue': return [`create an issue${into('in')}`, 'Create issue'];
    case 'request_skill_install': return [`install ${getStringParam(params, ['name', 'slug']) || 'a skill'}`, 'Install skill'];
    case 'remove_member': return [`remove ${getStringParam(params, ['member_name', 'user_name', 'name']) || 'a member'}`, 'Remove member'];
    case 'manage_agent_employee': case 'manage_mcp_connection': case 'manage_triggers': {
      const thing = name === 'manage_agent_employee' ? 'agent' : name === 'manage_mcp_connection' ? 'connection' : 'trigger';
      const called = getStringParam(params, ['name', 'slug']);
      const verb = (getStringParam(params, ['action', 'mode']) || 'change').replaceAll('_', ' ');
      return [`${verb} ${called ? `the ${thing} ${called}` : /^[aeiou]/.test(thing) ? `an ${thing}` : `a ${thing}`}`, `${sentenceCase(verb)} ${thing}`];
    }
    default: {
      const words = humanizeToolName(name).tool.toLowerCase();
      return TOOL_VERBS.has(words.split(' ')[0]!) ? [words, sentenceCase(words)] : [`run ${words}`, `Run ${words}`];
    }
  }
}

const PAST: Record<string, string> = {
  send: 'sent', set: 'set', make: 'made', run: 'ran', pay: 'paid', find: 'found', get: 'got', read: 'read', put: 'put', label: 'labelled',
  cancel: 'cancelled', stop: 'stopped', write: 'wrote', buy: 'bought', tag: 'tagged', submit: 'submitted',
};

function inThePast(words: string): string {
  const [verb = '', ...rest] = words.split(' ');
  const said = PAST[verb] ?? (verb.endsWith('e') ? `${verb}d` : /[^aeiou]y$/.test(verb) ? `${verb.slice(0, -1)}ied` : `${verb}ed`);
  return [said, ...rest].join(' ');
}

/** The level that asks for more care. */
export const stricterLevel = (one: ApprovalReviewLevel, other: ApprovalReviewLevel): ApprovalReviewLevel =>
  one === 'confirm' || other === 'confirm' ? 'confirm' : one === 'open' ? one : other;

/** What was done, in one line that starts with who did it ("Defty posted in #beacon-2-launch"), without a full stop. */
export function agentActionDone(action: AgentActionForPresentation & { result?: unknown }, directory?: MessageDirectory): string {
  // What came of a decision is on its own card (external-decision-ui.ts); the line says that there was one.
  if (action.action === 'external_decision') return agentActionDismissed(action, directory);
  const who = whoAsks(action);
  const [wants] = requestWords(action, directory);
  const title = truncateApprovalText(getStringParam(action.params, ['title']), 80);
  if ((action.action === 'create_task' || action.action === 'task_create') && title) {
    const result = objectValue(action.result);
    const key = [result?.identifier, result?.task_identifier].find((value): value is string => typeof value === 'string' && TASK_KEY.test(value));
    return key ? `${who} created ${key} ${title}` : `${who} ${inThePast(wants)}: ${title}`;
  }
  return `${who} ${inThePast(wants)}`;
}

/** What was proposed and then dismissed, in the same kind of line ("Defty wanted to post in #beacon-2-launch"), without a full stop. */
export function agentActionDismissed(action: AgentActionForPresentation, directory?: MessageDirectory): string {
  const decision = action.action === 'external_decision';
  const named = decision || action.action === 'create_task' || action.action === 'task_create';
  const title = named ? truncateApprovalText(getStringParam(action.params, decision ? ['title', 'summary'] : ['title']), 80) : '';
  return `${whoAsks(action)} ${decision ? 'asked for a decision' : `wanted to ${requestWords(action, directory)[0]}`}${title ? `: ${title}` : ''}`;
}

const KNOWLEDGE_ACTIONS = new Set(['wiki_create', 'wiki_write', 'wiki_update', 'memory_update', 'add_knowledge']);

/**
 * Who a new page is for, as the server takes it (apps/api lib/mcp-tools/wiki-create.ts):
 * `user` is a page of the agent itself, which the person who asked cannot open
 * either, and a word the server does not know (`unknown`) is the whole workspace.
 */
export function newPageScope({ scope }: Record<string, unknown>): 'org' | 'space' | 'user' | 'unknown' {
  if (scope === undefined || scope === null || scope === '') return 'org';
  return scope === 'org' || scope === 'space' || scope === 'user' ? scope : 'unknown';
}

/** The one who keeps a page of its own, inside a sentence. */
export function pageKeeper(action: AgentActionForPresentation): string {
  if (action.proposer === 'user') return cleanText(action.requested_by_name) || 'the person who asked';
  const name = getAgentActionProposerName(action);
  return name === 'An agent' || name === 'Connected agent' ? 'the agent' : name;
}

/** How far the server lets this go without asking again. A page that will be open to more people than its proposal says always asks. */
export function approvalLevel(action: AgentActionForPresentation & { review_level?: ApprovalReviewLevel }): ApprovalReviewLevel {
  return action.action === 'wiki_create' && newPageScope(action.params) === 'unknown' ? 'confirm' : action.review_level ?? 'confirm';
}

const guestRoom = ({ room_name }: { room_name: string | null }) => (cleanText(room_name) ? `#${cleanText(room_name)}` : 'the channel it came from');

/** Said on its own line: the change closes a page to guests who read it now, and how it stays open to them. */
export function guestsLosePage(action: AgentActionForPresentation): string {
  if (!action.guest_readers || action.guest_readers.reads || !KNOWLEDGE_ACTIONS.has(action.action)) return '';
  const room = guestRoom(action.guest_readers);
  return `Guests in ${room} will no longer see this page.${room.startsWith('#') ? ` To keep it open for them, ask in ${room} instead.` : ''}`;
}

/** Who will see it once it is there, as far as the place says, and that guests are among them. */
export function approvalAudience(action: AgentActionForPresentation): string {
  const audience = audienceOf(action);
  return audience && action.target?.guests ? `${audience}, guests too` : audience;
}

function audienceOf(action: AgentActionForPresentation): string {
  const { target } = action;
  if (action.connected_tool || action.action.startsWith('mcp__')) {
    const { connection } = humanizeToolName(action.action);
    return connection ? `with the connected tool ${connection}` : 'with a connected tool';
  }
  // A task can be closed to part of its project, so a comment never says "the project".
  if (action.action === 'comment_on_task' || action.action === 'add_task_comment' || (action.action === 'task_update' && cleanText(objectValue(action.params.patch)?.comment))) {
    return 'people with access to this task will see it';
  }
  if (action.guest_readers && KNOWLEDGE_ACTIONS.has(action.action)) {
    return `everyone in the workspace${action.guest_readers.reads ? ` and guests in ${guestRoom(action.guest_readers)}` : ''} will see it`;
  }
  if (!target || !cleanText(target.name)) return '';
  if (action.action === 'workspace_plan_import') {
    return Array.isArray(action.params.projects) && action.params.projects.length > 1 ? 'everyone in the projects will see it' : 'everyone in the project will see it';
  }
  if (KNOWLEDGE_ACTIONS.has(action.action)) {
    const scope = action.action === 'wiki_create' ? newPageScope(action.params) : null;
    if (scope === 'user') return `only ${pageKeeper(action)} will see it`;
    if (scope === 'space' || (scope !== 'unknown' && target.kind === 'space')) return 'the people in the chat will see it';
    return 'everyone in the workspace will see it';
  }
  if (target.kind === 'space' || target.kind === 'thread') return target.direct ? 'everyone in the conversation will see it' : 'everyone in the channel will see it';
  if (target.kind === 'person') return `${cleanText(target.name)} will see it`;
  if (action.action === 'comment_on_document') return 'everyone who can open the document will see it';
  if (target.kind === 'project') return 'everyone in the project will see it';
  return target.id === 'knowledge' ? 'everyone in the workspace will see it' : '';
}

export function getTaskReviewAssignment(params: Record<string, unknown>): { label: string; value: string }[] {
  return [
    { label: 'Assignee', name: getNestedStringParam(params, ['assignee_name', 'assignee', 'patch.assignee_name']), id: getNestedStringParam(params, ['assignee_id', 'patch.assignee_id']) },
    { label: 'Project', name: getNestedStringParam(params, ['project_name', 'project_title']), id: getNestedStringParam(params, ['project_id', 'patch.project_id']) },
  ].filter(field => field.name || field.id).map(field => ({ label: field.label,
    value: field.name && field.id ? `${field.name} (ID: ${field.id})` : field.name || `ID: ${field.id}` }));
}

export function getAgentActionPresentation(action: AgentActionForPresentation, directory?: MessageDirectory): ApprovalCardPresentation {
  const { params } = action;
  const kind = actionKind(action.action);
  const title = getStringParam(params, ['title', 'name', 'summary']);
  const content = getNestedStringParam(params, ['description', 'content', 'summary', 'patch.description']);
  const assignee = getNestedStringParam(params, ['assignee_name', 'assignee', 'patch.assignee_name']);
  const due = getDueLabel(params);
  const project = getNestedStringParam(params, ['project_name', 'project', 'project_title']);
  const priority = getNestedStringParam(params, ['priority', 'patch.priority']);
  const type = getStringParam(params, ['type']);
  const scope = getScopeLabel(params);
  const confidence = formatConfidence(getNumberParam(params, ['confidence', 'capture_confidence', 'classification_confidence']));
  const age = formatAge(action.created_at);
  const proposerName = getAgentActionProposerName(action);
  const sourceLabel = age ? `Source: ${proposerName} - ${age}` : `Source: ${proposerName}`;
  const chips: ApprovalCardPresentation['chips'] = [];
  const { headline, verb } = approvalRequest(action, directory);

  // An agent's suggested document edit (DOCS-UI U7): the document review's words, the summary as the title, and no
  // source line or chips; the card (DocumentSuggestionCard) draws the rest for the requester only.
  if (action.action === 'edit_document') {
    return {
      kind: 'generic',
      icon: 'note',
      eyebrow: SUGGESTED_EDIT,
      headline: SUGGESTED_EDIT,
      title: title || 'Document edit',
      summary: '',
      approveLabel: ACCEPT_ALL,
      doneLabel: SUGGESTION_ACCEPTED,
      sourceLabel: '',
      detailsLabel: '',
      emptyDetails: '',
      chips: [],
    };
  }

  if (action.action === 'app_run_invoke' || action.source === 'app_run') {
    const previewTitle = getNestedStringParam(params, ['safe_preview.title']);
    const previewSummary = getNestedStringParam(params, ['safe_preview.summary']);
    const provider = getStringParam(params, ['provider_label']);
    const capability = getStringParam(params, ['capability_label']);
    const preview = params.safe_preview && typeof params.safe_preview === 'object' && !Array.isArray(params.safe_preview)
      ? params.safe_preview as Record<string, unknown>
      : {};
    const previewFields = objectValue(preview.fields);
    const isRuntime = previewFields?.provider_kind === 'app_runtime';
    const isSandboxEmail = capability === 'send_email';
    const resourceRefs = Array.isArray(preview.resource_refs) ? preview.resource_refs : [];
    for (const candidate of resourceRefs) {
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
      const label = cleanText((candidate as Record<string, unknown>).label);
      pushChip(chips, label, 'project');
    }
    pushChip(chips, capability, 'shield');
    return {
      kind: 'app_run',
      icon: 'generic',
      eyebrow: isRuntime ? 'Runtime App action' : 'Connected App action',
      headline: isRuntime ? 'A Runtime App prepared an external action' : 'An App prepared a governed action',
      title: previewTitle || capability || 'Run App action',
      summary: isRuntime
        ? 'Review the exact input and external-write policy before approving this invocation.'
        : isSandboxEmail
        ? 'Sandbox only. Review the exact recipient and message before approving; no external message will be delivered.'
        : previewSummary ? truncateApprovalText(previewSummary, 150) : 'Review the safe preview before Deft releases this action to the selected provider.',
      approveLabel: isRuntime ? 'Approve Runtime action' : 'Approve App action',
      doneLabel: 'App action approved',
      sourceLabel: isRuntime ? 'Source: reviewed Runtime App'
        : isSandboxEmail ? 'Provider: Deft email sandbox' : provider ? `Provider: ${provider}` : 'Source: Connected App',
      detailsLabel: isRuntime ? 'Runtime action review' : 'Safe App preview',
      emptyDetails: isRuntime
        ? 'Open the exact input below. Deft rechecks the current App, grant, binding, and policy before execution.'
        : 'Provider input remains sealed. Deft revalidates App, grant, connector, and resource authority before execution.',
      badge: isRuntime ? 'Runtime' : isSandboxEmail ? 'Sandbox' : 'App action',
      badgeTone: 'caution',
      chips,
    };
  }

  if (kind === 'task_create') {
    const subtasks = getSubtaskDrafts(params);
    pushChip(chips, assignee, 'user');
    pushChip(chips, due, 'calendar');
    pushChip(chips, project, 'project');
    if (subtasks.length > 0) pushChip(chips, `${subtasks.length} subtasks`, 'task');
    pushChip(chips, priority.toUpperCase(), 'task');
    // A task created for an app record is linked to it by the same approval.
    const linkRecord = getStringParam(params, ['link_record_title']);
    if (linkRecord && getStringParam(params, ['link_record'])) pushChip(chips, `Links to ${truncateApprovalText(linkRecord, 60)}`, 'tag');
    return {
      kind,
      icon: 'task',
      eyebrow: 'Task draft',
      headline,
      title: title || 'Create a task',
      summary: content
        ? truncateApprovalText(content, 140)
        : subtasks.length > 0
          ? `Creates a parent task with ${subtasks.length} subtasks: ${truncateApprovalText(subtasks.map((subtask) => subtask.title).join(', '), 110)}`
          : 'Review the proposed task before it is added to the workspace.',
      approveLabel: verb,
      doneLabel: 'Task created',
      sourceLabel,
      detailsLabel: 'Task details',
      emptyDetails: 'Prepared from this thread. A receipt is saved after approval or dismissal.',
      badge: priority ? priority.toUpperCase() : undefined,
      badgeTone: 'caution',
      chips,
    };
  }

  if (kind === 'task_update') {
    const task = getTaskIdentity(params);
    pushChip(chips, task, 'task');
    pushChip(chips, getNestedStringParam(params, ['new_status', 'status', 'patch.status']).replaceAll('_', ' '), 'tag');
    pushChip(chips, assignee, 'user');
    pushChip(chips, due, 'calendar');
    pushChip(chips, priority.toUpperCase(), 'task');
    return {
      kind,
      icon: 'task',
      eyebrow: 'Task update',
      headline,
      title: getTaskPatchSummary(params, action.action),
      summary: content ? truncateApprovalText(content, 140) : 'Review the proposed task change before it is applied.',
      approveLabel: verb,
      doneLabel: 'Task updated',
      sourceLabel,
      detailsLabel: 'Change details',
      emptyDetails: 'The card shows the proposed task mutation. A receipt is saved after approval or dismissal.',
      chips,
    };
  }

  if (kind === 'message') {
    const target = getMessageTarget(action, directory);
    pushChip(chips, target, 'message');
    pushChip(chips, age, 'clock');
    return {
      kind,
      icon: 'message',
      eyebrow: 'Message draft',
      headline,
      title: `Post to ${target}`,
      summary: content ? truncateApprovalText(content, 150) : 'Review the exact message before it is posted.',
      approveLabel: verb,
      doneLabel: 'Message posted',
      sourceLabel,
      detailsLabel: 'Full message',
      emptyDetails: 'Nothing is posted until you approve this draft.',
      badge: 'Visible',
      badgeTone: 'caution',
      chips,
    };
  }

  // note_to_wiki copies a document into a Knowledge page the whole workspace
  // reads, so its card says who that is and what is copied. The document's
  // title is the one the server kept for the requester (`resolved_note_title`);
  // anyone else is not sent it, and the card then names no document. That
  // card may be read by a reviewer approving in the requester's place, whom
  // the server lets publish only a document they can open themselves
  // (apps/api lib/legacy-notes.ts noteToWikiApprovedBy), so it says so.
  if (action.action === 'note_to_wiki') {
    const documentTitle = truncateApprovalText(cleanText(params.resolved_note_title), 80);
    const standIn = documentTitle ? ''
      : ' If you are approving this for an agent or for someone else, you can publish it only if you can open the document yourself.';
    pushChip(chips, type.replaceAll('_', ' '), 'book');
    return {
      kind,
      icon: 'knowledge',
      eyebrow: 'Publish to Knowledge',
      headline,
      title: 'Publish to Knowledge for the whole workspace',
      summary: `A copy of ${documentTitle ? `"${documentTitle}"` : 'this document'}, as it is now, becomes a new Knowledge page. `
        + `Everyone in the workspace can read it, including guests and agents. The document is not changed, and later edits are not copied.${standIn}`,
      fullSummary: true,
      approveLabel: verb,
      doneLabel: 'Published to Knowledge',
      sourceLabel,
      detailsLabel: 'Before you publish',
      emptyDetails: 'Nothing is published until you approve.',
      badge: 'Whole workspace',
      badgeTone: 'caution',
      chips,
    };
  }

  if (kind === 'knowledge') {
    pushChip(chips, type.replaceAll('_', ' '), 'book');
    pushChip(chips, scope, 'shield');
    pushChip(chips, confidence, 'tag');
    return {
      kind,
      icon: 'knowledge',
      eyebrow: action.action.includes('update') || action.action === 'memory_update' ? 'Knowledge update' : 'Knowledge draft',
      headline,
      title: title || getNestedStringParam(params, ['slug']) || 'Save knowledge',
      summary: content ? truncateApprovalText(content, 150) : 'Review what will be saved into shared memory.',
      approveLabel: verb,
      doneLabel: action.action.includes('update') ? 'Knowledge updated' : 'Knowledge saved',
      sourceLabel,
      detailsLabel: 'Knowledge preview',
      emptyDetails: 'This changes the workspace memory. Review scope and source before approving.',
      chips,
    };
  }

  if (kind === 'note') {
    pushChip(chips, scope || 'Private', 'book');
    pushChip(chips, age, 'clock');
    return {
      kind,
      icon: 'note',
      eyebrow: 'Note draft',
      headline,
      title: title || 'Create a note',
      summary: content ? truncateApprovalText(content, 150) : 'Review the note before it is saved.',
      approveLabel: verb,
      doneLabel: 'Note saved',
      sourceLabel,
      detailsLabel: 'Note preview',
      emptyDetails: 'This creates a note using the visibility shown above.',
      chips,
    };
  }

  if (kind === 'calendar') {
    pushChip(chips, due, 'calendar');
    pushChip(chips, getNestedStringParam(params, ['attendee_name', 'attendees']), 'user');
    return {
      kind,
      icon: 'calendar',
      eyebrow: action.action === 'create_reminder' ? 'Reminder draft' : 'Calendar draft',
      headline,
      title: title || content || 'Create reminder',
      summary: content ? truncateApprovalText(content, 150) : 'Review the timing before this is scheduled.',
      approveLabel: verb,
      doneLabel: action.action === 'create_reminder' ? 'Reminder created' : 'Calendar updated',
      sourceLabel,
      detailsLabel: 'Timing details',
      emptyDetails: 'This will create or change a scheduled item.',
      chips,
    };
  }

  if (kind === 'canvas') {
    pushChip(chips, getNestedStringParam(params, ['space_name']), 'project');
    return {
      kind,
      icon: 'canvas',
      eyebrow: 'Canvas update',
      headline,
      title: title || 'Update shared canvas',
      summary: content ? truncateApprovalText(content, 150) : 'Review the shared canvas change before applying it.',
      approveLabel: verb,
      doneLabel: 'Canvas updated',
      sourceLabel,
      detailsLabel: 'Canvas preview',
      emptyDetails: 'This changes a shared surface visible to the space.',
      chips,
    };
  }

  if (kind === 'module') {
    const moduleName = getNestedStringParam(params, [
      'module_name',
      'module.name',
      'module_slug',
      'module.slug',
      'slug',
    ]);
    const collectionName = getNestedStringParam(params, [
      'collection_name',
      'collection.name',
      'collection_key',
      'collection.key',
    ]);
    const recordTitle = getNestedStringParam(params, [
      'record_title',
      'title',
      'data.name',
      'data.title',
      'patch.name',
      'patch.title',
    ]);
    const isCreate = action.action === 'module_record_create';
    const isBulkCreate = action.action === 'module_record_bulk_create';
    const isBulkRetry = isBulkCreate && typeof params.__deft_bulk_retry_of_action_id === 'string';
    const isArchive = action.action === 'module_record_archive';
    const operation = isBulkCreate ? 'import' : isCreate ? 'create' : isArchive ? 'archive' : 'update';
    const rowCount = Array.isArray(params.rows)
      ? params.rows.length
      : typeof params.row_count === 'number' ? params.row_count : 0;
    const sourceFileName = getNestedStringParam(params, ['source_file_name']);

    pushChip(chips, moduleName, 'project');
    pushChip(chips, collectionName.replaceAll('_', ' '), 'book');
    return {
      kind,
      icon: 'module',
      eyebrow: isBulkRetry ? 'App import retry' : isBulkCreate ? 'App import draft' : isCreate ? 'App record draft' : isArchive ? 'App record archive' : 'App record update',
      headline,
      title: isBulkCreate
        ? `Import ${rowCount || ''} ${collectionName || 'app'} record${rowCount === 1 ? '' : 's'}`.replace(/\s+/g, ' ').trim()
        : recordTitle || `${operation[0].toUpperCase()}${operation.slice(1)} ${collectionName || 'record'}`,
      summary: isBulkRetry
        ? `Review this ${rowCount}-row batch again. Records already created will be reused; remaining records will be created after approval.`
        : content
        ? truncateApprovalText(content, 150)
        : isBulkCreate
          ? `Review ${rowCount} validated row${rowCount === 1 ? '' : 's'}${sourceFileName ? ` from ${sourceFileName}` : ''} before import.`
          : `Review this ${collectionName || 'app'} record change before it is applied.`,
      approveLabel: verb,
      doneLabel: isBulkCreate ? 'Records imported' : isCreate ? 'Record created' : isArchive ? 'Record archived' : 'Record updated',
      sourceLabel: age ? `Source: ${proposerName} - ${age}` : `Source: ${proposerName}`,
      detailsLabel: isBulkCreate ? 'Import details' : 'Record details',
      emptyDetails: 'The app’s file checks this change before it is applied.',
      badge: isArchive ? 'Archive' : moduleName || undefined,
      badgeTone: isArchive ? 'danger' : 'neutral',
      chips,
    };
  }

  if (action.action === 'module_record_task_link' || action.action === 'module_record_task_unlink') {
    const resourceId = getStringParam(params, ['resource_id']);
    const taskIdentifier = getStringParam(params, ['task_identifier', 'task_id']);
    const resourceLabel = resourceId.startsWith('module_record:')
      ? `App record ${resourceId.slice('module_record:'.length, 'module_record:'.length + 8)}`
      : resourceId || 'selected app record';
    const unlink = action.action === 'module_record_task_unlink';
    pushChip(chips, resourceLabel, 'book');
    pushChip(chips, taskIdentifier || 'selected task', 'task');
    return {
      kind: 'module',
      icon: 'module',
      eyebrow: unlink ? 'Unlink a record from a task' : 'Link a record to a task',
      headline,
      title: unlink
        ? `Unlink ${resourceLabel.replace(/^App record/u, 'app record')} from ${taskIdentifier || 'selected task'}`
        : `Link ${resourceLabel.replace(/^App record/u, 'app record')} to ${taskIdentifier || 'selected task'}`,
      summary: unlink
        ? 'Review the record and task before removing their link. Neither resource will be deleted.'
        : 'Review the record and task before creating their link.',
      approveLabel: verb,
      doneLabel: unlink ? 'Record unlinked' : 'Record linked',
      sourceLabel,
      detailsLabel: 'Task link details',
      emptyDetails: 'The record and task are checked for workspace access before this link changes.',
      badge: 'Task link',
      badgeTone: 'neutral',
      chips,
    };
  }

  if (kind === 'plan') {
    const steps = Array.isArray(params.steps) ? params.steps.length : null;
    pushChip(chips, steps ? `${steps} steps` : '', 'task');
    return {
      kind,
      icon: 'plan',
      eyebrow: 'Plan draft',
      headline,
      title: title || 'Review plan',
      summary: content ? truncateApprovalText(content, 150) : 'Review the sequence before Defty starts executing.',
      approveLabel: verb,
      doneLabel: 'Plan approved',
      sourceLabel,
      detailsLabel: 'Plan details',
      emptyDetails: 'Plan steps are listed in the details payload.',
      badge: 'Multi-step',
      badgeTone: 'caution',
      chips,
    };
  }

  if (kind === 'admin') {
    const target = getNestedStringParam(params, ['target', 'mode', 'name', 'slug']);
    pushChip(chips, target, 'shield');
    return {
      kind,
      icon: 'admin',
      eyebrow: 'Admin review',
      headline,
      title: title || action.action.replaceAll('_', ' '),
      summary: content ? truncateApprovalText(content, 150) : 'Review this workspace-level change carefully.',
      approveLabel: verb,
      doneLabel: 'Admin change applied',
      sourceLabel,
      detailsLabel: 'Admin details',
      emptyDetails: 'This may affect workspace access, agents, or connected apps.',
      badge: 'Sensitive',
      badgeTone: 'danger',
      chips,
    };
  }

  pushChip(chips, age, 'clock');
  return {
    kind,
    icon: 'generic',
    eyebrow: 'Action draft',
    headline,
    title: title || action.action.replaceAll('_', ' '),
    summary: content ? truncateApprovalText(content, 150) : 'Review the proposed action before it runs.',
    approveLabel: verb,
    doneLabel: 'Action completed',
    sourceLabel,
    detailsLabel: 'Action details',
    emptyDetails: 'Review the parameters below before approving.',
    chips,
  };
}

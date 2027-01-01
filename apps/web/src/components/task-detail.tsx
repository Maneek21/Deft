'use client';
import { NativeMentionContent } from '@/components/native-mention-content';
import { isComposingKey } from '@/lib/composing-key';
import { TASK_SIZES } from '@deft/shared/task-sizes';
import { AgentCommentText } from '@/components/agent-comment-text';
import { onConnectionReturn } from '@/lib/connection-return';
import { NativeMentionBacklinks } from '@/components/native-mention-backlinks';
import { useNativeMentionsCapability } from '@/lib/native-mentions';
import { agentAccessNotice, askForAccess, personFieldOption } from '@/lib/agent-access';

import { useState, useEffect, useCallback, useMemo, useReducer, useRef, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import { appIntegrationTaskSourceHref } from '@/lib/app-integration-task-source';
import { useRouter } from 'next/navigation';
import useSWR from 'swr';
import { fetchScopedJson, membersKey } from '@/components/documents/document-keys';
import type { TaskReference } from '@/lib/task-references';
import { TaskReferenceItem } from './task-reference-item';
import { useAuth } from '@/lib/auth-context';
import { hasTaskDescription, isRichText, taskDescriptionHtml, taskDescriptionText } from '@deft/shared/rich-text';
import { stripHtml } from '@/lib/strip-html';
import { createCoalescedRefetch, taskEventIds, taskOnlyCommented, type TaskEventPayload } from '@/lib/task-event-refetch';
import { api } from '@/lib/api';
import { copyFromMessage, copyOrShow, dropCopyByHand } from '@/lib/copy-text';
import { isSignedInStill } from '@/lib/session-writer';
import { additionalAssigneeSummary, saveSubtaskStatus, SubtaskNotSaved, taskActivitySummary, taskCommentIdentity, loadScopedTaskComments, taskCommentsNeedRefresh, type TaskCommentIdentity } from '@/lib/task-detail-updates';
import { useTaskDescription } from '@/lib/use-task-description';
import { useTaskTitle } from '@/lib/use-task-title';
import { changedMeanwhileText, mayBeSaved, sendTaskChange, taskRefusalText, type TaskChangeAnswer } from '@/lib/task-change';
import { chatDraftKey } from '@/lib/chat-drafts';
import { PAUSED_WRITE_MESSAGE, pausedRefusalMessage } from '@/lib/paused-notice';
import { beginTaskCommentSend, COMMENT_POST_TIMEOUT_MS, fillTaskCommentBox, isTaskCommentSending, taskCommentDraftKey, waitForTaskCommentSend, writeTaskCommentDraft, type TaskCommentSend } from '@/lib/task-comment-draft';
import { createNativeCreateIntent } from '@/lib/native-create-intent';
import { getSocket } from '@/lib/socket';
import { useEditor, EditorContent, type Editor, type EditorEvents } from '@tiptap/react';
import { createDocument } from '@tiptap/core';
import { createBaseExtensions } from '@/lib/editor/shared-config';
import { registerBuiltInCommands } from '@/lib/editor/built-in-commands';
import { registerAICommands } from '@/lib/editor/ai-commands';
import { AILoadingListener } from '@/components/editor/ai-loading-listener';
import { PersonAvatar } from './person-avatar';
import { AIBadge } from './ai-badge';
import { taskDescriptionExtensions } from '@/lib/editor/task-description';
import { CodeBlock } from '@/lib/editor/blocks/code-block';
import { TagPicker } from './tag-picker';
import { LabelPicker } from './label-picker';
import { PriorityTag } from './priority-tag';
import { TaskReactionBar } from './task-card-unified';
import { TaskFieldMenu } from './task-field-menu';
import { TaskTime } from './task-time';
import ConfirmDialog from './confirm-dialog';
import { EmptyState } from './empty-state';
import { AppMenu } from './overlay-primitives';
import { RecordKey } from './record-key';
import { SegmentedTabs, segmentedTabId, type SegmentedTab } from './segmented-tabs';
import { DESCRIPTION_DRAFT, onUnsavedAsked } from '@/lib/unsaved-changes';
import { chosenNow, hasSaved, isRefusedForGood, noticeOfRefusal, onItsWay, onTaskSaved, savedNotice, savedParts, startTaskChange, taskChangeSent, tasksRead, thingsOf, tryChangeAgain, unsavedNotice, valueOf, type ExpectedValues, type TaskSave } from '@/lib/task-saves';
import { useToast, withdrawToast } from './toast';
import { TaskModuleRecordLinks } from './task-module-record-links';
import { WorkRecordHandoffPanel } from './work-record-handoff-panel';
import { workRecordHandoffModelFromApi, type ApiWorkRecord } from '@/lib/external-decision-ui';
import { branchNameKey, CopyBranchNameButton } from './copy-branch-name-button';
import { LinkedDocuments, shownTaskTab, useLinkedDocuments, useProjectDocsEnabled } from './documents/linked-docs';
import { useEditorNames } from './documents/space-docs-tab';
import { ProtectedDownload } from './protected-file';
import { TaskSignOff, type SignOffAnswer } from './task-sign-off';
import type { TaskHours } from '@/lib/hours';
import { signOffActivityText, type SignOffMark } from '@/lib/task-sign-offs';
import {
  ArrowLeft,
  Calendar,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronUp,
  CircleAlert,
  CircleCheck,
  CircleDot,
  Clock,
  Copy,
  ExternalLink,
  Hash,
  Link2,
  ListChecks,
  Loader2,
  MoreHorizontal,
  OctagonMinus,
  Paperclip,
  Plus,
  Repeat,
  Search,
  Tag,
  Trash2,
  Upload,
  User,
  X,
} from 'lucide-react';
import { statusLabel } from '@/lib/task-status-labels';
import { createCoalescedRefresh, createSnapshotGuard, progressAfterRead, progressFromEvent, TERMINAL_AGENT_PROGRESS_STATUSES, type TaskAgentProgressEvent } from '@/lib/task-agent-progress';
import { useProjectResolvedConfig, priorityFullLabel, type CanonicalPriority } from '@/hooks/use-project-resolved-config';
import { HIDDEN_DETAILS_TEXT } from '@/lib/hidden-details';
import { deletedProjectText } from '@/lib/deleted-project';
import { runtimeLabel } from '@/lib/agent-runtime-catalog';
import { dueDateKey, formatDueDate } from '@/lib/due-date';
import { StatusMark } from '@/components/status-mark';
import { DateField } from '@/components/controls/date-field';
import { taskDue } from '@/lib/task-due';
import { priorityVisual } from '@/lib/task-visuals';
import { createTaskUploads, sendTaskUpload, type TaskAttachment } from '@/lib/task-uploads';

// Register built-in slash menu commands (idempotent).
registerBuiltInCommands();
registerAICommands();

type SourceMessage = {
  id: string;
  content: string | null;
  space_id: string;
  space_name: string | null;
  user_id: string;
  author_name: string | null;
  author_avatar: string | null;
  author_kind?: string | null;
  created_at: string;
};

type Task = {
  id: string;
  number: number;
  title: string;
  description: string | null;
  status: 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'cancelled';
  priority: 'p0' | 'p1' | 'p2' | 'p3';
  // Primary assignee — singular (see Phase 0.3: schema.ts tasks.assignee_id)
  assignee_id: string | null;
  assignee_name: string | null;
  assignee_avatar: string | null;
  assignee_kind?: string | null;
  // Additional assignees — loaded from GET /api/tasks/:id/assignees
  additional_assignees?: { user_id: string; user_name: string | null; user_avatar: string | null; user_kind?: string | null }[];
  created_by: string;
  creator_name: string | null;
  due_date: string | null;
  start_date: string | null;
  estimation: string | null;
  sort_order: number;
  source_message_id: string | null;
  source_message?: SourceMessage | null;
  is_deleted: boolean;
  project_id: string;
  project_prefix: string;
  project_name: string;
  project_deleted?: boolean;
  project_color: string | null;
  labels: { id: string; name: string; color: string }[];
  parent_task_id: string | null;
  // Task 4.12 — recurrence cadence; null means "does not repeat".
  recurrence: 'daily' | 'weekly' | 'biweekly' | 'monthly' | null;
  // Task 4.11 — skill-defined custom field payload (deal_value, contact, etc).
  metadata?: Record<string, any> | null;
  /** The version of the title and description this is (a sign-off names it). */
  text_version?: string;
  /** Where its sign-off stands, as cards and rows show it. */
  sign_off?: SignOffMark | null;
  created_at: string;
  updated_at: string;
};

function normalizeTaskDetailPayload(data: any): Task {
  return {
    ...data,
    assignee_id: data.assignee_id ?? data.assignee?.id ?? null,
    assignee_name: data.assignee_name ?? data.assignee?.name ?? null,
    assignee_avatar: data.assignee_avatar ?? data.assignee?.avatar_url ?? null,
    assignee_kind: data.assignee_kind ?? data.assignee?.kind ?? null,
    creator_name: data.creator_name ?? data.creator?.name ?? null,
    project_color: data.project_color ?? null,
    labels: data.labels ?? [],
    recurrence: data.recurrence ?? null,
    source_message: data.source_message ?? null,
  } as Task;
}

type Subtask = {
  id: string;
  number: number;
  title: string;
  status: string;
  priority: string;
  assignee_id: string | null;
  assignee_name: string | null;
  assignee_avatar: string | null;
  assignee_kind?: string | null;
  sort_order: number;
  parent_task_id: string | null;
};

/** Parts of the panel that are read on their own. */
type TaskSection = 'attachments' | 'dependencies' | 'references' | 'activity';

type ParentTask = {
  id: string;
  number: number;
  title: string;
  project_prefix: string;
};

type DependencyTask = {
  relationship_id: string;
  task_id: string;
  number: number;
  title: string;
  status: string;
  priority: string;
  assignee_name: string | null;
  project_prefix: string;
};

type Dependencies = {
  blocks: DependencyTask[];
  blocked_by: DependencyTask[];
  relates_to: DependencyTask[];
};

type SearchResult = {
  id: string;
  number: number;
  title: string;
  status: string;
  priority: string;
  project_prefix: string;
};

type Comment = {
  id: string;
  content: string;
  user_id: string;
  user_name: string | null;
  user_avatar: string | null;
  user_kind?: string | null;
  created_at: string;
};

type ActivityItem = {
  id: string;
  action?: string;
  field: string;
  old_value: string | null;
  new_value: string | null;
  user_name: string | null;
  user_kind?: string | null;
  acting_agent_employee_id?: string | null;
  agent_employee_name?: string | null;
  created_at: string;
};

type AgentOutcome = {
  agent_employee_id: string;
  business_outcome: 'completed' | 'needs_human' | 'blocked' | 'failed' | 'cancelled' | 'work_completed_handoff_uncertain';
  summary: string | null;
  outcome_at: string | null;
  runtime_state: string;
  runtime_error: string | null;
  has_durable_effects: boolean;
  effects: null | {
    task_state: null | { status: string; employee_activity_count: number };
    task_comments: { count: number };
    task_activity: { count: number };
    messages: { count: number };
    agent_actions: { count: number };
    module_mutations: {
      count: number;
      artifacts: Array<{
        receipt_id: string;
        record_id: string;
        module_slug: string;
        collection_key: string;
        operation: 'create' | 'update' | 'archive';
      }>;
    };
    action_receipts: { count: number };
  };
};

type AgentEmployee = {
  id: string;
  user_id: string;
  name: string;
  avatar_url?: string | null;
  role?: string;
  runtime_kind?: string | null;
  is_active: boolean;
  unhealthy?: boolean;
  unhealthy_reason?: string | null;
  heartbeat_interval_min?: number | null;
  last_heartbeat_at?: string | null;
  last_mcp_call_at?: string | null;
  pending_action_count?: number;
};

type Member = { id: string; name: string; avatar_url: string | null; kind?: string | null; agent_can_invoke?: boolean; agent_ask_for_access?: string | null };
const NO_MEMBERS: Member[] = [];

type Props = {
  taskId: string;
  projectPrefix: string;
  /** Set while the list behind the task does not hold it: a new value for each time the list was read. */
  unlisted?: object;
  /** Called when the task is on the screen, or why it is not. */
  onShown?: () => void;
  onClose: () => void;
  /** What is new of a task, also of one that is no longer the open one. */
  onUpdated: (task: Pick<Task, 'id'> & Partial<Task>) => void;
  onDuplicate?: (taskId: string) => void;
  /** False when they may not add a task to this one's project: no copy and no subtask. */
  canAddTasks?: boolean;
  onDelete?: (taskId: string) => void;
  /** Whether the page that shows this task is the one deleting it: that page says so itself. */
  deletedHere?: (taskId: string) => boolean;
  onTaskNavigate?: (taskId: string) => void;
};

const STATUS_OPTIONS = [
  { value: 'backlog', label: statusLabel('backlog') },
  { value: 'todo', label: statusLabel('todo') },
  { value: 'in_progress', label: statusLabel('in_progress') },
  { value: 'in_review', label: statusLabel('in_review') },
  { value: 'done', label: statusLabel('done') },
  { value: 'cancelled', label: statusLabel('cancelled') },
];

const PRIORITY_OPTIONS = ['p0', 'p1', 'p2', 'p3'];

/** How often a task comes back. */
const REPEATS = [
  { value: null, label: 'None' },
  { value: 'daily', label: 'Daily' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'biweekly', label: 'Every 2 weeks' },
  { value: 'monthly', label: 'Monthly' },
];

/** A file over 10 MB is asked about before it is sent. */
const LARGE_FILE_BYTES = 10 * 1024 * 1024;
/** A change made here is told to this page just before it is answered: a read begun for it this lately has the change. */
const OWN_CHANGE_TOLD_MS = 500;
/** How long that message may take before the task is read without it. */
const OWN_CHANGE_WAIT_MS = 1500;

const TASK_SECTION_PANEL_ID = 'task-section';
/** Said when the panel closes on words that could not be saved. */

const SECTION_TITLE = 'flex min-w-0 items-center gap-1.5 text-[13px] font-semibold leading-5 text-[var(--on-surface)]';
const QUIET = 'text-[13px] leading-5 text-[var(--outline)]';
/** A field's value: plain text until it is pointed at, so the fields read as a list of facts. */
const FIELD_BUTTON = 'deft-btn deft-btn-ghost justify-start gap-1.5 px-2 text-[13px] font-normal text-[var(--on-surface)]';
const EDITOR_BOX = 'overflow-hidden rounded-[var(--radius-md)] border border-[var(--input-border)] bg-[var(--input-bg)] focus-within:border-[var(--primary-container)]';

/** A name in a row that opens another task: 44px to press by touch. */
const ROW_TITLE = 'min-w-0 flex-1 truncate text-left text-[13px] leading-5 max-md:min-h-11 [@media(pointer:coarse)]:min-h-11';

/** The fixed status pairs, for what an agent says about its work. */
function toneStyle(tone: 'neutral' | 'progress' | 'review' | 'done' | 'blocked'): React.CSSProperties {
  return { background: `var(--status-${tone}-bg)`, color: `var(--status-${tone}-fg)` };
}

/**
 * The open task: the whole screen on a phone. Beside the list where the list keeps 640 px; where it would not, the panel
 * lies over it. The width asked is the tasks page's own (its root is the container), not the window's.
 * On a phone the list behind it is out of reach, so the panel takes the keyboard when it opens and when another
 * task opens in it.
 */
function PanelFrame({ isMobile, taskId, children }: { isMobile: boolean; taskId: string; children: React.ReactNode }) {
  const frame = useRef<HTMLElement>(null);
  useEffect(() => {
    if (isMobile && !frame.current?.contains(document.activeElement)) frame.current?.focus({ preventScroll: true });
  }, [isMobile, taskId]);
  return (
    <section
      ref={frame}
      tabIndex={-1}
      aria-label="Task"
      className={isMobile
        ? 'fixed inset-0 z-50 flex flex-col overflow-hidden bg-[var(--surface-container)] focus:outline-none'
        : 'absolute inset-y-0 right-0 z-30 flex w-[450px] max-w-full flex-shrink-0 flex-col overflow-hidden border-l border-[var(--ghost-border)] bg-[var(--surface-container)] shadow-[var(--shadow-pop)] focus:outline-none @min-[1090px]:relative @min-[1090px]:shadow-none'}
    >
      {children}
    </section>
  );
}

function FieldLabel({ icon, children }: { icon?: React.ReactNode; children: React.ReactNode }) {
  return <span className="deft-label flex items-center gap-1.5">{icon}{children}</span>;
}

function PriorityDot({ priority }: { priority: string }) {
  return <span aria-hidden="true" className="h-2 w-2 flex-shrink-0 rounded-full" style={{ background: priorityVisual(priority).fg }} />;
}

/** A part of the task that did not load. It is never shown as empty. */
function SectionProblem({ what, text = `${what} could not load.`, action = 'Retry', onRetry }: { what?: string; text?: string; action?: string; onRetry?: () => void }) {
  return (
    <div role="alert" className="flex items-center justify-between gap-3 rounded-[var(--radius-md)] bg-[var(--surface-container-low)] px-3 py-2 text-[13px] leading-5 text-[var(--on-surface-variant)]">
      {text}
      {onRetry && <button type="button" onClick={onRetry} className="deft-btn deft-btn-secondary deft-btn-sm">{action}</button>}
    </div>
  );
}

/** The sections of a task, with the shared fade at the right edge while there are more to scroll to. */
function SectionTabs({ children }: { children: React.ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  const moreRef = useRef(false);
  const measure = () => {
    const track = box.current?.querySelector('[role="tablist"]');
    if (!track) return;
    const next = track.scrollWidth - track.clientWidth - track.scrollLeft > 1;
    // Only a new answer is an update, as in the sheet's cell actions: no key typed in the task waits for one.
    if (next === moreRef.current) return;
    setMore(next);
    moreRef.current = next;
  };
  // Its tabs and counts change with the panel's render, and its width with the window.
  useEffect(measure);
  useEffect(() => {
    if (!box.current || typeof ResizeObserver === 'undefined') return;
    const resized = new ResizeObserver(measure);
    resized.observe(box.current);
    return () => resized.disconnect();
  }, []);
  return (
    <div
      ref={box}
      onScrollCapture={measure}
      className={`flex${more ? ' [mask-image:linear-gradient(to_right,black_calc(100%_-_24px),transparent)] has-[:focus-visible]:[mask-image:none]' : ''}`}
    >
      {children}
    </div>
  );
}

function DependencyList({ title, blocking = false, rows, onOpen, onRemove }: {
  title: string;
  blocking?: boolean;
  rows: DependencyTask[];
  onOpen?: (taskId: string) => void;
  onRemove: (relationshipId: string) => void;
}) {
  if (rows.length === 0) return null;
  return (
    <div className="mb-3">
      <p className={`deft-label mb-1 flex items-center gap-1.5${blocking ? ' text-[var(--status-blocked-fg)]' : ''}`}>
        {blocking && <OctagonMinus size={12} aria-hidden="true" />}
        {title}
      </p>
      <ul className="-mx-2">
        {rows.map((dep) => (
          <li key={dep.relationship_id} className="group/dep flex min-h-9 items-center gap-2 rounded-[var(--radius-md)] px-2 hover:bg-[var(--bg-hover)]">
            <RecordKey value={`${dep.project_prefix}-${dep.number}`} />
            <button type="button" onClick={() => onOpen?.(dep.task_id)} title={dep.title} className={`${ROW_TITLE} text-[var(--on-surface)]`}>
              {dep.title}
            </button>
            <StatusMark status={dep.status} size={14} />
            <button
              type="button"
              aria-label={`Remove ${dep.project_prefix}-${dep.number}`}
              onClick={() => onRemove(dep.relationship_id)}
              className="deft-icon-button opacity-0 focus-visible:opacity-100 group-focus-within/dep:opacity-100 group-hover/dep:opacity-100 [@media(hover:none)]:opacity-100"
            >
              <X size={14} aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function formatRuntimeContact(value?: string | null): string {
  if (!value) return 'No MCP contact yet';
  const elapsedMinutes = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 60000));
  if (elapsedMinutes < 1) return 'Just now';
  if (elapsedMinutes < 60) return `${elapsedMinutes}m ago`;
  const elapsedHours = Math.floor(elapsedMinutes / 60);
  if (elapsedHours < 24) return `${elapsedHours}h ago`;
  return `${Math.floor(elapsedHours / 24)}d ago`;
}

function formatPriorityLabel(priority: string): string {
  const map: Record<string, string> = {
    p0: 'P0 (Critical)', p1: 'P1 (High)', p2: 'P2 (Medium)', p3: 'P3 (Low)',
  };
  return map[priority] || priority;
}

/** The fields the history can name. `assignee` and `label` are the same two as Defty writes them, with a name for the value. */
const FIELD_NAMES: Record<string, string> = {
  status: 'Status', priority: 'Priority', assignee_id: 'Assignee', assignee: 'Assignee',
  title: 'Title', description: 'Description', due_date: 'Due date', start_date: 'Start date',
  estimation: 'Size', recurrence: 'Repeats', labels: 'Labels', label: 'Labels', parent_task_id: 'Parent task',
};

/** A value chosen for a field, as the field itself writes it. */
function fieldChoiceText(field: string, value: string): string {
  if (field === 'due_date' || field === 'start_date') return formatDueDate(value) ?? value;
  if (field === 'estimation') return value.toUpperCase();
  if (field === 'recurrence') return REPEATS.find((choice) => choice.value === value)?.label ?? value;
  return field === 'priority' ? formatPriorityLabel(value) : statusLabel(value);
}

const COMMENT_TASK_GONE = 'This task was deleted, or is no longer open to you.';

/** Why a change was not saved, and what each field may hold when it is tried again. */
type Refusal = Extract<TaskChangeAnswer, { ok: false }> & { expected?: ExpectedValues };

type Named = { id: string; name: string };
/** A value of the history as people read it. An id that has no name here is never shown. */
function formatActivityValue(field: string, value: string | null, people: Named[], labels: Named[]): string {
  if (!value) return 'none';
  if (field === 'assignee_id') return people.find((one) => one.id === value)?.name ?? 'someone else';
  if (field === 'assignee') return people.find((one) => one.id === value || one.name === value)?.name ?? 'someone else';
  if (field === 'labels') return value.split(',').map((id) => labels.find((one) => one.id === id)?.name ?? 'another label').join(', ');
  if (field === 'parent_task_id') return 'another task';
  return field === 'title' || field === 'label' ? value : fieldChoiceText(field, value);
}

/** A value chosen for a custom field, as people read it. */
function customChoiceText(type: string, value: unknown, people: Named[]): string {
  if (type === 'user') return people.find((one) => one.id === value)?.name ?? 'someone else';
  return type === 'date' ? formatDueDate(String(value)) ?? String(value) : String(value);
}

/**
 * Task 4.11 — Renders a label/input pair for one skill-defined custom field.
 * Sits inside the task-detail 2-column grid so its children live in the same
 * row as the other metadata fields. Auto-saves on blur (text / textarea /
 * url / number) or on change (select / date / user) via the `onChange` prop,
 * which the caller debounces + merges into `tasks.metadata` JSONB.
 */
function CustomFieldRow({
  field,
  value,
  chosen,
  again,
  onChange,
  members,
}: {
  field: { id: string; label: string; type: string; options?: string[] };
  value: any;
  /** The choice that is on its way. The field shows it until it is answered, so that the saved value can be chosen again. */
  chosen?: { value: any };
  /** Another change of it may still arrive: the value that is shown is sent as well. */
  again: boolean;
  /** `from`: the value it takes the place of, when that is not the one shown now, and the session it was typed in. */
  onChange: (v: any, from?: { value: unknown; session: string | null }) => void | Promise<void>;
  members: { id: string; name: string; avatar_url: string | null; agent_can_invoke?: boolean; agent_ask_for_access?: string | null }[];
}) {
  const labelCell = <FieldLabel>{field.label}</FieldLabel>;
  const input = { className: 'deft-input min-h-8 px-2 text-[13px]', 'aria-label': field.label };
  const now = chosen ? chosen.value : value;

  // What is typed, until its save is answered. After that the field shows what is saved, also when that is the old value.
  const [draft, setDraft] = useState<string | null>(null);
  /** What is typed and not sent yet. A number field with something else in it has nothing to send. */
  const waiting = useRef<string | null>(null);
  /** The value that was there when the typing began, and who types. */
  const from = useRef<{ value: unknown; session: string | null } | undefined>(undefined);
  const isNumber = field.type === 'number' || field.type === 'currency';
  const send = async () => {
    const text = waiting.current;
    const before = from.current;
    waiting.current = null;
    from.current = undefined;
    if (text === null) return;
    const next = text === '' ? null : isNumber ? Number(text) : text;
    if (again || next !== (value ?? null)) await onChange(next, before);
  };
  // When the task closes or another one opens, nothing leaves the field: what waits is sent then, for this task.
  const sendRef = useRef(send);
  sendRef.current = send;
  useEffect(() => () => void sendRef.current(), []);
  type Box = { target: HTMLInputElement | HTMLTextAreaElement };
  const noNumber = (box: Box['target']) => isNumber && (box.validity.badInput || !Number.isFinite(Number(box.value)));
  const typed = () => ({
    value: draft ?? String(now ?? ''),
    onChange: ({ target }: Box) => {
      setDraft(target.value);
      from.current = { value, ...from.current, session: api.getAccessToken() };
      waiting.current = noNumber(target) ? null : target.value;
    },
    onBlur: async ({ target }: Box) => {
      // The browser keeps such text on the screen while the value is empty.
      if (noNumber(target)) target.value = String(now ?? '');
      await send();
      setDraft((now) => (now === draft ? null : now));
    },
  });

  let inputCell: React.ReactNode;

  switch (field.type) {
    case 'textarea':
      inputCell = (
        <textarea
          {...typed()}
          rows={3}
          {...input}
          placeholder="—"
        />
      );
      break;
    case 'select':
      inputCell = (
        <select
          value={now ?? ''}
          onChange={(e) => onChange(e.target.value || null)}
          {...input}
        >
          <option value="">—</option>
          {(field.options ?? []).map((opt) => (
            <option key={opt} value={opt}>
              {opt}
            </option>
          ))}
        </select>
      );
      break;
    case 'date':
      inputCell = (
        <DateField
          value={now ? String(now).slice(0, 10) : ''}
          onCommit={onChange}
          {...input}
        />
      );
      break;
    case 'number':
    case 'currency':
      inputCell = (
        <input
          type="number"
          {...typed()}
          {...input}
          placeholder={field.type === 'currency' ? '0' : '—'}
        />
      );
      break;
    case 'url':
      inputCell = (
        <input
          type="url"
          {...typed()}
          {...input}
          placeholder="https://…"
        />
      );
      break;
    case 'user':
      inputCell = (
        <select
          value={now ?? ''}
          onChange={(e) => onChange(e.target.value || null)}
          {...input}
        >
          <option value="">Unassigned</option>
          {members.map((m) => {
            const option = personFieldOption(m);
            return <option key={m.id} value={m.id} disabled={option.disabled}>{option.label}</option>;
          })}
        </select>
      );
      break;
    case 'text':
    default:
      inputCell = (
        <input
          type="text"
          {...typed()}
          {...input}
          placeholder="—"
        />
      );
  }

  return (
    <>
      {labelCell}
      {inputCell}
    </>
  );
}

/**
 * Task 6.2 — Activity diff view.
 *
 * For short/simple fields (status, priority, assignee, title, due_date,
 * etc.) we render `old` → `new` inline with a subtle strikethrough on the
 * old value so the transition reads at a glance.
 *
 * For `description` changes the values can be multi-paragraph HTML, so we
 * strip tags, split by newline, and run a minimal longest-common-subsequence
 * line diff inline (no external dep). The diff starts collapsed and toggles
 * on click.
 */
function htmlToLines(html: string | null): string[] {
  if (!html) return [];
  const decoded = taskDescriptionText(html);
  return decoded.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
}

type DiffOp = { op: 'eq' | 'add' | 'del'; text: string };

function lineDiff(oldLines: string[], newLines: string[]): DiffOp[] {
  // Classic LCS table; O(N*M) is fine — activity diffs are small by nature.
  const n = oldLines.length;
  const m = newLines.length;
  const table: number[][] = Array.from({ length: n + 1 }, () =>
    new Array<number>(m + 1).fill(0),
  );
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      table[i][j] =
        oldLines[i - 1] === newLines[j - 1]
          ? table[i - 1][j - 1] + 1
          : Math.max(table[i - 1][j], table[i][j - 1]);
    }
  }
  const out: DiffOp[] = [];
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    if (oldLines[i - 1] === newLines[j - 1]) {
      out.push({ op: 'eq', text: oldLines[i - 1] });
      i--;
      j--;
    } else if (table[i - 1][j] >= table[i][j - 1]) {
      out.push({ op: 'del', text: oldLines[i - 1] });
      i--;
    } else {
      out.push({ op: 'add', text: newLines[j - 1] });
      j--;
    }
  }
  while (i > 0) {
    out.push({ op: 'del', text: oldLines[i - 1] });
    i--;
  }
  while (j > 0) {
    out.push({ op: 'add', text: newLines[j - 1] });
    j--;
  }
  return out.reverse();
}

function DescriptionDiff({ oldValue, newValue }: { oldValue: string | null; newValue: string | null }) {
  const [expanded, setExpanded] = useState(false);
  const diff = lineDiff(htmlToLines(oldValue), htmlToLines(newValue));
  const adds = diff.filter((d) => d.op === 'add').length;
  const dels = diff.filter((d) => d.op === 'del').length;
  return (
    <div className="mt-1">
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)} className="deft-chip">
        {expanded ? 'Hide diff' : 'Show diff'}
        <span className="text-[var(--status-done-fg)]">+{adds}</span>
        <span className="text-[var(--status-blocked-fg)]">-{dels}</span>
      </button>
      {expanded && (
        <pre className="mt-1 overflow-x-auto whitespace-pre-wrap rounded-[var(--radius-md)] bg-[var(--surface-container-low)] p-2 font-mono text-[12px] leading-[18px] text-[var(--on-surface-variant)]">
          {diff.map((d, idx) => {
            const marker = d.op === 'add' ? '+' : d.op === 'del' ? '-' : ' ';
            return (
              <div key={idx} className="px-1" style={d.op === 'add' ? toneStyle('done') : d.op === 'del' ? toneStyle('blocked') : undefined}>
                {marker} {d.text}
              </div>
            );
          })}
        </pre>
      )}
    </div>
  );
}

/** Shows a newer text, changing only the part that differs, so the cursor stays where the person left it. */
function showNewerText(editor: Editor, html: string) {
  const { doc, tr } = editor.state;
  const next = createDocument(html, editor.schema);
  const start = doc.content.findDiffStart(next.content);
  const end = doc.content.findDiffEnd(next.content);
  if (start === null || !end) return;
  // Repeated letters can make the two ends pass the start.
  const past = Math.max(0, start - Math.min(end.a, end.b));
  editor.view.dispatch(tr.replace(start, end.a + past, next.slice(start, end.b + past))
    .setMeta('preventUpdate', true).setMeta('addToHistory', false));
}

function DescriptionEditor({ value, readOnly, onChange, onBlur }: { value: string; readOnly: boolean; onChange: (html: string) => void; onBlur: () => void }) {
  const editor = useEditor({
    immediatelyRender: false,
    extensions: taskDescriptionExtensions(),
    content: value || '',
    editable: !readOnly,
    onUpdate: ({ editor }) => onChange(editor.getHTML()),
    onBlur,
    editorProps: {
      attributes: { class: 'deft-editor', 'aria-label': 'Task description', 'aria-multiline': 'true', 'aria-readonly': String(readOnly) },
    },
  });

  useEffect(() => {
    if (editor && editor.isEditable === readOnly) editor.setEditable(!readOnly, false);
  }, [editor, readOnly]);

  useEffect(() => {
    if (!editor || value === editor.getHTML()) return;
    let active = true;
    // React node views flush on creation; keep that outside React's effect phase.
    queueMicrotask(() => {
      if (active && !editor.isDestroyed && value !== editor.getHTML()) {
        showNewerText(editor, value || '');
      }
    });
    return () => { active = false; };
  }, [value, editor]);

  return (
    <div className={`${EDITOR_BOX} min-h-[100px] px-3 py-2 text-[14px] text-[var(--on-surface)]`}>
      <EditorContent editor={editor} />
    </div>
  );
}

const WORK_RECORD_HANDOFF_UI_ENABLED = process.env.NEXT_PUBLIC_FEATURE_WORK_RECORD_HANDOFF === 'true';

function TaskWorkRecordHandoffSection({
  taskId,
  currentUserId,
  isGuest,
}: {
  taskId: string;
  currentUserId?: string | null;
  isGuest: boolean;
}) {
  const [records, setRecords] = useState<ApiWorkRecord[]>([]);
  const [busyRecordId, setBusyRecordId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<{ recordId: string; message: string } | null>(null);

  const loadWorkRecords = useCallback(async (isActive?: () => boolean) => {
    try {
      const res = await api.get(
        `/api/work-records?anchor_kind=task&anchor_id=${encodeURIComponent(taskId)}`,
      );
      if (!res.ok) {
        if (!isActive || isActive()) setRecords([]);
        return;
      }
      const data = await res.json().catch(() => null) as { work_records?: ApiWorkRecord[] } | null;
      if (!isActive || isActive()) {
        setRecords(Array.isArray(data?.work_records) ? data.work_records : []);
      }
    } catch {
      if (!isActive || isActive()) setRecords([]);
    }
  }, [taskId]);

  useEffect(() => {
    let active = true;
    setRecords([]);
    setActionError(null);
    void loadWorkRecords(() => active);
    return () => { active = false; };
  }, [loadWorkRecords]);

  if (records.length === 0) return null;

  const handleTakeover = async (record: ApiWorkRecord) => {
    if (!currentUserId || busyRecordId) return;
    setBusyRecordId(record.work_record_id);
    setActionError(null);
    try {
      const res = await api.post(
        `/api/work-records/${encodeURIComponent(record.work_record_id)}/takeover`,
        {
          next_owner_kind: 'human',
          next_owner_id: currentUserId,
          ...(typeof record.version === 'number' ? { expected_version: record.version } : {}),
        },
      );
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: unknown } | null;
        setActionError({
          recordId: record.work_record_id,
          message:
            typeof body?.error === 'string' && body.error.trim()
              ? body.error
              : 'Could not take over this work record. Try again.',
        });
        return;
      }
      await loadWorkRecords();
    } catch (err) {
      setActionError({
        recordId: record.work_record_id,
        message:
          err instanceof Error
            ? err.message
            : 'Could not take over this work record. Try again.',
      });
    } finally {
      setBusyRecordId(null);
    }
  };

  const handleReconcileOp = async (
    record: ApiWorkRecord,
    opId: string,
    state: 'resolved' | 'cancelled',
  ) => {
    if (busyRecordId) return;
    setBusyRecordId(record.work_record_id);
    setActionError(null);
    try {
      const res = await api.post(
        `/api/work-records/${encodeURIComponent(record.work_record_id)}/external-ops/${encodeURIComponent(opId)}/reconcile`,
        {
          state,
          ...(typeof record.version === 'number' ? { expected_version: record.version } : {}),
        },
      );
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: unknown } | null;
        setActionError({
          recordId: record.work_record_id,
          message:
            typeof body?.error === 'string' && body.error.trim()
              ? body.error
              : 'Could not reconcile this external operation. Try again.',
        });
        return;
      }
      await loadWorkRecords();
    } catch (err) {
      setActionError({
        recordId: record.work_record_id,
        message:
          err instanceof Error
            ? err.message
            : 'Could not reconcile this external operation. Try again.',
      });
    } finally {
      setBusyRecordId(null);
    }
  };

  return (
    <div className="mx-5 mb-3 space-y-3" data-task-work-records="">
      {records.map((record) => {
        const isRecordBusy = busyRecordId === record.work_record_id;
        const recordError =
          actionError?.recordId === record.work_record_id ? actionError.message : null;
        // A guest acts only on work they hold themselves.
        const mayAct = Boolean(currentUserId) && (!isGuest || (record.owner_kind === 'human' && record.owner_id === currentUserId));
        return (
          <div key={record.work_record_id} className="space-y-1.5">
            <WorkRecordHandoffPanel
              record={workRecordHandoffModelFromApi(record)}
              busy={isRecordBusy}
              onTakeover={mayAct ? () => { void handleTakeover(record); } : undefined}
              onReconcileOp={mayAct ? (opId, state) => { void handleReconcileOp(record, opId, state); } : undefined}
            />
            {recordError && (
              <p
                role="alert"
                className="rounded-[var(--radius-md)] px-3 py-1.5 text-xs leading-5"
                style={toneStyle('blocked')}
              >
                {recordError}
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** Files that come within this time of each other are read together. */
const FILES_TOGETHER_MS = 250;

/** A person's comment reads as they typed it; an agent writes Markdown, as in chat. */
function CommentText({ content, byAgent }: { content: string; byAgent: boolean }) {
  const text = <div className="deft-editor text-[14px]"><NativeMentionContent mode="task-description" html={taskDescriptionHtml(content)} /></div>;
  return <div className="mt-0.5">{byAgent && !isRichText(content) ? <AgentCommentText content={content} asWritten={text} /> : text}</div>;
}

export function TaskDetail({ taskId, projectPrefix, unlisted, onShown, onClose, onUpdated, onDuplicate, canAddTasks = true, onDelete, deletedHere, onTaskNavigate }: Props) {
  const { user, org, sessionCacheScope } = useAuth();
  const mentionsEnabled = useNativeMentionsCapability();
  const router = useRouter();
  const toast = useToast();
  const [task, setTask] = useState<Task | null>(null);
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  const { config: resolvedConfig } = useProjectResolvedConfig(task?.project_id ?? null);
  const [loading, setLoading] = useState(true);
  // Task 6.1 — tabbed navigation. Description is the default surface; the
  // other tabs host sections that used to stack in the flat layout. Top of
  // modal (title + status + priority + assignee + due date) stays visible
  // above the tab strip.
  type TabKey = 'description' | 'subtasks' | 'dependencies' | 'comments' | 'activity' | 'attachments' | 'docs' | 'references';
  const VALID_TABS: readonly TabKey[] = [
    'description',
    'subtasks',
    'attachments',
    'comments',
    'dependencies',
    'activity',
    'docs',
    'references',
  ] as const;
  const initialTab = ((): TabKey => {
    if (typeof window === 'undefined') return 'description';
    if (new URLSearchParams(window.location.search).has('comment')) return 'comments';
    const hash = window.location.hash.replace(/^#/, '') as TabKey;
    return (VALID_TABS as readonly string[]).includes(hash) ? hash : 'description';
  })();
  const [requestedTab, setActiveTab] = useState<TabKey>(initialTab);
  // Linked docs: behind the server's switch, and only the documents this viewer can open (documents/linked-docs.tsx).
  const linkedDocsEnabled = useProjectDocsEnabled(sessionCacheScope);
  // "#docs" while the switch is off, or not yet known, shows Description.
  const activeTab: TabKey = shownTaskTab(requestedTab, linkedDocsEnabled);
  const linkedDocs = useLinkedDocuments(linkedDocsEnabled ? sessionCacheScope : null, 'task', taskId);
  const linkedDocNames = useEditorNames(linkedDocsEnabled ? sessionCacheScope : null);
  const handleTabChange = useCallback((tab: TabKey) => {
    setActiveTab(tab);
    if (typeof window !== 'undefined') {
      // Update hash without re-triggering nav events.
      const url = new URL(window.location.href);
      url.hash = tab;
      window.history.replaceState(null, '', url.toString());
    }
  }, []);
  // React to external hash changes (deep-link or back/forward nav).
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onHashChange = () => {
      const hash = window.location.hash.replace(/^#/, '') as TabKey;
      if ((VALID_TABS as readonly string[]).includes(hash)) {
        setActiveTab(hash);
      }
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
    // VALID_TABS is module-constant; intentionally omitted from deps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const commentIdentityRef = useRef<TaskCommentIdentity | null>(null);
  const activeCommentSendRef = useRef<TaskCommentSend | null>(null);
  const panelOpen = useRef(true);
  useEffect(() => {
    panelOpen.current = true;
    return () => {
      panelOpen.current = false;
      activeCommentSendRef.current?.detach();
    };
  }, []);
  const commentIdentity = taskCommentIdentity(commentIdentityRef.current, taskId, sessionCacheScope);
  commentIdentityRef.current = commentIdentity;
  const [commentState, setCommentState] = useState<{ identity: TaskCommentIdentity | null; rows: Comment[]; status: 'loading' | 'loaded' | 'error' }>({ identity: null, rows: [], status: 'loading' });
  const comments = commentState.identity === commentIdentity ? commentState.rows : [];
  const commentStatus = commentState.identity === commentIdentity ? commentState.status : 'loading';
  const [activity, setActivity] = useState<ActivityItem[]>([]);
  /** Every label of the workspace, read once the history names one. */
  const [labelNames, setLabelNames] = useState<Named[]>([]);
  const [newComment, setNewComment] = useState('');
  const [submittingComment, setSubmittingComment] = useState(false);
  /** Why the last comment was not saved. Its words stay in the box. */
  const commentIntent = useMemo(() => createNativeCreateIntent(`task-comment:${taskId}`), [taskId]);
  const [commentProblem, setCommentProblem] = useState<{ text: string; retry: boolean } | null>(null);
  const commentDraftKey = taskCommentDraftKey(sessionCacheScope && org && user ? { orgId: org.id, userId: user.id } : null, taskId);
  const commentDraftKeyRef = useRef(commentDraftKey);
  commentDraftKeyRef.current = commentDraftKey;
  const commentEditor = useEditor({
    immediatelyRender: false,
    onUpdate: ({ editor }) => {
      const text = editor.getText();
      setNewComment(text);
      writeTaskCommentDraft(commentDraftKeyRef.current, editor.getJSON(), text);
    },
    extensions: [
      ...createBaseExtensions({
        surface: 'task-comment',
        placeholder: 'Add a comment... Type / for commands.',
        disable: ['heading', 'codeBlock'],
      }),
      CodeBlock,
    ],
    editorProps: { attributes: { class: 'deft-editor', 'aria-label': 'Add a comment', 'aria-multiline': 'true' } },
  });
  /** Opens the comments with the cursor in the box within the click, so that the next key is a letter and no shortcut. */
  const startComment = () => {
    flushSync(() => handleTabChange('comments'));
    commentEditor?.view.focus();
    commentEditor?.view.dom.scrollIntoView({ block: 'nearest' });
  };
  // The list the app around this panel reads too, so it is asked for once.
  const { data: members = NO_MEMBERS } = useSWR<Member[]>(membersKey(user ? sessionCacheScope : null), fetchScopedJson, { revalidateOnFocus: false, revalidateOnReconnect: false });
  /** Also the paused ones: their work keeps their face. Only the active ones are offered (`agentsToChoose`). */
  const [agentEmployees, setAgentEmployees] = useState<AgentEmployee[]>([]);
  /** An agent is drawn as a square, also a paused or removed one: the row's own kind says it, else the lists do. */
  const senderOf = (userId: string | null | undefined, rowKind?: string | null): { isDefty: boolean; kind?: string | null } => {
    const isDefty = Boolean(org?.defty_user_id) && userId === org?.defty_user_id;
    if (isDefty) return { isDefty, kind: 'agent' };
    const known = rowKind ?? members.find((member) => member.id === userId)?.kind;
    return { isDefty, kind: known ?? (agentEmployees.some((employee) => employee.user_id === userId) ? 'agent' : null) };
  };
  const [agentHandoffBusy, setAgentHandoffBusy] = useState(false);
  const [agentHandoffMessage, setAgentHandoffMessage] = useState<string | null>(null);
  const [detailMenuOpen, setDetailMenuOpen] = useState(false);
  const detailMenuRef = useRef<HTMLButtonElement>(null);
  const [isMobile, setIsMobile] = useState(false);
  const [metadataExpanded, setMetadataExpanded] = useState(false);
  useEffect(() => {
    setMetadataExpanded(false);
  }, [taskId]);
  const [taskTags, setTaskTags] = useState<{ id: string; name: string; color: string | null }[]>([]);

  // Task 3.10 — live agent progress strip. Populated by `task:agent_progress`
  // socket events scoped to this open task. Only the most recent agent's
  // state is kept; if another agent takes over (rare), the latest event wins.
  const [agentProgress, setAgentProgress] = useState<{
    agent_employee_id: string | null;
    step_index: number;
    step_description: string;
    status: 'queued' | 'pending' | 'delivered' | 'acknowledged' | 'started' | 'approval_pending' | 'needs_human' | 'blocked' | 'completed' | 'failed' | 'cancelled';
    total_steps: number;
    error?: string;
    /** The server withheld the milestone text from this reader (W2-FIX-006). */
    details_hidden?: boolean;
  } | null>(null);
  const [agentOutcome, setAgentOutcome] = useState<AgentOutcome | null>(null);

  useEffect(() => {
    const check = () => setIsMobile(window.innerWidth < 768);
    check();
    window.addEventListener('resize', check);
    return () => window.removeEventListener('resize', check);
  }, []);

  // Subtask state
  const [subtasks, setSubtasks] = useState<Subtask[]>([]);
  const [parentTask, setParentTask] = useState<ParentTask | null>(null);
  const [addingSubtask, setAddingSubtask] = useState(false);
  const [newSubtaskTitle, setNewSubtaskTitle] = useState('');
  const [creatingSubtask, setCreatingSubtask] = useState(false);

  // Dependency state
  const [dependencies, setDependencies] = useState<Dependencies>({ blocks: [], blocked_by: [], relates_to: [] });
  const [addingDependency, setAddingDependency] = useState(false);
  const [depSearchQuery, setDepSearchQuery] = useState('');
  const [depSearchResults, setDepSearchResults] = useState<SearchResult[]>([]);
  const [depType, setDepType] = useState<'blocks' | 'blocked_by' | 'relates_to'>('blocked_by');
  const [searchingDeps, setSearchingDeps] = useState(false);

  // Attachments state
  const [attachments, setAttachments] = useState<TaskAttachment[]>([]);
  const attachFileRef = useRef<HTMLInputElement>(null);
  /** Only the newest read of the files counts; `arrived` are the uploads that ended since it began. */
  const attachmentRead = useRef({ arrived: new Set<string>() });
  /** Files the server has removed: an answer from before that does not bring them back. */
  const removedFiles = useRef(new Set<string>());
  const [fileToRemove, setFileToRemove] = useState<{ taskId: string; file: TaskAttachment } | null>(null);
  const [removingFile, setRemovingFile] = useState<string | null>(null);
  /** A part that failed to load says so; it is never shown as empty. */
  const [sections, setSections] = useState<Record<TaskSection, 'loading' | 'ready' | 'error'>>({ attachments: 'loading', dependencies: 'loading', references: 'loading', activity: 'loading' });

  // References state (backlinks)
  const [references, setReferences] = useState<TaskReference[]>([]);
  /** null: not read yet, or the read failed. */
  const [moduleReferenceCount, setModuleReferenceCount] = useState<number | null>(null);
  const sourceMessage = task?.source_message ?? null;
  const appSourceHref = appIntegrationTaskSourceHref(task?.metadata);
  const sourceMessageHref = sourceMessage
    ? `/chat?space=${sourceMessage.space_id}&message=${sourceMessage.id}`
    : null;
  const sourceMessagePreview = sourceMessage
    ? stripHtml(sourceMessage.content).slice(0, 220)
    : '';
  const isGuest = user?.role === 'guest';
  // A total, and "none", are said only when every part of them is read.
  const referenceCount = sections.references === 'ready' && (isGuest || moduleReferenceCount !== null)
    ? references.length + (isGuest ? 0 : moduleReferenceCount ?? 0) + (sourceMessage ? 1 : 0)
    : null;

  const dueDateInputRef = useRef<HTMLInputElement>(null);
  const startDateInputRef = useRef<HTMLInputElement>(null);
  const subtaskCreateIntentRef = useRef<{ projectId: string; intent: ReturnType<typeof createNativeCreateIntent> } | null>(null);
  const descriptionDraftKey = chatDraftKey(sessionCacheScope && org && user ? { orgId: org.id, userId: user.id } : null, `${DESCRIPTION_DRAFT}${taskId}`);
  const activeTaskId = useRef(taskId);
  useEffect(() => { activeTaskId.current = taskId; }, [taskId]);

  // Task 6.5 — files on their way. Each belongs to the task it was chosen on, whatever task is open when it arrives.
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const [uploads] = useState(() => createTaskUploads({
    send: sendTaskUpload,
    largeFileBytes: LARGE_FILE_BYTES,
    onUploaded: (id, file) => {
      if (activeTaskId.current !== id) return;
      attachmentRead.current.arrived.add(file.id);
      setAttachments((current) => [...current.filter((known) => known.id !== file.id), file]);
      noteChange.current();
    },
    onFailed: (id, file) => {
      if (activeTaskId.current !== id) toastRef.current({ message: `"${file.name}" did not upload. Open its task to try again.`, tone: 'error' });
    },
  }));
  /** Counts what this person changed here: the sign-off, and an open Activity tab, are then read again. */
  const [changes, countChange] = useReducer((count: number) => count + 1, 0);
  /** The sign-offs and hours a read of the task brought with it; both undefined from a server older than this page, whose parts read on their own. */
  const [together, setTogether] = useState<{ taskId: string; began: number; signOffs?: SignOffAnswer | null; hours?: TaskHours | null; /** A later read failed. */ failed?: boolean } | null>(null);
  const readTogether = together?.taskId === taskId && together.signOffs !== undefined && together.hours !== undefined;
  const readTogetherRef = useRef(readTogether);
  readTogetherRef.current = readTogether;
  const [hoursNow, hoursBegan] = [together?.hours ?? null, together?.began ?? 0];
  const hoursRead = useMemo(() => (readTogether ? { hours: hoursNow, began: hoursBegan } : undefined), [readTogether, hoursNow, hoursBegan]);
  /** This person changed something here. */
  const noteChange = useRef((_readNow?: boolean) => {});
  const uploadOfTask = () => uploads.of(taskId);
  const { upload, largeFile } = useSyncExternalStore(uploads.subscribe, uploadOfTask, uploadOfTask);
  useEffect(() => () => uploads.stopAll(), [uploads]);
  const [saveNotice, setSaveNotice] = useState('');
  const [subtaskSaving, setSubtaskSaving] = useState<string | null>(null);
  const depSearchDebounce = useRef<ReturnType<typeof setTimeout>>(undefined);
  // Only the newest search fills the list or ends the searching.
  const depSearch = useRef(0);
  const loadTaskRef = useRef<(background?: boolean) => Promise<boolean>>(async () => false);

  // Once the server says this person may not see the task, no read that began before counts, and none begins, until they
  // open it again.
  const access = useRef({ opening: 0, refused: false, /** When each task was last refused. */ refusedAt: new Map<string, number>() });
  const [refused, setRefused] = useState(false);
  const startRead = useCallback(() => {
    const { opening } = access.current;
    return () => activeTaskId.current === taskId && access.current.opening === opening && !access.current.refused;
  }, [taskId]);
  // A task on the screen that this person may no longer see closes and says so. With a comment or a description half
  // written the panel stays, without the task, so the words are not lost.
  const leaveIfGone = useRef<(res: Pick<Response, 'status'>) => void>(() => {});
  leaveIfGone.current = (res) => {
    if ((res.status !== 403 && res.status !== 404) || !panelOpen.current) return;
    access.current.refused = true;
    access.current.refusedAt.set(taskId, taskChangeSent());
    dropCopyByHand();
    keepForCopy();
    setRefused(true);
    setLoading(false);
    if (task?.id !== taskId) return;
    setTask(null);
    if (newComment.trim() || unsavedDescription()) return;
    // Who deletes the task here is told so by the page they delete it from.
    if (!deletedHere?.(taskId)) toast({ message: `${task.project_prefix || projectPrefix}-${task.number} is no longer available.` });
    onClose();
  };
  /** Whether the task is still open as it is drawn now: not refused since, not opened again, no other one in its place. */
  const stillOpen = startRead();
  const { writing, descValue, editDescription, flushDescription, discardDescription, otherDescription, onlyOrder, chooseDescription,
    receiveDescription, unsavedDescription, keepForCopy, canRetryProtectedDescription } = useTaskDescription({
    taskId, descriptionDraftKey, sessionCacheScope, setSaveNotice,
    onGone: (response) => leaveIfGone.current(response),
    reload: () => void loadTaskRef.current(true),
    onSaved: (result) => {
      if (!stillOpen()) return;
      setTask(previous => previous?.id === taskId ? { ...previous, ...result } : previous);
      if (task?.id === taskId) onUpdated({ ...task, ...result });
      noteChange.current();
    },
  });
  /** The task as it is drawn now, for an answer that comes, or is asked for again, much later. */
  const shownTask = useRef(task);
  shownTask.current = task;
  /** The reads of the open task. One on its way keeps what was saved meanwhile: without that in it, it is too old. */
  const reads = useRef({ begun: 0, shown: 0, running: new Map<number, TaskSave[]>() });
  /** Whether this task is the one on the screen now. */
  const isOpen = (id: string) => panelOpen.current && activeTaskId.current === id && !access.current.refused;
  /**
   * What is saved of the task that is open now, whichever panel sent it. It does not bring back a task that has gone,
   * nor count for one that went away and came back since it was sent.
   */
  const showSave = (save: TaskSave) => {
    if (!isOpen(save.id) || save.sent < (access.current.refusedAt.get(save.id) ?? 0)) return;
    const shown = shownTask.current?.id === save.id;
    if (shown) for (const saves of reads.current.running.values()) saves.push(save);
    if (shown && !save.unchanged) {
      setTask((current) => (current?.id === save.id ? { ...current, ...savedParts(current, save) } : current));
      noteChange.current(save.again);
    } else void loadTaskRef.current(true).catch(() => {}); // Its read may have begun before the change.
  };
  const showSaveRef = useRef(showSave);
  showSaveRef.current = showSave;
  useEffect(() => onTaskSaved((save) => showSaveRef.current(save)), []);
  /** The mark of the sign-off as it was read a moment ago, for the task here and its card or row. */
  const showMark = (mark: SignOffMark | null) => {
    if (!stillOpen() || task?.id !== taskId) return;
    if (task.sign_off?.state === mark?.state && task.sign_off?.person_name === mark?.person_name) return;
    setTask((current) => current?.id === taskId ? { ...current, sign_off: mark } : current);
    onUpdated({ ...task, sign_off: mark });
  };
  const showMarkRef = useRef(showMark);
  showMarkRef.current = showMark;
  useEffect(() => {
    if (!unlisted || access.current.refused) return;
    const counts = startRead();
    void api.get(`/api/tasks/${taskId}`).then((res) => { if (counts()) leaveIfGone.current(res); }, () => {});
  }, [taskId, unlisted, startRead]);

  // Load task
  const loadTask = useCallback(async (background = false): Promise<boolean> => {
    if (access.current.refused) return false;
    const read = (reads.current.begun += 1);
    const counts = startRead();
    if (!background) setLoading(true);
    const revision = writing.revision;
    const began = Date.now();
    const place = taskChangeSent();
    const saves: TaskSave[] = [];
    reads.current.running.set(read, saves);
    let res: Response, body;
    try {
      res = await api.get(`/api/tasks/${taskId}?include=sign_offs,time`);
      if (!counts()) return false;
      leaveIfGone.current(res);
      if (res.ok) body = await res.json();
    } finally {
      reads.current.running.delete(read);
    }
    if (res.ok) {
      const { sign_offs: signOffs, time: hours, ...data } = body;
      if (!counts()) return false;
      // A read that began later is on the screen already.
      if (read < reads.current.shown) return true;
      const normalized = normalizeTaskDetailPayload(data);
      if (!saves.every((save) => hasSaved(normalized, save))) {
        if (!background) setLoading(false);
        // One that began later brings it.
        return [...reads.current.running.keys()].some((other) => other > read) || loadTask(true);
      }
      reads.current.shown = read;
      const itsSubtasks: Subtask[] = data.subtasks || [];
      tasksRead([taskId, ...itsSubtasks.map((subtask) => subtask.id)], place);
      setTogether((last) => (last?.taskId === taskId && last.began > began ? last : { taskId, began, signOffs, hours }));
      if (signOffs !== undefined) showMarkRef.current(data.sign_off ?? null);
      setTask(normalized);
      writing.title = normalized.title;
      writing.key = `${normalized.project_prefix || projectPrefix}-${normalized.number}`;
      receiveDescription.current(normalized, revision);
      setSubtasks(itsSubtasks);
      setParentTask(data.parent_task || null);
      setAgentProgress(data.agent_outcome ? null : data.agent_progress || null);
      setAgentOutcome(data.agent_outcome || null);
    }
    setLoading(false);
    return res.ok;
  }, [taskId, startRead, writing, projectPrefix]);
  loadTaskRef.current = loadTask;

  // One read after one change. The server tells every open page of a change before it answers the person who made it, so
  // their own change is read again when that arrives; without a connection, or when nothing arrives, on its own.
  const told = useRef<{ at: number; read: Promise<boolean> } | null>(null);
  const waiting = useRef(new Set<(read: Promise<boolean>) => void>());
  const readNow = useCallback(() => {
    const began = Date.now();
    const read = loadTask(true).catch(() => false).then((ok) => {
      // Not when a read that began later has already brought them.
      if (!ok) setTogether((last) => (last?.taskId === taskId && last.began <= began ? { ...last, failed: true } : last));
      return ok;
    });
    for (const settle of [...waiting.current]) settle(read);
    return read;
  }, [loadTask, taskId]);
  const readAfterChange = useCallback((): Promise<boolean> => {
    const token = localStorage.getItem('deft-access-token');
    if (!token || !getSocket(token).connected) return readNow();
    if (told.current && Date.now() - told.current.at < OWN_CHANGE_TOLD_MS) return told.current.read;
    return new Promise((resolve) => {
      const timer = setTimeout(() => void readNow(), OWN_CHANGE_WAIT_MS);
      const settle = (read: Promise<boolean>) => { clearTimeout(timer); waiting.current.delete(settle); resolve(read); };
      waiting.current.add(settle);
    });
  }, [readNow]);
  useEffect(() => () => {
    told.current = null;
    for (const settle of [...waiting.current]) settle(Promise.resolve(false));
  }, [taskId]);
  noteChange.current = (now = false) => {
    countChange();
    if (now) void readNow();
    else if (readTogether) void readAfterChange();
  };

  // The task whose read has ended, well or not: with no task to show by then, the panel says so and offers Retry.
  const [settledTaskId, setSettledTaskId] = useState<string | null>(null);
  const openTask = useCallback(async () => {
    access.current = { ...access.current, opening: access.current.opening + 1, refused: false };
    setRefused(false);
    setCommentProblem(null);
    await loadTask().catch(() => { if (activeTaskId.current === taskId) setLoading(false); });
    if (activeTaskId.current === taskId) setSettledTaskId(taskId);
  }, [loadTask, taskId]);

  useEffect(() => {
    void openTask();
  }, [openTask]);
  useEffect(() => { if (settledTaskId === taskId) onShown?.(); }, [settledTaskId, taskId, onShown]);

  // Another task: nothing of the last one stays in the parts that load on their own.
  useEffect(() => {
    setAttachments([]);
    setDependencies({ blocks: [], blocked_by: [], relates_to: [] });
    setReferences([]);
    setModuleReferenceCount(null);
    setActivity([]);
    setTaskTags([]);
  }, [taskId]);

  // In the background a part that is shown stays as it is until the answer is there, also when it fails. A read that a
  // later one has replaced changes nothing.
  const readSection = useCallback(async (section: TaskSection, apply: (data: any) => void, background = false, isLatest: () => boolean = () => true) => {
    // Called late for a task that was left: the open one stays as it is.
    if (activeTaskId.current !== taskId) return;
    const settle = (state: 'loading' | 'ready' | 'error') => setSections((current) => (background && current[section] === 'ready' ? current : { ...current, [section]: state }));
    settle('loading');
    try {
      const res = await api.get(`/api/tasks/${taskId}/${section}`);
      const data = res.ok ? await res.json() : null;
      if (activeTaskId.current !== taskId || !isLatest()) return;
      if (res.ok) apply(data);
      settle(res.ok ? 'ready' : 'error');
    } catch {
      if (activeTaskId.current === taskId && isLatest()) settle('error');
    }
  }, [taskId]);

  // Step text comes from the task read, which only readers of the task get;
  // progress events carry state only. A burst of events refreshes it once at a time.
  // A terminal event reloads the whole task; a progress read that started
  // before it must not be applied afterwards.
  const progressSnapshots = useMemo(() => createSnapshotGuard(), [taskId]);
  const refreshAgentProgress = useMemo(() => createCoalescedRefresh(async () => {
    if (access.current.refused) return;
    const counts = startRead();
    const isCurrent = progressSnapshots.capture();
    const res = await api.get(`/api/tasks/${taskId}`);
    if (!counts()) return;
    leaveIfGone.current(res);
    if (!res.ok || !isCurrent()) return;
    const data = await res.json();
    if (!counts() || !isCurrent()) return;
    setAgentOutcome(data.agent_outcome || null);
    setAgentProgress((current) => progressAfterRead(current, data));
  }), [taskId, progressSnapshots, startRead]);

  // Socket: live updates for the currently-open task
  useEffect(() => {
    const token = typeof window !== 'undefined' ? localStorage.getItem('deft-access-token') : null;
    if (!token) return;
    const socket = getSocket(token);

    const onUpdated = (payload: TaskEventPayload) => {
      // The comments are read on their own.
      if (!taskEventIds(payload).includes(taskId) || taskOnlyCommented(payload)) return;
      // Refetch for canonical shape (includes joined fields like assignee_name, labels, subtasks)
      told.current = { at: Date.now(), read: readNow() };
    };
    // What changed while the connection was lost was told to nobody here.
    const onBack = () => { if (readTogetherRef.current) void readNow(); };
    const onDeleted = (payload: TaskEventPayload) => {
      if (taskEventIds(payload).includes(taskId)) leaveIfGone.current({ status: 404 });
    };

    // Task 3.10 — live agent progress. The server emits to `org:${orgId}`,
    // so we filter by task_id here. The event's neutral state shows until the
    // task read returns the step text.
    const onAgentProgress = (payload: TaskAgentProgressEvent) => {
      if (payload.task_id !== taskId) return;
      setAgentProgress(progressFromEvent(payload));
      if (TERMINAL_AGENT_PROGRESS_STATUSES.includes(payload.status)) {
        progressSnapshots.invalidate();
        void loadTask();
      } else {
        void refreshAgentProgress();
      }
    };

    socket.on('task:updated', onUpdated);
    socket.on('task:bulk_updated', onUpdated);
    socket.on('task:description_changed', onUpdated);
    socket.on('presence:init', onBack);
    socket.on('task:deleted', onDeleted);
    socket.on('task:agent_progress', onAgentProgress);
    return () => {
      socket.off('task:updated', onUpdated);
      socket.off('task:bulk_updated', onUpdated);
      socket.off('task:description_changed', onUpdated);
      socket.off('presence:init', onBack);
      socket.off('task:deleted', onDeleted);
      socket.off('task:agent_progress', onAgentProgress);
    };
  }, [taskId, loadTask, readNow, onClose, refreshAgentProgress, progressSnapshots]);

  // Task 3.10 — auto-dismiss the agent progress strip once the agent has
  // finished. Completed steps clear after 5s; failed steps linger 30s so the
  // user has time to read the error before it disappears.
  useEffect(() => {
    if (!agentProgress) return;
    if (agentProgress.status !== 'completed' && agentProgress.status !== 'failed') return;
    const delayMs = agentProgress.status === 'failed' ? 30_000 : 5_000;
    const timer = setTimeout(() => setAgentProgress(null), delayMs);
    return () => clearTimeout(timer);
  }, [agentProgress]);

  // Clear the progress strip when we switch to a different task so state
  // from the previous task doesn't bleed across.
  useEffect(() => {
    setAgentProgress(null);
  }, [taskId]);

  // Load tags for this task
  /** Only the newest read of the tags counts. */
  const tagRead = useRef(0);
  const loadTaskTags = useCallback(async () => {
    const read = ++tagRead.current;
    const res = await api.get(`/api/tags/entity/task/${taskId}`);
    if (res.ok) {
      const tags = await res.json();
      if (read === tagRead.current) setTaskTags(tags);
    }
  }, [taskId]);

  useEffect(() => {
    loadTaskTags();
    return () => { tagRead.current += 1; };
  }, [loadTaskTags]);

  // Load attachments
  const loadAttachments = useCallback(async (background = true) => {
    if (activeTaskId.current !== taskId) return;
    const read = { arrived: new Set<string>() };
    attachmentRead.current = read;
    return readSection('attachments', (rows: TaskAttachment[]) => {
      const left = rows.filter((row) => !removedFiles.current.has(row.id));
      // A file that arrived while the list was read is not lost from it.
      setAttachments((current) => [...left, ...current.filter((file) => read.arrived.has(file.id) && !left.some((row) => row.id === file.id))]);
    }, background, () => attachmentRead.current === read);
  }, [readSection, taskId]);

  useEffect(() => {
    void loadAttachments(false);
  }, [loadAttachments]);

  /** The file leaves the list only once the server has removed it. */
  const removeFile = async ({ taskId: from, file }: { taskId: string; file: TaskAttachment }) => {
    setFileToRemove(null);
    if (removingFile) return;
    setRemovingFile(file.id);
    try {
      const res = await api.delete(`/api/tasks/${from}/attachments/${file.id}`);
      if (res.ok) {
        removedFiles.current.add(file.id);
        setAttachments((current) => current.filter((known) => known.id !== file.id));
        noteChange.current();
        return;
      }
      toast({ message: await deletedProjectText(res) ?? `"${file.filename}" could not be removed. ${res.status === 404 ? 'It may be gone already, or you may no longer be allowed to remove it.' : 'Try again.'}`, tone: 'error' });
      // The file or the task may be gone, or no longer theirs to change: show what is there now.
      if (res.status === 404 && activeTaskId.current === from) {
        void loadTaskRef.current(true);
        void loadAttachments();
      }
    } catch {
      toast({ message: `"${file.filename}" could not be removed. Check your connection and try again.`, tone: 'error' });
    } finally {
      setRemovingFile(null);
    }
  };

  // Load dependencies
  /** Only the newest read of them counts. */
  const dependencyRead = useRef(0);
  const loadDependencies = useCallback(() => {
    const read = ++dependencyRead.current;
    return readSection('dependencies', setDependencies, false, () => read === dependencyRead.current);
  }, [readSection]);

  useEffect(() => {
    loadDependencies();
  }, [loadDependencies]);

  // Load references (backlinks)
  const loadReferences = useCallback(() => readSection('references', (data) => setReferences(data.references || [])), [readSection]);

  useEffect(() => {
    loadReferences();
  }, [loadReferences]);

  // Load comments
  const commentRead = useRef(0);
  const wentToComment = useRef<string | null>(null);
  // In the background the shown comments stay as they are until the answer is there, also when it fails.
  const loadComments = useCallback(async (background = false) => {
    if (!commentIdentity.sessionScope || commentIdentityRef.current !== commentIdentity) return;
    const read = ++commentRead.current;
    const change = (status: 'loading' | 'error') => setCommentState(previous => {
      const rows = previous.identity === commentIdentity ? previous.rows : [];
      return background && previous.identity === commentIdentity && previous.status === 'loaded' ? previous : { identity: commentIdentity, rows, status };
    });
    change('loading');
    const outcome = await loadScopedTaskComments<Comment>(commentIdentity, () => read === commentRead.current ? commentIdentityRef.current : null,
      () => api.get(`/api/tasks/${commentIdentity.taskId}/comments`),
      rows => setCommentState({ identity: commentIdentity, rows, status: 'loaded' }));
    if (outcome === 'error') change('error');
  }, [commentIdentity]);
  const refreshComments = useMemo(() => createCoalescedRefresh(async () => {
    if (!access.current.refused) await loadComments(true);
  }), [loadComments]);

  // Someone else, or an agent, changed the comments or the files of this task. What changed while the connection was
  // lost was told to nobody here, so both are read once when it is back.
  useEffect(() => {
    const token = typeof window !== 'undefined' ? localStorage.getItem('deft-access-token') : null;
    if (!token) return;
    const socket = getSocket(token);
    // Read at once, and once more for all the files that come right behind the first.
    const filesAgain = createCoalescedRefetch(() => { if (!access.current.refused) void loadAttachments(); }, FILES_TOGETHER_MS);
    let filesAt = -Infinity;
    const filesChanged = () => {
      const now = Date.now();
      if (now - filesAt < FILES_TOGETHER_MS) filesAgain.schedule();
      else void loadAttachments();
      filesAt = now;
    };
    const onUpdated = (payload: { id: string; changed_fields?: string[] }) => {
      if (payload.id !== taskId || access.current.refused) return;
      if (payload.changed_fields?.includes('attachments')) filesChanged();
      if (payload.changed_fields?.includes('comments')) void refreshComments();
    };
    socket.on('task:updated', onUpdated);
    const stop = onConnectionReturn(socket, () => {
      if (access.current.refused) return;
      void loadAttachments();
      void refreshComments();
    });
    return () => {
      filesAgain.cancel();
      socket.off('task:updated', onUpdated);
      stop();
    };
  }, [taskId, loadAttachments, refreshComments]);

  const commentEntryRef = useRef<{ identity: TaskCommentIdentity; tab: TabKey } | null>(null);
  useEffect(() => {
    const previous = commentEntryRef.current;
    commentEntryRef.current = { identity: commentIdentity, tab: activeTab };
    if (taskCommentsNeedRefresh(previous?.identity ?? null, previous?.tab ?? null, commentIdentity, activeTab)) loadComments();
  }, [activeTab, commentIdentity, loadComments]);

  const loadCommentsRef = useRef(loadComments);
  loadCommentsRef.current = loadComments;

  const commentHydratedRef = useRef<{ identity: TaskCommentIdentity | null; key: string | null; editor: typeof commentEditor }>({
    identity: null, key: null, editor: null,
  });
  useEffect(() => {
    const prev = commentHydratedRef.current;
    const identityChanged = prev.identity !== commentIdentity;
    const keyChanged = prev.key !== commentDraftKey;
    const editorReady = Boolean(commentEditor) && prev.editor !== commentEditor;
    if (!identityChanged && !keyChanged && !editorReady) return;
    commentHydratedRef.current = { identity: commentIdentity, key: commentDraftKey, editor: commentEditor };
    const sending = isTaskCommentSending(commentDraftKey);
    if (identityChanged) {
      activeCommentSendRef.current?.detach();
      activeCommentSendRef.current = null;
      setSubmittingComment(sending);
      setCommentProblem(null);
    } else if (sending) {
      setSubmittingComment(true);
    }
    if (!commentEditor || commentEditor.isDestroyed) {
      if (identityChanged) setNewComment('');
      return;
    }
    if (!identityChanged && activeCommentSendRef.current) return;
    setNewComment(fillTaskCommentBox(commentEditor, commentDraftKey, { clearIfEmpty: identityChanged }));
    commentEditor.setEditable(!sending, false);
  }, [commentIdentity, commentDraftKey, commentEditor]);

  useEffect(() => {
    if (!commentDraftKey || activeCommentSendRef.current?.key === commentDraftKey) return;
    return waitForTaskCommentSend(commentDraftKey, {
      currentKey: () => (panelOpen.current ? commentDraftKeyRef.current : null),
      editor: () => (commentEditor && !commentEditor.isDestroyed ? commentEditor : null),
      onBusy: setSubmittingComment,
      onSettled: (text, { ok }) => {
        setNewComment(text);
        if (ok) void loadCommentsRef.current();
      },
    });
  }, [commentIdentity, commentDraftKey, commentEditor]);

  const commentWaits = commentProblem !== null && newComment.trim() !== '';
  useEffect(() => (commentWaits ? onUnsavedAsked(() => [{ kind: 'comment' }]) : undefined), [commentWaits]);

  // Load activity
  useEffect(() => {
    if (activeTab !== 'comments') return;
    const id = new URLSearchParams(window.location.search).get('comment');
    if (!id) wentToComment.current = null;
    // Once: a comment that arrives later does not take the person back there.
    if (id && id !== wentToComment.current && comments.some(comment => comment.id === id)) {
      wentToComment.current = id;
      document.getElementById('task-comment-' + id)?.scrollIntoView({ block: 'center' });
    }
  }, [activeTab, comments]);

  const loadActivity = useCallback(() => readSection('activity', setActivity), [readSection]);

  // Subtask handlers
  const handleAddSubtask = async () => {
    if (!newSubtaskTitle.trim() || creatingSubtask || !task) return;
    setCreatingSubtask(true);
    try {
      const body = {
        title: newSubtaskTitle.trim(),
        parent_task_id: taskId,
        priority: task.priority,
        status: 'todo',
      };
      if (subtaskCreateIntentRef.current?.projectId !== task.project_id) {
        subtaskCreateIntentRef.current = { projectId: task.project_id, intent: createNativeCreateIntent(`task:${task.project_id}:subtask:${taskId}`) };
      }
      const intent = subtaskCreateIntentRef.current.intent;
      const intentKey = await intent.keyFor(body);
      const res = await api.post(`/api/projects/${task.project_id}/tasks`, body, { headers: { 'Idempotency-Key': intentKey } });
      if (res.ok) {
        intent.acknowledgeSuccess(intentKey);
        withdrawToast(`subtask-add:${taskId}`);
        setNewSubtaskTitle('');
        setAddingSubtask(false);
        loadTask(); // Reload to get updated subtasks
      } else toast({ message: `The subtask was not added. ${taskRefusalText(res.status, await res.json().catch(() => null))}`, tone: 'error', once: `subtask-add:${taskId}` });
    } catch {
      toast({ message: 'The subtask was not added. Check your connection and try again.', tone: 'error', once: `subtask-add:${taskId}` });
    } finally {
      setCreatingSubtask(false);
    }
  };

  const handleToggleSubtaskStatus = async (subtask: Subtask, newStatus = subtask.status === 'done' ? 'in_progress' : 'done') => {
    if (subtaskSaving) return;
    setSubtaskSaving(subtask.id);
    try {
      const own = startTaskChange(subtask.id, ['status'], { change: { status: newStatus }, shown: { status: subtask.status } });
      let answer: Response | undefined;
      const status = await own.send(() => saveSubtaskStatus(async () => (answer = await api.patch(`/api/tasks/${subtask.id}`, { status: newStatus, expected: own.expected(), order: own.order }, { keepalive: true })), newStatus))
        .catch((error) => {
          own.failed(error instanceof SubtaskNotSaved ? error.unsure : !answer);
          // Somebody else changed it: the box shows how it is now.
          if (answer?.status === 409) void loadTaskRef.current(true).catch(() => {});
          throw error;
        });
      if (status === undefined) own.failed();
      else own.saved(undefined, false, { unchanged: !answer?.ok });
      if (status === undefined || activeTaskId.current !== taskId) return;
      setSubtasks((prev) => prev.map((s) => s.id === subtask.id ? { ...s, status } : s));
      setSaveNotice('Subtask status saved');
    } catch (error) {
      if (activeTaskId.current === taskId && error instanceof Error) setSaveNotice(error.message);
    } finally {
      setSubtaskSaving(null);
    }
  };

  // Dependency handlers
  const handleDepSearch = (query: string) => {
    const search = ++depSearch.current;
    setDepSearchQuery(query);
    clearTimeout(depSearchDebounce.current);
    if (query.trim().length < 2) {
      setDepSearchResults([]);
      setSearchingDeps(false);
      return;
    }
    depSearchDebounce.current = setTimeout(async () => {
      setSearchingDeps(true);
      const res = await api.get(`/api/tasks/search?q=${encodeURIComponent(query.trim())}`);
      if (res.ok) {
        const results: SearchResult[] = await res.json();
        if (search !== depSearch.current) return;
        // Filter out current task and already-linked tasks
        const existingIds = new Set([
          ...dependencies.blocks.map((d) => d.task_id),
          ...dependencies.blocked_by.map((d) => d.task_id),
          ...dependencies.relates_to.map((d) => d.task_id),
          taskId,
        ]);
        setDepSearchResults(results.filter((r) => !existingIds.has(r.id)));
      }
      if (search === depSearch.current) setSearchingDeps(false);
    }, 300);
  };
  // Another task, or the panel closed: a search for the last one ends, and its words go with it.
  useEffect(() => () => handleDepSearch(''), [taskId]);

  const handleAddDependency = async (targetTaskId: string) => {
    const search = depSearch.current;
    const answer = await sendTaskChange(() => api.post(`/api/tasks/${taskId}/dependencies`, {
      target_task_id: targetTaskId,
      type: depType,
    }));
    if (answer.ok) {
      withdrawToast(`dependency:${taskId}:${targetTaskId}`);
      if (!isOpen(taskId)) return;
      // A search begun since the press stays.
      if (search === depSearch.current) {
        setAddingDependency(false);
        handleDepSearch('');
      }
      loadDependencies();
    } else toast({ message: `The dependency was not added. ${answer.reason}`, tone: 'error', once: `dependency:${taskId}:${targetTaskId}` });
  };

  const handleRemoveDependency = async (relationshipId: string) => {
    const answer = await sendTaskChange(() => api.delete(`/api/tasks/${taskId}/dependencies/${relationshipId}`));
    if (answer.ok) {
      withdrawToast(`dependency:${relationshipId}`);
      if (!isOpen(taskId)) return;
      loadDependencies();
    } else toast({ message: `The dependency was not removed. ${answer.reason}`, tone: 'error', once: `dependency:${relationshipId}` });
  };

  // Load agent employees. The plain list does not say what waits for approval; the side menu's does.
  useEffect(() => {
    api.get('/api/agent-employees?expand=sidebar').then(async (res) => {
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data)) setAgentEmployees(data);
      }
    });
  }, []);

  useEffect(() => {
    if (activeTab === 'activity') loadActivity();
  }, [activeTab, loadActivity, changes]);
  /** The labels the history of this task names that were looked up already, also those that are gone. */
  const askedLabels = useRef(new Set<string>());
  useEffect(() => { askedLabels.current = new Set(); }, [taskId]);
  useEffect(() => {
    const asked = askedLabels.current;
    const added = activity.flatMap((line) => (line.field === 'labels' ? `${line.old_value ?? ''},${line.new_value ?? ''}`.split(',') : []))
      .filter((id) => id && !asked.has(id));
    if (added.length === 0) return;
    for (const id of added) asked.add(id);
    const failed = () => { for (const id of added) asked.delete(id); };
    api.get('/api/tasks/labels').then(async (res) => { if (res.ok) setLabelNames(await res.json()); else failed(); }).catch(failed);
  }, [activity]);

  /**
   * One change of a task's fields. What the server answers is shown; a refusal is the caller's to say, unless something
   * later was made of the same field: that is the one to speak of. `took`: a message about the field went away. `now`:
   * the page goes away, so it does not wait for its turn. It is saved only in place of what the page knows: `shown`, the
   * values as the person saw them, or `replaces`, settled before. A refusal brings those for another try (`expected`).
   * Only the person who made it sends it, or hears of it: `session`, their access token when they did. `again`: an older
   * change arrived after this one, which is sent in its place once more.
   */
  const changeTask = async (id: string, change: Record<string, unknown>, { names, tryAgain, now, shown, replaces, again, session = api.getAccessToken() }: { names?: (answer: any) => Partial<Task>; tryAgain?: boolean; now?: boolean; shown?: Record<string, unknown>; replaces?: ExpectedValues; again?: (replaces: ExpectedValues) => void; session?: string | null }): Promise<{ refusal: Refusal | null; took: boolean }> => {
    const own = startTaskChange(id, thingsOf(change), { change, shown, replaces, again });
    const answer = await own.send(async () => {
      if (!isSignedInStill(session)) return undefined;
      const body = { ...change, expected: own.expected(), order: own.order };
      return sendTaskChange(() => api.patch(`/api/tasks/${id}`, body, { keepalive: JSON.stringify(body).length < 10_000 }));
    }, now);
    if (!answer || !isSignedInStill(session)) {
      own.failed(Boolean(answer));
      return { refusal: null, took: false };
    }
    if (!answer.ok && !answer.unchanged) {
      const told = own.failed(mayBeSaved(answer));
      if (answer.outdated) {
        // What came after it was made in another tab: this page has yet to see it.
        if (told && isOpen(id)) void loadTaskRef.current(true).catch(() => {});
        return { refusal: null, took: false };
      }
      if (told && answer.current && isOpen(id)) void loadTaskRef.current(true).catch(() => {});
      return { refusal: told ? { ...answer, expected: own.expected(true) } : null, took: false };
    }
    const row = answer.ok ? answer.data : null;
    const as = (sent: Record<string, unknown>, saved: Record<string, unknown> | null | undefined) =>
      Object.fromEntries(Object.entries(sent).map(([key, value]) => [key, saved && key in saved ? saved[key] : value]));
    const { metadata, ...fields } = change;
    return { refusal: null, took: own.saved({
      // The answer has no joined fields (project prefix, names, labels): those stay.
      ...(row ? { row } : { unchanged: true }),
      fields: as(fields, row),
      ...(metadata ? { custom: as(metadata as Record<string, unknown>, row?.metadata) } : {}),
      names: names?.(row),
    }, tryAgain) };
  };

  /**
   * Says that a change was not saved, with one button. "Try again" sends it in place of what the page knew when the
   * message came. When somebody else changed the field meanwhile, the message says what it holds now (`changed`), and
   * "Use mine" sends the change in place of that value and no other. One refused for good has no button.
   */
  const sayUnsaved = (id: string, change: Record<string, unknown>, message: (refusal: { reason: string; code?: string }) => string, changed: (value: unknown) => string, { reason, code, current, expected }: Pick<Refusal, 'reason' | 'current' | 'expected'> & { code?: string }, names?: (answer: any) => Partial<Task>) => {
    const thing = thingsOf(change)[0]!;
    const now = current && valueOf(current, thing);
    const replaces = !current ? expected : thing in change ? { [thing]: [now] } : { metadata: { [Object.keys(change.metadata as object)[0]!]: [now] } };
    toastRef.current({
      message: current ? changed(now) : message({ reason, code }),
      tone: 'error',
      once: noticeOfRefusal(id, thing, code),
      ...(!isRefusedForGood(code) && { action: {
        label: current ? 'Use mine' : 'Try again',
        run: tryChangeAgain(id, thing, async () => {
          const { refusal } = await changeTask(id, change, { names, tryAgain: true, replaces });
          if (!refusal || !(refusal.current || isRefusedForGood(refusal.code))) return refusal;
          // Another message in the place of this one, once this one has let the keyboard go.
          setTimeout(() => sayUnsaved(id, change, message, changed, refusal, names));
          return null;
        }),
      } }),
    });
  };

  const sayTitleUnsaved = (id: string, words: string, refusal: Pick<Refusal, 'reason' | 'current' | 'expected'> & { code?: string }) => sayUnsaved(id, { title: words }, ({ reason }) => `The title “${words}” was not saved. ${reason}`,
    (title) => `The title was changed to “${title}” meanwhile, so “${words}” was not saved.`, refusal);

  const title = useTaskTitle({
    taskId,
    saved: task?.id === taskId ? task.title : '',
    save: async (id, words, from, { session, replaces, leaving }) => {
      // The message about an older title would write that one again.
      withdrawToast(unsavedNotice(id, 'title'));
      const again = (replaces: ExpectedValues) => void changeTask(id, { title: words }, { replaces, again, session }).then(({ refusal }) => refusal && sayTitleUnsaved(id, words, refusal));
      const { refusal } = await changeTask(id, { title: words }, { now: leaving, shown: { title: from }, replaces, again, session });
      return refusal && { reason: refusal.reason, code: refusal.code, unsure: mayBeSaved(refusal), expected: refusal.expected, ...(refusal.current && { newer: String(refusal.current.title ?? '') }) };
    },
    onLeftUnsaved: (id, words, { reason, code, newer, expected }) => sayTitleUnsaved(id, words, { reason, code, expected, ...(newer !== undefined && { current: { title: newer } }) }),
  });

  /**
   * Saves one choice. The field shows what is saved; a choice that is not is named in a message, which keeps it and
   * sends it again. `name` is the word for the field and `words` those for a value of it; null clears it. `shown`: the
   * values as the person saw them. `replaces`: the value of an older change that arrived after this one.
   */
  const saveField = async (name: string, change: Record<string, unknown>, words: (value: any) => string, { names, shown = task, replaces, id = task?.id, session = api.getAccessToken() }: { names?: (answer: any) => Partial<Task>; shown?: object | null; replaces?: ExpectedValues; id?: string; session?: string | null } = {}): Promise<void> => {
    if (!id) return;
    const thing = thingsOf(change)[0]!;
    const value = valueOf(change, thing);
    const again = (replaces: ExpectedValues) => void saveField(name, change, words, { names, shown, replaces, id, session });
    const saving = changeTask(id, change, { names, shown: shown as Record<string, unknown>, replaces, again, session });
    // The pickers go by the choice that is on its way.
    redraw();
    const { refusal, took } = await saving;
    redraw();
    const say = (message: string, rest: Partial<Parameters<typeof toast>[0]> = {}) => toastRef.current({ message, once: unsavedNotice(id, thing), ...rest });
    if (took) say(`${name} saved.`, { once: savedNotice(id, thing) });
    if (!refusal) return;
    withdrawToast(savedNotice(id, thing));
    const unsaved = value === null ? 'was not cleared' : `“${words(value)}” was not saved`;
    sayUnsaved(id, change, ({ reason, code }) => (isRefusedForGood(code) ? reason : `${name} ${unsaved}. ${reason}`),
      (now) => changedMeanwhileText(name, now === null ? null : words(now), value === null ? null : words(value)), refusal, names);
  };

  /** What a date picker stands on: the date that is on its way, so that the one still shown can be picked again. */
  const pickedNow = (field: 'due_date' | 'start_date') => { const chosen = task && chosenNow(task.id, field); return (chosen ? chosen.value : task?.[field]) as string | null; };

  const handleFieldUpdate = (field: string, value: string | null) => {
    if (field !== 'assignee_id') return saveField(FIELD_NAMES[field] ?? field, { [field]: value }, (chosen) => fieldChoiceText(field, chosen));
    const member = members.find(m => m.id === value);
    const agent = agentEmployees.find(e => e.user_id === value);
    const nameOf = (id: string) => members.find((m) => m.id === id)?.name || agentEmployees.find((e) => e.user_id === id)?.name || 'someone else';
    return saveField('Assignee', { assignee_id: value }, nameOf, { names: (answer) => {
      if (task && isOpen(task.id)) setAgentHandoffMessage(typeof answer?.agent_dispatch_notice?.message === 'string' ? answer.agent_dispatch_notice.message : null);
      return {
        assignee_name: member?.name || agent?.name || null,
        assignee_avatar: member?.avatar_url || agent?.avatar_url || null,
        assignee_kind: agent ? 'agent' : member?.kind ?? null,
      };
    } });
  };

  const handleAgentHandoff = async () => {
    if (!task || agentHandoffBusy) return;
    setAgentHandoffBusy(true);
    setAgentHandoffMessage(null);
    try {
      const res = await api.post(`/api/tasks/${taskId}/agent-handoff`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setAgentHandoffMessage(data.error || 'Could not queue this task for the agent employee.');
        return;
      }
      setAgentHandoffMessage('Queued for the assigned agent employee.');
      if (data.employee?.id) {
        setAgentEmployees((prev) =>
          prev.map((employee) => employee.id === data.employee.id
            ? { ...employee, ...data.employee }
            : employee
          )
        );
      }
      setAgentProgress({
        agent_employee_id: data.employee?.id ?? null,
        step_index: 0,
        step_description: `Task queued for ${data.employee?.name ?? 'agent employee'}`,
        status: 'queued',
        total_steps: 1,
      });
    } finally {
      setAgentHandoffBusy(false);
    }
  };

  const handleAddComment = async () => {
    if (!commentEditor?.getText().trim() || submittingComment || isTaskCommentSending(commentDraftKeyRef.current)) return;
    const html = commentEditor.getHTML(), text = commentEditor.getText();
    const submittedIdentity = commentIdentity;
    const submittedDraftKey = commentDraftKeyRef.current;
    const send = beginTaskCommentSend(submittedDraftKey, commentEditor.state);
    activeCommentSendRef.current = send;
    const follow = ({ editor, transaction, appendedTransactions }: EditorEvents['transaction']) => {
      if (!panelOpen.current || commentIdentityRef.current !== submittedIdentity) {
        send.detach();
        commentEditor.off('transaction', follow);
        return;
      }
      send.see(editor.state, transaction, ...appendedTransactions);
    };
    commentEditor.on('transaction', follow);
    const session = api.getAccessToken();
    // Also when the panel closes before the answer.
    const over = onUnsavedAsked(() => (isSignedInStill(session) ? [{ kind: 'comment' }] : []));
    setSubmittingComment(true);
    setCommentProblem(null);
    /** The task was deleted, or may not be seen any more: the server does not say which. */
    let gone: Response | null = null;
    let problem: typeof commentProblem = { text: 'Your comment was not saved. What you wrote is still here.', retry: true };
    try {
      const words = { content: html };
      // The same words sent again after an answer that never came are the same comment.
      const key = await commentIntent.keyFor(words);
      const res = await api.post(`/api/tasks/${taskId}/comments`, words, { headers: { 'Idempotency-Key': key }, requestTimeoutMs: COMMENT_POST_TIMEOUT_MS });
      const body = await res.json().catch(() => null) as { error?: unknown; code?: unknown } | null;
      if (res.ok) {
        problem = null;
        commentIntent.acknowledgeSuccess(key);
        const line = agentAccessNotice(body);
        if (line && isSignedInStill(session)) toastRef.current({ message: line, tone: 'error' });
      } else {
        // The server says what is wrong with it; sending the same words again would not help.
        const paused = pausedRefusalMessage(body, res.status);
        if (paused) {
          problem = { text: paused, retry: false };
        } else if (res.status === 404 && body?.code === 'NOT_FOUND' && isSignedInStill(session)) {
          gone = res;
          problem = { text: `Your comment was not saved. ${COMMENT_TASK_GONE} What you wrote is still here to copy.`, retry: false };
        } else if ((res.status === 400 || res.status === 413 || body?.code === 'PROJECT_DELETED') && typeof body?.error === 'string' && body.error !== 'Invalid input') {
          problem = { text: body.error, retry: false };
        }
      }
    } catch { /* no connection: not saved */ } finally {
      over();
      commentEditor.off('transaction', follow);
      if (activeCommentSendRef.current === send) activeCommentSendRef.current = null;
    }
    send.finish(!problem);
    if (!panelOpen.current || commentIdentityRef.current !== submittedIdentity) {
      if (problem && isSignedInStill(session)) {
        toastRef.current({
          message: `Your comment on ${task?.project_prefix || projectPrefix}-${task?.number} was not saved.${gone ? ` ${COMMENT_TASK_GONE}` : problem.retry ? '' : ` ${problem.text}`}`, tone: 'error',
          // The panel took the words with it, and there is no task to open for them.
          ...(gone && { action: { label: 'Copy your comment', run: () => copyFromMessage(text) } }),
        });
      }
      return;
    }
    if (!problem) {
      // What was typed while it was on its way stays.
      commentEditor.view.dispatch(send.sent.remove(commentEditor.state.tr));
      void loadComments();
    }
    if (gone) leaveIfGone.current(gone);
    setCommentProblem(problem);
    setSubmittingComment(false);
  };

  // Nothing to show for this task: still on its way, or the read failed.
  if (loading || !task || task.id !== taskId) {
    const failed = settledTaskId === taskId && !loading;
    return (
      <PanelFrame isMobile={isMobile} taskId={taskId}>
        <div className="flex h-[52px] flex-shrink-0 items-center justify-end border-b border-[var(--ghost-border)] px-4">
          <button type="button" onClick={onClose} aria-label="Close task" className="deft-icon-button"><X size={16} aria-hidden="true" /></button>
        </div>
        {failed ? (
          // One scroll for all of it: on a phone held sideways two drafts are higher than the screen.
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            <div role="alert" className="flex shrink-0 grow flex-col justify-center">
              <EmptyState
                icon={<CircleAlert size={20} aria-hidden="true" />}
                title={refused ? 'This task is no longer available' : 'This task could not load'}
                description="It may have been deleted, or you may not have access to it. Check your connection and try again."
                action={{ label: 'Retry', onClick: () => void openTask() }}
              />
            </div>
            {unsavedDescription() && (
              <div className="flex-shrink-0 px-5 pb-5">
                <p className="deft-label mb-1.5">Your description, not saved</p>
                <div role="group" aria-label="Your description, not saved" tabIndex={0} className={`${EDITOR_BOX} deft-editor select-text px-3 py-2 text-[14px]`}>
                  <NativeMentionContent mode="task-description" html={unsavedDescription()} />
                </div>
                <button type="button" className="deft-btn deft-btn-ghost deft-btn-sm mt-2" onClick={discardDescription}>Discard</button>
              </div>
            )}
            {newComment.trim() && (
              <div className="flex-shrink-0 px-5 pb-5">
                <p className="deft-label mb-1.5">Your comment, not sent</p>
                {commentProblem && !commentProblem.retry && <div className="mb-2"><SectionProblem text={commentProblem.text} /></div>}
                <div className={`${EDITOR_BOX} px-3 py-2`}><EditorContent editor={commentEditor} /></div>
              </div>
            )}
          </div>
        ) : (
          <div role="status" aria-label="Loading the task" className="flex flex-1 items-center justify-center text-[var(--outline)]">
            <Loader2 size={20} className="animate-spin" aria-hidden="true" />
          </div>
        )}
      </PanelFrame>
    );
  }

  const hidePrefixIds = resolvedConfig?.hide_prefix_ids ?? false;
  const taskPrefix = branchNameKey(task.project_prefix, projectPrefix);
  const priorityText = PRIORITY_OPTIONS.includes(task.priority) ? priorityFullLabel(task.priority as CanonicalPriority, resolvedConfig?.priority_vocab) : task.priority;
  const due = taskDue(task.due_date, task.status);
  const resolvedStatusOptions =
    resolvedConfig && resolvedConfig.statuses && resolvedConfig.statuses.length > 0
      ? [...resolvedConfig.statuses]
          .sort((a, b) => a.order - b.order)
          .map((s) => ({ value: s.id, label: s.label }))
      : STATUS_OPTIONS.map((s) => ({ value: s.value, label: s.label }));
  const currentStatusOption = resolvedStatusOptions.find((s) => s.value === task.status);
  const selectableStatusOptions = resolvedStatusOptions.filter((option) =>
    option.value === task.status || !resolvedConfig?.allowed_transitions
    || (resolvedConfig.allowed_transitions[task.status] ?? []).includes(option.value));
  const activeAgents = agentEmployees.filter((employee) => employee.is_active);
  const assignedAgent = task.assignee_id
    ? activeAgents.find((employee) => employee.user_id === task.assignee_id)
    : null;
  const isAgent = (id: string) => senderOf(id).kind === 'agent';
  const people = members.filter((member) => !isAgent(member.id));
  // Who can take the task among the agents: the active ones, and Defty, who is a member and no employee.
  const agentsToChoose = [
    ...activeAgents.map((employee) => ({ id: employee.user_id, name: employee.name, avatar_url: employee.avatar_url ?? null })),
    ...members.filter((member) => isAgent(member.id) && !agentEmployees.some((employee) => employee.user_id === member.id)),
  ];
  const namedIds = [...members, ...agentEmployees.map((employee) => ({ id: employee.user_id, name: employee.name }))];
  const dependencyCount = dependencies.blocks.length + dependencies.blocked_by.length + dependencies.relates_to.length;
  // The files and the talk come first: in the panel and on a phone only the first tabs show without scrolling.
  const tabs = ([
    { id: 'description', label: 'Description' },
    { id: 'subtasks', label: task.parent_task_id ? 'Parent' : 'Subtasks', count: task.parent_task_id ? undefined : subtasks.length },
    { id: 'attachments', label: 'Attachments', count: sections.attachments === 'error' ? undefined : attachments.length },
    { id: 'comments', label: 'Comments', count: comments.length },
    { id: 'dependencies', label: 'Dependencies', count: sections.dependencies === 'error' ? undefined : dependencyCount },
    { id: 'activity', label: 'Activity' },
    ...(linkedDocsEnabled ? [{ id: 'docs' as const, label: 'Linked docs', count: linkedDocs.hasMore ? undefined : linkedDocs.docs.length }] : []),
    { id: 'references', label: 'References', count: referenceCount ?? undefined },
  ] satisfies SegmentedTab<TabKey>[]);

  return (
    <>
      <AILoadingListener />
      <PanelFrame isMobile={isMobile} taskId={taskId}>
        {/* Header */}
        <div className="flex h-[52px] flex-shrink-0 items-center justify-between gap-2 border-b border-[var(--ghost-border)] pl-5 pr-4">
          <div className="flex min-w-0 items-center gap-2">
            {isMobile && (
              <button type="button" onClick={onClose} aria-label="Back to tasks" className="deft-icon-button -ml-2">
                <ArrowLeft size={18} aria-hidden="true" />
              </button>
            )}
            {!hidePrefixIds && (
              <RecordKey value={`${taskPrefix}-${task.number}`} />
            )}
          </div>
          <div className="flex flex-shrink-0 items-center gap-1">
            {taskPrefix && (
              <CopyBranchNameButton prefix={taskPrefix} number={task.number} title={task.title} />
            )}
            {task.source_message_id && (
              <button
                type="button"
                onClick={() => {
                  if (sourceMessageHref) router.push(sourceMessageHref);
                }}
                className="deft-icon-button"
                aria-label="View capture source"
                title="View capture source"
                disabled={!sourceMessageHref}
              >
                <ExternalLink size={16} aria-hidden="true" />
              </button>
            )}
            <button ref={detailMenuRef} type="button" onClick={() => setDetailMenuOpen((open) => !open)} aria-label="Task options" aria-haspopup="menu" aria-expanded={detailMenuOpen} className="deft-icon-button">
              <MoreHorizontal size={16} aria-hidden="true" />
            </button>
            <AppMenu
              open={detailMenuOpen}
              onClose={() => setDetailMenuOpen(false)}
              anchorRef={detailMenuRef}
              width={176}
              ariaLabel="Task options"
              items={[
                ...(canAddTasks ? [{ label: 'Duplicate', icon: <Copy size={14} aria-hidden="true" />, onSelect: () => onDuplicate?.(taskId) }] : []),
                {
                  label: 'Copy link',
                  icon: <Link2 size={14} aria-hidden="true" />,
                  onSelect: () => {
                    const url = `${window.location.origin}/tasks?task=${taskPrefix}-${task.number}`;
                    void copyOrShow(url);
                  },
                },
                { label: 'Delete', icon: <Trash2 size={14} aria-hidden="true" />, danger: true, separatorBefore: true, onSelect: () => onDelete?.(taskId) },
              ]}
            />
            <button type="button" onClick={onClose} aria-label="Close task" className="deft-icon-button">
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">
          {/* Title */}
          <div className="px-5 pb-3 pt-4">
            {title.boxOpen ? (
              <>
                <input
                  value={title.value}
                  aria-label="Task title"
                  aria-invalid={title.problem !== null || undefined}
                  aria-describedby={title.problem !== null ? 'task-title-problem' : undefined}
                  onChange={(e) => title.type(e.target.value)}
                  onBlur={title.finish}
                  onKeyDown={(e) => {
                    // The key that takes over a word from an input method does nothing else.
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === 'Escape') {
                      e.stopPropagation(); // Prevent panel close
                      title.cancel();
                    }
                    if (e.key === 'Enter') title.finish();
                  }}
                  className="-mx-2 w-[calc(100%+1rem)] rounded-[var(--radius-sm)] bg-transparent px-2 text-[18px] font-semibold leading-6 text-[var(--on-surface)]"
                  autoFocus={title.editing}
                />
                {title.problem !== null && (
                  <div id="task-title-problem" className="mt-2">
                    {title.newer === undefined
                      ? <SectionProblem text={`This title is not saved. ${title.problem}`} action="Try again" onRetry={title.retry} />
                      : <SectionProblem text={`The title was changed to “${title.newer}” meanwhile, so yours is not saved.`} action="Use mine" onRetry={title.retry} />}
                  </div>
                )}
              </>
            ) : (
              <h2
                tabIndex={0}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); title.begin(); } }}
                onClick={title.begin}
                className="cursor-text rounded-[var(--radius-sm)] text-[18px] font-semibold leading-6 text-[var(--on-surface)] [overflow-wrap:anywhere]"
              >
                {task.title}
              </h2>
            )}
            {/* Task 6.3 — reaction bar sits under the title so it stays
                visible regardless of which tab is active. */}
            <TaskReactionBar taskId={taskId} />
          </div>

          {/* Fields grid */}
          <div className="grid grid-cols-[104px_minmax(0,1fr)] items-center gap-y-1.5 px-5 pb-4 max-[720px]:gap-y-3 pointer-coarse:gap-y-3">
            <FieldLabel>Status</FieldLabel>
            <TaskFieldMenu
              label="Status"
              groupClassName="-ml-2"
              className={FIELD_BUTTON}
              value={{
                text: currentStatusOption?.label ?? statusLabel(task.status),
                show: <><StatusMark status={task.status} size={14} decorative /><span className="min-w-0 truncate">{currentStatusOption?.label ?? statusLabel(task.status)}</span></>,
              }}
              items={selectableStatusOptions.map((opt) => ({
                label: opt.label,
                icon: <StatusMark status={opt.value} size={14} decorative />,
                checked: task.status === opt.value,
                onSelect: () => void handleFieldUpdate('status', opt.value),
              }))}
            />

            <FieldLabel>Priority</FieldLabel>
            <TaskFieldMenu
              label="Priority"
              groupClassName="-ml-2"
              className={FIELD_BUTTON}
              value={{ text: priorityText, show: <><PriorityDot priority={task.priority} /><span className="min-w-0 truncate">{priorityText}</span></> }}
              items={PRIORITY_OPTIONS.map((opt) => ({
                label: priorityFullLabel(opt as CanonicalPriority, resolvedConfig?.priority_vocab),
                icon: <PriorityDot priority={opt} />,
                checked: task.priority === opt,
                onSelect: () => void handleFieldUpdate('priority', opt),
              }))}
            />

            {/* Assignee (primary) */}
            <FieldLabel icon={<User size={13} aria-hidden="true" />}>Assignee</FieldLabel>
            <div className="min-w-0">
              <TaskFieldMenu
                label="Assignee"
                width={240}
                groupClassName="-ml-2"
                className={`${FIELD_BUTTON} ${task.assignee_name ? '' : 'text-[var(--outline)]'}`}
                value={{
                  text: 'Unassigned',
                  show: task.assignee_name
                    ? <><PersonAvatar {...senderOf(task.assignee_id, task.assignee_kind)} name={task.assignee_name} avatarUrl={task.assignee_avatar} size={20} /><span className="min-w-0 truncate">{task.assignee_name}</span></>
                    : undefined,
                }}
                items={[
                  { label: 'Unassigned', checked: !task.assignee_id, onSelect: () => void handleFieldUpdate('assignee_id', null) },
                  ...people.map((m) => ({
                    label: m.name,
                    icon: <PersonAvatar {...senderOf(m.id, m.kind)} name={m.name} avatarUrl={m.avatar_url} size={20} />,
                    checked: task.assignee_id === m.id,
                    onSelect: () => void handleFieldUpdate('assignee_id', m.id),
                  })),
                  ...agentsToChoose.map((agent, index) => ({
                    label: agent.name,
                    icon: <PersonAvatar {...senderOf(agent.id, 'agent')} name={agent.name} avatarUrl={agent.avatar_url} size={20} />,
                    after: <AIBadge />,
                    heading: index === 0 ? 'Agents' : undefined,
                    checked: task.assignee_id === agent.id,
                    unavailable: askForAccess(members.find((member) => member.id === agent.id)),
                    onSelect: () => void handleFieldUpdate('assignee_id', agent.id),
                  })),
                ]}
              />
              {/* Phase 0.3 — summarize primary + additional assignees */}
              {(task.additional_assignees?.length ?? 0) > 0 && (
                <p className="mt-0.5 text-[12px] leading-4 text-[var(--outline)]">
                  Primary: {task.assignee_name || 'Unassigned'}
                  {' • '}
                  Additional:{' '}
                  {task.additional_assignees!
                    .map((a) => a.user_name || 'Unknown')
                    .join(', ')}
                </p>
              )}
            </div>

            {/* Due Date */}
            <FieldLabel icon={<Calendar size={13} aria-hidden="true" />}>Due date</FieldLabel>
            <div className="relative flex min-w-0 items-center gap-1">
              <button
                type="button"
                aria-label={task.due_date ? `Due date: ${formatDueDate(task.due_date)}${due?.badge ? ` · ${due.badge}` : ''}` : 'Set due date'}
                className={`${FIELD_BUTTON} deft-num -ml-2`}
                style={{ color: due ? (due.badge ? due.color : undefined) : 'var(--outline)' }}
                onClick={() => {
                  dueDateInputRef.current?.showPicker?.();
                  dueDateInputRef.current?.click();
                }}
              >
                {due?.overdue && <OctagonMinus size={13} aria-hidden="true" className="flex-shrink-0" />}
                {task.due_date
                  ? formatDueDate(task.due_date)
                  : 'Set due date'}
                {due?.badge && <span className="font-medium">· {due.badge}</span>}
              </button>
              <input
                ref={dueDateInputRef}
                type="date"
                value={dueDateKey(pickedNow('due_date')) ?? ''}
                onChange={(e) => handleFieldUpdate('due_date', e.target.value || null)}
                className="w-0 h-0 opacity-0 absolute"
                tabIndex={-1}
                aria-hidden="true"
              />
              {task.due_date && (
                <button type="button" aria-label="Clear due date" className="deft-icon-button" onClick={() => handleFieldUpdate('due_date', null)}>
                  <X size={14} aria-hidden="true" />
                </button>
              )}
            </div>

            <TaskTime
              key={taskId}
              taskId={taskId}
              shared={hoursRead}
              taskName={`${task.project_prefix}-${task.number} ${task.title}`}
              label={<FieldLabel icon={<Clock size={13} aria-hidden="true" />}>Time</FieldLabel>}
            />

            {/* Secondary fields — hidden on mobile until expanded */}
            {(!isMobile || metadataExpanded) && (
              <>
                {/* Estimation */}
                <FieldLabel>Size</FieldLabel>
                <div role="group" aria-label="Size" className="flex min-h-8 flex-wrap items-center gap-1">
                  {TASK_SIZES.map((size) => (
                    <button key={size} type="button" aria-pressed={task.estimation?.trim().toLowerCase() === size} onClick={() => handleFieldUpdate('estimation', size)} className="deft-chip min-w-8 justify-center px-2">
                      {size.toUpperCase()}
                    </button>
                  ))}
                  {task.estimation && (
                    <button type="button" aria-label="Clear size" onClick={() => handleFieldUpdate('estimation', null)} className="deft-icon-button">
                      <X size={14} aria-hidden="true" />
                    </button>
                  )}
                </div>

                {/* Start Date */}
                <FieldLabel icon={<Calendar size={13} aria-hidden="true" />}>Start date</FieldLabel>
                <div className="relative flex min-w-0 items-center gap-1">
                  <button
                    type="button"
                    aria-label={task.start_date ? `Start date, ${formatDueDate(task.start_date)}` : 'Set start date'}
                    className={`${FIELD_BUTTON} deft-num -ml-2 ${task.start_date ? '' : 'text-[var(--outline)]'}`}
                    onClick={() => {
                      startDateInputRef.current?.showPicker?.();
                      startDateInputRef.current?.click();
                    }}
                  >
                    {task.start_date
                      ? formatDueDate(task.start_date)
                      : 'Set start date'}
                  </button>
                  <input
                    ref={startDateInputRef}
                    type="date"
                    value={dueDateKey(pickedNow('start_date')) ?? ''}
                    onChange={(e) => handleFieldUpdate('start_date', e.target.value || null)}
                    className="w-0 h-0 opacity-0 absolute"
                    tabIndex={-1}
                    aria-hidden="true"
                  />
                  {task.start_date && (
                    <button type="button" aria-label="Clear start date" className="deft-icon-button" onClick={() => handleFieldUpdate('start_date', null)}>
                      <X size={14} aria-hidden="true" />
                    </button>
                  )}
                </div>

                {/* Task 4.12 — Recurrence. Persists as tasks.recurrence via
                    PATCH; the completion spawner on the API reads this to
                    generate the next occurrence when status transitions to
                    done/cancelled. */}
                <FieldLabel icon={<Repeat size={13} aria-hidden="true" />}>Repeats</FieldLabel>
                <TaskFieldMenu
                  label="Repeats"
                  groupClassName="-ml-2"
                  className={`${FIELD_BUTTON} ${task.recurrence ? '' : 'text-[var(--outline)]'}`}
                  value={{ text: REPEATS.find((choice) => choice.value === task.recurrence)?.label ?? 'None' }}
                  items={REPEATS.map((choice) => ({
                    label: choice.label,
                    checked: task.recurrence === choice.value,
                    onSelect: () => void handleFieldUpdate('recurrence', choice.value),
                  }))}
                />

                {/* Created date */}
                <FieldLabel icon={<Calendar size={13} aria-hidden="true" />}>Created</FieldLabel>
                <span className="deft-num flex min-h-8 items-center text-[13px] text-[var(--on-surface)]">
                  {new Date(task.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                </span>

                {/* Labels */}
                <FieldLabel icon={<Tag size={13} aria-hidden="true" />}>Labels</FieldLabel>
                <LabelPicker
                  taskId={taskId}
                  appliedLabels={task.labels}
                />

                {/* Task 4.11 — Custom fields from resolved skill config */}
                {(resolvedConfig?.custom_fields ?? []).map((field) => {
                  const value = task.metadata?.[field.id];
                  const handleChange = (newVal: any, from?: { value: unknown; session: string | null }) => saveField(field.label, { metadata: { [field.id]: newVal } }, (chosen) => customChoiceText(field.type, chosen, namedIds), from ? { shown: { metadata: { [field.id]: from.value } }, session: from.session } : {});
                  return (
                    <CustomFieldRow
                      key={`${task.id}:${field.id}`}
                      field={field}
                      value={value}
                      chosen={chosenNow(task.id, `metadata.${field.id}`)}
                      again={onItsWay(task.id, `metadata.${field.id}`)}
                      onChange={handleChange}
                      members={members}
                    />
                  );
                })}

                {/* Tags */}
                <FieldLabel icon={<Hash size={13} aria-hidden="true" />}>Tags</FieldLabel>
                <TagPicker
                  entityType="task"
                  entityId={taskId}
                  appliedTags={taskTags}
                  onTagsChange={(change) => {
                    if (activeTaskId.current !== taskId) return;
                    setTaskTags(change);
                    // The list may not have arrived yet, or lack tags of others: they are read again.
                    void loadTaskTags();
                  }}
                />
              </>
            )}
          </div>

          {assignedAgent && (
            <div className="mx-5 mb-3 flex items-start justify-between gap-3 rounded-[var(--radius-lg)] bg-[var(--surface-container-low)] p-3">
              <div className="min-w-0">
                <p className="text-[13px] font-semibold leading-5 text-[var(--on-surface)]">Agent handoff</p>
                <p className="mt-0.5 text-[12px] leading-4 text-[var(--on-surface-variant)]">
                  {[
                    runtimeLabel(assignedAgent.runtime_kind),
                    assignedAgent.pending_action_count ? `${assignedAgent.pending_action_count} waiting for approval` : '',
                  ].filter(Boolean).join(' · ')}
                </p>
                <p className="mt-0.5 text-[12px] leading-4" style={{ color: assignedAgent.unhealthy ? 'var(--danger)' : 'var(--on-surface-variant)' }}>
                  {assignedAgent.unhealthy
                    ? `Unhealthy: ${assignedAgent.unhealthy_reason || 'runtime needs attention'}`
                    : `Last MCP contact: ${formatRuntimeContact(assignedAgent.last_mcp_call_at || assignedAgent.last_heartbeat_at)}`}
                </p>
                {agentHandoffMessage && (
                  <p role="status" className="mt-1.5 text-[12px] leading-4" style={{ color: agentHandoffMessage.startsWith('Queued') ? 'var(--status-done-fg)' : 'var(--danger)' }}>
                    {agentHandoffMessage}
                  </p>
                )}
              </div>
              <button type="button" onClick={handleAgentHandoff} disabled={agentHandoffBusy || assignedAgent.unhealthy} aria-busy={agentHandoffBusy} className="deft-btn deft-btn-secondary deft-btn-sm flex-shrink-0">
                Check now
              </button>
            </div>
          )}

          <TaskSignOff taskId={taskId} files={attachments} textVersion={task.text_version} changes={changes}
            shared={readTogether ? { answer: together.signOffs ?? null, failed: together.failed === true, reload: (afterChange) => (afterChange ? readAfterChange() : readNow()) } : undefined}
            onTextOutdated={() => void loadTask(true)} onFilesOutdated={() => void loadAttachments()} onMark={showMark} onActed={() => { if (activeTab === 'activity') void loadActivity(); }} />

          {/* Mobile expand/collapse toggle */}
          {isMobile && (
            <div className="px-5 pb-2">
              <button type="button" aria-expanded={metadataExpanded} onClick={() => setMetadataExpanded(!metadataExpanded)} className="deft-btn deft-btn-ghost w-full">
                {metadataExpanded
                  ? <><ChevronUp size={14} aria-hidden="true" /> Less details</>
                  : <><ChevronDown size={14} aria-hidden="true" /> More details</>
                }
              </button>
            </div>
          )}

          {/* Task 3.10 — live agent progress strip */}
          {agentProgress && (() => {
            const employee = agentEmployees.find(
              (e) => e.id === agentProgress.agent_employee_id,
            );
            const agentLabel = employee?.name ? <>{employee.name} <AIBadge /></> : 'Agent';
            const stepNum = agentProgress.step_index + 1;
            const total = agentProgress.total_steps;
            const isFailed = agentProgress.status === 'failed' || agentProgress.status === 'cancelled';
            const isDone = agentProgress.status === 'completed';
            const isQueued = ['queued', 'pending', 'delivered', 'acknowledged'].includes(agentProgress.status);
            const needsHuman = agentProgress.status === 'needs_human' || agentProgress.status === 'blocked' || agentProgress.status === 'approval_pending';
            const tone = isFailed ? 'blocked' : isDone ? 'done' : needsHuman ? 'review' : isQueued ? 'neutral' : 'progress';
            const Mark = isFailed ? CircleAlert : isDone ? CircleCheck : needsHuman ? CircleAlert : CircleDot;
            return (
              <div className="mx-5 mb-3 flex items-start gap-2 rounded-[var(--radius-md)] px-3 py-2 text-[13px] leading-5" style={toneStyle(tone)}>
                <Mark size={14} aria-hidden="true" className="mt-[3px] flex-shrink-0" />
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                  {isFailed ? (
                    <>
                      <strong>{agentLabel}</strong> hit an error:{' '}
                      {agentProgress.error || agentProgress.step_description}
                    </>
                  ) : isDone ? (
                    <>
                      <strong>{agentLabel}</strong> finished: {agentProgress.step_description}
                    </>
                  ) : needsHuman ? (
                    <>
                      <strong>{agentLabel}</strong> needs attention: {agentProgress.step_description}
                    </>
                  ) : isQueued ? (
                    <>
                      <strong>{agentLabel}</strong> has this queued: {agentProgress.step_description}
                    </>
                  ) : (
                    <>
                      <strong>{agentLabel}</strong> is on step {stepNum} of {total}:{' '}
                      {agentProgress.step_description}
                    </>
                  )}
                  {agentProgress.details_hidden && (
                    <span className="ml-1" data-testid="agent-progress-hidden">
                      {HIDDEN_DETAILS_TEXT}
                    </span>
                  )}
                </span>
              </div>
            );
          })()}

          {agentOutcome && (() => {
            const employee = agentEmployees.find((candidate) => candidate.id === agentOutcome.agent_employee_id);
            const employeeName = employee?.name ?? 'Agent employee';
            const uncertain = agentOutcome.business_outcome === 'work_completed_handoff_uncertain';
            const failed = agentOutcome.business_outcome === 'failed' || agentOutcome.business_outcome === 'cancelled';
            const needsHuman = agentOutcome.business_outcome === 'needs_human' || agentOutcome.business_outcome === 'blocked';
            const title = uncertain
              ? 'Work completed; final handoff uncertain'
              : failed
                ? 'Work did not complete'
                : needsHuman
                  ? 'Work needs human input'
                  : 'Work completed';
            const effects = agentOutcome.effects;
            const evidence = [
              effects?.task_comments.count ? `${effects.task_comments.count} task comment${effects.task_comments.count === 1 ? '' : 's'}` : null,
              effects?.task_activity.count ? `${effects.task_activity.count} task change${effects.task_activity.count === 1 ? '' : 's'}` : null,
              effects?.module_mutations.count ? `${effects.module_mutations.count} app record change${effects.module_mutations.count === 1 ? '' : 's'}` : null,
              effects?.action_receipts.count ? `${effects.action_receipts.count} signed receipt${effects.action_receipts.count === 1 ? '' : 's'}` : null,
            ].filter((value): value is string => Boolean(value));
            const tone = failed ? 'blocked' : needsHuman ? 'review' : 'done';
            const Mark = failed || needsHuman ? CircleAlert : CircleCheck;
            return (
              <section className="mx-5 mb-3 rounded-[var(--radius-lg)] bg-[var(--surface-container-low)] p-3" aria-label="Agent work outcome">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="flex w-fit items-center gap-1.5 rounded-[var(--radius-sm)] px-1.5 py-0.5 text-[13px] font-semibold leading-5" style={toneStyle(tone)}>
                      <Mark size={14} aria-hidden="true" className="flex-shrink-0" />
                      {title}
                    </p>
                    <p className="mt-1 text-[13px] leading-5 text-[var(--on-surface-variant)] [overflow-wrap:anywhere]">
                      {employeeName}{agentOutcome.summary ? ` · ${agentOutcome.summary}` : ''}
                    </p>
                  </div>
                  {agentOutcome.outcome_at && (
                    <time className="flex-shrink-0 text-[12px] leading-5 text-[var(--outline)]">
                      {new Date(agentOutcome.outcome_at).toLocaleString()}
                    </time>
                  )}
                </div>
                {evidence.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1.5" aria-label="Durable work evidence">
                    {evidence.map((label) => <span key={label} className="deft-chip">{label}</span>)}
                  </div>
                )}
                {effects?.module_mutations.artifacts && effects.module_mutations.artifacts.length > 0 && (
                  <div className="mt-2 flex flex-col gap-1">
                    {effects.module_mutations.artifacts.map((artifact) => (
                      <a
                        key={artifact.receipt_id}
                        href={`/modules/${encodeURIComponent(artifact.module_slug)}/${encodeURIComponent(artifact.collection_key)}/${encodeURIComponent(artifact.record_id)}`}
                        className="inline-flex w-fit items-center gap-1.5 text-[13px] font-medium leading-5 text-[var(--primary)] hover:underline"
                      >
                        <ExternalLink size={13} aria-hidden="true" />
                        Open {artifact.module_slug} {artifact.operation} artifact
                      </a>
                    ))}
                  </div>
                )}
              </section>
            );
          })()}

          {WORK_RECORD_HANDOFF_UI_ENABLED && (
            <TaskWorkRecordHandoffSection taskId={task.id} currentUserId={user?.id} isGuest={isGuest} />
          )}

          {/* Task 6.1 — tab navigation strip */}
          <div className="border-t border-[var(--ghost-border)] px-4 pt-3">
            <SectionTabs>
              <SegmentedTabs label="Task sections" items={tabs} value={activeTab} onChange={handleTabChange} panelId={TASK_SECTION_PANEL_ID} />
            </SectionTabs>
          </div>

          <div id={TASK_SECTION_PANEL_ID} role="tabpanel" aria-labelledby={segmentedTabId(TASK_SECTION_PANEL_ID, activeTab)} className="px-5 pb-6 pt-4">
          {saveNotice && <p role="status" className="mb-3 text-[12px] leading-4 text-[var(--on-surface-variant)]">{saveNotice}</p>}
          {otherDescription && activeTab !== 'description' && (
            <div role="alert" className="mb-3 flex items-center justify-between gap-3 rounded-[var(--radius-md)] bg-[var(--surface-container-low)] px-3 py-2 text-[13px] leading-5 text-[var(--on-surface)]">
              Your description is not saved yet.
              <button type="button" onClick={() => handleTabChange('description')} className="deft-btn deft-btn-secondary deft-btn-sm">Review</button>
            </div>
          )}

          {/* Description tab */}
          {activeTab === 'description' && (
          <div>
            <h3 className={`mb-2 ${SECTION_TITLE}`}>Description</h3>
            {appSourceHref && <p className="mb-3 text-[13px] leading-5"><a href={appSourceHref} className="font-medium text-[var(--primary)] hover:underline">Open original source (requires access)</a></p>}
            {otherDescription && (
              <section aria-label="Another version of this description" className="mb-3 rounded-[var(--radius-md)] bg-[var(--surface-container-low)] p-3 text-[13px] leading-5 text-[var(--on-surface)]">
                <p role="alert"><strong className="font-semibold">This description changed while you were writing.</strong> Your text is below and is not saved yet.{onlyOrder && ' Both have the same content, in a different order. Choose the order to keep.'}</p>
                <p className="deft-label mb-1 mt-2">The other version</p>
                <div role="group" aria-label="The other version" tabIndex={0} className="deft-editor max-h-40 select-text overflow-y-auto rounded-[var(--radius-sm)] border border-[var(--ghost-border)] bg-[var(--surface-container)] px-3 py-2 text-[14px]">
                  {hasTaskDescription(otherDescription.description) ? <NativeMentionContent mode="task-description" html={taskDescriptionHtml(otherDescription.description)} /> : <p className="text-[var(--outline)]">Empty</p>}
                </div>
                <div className="mt-3 flex flex-wrap gap-2">
                  {!onlyOrder && <button type="button" onClick={() => chooseDescription('both')} className="deft-btn deft-btn-primary deft-btn-sm">Keep both</button>}
                  <button type="button" onClick={() => chooseDescription('mine')} className="deft-btn deft-btn-secondary deft-btn-sm">Use mine</button>
                  <button type="button" onClick={() => chooseDescription('other')} className="deft-btn deft-btn-secondary deft-btn-sm">Use the other version</button>
                </div>
              </section>
            )}
            {writing.preview !== null ? (
              <>
                <p role="status" className="mb-2 text-[13px] leading-5 text-[var(--on-surface-variant)]">
                  Some parts of this description can’t be edited here yet. Copy the text or ask an agent to change it.
                </p>
                <div role="group" aria-label="Task description" tabIndex={0}
                  className={`${EDITOR_BOX} message-content deft-editor select-text px-3 py-2 text-[14px] [&_li[data-type=taskItem]]:list-none`}>
                  <NativeMentionContent mode="task-description" html={writing.preview} />
                </div>
                {writing.recovery && (
                  <div className="mt-3">
                    <p className="deft-label mb-1.5">Your description, not saved</p>
                    <div className="deft-editor select-text text-[14px]"><NativeMentionContent mode="task-description" html={descValue} /></div>
                  </div>
                )}
              </>
            ) : <DescriptionEditor
              key={taskId}
              value={descValue}
              readOnly={Boolean(writing.refusal)}
              onBlur={() => void flushDescription()}
              onChange={editDescription}
            />}
            {writing.preview === null && mentionsEnabled && (
              <p className="mt-2 text-[12px] leading-4 text-[var(--on-surface-variant)]">
                To notify someone, type @ and choose them from the list. A typed name alone won’t notify them.
              </p>
            )}
            {!otherDescription && !writing.refusal && (writing.recovery || ['Description not yet saved', 'Description not saved. Try again before leaving.', PAUSED_WRITE_MESSAGE].includes(saveNotice))
              && (writing.preview === null || canRetryProtectedDescription()) && (
              <button type="button" className="deft-btn deft-btn-secondary deft-btn-sm mt-2" onClick={() => void flushDescription(true)}>Save description</button>
            )}
            {writing.refusal && (
              <button type="button" className="deft-btn deft-btn-secondary deft-btn-sm mt-2" onClick={() => void openTask()}>Retry</button>
            )}
            {!otherDescription && writing.dirty && (writing.refusal || writing.recovery) && (
              <button type="button" className="deft-btn deft-btn-ghost deft-btn-sm mt-2" onClick={discardDescription}>Discard</button>
            )}
            <button type="button" onClick={startComment} className="deft-input mt-4 text-left text-[var(--outline)]">
              Add a comment...{comments.length > 0 ? ` (${comments.length})` : ''}
            </button>
          </div>
          )}

          {/* Linked docs tab */}
          {activeTab === 'docs' && linkedDocsEnabled && (
            <LinkedDocuments sessionScope={sessionCacheScope} kind="task" id={taskId} state={linkedDocs} names={linkedDocNames} />
          )}

          {/* Attachments tab */}
          {activeTab === 'attachments' && (
          <div>
            <div className="mb-2 flex items-center justify-between gap-2">
              <h3 className={SECTION_TITLE}>
                <Paperclip size={14} aria-hidden="true" />
                Attachments
                {sections.attachments !== 'error' && attachments.length > 0 && <span className="deft-count">{attachments.length}</span>}
              </h3>
              <button type="button" onClick={() => attachFileRef.current?.click()} className="deft-btn deft-btn-ghost deft-btn-sm">
                <Upload size={14} aria-hidden="true" /> Add file
              </button>
              <input ref={attachFileRef} type="file" className="hidden" onChange={(e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                uploads.start(taskId, file);
                e.target.value = '';
              }} />
            </div>
            {/* Task 6.5 — upload progress / error strip */}
            {upload?.status === 'uploading' && (
              <div role="status" className="mb-2 rounded-[var(--radius-md)] bg-[var(--surface-container-low)] px-3 py-2">
                <div className="flex items-center gap-2 text-[13px] leading-5 text-[var(--on-surface)]">
                  <Loader2 size={14} className="flex-shrink-0 animate-spin text-[var(--primary)]" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">{upload.file.name}</span>
                  <span className="deft-num text-[12px] text-[var(--outline)]">{upload.progress}%</span>
                </div>
                <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-[var(--surface-container-highest)]">
                  <div className="h-full rounded-full bg-[var(--primary-container)] transition-[width]" style={{ width: `${upload.progress}%` }} />
                </div>
              </div>
            )}
            {upload?.status === 'error' && (
              <div role="alert" className="mb-2 flex items-center gap-2 rounded-[var(--radius-md)] px-3 py-1.5 text-[13px] leading-5" style={toneStyle('blocked')}>
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                  {`"${upload.file.name}" — ${upload.error || 'Upload failed'}`}
                </span>
                <button type="button" onClick={() => uploads.retry(taskId)} className="deft-btn deft-btn-secondary deft-btn-sm">Retry</button>
                <button type="button" onClick={() => uploads.dismiss(taskId)} className="deft-icon-button" aria-label="Dismiss" title="Dismiss">
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
            )}
            {sections.attachments === 'error' ? (
              <SectionProblem what="Attachments" onRetry={() => void loadAttachments()} />
            ) : attachments.length > 0 ? (
              <ul className="-mx-2">
                {attachments.map((file) => (
                  <li key={file.id} className="flex min-h-9 items-center gap-2 rounded-[var(--radius-md)] px-2 hover:bg-[var(--bg-hover)]">
                    <Paperclip size={14} aria-hidden="true" className="flex-shrink-0 text-[var(--outline)]" />
                    <ProtectedDownload file={{ id: file.id, name: file.filename }}
                      className="min-w-0 flex-1 truncate text-left text-[13px] leading-5 text-[var(--on-surface)] hover:underline">
                      {file.filename}
                    </ProtectedDownload>
                    <span className="deft-num flex-shrink-0 text-[12px] text-[var(--outline)]">
                      {file.size_bytes < 1024 ? `${file.size_bytes} B` : file.size_bytes < 1048576 ? `${(file.size_bytes / 1024).toFixed(1)} KB` : `${(file.size_bytes / 1048576).toFixed(1)} MB`}
                    </span>
                    {file.can_remove && (
                      <button type="button" aria-label={`Remove ${file.filename}`} aria-busy={removingFile === file.id}
                        aria-disabled={removingFile !== null} className="deft-icon-button"
                        onClick={() => { if (removingFile === null) setFileToRemove({ taskId, file }); }}>
                        <Trash2 size={14} aria-hidden="true" />
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p className={QUIET}>{sections.attachments === 'loading' ? 'Loading attachments...' : 'No attachments yet'}</p>
            )}
          </div>
          )}

          {/* Subtasks tab (only for non-subtasks) */}
          {activeTab === 'subtasks' && !task.parent_task_id && (
            <div>
              <div className="mb-2 flex items-center justify-between gap-2">
                <h3 className={SECTION_TITLE}>
                  <ListChecks size={14} aria-hidden="true" />
                  Subtasks
                  {subtasks.length > 0 && (
                    <span className="deft-num text-[12px] font-normal text-[var(--outline)]">
                      {subtasks.filter((s) => s.status === 'done').length}/{subtasks.length}
                    </span>
                  )}
                </h3>
                {canAddTasks && <button type="button" onClick={() => setAddingSubtask(true)} className="deft-btn deft-btn-ghost deft-btn-sm">
                  <Plus size={14} aria-hidden="true" />
                  Add
                </button>}
              </div>

              {/* Subtask progress bar */}
              {subtasks.length > 0 && (
                <div className="mb-2 h-1 overflow-hidden rounded-full bg-[var(--surface-container-highest)]">
                  <div
                    className="h-full rounded-full transition-[width]"
                    style={{
                      width: `${(subtasks.filter((s) => s.status === 'done').length / subtasks.length) * 100}%`,
                      background: subtasks.every((s) => s.status === 'done') ? 'var(--status-done-fg)' : 'var(--primary-container)',
                    }}
                  />
                </div>
              )}

              {/* Subtask list */}
              <div className="-mx-2 flex flex-col max-md:gap-1 [@media(pointer:coarse)]:gap-1">
                {subtasks.map((subtask) => (
                  <div key={subtask.id} className="flex min-h-9 items-center gap-2 rounded-[var(--radius-md)] px-2 hover:bg-[var(--bg-hover)]">
                    {/* Checkbox */}
                    <button
                      type="button"
                      onClick={() => handleToggleSubtaskStatus(subtask)}
                      aria-label={subtask.status === 'done' ? `Reopen ${subtask.title}` : `Complete ${subtask.title}`}
                      title={subtask.status === 'cancelled' ? 'Choose Backlog, To Do or In Progress before completing this subtask.' : undefined}
                      disabled={!!subtaskSaving || !(resolvedConfig?.allowed_transitions?.[subtask.status] ?? []).includes(subtask.status === 'done' ? 'in_progress' : 'done')}
                      className="deft-control -mx-1 flex h-7 w-7 flex-shrink-0 items-center justify-center"
                    >
                      <span
                        aria-hidden="true"
                        className="flex h-[18px] w-[18px] items-center justify-center rounded-[var(--radius-sm)] border-[1.5px]"
                        style={subtask.status === 'done'
                          ? { borderColor: 'var(--primary-container)', background: 'var(--accent-fill)', color: 'var(--on-primary-container)' }
                          : { borderColor: 'var(--input-border)' }}
                      >
                        {subtask.status === 'done' && <Check size={12} strokeWidth={3} />}
                      </span>
                    </button>

                    {/* Title - clickable to navigate */}
                    <button
                      type="button"
                      onClick={() => onTaskNavigate?.(subtask.id)}
                      title={subtask.title}
                      className={`${ROW_TITLE} ${subtask.status === 'done' ? 'text-[var(--outline)] line-through' : 'text-[var(--on-surface)]'}`}
                    >
                      {subtask.title}
                    </button>

                    <PriorityTag priority={subtask.priority} />

                    <span className="relative flex-shrink-0">
                    <StatusMark status={subtask.status} size={12} decorative className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2" />
                    <select aria-label={`Status of ${subtask.title}`} value={subtask.status} disabled={!!subtaskSaving} className="deft-input min-h-7 w-[122px] pl-6 pr-1 text-[12px] max-md:w-[140px] pointer-coarse:w-[140px]"
                      onChange={(event) => void handleToggleSubtaskStatus(subtask, event.target.value)}>
                      {[subtask.status, ...(resolvedConfig?.allowed_transitions?.[subtask.status] ?? [])].map((status) =>
                        <option key={status} value={status}>{statusLabel(status)}</option>)}
                    </select>
                    </span>
                    {subtask.assignee_name && (
                      <PersonAvatar
                        {...senderOf(subtask.assignee_id, subtask.assignee_kind)}
                        name={subtask.assignee_name}
                        avatarUrl={subtask.assignee_avatar}
                        size={20}
                        title={subtask.assignee_name}
                        ariaLabel={`Assigned to ${subtask.assignee_name}`}
                      />
                    )}
                  </div>
                ))}
              </div>

              {/* Inline add subtask */}
              {addingSubtask && (
                <div className="mt-1 flex items-center gap-2">
                  <input
                    autoFocus
                    value={newSubtaskTitle}
                    onChange={(e) => setNewSubtaskTitle(e.target.value)}
                    onKeyDown={(e) => {
                      if (isComposingKey(e)) return;
                      if (e.key === 'Enter') handleAddSubtask();
                      if (e.key === 'Escape') {
                        e.stopPropagation();
                        subtaskCreateIntentRef.current?.intent.cancel();
                        setAddingSubtask(false);
                        setNewSubtaskTitle('');
                      }
                    }}
                    onBlur={() => {
                      if (!newSubtaskTitle.trim()) {
                        subtaskCreateIntentRef.current?.intent.cancel();
                        setAddingSubtask(false);
                        setNewSubtaskTitle('');
                      }
                    }}
                    aria-label="Subtask title"
                    placeholder="Subtask title..."
                    className="deft-input min-h-8 flex-1 text-[13px]"
                    disabled={creatingSubtask}
                  />
                  {creatingSubtask ? (
                    <Loader2 size={14} className="animate-spin text-[var(--outline)]" aria-label="Adding the subtask" />
                  ) : newSubtaskTitle.trim() ? (
                    <button
                      type="button"
                      onClick={(e) => { e.preventDefault(); handleAddSubtask(); }}
                      className="deft-icon-button"
                      aria-label="Add subtask"
                      title="Add subtask"
                    >
                      <Plus size={16} aria-hidden="true" />
                    </button>
                  ) : null}
                </div>
              )}

              {subtasks.length === 0 && !addingSubtask && <p className={QUIET}>No subtasks yet</p>}
            </div>
          )}

          {/* Parent task breadcrumb (if this is a subtask) — lives on the
              "subtasks" tab, where we relabel the tab to "Parent". */}
          {activeTab === 'subtasks' && parentTask && (
            <button type="button" onClick={() => onTaskNavigate?.(parentTask.id)} className="deft-btn deft-btn-ghost -ml-3 h-auto max-w-full justify-start py-1.5 text-left">
              <ChevronLeft size={14} aria-hidden="true" className="flex-shrink-0" />
              <span className="min-w-0 [overflow-wrap:anywhere]">Back to {parentTask.project_prefix}-{parentTask.number}: {parentTask.title}</span>
            </button>
          )}

          {/* Dependencies tab */}
          {activeTab === 'dependencies' && (
          <div>
            <div className="mb-2 flex items-center justify-between gap-2">
              <h3 className={SECTION_TITLE}>
                <Link2 size={14} aria-hidden="true" />
                Dependencies
              </h3>
              <button type="button" onClick={() => setAddingDependency(true)} className="deft-btn deft-btn-ghost deft-btn-sm">
                <Plus size={14} aria-hidden="true" />
                Add
              </button>
            </div>

            {sections.dependencies === 'error' ? (
              <SectionProblem what="Dependencies" onRetry={() => void loadDependencies()} />
            ) : (
              <>
                <DependencyList title="Blocked by" blocking rows={dependencies.blocked_by} onOpen={onTaskNavigate} onRemove={handleRemoveDependency} />
                <DependencyList title="Blocks" rows={dependencies.blocks} onOpen={onTaskNavigate} onRemove={handleRemoveDependency} />
                <DependencyList title="Related" rows={dependencies.relates_to} onOpen={onTaskNavigate} onRemove={handleRemoveDependency} />
                {dependencyCount === 0 && !addingDependency && (
                  <p className={QUIET}>{sections.dependencies === 'loading' ? 'Loading dependencies...' : 'No dependencies'}</p>
                )}
              </>
            )}

            {/* Add dependency inline */}
            {addingDependency && (
              <div className="mt-2 rounded-[var(--radius-lg)] bg-[var(--surface-container-low)] p-3">
                {/* Type selector */}
                <div role="group" aria-label="Kind of link" className="mb-2 flex flex-wrap items-center gap-1">
                  {(['blocked_by', 'blocks', 'relates_to'] as const).map((t) => (
                    <button key={t} type="button" aria-pressed={depType === t} onClick={() => setDepType(t)} className="deft-chip">
                      {t === 'blocked_by' ? 'Blocked by' : t === 'blocks' ? 'Blocks' : 'Relates to'}
                    </button>
                  ))}
                </div>

                {/* Search input */}
                <div className="relative">
                  <Search size={14} aria-hidden="true" className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--outline)]" />
                  <input
                    autoFocus
                    value={depSearchQuery}
                    onChange={(e) => handleDepSearch(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.stopPropagation();
                        setAddingDependency(false);
                        handleDepSearch('');
                      }
                    }}
                    aria-label="Search tasks by title or ID"
                    placeholder="Search tasks by title or ID..."
                    className="deft-input pl-8 text-[13px]"
                  />
                </div>

                {/* Search results */}
                {depSearchResults.length > 0 && (
                  <div className="mt-1 max-h-44 overflow-y-auto">
                    {depSearchResults.map((r) => (
                      <button key={r.id} type="button" onClick={() => handleAddDependency(r.id)} title={r.title} className="deft-menu-item flex w-full items-center gap-2 px-2 py-1.5 text-left text-[13px]">
                        <RecordKey value={`${r.project_prefix}-${r.number}`} />
                        <span className="min-w-0 flex-1 truncate">{r.title}</span>
                        <StatusMark status={r.status} size={14} />
                      </button>
                    ))}
                  </div>
                )}

                {searchingDeps && (
                  <div role="status" aria-label="Searching" className="flex items-center justify-center py-2 text-[var(--outline)]">
                    <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                  </div>
                )}

                {depSearchQuery.length >= 2 && depSearchResults.length === 0 && !searchingDeps && (
                  <p className={`${QUIET} py-2 text-center`}>
                    No matching tasks found
                  </p>
                )}

                <div className="mt-2 flex justify-end">
                  <button type="button" onClick={() => { setAddingDependency(false); handleDepSearch(''); }} className="deft-btn deft-btn-ghost deft-btn-sm">
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>
          )}

          {/* References tab */}
          {activeTab === 'references' && (
            <div>
              <NativeMentionBacklinks kind="task" id={taskId} />
              <h3 className={`mb-2 ${SECTION_TITLE}`}>
                <Link2 size={14} aria-hidden="true" />
                {referenceCount
                  ? `${referenceCount} other reference${referenceCount !== 1 ? 's' : ''}`
                  : 'Other references'}
              </h3>
              {user && user.role !== 'guest' && (
                <TaskModuleRecordLinks
                  taskId={taskId}
                  canEdit
                  onCountChange={setModuleReferenceCount}
                />
              )}
              {sections.references === 'error' && <div className="mt-2"><SectionProblem what="References" onRetry={() => void loadReferences()} /></div>}
              {sections.references === 'loading' && <p className={`mt-2 ${QUIET}`}>Loading references...</p>}
              {referenceCount === 0 && (
                <p className={`mt-2 ${QUIET}`}>
                  No other references are linked to this task yet.
                </p>
              )}
              {(sourceMessage || references.length > 0) && (
                <div className="-mx-2 mt-2">
                  {sourceMessage && (
                    <button
                      type="button"
                      onClick={() => {
                        if (sourceMessageHref) {
                          router.push(sourceMessageHref);
                        }
                      }}
                      className="flex min-h-11 w-full min-w-0 items-start gap-2.5 rounded-[var(--radius-md)] px-3 py-2 text-left hover:bg-[var(--bg-hover)]"
                    >
                      {sourceMessage.author_name && (
                        <PersonAvatar
                          {...senderOf(sourceMessage.user_id, sourceMessage.author_kind)}
                          name={sourceMessage.author_name}
                          avatarUrl={sourceMessage.author_avatar}
                          size={24}
                          className="mt-0.5"
                        />
                      )}
                      <span className="min-w-0 flex-1">
                        <span className="mb-0.5 flex flex-wrap items-center gap-1.5">
                          <span className="text-[13px] font-medium leading-5 text-[var(--on-surface)]">
                            Work capture source
                          </span>
                          <span className="deft-chip">
                            <ExternalLink size={12} aria-hidden="true" />
                            Chat receipt
                          </span>
                          {sourceMessage.space_name && (
                            <span className="deft-chip"><span className="min-w-0 truncate">#{sourceMessage.space_name}</span></span>
                          )}
                          {sourceMessage.author_name && (
                            <span className="text-[12px] leading-4 text-[var(--outline)]">
                              by {sourceMessage.author_name}
                            </span>
                          )}
                        </span>
                        {sourceMessagePreview && (
                          <span className="line-clamp-2 text-[12px] leading-4 text-[var(--outline)] break-words [overflow-wrap:anywhere]">
                            {sourceMessagePreview}
                          </span>
                        )}
                      </span>
                    </button>
                  )}
                  {references.map(ref => (
                    <TaskReferenceItem key={ref.id} reference={ref} onOpen={(href) => router.push(href)} />
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Comments tab */}
          {activeTab === 'comments' && (
                <div className="flex flex-col gap-4">
                  {(commentStatus !== 'loaded' || comments.length === 0) && (
                    commentStatus === 'error'
                      ? <SectionProblem text="Comments could not be loaded." onRetry={() => void loadComments()} />
                      : <p className={`${QUIET} py-2`}>{commentStatus === 'loading' ? 'Loading comments...' : 'No comments yet'}</p>
                  )}
                  {comments.map((c) => (
                    <div key={c.id} id={`task-comment-${c.id}`} className="flex gap-2.5">
                      {c.user_name
                        ? <PersonAvatar {...senderOf(c.user_id, c.user_kind)} name={c.user_name} avatarUrl={c.user_avatar} size={24} className="mt-0.5" />
                        : <span aria-hidden="true" className="w-6 flex-shrink-0" />}
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-baseline gap-x-2">
                          <span className="text-[13px] font-semibold leading-5 text-[var(--on-surface)]">
                            {c.user_name ?? 'Unknown'}
                          </span>
                          {c.user_name && senderOf(c.user_id, c.user_kind).kind === 'agent' && <AIBadge />}
                          <span className="deft-num text-[12px] leading-4 text-[var(--outline)]">
                            {new Date(c.created_at).toLocaleDateString('en-US', {
                              month: 'short',
                              day: 'numeric',
                              hour: 'numeric',
                              minute: '2-digit',
                            })}
                          </span>
                        </div>
                        <CommentText content={c.content} byAgent={senderOf(c.user_id, c.user_kind).kind === 'agent'} />
                      </div>
                    </div>
                  ))}

                  {/* Add comment */}
                  <div className="flex gap-2.5">
                    <PersonAvatar name={user?.name} avatarUrl={user?.avatar_url} size={24} className="mt-1" />
                    <div className="min-w-0 flex-1">
                      <div
                        className={EDITOR_BOX}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                            handleAddComment();
                          }
                        }}
                      >
                        <div className="max-h-[200px] min-h-[80px] overflow-y-auto px-3 py-2">
                          <EditorContent editor={commentEditor} />
                        </div>
                      </div>
                      {commentProblem && (
                        <div className="mt-2">
                          <SectionProblem text={commentProblem.text} onRetry={commentProblem.retry ? () => void handleAddComment() : undefined} />
                        </div>
                      )}
                      <div className="mt-2 flex justify-end">
                        <button type="button" onClick={handleAddComment} disabled={!newComment.trim() || submittingComment} aria-busy={submittingComment} className="deft-btn deft-btn-primary">
                          {submittingComment ? 'Sending...' : 'Comment'}
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
          )}

          {/* Activity tab */}
          {activeTab === 'activity' && (
              <div className="flex flex-col gap-3">
                {sections.activity === 'error' ? (
                  <SectionProblem what="Activity" onRetry={() => void loadActivity()} />
                ) : activity.length === 0 && (
                  <p className={`${QUIET} py-2`}>{sections.activity === 'loading' ? 'Loading activity...' : 'No activity yet'}</p>
                )}
                {sections.activity !== 'error' && activity.map((a) => {
                  // The fixed status colours and the highlight: the words say what changed, the dot only groups it.
                  const dotColor = a.field === 'status' ? 'var(--status-progress-fg)'
                    : a.field === 'assignee_id' ? 'var(--primary)'
                    : a.field === 'priority' ? 'var(--status-review-fg)'
                    : a.field === 'comment' ? 'var(--status-done-fg)'
                    : 'var(--outline)';
                  const isDescription = a.field === 'description';
                  // Task 6.2 — inline old → new with strikethrough on the
                  // outgoing value. Description rows get a collapsible
                  // line-level diff rendered below the one-liner summary.
                  const oldLabel = formatActivityValue(a.field, a.old_value, namedIds, labelNames);
                  const newLabel = formatActivityValue(a.field, a.new_value, namedIds, labelNames);
                  const isAgentHandoff = a.action === 'agent_handoff_queued';
                  const isAgentProgress = a.action === 'agent_progress';
                  // A change of many adds or removes one label, and says nothing of the others.
                  const oneLabel = a.action === 'label_added' ? `added the label ${newLabel}` : a.action === 'label_removed' ? `removed the label ${oldLabel}` : null;
                  const summary = oneLabel ?? additionalAssigneeSummary(a.action, a.old_value, a.new_value, namedIds)
                    ?? signOffActivityText(a.action, a.new_value) ?? taskActivitySummary(a.action, a.field);
                  const fieldName = FIELD_NAMES[a.field];
                  const actorName = a.agent_employee_name ?? a.user_name ?? 'Agent employee';
                  return (
                  <div key={a.id} className="flex items-start gap-2.5 text-[13px] leading-5 [overflow-wrap:anywhere]">
                    <span aria-hidden="true" className="mt-[7px] h-1.5 w-1.5 flex-shrink-0 rounded-full" style={{ background: dotColor }} />
                    <div className="min-w-0 flex-1">
                      <span className="font-semibold text-[var(--on-surface)]">
                        {actorName}
                      </span>{' '}
                      {(a.agent_employee_name || a.user_kind === 'agent') && <><AIBadge />{' '}</>}
                      <span className="text-[var(--on-surface-variant)]">
                        {isAgentProgress ? (
                          <>
                            reported {a.old_value?.replaceAll('_', ' ') ?? 'progress'}: {' '}
                            <span className="font-medium text-[var(--on-surface)]">{a.new_value}</span>
                          </>
                        ) : isAgentHandoff ? (
                          <>
                            queued work for{' '}
                            <span className="font-medium text-[var(--on-surface)]">
                              {newLabel}
                            </span>
                          </>
                        ) : (
                          <>{summary ?? (fieldName ? `changed ${fieldName}` : 'updated this task')}</>
                        )}
                        {summary === null && fieldName && !isDescription && !isAgentHandoff && !isAgentProgress && (
                          <>
                            {': '}
                            <span className="text-[var(--outline)] line-through">
                              {oldLabel}
                            </span>
                            {' → '}
                            <span className="font-medium text-[var(--on-surface)]">
                              {newLabel}
                            </span>
                          </>
                        )}
                      </span>
                      {isDescription && (
                        <DescriptionDiff oldValue={a.old_value} newValue={a.new_value} />
                      )}
                      <div className="deft-num text-[12px] leading-4 text-[var(--outline)]">
                        {new Date(a.created_at).toLocaleDateString('en-US', {
                          month: 'short',
                          day: 'numeric',
                          hour: 'numeric',
                          minute: '2-digit',
                        })}
                      </div>
                    </div>
                  </div>
                  );
                })}
              </div>
          )}
          </div>
        </div>
      </PanelFrame>

      {largeFile && (
        <ConfirmDialog
          title="Upload a large file?"
          message={`"${largeFile.name}" is ${(largeFile.size / (1024 * 1024)).toFixed(1)}MB — larger than 10MB. Upload anyway?`}
          confirmLabel="Upload"
          onConfirm={() => uploads.confirmLarge(taskId)}
          onCancel={() => uploads.cancelLarge(taskId)}
        />
      )}
      {fileToRemove?.taskId === taskId && (
        <ConfirmDialog
          title="Remove this file?"
          message={`"${fileToRemove.file.filename}" will be removed from this task. This can't be undone.`}
          confirmLabel="Remove"
          danger
          onConfirm={() => void removeFile(fileToRemove)}
          onCancel={() => setFileToRemove(null)}
        />
      )}
    </>
  );
}

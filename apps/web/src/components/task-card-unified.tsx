'use client';

/**
 * TaskCardUnified
 *
 * One component, six variants — board / list / chat / calendar / dashboard / notification.
 *
 * The default (`board`) retains the full behaviour of the original TaskCard:
 * dnd-kit drag handle, hover menu (duplicate / copy link / delete), selection
 * mode checkbox, labels, subtask progress, blocked pill, priority + estimation
 * header, and the stacked-avatar bottom row.
 *
 * Other variants strip the card back:
 *  - `list`      — compact row: title, status dot, priority, assignee, due date
 *  - `chat`      — inline pill: prefix-N + title + status chip (rendered as a Link)
 *  - `calendar`  — tight card in a date cell: status, title, priority, assignee, and prefix-N where there is room
 *  - `dashboard` — title + due date + assignee (widget list row)
 *  - `notification` — row with title + due date + optional View button
 *
 * Callers that only have a minimal task shape (dashboard API responses, the
 * notification panel) can pass a `UnifiedTask` partial — the component only
 * reads the fields each variant actually needs.
 */

import { useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Copy, GripVertical, Link2, ListChecks, MoreHorizontal, OctagonMinus, Repeat, SmilePlus, Trash2 } from 'lucide-react';
import { statusLabel } from '@/lib/task-status-labels';
import { useToast, withdrawToast } from './toast';
import { deletedProjectText } from '@/lib/deleted-project';
import { pausedResponseMessage } from '@/lib/paused-notice';
import { api } from '@/lib/api';
import { copyOrShow } from '@/lib/copy-text';
import { taskDue, type TaskDue } from '@/lib/task-due';
import { Checkbox } from '@/components/controls/checkbox';
import { FocusFirst } from '@/components/focus-first';
import { AnchoredOverlay, AppMenu } from '@/components/overlay-primitives';
import { PersonAvatar } from '@/components/person-avatar';
import { PriorityTag } from '@/components/priority-tag';
import { RecordKey } from '@/components/record-key';
import { StatusMark } from '@/components/status-mark';
import { TaskLabelChip } from '@/components/task-label-chip';
import { TaskPeople } from '@/components/task-people';
import { SignOffMark } from '@/components/sign-off-mark';
import type { SignOffMark as SignOffState } from '@/lib/task-sign-offs';

// Canonical engineering statuses; kept as a named export so older callers
// still get auto-complete, but skill-driven configs (Sales pipeline etc.)
// can supply arbitrary status IDs — the card accepts any string.
export type UnifiedTaskStatus =
  | 'backlog'
  | 'todo'
  | 'in_progress'
  | 'in_review'
  | 'done'
  | 'cancelled'
  | (string & {});
export type UnifiedTaskPriority = 'p0' | 'p1' | 'p2' | 'p3';

/**
 * Minimal common task shape. Variants read only what they need — board needs
 * everything, dashboard/list need a subset, chat/notification are happy with
 * title + prefix + number + status.
 */
export type UnifiedTask = {
  id: string;
  number: number;
  title: string;
  status: UnifiedTaskStatus;
  priority: UnifiedTaskPriority;
  project_prefix: string;

  // Optional across variants — board uses all, others may skip.
  description?: string | null;
  assignee_id?: string | null;
  assignee_name?: string | null;
  assignee_avatar?: string | null;
  /** The account's kind from the server: an agent is shown as a square, also when it is paused or removed. */
  assignee_kind?: string | null;
  assignee_is_defty?: boolean;
  additional_assignees?: { user_id: string; user_name: string | null; user_avatar: string | null; user_kind?: string | null; user_is_defty?: boolean }[];
  due_date?: string | null;
  start_date?: string | null;
  sort_order?: number;
  source_message_id?: string | null;
  is_deleted?: boolean;
  project_id?: string;
  project_name?: string;
  project_color?: string | null;
  labels?: { id: string; name: string; color: string }[];
  parent_task_id?: string | null;
  subtask_count?: number;
  subtask_done_count?: number;
  estimation?: string | null;
  is_blocked?: boolean;
  blocked_by_label?: string;
  // Task 4.12 — recurrence cadence; when set, board variant renders a
  // small "Recurring" chip.
  recurrence?: 'daily' | 'weekly' | 'biweekly' | 'monthly' | null;
  // Task 6.3 — optional pre-hydrated reaction summary. When supplied
  // (by a caller that batched reactions into the task list) the board
  // variant renders the reaction bar without its own network fetch.
  reactions?: { emoji: string; count: number; mine: boolean }[];
  sign_off?: SignOffState | null;
  created_at?: string;
  updated_at?: string;
};

export type TaskCardVariant = 'board' | 'list' | 'chat' | 'calendar' | 'dashboard' | 'notification';

type CommonProps = {
  task: UnifiedTask;
  projectPrefix?: string;
  onClick?: () => void;
  hidePrefixIds?: boolean;
};

type BoardProps = CommonProps & {
  variant?: 'board';
  isSelected?: boolean;
  isDragOverlay?: boolean;
  onDuplicate?: (taskId: string) => void;
  onDelete?: (taskId: string) => void;
  selectionMode?: boolean;
  isChecked?: boolean;
  onToggleSelect?: (taskId: string) => void;
};

type ListProps = CommonProps & {
  variant: 'list';
  isSelected?: boolean;
  selectionMode?: boolean;
  isChecked?: boolean;
  onToggleSelect?: (taskId: string) => void;
  /** Fields of the task, inside its card under a hairline. */
  children?: ReactNode;
};

type ChatProps = CommonProps & {
  variant: 'chat';
  /** When false, the pill is rendered as a plain span (e.g. inside an existing anchor). */
  asLink?: boolean;
};
// Task 6.6 audit note: the chat variant ships but isn't wired because
// space-chat resolves `PREFIX-N` task mentions via a pure regex replace
// inside the rendered message HTML — there's no task fetch on the chat
// pipeline, so we'd need a new bulk-resolver keyed on prefix+number before
// the chat variant can render. Left as-is to avoid scope creep.

type CalendarProps = CommonProps & {
  variant: 'calendar';
};

type DashboardProps = CommonProps & {
  variant: 'dashboard';
  /** Highlight the card as overdue (dashboard Today list flags overdue items). */
  isOverdue?: boolean;
};

type NotificationProps = CommonProps & {
  variant: 'notification';
  onView?: () => void;
};
// Task 6.6 audit note: the notification variant is defined but not wired
// in notification-panel.tsx. Notification rows carry only title + body +
// link; surfacing the target task as a card would require fetching task
// data per notification (or embedding task fields into the notifications
// payload). Left for a follow-up that can batch-resolve targets.

export type TaskCardUnifiedProps =
  | BoardProps
  | ListProps
  | ChatProps
  | CalendarProps
  | DashboardProps
  | NotificationProps;

// ── Shared formatting helpers ────────────────────────────────────────────────

const OPEN_CARD = { background: 'var(--surface-container)', borderColor: 'var(--ghost-border)' };
const CHOSEN_CARD = { background: 'var(--bg-active)', borderColor: 'var(--primary-container)' };

function DueText({ due }: { due: TaskDue }) {
  return (
    <span
      className={`deft-num inline-flex min-w-0 items-center gap-1 text-[12px] leading-4${due.badge ? ' rounded-[var(--radius-sm)] px-1.5 py-0.5 font-medium' : ''}`}
      style={{ color: due.color, background: due.badgeBg }}
      title={`Due ${due.date}`}
    >
      {due.overdue && <OctagonMinus size={12} aria-hidden="true" className="flex-shrink-0" />}
      <span className="min-w-0 truncate">{due.badge ?? due.text}</span>
    </span>
  );
}

// ── Main component ───────────────────────────────────────────────────────────

export function TaskCardUnified(props: TaskCardUnifiedProps) {
  const variant: TaskCardVariant = (props as { variant?: TaskCardVariant }).variant ?? 'board';
  switch (variant) {
    case 'list':
      return <ListVariant {...(props as ListProps)} />;
    case 'chat':
      return <ChatVariant {...(props as ChatProps)} />;
    case 'calendar':
      return <CalendarVariant {...(props as CalendarProps)} />;
    case 'dashboard':
      return <DashboardVariant {...(props as DashboardProps)} />;
    case 'notification':
      return <NotificationVariant {...(props as NotificationProps)} />;
    case 'board':
    default:
      return <BoardVariant {...(props as BoardProps)} />;
  }
}

// ── Board variant — original TaskCard, full fidelity ────────────────────────

function BoardVariant({
  task,
  projectPrefix,
  onClick,
  hidePrefixIds,
  isSelected,
  isDragOverlay,
  onDuplicate,
  onDelete,
  selectionMode,
  isChecked,
  onToggleSelect,
}: BoardProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLButtonElement>(null);
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: task?.id ?? '', disabled: isDragOverlay || !task });

  if (!task) return null;

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.4 : 1,
  };

  const due = taskDue(task.due_date, task.status);
  const recordKey = `${projectPrefix || task.project_prefix}-${task.number}`;

  const copyLink = () => { void copyOrShow(`${window.location.origin}/tasks?task=${task.project_prefix}-${task.number}`); };

  const handleCardClick = () => {
    if (selectionMode && onToggleSelect) {
      onToggleSelect(task.id);
    } else {
      onClick?.();
    }
  };

  const chosen = (selectionMode && isChecked) || isSelected;
  const subtaskCount = task.subtask_count ?? 0;
  const subtaskDone = task.subtask_done_count ?? 0;
  const labels = task.labels ?? [];
  const hasPeople = Boolean(task.assignee_name) || (task.additional_assignees?.length ?? 0) > 0;

  return (
    <div
      ref={setNodeRef}
      data-task-card={task.id}
      style={{
        ...style,
        ...(chosen ? CHOSEN_CARD : OPEN_CARD),
        boxShadow: isDragOverlay ? 'var(--shadow-pop)' : 'var(--shadow-card)',
      }}
      className="group relative flex cursor-pointer flex-col gap-2 rounded-[var(--radius-xl)] border px-3.5 py-3 hover:!border-[var(--input-border)]"
      onClick={handleCardClick}
    >
      {/* Drag handle: in the card's own left margin, so nothing moves when it shows. */}
      {!selectionMode && (
        <div
          {...attributes}
          {...listeners}
          aria-label="Drag to move task"
          className="absolute left-0 top-3 flex max-md:hidden h-[18px] w-3.5 cursor-grab items-center justify-center rounded-[var(--radius-sm)] text-[var(--outline)] opacity-0 focus-visible:opacity-100 active:cursor-grabbing group-hover:opacity-100"
          onClick={(e) => e.stopPropagation()}
        >
          <GripVertical size={13} aria-hidden="true" />
        </div>
      )}

      {/* Top row: key and actions on the left; estimate and priority on the right. The actions have a place of their own,
          so they cover nothing when they show. On a touch screen they always show, 44px to press. */}
      <div className="flex min-h-[18px] items-center gap-1.5">
        {selectionMode && (
          <span className="-my-2 -ml-1 flex" onClick={(e) => e.stopPropagation()}>
            <Checkbox checked={Boolean(isChecked)} onChange={() => onToggleSelect?.(task.id)} ariaLabel={`Select ${recordKey}`} />
          </span>
        )}
        {!hidePrefixIds && <RecordKey value={recordKey} />}
        <span className="flex" onClick={(e) => e.stopPropagation()}>
          <button
            ref={menuRef}
            type="button"
            aria-label="Task actions"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((open) => !open)}
            className={`-my-1.5 flex h-7 w-7 items-center justify-center rounded-full text-[var(--on-surface-variant)] hover:bg-[var(--surface-container-high)] hover:text-[var(--on-surface)] focus-visible:opacity-100 group-hover:opacity-100 [@media(hover:none)]:-mx-2 [@media(hover:none)]:-mb-2 [@media(hover:none)]:-mt-3 [@media(hover:none)]:h-11 [@media(hover:none)]:w-11 [@media(hover:none)]:opacity-100 ${menuOpen ? 'opacity-100' : 'opacity-0'}`}
          >
            <MoreHorizontal size={15} aria-hidden="true" />
          </button>
          <AppMenu
            open={menuOpen}
            onClose={() => setMenuOpen(false)}
            anchorRef={menuRef}
            width={180}
            ariaLabel="Task actions"
            items={[
              ...(onDuplicate ? [{ label: 'Duplicate', icon: <Copy size={14} />, onSelect: () => onDuplicate(task.id) }] : []),
              { label: 'Copy link', icon: <Link2 size={14} />, onSelect: copyLink },
              { label: 'Delete', icon: <Trash2 size={14} />, danger: true, onSelect: () => onDelete?.(task.id) },
            ]}
          />
        </span>
        <span className="ml-auto flex flex-shrink-0 items-center gap-1.5">
          {task.estimation && (
            <span className="text-[11px] font-medium leading-4 text-[var(--outline)]" title={`Estimate: ${task.estimation.toUpperCase()}`}>
              {task.estimation.toUpperCase()}
            </span>
          )}
          <PriorityTag priority={task.priority} />
        </span>
      </div>

      {/* Title */}
      <button
        type="button"
        className="m-0 block w-full rounded-[var(--radius-sm)] text-left text-[14px] font-semibold leading-5 text-[var(--on-surface)] [overflow-wrap:anywhere]"
        aria-pressed={selectionMode ? Boolean(isChecked) : undefined}
        // While selecting, the box above is the control: the title does the same for the pointer, and never says "Open".
        tabIndex={selectionMode ? -1 : undefined}
        onClick={(e) => { e.stopPropagation(); handleCardClick(); }}
        aria-label={`${selectionMode ? 'Select' : 'Open'} ${recordKey}: ${task.title}`}
      >
        {task.title}
      </button>

      {(labels.length > 0 || task.recurrence) && (
        <div className="flex flex-wrap gap-1">
          {labels.map((label) => <TaskLabelChip key={label.id} name={label.name} color={label.color} />)}
          {task.recurrence && (
            <span className="deft-chip px-2 py-0" title={`Repeats ${task.recurrence}`}>
              <Repeat size={11} aria-hidden="true" />
              Recurring
            </span>
          )}
        </div>
      )}

      {subtaskCount > 0 && (
        <div className="flex items-center gap-1.5 text-[var(--outline)]" title={`${subtaskDone} of ${subtaskCount} subtasks done`}>
          <ListChecks size={13} aria-hidden="true" className="flex-shrink-0" />
          <div className="h-1 flex-1 overflow-hidden rounded-full bg-[var(--surface-container-highest)]">
            <div
              className="h-full rounded-full transition-[width] duration-200"
              style={{ width: `${(subtaskDone / subtaskCount) * 100}%`, background: subtaskDone === subtaskCount ? 'var(--status-done-fg)' : 'var(--primary-container)' }}
            />
          </div>
          <span className="deft-num whitespace-nowrap text-[11px] font-medium leading-4">{subtaskDone}/{subtaskCount}</span>
        </div>
      )}

      {task.is_blocked && (
        <div
          className="flex min-w-0 items-center gap-1 self-start rounded-[var(--radius-sm)] px-1.5 py-0.5 text-[12px] font-medium leading-4"
          style={{ background: 'var(--status-blocked-bg)', color: 'var(--status-blocked-fg)', maxWidth: '100%' }}
          title={task.blocked_by_label || 'Blocked'}
        >
          <OctagonMinus size={12} aria-hidden="true" className="flex-shrink-0" />
          <span className="truncate">{task.blocked_by_label || 'Blocked'}</span>
        </div>
      )}

      <SignOffMark mark={task.sign_off} />

      {/* Bottom row: when it is due, and who is on it. */}
      {(due || hasPeople) && (
        <div className="flex min-h-[22px] items-center justify-between gap-2">
          {due ? <DueText due={due} /> : <span />}
          <TaskPeople task={task} />
        </div>
      )}

      {/* Reactions show only when the caller loaded them with the tasks, so a board never asks per card. */}
      {task.reactions !== undefined && (
        <div onClick={(e) => e.stopPropagation()}>
          <TaskReactionBar taskId={task.id} initialReactions={task.reactions} compact />
        </div>
      )}
    </div>
  );
}

// ── List variant — compact row ──────────────────────────────────────────────

function ListVariant({
  task,
  projectPrefix,
  onClick,
  hidePrefixIds,
  isSelected,
  selectionMode,
  isChecked,
  onToggleSelect,
  children,
}: ListProps) {
  const due = taskDue(task.due_date, task.status);
  const chosen = (selectionMode && isChecked) || isSelected;
  const recordKey = `${projectPrefix || task.project_prefix}-${task.number}`;

  const handleClick = () => {
    if (selectionMode && onToggleSelect) {
      onToggleSelect(task.id);
    } else {
      onClick?.();
    }
  };

  return (
    <div
      className="rounded-[var(--radius-xl)] border"
      style={{ ...(chosen ? CHOSEN_CARD : OPEN_CARD), boxShadow: 'var(--shadow-card)' }}
    >
      <div onClick={handleClick} className="flex cursor-pointer items-start gap-2 px-3.5 py-3">
        {selectionMode && (
          <span className="-m-2 flex flex-shrink-0" onClick={(e) => e.stopPropagation()}>
            <Checkbox checked={Boolean(isChecked)} onChange={() => onToggleSelect?.(task.id)} ariaLabel={`Select ${recordKey}`} />
          </span>
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            {!hidePrefixIds ? <RecordKey value={recordKey} /> : <span />}
            <PriorityTag priority={task.priority} />
          </div>
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); handleClick(); }}
            className="m-0 block w-full rounded-[var(--radius-sm)] text-left text-[14px] font-semibold leading-5 text-[var(--on-surface)] [overflow-wrap:anywhere]"
          >
            {task.title}
          </button>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] leading-4 text-[var(--outline)]">
            <StatusMark status={task.status} size={13} label />
            {due && <DueText due={due} />}
            <SignOffMark mark={task.sign_off} />
            {task.assignee_name && (
              <span className="ml-auto flex min-w-0 items-center gap-1.5">
                <span className="truncate" title={task.assignee_name}>{task.assignee_name}</span>
                <TaskPeople task={task} named />
              </span>
            )}
          </div>
        </div>
      </div>
      {children && <div className="mx-3.5 border-t border-[var(--ghost-border)] pb-3.5 pt-3">{children}</div>}
    </div>
  );
}

// ── Chat variant — inline pill ──────────────────────────────────────────────

function ChatVariant({ task, projectPrefix, onClick, hidePrefixIds, asLink = true }: ChatProps) {
  const href = `/tasks?task=${task.project_prefix}-${task.number}`;
  const prefix = projectPrefix || task.project_prefix;
  const statusText = statusLabel(task.status);

  const body = (
    <>
      {!hidePrefixIds && (
        <RecordKey value={`${prefix}-${task.number}`} />
      )}
      <span className="truncate max-w-[180px]">{task.title}</span>
      <span
        className="flex flex-shrink-0 items-center gap-1 text-[11px] font-medium"
        style={{ color: 'var(--on-surface-variant)' }}
      >
        <StatusMark status={task.status} size={11} decorative />
        {statusText}
      </span>
    </>
  );

  const sharedClass =
    'inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] border px-1.5 py-0.5 text-[12px] font-medium align-baseline no-underline';
  const sharedStyle = { background: 'var(--surface-container)', borderColor: 'var(--ghost-border)', color: 'var(--on-surface)' };

  if (!asLink) {
    return (
      <span className={sharedClass} style={sharedStyle} onClick={onClick}>
        {body}
      </span>
    );
  }

  return (
    <Link
      href={href}
      onClick={onClick}
      className={`${sharedClass} cursor-pointer hover:bg-[var(--bg-hover)]`}
      style={sharedStyle}
    >
      {body}
    </Link>
  );
}

// ── Calendar variant — compact card in a date cell ──────────────────────────

function CalendarVariant({ task, projectPrefix, onClick, hidePrefixIds }: CalendarProps) {
  const recordKey = `${projectPrefix || task.project_prefix}-${task.number}`;

  return (
    // The title keeps its room: the narrower the day, the more of the rest is only read (key, then face, then priority).
    <div className="@container">
      <button
        type="button"
        onClick={onClick}
        title={hidePrefixIds ? task.title : `${recordKey} ${task.title}`}
        className="flex w-full items-center gap-1 rounded-[var(--radius-sm)] border border-[var(--ghost-border)] bg-[var(--surface-container)] px-1 py-0.5 text-left text-[12px] @min-[110px]:gap-1.5 @min-[110px]:px-1.5 leading-4 text-[var(--on-surface)] hover:border-[var(--input-border)]"
      >
        <StatusMark status={task.status} size={12} />
        {!hidePrefixIds && <span className="sr-only flex-shrink-0 @min-[220px]:not-sr-only"><RecordKey value={recordKey} /></span>}
        <span className="min-w-0 flex-1 truncate">{task.title}</span>
        <span className="sr-only flex-shrink-0 @min-[110px]:not-sr-only"><PriorityTag priority={task.priority} /></span>
        <span className="sr-only flex-shrink-0 @min-[140px]:not-sr-only"><LoneFace task={task} /></span>
      </button>
    </div>
  );
}

/** The assignee where no name is written: the face says whose it is. */
function LoneFace({ task }: { task: UnifiedTask }) {
  if (!task.assignee_name) return null;
  return <PersonAvatar name={task.assignee_name} avatarUrl={task.assignee_avatar} kind={task.assignee_kind} isDefty={task.assignee_is_defty} size={18} title={task.assignee_name} ariaLabel={`Assigned to ${task.assignee_name}`} />;
}

// ── Dashboard variant — widget list row ─────────────────────────────────────

function DashboardVariant({ task, projectPrefix, onClick, hidePrefixIds, isOverdue }: DashboardProps) {
  const prefix = projectPrefix || task.project_prefix;
  const due = taskDue(task.due_date, task.status);

  // Rendered as a div rather than a button so callers can wrap in a <Link>
  // (dashboard widgets are routed to the task page).
  return (
    <div
      onClick={onClick}
      className={`-mx-2 flex w-full items-center gap-2 rounded-[var(--radius-md)] px-2 py-1.5 text-left hover:bg-[var(--bg-hover)]${onClick ? ' cursor-pointer' : ''}`}
    >
      {!hidePrefixIds && <RecordKey value={`${prefix}-${task.number}`} />}
      <span className="min-w-0 flex-1 truncate text-[13px] font-medium" style={{ color: isOverdue ? 'var(--status-blocked-fg)' : 'var(--on-surface)' }}>
        {task.title}
      </span>
      <PriorityTag priority={task.priority} />
      <LoneFace task={task} />
      {isOverdue ? (
        <span className="inline-flex flex-shrink-0 items-center gap-1 text-[12px] font-medium" style={{ color: 'var(--status-blocked-fg)' }}>
          <OctagonMinus size={12} aria-hidden="true" />
          overdue
        </span>
      ) : due ? (
        <span className="flex-shrink-0 text-[12px]" style={{ color: due.color }}>{due.text}</span>
      ) : null}
    </div>
  );
}

// ── Notification variant — row with title + due + View button ───────────────

function NotificationVariant({ task, onClick, onView }: NotificationProps) {
  const due = taskDue(task.due_date, task.status);

  return (
    <div className={`flex w-full items-center gap-2${onClick ? ' cursor-pointer' : ''}`} onClick={onClick}>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[13px] leading-[18px] text-[var(--on-surface)]">{task.title}</p>
        {due && <p className="mt-0.5 text-[12px] leading-4" style={{ color: due.color }}>{due.text}</p>}
      </div>
      {onView && (
        <button type="button" onClick={(e) => { e.stopPropagation(); onView(); }} className="deft-btn deft-btn-secondary deft-btn-sm">
          View
        </button>
      )}
    </div>
  );
}

// ── Task 6.3 — Task reactions bar ───────────────────────────────────────────
//
// Emoji reactions. Predefined quick reacts + a `+` picker from a
// small curated set. Renders grouped counts (one chip per emoji) with a
// caller-selected highlight. Fetches its own state from /api/tasks/:id/reactions
// on mount; optimistic toggles on click with rollback on failure.

const QUICK_REACTIONS = ['\uD83D\uDC4D', '\uD83D\uDC40', '\uD83C\uDF89', '\uD83D\uDD25'];
const PICKER_REACTIONS = [
  '\uD83D\uDC4D', '\uD83D\uDC40', '\uD83C\uDF89', '\uD83D\uDD25',
  '\u2764\uFE0F', '\uD83D\uDE2C', '\uD83D\uDE80', '\uD83D\uDC4F',
  '\u2705', '\u274C', '\uD83D\uDCA1', '\uD83D\uDE44',
];

type ReactionSummary = { emoji: string; count: number; mine: boolean };

export function TaskReactionBar({
  taskId,
  compact = false,
  initialReactions,
}: {
  taskId: string;
  compact?: boolean;
  /** When provided, skips the initial network fetch. Pass the same shape
   *  the GET /api/tasks/:id/reactions endpoint returns. */
  initialReactions?: ReactionSummary[];
}) {
  const toast = useToast();
  const [reactions, setReactions] = useState<ReactionSummary[]>(initialReactions ?? []);
  const [loaded, setLoaded] = useState(initialReactions !== undefined);
  const [pickerOpen, setPickerOpen] = useState(false);
  const pickerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (initialReactions !== undefined) return;
    let cancelled = false;
    api.get(`/api/tasks/${taskId}/reactions`).then(async (res) => {
      if (!res.ok) return;
      const data: ReactionSummary[] = await res.json();
      if (!cancelled) {
        setReactions(data);
        setLoaded(true);
      }
    }).catch(() => { if (!cancelled) setLoaded(true); });
    return () => { cancelled = true; };
    // initialReactions is an entry point; fetches only run on first mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskId]);

  const toggle = async (emoji: string) => {
    let said = false;
    const once = `task-reaction:${taskId}:${emoji}`;
    const existing = reactions.find((r) => r.emoji === emoji);
    const mine = existing?.mine ?? false;
    // Optimistic update
    setReactions((prev) => {
      const idx = prev.findIndex((r) => r.emoji === emoji);
      if (idx === -1) return [...prev, { emoji, count: 1, mine: true }];
      const next = [...prev];
      const row = next[idx];
      const updated = { ...row, mine: !mine, count: row.count + (mine ? -1 : 1) };
      if (updated.count <= 0) next.splice(idx, 1);
      else next[idx] = updated;
      return next;
    });
    try {
      const res = mine
        ? await api.delete(`/api/tasks/${taskId}/reactions/${encodeURIComponent(emoji)}`)
        : await api.post(`/api/tasks/${taskId}/reactions`, { emoji });
      if (!res.ok) {
        const notice = await pausedResponseMessage(res) ?? await deletedProjectText(res);
        if (notice) toast({ message: notice, tone: 'error', once });
        said = notice !== null;
        throw new Error('reaction failed');
      }
      withdrawToast(once);
    } catch {
      if (!said) toast({ message: mine ? "Couldn't remove your reaction. Try again." : "Couldn't add your reaction. Try again.", tone: 'error', once });
      // Rollback by re-fetching the canonical list.
      const res = await api.get(`/api/tasks/${taskId}/reactions`).catch(() => null);
      setReactions(res?.ok ? await res.json() : reactions);
    }
  };

  if (!loaded && reactions.length === 0) return null;

  const existingEmojis = new Set(reactions.map((r) => r.emoji));
  const quickExtras = QUICK_REACTIONS.filter((e) => !existingEmojis.has(e));

  return (
    <div className={`flex flex-wrap items-center gap-1 ${compact ? '' : 'mt-2'}`}>
      {reactions.map((r) => (
        <button
          key={r.emoji}
          type="button"
          aria-pressed={r.mine}
          aria-label={`${r.emoji} ${r.count}`}
          onClick={(e) => { e.stopPropagation(); toggle(r.emoji); }}
          className="deft-chip justify-center px-2 py-0"
          title={r.mine ? 'Remove reaction' : 'Add reaction'}
        >
          <span>{r.emoji}</span>
          <span className="deft-num">{r.count}</span>
        </button>
      ))}
      {/* Predefined quick-reacts shown only when not already present */}
      {!compact && quickExtras.map((emoji) => (
        <button
          key={emoji}
          type="button"
          onClick={(e) => { e.stopPropagation(); toggle(emoji); }}
          className="deft-chip justify-center border-transparent bg-transparent px-2 py-0"
          title={`React with ${emoji}`}
        >
          {emoji}
        </button>
      ))}
      <button
        ref={pickerRef}
        type="button"
        onClick={(e) => { e.stopPropagation(); setPickerOpen((v) => !v); }}
        aria-label="Add reaction"
        aria-expanded={pickerOpen}
        className="deft-chip min-h-5 justify-center px-2 py-0"
        title="Add reaction"
      >
        <SmilePlus size={13} aria-hidden="true" />
      </button>
      <AnchoredOverlay open={pickerOpen} onClose={() => setPickerOpen(false)} anchorRef={pickerRef} width={204} align="start" side="top" ariaLabel="Add reaction">
        <div onClick={(e) => e.stopPropagation()}>
          <FocusFirst className="flex flex-wrap gap-1 px-1.5">
            {PICKER_REACTIONS.map((emoji) => (
              <button
                key={emoji}
                type="button"
                aria-label={`React with ${emoji}`}
                onClick={() => { toggle(emoji); setPickerOpen(false); }}
                className="deft-icon-button h-11 w-11 text-[18px]"
              >
                {emoji}
              </button>
            ))}
          </FocusFirst>
        </div>
      </AnchoredOverlay>
    </div>
  );
}

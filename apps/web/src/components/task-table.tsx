'use client';

import React, { useState, useMemo, useEffect, useRef } from 'react';
import { isComposingKey } from '@/lib/composing-key';
import { ChevronDown, ChevronUp, ArrowUpDown, Check, Loader2, Tags, AlertCircle, OctagonMinus, Plus } from 'lucide-react';
import { statusLabel } from '@/lib/task-status-labels';
import { askForAccess } from '@/lib/agent-access';
import { TaskCardUnified } from './task-card-unified';
import type { ResolvedStatus, PriorityVocab } from '@/hooks/use-project-resolved-config';
import { priorityLabel } from '@/hooks/use-project-resolved-config';
import { PersonAvatar } from './person-avatar';
import {
  isTaskTableColumnVisible,
  taskTableColumnConfig,
  TASK_TABLE_COLUMNS,
  type TaskTableColumnId,
  type TaskViewConfigV1,
} from '@/lib/task-view-config';
import { dueDayOffset } from '@/lib/due-date';
import { taskDue } from '@/lib/task-due';
import { Checkbox } from '@/components/controls/checkbox';
import { DateField } from '@/components/controls/date-field';
import { FocusFirst } from '@/components/focus-first';
import { AnchoredOverlay, AppMenu } from '@/components/overlay-primitives';
import { RecordKey } from '@/components/record-key';
import { StatusMark } from '@/components/status-mark';
import { SignOffMark } from '@/components/sign-off-mark';
import type { SignOffMark as SignOffState } from '@/lib/task-sign-offs';
import { chosenNow } from '@/lib/task-saves';
import { PRIORITY_VISUALS, TASK_STATUS_COLUMNS } from '@/lib/task-visuals';
import { compareTaskEstimations, TASK_SIZES } from '@deft/shared/task-sizes';

type Task = {
  id: string;
  number: number;
  title: string;
  description?: string | null;
  // Resolved-config driven; wide string (e.g. 'lead' / 'qualified' for Sales).
  status: string;
  priority: 'p0' | 'p1' | 'p2' | 'p3';
  assignee_id: string | null;
  assignee_name: string | null;
  assignee_avatar: string | null;
  assignee_kind?: string | null;
  assignee_is_defty?: boolean;
  created_by: string;
  creator_name: string | null;
  due_date: string | null;
  start_date: string | null;
  sort_order: number;
  source_message_id: string | null;
  is_deleted: boolean;
  project_id: string;
  project_prefix: string;
  project_name: string;
  project_color: string | null;
  labels: { id: string; name: string; color: string }[];
  parent_task_id: string | null;
  subtask_count: number;
  subtask_done_count: number;
  estimation?: string | null;
  sign_off?: SignOffState | null;
  created_at: string;
  updated_at: string;
};

type Props = {
  tasks: Task[];
  projectPrefix: string;
  onTaskClick: (task: Task) => void;
  onTaskPatch: (taskId: string, patch: TaskPatch) => Promise<boolean>;
  members: { id: string; name: string; avatar_url: string | null; agent_can_invoke?: boolean; agent_ask_for_access?: string | null }[];
  availableLabels: { id: string; name: string; color: string }[];
  selectedTaskId: string | null;
  selectionMode?: boolean;
  selectedTaskIds?: Set<string>;
  onToggleSelect?: (taskId: string) => void;
  /** Resolved project vocabulary drives status, prefix, and priority labels. */
  statuses?: ResolvedStatus[];
  allowedTransitions?: Record<string, string[]> | null;
  hidePrefixIds?: boolean;
  priorityVocab?: PriorityVocab;
  viewConfig: TaskViewConfigV1;
  onViewConfigChange: (config: TaskViewConfigV1) => void;
  /** True when the task was made; a sentence says why it cannot be. */
  onInlineCreate?: (title: string, defaults: TaskPatch) => Promise<boolean | string>;
  pagination?: {
    page: number;
    total: number;
    hasPrevious: boolean;
    hasNext: boolean;
    loading: boolean;
    /** The page that was asked for did not load: the rows and the number stay those of the page that is shown. */
    failed?: boolean;
    onRetry?: () => void;
    onPrevious: () => void;
    onNext: () => void;
  };
};

type TaskPatch = Partial<Pick<Task, 'title' | 'status' | 'priority' | 'assignee_id' | 'due_date' | 'start_date' | 'estimation'>> & {
  label_ids?: string[];
};

type SortField = 'number' | 'title' | 'status' | 'priority' | 'assignee' | 'start_date' | 'due_date' | 'estimation' | 'labels' | 'updated_at';
type SortDir = 'asc' | 'desc';
type GroupField = 'status' | 'priority' | 'assignee' | 'due_date' | 'project' | 'labels';

const DEFAULT_STATUS_OPTIONS = TASK_STATUS_COLUMNS.map((s) => ({ value: s.id, label: s.label }));

const PRIORITY_ORDER = { p0: 0, p1: 1, p2: 2, p3: 3 };
const PAGE_SIZE = 50;
/** How long one click on a title waits for a second. */
const DOUBLE_CLICK_MS = 300;

const CHECK_WIDTH = 44;
const CELL = 'border-b border-[var(--ghost-border)] px-3';
/** An inline field: its edge shows on hover and focus, so a full table stays quiet. */
const FIELD = 'task-table-select min-h-7 rounded-[var(--radius-sm)] border border-transparent bg-transparent px-1 text-[12px] leading-4 hover:border-[var(--input-border)] disabled:opacity-60';

function dateInputValue(value: string | null): string {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10);
}

function sortValue(task: Task, field: SortField): string | number {
  switch (field) {
    case 'number': return task.number;
    case 'title': return task.title;
    case 'status': return task.status;
    case 'priority': return PRIORITY_ORDER[task.priority];
    case 'assignee': return task.assignee_name || '';
    case 'start_date': return task.start_date || '';
    case 'due_date': return task.due_date || '';
    case 'estimation': return task.estimation || '';
    case 'labels': return task.labels.map((label) => label.name).join(',');
    case 'updated_at': return task.updated_at;
  }
}

/** By date, as the server's table: finished work first, then the most pressing. */
const DUE_BUCKETS = ['Earlier', 'Overdue', 'Today', 'Next 7 days', 'Later', 'No due date'];

function dueBucket(value: string | null, status: string): string {
  // A due date is a calendar date, counted from the viewer's local today (lib/due-date.ts).
  const days = dueDayOffset(value);
  if (days === null) return 'No due date';
  // As the server groups them (task-table-sql.ts): a finished or cancelled task is not overdue.
  if (days < 0) return status === 'done' || status === 'cancelled' ? 'Earlier' : 'Overdue';
  if (days === 0) return 'Today';
  if (days <= 7) return 'Next 7 days';
  return 'Later';
}

function taskGroup(task: Task, field: string): string {
  switch (field as GroupField) {
    case 'status': return statusLabel(task.status);
    case 'priority': return task.priority.toUpperCase();
    case 'assignee': return task.assignee_name || 'Unassigned';
    case 'due_date': return dueBucket(task.due_date, task.status);
    case 'project': return task.project_name;
    case 'labels': return task.labels[0]?.name || 'No labels';
    default: return '';
  }
}

/** A column whose width somebody chose is exactly that wide: what does not fit is cut off at its edge. */
const exactWidth = (width: number): React.CSSProperties => ({ width, minWidth: width, maxWidth: width, overflow: 'hidden' });

function OrderedTableCells({
  columns,
  children,
}: {
  columns: ReadonlyArray<{ id: TaskTableColumnId; width: number | string }>;
  children: React.ReactNode;
}) {
  const cells = new Map<TaskTableColumnId, React.ReactElement<{ 'data-column-id'?: TaskTableColumnId; style?: React.CSSProperties }>>();
  React.Children.forEach(children, (child) => {
    if (!React.isValidElement<{ 'data-column-id'?: TaskTableColumnId; style?: React.CSSProperties }>(child)) return;
    const id = child.props['data-column-id'];
    if (id) cells.set(id, child);
  });
  return <>{columns.map((column) => {
    const cell = cells.get(column.id);
    return <React.Fragment key={column.id}>{cell && typeof column.width === 'number' ? React.cloneElement(cell, { style: { ...cell.props.style, ...exactWidth(column.width) } }) : cell}</React.Fragment>;
  })}</>;
}

export function TaskTable({ tasks, projectPrefix, onTaskClick, onTaskPatch, members, availableLabels, selectedTaskId, selectionMode, selectedTaskIds, onToggleSelect, statuses, allowedTransitions, hidePrefixIds, priorityVocab, viewConfig, onViewConfigChange, onInlineCreate, pagination }: Props) {
  const STATUS_OPTIONS = useMemo(() => {
    if (!statuses || statuses.length === 0) return DEFAULT_STATUS_OPTIONS;
    return [...statuses]
      .sort((a, b) => a.order - b.order)
      .map((s) => ({ value: s.id, label: s.label }));
  }, [statuses]);

  const statusOptionsFor = (currentStatus: string) => {
    const allowed = allowedTransitions?.[currentStatus];
    if (!allowed) return STATUS_OPTIONS;
    const visible = new Set([currentStatus, ...allowed]);
    return STATUS_OPTIONS.filter((option) => visible.has(option.value));
  };
  const configuredSorts = viewConfig.sort.filter((clause): clause is typeof clause & { field: SortField } =>
    TASK_TABLE_COLUMNS.some((column) => column.id === clause.field));
  const primarySort = configuredSorts[0] ?? { field: 'number' as SortField, direction: 'desc' as SortDir, nulls: 'last' as const };
  const [inlineDropdown, setInlineDropdown] = useState<{ taskId: string; field: 'status' | 'labels' } | null>(null);
  const menuAnchor = useRef<HTMLElement | null>(null);
  const toggleMenu = (event: React.MouseEvent<HTMLElement>, taskId: string, field: 'status' | 'labels') => {
    event.stopPropagation();
    menuAnchor.current = event.currentTarget;
    setInlineDropdown((open) => (open?.taskId === taskId && open.field === field ? null : { taskId, field }));
  };
  const [editingTitle, setEditingTitle] = useState<{ taskId: string; value: string } | null>(null);
  /** The one click on a title that waits for a second. */
  const titleClick = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(titleClick.current), []);
  const [savingCells, setSavingCells] = useState<Set<string>>(new Set());
  const [savedCells, setSavedCells] = useState<Set<string>>(new Set());
  const [cellErrors, setCellErrors] = useState<Record<string, string>>({});
  const [newTask, setNewTask] = useState<{ key: string; title: string } | null>(null);
  const [creatingKey, setCreatingKey] = useState<string | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [isMobile, setIsMobile] = useState(false);
  // Fix 3: client-side pagination — show 50 rows at a time
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

  useEffect(() => {
    const check = () => setIsMobile(window.innerWidth < 768);
    check();
    window.addEventListener('resize', check);
    return () => window.removeEventListener('resize', check);
  }, []);

  const handleSort = (field: SortField, additive = false) => {
    setVisibleCount(PAGE_SIZE);
    const existing = configuredSorts.find((clause) => clause.field === field);
    const next = { field, direction: existing?.direction === 'asc' ? 'desc' as const : 'asc' as const, nulls: 'last' as const };
    const sort = additive
      ? [...configuredSorts.filter((clause) => clause.field !== field), next].slice(-3)
      : [next];
    onViewConfigChange({
      ...viewConfig,
      sort,
    });
  };

  const sorted = [...tasks].sort((a, b) => {
      const groupField = viewConfig.groupBy?.field;
      if (groupField) {
        const groupComparison = groupField === 'due_date' ? DUE_BUCKETS.indexOf(dueBucket(a.due_date, a.status)) - DUE_BUCKETS.indexOf(dueBucket(b.due_date, b.status))
          : taskGroup(a, groupField).localeCompare(taskGroup(b, groupField));
        if (groupComparison) return viewConfig.groupBy?.direction === 'desc' ? -groupComparison : groupComparison;
      }
      for (const clause of configuredSorts.length ? configuredSorts : [primarySort]) {
        if (clause.field === 'estimation') {
          const cmp = compareTaskEstimations(a.estimation, b.estimation, clause.direction, clause.nulls ?? 'last');
          if (cmp) return cmp;
          continue;
        }
        const left = sortValue(a, clause.field);
        const right = sortValue(b, clause.field);
        const cmp = typeof left === 'number' && typeof right === 'number'
          ? left - right
          : String(left).localeCompare(String(right));
        if (cmp) return clause.direction === 'desc' ? -cmp : cmp;
      }
      return a.id.localeCompare(b.id);
    });

  // Server-backed pages already arrive in cursor order. Re-sorting a page here
  // can move rows across page boundaries and cause skips or duplicates.
  const visibleRows = pagination ? tasks : sorted.slice(0, visibleCount);

  const SortIcon = ({ field }: { field: SortField }) => {
    const index = configuredSorts.findIndex((clause) => clause.field === field);
    if (index < 0) return <ArrowUpDown size={12} aria-hidden="true" className="opacity-0 group-hover/sort:opacity-100 group-focus-visible/sort:opacity-100" />;
    return <span className="flex items-center gap-0.5">{configuredSorts[index]?.direction === 'asc' ? <ChevronUp size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}{configuredSorts.length > 1 && <span>{index + 1}</span>}</span>;
  };

  const columns = TASK_TABLE_COLUMNS
    .filter((column) => isTaskTableColumnVisible(viewConfig, column.id))
    .map((column) => {
      const saved = taskTableColumnConfig(viewConfig, column.id);
      return { ...column, ...saved, width: saved.width ?? column.width };
    })
    .sort((a, b) => a.position - b.position);
  /** The key column is as wide as a six-letter prefix with three digits, unless somebody chose; the title is frozen beside it. */
  const keyWidth = parseInt(String(columns.find((column) => column.id === 'number')!.width), 10);
  // The title takes the room that is left. With a width of its own nothing does, and the table is as wide as its columns.
  const titleIsSet = typeof columns.find((column) => column.id === 'title')!.width === 'number';
  const columnVisible = (id: TaskTableColumnId) => isTaskTableColumnVisible(viewConfig, id);
  const rowPadding = viewConfig.density === 'compact' ? 'py-1.5' : 'py-2.5';

  const save = async (taskId: string, field: string, patch: TaskPatch) => {
    const key = `${taskId}:${field}`;
    if (savingCells.has(key)) return false;
    setSavingCells((current) => new Set(current).add(key));
    setCellErrors((current) => {
      const next = { ...current };
      delete next[key];
      return next;
    });
    try {
      const ok = await onTaskPatch(taskId, patch);
      if (!ok) {
        setCellErrors((current) => ({ ...current, [key]: 'Could not save. Try again.' }));
        return false;
      }
      setSavedCells((current) => new Set(current).add(key));
      window.setTimeout(() => setSavedCells((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      }), 1400);
      return true;
    } catch {
      setCellErrors((current) => ({ ...current, [key]: 'Could not save. Try again.' }));
      return false;
    } finally {
      setSavingCells((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  };

  // Saved in another way than by this box, as by "Try again" in the message: the box has nothing left to say.
  const editedTask = editingTitle ? tasks.find((task) => task.id === editingTitle.taskId) : undefined;
  const titleKey = editingTitle ? `${editingTitle.taskId}:title` : '';
  useEffect(() => {
    if (!editingTitle || !cellErrors[titleKey] || editedTask?.title !== editingTitle.value.trim()) return;
    setEditingTitle(null);
    setCellErrors(({ [titleKey]: _gone, ...rest }) => rest);
  }, [editingTitle, cellErrors, titleKey, editedTask?.title]);

  const cellState = (taskId: string, field: string) => {
    const key = `${taskId}:${field}`;
    if (savingCells.has(key)) return <Loader2 size={12} className="shrink-0 animate-spin" aria-label="Saving" style={{ color: 'var(--outline)' }} />;
    if (cellErrors[key]) return <span title={cellErrors[key]}><AlertCircle size={12} className="shrink-0" aria-label={cellErrors[key]} style={{ color: 'var(--danger)' }} /></span>;
    if (savedCells.has(key)) return <Check size={12} className="shrink-0" aria-label="Saved" style={{ color: 'var(--success)' }} />;
    return null;
  };

  const commitTitle = async (task: Task) => {
    if (editingTitle?.taskId !== task.id) return;
    const title = editingTitle.value.trim();
    if (!title || title === task.title) {
      setEditingTitle(null);
      return;
    }
    if (await save(task.id, 'title', { title })) setEditingTitle(null);
  };

  const inlineCreateRow = (key: string, defaults: TaskPatch = {}) => !onInlineCreate ? null : (
    <tr key={`create:${key}`} className="task-table-create-row">
      <td colSpan={columns.length + (selectionMode ? 1 : 0)} className={`${CELL} py-1.5`}>
        <div className="sticky left-3 z-[2] flex w-[min(720px,calc(100vw-3rem))] max-w-full items-center gap-2">
          {creatingKey === key ? <Loader2 size={14} aria-hidden="true" className="shrink-0 animate-spin text-[var(--primary)]" /> : <Plus size={14} aria-hidden="true" className="shrink-0 text-[var(--outline)]" />}
          <input
          value={newTask?.key === key ? newTask.title : ''}
          disabled={creatingKey !== null}
          onFocus={() => {
            setCreateError(null);
            setNewTask((current) => current?.key === key ? current : { key, title: '' });
          }}
          onChange={(event) => setNewTask({ key, title: event.target.value })}
          onKeyDown={async (event) => {
            if (isComposingKey(event)) return;
            if (event.key === 'Escape') setNewTask(null);
            if (event.key === 'Enter' && newTask?.title.trim()) {
              event.preventDefault();
              setCreatingKey(key);
              setCreateError(null);
              try {
                const made = await onInlineCreate(newTask.title.trim(), defaults);
                if (made === true) setNewTask(null);
                else setCreateError(made || 'Task was not created. Try again.');
              } catch {
                setCreateError('Task was not created. Try again.');
              } finally {
                setCreatingKey(null);
              }
            }
          }}
          placeholder="Add a task"
          aria-label={`Add task${key === 'all' ? '' : ` to ${key}`}`}
          className="min-h-8 min-w-0 flex-1 rounded-[var(--radius-sm)] bg-transparent px-1.5 text-[13px] text-[var(--on-surface)] placeholder:text-[var(--outline)] disabled:opacity-60"
        />
          {newTask?.key === key && newTask.title && <span className="hidden shrink-0 text-[12px] text-[var(--outline)] md:block">Enter to create</span>}
          {createError && newTask?.key === key && <span className="shrink-0 text-[12px] text-[var(--danger)]" role="alert">{createError}</span>}
        </div>
      </td>
    </tr>
  );

  const menuTask = inlineDropdown ? tasks.find((task) => task.id === inlineDropdown.taskId) : undefined;

  const paginationControls = pagination && (pagination.hasPrevious || pagination.hasNext) ? (
    <div className="flex items-center justify-center gap-3 py-3 text-[12px] text-[var(--outline)]">
      <button type="button" disabled={!pagination.hasPrevious || pagination.loading} onClick={pagination.onPrevious} className="deft-btn deft-btn-secondary deft-btn-sm">Previous</button>
      <span className="deft-num">Page {pagination.page} · {pagination.total} tasks</span>
      <button type="button" disabled={!pagination.hasNext || pagination.loading} onClick={pagination.onNext} className="deft-btn deft-btn-secondary deft-btn-sm">Next</button>
      {pagination.failed && (
        <span role="alert" className="flex items-center gap-2 text-[13px] leading-5 text-[var(--on-surface-variant)]">
          That page did not load.
          <button type="button" disabled={pagination.loading} onClick={pagination.onRetry} className="deft-btn deft-btn-secondary deft-btn-sm">Retry</button>
        </span>
      )}
    </div>
  ) : null;

  if (isMobile) {
    return (
      <div className="h-full space-y-2 overflow-auto px-4 py-3.5">
        {sorted.length === 0 && (
          <p className="px-4 py-16 text-center text-[13px] leading-5 text-[var(--outline)]">No tasks match the current filters</p>
        )}
        {visibleRows.map((task) => {
          const isSelected = task.id === selectedTaskId;
          const isChecked = selectionMode && selectedTaskIds?.has(task.id);
          return (
            <TaskCardUnified
              key={task.id}
              variant="list"
              task={task as any}
              projectPrefix={projectPrefix}
              onClick={() => onTaskClick(task)}
              isSelected={isSelected}
              selectionMode={selectionMode}
              isChecked={isChecked}
              onToggleSelect={onToggleSelect}
              hidePrefixIds={hidePrefixIds}
            >
              <div className="grid grid-cols-2 gap-2">
                <label className="min-w-0 space-y-1">
                  <span className="deft-label block">Status</span>
                  <span className="flex items-center gap-1">
                    <select
                      aria-label={`Status for ${task.title}`}
                      value={task.status}
                      disabled={savingCells.has(`${task.id}:status`)}
                      onChange={(event) => void save(task.id, 'status', { status: event.target.value })}
                      className="deft-input task-table-select min-h-11 flex-1 px-2 text-[13px]"
                    >
                      {statusOptionsFor(task.status).map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                    </select>
                    {cellState(task.id, 'status')}
                  </span>
                </label>
                <label className="min-w-0 space-y-1">
                  <span className="deft-label block">Priority</span>
                  <span className="flex items-center gap-1">
                    <select
                      aria-label={`Priority for ${task.title}`}
                      value={task.priority}
                      disabled={savingCells.has(`${task.id}:priority`)}
                      onChange={(event) => void save(task.id, 'priority', { priority: event.target.value as Task['priority'] })}
                      className="deft-input task-table-select min-h-11 flex-1 px-2 text-[13px]"
                    >
                      {(['p0', 'p1', 'p2', 'p3'] as const).map((priority) => <option key={priority} value={priority}>{priorityLabel(priority, priorityVocab)}</option>)}
                    </select>
                    {cellState(task.id, 'priority')}
                  </span>
                </label>
                <label className="col-span-2 min-w-0 space-y-1">
                  <span className="deft-label block">Due date</span>
                  <span className="flex items-center gap-1">
                    <DateField
                      aria-label={`Due date for ${task.title}`}
                      value={dateInputValue(task.due_date)}
                      disabled={savingCells.has(`${task.id}:due_date`)}
                      onCommit={(date) => void save(task.id, 'due_date', { due_date: date })}
                      className="deft-input task-table-select min-h-11 flex-1 px-2 text-[13px]"
                    />
                    {cellState(task.id, 'due_date')}
                  </span>
                </label>
              </div>
            </TaskCardUnified>
          );
        })}
        {paginationControls}
        {!pagination && visibleCount < sorted.length && (
          <div className="flex justify-center py-3">
            <button type="button" onClick={() => setVisibleCount(c => c + PAGE_SIZE)} className="deft-btn deft-btn-secondary">
              Load more ({sorted.length - visibleCount} remaining)
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="task-table-shell h-full overflow-auto bg-[var(--surface)]">
      <table className={`task-table-grid ${titleIsSet ? 'w-max' : 'w-full min-w-[900px]'}`} style={{ borderCollapse: 'separate', borderSpacing: 0 }}>
        <thead>
          <tr>
            {selectionMode && (
              <th
                aria-label="Selected"
                className="sticky left-0 top-0 z-[5] border-b border-[var(--outline-variant)] bg-[var(--surface)]"
                style={{ width: CHECK_WIDTH, minWidth: CHECK_WIDTH, maxWidth: CHECK_WIDTH }}
              />
            )}
            {columns.map((col) => (
              <th
                key={col.id}
                aria-sort={configuredSorts[0]?.field === col.id ? (configuredSorts[0].direction === 'asc' ? 'ascending' : 'descending') : undefined}
                className={`sticky top-0 border-b border-[var(--outline-variant)] bg-[var(--surface)] p-0 text-left ${col.id === 'title' ? 'task-table-frozen-title' : ''}`}
                style={{
                  width: col.width === '1fr' ? undefined : col.width,
                  minWidth: col.id === 'number' ? keyWidth : col.id === 'status' ? 124 : undefined,
                  maxWidth: col.id === 'number' ? keyWidth : undefined,
                  ...(typeof col.width === 'number' ? exactWidth(col.width) : {}),
                  left: col.id === 'number' ? (selectionMode ? CHECK_WIDTH : 0) : col.id === 'title' ? (selectionMode ? CHECK_WIDTH : 0) + keyWidth : undefined,
                  zIndex: col.id === 'number' || col.id === 'title' ? 4 : 2,
                }}
              >
                <button
                  type="button"
                  onClick={(event) => handleSort(col.id, event.shiftKey)}
                  title="Click to sort; Shift-click to add up to three sorts"
                  className="deft-label group/sort flex min-h-9 w-full select-none items-center gap-1 whitespace-nowrap px-3 text-left hover:text-[var(--on-surface)]"
                >
                  {col.label}
                  <SortIcon field={col.id} />
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {visibleRows.map((task) => {
            const priorityStyle = PRIORITY_VISUALS[task.priority];
            const due = taskDue(task.due_date, task.status);
            const recordKey = `${projectPrefix || task.project_prefix}-${task.number}`;
            const isSelected = task.id === selectedTaskId;
            const estimate = task.estimation?.trim() ?? '';
            const size = TASK_SIZES.find((option) => option === estimate.toLowerCase());
            const isChecked = selectionMode && selectedTaskIds?.has(task.id);

            const group = viewConfig.groupBy ? taskGroup(task, viewConfig.groupBy.field) : null;
            const rowIndex = visibleRows.indexOf(task);
            const previous = visibleRows[rowIndex - 1];
            const next = visibleRows[rowIndex + 1];
            const showGroup = group && (!previous || taskGroup(previous, viewConfig.groupBy!.field) !== group);
            const groupEnds = group && (!next || taskGroup(next, viewConfig.groupBy!.field) !== group);
            const inherited: TaskPatch = viewConfig.groupBy?.field === 'status' ? { status: task.status }
              : viewConfig.groupBy?.field === 'priority' ? { priority: task.priority }
              : viewConfig.groupBy?.field === 'assignee' ? { assignee_id: task.assignee_id }
              : {};
            return (
              <React.Fragment key={task.id}>
              {showGroup && (
                <tr>
                  <td colSpan={columns.length + (selectionMode ? 1 : 0)} className={`sticky left-0 bg-[var(--surface-container-low)] py-1.5 text-[12px] font-semibold leading-4 text-[var(--on-surface-variant)] ${CELL}`}>
                    {group}
                  </td>
                </tr>
              )}
              <tr
                tabIndex={0}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && event.target === event.currentTarget) onTaskClick(task);
                  if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && event.target === event.currentTarget) {
                    event.preventDefault();
                    const sibling = event.key === 'ArrowDown' ? event.currentTarget.nextElementSibling : event.currentTarget.previousElementSibling;
                    if (sibling instanceof HTMLElement) sibling.focus();
                  }
                }}
                onClick={() => {
                  if (selectionMode && onToggleSelect) {
                    onToggleSelect(task.id);
                  } else {
                    onTaskClick(task);
                  }
                }}
                className="task-table-row group cursor-pointer focus-visible:outline-offset-[-2px]"
                data-selected={isSelected || isChecked ? 'true' : 'false'}
              >
                {/* Checkbox (selection mode) */}
                {selectionMode && (
                  <td
                    className="sticky left-0 z-[3] border-b border-[var(--ghost-border)] text-center"
                    style={{ width: CHECK_WIDTH, minWidth: CHECK_WIDTH, maxWidth: CHECK_WIDTH, background: 'var(--task-row-bg)' }}
                    onClick={(event) => event.stopPropagation()}
                  >
                    <Checkbox checked={Boolean(isChecked)} onChange={() => onToggleSelect?.(task.id)} ariaLabel={`Select ${task.title}`} />
                  </td>
                )}

                <OrderedTableCells columns={columns}>
                {/* ID */}
                <td
                  data-column-id="number"
                  hidden={!columnVisible('number')}
                  className={`${CELL} ${rowPadding}`}
                  style={{ position: 'sticky', left: selectionMode ? CHECK_WIDTH : 0, zIndex: 2, width: keyWidth, minWidth: keyWidth, maxWidth: keyWidth, background: 'var(--task-row-bg)' }}
                >
                  {!hidePrefixIds && <RecordKey value={recordKey} />}
                </td>

                {/* Title */}
                <td
                  data-column-id="title"
                  hidden={!columnVisible('title')}
                  className={`task-table-frozen-title min-w-[220px] max-w-[560px] ${CELL} ${rowPadding} text-[13px] leading-5 text-[var(--on-surface)]`}
                  style={{ position: 'sticky', left: (selectionMode ? CHECK_WIDTH : 0) + keyWidth, zIndex: 2, background: 'var(--task-row-bg)' }}
                  onClick={(event) => event.stopPropagation()}
                >
                  {editingTitle?.taskId === task.id ? (
                    <div className="flex items-center gap-1.5">
                    <input
                      autoFocus
                      value={editingTitle.value}
                      aria-label={`Title for ${recordKey}`}
                      onChange={(event) => setEditingTitle({ taskId: task.id, value: event.target.value })}
                      onBlur={() => void commitTitle(task)}
                      onKeyDown={async (event) => {
                        if (isComposingKey(event)) return;
                        if (event.key === 'Escape') setEditingTitle(null);
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          event.currentTarget.blur();
                        }
                      }}
                      disabled={savingCells.has(`${task.id}:title`)}
                      className="deft-input min-h-8 px-2 text-[13px]"
                    />
                    {cellState(task.id, 'title')}
                    </div>
                  ) : (
                    <button
                      disabled={savingCells.has(`${task.id}:title`)}
                      type="button"
                      className="min-h-7 w-full truncate rounded-[var(--radius-sm)] px-1 text-left font-medium"
                      onClick={(event) => {
                        window.clearTimeout(titleClick.current);
                        const title = event.currentTarget;
                        // Safari does not focus a button that is clicked, and then nothing says that it is left.
                        title.focus();
                        const edit = () => { if (title.isConnected) setEditingTitle({ taskId: task.id, value: task.title }); };
                        // The keyboard clicks once; the mouse may click again, which opens the task.
                        if (event.detail === 0) edit();
                        else if (event.detail === 1) titleClick.current = window.setTimeout(edit, DOUBLE_CLICK_MS);
                      }}
                      onBlur={() => window.clearTimeout(titleClick.current)}
                      onDoubleClick={() => { window.clearTimeout(titleClick.current); onTaskClick(task); }}
                      title="Edit title; double-click for task details"
                    >
                      <span className="flex min-w-0 items-center gap-1.5"><span className="truncate">{task.title}</span><SignOffMark mark={task.sign_off} iconOnly />{cellState(task.id, 'title')}</span>
                    </button>
                  )}
                </td>

                {/* Status */}
                <td
                  data-column-id="status"
                  hidden={!columnVisible('status')}
                  className={`${CELL} ${rowPadding} min-w-[124px] whitespace-nowrap`}
                >
                  <button
                    type="button"
                    disabled={savingCells.has(`${task.id}:status`)}
                    aria-haspopup="menu"
                    aria-expanded={inlineDropdown?.taskId === task.id && inlineDropdown.field === 'status'}
                    onClick={(event) => toggleMenu(event, task.id, 'status')}
                    className="-mx-1 flex min-h-7 items-center gap-1.5 rounded-[var(--radius-sm)] px-1 text-[13px] text-[var(--on-surface)] hover:bg-[var(--surface-container-high)] disabled:opacity-60"
                  >
                    <StatusMark status={task.status} size={14} decorative />
                    {STATUS_OPTIONS.find((s) => s.value === task.status)?.label ?? statusLabel(task.status)}
                    {cellState(task.id, 'status')}
                  </button>
                </td>

                {/* Priority */}
                <td
                  data-column-id="priority"
                  hidden={!columnVisible('priority')}
                  className={`${CELL} ${rowPadding}`}
                  onClick={(event) => event.stopPropagation()}
                >
                  <div className="flex items-center gap-1.5">
                  <select
                    aria-label={`Priority for ${task.title}`}
                    value={task.priority}
                    disabled={savingCells.has(`${task.id}:priority`)}
                    onChange={(event) => void save(task.id, 'priority', { priority: event.target.value as Task['priority'] })}
                    className="task-table-select min-h-[22px] rounded-[var(--radius-sm)] border-0 px-1 text-[11px] font-semibold"
                    style={{ background: priorityStyle.bg, color: priorityStyle.fg }}
                  >
                    {(['p0', 'p1', 'p2', 'p3'] as const).map((priority) => (
                      <option key={priority} value={priority}>{priorityLabel(priority, priorityVocab)}</option>
                    ))}
                  </select>
                  {cellState(task.id, 'priority')}
                  </div>
                </td>

                {/* Assignee */}
                <td
                  data-column-id="assignee"
                  hidden={!columnVisible('assignee')}
                  className={`${CELL} ${rowPadding}`}
                  onClick={(event) => event.stopPropagation()}
                >
                  <div className="flex items-center gap-1.5">
                    {task.assignee_name && <PersonAvatar name={task.assignee_name} avatarUrl={task.assignee_avatar} kind={task.assignee_kind} isDefty={task.assignee_is_defty} size={22} />}
                    <select
                      aria-label={`Assignee for ${task.title}`}
                      value={task.assignee_id ?? ''}
                      disabled={savingCells.has(`${task.id}:assignee`)}
                      onChange={(event) => void save(task.id, 'assignee', { assignee_id: event.target.value || null })}
                      className={`${FIELD} min-w-0 max-w-[120px] text-[13px]`}
                      style={{ color: task.assignee_name ? 'var(--on-surface)' : 'var(--outline)' }}
                    >
                      <option value="">Unassigned</option>
                      {/* Somebody who can no longer be chosen, such as a paused agent, still has the task. */}
                      {task.assignee_id && !members.some((member) => member.id === task.assignee_id) && (
                        <option value={task.assignee_id} disabled hidden>{task.assignee_name ?? 'Someone who left'}</option>
                      )}
                      {members.map((member) => {
                        const ask = askForAccess(member);
                        return <option key={member.id} value={member.id} disabled={Boolean(ask)}>{ask ? `${member.name} · ${ask}` : member.name}</option>;
                      })}
                    </select>
                    {cellState(task.id, 'assignee')}
                  </div>
                </td>

                {/* Start Date */}
                <td data-column-id="start_date" hidden={!columnVisible('start_date')} className={`${CELL} ${rowPadding}`} onClick={(event) => event.stopPropagation()}>
                  <div className="flex items-center gap-1.5">
                  <DateField
                    aria-label={`Start date for ${task.title}`}
                    value={dateInputValue(task.start_date)}
                    disabled={savingCells.has(`${task.id}:start_date`)}
                    onCommit={(date) => void save(task.id, 'start_date', { start_date: date })}
                    className={`${FIELD} deft-num w-[116px]`}
                    style={{ color: task.start_date ? 'var(--on-surface-variant)' : 'var(--outline)' }}
                  />
                  {cellState(task.id, 'start_date')}
                  </div>
                </td>

                {/* Due Date */}
                <td
                  data-column-id="due_date"
                  hidden={!columnVisible('due_date')}
                  className={`${CELL} ${rowPadding}`}
                  onClick={(event) => event.stopPropagation()}
                >
                  <div className="flex items-center gap-1.5">
                  <DateField
                    aria-label={`Due date for ${task.title}`}
                    value={dateInputValue(task.due_date)}
                    disabled={savingCells.has(`${task.id}:due_date`)}
                    onCommit={(date) => void save(task.id, 'due_date', { due_date: date })}
                    title={due?.badge ?? due?.text}
                    className={`${FIELD} deft-num w-[116px]`}
                    style={{ color: due ? (due.badge ? due.color : 'var(--on-surface-variant)') : 'var(--outline)' }}
                  />
                  {due?.overdue && <span role="img" aria-label="Overdue" title="Overdue" className="flex-shrink-0 text-[var(--status-blocked-fg)]"><OctagonMinus size={14} aria-hidden="true" /></span>}
                  {cellState(task.id, 'due_date')}
                  </div>
                </td>

                {/* Estimate */}
                <td data-column-id="estimation" hidden={!columnVisible('estimation')} className={`${CELL} ${rowPadding}`} onClick={(event) => event.stopPropagation()}>
                  <div className="flex items-center gap-1.5">
                  <select
                    aria-label={`Estimate for ${task.title}`}
                    value={size ?? estimate}
                    disabled={savingCells.has(`${task.id}:estimation`)}
                    onChange={(event) => void save(task.id, 'estimation', { estimation: event.target.value || null })}
                    className={FIELD}
                    style={{ color: task.estimation ? 'var(--on-surface-variant)' : 'var(--outline)' }}
                  >
                    <option value="">None</option>
                    {estimate && !size && <option value={estimate} disabled>{estimate}</option>}
                    {TASK_SIZES.map((option) => <option key={option} value={option}>{option.toUpperCase()}</option>)}
                  </select>
                  {cellState(task.id, 'estimation')}
                  </div>
                </td>

                {/* Labels */}
                <td data-column-id="labels" hidden={!columnVisible('labels')} className={`${CELL} ${rowPadding}`} onClick={(event) => event.stopPropagation()}>
                  <button
                    type="button"
                    aria-label={`Labels for ${task.title}`}
                    aria-haspopup="dialog"
                    aria-expanded={inlineDropdown?.taskId === task.id && inlineDropdown.field === 'labels'}
                    title={task.labels.map((label) => label.name).join(', ') || undefined}
                    onClick={(event) => toggleMenu(event, task.id, 'labels')}
                    className="-mx-1 flex min-h-7 max-w-[180px] items-center gap-1.5 overflow-hidden rounded-[var(--radius-sm)] px-1 text-[12px] hover:bg-[var(--surface-container-high)]"
                    style={{ color: task.labels.length ? 'var(--on-surface-variant)' : 'var(--outline)' }}
                  >
                    {task.labels.length
                      ? task.labels.slice(0, 3).map((label) => <span key={label.id} aria-hidden="true" className="h-2 w-2 flex-shrink-0 rounded-full" style={{ background: label.color }} />)
                      : <Tags size={13} aria-hidden="true" className="flex-shrink-0" />}
                    <span className="truncate">{task.labels.length ? task.labels.map((label) => label.name).join(', ') : 'Add labels'}</span>
                    {cellState(task.id, 'labels')}
                  </button>
                </td>

                {/* Updated */}
                <td
                  data-column-id="updated_at"
                  hidden={!columnVisible('updated_at')}
                  className={`${CELL} ${rowPadding} deft-num text-[12px] text-[var(--outline)]`}
                >
                  <span className="flex items-center gap-1.5">
                    {new Date(task.updated_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
                  </span>
                </td>
                </OrderedTableCells>
              </tr>
              {groupEnds && inlineCreateRow(group, inherited)}
              </React.Fragment>
            );
          })}
          {!viewConfig.groupBy && inlineCreateRow('all')}
        </tbody>
      </table>

      <AppMenu
        open={Boolean(menuTask) && inlineDropdown?.field === 'status'}
        onClose={() => setInlineDropdown(null)}
        anchorRef={menuAnchor}
        width={190}
        ariaLabel="Status"
        items={menuTask ? statusOptionsFor(menuTask.status).map((option) => ({
          label: option.label,
          icon: <StatusMark status={option.value} size={14} decorative />,
          // One chosen a moment ago in the open task may still be on its way: taking it back has to be possible.
          disabled: option.value === (chosenNow(menuTask.id, 'status')?.value ?? menuTask.status),
          onSelect: () => { void save(menuTask.id, 'status', { status: option.value }); },
        })) : []}
      />
      <AnchoredOverlay open={Boolean(menuTask) && inlineDropdown?.field === 'labels'} onClose={() => setInlineDropdown(null)} anchorRef={menuAnchor} width={230} ariaLabel="Labels">
        <FocusFirst>
          {availableLabels.length === 0 && <p className="px-3 py-2 text-[12px] leading-4 text-[var(--outline)]">No labels yet. Create one from a task.</p>}
          {menuTask && availableLabels.map((label) => {
            const checked = menuTask.labels.some((current) => current.id === label.id);
            return (
              <Checkbox
                key={label.id}
                className="deft-menu-item mx-1 !flex w-[calc(100%-0.5rem)] !justify-start px-2 text-[13px]"
                checked={checked}
                disabled={savingCells.has(`${menuTask.id}:labels`)}
                onChange={() => void save(menuTask.id, 'labels', { label_ids: checked ? menuTask.labels.filter((current) => current.id !== label.id).map((current) => current.id) : [...menuTask.labels.map((current) => current.id), label.id] })}
                label={<><span aria-hidden="true" className="h-2 w-2 flex-shrink-0 rounded-full" style={{ background: label.color }} /><span className="min-w-0 truncate">{label.name}</span></>}
              />
            );
          })}
        </FocusFirst>
      </AnchoredOverlay>

      {sorted.length === 0 && (
        <p className="px-4 py-16 text-center text-[13px] leading-5 text-[var(--outline)]">No tasks match the current filters</p>
      )}
      {paginationControls}
      {!pagination && visibleCount < sorted.length && (
        <div className="flex justify-center py-4">
          <button type="button" onClick={() => setVisibleCount(c => c + PAGE_SIZE)} className="deft-btn deft-btn-secondary">
            Load more ({sorted.length - visibleCount} remaining)
          </button>
        </div>
      )}
    </div>
  );
}

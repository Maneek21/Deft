'use client';

import { useCallback, useMemo, useRef, useState, useEffect, useSyncExternalStore, type CSSProperties } from 'react';
import {
  DndContext,
  DragOverlay,
  closestCorners,
  PointerSensor,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragStartEvent,
  type DragEndEvent,
  type DragOverEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { TaskCard } from './task-card';
import { BoardColumn } from './board-column';
import { StatusMark } from './status-mark';
import { pickMobileColumn } from '@/lib/task-board-mobile';
import { boardDrop, createFoldedColumns } from '@/lib/task-board-columns';
import type { ResolvedStatus } from '@/hooks/use-project-resolved-config';
import { byPlace } from '@/lib/task-list-changes';
import { startsTask } from '@/lib/task-status-labels';
import { TASK_STATUS_COLUMNS } from '@/lib/task-visuals';
import { useSlidingIndicator } from '@/lib/motion';

type Task = {
  id: string;
  number: number;
  title: string;
  description?: string | null;
  // Status is now resolved-config driven; keep the string type wide for
  // arbitrary skill-defined IDs (e.g. 'lead' / 'qualified' for Sales).
  status: string;
  priority: 'p0' | 'p1' | 'p2' | 'p3';
  assignee_id: string | null;
  assignee_name: string | null;
  assignee_avatar: string | null;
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
  created_at: string;
  updated_at: string;
};

type Props = {
  tasks: Task[];
  projectPrefix: string;
  onTaskClick: (task: Task) => void;
  /** A drop: the new status, the new place, or both in one change. The place is a number, or the task it goes after. */
  onMove: (taskId: string, to: { status?: string; sort_order?: number; after_task_id?: string }) => void;
  /** Left out where a task cannot be added, and then no column offers it. Done and Cancelled never do. */
  onColumnAdd?: (status: string) => void;
  selectedTaskId: string | null;
  onDuplicate?: (taskId: string) => void;
  onDelete?: (taskId: string) => void;
  selectionMode?: boolean;
  selectedTaskIds?: Set<string>;
  onToggleSelect?: (taskId: string) => void;
  /**
   * Task 4.9 — ordered status vocabulary from the project's resolved skill
   * config. Falls back to the hardcoded engineering set when omitted so
   * callers that haven't been migrated yet keep working.
   */
  statuses?: ResolvedStatus[];
  hidePrefixIds?: boolean;
};

const FALLBACK_COLUMNS: ResolvedStatus[] = TASK_STATUS_COLUMNS;

function browserStorage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

const foldedColumns = createFoldedColumns(browserStorage);

/** How many cards a column draws at first, and adds each time its end comes near: a year of done tasks is thousands. */
const CARDS_AT_ONCE = 50;

/** The end of a column that holds more cards than it draws. It draws the next ones itself before a person gets there. */
function MoreCards({ label, drawn, onMore }: { label: string; drawn: number; onMore: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  const more = useRef(onMore);
  more.current = onMore;
  useEffect(() => {
    if (!button.current) return;
    // The column scrolls, or the page around it: on My Tasks a column is as high as its cards.
    let root = button.current.parentElement;
    while (root && !(root.scrollHeight > root.clientHeight && /auto|scroll/.test(getComputedStyle(root).overflowY))) root = root.parentElement;
    const near = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) more.current(); },
      { root, rootMargin: '600px 0px' });
    near.observe(button.current);
    return () => near.disconnect();
    // Asked again after each step: the end may still be near.
  }, [drawn]);
  return <button ref={button} type="button" onClick={onMore} aria-label={`Show more in ${label}`} className="deft-btn deft-btn-secondary deft-btn-sm flex-shrink-0 self-center">Show more</button>;
}

/** The phone's row of statuses: which column is open on the board below, and a way to each of the others. */
function StatusRow({ columns, open, onOpen }: { columns: { id: string; label: string; count: number }[]; open: string | null; onOpen: (id: string) => void }) {
  const row = useRef<HTMLDivElement>(null);
  const pill = useRef<HTMLSpanElement>(null);
  // The pill slides to the status that opens (motion 170), drawn as the open status draws its own.
  useSlidingIndicator(row, pill, open, (list) => list.querySelector<HTMLElement>('[aria-pressed="true"]'));
  // The open one stays in view; only the row moves, never the page.
  useEffect(() => {
    const button = row.current?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!row.current || !button) return;
    const view = row.current.getBoundingClientRect();
    const box = button.getBoundingClientRect();
    if (box.left < view.left) row.current.scrollLeft -= view.left - box.left + 4;
    else if (box.right > view.right) row.current.scrollLeft += box.right - view.right + 4;
  }, [open]);
  return (
    <div className="flex-shrink-0 px-4 pt-3">
      <div ref={row} role="group" aria-label="Statuses" className="deft-tabs no-scrollbar">
        <span ref={pill} aria-hidden="true" className="deft-tab-indicator" style={{ '--indicator-bg': 'var(--surface-container)', '--indicator-shadow': 'var(--shadow-card)' } as CSSProperties} />
        {columns.map((column) => (
          <button
            key={column.id}
            type="button"
            aria-pressed={column.id === open}
            aria-label={`${column.label}, ${column.count} ${column.count === 1 ? 'task' : 'tasks'}`}
            onClick={() => onOpen(column.id)}
            className={`deft-slim flex min-h-11 flex-shrink-0 items-center gap-1.5 rounded-full px-3 text-[13px] leading-5 ${column.id === open ? 'bg-[var(--surface-container)] font-semibold text-[var(--on-surface)] shadow-[var(--shadow-card)]' : 'font-medium text-[var(--on-surface-variant)]'}`}
          >
            <StatusMark status={column.id} size={14} decorative />
            {column.label}
            <span className="deft-num text-[12px] font-medium text-[var(--outline)]">{column.count}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function TaskBoard({
  tasks,
  projectPrefix,
  onTaskClick,
  onMove,
  onColumnAdd,
  selectedTaskId,
  onDuplicate,
  onDelete,
  selectionMode,
  selectedTaskIds,
  onToggleSelect,
  statuses,
  hidePrefixIds,
}: Props) {
  const COLUMNS = useMemo(() => {
    const source = statuses && statuses.length > 0 ? [...statuses] : FALLBACK_COLUMNS;
    source.sort((a, b) => a.order - b.order);
    return source;
  }, [statuses]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [pendingStatus, setPendingStatus] = useState<Record<string, string>>({});
  const [isMobile, setIsMobile] = useState(false);
  const [drawn, setDrawn] = useState<Record<string, number>>({});
  useEffect(() => setDrawn({}), [projectPrefix]);
  // Each card a person opened or dragged stays drawn, wherever it stands: the focus goes back to it when its task closes,
  // and one that was dropped is not gone from under the pointer.
  const used = useRef(new Set<string>());
  for (const id of [selectedTaskId, activeId]) if (id) used.current.add(id);
  const folded = useSyncExternalStore(foldedColumns.subscribe, foldedColumns.get, foldedColumns.get);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  /** On a phone: the column the status row shows as open, and the one that was asked for by its button. */
  const [openColumn, setOpenColumn] = useState<string | null>(null);
  const askedColumn = useRef<string | null>(null);
  const openedRef = useRef(false);
  const [asked, setAsked] = useState<{ id: string } | null>(null);

  useEffect(() => {
    const check = () => setIsMobile(window.innerWidth < 768);
    check();
    window.addEventListener('resize', check);
    return () => window.removeEventListener('resize', check);
  }, []);

  // Escape puts a dragged card back, and does nothing else: taken before the page sees it.
  useEffect(() => {
    if (!activeId) return;
    const keep = (event: KeyboardEvent) => { if (event.key === 'Escape') event.preventDefault(); };
    window.addEventListener('keydown', keep, true);
    return () => window.removeEventListener('keydown', keep, true);
  }, [activeId]);

  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 5 },
    })
  );

  const columnTasks = useMemo(() => {
    const map: Record<string, Task[]> = {};
    for (const col of COLUMNS) {
      map[col.id] = tasks
        .filter((t) => {
          if (!t) return false;
          // Use pending status override if the task is being dragged between columns
          const effectiveStatus = pendingStatus[t.id] || t.status;
          return effectiveStatus === col.id;
        })
        .sort(byPlace);
    }
    return map;
  }, [COLUMNS, tasks, pendingStatus]);

  const scrollToColumn = useCallback((id: string) => {
    const board = scrollRef.current;
    const column = board?.querySelector<HTMLElement>(`[data-column="${CSS.escape(id)}"]`);
    if (board && column) board.scrollLeft += column.getBoundingClientRect().left - board.getBoundingClientRect().left - 16;
  }, []);

  /**
   * Open is the column that was asked for while it is wholly in view, else the first one that is. A folded column is never
   * open; with all of them folded, none is.
   */
  const readOpenColumn = useCallback(() => {
    const board = scrollRef.current;
    if (!board) return;
    const view = board.getBoundingClientRect();
    const unfolded = [...board.querySelectorAll<HTMLElement>('[data-column]:not([data-folded])')]
      .map((column) => ({ id: column.dataset.column!, box: column.getBoundingClientRect() }));
    const whole = unfolded.filter(({ box }) => box.left >= view.left - 1 && box.right <= view.right + 1).map(({ id }) => id);
    const partly = unfolded.filter(({ box }) => box.left < view.right && box.right > view.left).map(({ id }) => id);
    if (askedColumn.current && whole.includes(askedColumn.current)) { setOpenColumn(askedColumn.current); return; }
    askedColumn.current = null;
    setOpenColumn((now) => whole[0] ?? (now && partly.includes(now) ? now : partly[0] ?? null));
  }, []);

  function openOnPhone(id: string) {
    askedColumn.current = id;
    if (folded.has(id)) foldedColumns.set(id, false);
    setOpenColumn(id);
    setAsked({ id });
  }
  // After the column is drawn: it may have been folded.
  useEffect(() => { if (asked) scrollToColumn(asked.id); }, [asked, scrollToColumn]);
  useEffect(() => { if (isMobile) readOpenColumn(); }, [folded, isMobile, readOpenColumn]);

  // A phone shows two columns at a time, so the board opens on one that has tasks (lib/task-board-mobile.ts), not on an
  // empty one. Once, when the first tasks are in: after that the person's own scrolling stands.
  useEffect(() => {
    const board = scrollRef.current;
    if (!isMobile || openedRef.current || tasks.length === 0 || !board) return;
    openedRef.current = true;
    const unfolded = COLUMNS.map((c) => c.id).filter((id) => !folded.has(id));
    if (unfolded.length === 0) return;
    const id = pickMobileColumn(unfolded, Object.fromEntries(COLUMNS.map((c) => [c.id, columnTasks[c.id]?.length ?? 0])));
    askedColumn.current = id;
    setOpenColumn(id);
    scrollToColumn(id);
  }, [COLUMNS, columnTasks, folded, isMobile, tasks.length, scrollToColumn]);

  // A card goes to the column under the pointer, or the nearest one between two of them, and there beside the nearest
  // card. Measured by corners alone, an empty column and a folded strip lose to a card in the column beside them; that
  // rule is only for a drag without a pointer.
  const collisionDetection: CollisionDetection = (args) => {
    const unfolded = args.droppableContainers.filter((c) => !folded.has(String(c.id)));
    const board = scrollRef.current?.getBoundingClientRect();
    if (!args.pointerCoordinates || !board) return closestCorners({ ...args, droppableContainers: unfolded });
    const { x, y } = args.pointerCoordinates;
    const scroller = scrollRef.current;
    // Hit-test the uncovered board, including gaps between columns. The drag preview
    // is transparent to pointer events so an open task above the board wins.
    if (!scroller?.contains(document.elementFromPoint(x, y))) return [];
    let under: string | undefined;
    let nearest = Infinity;
    for (const { id } of COLUMNS) {
      const box = args.droppableRects.get(id);
      if (!box) continue;
      const left = Math.max(box.left, board.left), right = Math.min(box.right, board.right);
      if (right <= left) continue;
      const distance = Math.max(left - x, x - right, 0);
      if (distance >= nearest) continue;
      const inside = Math.min(right - 0.5, Math.max(left + 0.5, x));
      if (!scroller.contains(document.elementFromPoint(inside, y))) continue;
      nearest = distance;
      under = id;
    }
    if (!under) return [];
    const items = columnTasks[under]!;
    const cards = folded.has(under) ? [] : unfolded.filter((c) => items.some((task) => task.id === c.id));
    return cards.length ? closestCorners({ ...args, droppableContainers: cards }) : [{ id: under }];
  };

  const activeTask = activeId ? tasks.find((t) => t?.id === activeId) : null;

  function findColumn(taskId: string): string | undefined {
    for (const col of COLUMNS) {
      if (columnTasks[col.id]?.some((t) => t.id === taskId)) {
        return col.id;
      }
    }
    return undefined;
  }

  function handleDragStart(event: DragStartEvent) {
    setActiveId(event.active.id as string);
  }

  function handleDragOver(event: DragOverEvent) {
    const { active, over } = event;
    if (!over) return;

    const activeCol = findColumn(active.id as string);
    // Check if dropped over a column directly
    const overCol = COLUMNS.find((c) => c.id === over.id)
      ? (over.id as string)
      : findColumn(over.id as string);

    // Over a folded column the card stays where it is: its strip lights up, and the drop moves it.
    if (activeCol && overCol && activeCol !== overCol && !folded.has(overCol)) {
      // Use local pending state for visual column move during drag (no API call yet)
      setPendingStatus((prev) => ({ ...prev, [active.id as string]: overCol }));
    }
  }

  /** The card is where it was before the drag, until a drop moves it. */
  function clearDrag() {
    setActiveId(null);
    setPendingStatus({});
  }

  function handleDragEnd(event: DragEndEvent) {
    const { active, over } = event;
    const draggedId = active.id as string;
    clearDrag();

    if (!over) return;

    const dragged = tasks.find((t) => t?.id === draggedId);
    const drop = boardDrop({ draggedId, originalStatus: dragged?.status, overId: String(over.id), columns: columnTasks });
    const { status, sortOrder } = drop;
    // The server makes no room for a subtask, which My Tasks shows as a card: it only changes column.
    const afterId = dragged?.parent_task_id ? undefined : drop.afterId;
    if (!status && sortOrder === null && !afterId) return;
    onMove(draggedId, { ...(status ? { status } : {}), ...(sortOrder !== null ? { sort_order: sortOrder } : {}), ...(afterId ? { after_task_id: afterId } : {}) });
  }

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collisionDetection}
      onDragStart={handleDragStart}
      onDragOver={handleDragOver}
      onDragEnd={handleDragEnd}
      onDragCancel={clearDrag}
    >
      <div className="flex h-full flex-col">
        {isMobile && (
          <StatusRow columns={COLUMNS.map((col) => ({ id: col.id, label: col.label, count: columnTasks[col.id]?.length ?? 0 }))} open={openColumn} onOpen={openOnPhone} />
        )}
        <div ref={scrollRef} onScroll={isMobile ? readOpenColumn : undefined} className="flex min-h-0 flex-1 gap-2.5 overflow-x-auto px-4 pb-1 pt-3.5 md:px-6 md:pt-[18px]">
          {COLUMNS.map((col) => {
            const colItems = columnTasks[col.id];
            const limit = drawn[col.id] ?? CARDS_AT_ONCE;
            const shown = colItems.length <= limit ? colItems : colItems.filter((task, place) => place < limit || used.current.has(task.id));
            return (
              <BoardColumn
                key={col.id}
                id={col.id}
                label={col.label}
                count={colItems.length}
                onAdd={onColumnAdd && startsTask(col.id) ? () => onColumnAdd(col.id) : undefined}
                folded={folded.has(col.id)}
                onToggleFold={() => foldedColumns.set(col.id, !folded.has(col.id))}
              >
                <SortableContext
                  items={shown.map((t) => t.id)}
                  strategy={verticalListSortingStrategy}
                >
                  {shown.map((task) => (
                    <TaskCard
                      key={task.id}
                      task={task}
                      projectPrefix={projectPrefix}
                      onClick={() => onTaskClick(task)}
                      isSelected={task.id === selectedTaskId}
                      onDuplicate={onDuplicate}
                      onDelete={onDelete}
                      selectionMode={selectionMode}
                      isChecked={selectedTaskIds?.has(task.id)}
                      onToggleSelect={onToggleSelect}
                      hidePrefixIds={hidePrefixIds}
                    />
                  ))}
                </SortableContext>
                {colItems.length > limit && <MoreCards label={col.label} drawn={limit} onMore={() => setDrawn((before) => ({ ...before, [col.id]: limit + CARDS_AT_ONCE }))} />}
              </BoardColumn>
            );
          })}
        </div>
      </div>

      <DragOverlay style={{ pointerEvents: 'none' }}>
        {activeTask ? (
          <TaskCard
            task={activeTask}
            projectPrefix={projectPrefix}
            onClick={() => {}}
            isDragOverlay
            hidePrefixIds={hidePrefixIds}
          />
        ) : null}
      </DragOverlay>
    </DndContext>
  );
}

'use client';

import { useCallback, useMemo, useRef, useState, useEffect } from 'react';
import {
  DndContext,
  DragOverlay,
  closestCorners,
  pointerWithin,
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
import { pickMobileColumn } from '@/lib/task-board-mobile';
import { boardDrop, readFoldedColumns, setFoldedColumn, writeFoldedColumns } from '@/lib/task-board-columns';
import type { ResolvedStatus } from '@/hooks/use-project-resolved-config';
import { TASK_STATUS_COLUMNS } from '@/lib/task-visuals';

type Task = {
  id: string;
  number: number;
  title: string;
  description: string | null;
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
  onStatusChange: (taskId: string, newStatus: string) => void;
  onReorder: (taskId: string, newSortOrder: number) => void;
  /** Left out where a task cannot be added, and then no column offers it. */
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

export function TaskBoard({
  tasks,
  projectPrefix,
  onTaskClick,
  onStatusChange,
  onReorder,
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
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => readFoldedColumns(browserStorage()));
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const check = () => setIsMobile(window.innerWidth < 768);
    check();
    window.addEventListener('resize', check);
    return () => window.removeEventListener('resize', check);
  }, []);

  function toggleColumn(id: string) {
    // Read again first: My Tasks shows one board per project, and each remembers the same columns.
    const next = setFoldedColumn(readFoldedColumns(browserStorage()), id, !folded.has(id));
    setFolded(next);
    writeFoldedColumns(browserStorage(), next);
  }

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
        .sort((a, b) => a.sort_order - b.sort_order);
    }
    return map;
  }, [tasks, pendingStatus]);

  // A phone shows two columns at a time, so the board opens on one that has tasks (lib/task-board-mobile.ts), not on an
  // empty one. Once, when the first tasks are in: after that the person's own scrolling stands.
  const openedRef = useRef(false);
  useEffect(() => {
    const board = scrollRef.current;
    if (!isMobile || openedRef.current || tasks.length === 0 || !board) return;
    openedRef.current = true;
    const id = pickMobileColumn(COLUMNS.map((c) => c.id), Object.fromEntries(COLUMNS.map((c) => [c.id, columnTasks[c.id]?.length ?? 0])));
    const column = board.querySelector<HTMLElement>(`[data-column="${CSS.escape(id)}"]`);
    if (column) board.scrollLeft += column.getBoundingClientRect().left - board.getBoundingClientRect().left - 16;
  }, [COLUMNS, columnTasks, isMobile, tasks.length]);

  // A folded column is a narrow, tall strip: measured by its corners it always loses to the card beside it, so the
  // pointer being over it is what counts.
  const collisionDetection = useCallback<CollisionDetection>((args) => {
    const strips = pointerWithin(args).filter((hit) => folded.has(String(hit.id)));
    if (strips.length > 0) return strips;
    return closestCorners({ ...args, droppableContainers: args.droppableContainers.filter((c) => !folded.has(String(c.id))) });
  }, [folded]);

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

  function handleDragEnd(event: DragEndEvent) {
    const { active, over } = event;
    const draggedId = active.id as string;

    // Clear drag state in a single update
    setActiveId(null);
    setPendingStatus((prev) => {
      const next = { ...prev };
      delete next[draggedId];
      return next;
    });

    if (!over) return;

    const { status, sortOrder } = boardDrop({
      originalStatus: tasks.find((t) => t?.id === draggedId)?.status,
      overId: String(over.id),
      columns: columnTasks,
    });
    if (status) onStatusChange(draggedId, status);
    if (sortOrder !== null) onReorder(draggedId, sortOrder);
  }

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collisionDetection}
      onDragStart={handleDragStart}
      onDragOver={handleDragOver}
      onDragEnd={handleDragEnd}
    >
      <div ref={scrollRef} className="flex h-full gap-2.5 overflow-x-auto px-4 pb-1 pt-3.5 md:px-6 md:pt-[18px]">
        {COLUMNS.map((col) => {
          const colItems = columnTasks[col.id];
          return (
            <BoardColumn
              key={col.id}
              id={col.id}
              label={col.label}
              count={colItems.length}
              onAdd={onColumnAdd && (() => onColumnAdd(col.id))}
              folded={folded.has(col.id)}
              onToggleFold={() => toggleColumn(col.id)}
            >
              <SortableContext
                items={colItems.map((t) => t.id)}
                strategy={verticalListSortingStrategy}
              >
                {colItems.map((task) => (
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
            </BoardColumn>
          );
        })}
      </div>

      <DragOverlay>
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

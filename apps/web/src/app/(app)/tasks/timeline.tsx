'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  DndContext,
  PointerSensor,
  useDraggable,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import { CalendarDays, ChevronDown, ChevronRight, GripVertical } from 'lucide-react';
import {
  addLocalDays,
  buildTimelineRange,
  parseLocalDate,
  resizeTimelineDates,
  shiftTimelineDates,
  timelineBarGeometry,
  toLocalDateKey,
  type TimelineRangeMode,
} from './timeline-range';
import { EmptyState } from '@/components/empty-state';
import { RecordKey } from '@/components/record-key';
import { StatusMark } from '@/components/status-mark';
import { statusVisual } from '@/lib/task-visuals';

const RANGE_OPTIONS: Array<{ value: TimelineRangeMode; label: string }> = [
  { value: 'fit', label: 'Fit' },
  { value: '4w', label: '4 weeks' },
  { value: '8w', label: '8 weeks' },
];

type TimelineTask = {
  id: string;
  number: number;
  title: string;
  status: string;
  priority: string;
  start_date: string | null;
  due_date: string | null;
  assignee_name: string | null;
  /** Its key begins with this where the tasks are of more than one project. */
  project_prefix?: string;
};

type DatePatch = { start_date?: string | null; due_date?: string | null };

export default function TaskTimeline({
  tasks,
  onTaskClick,
  onTaskPatch,
  projectPrefix,
}: {
  tasks: TimelineTask[];
  onTaskClick: (taskId: string) => void;
  onTaskPatch: (taskId: string, patch: DatePatch) => Promise<boolean>;
  projectPrefix: string;
}) {
  const [mode, setMode] = useState<TimelineRangeMode>('fit');
  const [anchor, setAnchor] = useState(() => new Date());
  const [undatedExpanded, setUndatedExpanded] = useState(false);
  const [isMobile, setIsMobile] = useState(false);
  const [dragError, setDragError] = useState<string | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

  useEffect(() => {
    const check = () => setIsMobile(window.innerWidth < 768);
    check();
    window.addEventListener('resize', check);
    return () => window.removeEventListener('resize', check);
  }, []);

  const datedTasks = useMemo(() => tasks.filter((task) => task.due_date || task.start_date), [tasks]);
  const undatedTasks = useMemo(() => tasks.filter((task) => !task.due_date && !task.start_date), [tasks]);
  const range = useMemo(() => buildTimelineRange(datedTasks, mode, anchor), [datedTasks, mode, anchor]);
  const dayWidth = isMobile ? 28 : 32;
  const railWidth = isMobile ? 156 : 260;
  const canvasWidth = Math.max(isMobile ? 520 : 720, range.totalDays * dayWidth);
  const todayKey = toLocalDateKey(new Date());
  const days = useMemo(
    () => Array.from({ length: range.totalDays }, (_, index) => addLocalDays(range.start, index)),
    [range],
  );

  const handleToday = () => {
    setAnchor(new Date());
    setMode('4w');
  };

  const handleDragEnd = async (event: DragEndEvent) => {
    if (isMobile) return;
    const dayDelta = Math.round(event.delta.x / dayWidth);
    if (!dayDelta) return;
    const activeId = String(event.active.id);
    const [interaction, taskId] = activeId.includes(':') ? activeId.split(':', 2) : ['move', activeId];
    const task = datedTasks.find((candidate) => candidate.id === taskId);
    if (!task) return;
    const shifted = interaction === 'start' || interaction === 'end'
      ? resizeTimelineDates(task, interaction, dayDelta)
      : shiftTimelineDates(task, dayDelta);
    setDragError(null);
    const ok = await onTaskPatch(task.id, {
      start_date: shifted.start_date,
      due_date: shifted.due_date,
    });
    if (!ok) setDragError(`Could not reschedule ${projectPrefix || task.project_prefix}-${task.number}. The previous dates were restored.`);
  };

  return (
    <div className="flex flex-1 min-h-0 flex-col overflow-hidden bg-[var(--surface)]">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--ghost-border)] px-4 py-2.5 md:px-6">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="deft-section-title text-[var(--on-surface)]">Timeline</h2>
            <span className="deft-num text-[12px] text-[var(--outline)]">{datedTasks.length} scheduled</span>
          </div>
          <p className="deft-num text-[12px] leading-4 text-[var(--outline)]">
            {range.start.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} – {range.end.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div role="group" aria-label="Range" className="flex items-center gap-1">
            {RANGE_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                onClick={() => setMode(option.value)}
                aria-pressed={mode === option.value}
                className="deft-pill"
                data-active={mode === option.value}
              >
                {option.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={handleToday}
            className="deft-btn deft-btn-secondary"
          >
            Today
          </button>
        </div>
      </div>

      {dragError && (
        <div role="alert" className="mx-4 mt-3 rounded-[var(--radius-md)] bg-[var(--status-blocked-bg)] px-3 py-2 text-[13px] leading-5 text-[var(--status-blocked-fg)] md:mx-6">
          {dragError}
        </div>
      )}

      <DndContext sensors={sensors} onDragEnd={handleDragEnd}>
        <div className="min-h-0 flex-1 overflow-auto" data-testid="timeline-scroll-region">
          <div style={{ minWidth: railWidth + canvasWidth }}>
            <div className="sticky top-0 z-20 flex h-12 border-b border-[var(--outline-variant)] bg-[var(--surface)]">
              <div
                className="deft-label sticky left-0 z-30 flex flex-shrink-0 items-end border-r border-[var(--ghost-border)] bg-[var(--surface)] px-4 pb-2"
                style={{ width: railWidth }}
              >
                Work
              </div>
              <div className="relative flex-shrink-0" style={{ width: canvasWidth }}>
                {days.map((day, index) => {
                  const isMonthStart = day.getDate() === 1;
                  return (
                    <div
                      key={toLocalDateKey(day)}
                      className="absolute inset-y-0 flex flex-col items-center justify-end pb-1"
                      style={{
                        left: index * dayWidth,
                        width: dayWidth,
                        borderLeft: isMonthStart ? '1px solid var(--outline)' : day.getDay() === 1 ? '1px solid var(--outline-variant)' : 'none',
                      }}
                      title={day.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}
                    >
                      <span className="text-[11px] leading-[14px] text-[var(--outline)]">{day.toLocaleDateString('en-US', { weekday: 'narrow' })}</span>
                      <span className={`deft-num text-[12px] leading-4 ${toLocalDateKey(day) === todayKey ? 'font-semibold text-[var(--primary)]' : isMonthStart ? 'font-semibold text-[var(--on-surface)]' : 'text-[var(--on-surface-variant)]'}`}>{day.getDate()}</span>
                    </div>
                  );
                })}
              </div>
            </div>

            {datedTasks.length === 0 ? (
              <div className="sticky left-0 max-w-[100vw]">
                <EmptyState icon={<CalendarDays size={20} aria-hidden="true" />} title="No scheduled work yet" description="Add a start or due date to place a task on the timeline." />
              </div>
            ) : datedTasks.map((task) => (
              <TimelineRow
                key={task.id}
                task={task}
                range={range}
                days={days}
                railWidth={railWidth}
                canvasWidth={canvasWidth}
                dayWidth={dayWidth}
                todayKey={todayKey}
                projectPrefix={projectPrefix}
                dragDisabled={isMobile}
                onTaskClick={onTaskClick}
              />
            ))}
          </div>
        </div>
      </DndContext>

      {undatedTasks.length > 0 && (
        <div className="flex-shrink-0 border-t border-[var(--ghost-border)] bg-[var(--surface)]">
          <button
            type="button"
            onClick={() => setUndatedExpanded((value) => !value)}
            aria-expanded={undatedExpanded}
            className="flex min-h-11 w-full items-center gap-2 px-4 text-left text-[13px] font-medium text-[var(--on-surface-variant)] hover:bg-[var(--bg-hover)] md:px-6"
          >
            {undatedExpanded ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
            No dates <span className="deft-count">{undatedTasks.length}</span>
          </button>
          {undatedExpanded && (
            <div className="grid max-h-36 grid-cols-1 gap-1 overflow-y-auto px-4 pb-3 md:grid-cols-3">
              {undatedTasks.map((task) => (
                <button
                  type="button"
                  key={task.id}
                  onClick={() => onTaskClick(task.id)}
                  className="flex min-h-9 min-w-0 items-center gap-2 rounded-[var(--radius-md)] px-2 py-1 text-left max-md:min-h-11 [@media(pointer:coarse)]:min-h-11 hover:bg-[var(--bg-hover)]"
                >
                  <StatusMark status={task.status} size={14} />
                  <RecordKey value={`${projectPrefix || task.project_prefix}-${task.number}`} />
                  <span className="truncate text-[13px] text-[var(--on-surface)]" title={task.title}>{task.title}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** What can be pressed in a row: the bar's own height with a pointer, 44px by touch. */
const TOUCH = 'max-md:top-px max-md:h-11 [@media(pointer:coarse)]:top-px [@media(pointer:coarse)]:h-11';

function TimelineRow({
  task,
  range,
  days,
  railWidth,
  canvasWidth,
  dayWidth,
  todayKey,
  projectPrefix,
  dragDisabled,
  onTaskClick,
}: {
  task: TimelineTask;
  range: ReturnType<typeof buildTimelineRange>;
  days: Date[];
  railWidth: number;
  canvasWidth: number;
  dayWidth: number;
  todayKey: string;
  projectPrefix: string;
  dragDisabled: boolean;
  onTaskClick: (taskId: string) => void;
}) {
  const geometry = timelineBarGeometry(task, range);
  const barWidth = Math.max(geometry.width * canvasWidth / 100, 28);
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({ id: task.id, disabled: dragDisabled });
  const { fg, bg, label: statusWord } = statusVisual(task.status);
  const start = parseLocalDate(task.start_date) ?? parseLocalDate(task.due_date);
  const end = parseLocalDate(task.due_date) ?? start;
  // The status is said in words too: the bar shows it by colour, and a short bar has no room for the mark.
  const title = `${projectPrefix || task.project_prefix}-${task.number} ${task.title} · ${statusWord}${start ? ` · ${start.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}` : ''}${end && end.getTime() !== start?.getTime() ? ` – ${end.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}` : ''}`;

  return (
    <div className="flex h-11 border-b border-[var(--ghost-border)] max-md:h-12 [@media(pointer:coarse)]:h-12">
      <button
        type="button"
        onClick={() => onTaskClick(task.id)}
        className="sticky left-0 z-10 flex flex-shrink-0 items-center gap-2 border-r border-[var(--ghost-border)] bg-[var(--surface)] px-4 text-left hover:bg-[var(--surface-container-low)] focus-visible:outline-offset-[-2px]"
        style={{ width: railWidth }}
        title={title}
      >
        <StatusMark status={task.status} size={14} />
        <RecordKey value={`${projectPrefix || task.project_prefix}-${task.number}`} />
        <span className="truncate text-[13px] font-medium text-[var(--on-surface)]">{task.title}</span>
      </button>
      <div className="relative flex-shrink-0" style={{ width: canvasWidth }}>
        {days.map((day, index) => {
          const key = toLocalDateKey(day);
          const isToday = key === todayKey;
          const isMonthStart = day.getDate() === 1;
          const isWeekStart = day.getDay() === 1;
          return (
            <div
              key={key}
              className="absolute inset-y-0"
              style={{
                left: index * dayWidth,
                width: dayWidth,
                background: isToday ? 'var(--bg-active)' : 'transparent',
                borderLeft: isToday ? '1px solid var(--primary-container)' : isMonthStart ? '1px solid var(--outline)' : isWeekStart ? '1px solid var(--ghost-border)' : 'none',
              }}
            />
          );
        })}
        {geometry.visible ? (
          // The bar opens the task, where its dates are changed by keyboard and by touch. Its two ends, beside it and not
          // inside it, are grips for the mouse. By touch the bar is 44px to press.
          <div
            ref={setNodeRef}
            className={`absolute z-10 top-[9px] h-[26px] ${TOUCH}`}
            style={{
              left: geometry.left * canvasWidth / 100,
              width: barWidth,
              transform: transform ? `translate3d(${transform.x}px, 0, 0)` : undefined,
            }}
          >
            <div
              {...attributes}
              {...listeners}
              role="button"
              tabIndex={0}
              onClick={() => { if (!isDragging) onTaskClick(task.id); }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  onTaskClick(task.id);
                }
              }}
              className="flex h-full w-full items-center max-md:min-w-11 [@media(pointer:coarse)]:min-w-11"
              style={{ cursor: dragDisabled ? 'pointer' : isDragging ? 'grabbing' : 'grab' }}
              title={dragDisabled ? title : `${title} · drag to reschedule`}
              aria-label={title}
            >
              <span
                className="flex h-[26px] flex-shrink-0 items-center overflow-hidden rounded-[var(--radius-sm)] px-2 text-left hover:shadow-[var(--shadow-card)]"
                style={{ width: barWidth, background: bg, border: `1px solid ${fg}`, color: fg, boxShadow: isDragging ? 'var(--shadow-pop)' : undefined }}
              >
                {!dragDisabled && <GripVertical size={12} className="mr-1 flex-shrink-0" aria-hidden="true" />}
                {geometry.before && <span className="mr-1" aria-hidden="true">‹</span>}
                {barWidth >= 72 && <StatusMark status={task.status} size={12} decorative className="mr-1" />}
                <span className="truncate text-[12px] font-semibold">{task.title}</span>
                {geometry.after && <span className="ml-1" aria-hidden="true">›</span>}
              </span>
            </div>
            {!dragDisabled && <ResizeHandle taskId={task.id} edge="start" color={fg} />}
            {!dragDisabled && <ResizeHandle taskId={task.id} edge="end" color={fg} />}
          </div>
        ) : (
          <button
            type="button"
            onClick={() => onTaskClick(task.id)}
            className={`absolute top-[10px] z-10 flex h-6 items-center gap-1 whitespace-nowrap rounded-[var(--radius-sm)] px-2 text-[11px] font-semibold ${TOUCH}`}
            style={{
              ...(geometry.before ? { left: 4 } : { right: 4 }),
              color: fg,
              background: bg,
              border: `1px solid ${fg}`,
            }}
            title={title}
            aria-label={`${title} · ${geometry.before ? 'earlier' : 'later'}`}
          >
            <StatusMark status={task.status} size={12} decorative />
            {geometry.before ? '‹ earlier' : 'later ›'}
          </button>
        )}
      </div>
    </div>
  );
}

/** A grip for the mouse only: it does nothing by keyboard, so neither the keyboard nor a screen reader meets it. */
function ResizeHandle({ taskId, edge, color }: { taskId: string; edge: 'start' | 'end'; color: string }) {
  const { listeners, setNodeRef, transform, isDragging } = useDraggable({ id: `${edge}:${taskId}` });
  return (
    <span
      ref={setNodeRef}
      aria-hidden="true"
      data-grip={edge}
      {...listeners}
      className={`absolute inset-y-0 z-20 my-auto h-[26px] w-2 cursor-ew-resize opacity-0 transition-opacity hover:opacity-100 [@media(pointer:coarse)]:hidden ${edge === 'start' ? 'left-0' : 'right-0'}`}
      style={{
        background: color,
        borderRadius: edge === 'start' ? 'var(--radius-sm) 0 0 var(--radius-sm)' : '0 var(--radius-sm) var(--radius-sm) 0',
        opacity: isDragging ? 1 : undefined,
        transform: transform ? `translate3d(${transform.x}px, 0, 0)` : undefined,
      }}
      title={`Drag to change ${edge === 'start' ? 'start' : 'due'} date`}
    />
  );
}

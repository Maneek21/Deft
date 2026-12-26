'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  DndContext,
  PointerSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight, Plus, X } from 'lucide-react';
import { EmptyState } from './empty-state';
import { AppDialog } from './overlay-primitives';
import { RecordKey } from './record-key';
import { PriorityTag } from './priority-tag';
import { TaskCardUnified } from './task-card-unified';
import { DAY_MIN_HEIGHT, buildMonthCells, isInCursorMonth, parseLocalISO, startOfLocalMonth, tasksShownOnDay, toLocalISO } from './task-calendar-helpers';
import { StatusMark } from '@/components/status-mark';

type CalendarTask = {
  id: string;
  number: number;
  title: string;
  status: string;
  priority: 'p0' | 'p1' | 'p2' | 'p3';
  due_date: string | null;
  project_prefix: string;
  assignee_name: string | null;
  assignee_avatar?: string | null;
};

type Props<T extends CalendarTask> = {
  tasks: T[];
  projectPrefix: string;
  hidePrefixIds?: boolean;
  onTaskClick: (task: T) => void;
  onAddOnDate?: (isoDate: string) => void;
  onTaskReschedule?: (taskId: string, dueDate: string) => Promise<boolean>;
};

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function TaskCalendarView<T extends CalendarTask>({ tasks, projectPrefix, hidePrefixIds, onTaskClick, onAddOnDate, onTaskReschedule }: Props<T>) {
  const [cursor, setCursor] = useState(() => startOfLocalMonth(new Date()));
  const [isMobile, setIsMobile] = useState(false);
  const [expandedDate, setExpandedDate] = useState<string | null>(null);
  const [undatedExpanded, setUndatedExpanded] = useState(false);
  const [rescheduleError, setRescheduleError] = useState<string | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

  useEffect(() => {
    const check = () => setIsMobile(window.innerWidth < 768);
    check();
    window.addEventListener('resize', check);
    return () => window.removeEventListener('resize', check);
  }, []);

  const days = useMemo(() => buildMonthCells(cursor), [cursor]);
  const weeks = days.length / 7;
  // The month's height decides how many tasks a day can show.
  const monthRef = useRef<HTMLDivElement>(null);
  const [monthHeight, setMonthHeight] = useState(0);
  useEffect(() => {
    const month = monthRef.current;
    if (!month) return;
    const measure = () => setMonthHeight(month.clientHeight);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const resized = new ResizeObserver(measure);
    resized.observe(month);
    return () => resized.disconnect();
  }, [isMobile]);
  const monthLabel = cursor.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  const today = toLocalISO(new Date());
  const undatedTasks = useMemo(() => tasks.filter((task) => !task.due_date), [tasks]);
  const tasksByDate = useMemo(() => {
    const map = new Map<string, T[]>();
    for (const task of tasks) {
      const date = parseLocalISO(task.due_date);
      if (!date) continue;
      const iso = toLocalISO(date);
      const bucket = map.get(iso) ?? [];
      bucket.push(task);
      map.set(iso, bucket);
    }
    for (const bucket of map.values()) bucket.sort((left, right) => left.number - right.number);
    return map;
  }, [tasks]);

  const agendaDates = useMemo(() => {
    const values = [...tasksByDate.keys()].filter((iso) => isInCursorMonth(iso, cursor));
    if (isInCursorMonth(today, cursor) && !values.includes(today)) values.push(today);
    return values.sort();
  }, [tasksByDate, cursor, today]);

  const changeMonth = (delta: number) => setCursor((current) => new Date(current.getFullYear(), current.getMonth() + delta, 1));
  const expandedTasks = expandedDate ? tasksByDate.get(expandedDate) ?? [] : [];

  const handleDragEnd = async (event: DragEndEvent) => {
    if (isMobile || !event.over || !onTaskReschedule) return;
    const taskId = String(event.active.id);
    const dueDate = String(event.over.id);
    const task = tasks.find((candidate) => candidate.id === taskId);
    if (!task || task.due_date?.slice(0, 10) === dueDate) return;
    setRescheduleError(null);
    const ok = await onTaskReschedule(taskId, dueDate);
    if (!ok) setRescheduleError(`${projectPrefix || task.project_prefix}-${task.number} could not be rescheduled. Its previous date was restored.`);
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--surface)]">
      <CalendarToolbar monthLabel={monthLabel} onPrevious={() => changeMonth(-1)} onToday={() => setCursor(startOfLocalMonth(new Date()))} onNext={() => changeMonth(1)} />

      {rescheduleError && (
        <div role="alert" className="mx-4 mt-3 rounded-[var(--radius-md)] bg-[var(--status-blocked-bg)] px-3 py-2 text-[13px] leading-5 text-[var(--status-blocked-fg)] md:mx-6">
          {rescheduleError}
        </div>
      )}

      {isMobile ? (
        <MobileAgenda
          dates={agendaDates}
          tasksByDate={tasksByDate}
          today={today}
          projectPrefix={projectPrefix}
          hidePrefixIds={hidePrefixIds}
          onTaskClick={onTaskClick}
          onAddOnDate={onAddOnDate}
        />
      ) : (
        <DndContext sensors={sensors} onDragEnd={handleDragEnd}>
          <div className="deft-label grid flex-shrink-0 grid-cols-7 border-b border-[var(--outline-variant)]">
            {WEEKDAYS.map((weekday) => <div key={weekday} className="px-2.5 py-2">{weekday}</div>)}
          </div>
          <div ref={monthRef} className="grid min-h-0 flex-1 grid-cols-7 overflow-y-auto" style={{ gridTemplateRows: `repeat(${weeks}, minmax(${DAY_MIN_HEIGHT}px, 1fr))` }}>
            {days.map((cell, index) => {
              if (!cell.date || !cell.iso) return <div key={`blank-${index}`} className="border-b border-r border-[var(--ghost-border)] bg-[var(--surface-container-low)]" />;
              const cellTasks = tasksByDate.get(cell.iso) ?? [];
              const shown = tasksShownOnDay(cellTasks.length, monthHeight, weeks);
              return (
                <DroppableDay key={cell.iso} dateKey={cell.iso} isToday={cell.iso === today}>
                  <div className="group flex h-full min-h-[100px] flex-col gap-1 p-1.5">
                    <div className="flex items-center justify-between">
                      <span className="deft-num flex h-6 min-w-6 items-center justify-center rounded-full px-1.5 text-[12px] font-semibold" style={{ color: cell.iso === today ? 'var(--on-primary-container)' : 'var(--on-surface-variant)', background: cell.iso === today ? 'var(--accent-fill)' : 'transparent' }}>
                        {cell.date.getDate()}
                      </span>
                      {onAddOnDate && (
                        <button type="button" onClick={() => onAddOnDate(cell.iso!)} className="flex h-7 w-7 items-center justify-center rounded-[var(--radius-sm)] text-[var(--on-surface-variant)] opacity-0 transition-opacity hover:bg-[var(--bg-hover)] group-hover:opacity-100 focus:opacity-100 [@media(hover:none)]:opacity-100" aria-label={`Add task on ${cell.iso}`}>
                          <Plus size={14} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                    <div className="flex min-h-0 flex-col gap-1 overflow-hidden">
                      {cellTasks.slice(0, shown).map((task) => (
                        <DraggableTask key={task.id} taskId={task.id}>
                          <TaskCardUnified variant="calendar" task={task as any} projectPrefix={projectPrefix} onClick={() => onTaskClick(task)} hidePrefixIds={hidePrefixIds} />
                        </DraggableTask>
                      ))}
                    </div>
                    {cellTasks.length > shown && (
                      <button type="button" onClick={() => setExpandedDate(cell.iso)} className="w-fit flex-shrink-0 rounded-[var(--radius-sm)] px-1.5 py-0.5 text-[12px] font-medium leading-4 text-[var(--primary)] hover:bg-[var(--bg-hover)]" aria-label={`Show all ${cellTasks.length} tasks on ${cell.iso}`}>
                        +{cellTasks.length - shown} more
                      </button>
                    )}
                  </div>
                </DroppableDay>
              );
            })}
          </div>
        </DndContext>
      )}

      {undatedTasks.length > 0 && (
        <div className="flex-shrink-0 border-t border-[var(--ghost-border)] bg-[var(--surface)]">
          <button type="button" onClick={() => setUndatedExpanded((value) => !value)} aria-expanded={undatedExpanded} className="flex min-h-11 w-full items-center gap-2 px-4 text-left text-[13px] font-medium text-[var(--on-surface-variant)] hover:bg-[var(--bg-hover)] md:px-6">
            {undatedExpanded ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
            No due date <span className="deft-count">{undatedTasks.length}</span>
          </button>
          {undatedExpanded && (
            <div className="grid max-h-36 grid-cols-1 gap-1 overflow-y-auto px-4 pb-3 md:grid-cols-3">
              {undatedTasks.map((task) => <AgendaTaskRow key={task.id} task={task} projectPrefix={projectPrefix} hidePrefixIds={hidePrefixIds} onClick={() => onTaskClick(task)} />)}
            </div>
          )}
        </div>
      )}

      {expandedDate && (
        <DayDialog date={expandedDate} tasks={expandedTasks} projectPrefix={projectPrefix} hidePrefixIds={hidePrefixIds} onClose={() => setExpandedDate(null)} onTaskClick={(task) => { setExpandedDate(null); onTaskClick(task); }} onAddOnDate={onAddOnDate} />
      )}
    </div>
  );
}

function CalendarToolbar({ monthLabel, onPrevious, onToday, onNext }: { monthLabel: string; onPrevious: () => void; onToday: () => void; onNext: () => void }) {
  return (
    <div className="sticky top-0 z-20 flex flex-shrink-0 items-center justify-between gap-3 border-b border-[var(--ghost-border)] bg-[var(--surface)] px-4 py-2.5 md:px-6">
      <h2 className="deft-section-title min-w-0 truncate text-[var(--on-surface)]">{monthLabel}</h2>
      <div className="flex items-center gap-1">
        <button type="button" onClick={onPrevious} className="deft-icon-button" aria-label="Previous month"><ChevronLeft size={16} aria-hidden="true" /></button>
        <button type="button" onClick={onToday} className="deft-btn deft-btn-secondary">Today</button>
        <button type="button" onClick={onNext} className="deft-icon-button" aria-label="Next month"><ChevronRight size={16} aria-hidden="true" /></button>
      </div>
    </div>
  );
}

function DroppableDay({ dateKey, isToday, children }: { dateKey: string; isToday: boolean; children: React.ReactNode }) {
  const { setNodeRef, isOver } = useDroppable({ id: dateKey });
  return (
    <div ref={setNodeRef} className="min-w-0 border-b border-r border-[var(--ghost-border)]" style={{ background: isOver ? 'var(--bg-active)' : isToday ? 'var(--surface-container)' : 'var(--surface)', outline: isOver ? '2px solid var(--primary-container)' : 'none', outlineOffset: '-2px' }}>
      {children}
    </div>
  );
}

function DraggableTask({ taskId, children }: { taskId: string; children: React.ReactNode }) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id: taskId });
  return <div ref={setNodeRef} {...attributes} {...listeners} style={{ opacity: isDragging ? 0.45 : 1, cursor: isDragging ? 'grabbing' : 'grab' }}>{children}</div>;
}

function MobileAgenda<T extends CalendarTask>({ dates, tasksByDate, today, projectPrefix, hidePrefixIds, onTaskClick, onAddOnDate }: { dates: string[]; tasksByDate: Map<string, T[]>; today: string; projectPrefix: string; hidePrefixIds?: boolean; onTaskClick: (task: T) => void; onAddOnDate?: (iso: string) => void }) {
  if (dates.length === 0) return <CalendarEmpty />;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-5" data-testid="task-calendar-agenda">
      {dates.map((iso) => {
        const date = parseLocalISO(iso)!;
        const dayTasks = tasksByDate.get(iso) ?? [];
        const isToday = iso === today;
        return (
          <section key={iso} className="border-b border-[var(--ghost-border)] py-3">
            <div className="mb-2 flex items-center justify-between gap-3">
              <div className="flex items-baseline gap-2">
                <h3 className={`text-[13px] font-semibold leading-5 ${isToday ? 'text-[var(--primary)]' : 'text-[var(--on-surface)]'}`}>{isToday ? 'Today' : date.toLocaleDateString('en-US', { weekday: 'short' })}</h3>
                <span className="deft-num text-[12px] text-[var(--outline)]">{date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</span>
              </div>
              {onAddOnDate && <button type="button" onClick={() => onAddOnDate(iso)} className="deft-icon-button" aria-label={`Add task on ${iso}`}><Plus size={16} aria-hidden="true" /></button>}
            </div>
            {dayTasks.length ? <div className="flex flex-col gap-1">{dayTasks.map((task) => <AgendaTaskRow key={task.id} task={task} projectPrefix={projectPrefix} hidePrefixIds={hidePrefixIds} onClick={() => onTaskClick(task)} />)}</div> : <p className="py-2 text-[13px] text-[var(--outline)]">Nothing due today.</p>}
          </section>
        );
      })}
    </div>
  );
}

function AgendaTaskRow<T extends CalendarTask>({ task, projectPrefix, hidePrefixIds, onClick }: { task: T; projectPrefix: string; hidePrefixIds?: boolean; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="flex min-h-11 w-full items-center gap-3 rounded-[var(--radius-md)] px-2 py-2 text-left hover:bg-[var(--bg-hover)]">
      <StatusMark status={task.status} size={14} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[14px] font-medium leading-5 text-[var(--on-surface)]">{task.title}</span>
        <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[12px] leading-4 text-[var(--outline)]">{!hidePrefixIds && <RecordKey value={`${projectPrefix || task.project_prefix}-${task.number}`} />}<span className="truncate">{task.assignee_name || 'Unassigned'}</span></span>
      </span>
      <PriorityTag priority={task.priority} />
    </button>
  );
}

function DayDialog<T extends CalendarTask>({ date, tasks, projectPrefix, hidePrefixIds, onClose, onTaskClick, onAddOnDate }: { date: string; tasks: T[]; projectPrefix: string; hidePrefixIds?: boolean; onClose: () => void; onTaskClick: (task: T) => void; onAddOnDate?: (iso: string) => void }) {
  const parsed = parseLocalISO(date)!;
  return (
    <AppDialog
      onClose={onClose}
      title={parsed.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })}
      description={`${tasks.length} tasks due`}
      width={448}
      headerActions={<button type="button" onClick={onClose} className="deft-icon-button" aria-label="Close day tasks"><X size={16} aria-hidden="true" /></button>}
      footer={onAddOnDate && <button type="button" onClick={() => { onClose(); onAddOnDate(date); }} className="deft-btn deft-btn-primary w-full"><Plus size={14} aria-hidden="true" /> Add task</button>}
    >
      <div className="-mx-2">{tasks.map((task) => <AgendaTaskRow key={task.id} task={task} projectPrefix={projectPrefix} hidePrefixIds={hidePrefixIds} onClick={() => onTaskClick(task)} />)}</div>
    </AppDialog>
  );
}

function CalendarEmpty() {
  return <EmptyState icon={<CalendarDays size={20} aria-hidden="true" />} title="Nothing due this month" description="Choose a date to add the first scheduled task." />;
}

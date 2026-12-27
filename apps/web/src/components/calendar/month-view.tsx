'use client';

import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { CalBrief, CalEvent, CalTask, DayBucket, toDateKey, buildMonthGrid, CAL_DAYS, ITEM_COLORS, ITEM_TINTS, getEventTint, eventDayKey, isAllDayEvent, briefFor, daySummary, type ItemTint } from '@/lib/calendar';
import { eventKey } from '@/lib/event-repeat';
import { CalendarItem } from './calendar-item';
import { TaskCardUnified } from '@/components/task-card-unified';
import { dateKeyInUserTimezone, formatEventTime } from '@/lib/time';
import { onItsWay } from '@/lib/task-saves';
import {
  DndContext, DragOverlay, PointerSensor, useSensor, useSensors,
  useDroppable, useDraggable,
  type DragStartEvent, type DragEndEvent,
} from '@dnd-kit/core';

const MAX_ITEMS = 3;

export function MonthView({
  anchor, buckets, selectedDay, onSelectDay, onDrillDown,
  briefs, onTaskReschedule, onEventClick,
}: {
  anchor: Date;
  buckets: Map<string, DayBucket>;
  selectedDay: string | null;
  onSelectDay: (dateKey: string) => void;
  onDrillDown: (dateKey: string) => void;
  briefs?: Map<string, CalBrief>;
  onTaskReschedule?: (taskId: string, newDateKey: string) => void;
  onEventClick?: (event: CalEvent) => void;
}) {
  const grid = buildMonthGrid(anchor);
  const today = dateKeyInUserTimezone(new Date());
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);

  // The list of the day opens beside the month on the first press, and the days move under the pointer: the second
  // press of a double one counts for the day of the first, whatever is there by then, be it another day or the list.
  const pressedDay = useRef<string | null>(null);
  useEffect(() => {
    const press = (event: MouseEvent) => {
      if (event.detail > 1 && pressedDay.current) {
        event.preventDefault();
        event.stopPropagation();
      } else pressedDay.current = null;
    };
    const doublePress = () => {
      const day = pressedDay.current;
      pressedDay.current = null;
      if (day) onDrillDown(day);
    };
    window.addEventListener('click', press, true);
    window.addEventListener('dblclick', doublePress, true);
    return () => {
      window.removeEventListener('click', press, true);
      window.removeEventListener('dblclick', doublePress, true);
    };
  }, [onDrillDown]);

  // DnD setup
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } })
  );

  const handleDragStart = (event: DragStartEvent) => {
    setActiveTaskId(event.active.id as string);
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    setActiveTaskId(null);
    if (over && onTaskReschedule) {
      const taskId = active.id as string;
      const targetDateKey = over.id as string;
      // Find which day the task is currently on
      const currentDay = findTaskDay(taskId, buckets);
      // Put back where it still shows while a move is on its way: that is the last choice.
      if (currentDay && (currentDay !== targetDateKey || onItsWay(taskId, 'due_date'))) {
        onTaskReschedule(taskId, targetDateKey);
      }
    }
  };

  // Find active task for drag overlay
  const activeTask = activeTaskId ? findTask(activeTaskId, buckets) : null;

  return (
    <DndContext sensors={sensors} onDragStart={handleDragStart} onDragEnd={handleDragEnd}>
      <div className="flex flex-col flex-1 min-h-0">
        {/* Day-of-week header */}
        <div className="grid grid-cols-7" style={{ borderBottom: '1px solid var(--ghost-border)' }}>
          {CAL_DAYS.map((d, i) => (
            <div key={i} className="deft-label py-2 text-center">
              {d}
            </div>
          ))}
        </div>

        {/* Grid */}
        <div className="grid grid-cols-7 flex-1 min-h-0"
          style={{ gridTemplateRows: 'repeat(6, minmax(0, 1fr))' }}>
          {grid.map((date, i) => {
            const key = toDateKey(date);
            const inMonth = date.getMonth() === anchor.getMonth();
            const isToday = key === today;
            const isSelected = key === selectedDay;
            const bucket = buckets.get(key);
            const items = getItems(key, bucket, briefs);
            const overflow = items.length > MAX_ITEMS ? items.length - MAX_ITEMS : 0;
            const dots = daySummary(bucket);

            return (
              <DroppableDay key={i} dateKey={key}
                inMonth={inMonth} isToday={isToday} isSelected={isSelected}
                lastColumn={i % 7 === 6} lastRow={i >= grid.length - 7}
                onClick={() => {
                  pressedDay.current = key;
                  onSelectDay(isSelected ? '' : key);
                }}>
                {/* Date number */}
                {/* Today's cell keeps room under its disc for the ring it gets when chosen, so the ring clears the first item. */}
                <div className={`flex items-center justify-between ${isToday ? 'mb-1.5' : 'mb-0.5'}`}>
                  <span
                    data-today={isToday ? 'true' : undefined}
                    // Today keeps its disc either way, so choosing today adds a ring all round it (globals.css).
                    data-today-chosen={isToday && isSelected ? 'true' : undefined}
                    className={`deft-num flex h-6 w-6 items-center justify-center rounded-full text-[12px] ${isToday ? 'font-bold forced-colors:outline forced-colors:outline-2' : isSelected ? 'font-semibold' : 'font-medium'}`}
                    style={{
                      color: isToday ? 'var(--on-primary-container)' : inMonth ? 'var(--on-surface)' : 'var(--outline)',
                      background: isToday ? 'var(--accent-fill)' : 'transparent',
                      boxShadow: isToday ? 'inset 0 0 0 1px var(--accent-fill-line)' : undefined,
                    }}
                  >
                    {date.getDate()}
                  </span>
                  {isToday && <span className="sr-only">Today</span>}
                  {/* Mobile dots */}
                  {dots && (
                    <div role="img" aria-label={dots} className="flex gap-px md:hidden">
                      {bucket?.events.length ? <div className="w-[5px] h-[5px] rounded-full" style={{ background: ITEM_COLORS.event }} /> : null}
                      {bucket?.tasks.length ? <div className="w-[5px] h-[5px] rounded-full" style={{ background: ITEM_COLORS.task }} /> : null}
                      {bucket?.notes.length ? <div className="w-[5px] h-[5px] rounded-full" style={{ background: ITEM_COLORS.note }} /> : null}
                      {bucket?.reminders.length ? <div className="w-[5px] h-[5px] rounded-full" style={{ background: ITEM_COLORS.reminder }} /> : null}
                    </div>
                  )}
                </div>

                {/* Items (hidden on mobile) */}
                <div className="hidden md:flex flex-col gap-0.5 flex-1 min-h-0 overflow-hidden">
                  {items.slice(0, MAX_ITEMS).map((item) => (
                    item.type === 'task' && item.task ? (
                      // Task 6.6 — tasks use the calendar variant of
                      // TaskCardUnified so status/priority dots stay
                      // consistent with the board + dashboard surfaces.
                      <DraggableTask key={item.id} id={item.id}>
                        <TaskCardUnified
                          variant="calendar"
                          task={{
                            id: item.task.id,
                            number: item.task.number,
                            title: item.task.title,
                            status: item.task.status,
                            priority: item.task.priority as 'p0' | 'p1' | 'p2' | 'p3',
                            project_prefix: item.task.project_prefix,
                            due_date: item.task.due_date,
                          }}
                        />
                      </DraggableTask>
                    ) : (
                      <CalendarItem
                        key={item.id}
                        type={item.type}
                        title={item.title}
                        time={item.time}
                        hasBrief={item.hasBrief}
                        tint={item.tint}
                        onClick={item.type === 'event' && item.event ? (e) => {
                          // It opens the event, not also the day behind it.
                          e.stopPropagation();
                          onEventClick?.(item.event!);
                        } : undefined}
                      />
                    )
                  ))}
                  {overflow > 0 && (
                    <span className="px-1.5 text-[11px]" style={{ color: 'var(--outline)' }}>
                      +{overflow} more
                    </span>
                  )}
                </div>
              </DroppableDay>
            );
          })}
        </div>
      </div>

      {/* Drag overlay */}
      <DragOverlay>
        {activeTask ? (
          <div className="rounded-[var(--radius-md)] px-2 py-1 text-[11px] font-medium"
            style={{ background: ITEM_TINTS.task.bg, color: 'var(--on-surface)', border: `1px solid ${ITEM_TINTS.task.fg}`, boxShadow: 'var(--shadow-pop)' }}>
            {activeTask.title}
          </div>
        ) : null}
      </DragOverlay>
    </DndContext>
  );
}

// ── Sub-components ──

function DroppableDay({ dateKey, inMonth, isToday, isSelected, lastColumn, lastRow, onClick, children }: {
  dateKey: string; inMonth: boolean; isToday: boolean; isSelected: boolean; lastColumn: boolean; lastRow: boolean;
  onClick: () => void; children: React.ReactNode;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: dateKey });
  return (
    <div ref={setNodeRef}
      aria-current={isToday ? 'date' : undefined}
      data-day-chosen={isSelected ? 'true' : undefined}
      data-outside={inMonth ? undefined : 'true'}
      onClick={onClick}
      className="relative flex flex-col p-1 cursor-pointer transition-colors overflow-hidden"
      style={{
        // A day outside the month sits on the well, with quiet numbers; its items stay readable.
        // The selected day is a soft wash of the highlight, never a bar on its edge; today keeps its disc (170).
        background: isOver ? 'var(--bg-active)' : isSelected ? 'var(--day-chosen-bg)' : inMonth ? 'transparent' : 'var(--surface-container-low)',
        borderRight: lastColumn ? undefined : '1px solid var(--ghost-border)',
        borderBottom: lastRow ? undefined : '1px solid var(--ghost-border)',
        outline: isOver ? '2px solid var(--primary-container)' : undefined,
        // Only with its outline: forced colours outline the chosen day with an offset of their own.
        outlineOffset: isOver ? '-2px' : undefined,
      }}
    >
      {children}
    </div>
  );
}

function DraggableTask({ id, children }: { id: string; children: React.ReactNode }) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id });
  return (
    <div ref={setNodeRef} {...listeners} {...attributes}
      // The task blue of Week: the shared chip wears the task's tint and a 1px line of it all round (.deft-cal-task), never
      // a bar on its edge (170). Its status mark leads the title.
      className="deft-cal-task rounded-[var(--radius-sm)]"
      style={{ opacity: isDragging ? 0.3 : 1, '--cal-fg': ITEM_TINTS.task.fg, '--cal-bg': ITEM_TINTS.task.bg } as CSSProperties}>
      {children}
    </div>
  );
}

// ── Helpers ──

type FlatItem = { id: string; type: 'event' | 'task' | 'note' | 'reminder'; title: string; time?: string; hasBrief?: boolean; tint?: ItemTint; event?: CalEvent; task?: CalTask };

function getItems(day: string, bucket: DayBucket | undefined, briefs?: Map<string, CalBrief>): FlatItem[] {
  if (!bucket) return [];
  const items: FlatItem[] = [];
  for (const e of bucket.events) {
    // Its start, on the day it starts.
    const time = isAllDayEvent(e) || eventDayKey(e) !== day ? undefined : formatEventTime(e.metadata?.start || e.timestamp);
    items.push({ id: eventKey(e), type: 'event', title: e.title, time, hasBrief: Boolean(briefFor(briefs, e)), tint: getEventTint(e.source), event: e });
  }
  for (const t of bucket.tasks) {
    items.push({ id: t.id, type: 'task', title: t.title, task: t });
  }
  for (const r of bucket.reminders) {
    const time = formatEventTime(r.remind_at);
    items.push({ id: r.id, type: 'reminder', title: `⏰ ${r.message}`, time });
  }
  for (const n of bucket.notes) {
    items.push({ id: n.id, type: 'note', title: n.title || 'Untitled' });
  }
  return items;
}

function findTaskDay(taskId: string, buckets: Map<string, DayBucket>): string | null {
  for (const [key, bucket] of buckets) {
    if (bucket.tasks.some((t) => t.id === taskId)) return key;
  }
  return null;
}

function findTask(taskId: string, buckets: Map<string, DayBucket>) {
  for (const bucket of buckets.values()) {
    const t = bucket.tasks.find((t) => t.id === taskId);
    if (t) return t;
  }
  return null;
}

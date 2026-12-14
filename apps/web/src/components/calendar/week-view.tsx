'use client';

import { useEffect, useRef } from 'react';
import { CalEvent, DayBucket, buildWeekDates, toDateKey, HOURS, ITEM_TINTS, formatHourLabel, getEventTint, isAllDayEvent, type ItemTint } from '@/lib/calendar';
import { dateKeyInUserTimezone, formatEventTime, timePartsInUserTimezone } from '@/lib/time';

const ROW_HEIGHT = 60;
const ALL_DAY_MIN = 32;
/** A box this short (up to 45 minutes) has room for one line of title above its time. */
const ONE_TITLE_LINE_BELOW = 44;

type TimedItem = { id: string; title: string; startMin: number; durationMin: number; tint: ItemTint; event: CalEvent };

export function WeekView({
  anchor, buckets, selectedDay, onSelectDay, onSlotClick, onEventClick,
}: {
  anchor: Date;
  buckets: Map<string, DayBucket>;
  selectedDay: string | null;
  onSelectDay: (dateKey: string) => void;
  onSlotClick?: (dateKey: string, hour: number) => void;
  onEventClick?: (event: CalEvent) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const week = buildWeekDates(anchor);
  const today = dateKeyInUserTimezone(new Date());
  const now = new Date();

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 8 * ROW_HEIGHT;
    }
  }, [anchor.getTime()]);

  const dayColumns = week.map((date) => {
    const key = toDateKey(date);
    const bucket = buckets.get(key);
    const allDay: { id: string; title: string; type: 'event' | 'task' | 'note'; tint: ItemTint }[] = [];
    const timed: TimedItem[] = [];

    if (bucket) {
      for (const e of bucket.events) {
        const tint = getEventTint(e.source);
        if (isAllDayEvent(e)) {
          allDay.push({ id: e.id, title: e.title, type: 'event', tint });
        } else if (e.metadata?.start) {
          const start = new Date(e.metadata.start);
          const end = e.metadata.end ? new Date(e.metadata.end) : new Date(start.getTime() + 3600000);
          const startParts = timePartsInUserTimezone(e.metadata.start);
          const startMin = startParts.hour * 60 + startParts.minute;
          const durationMin = Math.max(30, (end.getTime() - start.getTime()) / 60000);
          timed.push({ id: e.id, title: e.title, startMin, durationMin, tint, event: e });
        } else {
          allDay.push({ id: e.id, title: e.title, type: 'event', tint });
        }
      }
      for (const t of bucket.tasks) {
        allDay.push({ id: t.id, title: t.title, type: 'task', tint: ITEM_TINTS.task });
      }
      for (const n of bucket.notes) {
        allDay.push({ id: n.id, title: n.title || 'Untitled', type: 'note', tint: ITEM_TINTS.note });
      }
    }

    return { key, date, allDay, timed };
  });

  const hasAllDay = dayColumns.some((c) => c.allDay.length > 0);

  return (
    <div className="flex flex-col flex-1 min-h-0 overflow-hidden">
      {/* Column headers */}
      <div className="flex border-b" style={{ borderColor: 'var(--ghost-border)' }}>
        <div className="w-[56px] flex-shrink-0" />
        {week.map((date, i) => {
          const key = toDateKey(date);
          const isToday = key === today;
          const isSelected = key === selectedDay;
          return (
            <div key={i} onClick={() => onSelectDay(key)}
              aria-current={isToday ? 'date' : undefined}
              className="relative flex-1 min-w-0 text-center py-2 cursor-pointer transition-colors"
              style={{ background: isSelected ? 'var(--bg-active)' : 'transparent' }}>
              {isSelected && <span aria-hidden="true" className="absolute inset-y-0 left-0 w-0.5" style={{ background: 'var(--primary-container)' }} />}
              <div className="deft-label">
                {date.toLocaleDateString('en-US', { weekday: 'short' })}
              </div>
              <div
                data-today={isToday ? 'true' : undefined}
                className={`deft-num mx-auto flex h-8 w-8 items-center justify-center rounded-full text-[16px] ${isToday ? 'font-bold forced-colors:outline forced-colors:outline-2' : 'font-semibold'}`}
                style={{
                  color: isToday ? 'var(--on-primary-container)' : 'var(--on-surface)',
                  background: isToday ? 'var(--accent-fill)' : 'transparent',
                  boxShadow: isToday ? 'inset 0 0 0 1px var(--accent-fill-line)' : undefined,
                }}>
                {date.getDate()}
              </div>
              {isToday && <span className="sr-only">Today</span>}
            </div>
          );
        })}
      </div>

      {/* All-day section */}
      {hasAllDay && (
        <div className="flex border-b" style={{ borderColor: 'var(--ghost-border)' }}>
          <div className="w-[56px] flex-shrink-0 flex items-center justify-end pr-2">
            <span className="text-[11px]" style={{ color: 'var(--outline)' }}>All day</span>
          </div>
          {dayColumns.map((col, i) => (
            <div key={i} className="flex-1 min-w-0 p-0.5 space-y-0.5 border-l"
              style={{ borderColor: 'var(--ghost-border)', minHeight: ALL_DAY_MIN }}>
              {col.allDay.slice(0, 3).map((item) => (
                <div key={item.id} title={item.title} className="truncate rounded-[var(--radius-sm)] px-1 py-0.5 text-[11px] leading-4"
                  style={{ background: item.tint.bg, borderLeft: `2px solid ${item.tint.fg}`, color: 'var(--on-surface)' }}>
                  {item.title}
                </div>
              ))}
              {col.allDay.length > 3 && (
                <span className="px-1 text-[11px]" style={{ color: 'var(--outline)' }}>
                  +{col.allDay.length - 3}
                </span>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Time grid */}
      <div ref={scrollRef} className="flex flex-1 min-h-0 overflow-y-auto">
        <div className="w-[56px] flex-shrink-0 relative" style={{ height: 24 * ROW_HEIGHT }}>
          {HOURS.map((h) => (
            <div key={h} className="deft-num absolute right-2 text-[11px] leading-[14px]"
              style={{ top: Math.max(0, h * ROW_HEIGHT - 7), color: 'var(--outline)' }}>
              {formatHourLabel(h)}
            </div>
          ))}
        </div>

        {dayColumns.map((col, colIdx) => {
          const isToday = col.key === today;
          return (
            <div key={colIdx} className="flex-1 min-w-0 relative border-l"
              style={{ borderColor: 'var(--ghost-border)', height: 24 * ROW_HEIGHT }}>
              {HOURS.map((h) => (
                <div key={h} className="absolute w-full cursor-pointer hover:bg-[var(--bg-hover)]"
                  style={{ top: h * ROW_HEIGHT, height: ROW_HEIGHT, borderTop: '1px solid var(--ghost-border)' }}
                  onClick={(e) => { if (e.target === e.currentTarget && onSlotClick) onSlotClick(col.key, h); }}
                />
              ))}

              {isToday && (
                <div className="absolute w-full z-10 pointer-events-none"
                  style={{ top: (() => {
                    const parts = timePartsInUserTimezone(now);
                    return (parts.hour * 60 + parts.minute) * (ROW_HEIGHT / 60);
                  })() }}>
                  <div className="flex items-center">
                    <div className="w-2 h-2 rounded-full -ml-1" style={{ background: 'var(--status-red)' }} />
                    <div className="flex-1 h-px" style={{ background: 'var(--status-red)' }} />
                  </div>
                </div>
              )}

              {col.timed.map((item) => {
                const height = Math.max(20, item.durationMin * (ROW_HEIGHT / 60));
                const time = `${formatEventTime(item.event.metadata.start)}${item.event.metadata.end ? ` – ${formatEventTime(item.event.metadata.end)}` : ''}`;
                return (
                  <div key={item.id} title={`${item.title}, ${time}`}
                    className="absolute left-0.5 right-0.5 z-[1] overflow-hidden rounded-[var(--radius-sm)] px-1.5 cursor-pointer hover:brightness-95"
                    style={{
                      top: item.startMin * (ROW_HEIGHT / 60),
                      height,
                      background: item.tint.bg,
                      borderLeft: `3px solid ${item.tint.fg}`,
                    }}
                    onClick={() => onEventClick?.(item.event)}>
                    <div className={`text-[11px] font-medium leading-[14px] ${height < ONE_TITLE_LINE_BELOW ? 'truncate' : 'line-clamp-2 pt-0.5'}`} style={{ color: 'var(--on-surface)' }}>
                      {item.title}
                    </div>
                    <div className="deft-num truncate text-[11px] leading-[14px]" style={{ color: 'var(--on-surface-variant)' }}>
                      {time}
                    </div>
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
}

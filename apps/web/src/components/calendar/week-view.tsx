'use client';

import { useEffect, useRef, type CSSProperties } from 'react';
import Link from 'next/link';
import { layoutDayEventsCapped, maxDayColumns, moreAllDayLabel, moreEventsLabel } from '@/lib/day-event-layout';
import { HOUR_LABEL_ROOM, ROW_HEIGHT, START_TIME_FROM_MIN, boxPlacement, eventName, eventSpan, narrowTitleLines, shortTime, startOnDay, useColumnWidth, useTouchFloor } from './time-columns';
import { CalEvent, DayBucket, buildWeekDates, calNoteHref, toDateKey, HOURS, ITEM_TINTS, formatHourLabel, getEventTint, eventDayKey, eventTimeOnDay, eventTimeRange, isAboveHours, type ItemTint } from '@/lib/calendar';
import { dateKeyInUserTimezone, formatEventTime, timePartsInUserTimezone } from '@/lib/time';
import { eventKey } from '@/lib/event-repeat';

const ALL_DAY_MIN = 32;
/** A box this short (up to 45 minutes) has room for one line of title above its time. */
const ONE_TITLE_LINE_BELOW = 44;

type TimedItem = { id: string; title: string; startMin: number; durationMin: number; tint: ItemTint; event: CalEvent };

export function WeekView({
  anchor, buckets, selectedDay, onSelectDay, onSlotClick, onEventClick, onShowDayList,
}: {
  anchor: Date;
  buckets: Map<string, DayBucket>;
  selectedDay: string | null;
  onSelectDay: (dateKey: string) => void;
  onSlotClick?: (dateKey: string, hour: number) => void;
  onEventClick?: (event: CalEvent) => void;
  /** Opens the day's event list, for a "+N more" box. */
  onShowDayList?: (dateKey: string) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const touchFloor = useTouchFloor();
  // The seven columns are equally wide: the first stands for all of them.
  const [columnRef, columnWidth] = useColumnWidth();
  const week = buildWeekDates(anchor);
  const today = dateKeyInUserTimezone(new Date());
  const now = new Date();

  useEffect(() => {
    if (scrollRef.current) {
      // A little above 8 AM, so its label (drawn above the hour line) is whole.
      scrollRef.current.scrollTop = 8 * ROW_HEIGHT - HOUR_LABEL_ROOM;
    }
  }, [anchor.getTime()]);

  const dayColumns = week.map((date) => {
    const key = toDateKey(date);
    const bucket = buckets.get(key);
    const allDay: { id: string; title: string; type: 'event' | 'task' | 'note' | 'reminder'; tint: ItemTint; event?: CalEvent; href?: string; time?: string }[] = [];
    const timed: TimedItem[] = [];

    if (bucket) {
      for (const e of bucket.events) {
        const tint = getEventTint(e.source);
        if (isAboveHours(e)) {
          const time = eventTimeOnDay(e, key);
          allDay.push({ id: eventKey(e), title: e.title, type: 'event', tint, event: e, time: e.metadata?.start && time !== 'All day' ? time : undefined });
        } else {
          timed.push({ id: eventKey(e), title: e.title, ...eventSpan(e.metadata, key), tint, event: e });
        }
      }
      for (const t of bucket.tasks) {
        allDay.push({ id: t.id, title: t.title, type: 'task', tint: ITEM_TINTS.task, href: `/tasks?task=${t.project_prefix}-${t.number}` });
      }
      for (const r of bucket.reminders) {
        allDay.push({ id: r.id, title: r.message, type: 'reminder', tint: ITEM_TINTS.reminder, time: formatEventTime(r.remind_at) });
      }
      for (const n of bucket.notes) {
        allDay.push({ id: n.id, title: n.title || 'Untitled', type: 'note', tint: ITEM_TINTS.note, href: calNoteHref(n) });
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
            <button type="button" key={i} onClick={() => onSelectDay(key)}
              aria-current={isToday ? 'date' : undefined}
              aria-pressed={isSelected}
              data-day-chosen={isSelected ? 'true' : undefined}
              className="relative flex-1 min-w-0 text-center py-2 cursor-pointer transition-colors"
              // The selected day is a soft wash of the highlight, never a bar on its edge; today keeps its disc.
              style={{ background: isSelected ? 'var(--day-chosen-bg)' : 'transparent' }}>
              <span className="deft-label block">
                {date.toLocaleDateString('en-US', { weekday: 'short' })}
              </span>
              <span
                data-today={isToday ? 'true' : undefined}
                // Today keeps its disc either way, so choosing today adds a ring all round it (globals.css).
                data-today-chosen={isToday && isSelected ? 'true' : undefined}
                className={`deft-num mx-auto flex h-8 w-8 items-center justify-center rounded-full text-[16px] ${isToday ? 'font-bold forced-colors:outline forced-colors:outline-2' : isSelected ? 'font-semibold' : 'font-medium'}`}
                style={{
                  color: isToday ? 'var(--on-primary-container)' : 'var(--on-surface)',
                  background: isToday ? 'var(--accent-fill)' : 'transparent',
                  boxShadow: isToday ? 'inset 0 0 0 1px var(--accent-fill-line)' : undefined,
                }}>
                {date.getDate()}
              </span>
              {isToday && <span className="sr-only">Today</span>}
            </button>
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
            <div key={i} className="flex-1 min-w-0 p-0.5 space-y-0.5 border-l" data-all-day={col.key}
              // The wash runs from the header through the all-day band into the column.
              style={{ borderColor: 'var(--ghost-border)', minHeight: ALL_DAY_MIN, background: col.key === selectedDay ? 'var(--day-chosen-bg)' : undefined }}>
              {col.allDay.slice(0, 3).map((item) => {
                const { event, href, time } = item;
                // The source's tint and a 1px line of its colour all round (no edge bar), and its dot where there is room.
                // The left padding keeps the room the bar had, so the title starts where it did.
                const fill = { '--cal-fg': item.tint.fg, '--cal-bg': item.tint.bg, color: 'var(--on-surface)' } as CSSProperties;
                const shape = 'deft-control hover:brightness-95 deft-cal-item @container block w-full truncate rounded-[var(--radius-sm)] pl-1.5 pr-1 py-0.5 text-[11px] leading-4';
                const dot = <span aria-hidden="true" data-cal-dot="" className="mr-1 inline-block h-1.5 w-1.5 rounded-full align-middle @max-[112px]:hidden" style={{ background: item.tint.fg }} />;
                const clock = time && <><span className="deft-num" style={{ color: 'var(--on-surface-variant)' }}>{time}</span>{' '}</>;
                return event ? (
                  <button type="button" key={item.id} data-testid="week-all-day-event" title={time ? `${time}, ${item.title}` : item.title}
                    className={`text-left cursor-pointer ${shape}`} style={fill}
                    onClick={() => onEventClick?.(event)}>
                    {dot}{clock}{item.title}
                  </button>
                ) : href ? (
                  <Link key={item.id} href={href} title={item.title} className={shape} style={fill}>
                    {dot}{item.title}
                  </Link>
                ) : (
                  // A reminder: the day's list has the whole of it.
                  <button type="button" key={item.id} aria-label={`Reminder, ${time}, ${item.title}`} title={`${time}, ${item.title}`}
                    className={`text-left cursor-pointer ${shape}`} style={fill} onClick={() => onShowDayList?.(col.key)}>
                    {dot}{clock}{item.title}
                  </button>
                );
              })}
              {col.allDay.length > 3 && (
                <button type="button" data-testid="week-all-day-more"
                  aria-label={moreAllDayLabel(col.allDay.length - 3)} title={moreAllDayLabel(col.allDay.length - 3)}
                  className="deft-control px-1 text-left text-[11px] cursor-pointer hover:underline" style={{ color: 'var(--outline)' }}
                  onClick={() => onShowDayList?.(col.key)}>
                  +{col.allDay.length - 3}
                </button>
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
          // As in Day: events that meet share the width side by side, at least 44 px wide (and tall on touch), and
          // those that do not fit go into one "+N more" box that opens the day's list (lib/day-event-layout.ts).
          const { boxes, more } = layoutDayEventsCapped(col.timed, ROW_HEIGHT, touchFloor ? 44 : 28, maxDayColumns(columnWidth));
          return (
            <div key={colIdx} ref={colIdx === 0 ? columnRef : undefined} className="flex-1 min-w-0 relative border-l"
              data-day-column={col.key}
              // The chosen day's whole column takes the header's wash, so it reads as one column.
              style={{ borderColor: 'var(--ghost-border)', height: 24 * ROW_HEIGHT, background: col.key === selectedDay ? 'var(--day-chosen-bg)' : undefined }}>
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

              {col.timed.map((item, index) => {
                const place = boxes[index];
                // Folded into a "+N more" box.
                if (!place) return null;
                const start = formatEventTime(item.event.metadata.start);
                const time = eventTimeRange(item.event);
                const name = eventName(item.title, time, item.event.metadata);
                const hasStart = item.durationMin >= START_TIME_FROM_MIN && eventDayKey(item.event) === col.key;
                const narrowLines = narrowTitleLines(place.height, hasStart ? 16 : 2);
                return (
                  <button type="button" key={item.id} data-testid="week-event" aria-label={name} title={name}
                    // The source's tint and a 1px line of its colour all round, never a bar on one edge (170). The 3px of
                    // left padding is the room the bar had, so the text starts where it did.
                    className="deft-cal-item absolute z-[1] flex flex-col items-stretch justify-start overflow-hidden rounded-[var(--radius-sm)] pl-[3px] text-left cursor-pointer hover:brightness-95"
                    style={{
                      top: place.top,
                      height: place.height,
                      ...boxPlacement(place),
                      '--cal-fg': item.tint.fg,
                      '--cal-bg': item.tint.bg,
                    } as CSSProperties}
                    onClick={() => onEventClick?.(item.event)}>
                    <span className="@container block w-full min-w-0">
                      <span className="block pl-1 pr-0.5 @min-[124px]:px-1">
                        <span data-event-title="" className={`line-clamp-[var(--narrow-lines)] text-[11px] font-medium leading-[14px] [overflow-wrap:anywhere] ${place.height < ONE_TITLE_LINE_BELOW ? '@min-[124px]:block @min-[124px]:truncate' : '@min-[124px]:line-clamp-2 @min-[124px]:break-words @min-[124px]:pt-0.5'}`} style={{ color: 'var(--on-surface)', '--narrow-lines': narrowLines } as CSSProperties}>
                          {/* The source's dot before the title, as in Month; a narrow box gives its room to the title. */}
                          <span aria-hidden="true" data-cal-dot="" className="mr-1 inline-block h-1.5 w-1.5 rounded-full align-middle @max-[112px]:hidden" style={{ background: item.tint.fg }} />
                          {item.title}
                        </span>
                        {hasStart && (
                          <span data-event-start="" className="deft-num block whitespace-nowrap text-[11px] leading-[14px] @min-[124px]:hidden" style={{ color: 'var(--on-surface-variant)' }}>
                            {shortTime(start)}
                          </span>
                        )}
                        <span data-event-time="" className="deft-num hidden truncate text-[11px] leading-[14px] @min-[124px]:block" style={{ color: 'var(--on-surface-variant)' }}>
                          {time}
                        </span>
                      </span>
                    </span>
                  </button>
                );
              })}

              {more.map((box) => {
                const label = moreEventsLabel(box.indices.length, startOnDay(col.timed[box.indices[0]!]!.event, col.key));
                return (
                  <button key={`more-${box.indices.join('-')}`} type="button" data-testid="week-event-more"
                    aria-label={label} title={label}
                    className="absolute z-[1] flex items-start justify-center overflow-hidden rounded-[var(--radius-sm)] border px-0 py-1 text-center text-[11px] font-semibold leading-tight hover:brightness-95"
                    style={{
                      top: box.top,
                      height: box.height,
                      ...boxPlacement(box),
                      minWidth: 44,
                      color: 'var(--on-surface)',
                      background: 'var(--surface-container-high)',
                      borderColor: 'var(--ghost-border)',
                    }}
                    onClick={() => onShowDayList?.(col.key)}>
                    +{box.indices.length} more
                  </button>
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
}

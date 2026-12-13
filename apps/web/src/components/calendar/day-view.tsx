'use client';

import { useEffect, useRef, useState } from 'react';
import { CalEvent, DayBucket, HOURS, ITEM_COLORS, calNoteHref, formatHourLabel, toDateKey, getEventSourceColor, isAllDayEvent } from '@/lib/calendar';
import { ALL_DAY_LIMIT, layoutDayEventsCapped, maxDayColumns, moreAllDayLabel, moreDocumentsLabel, moreEventsLabel } from '@/lib/day-event-layout';
import { dateKeyInUserTimezone, formatEventTime, timePartsInUserTimezone } from '@/lib/time';
import { MapPin, ExternalLink, CheckCircle2, Circle } from 'lucide-react';
import Link from 'next/link';

const ROW_HEIGHT = 60;
/** Room above the first hour shown for its label, which sits 6 px above the hour line and is 15 px tall. */
const HOUR_LABEL_ROOM = 12;

/** The app's 44 px target rule applies: the same media query as the shared control classes in globals.css. */
const TOUCH_FLOOR_QUERY = '(pointer: coarse), (max-width: 720px)';

function useTouchFloor(): boolean {
  const [matches, setMatches] = useState(false);
  useEffect(() => {
    const query = window.matchMedia?.(TOUCH_FLOOR_QUERY);
    if (!query) return;
    const update = () => setMatches(query.matches);
    update();
    query.addEventListener?.('change', update);
    return () => query.removeEventListener?.('change', update);
  }, []);
  return matches;
}

/**
 * Polish3 D8 (b): the height a box needs for the title and the time on two lines (12 px of padding, an 18 px title
 * line and a 15 px time line, with a little room); a shorter box (a 30-minute event) reads on one line.
 */
const TWO_LINE_MIN_HEIGHT = 48;

/** A box's place across the column: its share of the width, 4 px in from each side. */
function boxPlacement(place: { column: number; columns: number }) {
  return {
    left: `calc(${(place.column * 100) / place.columns}% + 4px)`,
    width: `calc(${100 / place.columns}% - 8px)`,
  };
}

/**
 * Polish3 D8 (c): an event's fill is opaque: its tint over the page's own background (--background, which the
 * calendar sits on), so the hour lines below it never show through its text. It looks as the translucent tint did.
 */
function eventFill(color: string) {
  return {
    background: `linear-gradient(${color}20, ${color}20), var(--background)`,
    borderLeft: `4px solid ${color}`,
  };
}

const PRIORITY_COLORS: Record<string, string> = {
  p0: 'var(--status-red)', p1: 'var(--status-amber)', p2: 'var(--status-blue)', p3: 'var(--status-gray)',
};

export function DayView({
  anchor, bucket, onSlotClick, onEventClick, onShowDayList,
}: {
  anchor: Date;
  bucket: DayBucket | undefined;
  onSlotClick?: (dateKey: string, hour: number) => void;
  onEventClick?: (event: CalEvent) => void;
  /** Opens the day's event list (the calendar's day detail panel), for a "+N more" box. */
  onShowDayList?: (dateKey: string) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const touchFloor = useTouchFloor();
  // The events column's inner width, which caps how many columns of boxes fit (0 until measured: no cap).
  // The absolutely positioned boxes' percentage widths resolve against the column's padding box, so only the
  // borders (border-l) come off the border-box width; padding stays in. Fractional (not clientWidth, which rounds).
  const columnRef = useRef<HTMLDivElement>(null);
  const [columnWidth, setColumnWidth] = useState(0);
  useEffect(() => {
    const column = columnRef.current;
    if (!column) return;
    const measure = () => {
      const style = window.getComputedStyle(column);
      const px = (value: string) => Number.parseFloat(value) || 0;
      const inner = column.getBoundingClientRect().width - px(style.borderLeftWidth) - px(style.borderRightWidth);
      setColumnWidth(Math.max(0, inner));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(column);
    return () => observer.disconnect();
  }, []);
  const now = new Date();
  const isToday = toDateKey(anchor) === dateKeyInUserTimezone(now);
  const dateKey = toDateKey(anchor);

  useEffect(() => {
    if (scrollRef.current) {
      // Polish2 P9: a little above 8 AM, so its label (drawn above the hour line) isn't cut off under the all-day section.
      scrollRef.current.scrollTop = 8 * ROW_HEIGHT - HOUR_LABEL_ROOM;
    }
  }, [anchor.getTime()]);

  const allDayEvents: NonNullable<typeof bucket>['events'] = [];
  const timedEvents: { event: NonNullable<typeof bucket>['events'][0]; startMin: number; durationMin: number }[] = [];
  const allTasks = bucket?.tasks || [];
  const allNotes = bucket?.notes || [];

  if (bucket) {
    for (const e of bucket.events) {
      if (isAllDayEvent(e) || !e.metadata?.start) {
        allDayEvents.push(e);
      } else {
        const start = new Date(e.metadata.start);
        const end = e.metadata.end ? new Date(e.metadata.end) : new Date(start.getTime() + 3600000);
        const startParts = timePartsInUserTimezone(e.metadata.start);
        const startMin = startParts.hour * 60 + startParts.minute;
        const durationMin = Math.max(30, (end.getTime() - start.getTime()) / 60000);
        timedEvents.push({ event: e, startMin, durationMin });
      }
    }
  }

  // U15 fix rounds 1 and 2 (O1): on phones and coarse pointers each event box
  // is at least 44 px tall (the tap-target floor); boxes that then overlap
  // share the width in columns, so each stays reachable; and no more columns
  // than fit at 44 px wide, the rest of a group in one "+N more" box that
  // opens the day's event list (lib/day-event-layout.ts).
  const { boxes: placements, more } = layoutDayEventsCapped(timedEvents, ROW_HEIGHT, touchFloor ? 44 : 28, maxDayColumns(columnWidth));

  // Polish3 D8: "All day" holds all-day events (and the day's tasks); documents have their own "Documents" section with
  // their count. Each shows only when it has items. DOCS-UI verify V19: each shows at most ALL_DAY_LIMIT items, then
  // "+N more", which opens the day's list. The time grid below always keeps the height.
  const allDayCount = allDayEvents.length + allTasks.length;
  const hasAllDay = allDayCount > 0;
  const hasNotes = allNotes.length > 0;
  const shownEvents = allDayEvents.slice(0, ALL_DAY_LIMIT);
  const shownTasks = allTasks.slice(0, ALL_DAY_LIMIT - shownEvents.length);
  const hiddenAllDay = allDayCount - shownEvents.length - shownTasks.length;
  const shownNotes = allNotes.slice(0, ALL_DAY_LIMIT);
  const hiddenNotes = allNotes.length - shownNotes.length;
  // Each all-day row is a target: 44 px tall on coarse pointers and narrow screens, as the event boxes are.
  const allDayRowStyle = touchFloor ? { minHeight: 44 } : undefined;
  const eyebrow = 'text-[10px] font-semibold uppercase tracking-wider';
  const moreButton = (count: number, label: string, testId: string) => (
    <button type="button" data-testid={testId}
      aria-label={label} title={label}
      className="flex items-center rounded-lg px-2 py-1 text-[12px] font-semibold hover:opacity-80"
      style={{ ...allDayRowStyle, minWidth: 44, color: 'var(--text-primary)', background: 'var(--surface-container-high)' }}
      onClick={() => onShowDayList?.(dateKey)}>
      +{count} more
    </button>
  );

  return (
    <div className="flex flex-col flex-1 min-h-0 overflow-hidden">
      {(hasAllDay || hasNotes) && (
      // On a desktop the two sections sit side by side; on a phone, one above the other.
      <div className={`flex-shrink-0 border-b ${hasAllDay && hasNotes ? 'md:grid md:grid-cols-2' : ''}`} style={{ borderColor: 'var(--border-default)' }}>
      {/* All-day section */}
      {hasAllDay && (
        <div data-testid="day-all-day" className="min-w-0 p-3 space-y-1.5">
          <span className={eyebrow}
            style={{ color: 'var(--text-tertiary)' }}>All day</span>

          {shownEvents.map((e) => (
            <div key={e.id} className="flex min-w-0 items-center gap-2 py-1 cursor-pointer hover:opacity-80"
              style={allDayRowStyle}
              onClick={() => onEventClick?.(e)}>
              <div className="w-2 h-2 flex-shrink-0 rounded-full" style={{ background: getEventSourceColor(e.source) }} />
              <span className="min-w-0 truncate text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>{e.title}</span>
              {e.url && (
                <a href={e.url} target="_blank" rel="noopener noreferrer"
                  style={{ color: 'var(--text-tertiary)' }} onClick={(ev) => ev.stopPropagation()}>
                  <ExternalLink size={11} />
                </a>
              )}
            </div>
          ))}

          {shownTasks.map((t) => (
            <Link key={t.id} href={`/tasks?task=${t.project_prefix}-${t.number}`}
              className="flex min-w-0 items-center gap-2 py-1 hover:opacity-80" style={allDayRowStyle}>
              {t.status === 'done'
                ? <CheckCircle2 size={12} className="flex-shrink-0" style={{ color: 'var(--status-green)' }} />
                : <Circle size={12} className="flex-shrink-0" style={{ color: PRIORITY_COLORS[t.priority] || 'var(--text-tertiary)' }} />}
              <span className="min-w-0 truncate text-[12px]" style={{
                color: 'var(--text-primary)',
                textDecoration: t.status === 'done' ? 'line-through' : 'none',
              }}>{t.title}</span>
              <span className="text-[9px] font-mono" style={{ color: 'var(--text-tertiary)' }}>
                {t.project_prefix}-{t.number}
              </span>
            </Link>
          ))}

          {hiddenAllDay > 0 && moreButton(hiddenAllDay, moreAllDayLabel(hiddenAllDay), 'day-all-day-more')}
        </div>
      )}

      {/* Documents section (polish3 D8) */}
      {hasNotes && (
        <div data-testid="day-documents" className="min-w-0 p-3 space-y-1.5">
          <span className={eyebrow} style={{ color: 'var(--text-tertiary)' }}>
            Documents <span aria-hidden>{'\u00B7'}</span> {allNotes.length}
          </span>

          {shownNotes.map((n) => (
            <Link key={n.id} href={calNoteHref(n)}
              className="flex min-w-0 items-center gap-2 py-1 hover:opacity-80" style={allDayRowStyle}>
              <span className="flex-shrink-0 text-[11px]">{n.icon || '\uD83D\uDCC4'}</span>
              <span className="min-w-0 truncate text-[12px]" style={{ color: 'var(--text-primary)' }}>
                {n.title || 'Untitled'}
              </span>
            </Link>
          ))}

          {hiddenNotes > 0 && moreButton(hiddenNotes, moreDocumentsLabel(hiddenNotes), 'day-documents-more')}
        </div>
      )}
      </div>
      )}

      {/* Time grid */}
      <div ref={scrollRef} data-testid="day-time-grid" className="flex flex-1 min-h-0 overflow-y-auto">
        <div className="w-[64px] flex-shrink-0 relative" style={{ height: 24 * ROW_HEIGHT }}>
          {HOURS.map((h) => (
            <div key={h} className="absolute right-3 text-[10px]"
              style={{ top: Math.max(0, h * ROW_HEIGHT - 6), color: 'var(--text-tertiary)' }}>
              {formatHourLabel(h)}
            </div>
          ))}
        </div>

        <div ref={columnRef} className="flex-1 min-w-0 relative border-l"
          style={{ borderColor: 'var(--border-default)', height: 24 * ROW_HEIGHT }}>
          {HOURS.map((h) => (
            <div key={h} className="absolute w-full cursor-pointer hover:bg-[rgba(99,102,241,0.03)]"
              style={{ top: h * ROW_HEIGHT, height: ROW_HEIGHT, borderTop: '1px solid var(--border-default)' }}
              onClick={(e) => { if (e.target === e.currentTarget && onSlotClick) onSlotClick(dateKey, h); }}
            />
          ))}

          {isToday && (
            <div className="absolute w-full z-10 pointer-events-none"
              style={{ top: (() => {
                const parts = timePartsInUserTimezone(now);
                return (parts.hour * 60 + parts.minute) * (ROW_HEIGHT / 60);
              })() }}>
              <div className="flex items-center">
                <div className="w-2.5 h-2.5 rounded-full bg-red-500 -ml-1" />
                <div className="flex-1 h-px bg-red-500" />
              </div>
            </div>
          )}

          {timedEvents.map(({ event: e }, index) => {
            const startTime = formatEventTime(e.metadata.start);
            const endTime = e.metadata.end ? formatEventTime(e.metadata.end) : null;
            const eventColor = getEventSourceColor(e.source);
            const place = placements[index];
            // Folded into a "+N more" box (a group with more events than fit side by side).
            if (!place) return null;
            const timeText = `${startTime}${endTime ? ` – ${endTime}` : ''}`;
            // Polish3 D8 (b): a box too short for the title and the time on two lines reads on one (title · time).
            if (place.height < TWO_LINE_MIN_HEIGHT) {
              return (
                <div key={e.id} data-testid="day-event" data-compact=""
                  className={`absolute flex items-center rounded-lg ${place.columns > 2 ? 'px-1.5' : 'px-3'} overflow-hidden cursor-pointer hover:opacity-90 z-[1]`}
                  style={{ top: place.top, height: place.height, ...boxPlacement(place), ...eventFill(eventColor) }}
                  onClick={() => onEventClick?.(e)}>
                  <div className="flex min-w-0 items-baseline gap-1.5 whitespace-nowrap">
                    <span data-event-title="" className="min-w-0 truncate text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
                      {e.title}
                    </span>
                    <span aria-hidden className="flex-shrink-0 text-[10px]" style={{ color: 'var(--text-secondary)' }}>·</span>
                    <span data-event-time="" className="min-w-0 shrink-[0.25] truncate text-[10px]" style={{ color: 'var(--text-secondary)' }}>
                      {timeText}
                    </span>
                  </div>
                </div>
              );
            }
            return (
              <div key={e.id} data-testid="day-event"
                className={`absolute rounded-lg ${place.columns > 2 ? 'px-1.5' : 'px-3'} py-1.5 overflow-hidden cursor-pointer hover:opacity-90 z-[1]`}
                style={{ top: place.top, height: place.height, ...boxPlacement(place), ...eventFill(eventColor) }}
                onClick={() => onEventClick?.(e)}>
                <div data-event-title="" className="text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
                  {e.title}
                </div>
                <div data-event-time="" className="text-[10px]" style={{ color: 'var(--text-secondary)' }}>
                  {timeText}
                </div>
                {e.metadata?.location && (
                  <div className="flex items-center gap-1 text-[10px] mt-0.5"
                    style={{ color: 'var(--text-tertiary)' }}>
                    <MapPin size={9} />
                    {e.metadata.location}
                  </div>
                )}
                {e.metadata?.attendees?.length > 0 && (
                  <div className="text-[10px] mt-0.5" style={{ color: 'var(--text-tertiary)' }}>
                    {e.metadata.attendees.length} attendees
                  </div>
                )}
              </div>
            );
          })}

          {more.map((box) => {
            const first = timedEvents[box.indices[0]!]!.event;
            const label = moreEventsLabel(box.indices.length, formatEventTime(first.metadata.start));
            // Its size follows the plan's 44 px target rule: at least 44 px wide everywhere (the column cap,
            // and minWidth below), and 44 px tall on coarse pointers and narrow screens (the layout's touch
            // floor). On a fine pointer its height follows the event boxes' desktop floor, like every other target.
            return (
              <button key={`more-${box.indices.join('-')}`} type="button" data-testid="day-event-more"
                aria-label={label} title={label}
                className="absolute z-[1] flex items-start justify-center overflow-hidden rounded-lg border px-1 py-1.5 text-center text-[11px] font-semibold leading-tight hover:opacity-90"
                style={{
                  top: box.top,
                  height: box.height,
                  left: `calc(${(box.column * 100) / box.columns}% + 4px)`,
                  width: `calc(${100 / box.columns}% - 8px)`,
                  minWidth: 44,
                  color: 'var(--text-primary)',
                  background: 'var(--surface-container-high)',
                  borderColor: 'var(--border-default)',
                }}
                onClick={() => onShowDayList?.(dateKey)}>
                +{box.indices.length} more
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

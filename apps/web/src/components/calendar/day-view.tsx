'use client';

import { useEffect, useRef, type CSSProperties } from 'react';
import { HOUR_LABEL_ROOM, ROW_HEIGHT, START_TIME_FROM_MIN, boxPlacement, eventName, eventSpan, narrowTitleLines, shortTime, startOnDay, useColumnWidth, useTouchFloor } from './time-columns';
import { CalEvent, DayBucket, HOURS, ITEM_COLORS, calNoteHref, formatHourLabel, toDateKey, getEventTint, eventDayKey, eventTimeOnDay, eventTimeRange, isAboveHours, plural, type ItemTint } from '@/lib/calendar';
import { ALL_DAY_LIMIT, layoutDayEventsCapped, maxDayColumns, moreAllDayLabel, moreDocumentsLabel, moreEventsLabel } from '@/lib/day-event-layout';
import { dateKeyInUserTimezone, formatEventTime, timePartsInUserTimezone } from '@/lib/time';
import { eventKey } from '@/lib/event-repeat';
import { Bell, MapPin, ExternalLink, FileText } from 'lucide-react';
import Link from 'next/link';
import { StatusMark } from '@/components/status-mark';
import { RecordKey } from '@/components/record-key';
import { priorityVisual } from '@/lib/task-visuals';

/**
 * Polish3 D8 (b): the height a box needs for the title and the time on two lines (12 px of padding, an 18 px title
 * line and a 15 px time line, with a little room); a shorter box (a 30-minute event) reads on one line.
 */
const TWO_LINE_MIN_HEIGHT = 48;

/**
 * Polish3 D8 (c): an event's fill is opaque (its source's tint), so the hour lines below it never show through its
 * text. 170: a 1px line of its colour all round (`.deft-cal-item`), never a bar on one edge; the 4px of left padding is
 * the room the bar had, so the text starts where it did.
 */
function eventFill(tint: ItemTint) {
  return { '--cal-fg': tint.fg, '--cal-bg': tint.bg, paddingLeft: 4 } as CSSProperties;
}

/** The source's dot before the title, as in Month; a narrow box gives its room to the title. */
function EventDot({ tint }: { tint: ItemTint }) {
  return <span aria-hidden="true" data-cal-dot="" className="mr-1.5 inline-block h-1.5 w-1.5 rounded-full align-middle @max-[112px]:hidden" style={{ background: tint.fg }} />;
}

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
  const [columnRef, columnWidth] = useColumnWidth();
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
  const allReminders = bucket?.reminders || [];

  if (bucket) {
    for (const e of bucket.events) {
      if (isAboveHours(e)) {
        allDayEvents.push(e);
      } else {
        timedEvents.push({ event: e, ...eventSpan(e.metadata, dateKey) });
      }
    }
  }

  // U15 fix rounds 1 and 2 (O1): on phones and coarse pointers each event box
  // is at least 44 px tall (the tap-target floor); boxes that then overlap
  // share the width in columns, so each stays reachable; and no more columns
  // than fit at 44 px wide, the rest of a group in one "+N more" box that
  // opens the day's event list (lib/day-event-layout.ts).
  const { boxes: placements, more } = layoutDayEventsCapped(timedEvents, ROW_HEIGHT, touchFloor ? 44 : 28, maxDayColumns(columnWidth));

  // Polish3 D8: "All day" holds all-day events (and the day's tasks); reminders and documents have their own sections
  // with their count. Each shows only when it has items. DOCS-UI verify V19: each shows at most ALL_DAY_LIMIT items,
  // then "+N more", which opens the day's list. The time grid below always keeps the height.
  const allDayCount = allDayEvents.length + allTasks.length;
  const hasAllDay = allDayCount > 0;
  const hasNotes = allNotes.length > 0;
  const shownEvents = allDayEvents.slice(0, ALL_DAY_LIMIT);
  const shownTasks = allTasks.slice(0, ALL_DAY_LIMIT - shownEvents.length);
  const hiddenAllDay = allDayCount - shownEvents.length - shownTasks.length;
  const shownNotes = allNotes.slice(0, ALL_DAY_LIMIT);
  const hiddenNotes = allNotes.length - shownNotes.length;
  const hasReminders = allReminders.length > 0;
  const shownReminders = allReminders.slice(0, ALL_DAY_LIMIT);
  const hiddenReminders = allReminders.length - shownReminders.length;
  const sections = [hasAllDay, hasReminders, hasNotes].filter(Boolean).length;
  // Each all-day row is a target: 44 px tall on coarse pointers and narrow screens, as the event boxes are.
  const allDayRowStyle = touchFloor ? { minHeight: 44 } : undefined;
  const moreButton = (count: number, label: string, testId: string) => (
    <button type="button" data-testid={testId}
      aria-label={label} title={label}
      className="deft-slim flex items-center rounded-full px-3 py-1 text-[12px] font-semibold hover:brightness-95"
      style={{ minWidth: 44, color: 'var(--on-surface)', background: 'var(--surface-container-high)' }}
      onClick={() => onShowDayList?.(dateKey)}>
      +{count} more
    </button>
  );

  return (
    <div className="flex flex-col flex-1 min-h-0 overflow-hidden">
      {sections > 0 && (
      // On a desktop the sections sit side by side; on a phone, one above the other.
      <div className={`flex-shrink-0 border-b ${['', '', 'md:grid md:grid-cols-2', 'md:grid md:grid-cols-3'][sections]}`} style={{ borderColor: 'var(--ghost-border)' }}>
      {/* All-day section */}
      {hasAllDay && (
        <div data-testid="day-all-day" className="min-w-0 p-3 space-y-1.5">
          <span className="deft-label">All day</span>

          {shownEvents.map((e) => (
            <div key={eventKey(e)} className="flex min-w-0 items-center gap-2">
              <button type="button" className="flex min-w-0 items-center gap-2 py-1 text-left cursor-pointer hover:opacity-80"
                style={allDayRowStyle} onClick={() => onEventClick?.(e)}>
                <span aria-hidden="true" className="w-2 h-2 flex-shrink-0 rounded-full" style={{ background: getEventTint(e.source).fg }} />
                <span className="min-w-0 truncate text-[13px] font-medium" style={{ color: 'var(--on-surface)' }}>{e.title}</span>
                {e.metadata?.start && eventTimeOnDay(e, dateKey) !== 'All day' && (
                  <span className="deft-num flex-shrink-0 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>{eventTimeOnDay(e, dateKey)}</span>
                )}
              </button>
              {e.url && (
                <a href={e.url} target="_blank" rel="noopener noreferrer" aria-label="Open source event"
                  className="deft-control inline-flex flex-shrink-0 items-center justify-center rounded-full"
                  style={{ color: 'var(--outline)' }}>
                  <ExternalLink size={12} aria-hidden="true" />
                </a>
              )}
            </div>
          ))}

          {shownTasks.map((t) => (
            <Link key={t.id} href={`/tasks?task=${t.project_prefix}-${t.number}`}
              className="flex min-w-0 items-center gap-2 py-1 hover:opacity-80" style={allDayRowStyle}>
              <StatusMark status={t.status} />
              <span className={`min-w-0 truncate text-[13px] ${t.status === 'done' ? 'text-[var(--outline)] line-through' : 'text-[var(--on-surface)]'}`}>{t.title}</span>
              <span className="flex-shrink-0 rounded-[var(--radius-sm)] px-1 text-[11px] font-semibold leading-4"
                style={{ color: priorityVisual(t.priority).fg, background: priorityVisual(t.priority).bg }}>
                {priorityVisual(t.priority).label}
              </span>
              <RecordKey value={`${t.project_prefix}-${t.number}`} />
            </Link>
          ))}

          {hiddenAllDay > 0 && moreButton(hiddenAllDay, moreAllDayLabel(hiddenAllDay), 'day-all-day-more')}
        </div>
      )}

      {/* Reminders section */}
      {hasReminders && (
        <div data-testid="day-reminders" className="min-w-0 p-3 space-y-1.5">
          <span className="deft-label">
            Reminders <span aria-hidden>{'\u00B7'}</span> {allReminders.length}
          </span>

          {shownReminders.map((r) => (
            <div key={r.id} className="flex min-w-0 items-center gap-2 py-1">
              <Bell size={14} strokeWidth={1.5} aria-hidden="true" className="flex-shrink-0" style={{ color: ITEM_COLORS.reminder }} />
              <span className="deft-num flex-shrink-0 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>{formatEventTime(r.remind_at)}</span>
              <span className="min-w-0 break-words text-[13px] line-clamp-2" style={{ color: 'var(--on-surface)' }}>{r.message}</span>
            </div>
          ))}

          {hiddenReminders > 0 && moreButton(hiddenReminders, `${hiddenReminders} more ${hiddenReminders === 1 ? 'reminder' : 'reminders'}`, 'day-reminders-more')}
        </div>
      )}

      {/* Documents section (polish3 D8) */}
      {hasNotes && (
        <div data-testid="day-documents" className="min-w-0 p-3 space-y-1.5">
          <span className="deft-label">
            Documents <span aria-hidden>{'\u00B7'}</span> {allNotes.length}
          </span>

          {shownNotes.map((n) => (
            <Link key={n.id} href={calNoteHref(n)}
              className="flex min-w-0 items-center gap-2 py-1 hover:opacity-80" style={allDayRowStyle}>
              <span className="flex-shrink-0 text-[11px]">{n.icon || <FileText size={14} strokeWidth={1.5} aria-hidden="true" style={{ color: 'var(--outline)' }} />}</span>
              <span className="min-w-0 truncate text-[13px]" style={{ color: 'var(--on-surface)' }}>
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
            <div key={h} className="deft-num absolute right-3 text-[11px] leading-[14px]"
              style={{ top: Math.max(0, h * ROW_HEIGHT - 7), color: 'var(--outline)' }}>
              {formatHourLabel(h)}
            </div>
          ))}
        </div>

        <div ref={columnRef} className="flex-1 min-w-0 relative border-l"
          style={{ borderColor: 'var(--ghost-border)', height: 24 * ROW_HEIGHT }}>
          {HOURS.map((h) => (
            <div key={h} className="absolute w-full cursor-pointer hover:bg-[var(--bg-hover)]"
              style={{ top: h * ROW_HEIGHT, height: ROW_HEIGHT, borderTop: '1px solid var(--ghost-border)' }}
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
                <div className="w-2.5 h-2.5 rounded-full -ml-1" style={{ background: 'var(--status-red)' }} />
                <div className="flex-1 h-px" style={{ background: 'var(--status-red)' }} />
              </div>
            </div>
          )}

          {timedEvents.map(({ event: e, durationMin }, index) => {
            const startTime = formatEventTime(e.metadata.start);
            const tint = getEventTint(e.source);
            const place = placements[index];
            // Folded into a "+N more" box (a group with more events than fit side by side).
            if (!place) return null;
            const timeText = eventTimeRange(e);
            const name = eventName(e.title, timeText, e.metadata);
            const shortStart = durationMin >= START_TIME_FROM_MIN && eventDayKey(e) === dateKey ? shortTime(startTime) : null;
            // A narrow box keeps 2 px above and below, so its title gets the lines.
            const narrowLines = narrowTitleLines(place.height, shortStart ? 18 : 4);
            // A wide box's side padding; a narrow one keeps 4 px beside its edge.
            const wide = place.columns > 2 ? '@min-[136px]:px-1.5' : '@min-[136px]:px-3';
            const start = shortStart && (
              <span data-event-start="" className="deft-num block whitespace-nowrap text-[11px] leading-[14px] @min-[136px]:hidden" style={{ color: 'var(--on-surface-variant)' }}>
                {shortStart}
              </span>
            );
            // Polish3 D8 (b): a box too short for the title and the time on two lines reads on one (title · time).
            if (place.height < TWO_LINE_MIN_HEIGHT) {
              return (
                <button type="button" key={eventKey(e)} data-testid="day-event" data-compact="" aria-label={name} title={name}
                  className="deft-cal-item absolute flex items-center rounded-[var(--radius-sm)] overflow-hidden text-left cursor-pointer hover:opacity-90 z-[1]"
                  style={{ top: place.top, height: place.height, ...boxPlacement(place), ...eventFill(tint) }}
                  onClick={() => onEventClick?.(e)}>
                  <span className="@container block w-full min-w-0">
                    <span className={`flex min-w-0 flex-col pl-1 pr-0.5 @min-[136px]:flex-row @min-[136px]:items-baseline @min-[136px]:gap-1.5 @min-[136px]:whitespace-nowrap ${wide}`}>
                      <span data-event-title="" className="line-clamp-[var(--narrow-lines)] min-w-0 text-[11px] font-medium leading-[14px] [overflow-wrap:anywhere] @min-[136px]:block @min-[136px]:truncate @min-[136px]:text-[13px] @min-[136px]:leading-[18px]" style={{ color: 'var(--on-surface)', '--narrow-lines': narrowLines } as CSSProperties}>
                        <EventDot tint={tint} />{e.title}
                      </span>
                      {start}
                      <span aria-hidden className="hidden flex-shrink-0 text-[11px] @min-[136px]:block" style={{ color: 'var(--on-surface-variant)' }}>·</span>
                      <span data-event-time="" className="deft-num hidden min-w-0 shrink-[0.25] truncate text-[11px] @min-[136px]:block" style={{ color: 'var(--on-surface-variant)' }}>
                        {timeText}
                      </span>
                    </span>
                  </span>
                </button>
              );
            }
            // As many title lines as leave the time its line (8 px of padding, 15 px for the time, 18 px a line). The place
            // and the count come after: what has no room wraps into a column outside the box, whole or not at all.
            const titleLines = Math.max(1, Math.floor((place.height - 23) / 18));
            return (
              <button type="button" key={eventKey(e)} data-testid="day-event" aria-label={name} title={name}
                className="deft-cal-item absolute flex flex-col items-stretch justify-start rounded-[var(--radius-sm)] overflow-hidden text-left cursor-pointer hover:opacity-90 z-[1]"
                style={{ top: place.top, height: place.height, ...boxPlacement(place), ...eventFill(tint) }}
                onClick={() => onEventClick?.(e)}>
                <span className="@container block w-full min-w-0">
                  <span className={`block py-0.5 pl-1 pr-0.5 @min-[136px]:flex @min-[136px]:h-[var(--box-height)] @min-[136px]:flex-col @min-[136px]:flex-wrap @min-[136px]:content-start @min-[136px]:gap-x-8 @min-[136px]:overflow-hidden @min-[136px]:py-1 ${wide}`}
                    style={{ '--box-height': `${place.height}px` } as CSSProperties}>
                    <span data-event-title="" className="line-clamp-[var(--narrow-lines)] text-[11px] font-medium leading-[14px] [overflow-wrap:anywhere] @min-[136px]:line-clamp-[var(--title-lines)] @min-[136px]:w-full @min-[136px]:text-[13px] @min-[136px]:leading-[18px]"
                      style={{ color: 'var(--on-surface)', '--narrow-lines': narrowLines, '--title-lines': titleLines } as CSSProperties}>
                      <EventDot tint={tint} />{e.title}
                    </span>
                    {start}
                    <span data-event-time="" className="deft-num hidden truncate text-[11px] leading-[15px] @min-[136px]:block @min-[136px]:w-full" style={{ color: 'var(--on-surface-variant)' }}>
                      {timeText}
                    </span>
                    {e.metadata?.location && (
                      <span data-event-place="" className="hidden items-center gap-1 text-[11px] leading-[14px] mt-0.5 @min-[136px]:flex @min-[136px]:w-full"
                        style={{ color: 'var(--on-surface-variant)' }}>
                        <MapPin size={11} aria-hidden="true" />
                        {e.metadata.location}
                      </span>
                    )}
                    {e.metadata?.attendees?.length > 0 && (
                      <span data-event-count="" className="hidden text-[11px] leading-[14px] mt-0.5 @min-[136px]:block @min-[136px]:w-full" style={{ color: 'var(--on-surface-variant)' }}>
                        {plural(e.metadata.attendees.length, 'attendee')}
                      </span>
                    )}
                  </span>
                </span>
              </button>
            );
          })}

          {more.map((box) => {
            const first = timedEvents[box.indices[0]!]!.event;
            const label = moreEventsLabel(box.indices.length, startOnDay(first, dateKey));
            // Its size follows the plan's 44 px target rule: at least 44 px wide everywhere (the column cap,
            // and minWidth below), and 44 px tall on coarse pointers and narrow screens (the layout's touch
            // floor). On a fine pointer its height follows the event boxes' desktop floor, like every other target.
            return (
              <button key={`more-${box.indices.join('-')}`} type="button" data-testid="day-event-more"
                aria-label={label} title={label}
                className="absolute z-[1] flex items-start justify-center overflow-hidden rounded-[var(--radius-sm)] border px-1 py-1.5 text-center text-[11px] font-semibold leading-tight hover:brightness-95"
                style={{
                  top: box.top,
                  height: box.height,
                  left: `calc(${(box.column * 100) / box.columns}% + 4px)`,
                  width: `calc(${100 / box.columns}% - 8px)`,
                  minWidth: 44,
                  color: 'var(--on-surface)',
                  background: 'var(--surface-container-high)',
                  borderColor: 'var(--ghost-border)',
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

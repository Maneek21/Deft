// ═══ Shared Calendar Types & Helpers ═══

import { dateKeyInUserTimezone, formatCalendarDateLong, formatDateTime, formatEventTime } from '@/lib/time';
import { legacyNotesHref } from '@/lib/legacy-notes-redirect';
import { dueDateKey } from './due-date';
import { eventKey, shortDay } from './event-repeat';

export type CalTask = {
  id: string; number: number; title: string; status: string; priority: string;
  due_date: string; project_prefix: string; project_color: string | null;
};

export type CalEvent = {
  id: string; title: string; body?: string | null; event_type: string; url: string | null;
  timestamp: string; metadata: any; source: string;
  /** Meeting notes linked to the event that the viewer can open (M2). */
  documents?: Array<{ id: string; title: string }>;
  /** False when the viewer is an attendee of someone else's event: read-only. */
  viewer_is_owner?: boolean;
  /** True when the viewer is on someone else's event and can say yes, maybe or no. */
  viewer_can_reply?: boolean;
  /** Set when the event meets in a channel: that channel, or null when the viewer can't open it. */
  meeting_channel?: { id: string; name: string | null } | null;
  /** One date of an event that repeats: which, and the first date, which an edit changes. */
  event_date?: string;
  series?: { start: string; end: string | null };
};

/** `legacy`: the id is an old note id (from the API's `notes` key), not a document id. */
export type CalNote = { id: string; title: string; icon: string | null; created_at: string; legacy?: boolean };

/** Documents open at /d/<id>; an old note id goes through the /notes redirect. */
export function calNoteHref(note: Pick<CalNote, 'id' | 'legacy'>): string {
  return note.legacy ? legacyNotesHref(note.id) : `/d/${note.id}`;
}

export type CalReminder = { id: string; message: string; remind_at: string; is_sent: boolean };

export type DayBucket = { tasks: CalTask[]; events: CalEvent[]; notes: CalNote[]; reminders: CalReminder[] };

/** `documents` are the notes of the day (documents since the move, F16); `notes` stays for an older API. */
export type CalendarData = { tasks: CalTask[]; events: CalEvent[]; documents?: CalNote[]; notes?: CalNote[]; reminders?: CalReminder[] };

export type CalendarView = 'month' | 'week' | 'day';

export type CalBrief = {
  id: string;
  event_id: string;
  brief_text: string;
  created_at: string;
  generator?: 'agent' | 'fallback' | 'native' | null;
  /** The date a repeating event's brief is for. */
  event_date?: string | null;
};

/** The brief of an entry of the calendar: a repeating event has one at a time, for one of its dates. */
export function briefFor(briefs: Map<string, CalBrief> | undefined, event: Pick<CalEvent, 'id' | 'event_date'>): CalBrief | undefined {
  const brief = briefs?.get(event.id);
  return brief && (!event.event_date || brief.event_date === event.event_date) ? brief : undefined;
}

// ═══ Constants ═══

export const CAL_DAYS_SHORT = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
export const CAL_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const HOURS = Array.from({ length: 24 }, (_, i) => i);

/**
 * What tells the calendar's sources apart (170): the six fixed tint pairs of globals.css. They never follow the
 * highlight a person picks, and a title or time always sits beside them.
 */
const tint = (n: 1 | 2 | 3 | 4 | 5 | 6) => ({ fg: `var(--person-tint-${n}-fg)`, bg: `var(--person-tint-${n}-bg)` });
export type ItemTint = ReturnType<typeof tint>;

export const ITEM_TINTS = {
  // Deft's own events are the mark of events everywhere: the day list's heading, the phone's dots, Home.
  event: tint(2),
  eventNative: tint(2),
  eventIcs: tint(3),
  eventGoogle: tint(6),
  task: tint(5),
  note: tint(1),
  reminder: tint(4),
};

/** The mark of each source: its dot or bar. */
export const ITEM_COLORS: Record<keyof typeof ITEM_TINTS, string> = {
  event: ITEM_TINTS.event.fg,
  eventNative: ITEM_TINTS.eventNative.fg,
  eventIcs: ITEM_TINTS.eventIcs.fg,
  eventGoogle: ITEM_TINTS.eventGoogle.fg,
  task: ITEM_TINTS.task.fg,
  note: ITEM_TINTS.note.fg,
  reminder: ITEM_TINTS.reminder.fg,
};

// ═══ Helpers ═══

export function toDateKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** The day after a YYYY-MM-DD day; what is no such day, as while a year is typed, stays as it is. */
export const dayAfter = (dateKey: string): string => {
  const next = new Date(Date.parse(dateKey) + 86_400_000);
  return Number.isNaN(next.getTime()) ? dateKey : next.toISOString().slice(0, 10);
};

export function buildMonthGrid(firstOfMonth: Date): Date[] {
  const startDow = firstOfMonth.getDay();
  const gridStart = new Date(firstOfMonth);
  gridStart.setDate(gridStart.getDate() - startDow);
  const cells: Date[] = [];
  for (let i = 0; i < 42; i++) {
    const d = new Date(gridStart);
    d.setDate(gridStart.getDate() + i);
    cells.push(d);
  }
  return cells;
}

export function buildWeekDates(dateInWeek: Date): Date[] {
  const d = new Date(dateInWeek);
  const dow = d.getDay();
  d.setDate(d.getDate() - dow); // Sunday
  const days: Date[] = [];
  for (let i = 0; i < 7; i++) {
    const day = new Date(d);
    day.setDate(d.getDate() + i);
    days.push(day);
  }
  return days;
}

/** Deft's own events carry `allDay`, subscribed calendars `all_day`. */
export function isAllDayEvent(event: Pick<CalEvent, 'metadata'>): boolean {
  return event.metadata?.allDay === true || event.metadata?.all_day === true;
}

function isDateOnlyEvent(event: Pick<CalEvent, 'timestamp' | 'metadata'>): boolean {
  return isAllDayEvent(event) && /T00:00:00(\.0+)?Z$/.test(event.timestamp);
}

/**
 * The day an event is on. An all-day event is stored at midnight UTC of its
 * date and is on that date in every time zone; any other is on the viewer's day.
 */
export function eventDayKey(event: Pick<CalEvent, 'timestamp' | 'metadata'>): string {
  if (isDateOnlyEvent(event)) return event.timestamp.slice(0, 10);
  return dateKeyInUserTimezone(event.timestamp);
}

const DAY_MS = 86_400_000;

// All-day dates use UTC midnight as a date label. Step through those labels so
// daylight saving changes never repeat or skip a date.
function allDayEnd(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(T00:00:00(\.0+)?Z)?$/.test(value)) return null;
  const day = value.slice(0, 10);
  const date = new Date(day);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(day) ? date.getTime() : null;
}

type EventTimes = Pick<CalEvent, 'timestamp' | 'metadata'>;

/**
 * The first and the last day an event is on. An all-day event ends the day
 * before its end; any other is on the viewer's days, and an end at midnight
 * does not take in the day it begins. Without a usable end it is one day.
 */
export function eventDays(event: EventTimes): { first: string; last: string } {
  const first = eventDayKey(event);
  const start = Date.parse(isDateOnlyEvent(event) ? first : event.timestamp);
  if (isDateOnlyEvent(event)) {
    const end = allDayEnd(event.metadata?.end);
    return { first, last: end !== null && end > start ? new Date(end - DAY_MS).toISOString().slice(0, 10) : first };
  }
  const end = Date.parse(event.metadata?.end ?? '');
  return { first, last: end > start ? dateKeyInUserTimezone(new Date(end - 1)) : first };
}

/** "Friday, March 12, 2027", or the first and the last day of a longer event. */
export function eventDaysLabel(event: EventTimes): string {
  const { first, last } = eventDays(event);
  return first === last ? formatCalendarDateLong(first) : `${formatCalendarDateLong(first)} – ${formatCalendarDateLong(last)}`;
}

/** "10:00 AM – 11:00 AM" or "All day"; an event of several days has the days with it. */
export function eventTimeRange(event: EventTimes): string {
  const { first, last } = eventDays(event);
  const start = event.metadata?.start || event.timestamp;
  const end = event.metadata?.end;
  if (isAllDayEvent(event)) return first === last ? 'All day' : `${shortDay(first, false)} – ${shortDay(last, false)}, all day`;
  if (first !== last) return `${formatDateTime(start)} – ${formatDateTime(end)}`;
  return `${formatEventTime(start)}${end && Number.isFinite(Date.parse(end)) ? ` – ${formatEventTime(end)}` : ''}`;
}

/** What an event says of its time on one of its days: its start, "Until 4:00 PM" on a later last day, or "All day". */
export function eventTimeOnDay(event: EventTimes, day: string): string {
  if (isAllDayEvent(event)) return 'All day';
  if (eventDayKey(event) === day) return formatEventTime(event.metadata?.start || event.timestamp);
  return dateKeyInUserTimezone(event.metadata.end) === day ? `Until ${formatEventTime(event.metadata.end)}` : 'All day';
}

/** Above the hours of a day rather than in them: an all-day event, one without a start, and one of a day or longer. */
export function isAboveHours(event: EventTimes): boolean {
  const { start, end } = event.metadata ?? {};
  return isAllDayEvent(event) || !start || Date.parse(end) - Date.parse(start) >= DAY_MS;
}

export function bucketByDay(data: CalendarData, visible?: { from: Date; to: Date }): Map<string, DayBucket> {
  const buckets = new Map<string, DayBucket>();
  const ensure = (k: string) => {
    if (!buckets.has(k)) buckets.set(k, { tasks: [], events: [], notes: [], reminders: [] });
    return buckets.get(k)!;
  };
  for (const t of data.tasks) {
    // A due date is a calendar date, the same in every time zone (lib/due-date.ts).
    const key = dueDateKey(t.due_date);
    if (!key) continue;
    ensure(key).tasks.push(t);
  }
  const from = visible ? Date.parse(toDateKey(visible.from)) : -Infinity;
  const until = visible ? Date.parse(toDateKey(visible.to)) : Infinity;
  const seen = new Set<string>();
  for (const e of data.events) {
    // An outside calendar's event is one row, however often it was read.
    if (e.source === 'ics') {
      if (seen.has(eventKey(e))) continue;
      seen.add(eventKey(e));
    }
    const { first, last } = eventDays(e);
    if (first === last) {
      ensure(first).events.push(e);
      continue;
    }
    const begin = Math.max(Date.parse(first), from);
    // Even without a view, bound work to the API's 45 days plus both partial days.
    const stop = Math.min(until, begin + 46 * DAY_MS, Date.parse(last));
    for (let day = begin; day <= stop; day += DAY_MS) {
      ensure(new Date(day).toISOString().slice(0, 10)).events.push(e);
    }
  }
  for (const n of data.documents ?? []) {
    ensure(dateKeyInUserTimezone(n.created_at)).notes.push({ ...n, legacy: false });
  }
  for (const n of data.notes ?? []) {
    ensure(dateKeyInUserTimezone(n.created_at)).notes.push({ ...n, legacy: true });
  }
  for (const r of (data.reminders || [])) {
    ensure(dateKeyInUserTimezone(r.remind_at)).reminders.push(r);
  }
  return buckets;
}

export const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** What a day holds, in words, leaving out what it has none of; null on a day with nothing. */
export function daySummary(bucket: DayBucket | null | undefined): string | null {
  if (!bucket) return null;
  const parts = ([
    [bucket.events.length, 'event'],
    [bucket.tasks.length, 'task'],
    [bucket.notes.length, 'document'],
    [bucket.reminders.length, 'reminder'],
  ] as const).filter(([count]) => count > 0).map(([count, word]) => plural(count, word));
  return parts.length > 0 ? parts.join(', ') : null;
}

export function getEventTint(source: string): ItemTint {
  if (source === 'native') return ITEM_TINTS.eventNative;
  if (source === 'ics') return ITEM_TINTS.eventIcs;
  if (source === 'google_calendar') return ITEM_TINTS.eventGoogle;
  return ITEM_TINTS.event;
}

export function getEventSourceLabel(event: Pick<CalEvent, 'source' | 'metadata'>): string {
  const metadata = (event.metadata ?? {}) as Record<string, unknown>;
  if (event.source === 'native') return 'Deft event';
  if (event.source === 'ics') {
    const label = typeof metadata.ics_label === 'string' && metadata.ics_label.trim()
      ? metadata.ics_label.trim()
      : typeof metadata.calendarName === 'string' && metadata.calendarName.trim()
        ? metadata.calendarName.trim()
        : null;
    return label ? `ICS feed: ${label}` : 'ICS feed';
  }
  if (event.source === 'google_calendar') return 'Imported calendar';
  return event.source.replace(/_/g, ' ');
}

export function getDateRangeForView(view: CalendarView, anchor: Date): { from: Date; to: Date } {
  if (view === 'month') {
    const grid = buildMonthGrid(anchor);
    const from = new Date(grid[0]);
    from.setHours(0, 0, 0, 0);
    const to = new Date(grid[grid.length - 1]);
    to.setHours(23, 59, 59, 999);
    return { from, to };
  }
  if (view === 'week') {
    const week = buildWeekDates(anchor);
    const from = new Date(week[0]);
    from.setHours(0, 0, 0, 0);
    const to = new Date(week[6]);
    to.setHours(23, 59, 59, 999);
    return { from, to };
  }
  // day
  const from = new Date(anchor);
  from.setHours(0, 0, 0, 0);
  const to = new Date(anchor);
  to.setHours(23, 59, 59, 999);
  return { from, to };
}

/** Format hour number to label: 0 → "12 AM", 13 → "1 PM" */
export function formatHourLabel(hour: number): string {
  if (hour === 0) return '12 AM';
  if (hour < 12) return `${hour} AM`;
  if (hour === 12) return '12 PM';
  return `${hour - 12} PM`;
}

/**
 * A `?date=YYYY-MM-DD` value as that day at local midnight. `new Date('2026-12-10')`
 * is UTC midnight, which is 9 Dec west of UTC. Returns null for anything that
 * is not a real calendar date (2026-02-30 included).
 */
export function parseCalendarDateParam(value: string | null): Date | null {
  const match = value ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day ? date : null;
}

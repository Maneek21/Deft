// ═══ Shared Calendar Types & Helpers ═══

import { dateKeyInUserTimezone } from '@/lib/time';
import { legacyNotesHref } from '@/lib/legacy-notes-redirect';
import { dueDateKey } from './due-date';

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

// ICS dates use UTC midnight as a date label. Step through those labels so
// daylight saving changes never repeat or skip a date.
function icsEndDay(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(T00:00:00(\.0+)?Z)?$/.test(value)) return null;
  const day = value.slice(0, 10);
  const date = new Date(day);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(day) ? date.getTime() : null;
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
  const dayMs = 86_400_000;
  const from = visible ? Date.parse(toDateKey(visible.from)) : -Infinity;
  const until = visible ? Date.parse(toDateKey(visible.to)) + dayMs : Infinity;
  const seen = new Set<string>();
  for (const e of data.events) {
    if (e.source !== 'ics' || !isDateOnlyEvent(e)) {
      ensure(eventDayKey(e)).events.push(e);
      continue;
    }
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    const start = Date.parse(e.timestamp);
    const end = icsEndDay(e.metadata?.end);
    const first = Math.max(start, from);
    // Even without a view, bound work to the API's 45 days plus both partial days.
    const stop = Math.min(until, first + 47 * dayMs, end !== null && end > start ? end : start + dayMs);
    for (let day = first; day < stop; day += dayMs) {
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

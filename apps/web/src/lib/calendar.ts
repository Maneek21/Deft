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
};

// ═══ Constants ═══

export const CAL_DAYS_SHORT = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
export const CAL_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const HOURS = Array.from({ length: 24 }, (_, i) => i);

export const ITEM_COLORS = {
  event: '#22c55e',
  eventNative: '#14b8a6',
  eventIcs: '#8b5cf6',
  eventGoogle: '#22c55e',
  task: '#3b82f6',
  note: '#f97316',
  reminder: '#a855f7',
} as const;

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

/**
 * The day an event is on. An all-day event is stored at midnight UTC of its
 * date and is on that date in every time zone; any other is on the viewer's day.
 */
export function eventDayKey(event: Pick<CalEvent, 'timestamp' | 'metadata'>): string {
  if (isAllDayEvent(event) && /T00:00:00(\.0+)?Z$/.test(event.timestamp)) return event.timestamp.slice(0, 10);
  return dateKeyInUserTimezone(event.timestamp);
}

export function bucketByDay(data: CalendarData): Map<string, DayBucket> {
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
  for (const e of data.events) {
    ensure(eventDayKey(e)).events.push(e);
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

export function getEventSourceColor(source: string): string {
  if (source === 'native') return ITEM_COLORS.eventNative;
  if (source === 'ics') return ITEM_COLORS.eventIcs;
  if (source === 'google_calendar') return ITEM_COLORS.eventGoogle;
  return ITEM_COLORS.event;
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

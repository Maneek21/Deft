// The times an AI app or an agent sends to the calendar tools, and the times it gets back.
//
// A time without an offset ("2026-12-25T10:00") is a wall clock in the reader's
// saved time zone, never the server's. A time with an offset or Z is exact. An
// all-day event is stored at midnight UTC of its date (task-dates.ts), so its
// dates are never moved by a zone.
import { and, gte, lt, lte, or, sql, type SQL } from 'drizzle-orm';
import { events } from '@deft/db/schema';
import { instantOf, wallClock } from './ics-series.js';
import { dateOnlyEventSql, type SavedTimezone } from './task-dates.js';

const DAY = 86_400_000;
const LOCAL_TIME = /^(\d{4}-\d{2}-\d{2})(?:[Tt ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?))?$/;
const EXACT_TIME = /\d{1,2}:\d{2}.*?(?:Z|GMT|UTC|[+-]\d{2}:?\d{2})$/i;

/** `wall` is the clock as written, as if it were UTC; null when the text named an exact moment. */
export type CalendarTime = { instant: Date; wall: number | null };

export function readCalendarTime(value: unknown, zone: string): CalendarTime | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text.length > 64) return null;
  const local = LOCAL_TIME.exec(text);
  if (!local) {
    const instant = new Date(EXACT_TIME.test(text) ? text : NaN);
    return Number.isNaN(instant.getTime()) ? null : { instant, wall: null };
  }
  const day = Date.parse(local[1]!);
  // Date.parse rolls February 30 into March; such a date is refused.
  if (Number.isNaN(day) || !new Date(day).toISOString().startsWith(local[1]!)) return null;
  const wall = Date.parse(`${local[1]}T${local[2] ?? '00:00'}Z`);
  if (Number.isNaN(wall)) return null;
  const seconds = Math.floor(wall / 1000) * 1000;
  return { instant: new Date(instantOf(seconds, zone) + (wall - seconds)), wall };
}

/** One end of an event. All day, a time without an offset is its date, and an end during a day includes that day. */
export function readEventTime(value: unknown, zone: string, side: 'start' | 'end', allDay: boolean): Date | null {
  const time = readCalendarTime(value, zone);
  if (!time || !allDay || time.wall === null) return time?.instant ?? null;
  const day = Math.floor(time.wall / DAY) * DAY;
  return new Date(side === 'end' && time.wall > day ? day + DAY : day);
}

/** Events that start in a range. An all-day event is compared by its date where the range is a local time. */
export function eventsStartingInSql(from: CalendarTime | null, until: CalendarTime | null): SQL {
  const firstDay = from && (from.wall === null ? from.instant : new Date(Math.floor(from.wall / DAY) * DAY));
  return or(
    and(sql`${dateOnlyEventSql} is true`,
      firstDay ? gte(events.timestamp, firstDay) : undefined,
      until ? until.wall === null ? lte(events.timestamp, until.instant) : lt(events.timestamp, new Date(until.wall)) : undefined),
    and(sql`${dateOnlyEventSql} is not true`,
      from ? gte(events.timestamp, from.instant) : undefined,
      until ? lte(events.timestamp, until.instant) : undefined),
  )!;
}

/** `2026-12-25T10:00:00+05:30` */
export function localIso(instant: Date, zone: string): string {
  const ms = Math.floor(instant.getTime() / 1000) * 1000;
  const wall = wallClock(ms, zone);
  const minutes = Math.round((wall - ms) / 60_000);
  const two = (n: number) => String(Math.floor(n)).padStart(2, '0');
  const offset = `${minutes < 0 ? '-' : '+'}${two(Math.abs(minutes) / 60)}:${two(Math.abs(minutes) % 60)}`;
  return `${new Date(wall).toISOString().slice(0, 19)}${offset}`;
}

const dayWords = (wall: number) => new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric',
}).format(wall);

/** The time zone a tool used, and a sentence when it is not the person's own. */
export function timeZoneFacts(used: SavedTimezone) {
  if (used.time_zone_source === 'profile') return used;
  return { ...used, time_zone_note: used.time_zone_source === 'workspace'
    ? 'The person has no time zone in their profile, so the workspace time zone was used.'
    : 'No time zone is set in the profile or the workspace, so UTC was used.' };
}

/** When an event is, on the reader's clock. A stored time without an offset is UTC, as the column is. */
export function eventWhen(event: { timestamp?: Date | string | null; metadata?: unknown }, used: SavedTimezone) {
  const metadata = (event.metadata && typeof event.metadata === 'object' ? event.metadata : {}) as Record<string, unknown>;
  const stored = (value: unknown) => value instanceof Date ? value : readCalendarTime(value, 'UTC')?.instant ?? null;
  const start = stored(metadata.start) ?? stored(event.timestamp);
  if (!start) return null;
  const end = stored(metadata.end);
  const zone = used.time_zone;
  if ((metadata.allDay === true || metadata.all_day === true) && start.getTime() % DAY === 0) {
    // The stored end is the day after the last one.
    const last = Math.max(start.getTime(), (end?.getTime() ?? 0) - 1);
    const days = dayWords(start.getTime()) + (last - start.getTime() >= DAY ? ` to ${dayWords(last)}` : '');
    return { text: `${days}, all day`, all_day: true, start: start.toISOString().slice(0, 10), end: end?.toISOString().slice(0, 10) ?? null };
  }
  const clock = (wall: number) => new Date(wall).toISOString().slice(11, 16);
  const from = wallClock(start.getTime(), zone);
  const to = end && wallClock(end.getTime(), zone);
  const until = to === null ? '' : ` to ${dayWords(to) === dayWords(from) ? '' : `${dayWords(to)}, `}${clock(to)}`;
  return {
    text: `${dayWords(from)}, ${clock(from)}${until} (${zone})`,
    start: localIso(start, zone), end: end && localIso(end, zone), ...timeZoneFacts(used),
  };
}

// The times an AI app or an agent sends to the calendar tools, and the times it gets back.
//
// A time without an offset ("2026-12-25T10:00") is a wall clock in the reader's
// saved time zone, never the server's; an unknown or empty zone is UTC. A time
// with an offset or Z is exact. An all-day event is stored at midnight UTC of
// its date (task-dates.ts), so its dates are never moved by a zone.
import { and, gte, lt, lte, or, sql, type SQL } from 'drizzle-orm';
import { events } from '@deft/db/schema';
import { isDateOnly, seriesDatesDuring, type SeriesDay, type SeriesRange } from './event-repeat.js';
import { instantOf, wallClock, zoneFormat } from './ics-series.js';
import { dateOnlyEventSql, dateOnlyLastsPastSql, lastsPastSql, type SavedTimezone } from './task-dates.js';

const DAY = 86_400_000;
const LOCAL_TIME = /^(\d{4}-\d{2}-\d{2})(?:[Tt ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?))?$/;
const EXACT_TIME = /\d{1,2}:\d{2}.*?(?:Z|GMT|UTC|[+-]\d{2}:?\d{2})$/i;
const YEAR_1000 = Date.UTC(1000, 0, 1);
const YEAR_10000 = Date.UTC(10_000, 0, 1);

const knownZone = (zone: string | null | undefined) => zone && zoneFormat(zone) ? zone : 'UTC';
const fourDigits = (time: number) => time >= YEAR_1000 && time < YEAR_10000;
/** Only years 1000 to 9999, in UTC and on the reader's clock: they are written with four digits. */
const inYears = (instant: number, zone: string) => fourDigits(instant) && fourDigits(wallClock(instant, zone));

/** Date.parse rolls February 30 into March; the day as written, at noon, shows it. */
function dayExists(text: string): boolean {
  const noon = new Date(text.replace(/\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?/, '12:00').replace(/(?:(?:GMT|UTC)?[+-]\d{2}:?\d{2}|GMT|UTC|Z)$/i, 'Z'));
  return !(noon.getUTCDate() <= 3 && /(?<!\d)(?:29|30|31)(?!\d)/.test(text.replace(/\d{1,2}:\d{2}.*$/, '')));
}

/** `wall` is the clock as written, as if it were UTC; null when the text named an exact moment. */
export type CalendarTime = { instant: Date; wall: number | null };

export function readCalendarTime(value: unknown, savedZone: string): CalendarTime | null {
  if (typeof value !== 'string') return null;
  const zone = knownZone(savedZone);
  const text = value.trim();
  if (text.length > 64) return null;
  const local = LOCAL_TIME.exec(text);
  if (!local) {
    const instant = new Date(EXACT_TIME.test(text) && dayExists(text) ? text : NaN);
    return Number.isNaN(instant.getTime()) || !inYears(instant.getTime(), zone) ? null : { instant, wall: null };
  }
  const day = Date.parse(local[1]!);
  if (Number.isNaN(day) || !new Date(day).toISOString().startsWith(local[1]!)) return null;
  const wall = Date.parse(`${local[1]}T${local[2] ?? '00:00'}Z`);
  if (Number.isNaN(wall) || wall < YEAR_1000) return null;
  const seconds = Math.floor(wall / 1000) * 1000;
  const instant = instantOf(seconds, zone) + (wall - seconds);
  return inYears(instant, zone) ? { instant: new Date(instant), wall } : null;
}

/** One end of an event. All day, a time without an offset is its date, and an end during a day includes that day. */
export function readEventTime(value: unknown, zone: string, side: 'start' | 'end', allDay: boolean): Date | null {
  const time = readCalendarTime(value, zone);
  if (!time || !allDay || time.wall === null) return time?.instant ?? null;
  const day = Math.floor(time.wall / DAY) * DAY;
  const date = side === 'end' && time.wall > day ? day + DAY : day;
  return inYears(date, 'UTC') ? new Date(date) : null;
}

/** The day `from` is on, on the reader's clock: where an all-day event is looked for. */
const dayOfTime = (from: CalendarTime, zone: string): Date =>
  new Date(Math.floor((from.wall ?? wallClock(from.instant.getTime(), knownZone(zone))) / DAY) * DAY);

/**
 * The dates of all-day events in a range, from `from` up to, but not at, `to`: each day on the reader's clock that the
 * range has a part of. The day of `from` is always one of them, also when the range is a single moment.
 */
function datesAsked(from: CalendarTime | null, until: CalendarTime | null, zone: string): { from: Date | null; to: Date | null } {
  const first = from && dayOfTime(from, zone);
  if (!until) return { from: first, to: null };
  // An end before the start is no time, also on one day.
  if (from && until.instant < from.instant) return { from: first, to: first };
  // The second before an exact end, plus one: at midnight the clock can be put forward or back.
  const end = until.wall ?? wallClock(until.instant.getTime() - 1, knownZone(zone)) + 1000;
  const to = first ? Math.max(end, first.getTime() + 1) : end;
  return { from: first, to: new Date(to) };
}

/** Events that start in a range. An all-day event is compared by its date, on the reader's clock. */
export function eventsStartingInSql(from: CalendarTime | null, until: CalendarTime | null, zone: string): SQL {
  const dates = datesAsked(from, until, zone);
  return or(
    and(sql`${dateOnlyEventSql} is true`,
      dates.from ? gte(events.timestamp, dates.from) : undefined,
      dates.to ? lt(events.timestamp, dates.to) : undefined),
    and(sql`${dateOnlyEventSql} is not true`,
      from ? gte(events.timestamp, from.instant) : undefined,
      until ? lte(events.timestamp, until.instant) : undefined),
  )!;
}

/** Events that began before `from` and last past it. An all-day event is there on each of its days, on the reader's clock. */
export function eventsLastingIntoSql(from: CalendarTime, zone: string): SQL {
  const day = dayOfTime(from, zone);
  return or(
    and(sql`${dateOnlyEventSql} is true`, lte(events.timestamp, day),
      or(gte(events.timestamp, day), dateOnlyLastsPastSql(day.toISOString().slice(0, 10)))),
    and(sql`${dateOnlyEventSql} is not true`, lt(events.timestamp, from.instant), lastsPastSql(from.instant)),
  )!;
}

/** The dates of a repeating event in a range, with those that began before it and last into it. */
export function seriesDatesIn(event: Parameters<SeriesRange>[0], from: CalendarTime, until: CalendarTime, zone: string, limit: number): SeriesDay[] {
  const range = seriesRange(from, until, zone)(event);
  return seriesDatesDuring(event, range.from!, range.to!, limit);
}

/** The same range for the dates of a repeating event (lib/event-repeat.ts): all day by the date, else by the instant. */
export function seriesRange(from: CalendarTime | null, until: CalendarTime | null, zone: string): SeriesRange {
  const dates = datesAsked(from, until, zone);
  const times = { from: from && from.instant, to: until && new Date(until.instant.getTime() + 1) };
  return (event) => isDateOnly(event) ? dates : times;
}

/** `2026-12-25T10:00:00+05:30` */
export function localIso(instant: Date, savedZone: string): string {
  const zone = knownZone(savedZone);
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
export function timeZoneFacts(saved: SavedTimezone) {
  const used: SavedTimezone = knownZone(saved.time_zone) === saved.time_zone ? saved : { time_zone: 'UTC', time_zone_source: 'default' };
  if (used.time_zone_source === 'profile') return used;
  return { ...used, time_zone_note: used.time_zone_source === 'workspace'
    ? 'The person has no time zone in their profile, so the workspace time zone was used.'
    : 'No time zone is set in the profile or the workspace, so UTC was used.' };
}

/** When an event is, on the reader's clock. A stored time without an offset is UTC, as the column is. */
export function eventWhen(event: { timestamp?: Date | string | null; metadata?: unknown }, used: SavedTimezone) {
  const metadata = (event.metadata && typeof event.metadata === 'object' ? event.metadata : {}) as Record<string, unknown>;
  const zone = knownZone(used.time_zone);
  const stored = (value: unknown) => {
    const time = value instanceof Date ? value : readCalendarTime(value, 'UTC')?.instant;
    return time && inYears(time.getTime(), zone) ? time : null;
  };
  const start = stored(metadata.start) ?? stored(event.timestamp);
  if (!start) return null;
  const end = stored(metadata.end);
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

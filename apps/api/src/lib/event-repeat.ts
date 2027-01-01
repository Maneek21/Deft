// Events that repeat.
//
// A repeating event is one row in `events`: its first date is the row's own
// start and end, and `metadata.repeat` says how it goes on and which dates are
// left out. The dates are worked out when somebody looks, for the time asked
// for. Every reader of the calendar takes the events that do not repeat with
// `notRepeatingSql` and adds the dates of the others with `repeatingEvents`.
//
// A date keeps its day and clock time in the time zone of whoever made the
// event. A monthly event on a day a month does not have falls on that month's
// last day. An all-day event is a day, stored at midnight UTC, in every zone.
import { and, lt, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { events } from '@deft/db/schema';
import { instantOf, REPEAT_DAYS_AHEAD, REPEAT_DAYS_BACK, wallClock } from './ics-series.js';
import { eventEndSql, eventOnDaysSql, isValidTimezone } from './task-dates.js';
import type { db } from './db.js';

const DAY = 86_400_000;
/** For the next date of a series, however far away. */
export const LATEST = new Date(8.64e15);
export const MAX_REPEAT_COUNT = 365;
/** The most dates one series gives at once, whatever time is asked for. */
const MAX_DATES = 1_000;
/** The most dates a series can have left out. */
export const MAX_SKIPPED_DATES = 1_000;

const daySchema = z.string().refine((value) => /^\d{4}-\d{2}-\d{2}$/.test(value)
  && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value, 'Not a date');

/** How a person says an event repeats. No end, an end date (included), or a number of times. */
export const repeatSchema = z.object({
  frequency: z.enum(['daily', 'weekly', 'monthly']),
  until: daySchema.nullable().optional(),
  count: z.number().int().min(1).max(MAX_REPEAT_COUNT).nullable().optional(),
  /** Where the times were chosen. Without it, the person's own time zone. */
  timezone: z.string().max(64).refine(isValidTimezone, 'Unknown time zone').optional(),
}).strict().refine((repeat) => repeat.until == null || repeat.count == null, 'Choose an end date or a number of times');
export type RepeatInput = z.infer<typeof repeatSchema>;

/** `metadata.repeat`. `skipped` holds days in the series' time zone. */
export type EventRepeat = {
  frequency: 'daily' | 'weekly' | 'monthly';
  timezone: string;
  until: string | null;
  count: number | null;
  skipped: string[];
};

const storedSchema = z.object({
  frequency: z.enum(['daily', 'weekly', 'monthly']),
  timezone: z.string().refine(isValidTimezone),
  until: daySchema.nullable(),
  count: z.number().int().min(1).max(MAX_REPEAT_COUNT).nullable(),
  skipped: z.array(daySchema),
});

type EventTimes = { timestamp: Date; metadata: unknown };
/** One date of a series; `date` names it, also after the event's time of day changed. */
export type SeriesDay = { date: string; start: Date; end: Date | null };

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const record = (value: unknown): Record<string, unknown> => isRecord(value) ? value : {};

export function eventRepeat(metadata: unknown): EventRepeat | null {
  const parsed = storedSchema.safeParse(record(metadata).repeat);
  return parsed.success ? parsed.data : null;
}

/** An all-day event: a day at midnight UTC. */
export function isDateOnly(event: EventTimes): boolean {
  const { allDay, all_day } = record(event.metadata);
  return (allDay === true || all_day === true) && event.timestamp.getTime() % DAY === 0;
}

const dayText = (day: number): string => new Date(day).toISOString().slice(0, 10);
const monthsOf = (day: number): number => { const date = new Date(day); return date.getUTCFullYear() * 12 + date.getUTCMonth(); };

/** The series' arithmetic: the day of its nth date (0 is the first), and the start on it. */
function rule(event: EventTimes) {
  const repeat = eventRepeat(event.metadata);
  if (!repeat) return null;
  const zone = isDateOnly(event) ? 'UTC' : repeat.timezone;
  const wall = wallClock(event.timestamp.getTime(), zone);
  const firstDay = Math.floor(wall / DAY) * DAY;
  const step = repeat.frequency === 'daily' ? DAY : 7 * DAY;
  const day = (n: number): number => {
    if (repeat.frequency !== 'monthly') return firstDay + n * step;
    const month = monthsOf(firstDay) + n;
    const [year, index] = [Math.floor(month / 12), month % 12];
    return Math.min(Date.UTC(year, index, new Date(firstDay).getUTCDate()), Date.UTC(year, index + 1, 0));
  };
  /** The number of a date at or just before `at`. */
  const near = (at: number): number => repeat.frequency === 'monthly'
    ? monthsOf(at) - monthsOf(firstDay)
    : Math.floor((at - firstDay) / step);
  const until = repeat.until === null ? Infinity : Date.parse(repeat.until);
  const within = (n: number) => n >= 0 && n < (repeat.count ?? Infinity) && day(n) <= until;
  const startOn = (n: number): number => n === 0 ? event.timestamp.getTime() : instantOf(day(n) + (wall - firstDay), zone) + (event.timestamp.getTime() % 1000);
  return { repeat, zone, firstDay, day, near, within, startOn, skipped: new Set(repeat.skipped) };
}

export function lengthOf(event: EventTimes): number | null {
  const end = Date.parse(String(record(event.metadata).end ?? ''));
  return Number.isNaN(end) ? null : end - event.timestamp.getTime();
}

const dateOf = (day: number, start: number, length: number | null): SeriesDay =>
  ({ date: dayText(day), start: new Date(start), end: length === null ? null : new Date(start + length) });

/** The dates that start from `from` up to, but not at, `to`, at most `limit`. None when the event does not repeat. */
export function seriesDates(event: EventTimes, from: Date, to: Date, limit = MAX_DATES): SeriesDay[] {
  const series = rule(event);
  if (!series) return [];
  const length = lengthOf(event);
  const dates: SeriesDay[] = [];
  // A day of room: the day in the series' zone can differ from the one in UTC.
  for (let n = Math.max(0, series.near(from.getTime() - DAY)); series.within(n) && dates.length < Math.min(limit, MAX_DATES); n += 1) {
    const day = series.day(n);
    if (day - DAY >= to.getTime()) break;
    if (series.skipped.has(dayText(day))) continue;
    const start = series.startOn(n);
    if (start >= to.getTime()) break;
    if (start >= from.getTime()) dates.push(dateOf(day, start, length));
  }
  return dates;
}

/** The date that starts before `before`, nearest to it, or the last of all; null for a series without an end when `before` is left out. */
export function lastSeriesDate(event: EventTimes, before?: Date): SeriesDay | null {
  const series = rule(event);
  if (!series) return null;
  const ends = [
    ...(series.repeat.count === null ? [] : [series.repeat.count - 1]),
    ...(series.repeat.until === null ? [] : [series.near(Date.parse(series.repeat.until))]),
    ...(before ? [series.near(before.getTime() + DAY)] : []),
  ];
  if (ends.length === 0) return null;
  for (let n = Math.min(...ends); n >= 0; n -= 1) {
    const day = series.day(n);
    if (!series.within(n) || series.skipped.has(dayText(day))) continue;
    const start = series.startOn(n);
    if (!before || start < before.getTime()) return dateOf(day, start, lengthOf(event));
  }
  return null;
}

/** The day an instant is on, in the time zone of the series. */
export function dayOfSeries(event: EventTimes, at: Date): string | null {
  const series = rule(event);
  return series && dayText(wallClock(at.getTime(), series.zone));
}

/** The number of the date on `date`, skipped or not; null when the series has none there. */
function numberOn(series: NonNullable<ReturnType<typeof rule>>, date: string): number | null {
  if (!daySchema.safeParse(date).success) return null;
  const n = series.near(Date.parse(date));
  return series.within(n) && series.day(n) === Date.parse(date) ? n : null;
}

/** The series' date on the day `date`, or null: not one of its days, or left out (unless `leftOutToo`). */
export function seriesDateOn(event: EventTimes, date: string, leftOutToo = false): SeriesDay | null {
  const series = rule(event);
  const n = series && numberOn(series, date);
  if (!series || n === null || (!leftOutToo && series.skipped.has(date))) return null;
  return dateOf(series.day(n), series.startOn(n), lengthOf(event));
}

/**
 * Where a day of the series `before` lies in the series `after`, for what is
 * kept by day (the dates left out, meeting notes). With the same rhythm it is
 * the nearest date when the new series has it; otherwise only a day the new series has too.
 * With `pastEnd` the nearest date also counts after the new series' end, so a date left
 * out stays left out when the series is made longer again.
 */
export function movedDate(before: EventTimes, after: EventTimes, pastEnd = false): (date: string) => string | null {
  const [old, next] = [rule(before), rule(after)];
  return (date) => {
    if (!next || !daySchema.safeParse(date).success) return null;
    if (!old || old.repeat.frequency !== next.repeat.frequency) return numberOn(next, date) === null ? null : date;
    const at = Date.parse(date);
    const n = next.near(at);
    const nearest = [n - 1, n, n + 1].sort((a, b) => Math.abs(next.day(a) - at) - Math.abs(next.day(b) - at))[0]!;
    return next.within(nearest) || (pastEnd && nearest >= 0) ? dayText(next.day(nearest)) : null;
  };
}

/** The date of a series to show where only one is: the next, else the last; null when it does not repeat. */
export const nextOrLastDate = (event: EventTimes, now = new Date()): SeriesDay | null =>
  seriesDates(event, now, LATEST, 1)[0] ?? lastSeriesDate(event);

// ─── Reading ─────────────────────────────────────────────────────────────────

/** The condition of the index event_repeating_org_time_idx, word for word, so that PostgreSQL uses it. */
export const repeatingSql: SQL = sql`jsonb_typeof(${events.metadata} -> 'repeat') = 'object'`;
export const notRepeatingSql: SQL = sql`(${repeatingSql}) IS NOT TRUE`;

export type EventRow = typeof events.$inferSelect;
/** A row of `events` as one of its dates: `timestamp`, `metadata.start` and `metadata.end` are that date's. */
export type EventDate<T extends EventTimes = EventRow> = T & { event_date: string; series: { start: string; end: string | null } };

/** `event` as it is on `day`. `series` keeps the first date, which is what an edit changes. */
export function eventOn<T extends EventTimes>(event: T, day: SeriesDay): EventDate<T> {
  const metadata = record(event.metadata);
  return {
    ...event,
    timestamp: day.start,
    metadata: { ...metadata, start: day.start.toISOString(), end: day.end?.toISOString() ?? null },
    event_date: day.date,
    series: { start: event.timestamp.toISOString(), end: typeof metadata.end === 'string' ? metadata.end : null },
  };
}

/** The repeating events `condition` allows. */
export async function repeatingRows(reader: Pick<typeof db, 'select'>, condition: SQL | undefined): Promise<EventRow[]> {
  return reader.select().from(events).where(and(condition, repeatingSql));
}

/** The time asked for, for one event: an all-day event can be asked for by its date. It starts from `from` up to, but not at, `to`. */
export type SeriesRange = (event: EventTimes) => { from: Date | null; to: Date | null };

/** Every date of the repeating events `condition` allows that starts in `range`, earliest first; at most `limit` per event. */
export async function repeatingEvents(
  reader: Pick<typeof db, 'select'>, condition: SQL | undefined, range: SeriesRange, limit?: number,
): Promise<EventDate[]> {
  const rows = await repeatingRows(reader, condition);
  return rows.flatMap((row) => {
    const { from, to } = range(row);
    return seriesDates(row, from ?? row.timestamp, to ?? LATEST, limit).map((day) => eventOn(row, day));
  })
    .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
}

/**
 * Not a series that ended before `day` (YYYY-MM-DD), by its last date or its
 * number of times. The dates are worked out later: a day of room is left for
 * the time zone, and a month counts as 31 days.
 */
export const notEndedSql = (day: string): SQL => sql`(CASE
  WHEN jsonb_typeof(${events.metadata} #> '{repeat,until}') = 'string' THEN ${events.metadata} #>> '{repeat,until}' >= ${dayText(Date.parse(day) - DAY)}
  WHEN jsonb_typeof(${events.metadata} #> '{repeat,count}') = 'number' THEN ${events.timestamp} + interval '1 day' * (1
    + least((${events.metadata} #>> '{repeat,count}')::numeric, ${MAX_REPEAT_COUNT}::int)::int
    * CASE ${events.metadata} #>> '{repeat,frequency}' WHEN 'daily' THEN 1 WHEN 'weekly' THEN 7 ELSE 31 END) >= ${day}::date
  ELSE true END)`;

type Days = { start: Date; end: Date; from: string; to: string };
/** The most events a read of a few days takes, and as many again of those that repeat. */
export const DAYS_ROW_LIMIT = 500;

/**
 * What is on those days, earliest first: the events that do not repeat
 * (eventOnDaysSql, lib/task-dates.ts), and the dates of those that do. `read`
 * takes a condition for each kind, and reads both in one statement with a limit
 * for each (unionAll), so neither takes the room of the other.
 */
export async function eventsOnDays<T extends EventTimes>(days: Days, read: (single: SQL, repeating: SQL) => PromiseLike<T[]>): Promise<Array<T | EventDate<T>>> {
  const began = lt(events.timestamp, new Date(days.end.getTime() + DAY));
  // The last date can last into these days: up to a day by itself, and longer ones are all read.
  const notOver = or(notEndedSql(dayText(Date.parse(days.from) - 2 * DAY)), sql`${eventEndSql} > ${events.timestamp} + interval '1 day'`);
  return datesOnDays(await read(and(notRepeatingSql, eventOnDaysSql(days))!, and(repeatingSql, began, notOver)!), days);
}

/** The dates that start from `from` up to, but not at, `to`, and those that began earlier and last past `from`, at most `limit`. */
export function seriesDatesDuring(event: EventTimes, from: Date, to: Date, limit = MAX_DATES): SeriesDay[] {
  const length = Math.max(0, lengthOf(event) ?? 0);
  return seriesDates(event, new Date(from.getTime() - length), to).filter((day) => day.start >= from || (day.end !== null && day.end > from)).slice(0, limit);
}

/** `rows` with each repeating event as its dates on those days, earliest first. An all-day date is on its days in every time zone. */
export function datesOnDays<T extends EventTimes>(rows: T[], days: Days): Array<T | EventDate<T>> {
  return rows.flatMap((row): Array<T | EventDate<T>> => {
    // As repeatingSql has it: `repeat: null` is an event that does not repeat.
    if (!isRecord(record(row.metadata).repeat)) return [row];
    const dates = isDateOnly(row)
      ? seriesDatesDuring(row, new Date(days.from), new Date(Date.parse(days.to) + DAY))
      : seriesDatesDuring(row, days.start, days.end);
    return dates.map((day) => eventOn(row, day));
  }).sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
}

/** A date as the rows of a raw query are: its columns `keys`, with times as PostgreSQL writes them. */
export function rawRow(event: EventDate, keys?: ReadonlyArray<keyof EventRow>): Record<string, unknown> {
  const row = keys ? { ...Object.fromEntries(keys.map((key) => [key, event[key]])), event_date: event.event_date, series: event.series } : event;
  return Object.fromEntries(Object.entries(row).map(([key, value]) =>
    [key, value instanceof Date ? value.toISOString().replace('T', ' ').replace(/(\.000)?Z$/, '') : value]));
}

/** The instant of a raw row's `timestamp`. */
export const rawTime = (row: { timestamp?: unknown }): number => row.timestamp instanceof Date ? row.timestamp.getTime()
  : Date.parse(`${String(row.timestamp).replace(' ', 'T').replace(/Z$/, '')}Z`);

/** The dates nearest to now, at most `limit` before and after it per event. Where `range` has no end, as far as a connected calendar has them (lib/ics-series.ts). */
export async function repeatingEventsAroundNow(
  reader: Pick<typeof db, 'select'>, condition: SQL | undefined, limit: number, range?: SeriesRange,
): Promise<EventDate[]> {
  const now = new Date();
  const rows = await repeatingRows(reader, condition);
  return rows.flatMap((row) => {
    const asked = range?.(row);
    const begin = asked?.from ?? new Date(now.getTime() - REPEAT_DAYS_BACK * DAY);
    const end = asked?.to ?? new Date(now.getTime() + REPEAT_DAYS_AHEAD * DAY);
    const after = seriesDates(row, begin > now ? begin : now, end, limit);
    const before: SeriesDay[] = [];
    for (let at = end < now ? end : now; before.length < limit;) {
      const day = lastSeriesDate(row, at);
      if (!day || day.start < begin) break;
      before.push(day);
      at = day.start;
    }
    return [...before, ...after].map((day) => eventOn(row, day));
  }).sort((a, b) => Math.abs(a.timestamp.getTime() - now.getTime()) - Math.abs(b.timestamp.getTime() - now.getTime())).slice(0, limit);
}

// ─── A calendar file ─────────────────────────────────────────────────────────

const compact = (time: number): string => new Date(time).toISOString().replace(/[-:]|\.\d{3}/g, '');
/** A wall clock, or an instant in UTC, as a calendar file writes it. */
const written = (time: number, zone: string): string => zone === 'UTC' ? compact(time) : compact(wallClock(time, zone)).slice(0, -1);

/** The lines of a VEVENT that say when a repeating event is (RFC 5545). A zone other than UTC also needs zoneIcsLines. */
export function repeatingIcsLines(event: EventTimes): string[] {
  const series = rule(event);
  if (!series) return [];
  const { repeat, zone } = series;
  const dateOnly = isDateOnly(event);
  const line = (name: string, time: number) => dateOnly ? `${name};VALUE=DATE:${compact(time).slice(0, 8)}`
    : zone === 'UTC' ? `${name}:${written(time, zone)}` : `${name};TZID=${/[:;,]/.test(zone) ? `"${zone}"` : zone}:${written(time, zone)}`;
  // The end of an all-day event is the day after its last one, as in generateICS.
  const lasts = lengthOf(event), length = dateOnly && lasts !== null ? Math.ceil(lasts / DAY) * DAY || null : lasts;
  const start = event.timestamp.getTime();
  const monthDay = new Date(series.firstDay).getUTCDate();
  const until = repeat.until === null ? [] : [`UNTIL=${dateOnly ? repeat.until.replaceAll('-', '')
    : compact(instantOf(Date.parse(repeat.until) + DAY - 1_000, zone))}`];
  return [
    line('DTSTART', start),
    ...(length === null ? [] : [line('DTEND', start + length)]),
    `RRULE:${[
      `FREQ=${repeat.frequency.toUpperCase()}`,
      // The last day a month has of these: the 31st, or the month's last day.
      ...(repeat.frequency === 'monthly' && monthDay > 28
        ? [`BYMONTHDAY=${Array.from({ length: monthDay - 27 }, (_, i) => 28 + i).join(',')}`, 'BYSETPOS=-1'] : []),
      ...until,
      ...(repeat.count === null ? [] : [`COUNT=${repeat.count}`]),
    ].join(';')}`,
    ...repeat.skipped.flatMap((date) => {
      const n = numberOn(series, date);
      return n === null ? [] : [line('EXDATE', series.startOn(n))];
    }),
  ];
}

/** The time zone a repeating event needs in a calendar file, or null. */
export function icsZoneOf(event: EventTimes): string | null {
  const series = rule(event);
  return !series || series.zone === 'UTC' ? null : series.zone;
}

/** A VTIMEZONE with the zone's clock changes from `from` to `to`; before the first it is as at `from`, back to `since`. */
export function zoneIcsLines(zone: string, from: Date, to: Date, since = from): string[] {
  const offset = (time: number) => wallClock(time, zone) - time;
  const text = (ms: number) => {
    const minutes = Math.round(Math.abs(ms) / 60_000);
    return `${ms < 0 ? '-' : '+'}${String(Math.floor(minutes / 60)).padStart(2, '0')}${String(minutes % 60).padStart(2, '0')}`;
  };
  const block = (kind: string, wall: number, before: number, after: number) => [
    `BEGIN:${kind}`, `DTSTART:${compact(wall).slice(0, -1)}`, `TZOFFSETFROM:${text(before)}`, `TZOFFSETTO:${text(after)}`, `END:${kind}`];
  const begin = Math.floor(from.getTime() / 60_000) * 60_000;
  let known = offset(begin);
  const lines = ['BEGIN:VTIMEZONE', `TZID:${zone}`, ...block('STANDARD', Math.min(begin, since.getTime()) + known, known, known)];
  for (let at = begin; at < to.getTime(); at += DAY) {
    if (offset(at + DAY) === known) continue;
    let [low, high] = [at, at + DAY];
    while (high - low > 60_000) {
      const middle = low + Math.floor((high - low) / 120_000) * 60_000;
      if (offset(middle) === known) low = middle; else high = middle;
    }
    const next = offset(high);
    lines.push(...block(next > known ? 'DAYLIGHT' : 'STANDARD', high + known, known, next));
    known = next;
  }
  return [...lines, 'END:VTIMEZONE'];
}

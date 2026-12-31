// Timezone-aware date helpers for "due today" / "overdue" / "due within N days"
// comparisons. A task's due date is a calendar day, not an instant: every
// writer stores it at midnight UTC, so the day is the date part of the stored
// value in UTC. It is compared with today's date where the reader is, and a
// task is overdue only once that day has ended there. Comparing the stored
// instant with the clock is wrong: it calls a task overdue on its due day.
//
// One rule, in two forms:
//   1. Predicates — isDueToday / isOverdue / isDueWithinDays operate on a
//      single Date + tz and are suitable for filtering an already-narrow set
//      of rows in memory.
//   2. dueDaySql / overdueSql for queries, with a day from calendarDayInZone.
//
// Which time zone: the person's own (resolveViewerTimezone) for what one
// person reads, the workspace's (getOrgTimezone) for what is written for
// everyone in it.
//
// getDayBoundaries gives a day's UTC instants for things that do happen at an
// instant (messages, events, reminders). Never compare a due date with them.
//
// All helpers default to 'UTC' on invalid tz strings rather than throwing —
// timezone data is user-editable and a bad value should never crash a
// background job.
import { db } from './db.js';
import { events, orgs, tasks, users } from '@deft/db/schema';
import { and, eq, gte, lt, or, sql, type SQL } from 'drizzle-orm';

const DEFAULT_TZ = 'UTC';

/**
 * True when `tz` is a timezone Intl.DateTimeFormat accepts. Never throws on
 * untrusted input.
 */
export function isValidTimezone(tz: string | null | undefined): tz is string {
  if (!tz) return false;
  try {
    // Throws RangeError on invalid tz.
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Verify a tz string is acceptable to Intl.DateTimeFormat. Returns 'UTC' on
 * any failure so callers can pass through untrusted input.
 */
function safeTz(tz: string | null | undefined): string {
  return isValidTimezone(tz) ? tz : DEFAULT_TZ;
}

const wallClockFormatters = new Map<string, Intl.DateTimeFormat>();

function getWallClockFormatter(tz: string): Intl.DateTimeFormat {
  let formatter = wallClockFormatters.get(tz);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    if (wallClockFormatters.size >= 500) wallClockFormatters.clear();
    wallClockFormatters.set(tz, formatter);
  }
  return formatter;
}

/**
 * Format a Date into its wall-clock Y/M/D/H/m components in the given tz.
 */
function wallClock(d: Date, tz: string): {
  y: number;
  m: number;
  day: number;
  h: number;
  min: number;
} {
  const parts = getWallClockFormatter(tz).formatToParts(d);
  let y = 0;
  let m = 0;
  let day = 0;
  let h = 0;
  let min = 0;
  for (const p of parts) {
    if (p.type === 'year') y = Number(p.value);
    else if (p.type === 'month') m = Number(p.value);
    else if (p.type === 'day') day = Number(p.value);
    else if (p.type === 'hour') h = Number(p.value);
    else if (p.type === 'minute') min = Number(p.value);
  }
  return { y, m, day, h, min };
}

function wallClockYMD(d: Date, tz: string): { y: number; m: number; day: number } {
  const wc = wallClock(d, tz);
  return { y: wc.y, m: wc.m, day: wc.day };
}

function dayStamp(wc: { y: number; m: number; day: number }): number {
  return wc.y * 10_000 + wc.m * 100 + wc.day;
}

/**
 * Returns the earliest UTC instant on the given local calendar date (Y/M/D)
 * in `tz`. On ordinary days this is local 00:00; when clocks spring forward
 * across midnight (e.g. Africa/Cairo, Asia/Beirut, America/Santiago) it is
 * the first moment of that day (e.g. 01:00 local).
 */
function utcInstantForLocalMidnight(y: number, m: number, day: number, tz: string): Date {
  const targetMs = Date.UTC(y, m - 1, day, 0, 0, 0, 0);
  const norm = new Date(targetMs);
  const targetDay = norm.getUTCFullYear() * 10_000 + (norm.getUTCMonth() + 1) * 100 + norm.getUTCDate();
  let utcMs = targetMs;
  for (let i = 0; i < 3; i++) {
    const wc = wallClock(new Date(utcMs), tz);
    // The wall-clock of `utcMs` in `tz` is (wc.y-wc.m-wc.day wc.h:wc.min).
    // Treat that wall-clock as if it were UTC to compute offset:
    //   offsetMs = wallClockAsUtcMs - utcMs.
    // Then true local-midnight UTC = targetMs - offsetMs.
    const wcAsUtc = Date.UTC(wc.y, wc.m - 1, wc.day, wc.h, wc.min, 0, 0);
    const offsetMs = wcAsUtc - utcMs;
    const next = targetMs - offsetMs;
    if (next === utcMs) {
      if (dayStamp(wallClock(new Date(utcMs - 60_000), tz)) < targetDay) {
        return new Date(utcMs);
      }
      break;
    }
    utcMs = next;
  }
  // Midnight was skipped or repeated across a clock change: binary-search for the
  // earliest minute whose local calendar date is at least targetDay.
  let lo = targetMs - 18 * 3_600_000;
  let hi = targetMs + 18 * 3_600_000;
  while (hi - lo > 60_000) {
    const mid = lo + Math.floor((hi - lo) / 120_000) * 60_000;
    if (dayStamp(wallClock(new Date(mid), tz)) < targetDay) lo = mid;
    else hi = mid;
  }
  return new Date(hi);
}

/**
 * Given an org tz and a "now" reference instant, compute the UTC [start, end)
 * boundaries for a calendar day offset by `dayOffset` days in that tz.
 *   dayOffset=0 → today,  1 → tomorrow,  -1 → yesterday.
 */
export function getDayBoundaries(
  tz: string,
  dayOffset = 0,
  now: Date = new Date(),
): { start: Date; end: Date } {
  const zone = safeTz(tz);
  const today = wallClockYMD(now, zone);
  // Step whole calendar days (Date.UTC normalises month and year overflow),
  // not 24-hour blocks: a DST day is 23 or 25 hours long, so adding 24 hours
  // to a fall-back midnight lands on the same calendar day.
  const localMidnight = (dayDelta: number) => {
    const date = new Date(Date.UTC(today.y, today.m - 1, today.day + dayDelta));
    return utcInstantForLocalMidnight(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), zone);
  };
  return { start: localMidnight(dayOffset), end: localMidnight(dayOffset + 1) };
}

/**
 * The calendar date `YYYY-MM-DD` that is `dayOffset` days from `now`'s day in
 * `tz`. A task's due date is compared with this as a date (the date part of
 * the stored value, in UTC), never as an instant.
 */
export function calendarDayInZone(tz: string, dayOffset = 0, now: Date = new Date()): string {
  const today = wallClockYMD(now, safeTz(tz));
  return new Date(Date.UTC(today.y, today.m - 1, today.day + dayOffset)).toISOString().slice(0, 10);
}

/** A bare date already names a viewer day. Only instants need conversion. */
export function calendarRange(from: string, to: string, tz: string) {
  const zone = safeTz(tz);
  function endpoint(value: string) {
    const instant = new Date(value);
    if (!Number.isFinite(instant.getTime())) return null;
    // Date.parse silently rolls e.g. February 29 into March in a non-leap year.
    const date = /^\d{4}-\d{2}-\d{2}(?=$|[Tt ])/.exec(value)?.[0];
    if (!date || date.startsWith('0000-') || new Date(date).toISOString().slice(0, 10) !== date) return null;
    const literal = date === value;
    const day = literal ? value : calendarDayInZone(zone, 0, instant);
    return { day, instant, literal };
  }
  const first = endpoint(from);
  const last = endpoint(to);
  if (!first || !last) return 'INVALID_DATE';

  // A date endpoint includes the whole day, even on a 23- or 25-hour day.
  const diff = first.literal || last.literal
    ? Date.parse(last.day) - Date.parse(first.day)
    : last.instant.getTime() - first.instant.getTime();
  if (diff < 0 || diff > 45 * 86_400_000) return 'RANGE_TOO_LARGE';

  function midnight(day: string, offset: number) {
    const d = new Date(day);
    return utcInstantForLocalMidnight(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate() + offset, zone);
  }
  return { from: first.day, to: last.day, start: midnight(first.day, 0), end: midnight(last.day, 1) };
}

/** An all-day event stored at midnight UTC: it stands for that date in every time zone. */
export const dateOnlyEventSql: SQL = sql`(coalesce(${events.metadata}->>'all_day', ${events.metadata}->>'allDay') = 'true' and ${events.timestamp}::time = '00:00')`;

const endText = sql`(${events.metadata}->>'end')`;
/**
 * An all-day event that lasts past `day` (YYYY-MM-DD): its end is the day after
 * its last. The date is validated and compared as text, so that malformed
 * metadata cannot throw a cast error. Without a usable end it is one day.
 */
export const dateOnlyLastsPastSql = (day: string): SQL => sql`(${endText} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}(T00:00:00([.]0+)?Z)?$'
  AND pg_input_is_valid(left(${endText}, 10), 'date') AND left(${endText}, 10) > ${day})`;

/** When an event with times ends, or null when it has no usable end. */
export const eventEndSql: SQL = sql`(CASE WHEN ${endText} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+(Z|[+-][0-9]{2}:?[0-9]{2})$'
  AND pg_input_is_valid(${endText}, 'timestamptz') THEN ${endText}::timestamptz AT TIME ZONE 'UTC' END)`;

/** An event with times that lasts past `instant`. */
export const lastsPastSql = (instant: Date): SQL => sql`(${eventEndSql} > ${instant.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;

/**
 * Calendar events on the days `from` to `to` (calendarDayInZone), which start
 * and end at the instants `start` and `end` (getDayBoundaries), with those that
 * began earlier and last into them. An all-day event is stored at midnight UTC
 * and stands for that date in every time zone.
 */
export function eventOnDaysSql(days: { start: Date; end: Date; from: string; to: string }): SQL {
  return or(
    and(sql`${dateOnlyEventSql} is true`,
      sql`${events.timestamp} < ${days.to}::date + 1`,
      or(sql`${events.timestamp} >= ${days.from}::date`, dateOnlyLastsPastSql(days.from)),
    ),
    and(sql`${dateOnlyEventSql} is not true`, lt(events.timestamp, days.end), or(gte(events.timestamp, days.start), lastsPastSql(days.start))),
  )!;
}

/** The calendar date `YYYY-MM-DD` a stored due date stands for. */
export function dueDay(due: Date): string {
  return due.toISOString().slice(0, 10);
}

/** The calendar date a task is due, in SQL. Null when it has no due date. */
export const dueDaySql: SQL = sql`(${tasks.due_date})::date`;

/** A finished or cancelled task is not overdue. */
export const openTaskSql: SQL = sql`${tasks.status} NOT IN ('done', 'cancelled')`;

/** isOverdue in SQL: the due day is before `today` (calendarDayInZone). */
export function overdueSql(today: string): SQL {
  return sql`${dueDaySql} < ${today}::date`;
}

/**
 * Whole days from today in `tz` to the due day: 0 is due today, 1 tomorrow,
 * -1 was due yesterday.
 */
export function daysUntilDue(due: Date, tz: string, now: Date = new Date()): number {
  return Math.round((Date.parse(dueDay(due)) - Date.parse(calendarDayInZone(tz, 0, now))) / 86_400_000);
}

/**
 * True when today in `tz` is the due day.
 */
export function isDueToday(due: Date | null | undefined, tz: string, now: Date = new Date()): boolean {
  return Boolean(due) && daysUntilDue(due!, tz, now) === 0;
}

/**
 * True when the due day has ended in `tz`. A task due today is not overdue,
 * whatever the time.
 */
export function isOverdue(due: Date | null | undefined, tz: string, now: Date = new Date()): boolean {
  return Boolean(due) && daysUntilDue(due!, tz, now) < 0;
}

/**
 * True when `due` falls in the next `n` calendar days in `tz`, inclusive of
 * today. n=0 is equivalent to isDueToday; n=1 means today or tomorrow; etc.
 */
export function isDueWithinDays(
  due: Date | null | undefined,
  tz: string,
  n: number,
  now: Date = new Date(),
): boolean {
  if (!due) return false;
  const days = daysUntilDue(due, tz, now);
  return days >= 0 && days <= n;
}

/**
 * Fetch an org's timezone. Returns 'UTC' on lookup failure so callers can
 * proceed without crashing on a bad/missing org.
 */
export async function getOrgTimezone(orgId: string, reader: Pick<typeof db, 'select'> = db): Promise<string> {
  try {
    const [row] = await reader
      .select({ tz: orgs.timezone })
      .from(orgs)
      .where(eq(orgs.id, orgId))
      .limit(1);
    return safeTz(row?.tz);
  } catch {
    return DEFAULT_TZ;
  }
}

/**
 * Resolve which timezone a viewer's calendar-day buckets should be computed in.
 *
 * Order of precedence:
 *   1. `requestedTz` — an explicit, client-supplied `?tz=` (validated, so
 *      untrusted input can never break bucketing)
 *   2. the user's saved profile timezone (`users.timezone`). 'UTC' is the
 *      column's default and means "never chosen", as it does for the web app,
 *      which replaces it with the browser's zone on the next visit
 *   3. the org timezone
 *   4. UTC
 *
 * Every lookup is best-effort: a missing/deleted user or org falls through
 * instead of throwing.
 */
export async function resolveViewerTimezone(opts: {
  requestedTz?: string | null;
  userId?: string | null;
  orgId?: string | null;
  /** The transaction to read in, when the caller holds one. */
  reader?: Pick<typeof db, 'select'>;
}): Promise<string> {
  return isValidTimezone(opts.requestedTz) ? opts.requestedTz : (await savedTimezone(opts)).time_zone;
}

/** The rule of resolveViewerTimezone on zones that were read already. */
export function chosenTimezone(own: string | null, workspace: string | null): string {
  return own !== DEFAULT_TZ && isValidTimezone(own) ? own : safeTz(workspace);
}

/** "Mon, Mar 16, 10:00 AM", where the person is. */
export function whenText(date: Date, timezone: string, allDay = false): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, weekday: 'short', month: 'short', day: 'numeric', ...(allDay ? {} : { hour: 'numeric', minute: '2-digit' }),
  }).format(date);
}

export type SavedTimezone = { time_zone: string; time_zone_source: 'profile' | 'workspace' | 'default' };

/** The saved zone of resolveViewerTimezone, and where it comes from: 'default' is UTC because nobody chose one. */
export async function savedTimezone(opts: {
  userId?: string | null;
  orgId?: string | null;
  /** The transaction to read in, when the caller holds one. */
  reader?: Pick<typeof db, 'select'>;
}): Promise<SavedTimezone> {
  if (opts.userId) {
    try {
      const [row] = await (opts.reader ?? db)
        .select({ tz: users.timezone })
        .from(users)
        .where(eq(users.id, opts.userId))
        .limit(1);
      const userTz = row?.tz;
      if (userTz !== DEFAULT_TZ && isValidTimezone(userTz)) return { time_zone: userTz, time_zone_source: 'profile' };
    } catch {
      // fall through to the org timezone
    }
  }

  const orgTz = opts.orgId ? await getOrgTimezone(opts.orgId, opts.reader) : DEFAULT_TZ;
  return { time_zone: orgTz, time_zone_source: orgTz === DEFAULT_TZ ? 'default' : 'workspace' };
}

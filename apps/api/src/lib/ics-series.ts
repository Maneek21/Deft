// The dates of repeating events in a calendar feed.
//
// node-ical reads the feed and runs each repeat rule in the event's own time
// zone. This file turns a series into its dates around now: the rule's dates,
// the first date and RDATE, without EXDATE, with each date that was moved,
// changed or cancelled on its own (RECURRENCE-ID) applied.
//
// A feed is someone else's file, so the work is bounded: a very dense rule is
// read for fewer days, a feed with many series is read outwards from now, so
// that every series has its nearest dates when there are enough of them or the
// time is up, and a feed keeps at most MAX_REPEATING_DATES. The
// dates nearest to now are kept, and `limited` says that some were left out.
// Reading stops after MAX_EXPANSION_MS with what was found (`outOfTime`).

import type { RRule } from 'node-ical';

const DAY = 86_400_000;
export const REPEAT_DAYS_BACK = 31;
export const REPEAT_DAYS_AHEAD = 366;
/** Dates of repeating events kept per calendar. */
export const MAX_REPEATING_DATES = 20_000;
/** Dates read from one rule with several dates a day, and from all such rules of a feed. */
const MAX_DATES_PER_DENSE_RULE = 4_000;
const MAX_DATES_OF_DENSE_RULES = 2 * MAX_REPEATING_DATES;
/** Up to this many series are read for the whole period at once. */
const MAX_SERIES_AT_ONCE = 50;
const MAX_EXPANSION_MS = 3_000;

/** A VEVENT as node-ical returns it. EXDATE is kept as text (keepExdateText), as RDATE is. */
export type FeedDate = Date & { tz?: string; dateOnly?: true };
export type FeedEvent = {
  start: FeedDate;
  end?: FeedDate;
  summary?: unknown;
  description?: unknown;
  location?: unknown;
  organizer?: unknown;
  status?: unknown;
  rrule?: RRule;
  recurrenceid?: FeedDate;
  recurrences?: Record<string, FeedEvent>;
  rdate?: unknown;
  EXDATE?: unknown;
};

/** One date of a series: the event that describes it, its start, and the start it had in the series. */
export type SeriesDate = { uid: string; event: FeedEvent; base: FeedEvent; start: Date; end: Date | null; original: Date; allDay: boolean; first: boolean };

/** node-ical reads EXDATE without the event's time zone; as an X- property it is kept as written. */
export const keepExdateText = (text: string): string => text.replace(/^EXDATE(?=[;:])/gim, 'X-EXDATE');

export const isSeries = (event: FeedEvent): boolean => Boolean(event.rrule || event.rdate || event.recurrences);
export const isCancelled = (event: FeedEvent): boolean => /^cancell?ed$/i.test(String((event.status as { val?: string } | undefined)?.val ?? event.status ?? ''));

// ─── Wall-clock time ─────────────────────────────────────────────────────────

const formats = new Map<string, Intl.DateTimeFormat | null>();
/** The time zone's formatter, or null when the zone is not a known one. No zone is the host's, as for node-ical. */
export function zoneFormat(zone: string | undefined): Intl.DateTimeFormat | null {
  const key = zone ?? '';
  let format = formats.get(key);
  if (format === undefined) {
    const options: Intl.DateTimeFormatOptions = {
      year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23',
    };
    try {
      format = new Intl.DateTimeFormat('en-US', { ...options, timeZone: zone });
    } catch {
      format = null;
    }
    if (formats.size >= 1_000) formats.clear();
    formats.set(key, format);
  }
  return format;
}

/** The wall clock at an instant, written as if it were UTC. */
export function wallClock(instant: number, zone: string | undefined): number {
  const part: Record<string, number> = {};
  for (const { type, value } of (zoneFormat(zone) ?? zoneFormat(undefined))!.formatToParts(instant)) part[type] = Number(value);
  return Date.UTC(part.year!, part.month! - 1, part.day!, part.hour!, part.minute!, part.second!);
}

/** The instant of a wall clock: the first one when it happens twice, the later side when it is skipped. */
export function instantOf(wall: number, zone: string | undefined): number {
  const before = wall - (wallClock(wall - DAY, zone) - (wall - DAY));
  const after = wall - (wallClock(wall + DAY, zone) - (wall + DAY));
  const real = [before, after].filter((instant) => wallClock(instant, zone) === wall);
  return real.length > 0 ? Math.min(...real) : before;
}

const dayOf = (time: number): number => Math.floor(time / DAY) * DAY;
/** node-ical gives a date without a time as the host's midnight; it is stored at midnight UTC. */
export const dateOnlyUtc = (date: Date): number => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());

// ─── One series ──────────────────────────────────────────────────────────────

type ListedDate = { day: number } | { instant: number };

/** The dates of an EXDATE or RDATE property that can fall between `from` and `to`. */
function listedDates(property: unknown, allDay: boolean, zone: string | undefined, from: number, to: number): ListedDate[] {
  const dates: ListedDate[] = [];
  for (const entry of Array.isArray(property) ? property : [property]) {
    const { val, params } = (typeof entry === 'string' ? { val: entry } : entry ?? {}) as { val?: unknown; params?: { TZID?: unknown } };
    if (typeof val !== 'string') continue;
    // The list's own zone when it is a known one; any other name means the event's.
    const listZone = typeof params?.TZID === 'string' && zoneFormat(params.TZID) ? params.TZID : zone;
    for (const match of val.matchAll(/(?:^|,)\s*(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?/g)) {
      const [, year, month, day, hour, minute, second, utc] = match;
      const date = Date.UTC(Number(year), Number(month) - 1, Number(day));
      if (!(date >= from - 2 * DAY && date <= to + 2 * DAY)) continue;
      if (allDay || hour === undefined) {
        dates.push({ day: date });
        continue;
      }
      const wall = date + (Number(hour) * 3600 + Number(minute) * 60 + Number(second)) * 1000;
      dates.push({ instant: utc ? wall : instantOf(wall, listZone) });
    }
  }
  return dates;
}

/** The most dates a day a rule can give. */
function datesPerDay(rule: RRule): number {
  const { freq, interval, byHour, byMinute, bySecond } = rule.options as {
    freq?: string; interval?: number; byHour?: number[]; byMinute?: number[]; bySecond?: number[];
  };
  const step = ['SECONDLY', 'MINUTELY', 'HOURLY'].indexOf(freq ?? '');
  const seconds = bySecond?.length ?? (step === 0 ? 60 : 1);
  const minutes = byMinute?.length ?? (step === 0 || step === 1 ? 60 : 1);
  const hours = byHour?.length ?? (step === -1 ? 1 : 24);
  const listed = seconds * minutes * hours;
  if (step === -1) return listed;
  const steps = Math.ceil([86_400, 1_440, 24][step]! / (interval ?? 1));
  return Math.max(1, Math.min(listed, steps * (step === 0 ? 1 : step === 1 ? seconds : seconds * minutes)));
}

class Series {
  readonly allDay: boolean;
  readonly zone: string | undefined;
  readonly first: number;
  readonly duration: number | null;
  /** Days around now this rule is read for. */
  readonly reach: number;
  failed: boolean;
  private readonly rdates: number[] = [];
  private readonly excludedDays = new Set<number>();
  private readonly excluded = new Set<number>();
  private readonly changed = new Map<number, FeedEvent>();

  constructor(readonly uid: string, readonly event: FeedEvent, perDay: number, from: number, to: number, maxDates: number) {
    this.allDay = event.start.dateOnly === true;
    this.zone = event.start.tz;
    this.first = this.allDay ? dateOnlyUtc(event.start) : event.start.getTime();
    this.duration = event.end instanceof Date ? (this.allDay ? dateOnlyUtc(event.end) : event.end.getTime()) - this.first : null;
    // An all-day event cannot repeat within a day: such a rule is not read.
    this.failed = this.allDay && perDay > 1;
    this.reach = perDay <= 1 || perDay * (REPEAT_DAYS_BACK + REPEAT_DAYS_AHEAD) <= maxDates ? REPEAT_DAYS_AHEAD : maxDates / perDay / 2;

    for (const date of listedDates(event.EXDATE, this.allDay, this.zone, from, to)) {
      if ('day' in date) this.excludedDays.add(date.day); else this.excluded.add(date.instant);
    }
    const wall = this.allDay ? 0 : wallClock(this.first, this.zone);
    const timeOfDay = this.allDay ? 0 : wall - dayOf(wall);
    for (const date of listedDates(event.rdate, this.allDay, this.zone, from, to)) {
      this.rdates.push('instant' in date ? date.instant : this.allDay ? date.day : instantOf(date.day + timeOfDay, this.zone));
    }
    for (const change of new Set(Object.values(event.recurrences ?? {}))) {
      const original = this.originalOf(change.recurrenceid);
      if (original !== null) this.changed.set(original, change);
    }
  }

  private day(date: number): number {
    return this.allDay ? date : dayOf(wallClock(date, this.zone));
  }

  /** The date of the series a RECURRENCE-ID names. */
  private originalOf(id: FeedDate | undefined): number | null {
    if (!(id instanceof Date) || Number.isNaN(id.getTime())) return null;
    if (this.allDay) return id.dateOnly ? dateOnlyUtc(id) : dayOf(wallClock(id.getTime(), id.tz ?? this.zone));
    if (!id.dateOnly) return id.getTime();
    if (this.reach < REPEAT_DAYS_AHEAD) return null;
    const day = dateOnlyUtc(id);
    return this.all(day - DAY, day + 2 * DAY).find((date) => this.day(date) === day) ?? null;
  }

  /** Every date from `from` to `to`, before single dates are changed. */
  private all(from: number, to: number): number[] {
    const dates = new Set([this.first, ...this.rdates]);
    if (this.event.rrule && !this.failed) {
      // An all-day date comes as the host's midnight, up to a day away from midnight UTC.
      const margin = this.allDay ? DAY : 0;
      try {
        for (const date of this.event.rrule.between(new Date(from - margin), new Date(to + margin), true)) {
          dates.add(this.allDay ? dateOnlyUtc(date) : date.getTime());
        }
      } catch {
        this.failed = true;
      }
    }
    const checkDay = this.excludedDays.size > 0;
    return [...dates].filter((date) => date >= from && date <= to
      && !this.excluded.has(date) && !(checkDay && this.excludedDays.has(this.day(date))));
  }

  dates(from: number, to: number): number[] {
    return this.all(from, to).filter((date) => !this.changed.has(date));
  }

  changes(): Array<[number, FeedEvent]> {
    return [...this.changed].filter(([, change]) => !isCancelled(change) && change.start instanceof Date && !Number.isNaN(change.start.getTime()));
  }
}

// ─── All series of a feed ────────────────────────────────────────────────────

/** The dates of `series` from about a month before `now` to about a year after it. */
export function seriesDates(series: Array<{ uid: string; event: FeedEvent }>, now: Date): { dates: SeriesDate[]; limited: boolean; outOfTime: boolean } {
  const deadline = performance.now() + MAX_EXPANSION_MS;
  const from = now.getTime() - REPEAT_DAYS_BACK * DAY;
  const to = now.getTime() + REPEAT_DAYS_AHEAD * DAY;
  const perDay = series.map(({ event }) => event.rrule ? datesPerDay(event.rrule) : 0);
  const dense = perDay.filter((dates) => dates > 1).length;
  const maxDates = Math.max(20, Math.min(MAX_DATES_PER_DENSE_RULE, MAX_DATES_OF_DENSE_RULES / Math.max(1, dense)));
  const read: Series[] = [];
  let outOfTime = false;
  for (const [i, { uid, event }] of series.entries()) {
    if (performance.now() > deadline) {
      outOfTime = true;
      break;
    }
    read.push(new Series(uid, event, perDay[i]!, from, to, maxDates));
  }

  type Found = { series: Series; original: number; start: number; change: FeedEvent | null };
  const changes: Found[] = [];
  for (const one of read) {
    for (const [original, change] of one.changes()) {
      const start = change.start.dateOnly ? dateOnlyUtc(change.start) : change.start.getTime();
      if (start >= from && start <= to) changes.push({ series: one, original, start, change });
    }
  }

  const radii = read.length > MAX_SERIES_AT_ONCE ? [1, 7, REPEAT_DAYS_BACK, REPEAT_DAYS_AHEAD] : [REPEAT_DAYS_AHEAD];
  let found: Found[] = [];
  let limited = false;
  outward: for (const [ring, radius] of radii.entries()) {
    const ringDates: Found[] = [];
    limited = radius < REPEAT_DAYS_AHEAD;
    for (const one of read) {
      if (performance.now() > deadline) {
        outOfTime = true;
        // What the first ring has so far; later, the ring before is the same period of every series.
        if (ring === 0) found = ringDates;
        break outward;
      }
      const days = Math.min(radius, one.reach) * DAY;
      const dates = one.dates(Math.max(from, now.getTime() - days), Math.min(to, now.getTime() + days));
      // It has dates beyond the days it is read for, or begins only after them.
      if (one.reach < radius && (dates.length > 0 || one.first > now.getTime() + days)) limited = true;
      for (const date of dates) ringDates.push({ series: one, original: date, start: date, change: null });
    }
    found = ringDates;
    if (found.length + changes.length >= MAX_REPEATING_DATES) break;
  }
  if (outOfTime || read.some((one) => one.failed)) limited = true;

  found = found.concat(changes);
  if (found.length > MAX_REPEATING_DATES) {
    const distance = (date: Found) => Math.abs(date.start - now.getTime());
    found = found.sort((a, b) => distance(a) - distance(b)).slice(0, MAX_REPEATING_DATES);
    limited = true;
  }

  return {
    limited,
    outOfTime,
    dates: found.map(({ series: one, original, start, change }) => {
      const allDay = change ? change.start.dateOnly === true : one.allDay;
      const end = change
        ? (change.end instanceof Date ? (change.end.dateOnly ? dateOnlyUtc(change.end) : change.end.getTime()) : null)
        : (one.duration === null ? null : start + one.duration);
      return {
        uid: one.uid, event: change ?? one.event, base: one.event, start: new Date(start), end: end === null ? null : new Date(end),
        original: new Date(original), allDay, first: original === one.first,
      };
    }),
  };
}

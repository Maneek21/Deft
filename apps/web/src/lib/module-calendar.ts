import type { ModuleField, ModuleRecord } from './modules';
import type { ModuleQueryFilter } from './module-saved-views';
import { dateKeyInUserTimezone, userWallTimeToIso, wallTimePartsInUserTimezone } from './time';

// Month calendar for an app record type. Everything here is plain date-key
// arithmetic ("YYYY-MM-DD", "YYYY-MM"), so it runs the same in every timezone;
// the two places a timezone matters (which day a datetime falls on, and the
// instant a day starts) are passed in by the caller from lib/time.

/** How many records one month loads before the calendar says it stopped. */
export const MODULE_CALENDAR_RECORD_CAP = 500;
export const MODULE_CALENDAR_DAY_LIMIT = 3;
export const MODULE_CALENDAR_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

const MONTH_PATTERN = /^(\d{4})-(\d{2})$/;
const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export type ModuleCalendarZone = {
  /** Calendar day of an instant, in the viewer's timezone. */
  dayOf: (iso: string) => string;
  /** Wall-clock time of an instant in the viewer's timezone, as "HH:MM". */
  timeOf: (iso: string) => string;
  /** The instant of a wall-clock day and time in the viewer's timezone. */
  instantOf: (dayKey: string, time: string) => string;
};

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function dayKeyFromUtc(date: Date): string {
  return `${String(date.getUTCFullYear()).padStart(4, '0')}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

function utcDay(dayKey: string): Date | null {
  const match = DAY_PATTERN.exec(dayKey);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCFullYear(year);
  // Reject days that do not exist (2026-02-30) instead of rolling them over.
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date : null;
}

export function isModuleCalendarMonth(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = MONTH_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  return year >= 1 && year <= 9998 && month >= 1 && month <= 12;
}

/** The month a calendar day belongs to; null for anything that is not a real day. */
export function moduleCalendarMonthOf(dayKey: string): string | null {
  return utcDay(dayKey) ? dayKey.slice(0, 7) : null;
}

export function shiftModuleCalendarMonth(monthKey: string, delta: number): string {
  if (!isModuleCalendarMonth(monthKey)) return monthKey;
  const [year, month] = monthKey.split('-').map(Number) as [number, number];
  const index = year * 12 + (month - 1) + delta;
  const nextYear = Math.floor(index / 12);
  if (nextYear < 1 || nextYear > 9998) return monthKey;
  return `${String(nextYear).padStart(4, '0')}-${pad((index % 12) + 1)}`;
}

export function shiftModuleCalendarDay(dayKey: string, delta: number): string {
  const date = utcDay(dayKey);
  if (!date) return dayKey;
  date.setUTCDate(date.getUTCDate() + delta);
  return dayKeyFromUtc(date);
}

/** The 42 days of a month grid, Sunday first, with the days around the month that fill its weeks. */
export function moduleCalendarGridDays(monthKey: string): string[] {
  const first = utcDay(`${monthKey}-01`);
  if (!isModuleCalendarMonth(monthKey) || !first) return [];
  const start = shiftModuleCalendarDay(`${monthKey}-01`, -first.getUTCDay());
  return Array.from({ length: 42 }, (_, index) => shiftModuleCalendarDay(start, index));
}

export function formatModuleCalendarMonth(monthKey: string, locale?: string): string {
  const first = utcDay(`${monthKey}-01`);
  if (!first) return monthKey;
  return new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(first);
}

export function formatModuleCalendarDay(dayKey: string, locale?: string): string {
  const date = utcDay(dayKey);
  if (!date) return dayKey;
  return new Intl.DateTimeFormat(locale, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(date);
}

/**
 * The viewer's current month: the one a calendar opens on, and the one its
 * Today button returns to. Read in the viewer's timezone, like the days.
 */
export function moduleCalendarCurrentMonth(zone: Pick<ModuleCalendarZone, 'dayOf'>, now: Date = new Date()): string {
  return zone.dayOf(now.toISOString()).slice(0, 7);
}

/**
 * The query for records with no value in the calendar's date field: the
 * list's own search and filters, without the month range. It carries the
 * list's calendar day, which a relative-date filter ("next 7 days") needs.
 */
export function moduleCalendarUndatedQuery(
  field: Pick<ModuleField, 'key'>,
  list: { search: string; filters: ModuleQueryFilter[]; today: string },
): { search: string; filters: ModuleQueryFilter[]; today: string } {
  return {
    search: list.search,
    filters: [...list.filters, { field: field.key, operator: 'is_empty', value: true }],
    today: list.today,
  };
}

/**
 * The filters that load one month grid's records by the chosen date. A date
 * field compares calendar days; a datetime field compares instants, from the
 * start of the first grid day to the start of the day after the last, in the
 * viewer's timezone.
 */
export function moduleCalendarRangeFilters(
  field: Pick<ModuleField, 'key' | 'type'>,
  monthKey: string,
  zone: Pick<ModuleCalendarZone, 'instantOf'>,
): ModuleQueryFilter[] {
  const days = moduleCalendarGridDays(monthKey);
  const first = days[0];
  const last = days[days.length - 1];
  if (!first || !last || (field.type !== 'date' && field.type !== 'datetime')) return [];
  if (field.type === 'date') {
    return [
      { field: field.key, operator: 'gte', value: first },
      { field: field.key, operator: 'lte', value: last },
    ];
  }
  return [
    { field: field.key, operator: 'gte', value: dayStart(first, zone) },
    { field: field.key, operator: 'lt', value: dayStart(shiftModuleCalendarDay(last, 1), zone) },
  ];
}

/** The instant a day starts for the viewer. Where a clock change skips midnight, the day starts at 01:00. */
function dayStart(dayKey: string, zone: Pick<ModuleCalendarZone, 'instantOf'>): string {
  for (const time of ['00:00', '01:00']) {
    try {
      return zone.instantOf(dayKey, time);
    } catch {
      // Try the next wall-clock time.
    }
  }
  return `${dayKey}T00:00:00.000Z`;
}

/** The calendar day a record sits on for the chosen date field; null when it has no usable date. */
export function moduleCalendarRecordDay(
  record: Pick<ModuleRecord, 'data'>,
  field: Pick<ModuleField, 'key' | 'type'>,
  zone: Pick<ModuleCalendarZone, 'dayOf'>,
): string | null {
  const value = record.data[field.key];
  if (typeof value !== 'string' || !value) return null;
  if (field.type === 'date') return utcDay(value) ? value : null;
  if (field.type !== 'datetime' || Number.isNaN(Date.parse(value))) return null;
  try {
    const day = zone.dayOf(value);
    return utcDay(day) ? day : null;
  } catch {
    return null;
  }
}

export type ModuleCalendarBuckets<T> = {
  byDay: Map<string, T[]>;
  /** Loaded records whose date is missing or falls outside the grid. */
  outside: T[];
};

export function bucketModuleCalendarRecords<T extends Pick<ModuleRecord, 'data'>>(
  records: readonly T[],
  field: Pick<ModuleField, 'key' | 'type'>,
  days: readonly string[],
  zone: Pick<ModuleCalendarZone, 'dayOf'>,
): ModuleCalendarBuckets<T> {
  const byDay = new Map<string, T[]>(days.map((day) => [day, []]));
  const outside: T[] = [];
  for (const record of records) {
    const day = moduleCalendarRecordDay(record, field, zone);
    const bucket = day ? byDay.get(day) : undefined;
    if (bucket) bucket.push(record);
    else outside.push(record);
  }
  return { byDay, outside };
}

/**
 * The update that moves a record to another day. A date field takes the day;
 * a datetime field keeps its time of day in the viewer's timezone. Returns null
 * when the record is already on that day or the field cannot be rescheduled.
 */
export function moduleCalendarReschedulePayload(
  record: Pick<ModuleRecord, 'data' | 'revision'>,
  field: Pick<ModuleField, 'key' | 'type'>,
  targetDay: string,
  manifestDigest: string,
  idempotencyKey: string,
  zone: ModuleCalendarZone,
): {
  patch: Record<string, string>;
  unset_fields: string[];
  expected_revision: number;
  expected_manifest_digest: string;
  idempotency_key: string;
} | null {
  if (!utcDay(targetDay)) return null;
  const currentDay = moduleCalendarRecordDay(record, field, zone);
  if (!currentDay || currentDay === targetDay) return null;
  const current = record.data[field.key] as string;
  let next: string;
  if (field.type === 'date') next = targetDay;
  else if (field.type === 'datetime') {
    // The zone works in whole minutes; what is below the minute is carried over as it was.
    const moved = Date.parse(zone.instantOf(targetDay, zone.timeOf(current)));
    const belowMinute = ((Date.parse(current) % 60_000) + 60_000) % 60_000;
    if (!Number.isFinite(moved) || !Number.isFinite(belowMinute)) return null;
    next = new Date(Math.floor(moved / 60_000) * 60_000 + belowMinute).toISOString();
  } else return null;
  return {
    patch: { [field.key]: next },
    unset_fields: [],
    expected_revision: record.revision,
    expected_manifest_digest: manifestDigest,
    idempotency_key: idempotencyKey,
  };
}

export type ModuleCalendarReschedule = (
  record: ModuleRecord,
  field: ModuleField,
  targetDay: string,
  manifestDigest: string,
  idempotencyKey: string,
) => Promise<void>;

const FIELD_STORAGE_PREFIX = 'deft:module-calendar-field:';
const MONTH_STORAGE_PREFIX = 'deft:module-calendar-month:';

/**
 * The viewer's last date field (kept across visits) and month (kept for this
 * tab, so coming back from a record lands on the month they left). Only a
 * convenience: the calendar works the same when storage is unavailable.
 */
export function readModuleCalendarChoice(identity: string): { month?: string; fieldKey?: string } {
  if (typeof window === 'undefined') return {};
  try {
    const month = window.sessionStorage.getItem(`${MONTH_STORAGE_PREFIX}${identity}`);
    const fieldKey = window.localStorage.getItem(`${FIELD_STORAGE_PREFIX}${identity}`);
    return {
      ...(isModuleCalendarMonth(month) ? { month } : {}),
      ...(fieldKey && fieldKey.length <= 48 ? { fieldKey } : {}),
    };
  } catch {
    return {};
  }
}

export function writeModuleCalendarChoice(identity: string, choice: { month?: string; fieldKey?: string }): void {
  if (typeof window === 'undefined') return;
  try {
    if (choice.month) window.sessionStorage.setItem(`${MONTH_STORAGE_PREFIX}${identity}`, choice.month);
    if (choice.fieldKey) window.localStorage.setItem(`${FIELD_STORAGE_PREFIX}${identity}`, choice.fieldKey);
  } catch {
    // Private windows and blocked storage: the choice simply is not remembered.
  }
}

/** The signed-in user's timezone (lib/time), for the calendar's day boundaries. */
export const userModuleCalendarZone: ModuleCalendarZone = {
  dayOf: (iso) => dateKeyInUserTimezone(iso),
  timeOf: (iso) => wallTimePartsInUserTimezone(iso).time,
  instantOf: (dayKey, time) => userWallTimeToIso(dayKey, time),
};

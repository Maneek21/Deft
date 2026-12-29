import type { DeftModuleManifest } from '@deft/shared/modules';
import { dateKeyInUserTimezone, userWallTimeOrLaterToIso } from './time';

/**
 * Dates in a starter's samples are written against the day of the install, so
 * they are never stale: "today", "today+12", "today-5", and for a field with a
 * time "today+12T15:00".
 */
const SAMPLE_DATE = /^today(?:([+-])(\d{1,4}))?(?:T([01]\d|2[0-3]):([0-5]\d))?$/;

function shiftDay(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** The real date for one written sample date, or the value itself when it is not one. */
export function resolveSampleDate(value: unknown, today: string): unknown {
  const match = typeof value === 'string' ? SAMPLE_DATE.exec(value) : null;
  if (!match) return value;
  const [, sign, count, hour, minute] = match;
  const day = shiftDay(today, count ? Number(`${sign}${count}`) : 0);
  return hour === undefined ? day : userWallTimeOrLaterToIso(day, `${hour}:${minute}`);
}

/** Sample data with its dates as days of the person's own calendar. Text that only looks like a date stays. */
export function resolveSampleData(
  manifest: DeftModuleManifest,
  collectionKey: string,
  data: Record<string, unknown>,
  today = dateKeyInUserTimezone(new Date()),
): Record<string, unknown> {
  const dated = new Set(manifest.collections.find((item) => item.key === collectionKey)?.fields
    .filter((field) => field.type === 'date' || field.type === 'datetime').map((field) => field.key));
  return Object.fromEntries(Object.entries(data).map(([key, value]) => [key, dated.has(key) ? resolveSampleDate(value, today) : value]));
}

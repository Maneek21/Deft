/**
 * A task's due date is a calendar date, not an instant: every writer sends
 * YYYY-MM-DD and it is stored at midnight UTC, so the API returns it as
 * `YYYY-MM-DDT00:00:00.000Z`. Read as an instant, it falls on the day before
 * anywhere west of UTC. These helpers read its UTC calendar date and work with
 * that date in the viewer's own calendar (their time zone, lib/time.ts).
 */

import { dateKeyInUserTimezone } from './time';

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The due date's calendar date, `YYYY-MM-DD`, or null when there is none or it does not parse. */
export function dueDateKey(value: string | Date | null | undefined): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'string' && DATE_ONLY.test(value)) return value;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

/** The due date as local midnight of that calendar date, for local date math and formatting. */
export function dueDateAsLocalDay(value: string | Date | null | undefined): Date | null {
  const key = dueDateKey(value);
  if (!key) return null;
  const [, year, month, day] = DATE_ONLY.exec(key)!;
  return new Date(Number(year), Number(month) - 1, Number(day));
}

/** The due date written out, e.g. "Dec 10, 2026", the same calendar date in every time zone. */
export function formatDueDate(
  value: string | Date | null | undefined,
  options: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', year: 'numeric' },
  locale = 'en-US',
): string | null {
  const day = dueDateAsLocalDay(value);
  return day ? day.toLocaleDateString(locale, options) : null;
}

/** Two dates as one span, e.g. "14 to 21 Dec" or "28 Dec to 4 Jan". */
export function formatDayRange(from: string, to: string): string {
  const [first, last] = [from, to].map((value) => ({ day: formatDueDate(value, { day: 'numeric' }), month: formatDueDate(value, { month: 'short' }) }));
  return `${first!.day}${first!.month === last!.month ? '' : ` ${first!.month}`} to ${last!.day} ${last!.month}`;
}

/**
 * Whether a due date matches a due filter, as the server's task table counts:
 * overdue is before the viewer's local today, today is today, and this week is
 * today through the next 7 days.
 */
export function dueDateMatches(
  value: string | Date | null | undefined,
  filter: 'overdue' | 'today' | 'this_week',
  now: Date = new Date(),
): boolean {
  const offset = dueDayOffset(value, now);
  if (offset === null) return false;
  if (filter === 'overdue') return offset < 0;
  if (filter === 'today') return offset === 0;
  return offset >= 0 && offset <= 7;
}

/** Whether a task is in a list filtered by due date. As on Home, a finished or cancelled task is not overdue. */
export function taskMatchesDue(
  task: { status: string; due_date: string | null }, filter: 'overdue' | 'today' | 'this_week', now: Date = new Date(),
): boolean {
  if (filter === 'overdue' && (task.status === 'done' || task.status === 'cancelled')) return false;
  return dueDateMatches(task.due_date, filter, now);
}

/**
 * Whole days from the viewer's local today to the due date: 0 is due today,
 * -1 was due yesterday (overdue), 1 is due tomorrow. Null when there is none.
 */
export function dueDayOffset(value: string | Date | null | undefined, now: Date = new Date()): number | null {
  const due = dueDateKey(value);
  if (!due) return null;
  return Math.round((Date.parse(due) - Date.parse(dateKeyInUserTimezone(now))) / 86_400_000);
}

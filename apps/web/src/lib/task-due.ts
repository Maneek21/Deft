import { dueDateAsLocalDay, dueDayOffset } from '@/lib/due-date';
import { dateKeyInUserTimezone } from '@/lib/time';

/** Colours come from the fixed status pairs: overdue is the blocked pair, due today the review pair. */
export type TaskDue = { text: string; /** The date in full words for a tooltip. */ date: string; color: string; badge?: string; badgeBg?: string; /** Late: shown with the octagon, so the colour is not alone. */ overdue?: boolean };

/** How a task shows its due date. Finished work is never overdue. */
export function taskDue(value: string | null | undefined, status?: string, now: Date = new Date()): TaskDue | null {
  // A due date is a calendar date: the same date in every time zone (lib/due-date.ts).
  const day = dueDateAsLocalDay(value);
  const offset = dueDayOffset(value, now);
  if (!day || offset === null) return null;
  const todayYear = Number(dateKeyInUserTimezone(now).slice(0, 4));
  const date = day.toLocaleDateString('en-US', day.getFullYear() === todayYear
    ? { month: 'short', day: 'numeric' }
    : { month: 'short', day: 'numeric', year: 'numeric' });
  const quiet = { date, color: 'var(--outline)' };
  if (status === 'done' || status === 'cancelled') return { ...quiet, text: date };
  if (offset < 0) return { date, text: date, color: 'var(--status-blocked-fg)', badge: 'Overdue', badgeBg: 'var(--status-blocked-bg)', overdue: true };
  if (offset === 0) return { date, text: 'Due today', color: 'var(--status-review-fg)', badge: 'Due today', badgeBg: 'var(--status-review-bg)' };
  return { ...quiet, text: offset === 1 ? 'Due tomorrow' : date };
}

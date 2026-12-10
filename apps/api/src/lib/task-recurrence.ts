/**
 * The due date of a recurring task's next occurrence: one day, one or two
 * weeks, or one calendar month after `base`, counted in UTC because due dates
 * are calendar dates stored at midnight UTC.
 *
 * A monthly task due on a day the next month does not have falls on that
 * month's last day: Jan 31 → Feb 28 (Feb 29 in a leap year), Mar 31 → Apr 30.
 * The next occurrence then counts from that date, so a task that started on
 * the 31st stays on the 28th afterwards (known limit; following the first
 * occurrence's day would need the series' original due date).
 */
export function computeNextRecurrenceDate(base: Date, recurrence: string): Date {
  const next = new Date(base.getTime());
  switch (recurrence) {
    case 'daily': next.setUTCDate(next.getUTCDate() + 1); break;
    case 'weekly': next.setUTCDate(next.getUTCDate() + 7); break;
    case 'biweekly': next.setUTCDate(next.getUTCDate() + 14); break;
    case 'monthly': {
      const day = next.getUTCDate();
      // Move to the 1st first, so setting the month never rolls into the one after.
      next.setUTCDate(1);
      next.setUTCMonth(next.getUTCMonth() + 1);
      const lastDay = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
      next.setUTCDate(Math.min(day, lastDay));
      break;
    }
  }
  return next;
}

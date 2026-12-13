/**
 * The due date of a recurring task's next occurrence: one day, one or two
 * weeks, or one calendar month after `base`, counted in UTC because due dates
 * are calendar dates stored at midnight UTC.
 *
 * A monthly task due on a day the next month does not have falls on that
 * month's last day: Jan 31 → Feb 28 (Feb 29 in a leap year), Mar 31 → Apr 30.
 * The occurrence after that goes back to the original day, Feb 28 → Mar 31:
 * `previous` is the due date of the occurrence before `base`, and when `base`
 * is that date moved to a shorter month's last day, its day is kept. No two
 * months in a row are short, so one step back is enough. A due date someone
 * changed is followed as it is.
 */
export function computeNextRecurrenceDate(base: Date, recurrence: string, previous?: Date | null): Date {
  const next = new Date(base.getTime());
  switch (recurrence) {
    case 'daily': next.setUTCDate(next.getUTCDate() + 1); break;
    case 'weekly': next.setUTCDate(next.getUTCDate() + 7); break;
    case 'biweekly': next.setUTCDate(next.getUTCDate() + 14); break;
    case 'monthly': {
      const movedFrom = previous && previous.getUTCDate() > base.getUTCDate()
        && computeNextRecurrenceDate(previous, 'monthly').toISOString().slice(0, 10) === base.toISOString().slice(0, 10)
        ? previous : base;
      const day = movedFrom.getUTCDate();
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

/**
 * The due date of a recurring task's next occurrence: one day, one or two
 * weeks, or one calendar month after `base`.
 */
export function computeNextRecurrenceDate(base: Date, recurrence: string): Date {
  const next = new Date(base.getTime());
  switch (recurrence) {
    case 'daily': next.setDate(next.getDate() + 1); break;
    case 'weekly': next.setDate(next.getDate() + 7); break;
    case 'biweekly': next.setDate(next.getDate() + 14); break;
    case 'monthly': next.setMonth(next.getMonth() + 1); break;
  }
  return next;
}

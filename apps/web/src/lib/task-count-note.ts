import { dueDayOffset } from '@/lib/due-date';

type Counted = { status: string; due_date?: string | null };

const FINISHED = new Set(['done', 'cancelled']);

/**
 * The quiet line under the project's name: how many tasks, and the most pressing dates among the open ones. `total` is
 * the server's count when only one page is loaded; then the dates are left out, because the other pages are not here.
 * They are also left out of a list filtered to dates (`datesChosen`): those are the workspace's when a number on the Team
 * card opened it, and the reader's own today can be another day.
 */
export function taskCountNote(tasks: ReadonlyArray<Counted>, total: number = tasks.length, now: Date = new Date(), datesChosen = false): string {
  const count = `${total} ${total === 1 ? 'task' : 'tasks'}`;
  if (total > tasks.length || datesChosen) return count;
  const days = tasks.filter((task) => !FINISHED.has(task.status)).map((task) => dueDayOffset(task.due_date, now));
  const late = days.filter((day) => day !== null && day < 0).length;
  if (late) return `${count}, ${late} overdue`;
  const today = days.filter((day) => day === 0).length;
  if (today) return `${count}, ${today} due today`;
  const tomorrow = days.filter((day) => day === 1).length;
  return tomorrow ? `${count}, ${tomorrow} due tomorrow` : count;
}

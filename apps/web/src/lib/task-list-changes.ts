import { createSingleFlightRefetch, type RefetchClock } from './task-view-refresh';

// How an open task list follows the changes of its tasks. An event names tasks and carries nothing of them, so only
// those rows are read again, through the list's own audience-checked read. The whole list is read when that is not
// enough: many tasks at once, a task that moved to another parent, or a connection that was lost for a while.

/** Changes within this time are read together. */
export const TASK_CHANGES_WINDOW_MS = 1000;
/** As many as the server answers for at once; for more, the list is read whole. */
export const TASK_CHANGES_MAX = 50;

type ListedTask = { id: string; updated_at: string };

/** Whether `row` says nothing that `shown` does not say already. */
function sameTask(shown: object, row: object): boolean {
  const known = shown as Record<string, unknown>;
  return Object.entries(row).every(([field, value]) => JSON.stringify(known[field]) === JSON.stringify(value));
}

/**
 * The list after `asked` was read again: `rows` are the ones still in it, so what was asked for and is not among them
 * leaves the list. A row older than the one on the screen changes nothing. The same array when nothing changed.
 */
export function withChangedTasks<T extends ListedTask>(
  shown: T[],
  asked: Iterable<string>,
  rows: readonly T[],
  order: (a: T, b: T) => number,
): T[] {
  const read = new Map(rows.map((row) => [row.id, row]));
  const gone = new Set([...asked].filter((id) => !read.has(id)));
  let changed = false;
  const next: T[] = [];
  for (const task of shown) {
    if (gone.has(task.id)) { changed = true; continue; }
    const row = read.get(task.id);
    read.delete(task.id);
    if (!row || Date.parse(row.updated_at) < Date.parse(task.updated_at) || sameTask(task, row)) next.push(task);
    else { changed = true; next.push(row); }
  }
  if (!changed && read.size === 0) return shown;
  return [...next, ...read.values()].sort(order);
}

/**
 * Collects changed tasks for a window and then reads them together, one read at a time. `readChanged` answers false
 * when it could not read them; the whole list is read then. `gone` holds the tasks deleted while a read is under way.
 */
export function createTaskListChanges(
  { readChanged, readAll }: {
    readChanged: (ids: string[], gone: ReadonlySet<string>) => Promise<boolean>;
    readAll: () => Promise<unknown>;
  },
  clock?: RefetchClock,
) {
  let changed = new Set<string>();
  let everything = false;
  let gone = new Set<string>();
  let cancelled = false;
  const reads = createSingleFlightRefetch(async () => {
    const ids = [...changed];
    const whole = everything || ids.length > TASK_CHANGES_MAX;
    changed = new Set();
    everything = false;
    gone = new Set();
    if (!whole && ids.length === 0) return;
    if (!whole && await readChanged(ids, gone)) return;
    if (!cancelled) await readAll();
  }, TASK_CHANGES_WINDOW_MS, clock, TASK_CHANGES_WINDOW_MS);
  return {
    changed(ids: readonly string[]) {
      for (const id of ids) { changed.add(id); gone.delete(id); }
      reads.schedule();
    },
    everything() {
      everything = true;
      reads.schedule();
    },
    deleted(ids: Iterable<string>) {
      for (const id of ids) { changed.delete(id); gone.add(id); }
    },
    cancel() {
      cancelled = true;
      reads.cancel();
    },
  };
}

import { realClock, type RefetchClock } from './task-view-refresh';

// How an open task list follows the changes of its tasks. An event names tasks and carries nothing of them, so only
// those rows are read again, through the list's own audience-checked read. The whole list is read when that is not
// enough: many tasks at once, a task that moved to another parent, or a connection that was lost for a while.

/** A change after a quiet time is read this soon; what comes with it is read with it. */
export const TASK_CHANGES_FIRST_MS = 100;
/** While changes keep coming, reads begin at least this far apart, and what came between them is read together. */
export const TASK_CHANGES_WINDOW_MS = 1000;
/** The table reads its whole page for every change, so it waits longer. */
export const TASK_TABLE_WINDOW_MS = 2000;
/** As many as the server answers for at once; for more, the list is read whole. */
export const TASK_CHANGES_MAX = 50;

type ListedTask = { id: string };

/** The order of a project's list on the server: tasks nobody has dragged share a place and stay in the order they were made in. */
export const byPlace = (a: { sort_order: number; number: number }, b: { sort_order: number; number: number }) => a.sort_order - b.sort_order || a.number - b.number;

/** Whether `row` says nothing that `shown` does not say already. */
function sameTask(shown: object, row: object): boolean {
  const known = shown as Record<string, unknown>;
  return Object.entries(row).every(([field, value]) => JSON.stringify(known[field]) === JSON.stringify(value));
}

/**
 * The list after `asked` was read again: `rows` are the ones still in it, so what was asked for and is not among them
 * leaves the list. The same array when nothing changed. Times are not compared: the reads come one after the other, and
 * what happened during one is in the marks below, so a server clock that was set back cannot hold a task's row fast.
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
    if (!row || sameTask(task, row)) next.push(task);
    else { changed = true; next.push(row); }
  }
  if (!changed && read.size === 0) return shown;
  return [...next, ...read.values()].sort(order);
}

/**
 * What happened to single tasks while a read was under way. For those its answer may be too old: a task deleted since
 * stays away, and one this person changed since keeps its row and has to be read again.
 */
export function createTaskMarks() {
  let now = 0;
  const deleted = new Map<string, number>();
  const changed = new Map<string, number>();
  const changing = new Map<string, number>();
  const own = (id: string, began: number) => changing.has(id) || (changed.get(id) ?? 0) > began;
  return {
    /** Taken when a read begins, and given with its answer. */
    begin: () => now,
    deleted(ids: Iterable<string>) {
      now += 1;
      for (const id of ids) deleted.set(id, now);
    },
    changed(id: string) { changed.set(id, now += 1); },
    /** This person's change is on its way until the returned function is called. */
    changing(id: string): () => void {
      changing.set(id, (changing.get(id) ?? 0) + 1);
      return () => {
        const left = changing.get(id)! - 1;
        if (left > 0) changing.set(id, left);
        else changing.delete(id);
        changed.set(id, now += 1);
      };
    },
    isChanging: (id: string) => changing.has(id),
    /** The rows of an answer as they may be shown over `shown`. */
    rows<T extends ListedTask>(began: number, shown: readonly T[], rows: readonly T[]): T[] {
      const here = new Map(shown.map((task) => [task.id, task]));
      return rows.filter((row) => (deleted.get(row.id) ?? 0) <= began).map((row) => (own(row.id, began) && here.get(row.id)) || row);
    },
    /** The tasks of an answer that have to be read again. */
    again: (began: number, rows: readonly ListedTask[]) => rows.map((row) => row.id).filter((id) => own(id, began)),
  };
}

/**
 * Runs `run` soon after the first `schedule()`, and then at most once per window, counted from the start of the last
 * run. Never two runs at once: a schedule during a run is followed by one more after it. A failed run is ignored, and
 * one that answers false had nothing to do: it does not count.
 */
function createPacedRuns(run: () => Promise<unknown>, windowMs: number, clock: RefetchClock) {
  let timer: unknown = null;
  let lastBegan = -Infinity;
  let running = false;
  let again = false;
  let cancelled = false;

  const begin = async () => {
    timer = null;
    running = true;
    const before = lastBegan;
    lastBegan = clock.now();
    if (await run().catch(() => undefined) === false) lastBegan = before;
    running = false;
    if (again) schedule();
  };

  function schedule() {
    if (cancelled || timer !== null) return;
    again = running;
    if (running) return;
    // Never longer than a window, also when the clock of this computer was set back.
    const wait = Math.min(windowMs, Math.max(TASK_CHANGES_FIRST_MS, lastBegan + windowMs - clock.now()));
    timer = clock.set(() => void begin(), wait);
  }

  return {
    schedule,
    cancel() {
      cancelled = true;
      if (timer !== null) clock.clear(timer);
      timer = null;
    },
  };
}

/**
 * Collects changed tasks and reads them together: the first one soon, more of them once per window, one read at a
 * time. `readChanged` answers false when it could not read them; the whole list is read then.
 */
export function createTaskListChanges(
  { readChanged, readAll }: {
    readChanged: (ids: string[]) => Promise<boolean>;
    readAll: () => Promise<unknown>;
  },
  windowMs = TASK_CHANGES_WINDOW_MS,
  clock: RefetchClock = realClock,
) {
  let changed = new Set<string>();
  let everything = false;
  let cancelled = false;
  const reads = createPacedRuns(async () => {
    const ids = [...changed];
    const whole = everything || ids.length > TASK_CHANGES_MAX;
    changed = new Set();
    everything = false;
    if (!whole && ids.length === 0) return false;
    if (!whole && await readChanged(ids)) return true;
    if (!cancelled) await readAll();
    return true;
  }, windowMs, clock);
  return {
    changed(ids: readonly string[]) {
      for (const id of ids) changed.add(id);
      reads.schedule();
    },
    everything() {
      everything = true;
      reads.schedule();
    },
    deleted(ids: Iterable<string>) {
      for (const id of ids) changed.delete(id);
    },
    cancel() {
      cancelled = true;
      reads.cancel();
    },
  };
}

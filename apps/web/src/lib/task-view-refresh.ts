// When a document's live task view (components/documents/task-view-node.tsx,
// drives S4) reads its rows again, and whose rows it may show.
//
// - Any task event the viewer receives may change which tasks belong in the
//   view (a task reassigned to them, moved into a chosen status, or promoted
//   into a limited list), so every one schedules a refresh, whatever task it
//   names. Events carry ids only; rows are always read again from the server.
// - Refreshes are coalesced and single-flight: a burst makes one request
//   after a quiet window (capped, so a steady stream still refreshes), and
//   events during a request make exactly one more after it.
// - A viewer who loses access to a task gets no event for it (the socket
//   sends a guest only the tasks they may see), so the view also refreshes on
//   a bounded interval while the page is visible, and on focus and reconnect.
// - Rows are shown only under the session scope that fetched them, and
//   nothing is shown while there is no scope (signed out or switching).

export const TASK_VIEW_EVENT_DELAY_MS = 1_500;
export const TASK_VIEW_REFRESH_MS = 60_000;
export const TASK_VIEW_REFRESH_EVENTS = ['task:created', 'task:updated', 'task:bulk_updated', 'task:deleted'] as const;

const REFRESH_EVENTS: ReadonlySet<string> = new Set(TASK_VIEW_REFRESH_EVENTS);

/** True for a task event that may change a task view's rows. */
export function taskViewRefreshesOn(event: string): boolean {
  return REFRESH_EVENTS.has(event);
}

export type RefetchClock = {
  now: () => number;
  set: (run: () => void, ms: number) => unknown;
  clear: (id: unknown) => void;
};

export const realClock: RefetchClock = {
  now: () => Date.now(),
  set: (run, ms) => setTimeout(run, ms),
  clear: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
};

/**
 * Runs `run` once `delayMs` after the last `schedule()` of a burst, and at
 * least every `maxWaitMs` (three windows by default) while a burst lasts.
 * Never two runs at once: a schedule during a run queues one more after it.
 * A failed run is ignored. After `cancel()` nothing runs again.
 */
export function createSingleFlightRefetch(run: () => Promise<unknown>, delayMs = TASK_VIEW_EVENT_DELAY_MS,
  clock: RefetchClock = realClock, maxWaitMs = delayMs * 3) {
  let timer: unknown = null;
  let burstStartedAt = 0;
  let inFlight = false;
  let again = false;
  let cancelled = false;

  const fire = () => {
    timer = null;
    if (cancelled) return;
    inFlight = true;
    void Promise.resolve()
      .then(run)
      .catch(() => undefined)
      .then(() => {
        inFlight = false;
        if (again && !cancelled) {
          again = false;
          schedule();
        }
      });
  };

  function schedule() {
    if (cancelled) return;
    if (inFlight) {
      again = true;
      return;
    }
    const now = clock.now();
    if (timer !== null) clock.clear(timer);
    else burstStartedAt = now;
    const wait = Math.min(delayMs, Math.max(0, burstStartedAt + maxWaitMs - now));
    timer = clock.set(fire, wait);
  }

  return {
    schedule,
    cancel() {
      cancelled = true;
      again = false;
      if (timer !== null) clock.clear(timer);
      timer = null;
    },
  };
}

/** Rows fetched under a session scope. */
export type ScopedRows<T> = { scope: string; rows: T[] };

/** The rows to show under `scope`: only those fetched under that same scope, and none without one. */
export function rowsForScope<T>(fetched: ScopedRows<T> | undefined, scope: string | null | undefined): T[] | undefined {
  if (!scope || !fetched || fetched.scope !== scope) return undefined;
  return fetched.rows;
}

/** A row's assignee as the viewer may read it: their name, "Assigned" when hidden by the people rule, else "Unassigned". */
export function taskViewAssigneeLabel(row: { assignee: { id: string; name: string } | null; assignee_hidden?: boolean }): string {
  if (row.assignee) return row.assignee.name;
  return row.assignee_hidden ? 'Assigned' : 'Unassigned';
}

/**
 * Runs `action` at most once per `intervalMs` (default 1,000 ms): the first call
 * runs at once, calls during the wait fold into one trailing run when the wait
 * ends, and `cancel()` clears the timer and reports whether a trailing run was
 * waiting.
 */
export type ThrottledAction = {
  trigger: () => void;
  cancel: () => boolean;
};

export function atMostOnceEvery(action: () => void, intervalMs = 1_000): ThrottledAction {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let queued = false;

  const finishWindow = () => {
    if (queued) {
      queued = false;
      timer = setTimeout(finishWindow, intervalMs);
      action();
      return;
    }
    timer = null;
  };

  return {
    trigger() {
      if (timer !== null) {
        queued = true;
        return;
      }
      timer = setTimeout(finishWindow, intervalMs);
      action();
    },
    cancel() {
      const wasQueued = queued;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      queued = false;
      return wasQueued;
    },
  };
}

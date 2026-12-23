/** Focus and becoming visible come together when a person returns to a tab: they make one refresh. */
const RETURN_MS = 1_000;

/**
 * Calls `refresh` every `everyMs` while the tab is visible, never while it is hidden, and once on focus or when the
 * tab becomes visible again. The first read is the caller's. `now` refreshes at once and starts the wait over.
 */
export function refreshWhileVisible(refresh: () => void, everyMs: number): { now: () => void; stop: () => void } {
  let timer: ReturnType<typeof setInterval> | undefined;
  let ranAt = -Infinity;
  const wait = () => { clearInterval(timer); timer = document.hidden ? undefined : setInterval(now, everyMs); };
  function now() {
    ranAt = performance.now();
    wait();
    refresh();
  }
  const returned = () => {
    if (document.hidden) {
      clearInterval(timer);
      timer = undefined;
    } else if (timer === undefined || performance.now() - ranAt >= RETURN_MS) now();
  };
  document.addEventListener('visibilitychange', returned);
  window.addEventListener('focus', returned);
  wait();
  return {
    now,
    stop: () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', returned);
      window.removeEventListener('focus', returned);
    },
  };
}

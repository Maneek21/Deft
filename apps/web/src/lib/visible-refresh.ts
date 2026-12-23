/** Focus and becoming visible come together when a person returns to a tab: they make one refresh. */
const RETURN_MS = 1_000;

/**
 * Calls `refresh` every `everyMs` while the tab is visible, never while it is hidden, and once on focus or when the
 * tab becomes visible again. The first read is the caller's. `now` refreshes at once and starts the wait over.
 */
export function refreshWhileVisible(refresh: () => void, everyMs: number): { now: () => void; stop: () => void } {
  let timer: ReturnType<typeof setInterval> | undefined;
  let ranAt = -Infinity;
  // The wall clock too: while a computer sleeps, performance.now() may stand still.
  let ranOn = -Infinity;
  const wait = () => { clearInterval(timer); timer = document.hidden ? undefined : setInterval(now, everyMs); };
  function now() {
    ranAt = performance.now();
    ranOn = Date.now();
    wait();
    refresh();
  }
  const returned = () => {
    if (document.hidden) {
      clearInterval(timer);
      timer = undefined;
    } else if (timer === undefined || performance.now() - ranAt >= RETURN_MS || Date.now() - ranOn >= RETURN_MS) now();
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

/**
 * Makes one `reload` of many live events: the first at once, further ones at most once every `everyMs`, and always one
 * after the last event. While the tab is hidden none runs; what was missed, or was still waiting when the tab was hidden,
 * makes one when it becomes visible again. `spreadMs` puts off each reload an event causes, but not that one, by a random
 * time up to it, so that an event many tabs get at once does not make them all ask at once.
 */
export function groupReloads(reload: () => void, everyMs: number, spreadMs = 0): { ask: () => void; stop: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let ranAt = -Infinity;
  let missed = false;
  const run = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    missed = document.hidden;
    if (missed) return;
    ranAt = performance.now();
    reload();
  };
  const turned = () => {
    if (!document.hidden) { if (missed) run(); return; }
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
    missed = true;
  };
  // Before the page's other listeners, so that a refresh of theirs on return joins this one.
  document.addEventListener('visibilitychange', turned, true);
  return {
    ask: () => {
      if (document.hidden) { missed = true; return; }
      if (timer !== null) return;
      const wait = Math.max(0, ranAt + everyMs - performance.now()) + Math.random() * spreadMs;
      if (wait > 0) timer = setTimeout(run, wait);
      else run();
    },
    stop: () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', turned, true);
    },
  };
}

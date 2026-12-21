import { useEffect } from 'react';

/** Wait between completed reads. While hidden there is no timer or request to resume. */
export function useAgentStatusPoll(read: (signal: AbortSignal) => Promise<void>, delay: number, immediate: boolean) {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending: AbortController | undefined;
    const stop = () => {
      clearTimeout(timer);
      pending?.abort();
      pending = undefined;
    };
    const check = async () => {
      if (document.hidden || pending) return;
      clearTimeout(timer);
      const request = new AbortController();
      pending = request;
      try {
        await read(request.signal);
      } finally {
        if (!request.signal.aborted) {
          pending = undefined;
          if (!document.hidden) timer = setTimeout(check, delay);
        }
      }
    };
    const changed = () => { if (document.hidden) stop(); else void check(); };
    document.addEventListener('visibilitychange', changed);
    if (!document.hidden) {
      if (immediate) void check();
      else timer = setTimeout(check, delay);
    }
    return () => {
      document.removeEventListener('visibilitychange', changed);
      stop();
    };
  }, [read, delay, immediate]);
}

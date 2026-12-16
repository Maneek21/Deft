/**
 * The signal of one request: its own timeout joined to the caller's cancel.
 * Shared by the API client (lib/api.ts) and the room approval reads
 * (hooks/use-room-pending-approvals-refresh.ts). A module of its own, so a
 * test that stands in for the API client still bundles the reads.
 *
 * Where AbortSignal.any is missing (Safari before 17.4, Chrome before 116,
 * Firefox before 124) the two are joined by hand, and `cleanup` removes those
 * listeners: call it once the request, body included, is done.
 */
export function requestSignal(callerSignal: AbortSignal | null | undefined, timeoutMs: number): { signal: AbortSignal; cleanup?: () => void } {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) return { signal: timeout };
  if (typeof AbortSignal.any === 'function') return { signal: AbortSignal.any([callerSignal, timeout]) };
  // Older browsers need explicit cleanup even when neither signal aborts.
  const combined = new AbortController();
  if (callerSignal.aborted) {
    combined.abort(callerSignal.reason);
    return { signal: combined.signal };
  }
  const onCaller = () => combined.abort(callerSignal.reason);
  const onTimeout = () => combined.abort(timeout.reason);
  callerSignal.addEventListener('abort', onCaller, { once: true });
  timeout.addEventListener('abort', onTimeout, { once: true });
  return {
    signal: combined.signal,
    cleanup() {
      callerSignal.removeEventListener('abort', onCaller);
      timeout.removeEventListener('abort', onTimeout);
    },
  };
}

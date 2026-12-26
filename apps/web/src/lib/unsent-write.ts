/**
 * A change that could not be sent, said aloud when the screen that made it
 * says nothing: the API client (lib/api.ts) notes the error of each POST,
 * PATCH, PUT or DELETE that got no answer, because the server was not reached
 * or took too long, and the app layout hears of those nobody caught. A screen
 * that catches the error and says so itself is not repeated.
 */
export const UNSENT_WRITE_MESSAGE = 'Deft could not be reached, so your last change may not be saved. Check it, and try again.';

const unsent = new WeakSet<object>();

/** `error` ended a request of `method`. One the page itself called off is no news. */
export function noteUnsentWrite(method: string | undefined, error: unknown): void {
  const verb = (method ?? 'GET').toUpperCase();
  if (verb === 'GET' || verb === 'HEAD' || !(error instanceof Error || error instanceof DOMException) || error.name === 'AbortError') return;
  unsent.add(error);
}

/** Calls `tell` for each noted error that no code caught; returns the unsubscribe. */
export function onUncaughtUnsentWrite(page: Pick<Window, 'addEventListener' | 'removeEventListener'>, tell: () => void): () => void {
  const listener = ({ reason }: PromiseRejectionEvent) => {
    if (typeof reason === 'object' && reason !== null && unsent.has(reason)) tell();
  };
  page.addEventListener('unhandledrejection', listener);
  return () => page.removeEventListener('unhandledrejection', listener);
}

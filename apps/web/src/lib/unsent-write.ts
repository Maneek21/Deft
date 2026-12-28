import { onSessionEnd } from './session-local-data';

/**
 * A change that could not be sent, said aloud when the screen that made it
 * says nothing: the API client (lib/api.ts) notes the error of each POST,
 * PATCH, PUT or DELETE that got no answer, because the server was not reached
 * or took too long, and the app layout hears of those nobody caught. A screen
 * that catches the error and says so itself is not repeated. The message goes
 * when each change it was about was answered later.
 *
 * A change that is still without an answer after a while is said too, until
 * the answer comes. The request goes on.
 */
export const UNSENT_WRITE_MESSAGE = 'Deft could not be reached, so your last change may not be saved. Check it, and try again.';
export const SLOW_WRITE_MESSAGE = 'Your last change is taking longer than usual and may not be saved yet.';
export const SLOW_WRITE_MS = 20_000;

/** `method path`, or an empty text where the path is not known. */
const unsent = new WeakMap<object, string>();
const nameOf = (method: string, path: string | undefined) => (path === undefined ? '' : `${method} ${path}`);
/** The changes that the message on the screen is about. */
const told = new Set<string>();
const answered = new Set<() => void>();

/** Something between here and Deft answered for it (502, 503 or 504 without words of Deft's own). */
export class UnansweredWriteError extends TypeError {
  constructor() { super('Deft could not be reached. Try again.'); }
}

/** Whether a 502, 503 or 504 comes from Deft itself, which says why. The response can still be read. */
export async function isUnanswered(response: Response): Promise<boolean> {
  if (![502, 503, 504].includes(response.status)) return false;
  const body = await response.clone().json().catch(() => null) as { error?: unknown; code?: unknown } | null;
  const own = typeof body?.error === 'string' || (typeof body?.error === 'object' && body.error !== null) || typeof body?.code === 'string';
  return !own;
}

/** `error` ended a request of `method`. One the page itself called off is no news. */
export function noteUnsentWrite(method: string | undefined, error: unknown, path?: string): void {
  const verb = (method ?? 'GET').toUpperCase();
  if (verb === 'GET' || verb === 'HEAD' || !(error instanceof Error || error instanceof DOMException) || error.name === 'AbortError') return;
  unsent.set(error, nameOf(verb, path));
}

/** The same change was saved now. */
export function noteSentWrite(method: string, path: string): void {
  if (told.delete(nameOf(method.toUpperCase(), path)) && told.size === 0) for (const over of [...answered]) over();
}

/**
 * Calls `tell` for each noted error that no code caught, and `over` once all of those changes were saved after all.
 * `shown`: whether the message is still there; closed by the person, it is done with. Returns the unsubscribe.
 */
export function onUncaughtUnsentWrite(page: Pick<Window, 'addEventListener' | 'removeEventListener'>, tell: () => void, { shown = () => true, over = () => {} }: { shown?: () => boolean; over?: () => void } = {}): () => void {
  const listener = ({ reason }: PromiseRejectionEvent) => {
    if (typeof reason !== 'object' || reason === null || !unsent.has(reason)) return;
    if (!shown()) told.clear();
    told.add(unsent.get(reason)!);
    tell();
  };
  page.addEventListener('unhandledrejection', listener);
  answered.add(over);
  return () => { page.removeEventListener('unhandledrejection', listener); answered.delete(over); told.clear(); };
}

/** Requests that may take long: answers of the agent, files, and what a server elsewhere is asked. Or that save nothing. */
const MAY_BE_SLOW = /\/(ai|ask|approve|mcp-connections|recap|standup|capture-discussion|sync|refresh-tools|imports?|import-csv|task-imports|exports?|uploads?|stream|preview|search|rows|resolve|reach|backlinks|inventory|login|signup)(?=[/?]|$)/;
/** "Clear" and "Mark seen" in the Inbox are ordinary changes, whatever the word at the end of their path. */
const mayBeSlow = (path: string) => MAY_BE_SLOW.test(path) && !path.startsWith('/api/attention/');
const waiting = new Set<object>();
const slowListeners = new Set<(waits: boolean) => void>();
/** The clocks of the changes that have no answer yet. */
const clocks = new Set<ReturnType<typeof setTimeout>>();
// They are changes of the person before, and nothing to whoever comes next.
onSessionEnd(() => {
  for (const clock of clocks) clearTimeout(clock);
  clocks.clear();
  if (waiting.size === 0) return;
  waiting.clear();
  for (const listener of [...slowListeners]) listener(false);
});

/** Hears when a change is without an answer for long (true), and when none is any more (false). */
export function onSlowWrite(listener: (waits: boolean) => void): () => void {
  slowListeners.add(listener);
  return () => { slowListeners.delete(listener); };
}

/** The answer of `request`, a change of `path`, as it comes. */
export async function watchWrite<T>(path: string, request: Promise<T>): Promise<T> {
  if (mayBeSlow(path)) return request;
  const one = {};
  const timer = setTimeout(() => {
    clocks.delete(timer);
    waiting.add(one);
    if (waiting.size === 1) for (const listener of [...slowListeners]) listener(true);
  }, SLOW_WRITE_MS);
  clocks.add(timer);
  try {
    return await request;
  } finally {
    clearTimeout(timer);
    clocks.delete(timer);
    if (waiting.delete(one) && waiting.size === 0) for (const listener of [...slowListeners]) listener(false);
  }
}

// The phone app's side of the page (mobile/CONTRACT.md) without the server's: lib/api.ts needs it when a session ends,
// and lib/deft-app.ts builds on both.

export interface DeftApp {
  version: 1;
  platform: 'ios' | 'android';
  /** Rejects with `{ code, message }`. */
  call(method: string, params?: object): Promise<unknown>;
}

declare global {
  interface Window { deftApp?: DeftApp }
}

const CALL_MS = 5_000;
/** The longest the way to the sign-in page waits for the app. */
const SESSION_END_MS = 1_000;

/**
 * For the root layout's <head>: marks <html> inside the app before anything is painted, so a page can hide from the
 * first paint what is not for the app. A constant; in a browser it does nothing.
 */
export const DEFT_APP_MARK_SCRIPT = "(function(){var a=window.deftApp;if(a)if(a.version===1)if(typeof a.call==='function')document.documentElement.setAttribute('data-deft-app','')})()";

export function deftApp(): DeftApp | null {
  if (typeof window === 'undefined') return null;
  const app = window.deftApp;
  return app?.version === 1 && typeof app.call === 'function' ? app : null;
}

export async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('The Deft app did not answer. Try again.')), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

export const callApp = async <T>(app: DeftApp, method: string, params?: object, ms = CALL_MS): Promise<T> =>
  within(app.call(method, params) as Promise<T>, ms);

let ending: Promise<unknown> = Promise.resolve();

/** Settles once the app has heard of every session that ended so far. */
export const appSessionEnded = () => ending;

/**
 * A session ended without Sign out: the app forgets its keys and takes its shown notifications away. Whose phone it
 * was stays remembered (lib/deft-app.ts), so the same account gets its notifications back when it signs in again.
 * Asks the app at once, never waits longer than SESSION_END_MS and never rejects. Null in a browser: nothing to wait for.
 */
export function endAppSession(): Promise<void> | null {
  const app = deftApp();
  if (!app) return null;
  const forgotten = callApp(app, 'push.disable').then(() => undefined, () => undefined);
  ending = Promise.all([ending, forgotten]);
  return within(forgotten, SESSION_END_MS).catch(() => undefined);
}

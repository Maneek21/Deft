import { isPausedRefusal, PAUSED_PASSWORD_MESSAGE } from './paused-notice';

/** Requests of the password pages: how long they wait, and what they say when the server gives no answer or only reads. */
export const ANSWER_WITHIN_MS = 8_000;
export const COULD_NOT_REACH = 'Could not reach the server. Try again in a moment.';

/** Posts and answers with what went wrong, in `words` for a refusal by its status and body, or null when it was done. */
export async function postOrSay(url: string, body: object, words: (status: number, error: string | null) => string): Promise<string | null> {
  const signal = AbortSignal.timeout(ANSWER_WITHIN_MS);
  try {
    const res = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
    });
    if (res.ok) return null;
    if (await isPausedRefusal(res)) return PAUSED_PASSWORD_MESSAGE;
    const answer = await res.json().catch(() => null) as { error?: unknown } | null;
    // It began, but did not end in time.
    if (answer === null && signal.aborted) return COULD_NOT_REACH;
    const said = answer?.error;
    return words(res.status, typeof said === 'string' && said ? said : null);
  } catch {
    return COULD_NOT_REACH;
  }
}

/** While somebody goes on typing it is said again this often, so that it does not run out for the others. */
export const TYPING_REPEAT_MS = 3_000;
/** A pause this long ends it. */
export const TYPING_PAUSE_MS = 3_000;
/** Not heard of for this long, somebody is not typing any more: their page closed, or lost its connection. */
export const TYPING_GONE_MS = 7_000;

/** Tells a room that this person types, once in a while and not for each letter, and when they stop. */
export function createTypingSignal(send: (event: 'typing:start' | 'typing:stop') => void) {
  let saidAt: number | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    clearTimeout(timer);
    if (saidAt === null) return;
    saidAt = null;
    send('typing:stop');
  };
  return {
    typed() {
      if (saidAt === null || Date.now() - saidAt >= TYPING_REPEAT_MS) {
        saidAt = Date.now();
        send('typing:start');
      }
      clearTimeout(timer);
      timer = setTimeout(stop, TYPING_PAUSE_MS);
    },
    stop,
  };
}

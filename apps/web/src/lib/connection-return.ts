import type { Socket } from 'socket.io-client';

/** Since when a connection is lost, for a part that opens meanwhile. */
const lostSince = new WeakMap<object, number>();

/**
 * After a restart every window connects again at about the same time: what they read then is spread over this long, as
 * the badge's reads are (hooks/use-inbox-count.ts).
 */
const REJOIN_SPREAD_MS = 3_000;
export const spreadDelay = () => Math.random() * REJOIN_SPREAD_MS;

/**
 * Calls `onReturn` once when the connection is back after it was lost: what changed meanwhile was told to nobody here.
 * The server says `presence:init` once this page hears the workspace again; the first one after loading has missed
 * nothing. A page that opened without a connection never had one to lose: its failed attempts count too. Each window
 * waits its own short time, so that many do not read at once. Returns the way to stop.
 */
export function onConnectionReturn(socket: Pick<Socket, 'on' | 'off'>, onReturn: () => void): () => void {
  let answered: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let waitingForVisible = false;
  const clearVisibility = () => {
    if (waitingForVisible && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibility);
    }
    waitingForVisible = false;
  };
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(onReturn, spreadDelay());
  };
  const onVisibility = () => {
    if (typeof document !== 'undefined' && document.hidden) return;
    clearVisibility();
    schedule();
  };
  const onLost = () => {
    clearTimeout(timer);
    clearVisibility();
    if (!lostSince.has(socket)) lostSince.set(socket, Date.now());
  };
  const onBack = () => {
    const lostAt = lostSince.get(socket);
    if (lostAt === undefined || lostAt === answered) return;
    answered = lostAt;
    // Every other listener of this event still finds it.
    queueMicrotask(() => { lostSince.delete(socket); answered = undefined; });
    clearTimeout(timer);
    clearVisibility();
    if (typeof document !== 'undefined' && document.hidden) {
      waitingForVisible = true;
      document.addEventListener('visibilitychange', onVisibility);
      return;
    }
    schedule();
  };
  socket.on('disconnect', onLost);
  socket.on('connect_error', onLost);
  socket.on('presence:init', onBack);
  return () => {
    clearTimeout(timer);
    clearVisibility();
    socket.off('disconnect', onLost);
    socket.off('connect_error', onLost);
    socket.off('presence:init', onBack);
  };
}

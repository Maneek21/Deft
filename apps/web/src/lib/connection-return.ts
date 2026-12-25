import type { Socket } from 'socket.io-client';

/** Since when a connection is lost, for a part that opens meanwhile. */
const lostSince = new WeakMap<object, number>();

/**
 * Calls `onReturn` once when the connection is back after it was lost: what changed meanwhile was told to nobody here.
 * The server says `presence:init` once this page hears the workspace again; the first one after loading has missed
 * nothing. Returns the way to stop.
 */
export function onConnectionReturn(socket: Pick<Socket, 'on' | 'off'>, onReturn: (lostAt: number) => void): () => void {
  let answered: number | undefined;
  const onLost = () => { if (!lostSince.has(socket)) lostSince.set(socket, Date.now()); };
  const onBack = () => {
    const lostAt = lostSince.get(socket);
    if (lostAt === undefined || lostAt === answered) return;
    answered = lostAt;
    // Every other listener of this event still finds it.
    queueMicrotask(() => { lostSince.delete(socket); answered = undefined; });
    onReturn(lostAt);
  };
  socket.on('disconnect', onLost);
  socket.on('presence:init', onBack);
  return () => {
    socket.off('disconnect', onLost);
    socket.off('presence:init', onBack);
  };
}

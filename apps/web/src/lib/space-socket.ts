type SpaceSocket = {
  connected: boolean;
  emit: (event: string, ...args: unknown[]) => unknown;
  on: (event: string, listener: () => void) => unknown;
  off: (event: string, listener: () => void) => unknown;
};

// The newest join of each open conversation; settles when the server has
// handled it.
const joins = new Map<string, Promise<void>>();
// A server that does not answer must not keep the catch-up waiting.
const JOIN_ANSWER_TIMEOUT_MS = 5_000;

/** Settles when the server has handled the newest join of this conversation, or at once when there is none. */
export function spaceJoined(spaceId: string): Promise<void> {
  return joins.get(spaceId) ?? Promise.resolve();
}

/** Keep the active space subscription alive across Socket.IO reconnects. */
export function subscribeToSpace(socket: SpaceSocket, spaceId: string) {
  const join = () => {
    joins.set(spaceId, new Promise((resolve) => {
      const timer = setTimeout(resolve, JOIN_ANSWER_TIMEOUT_MS);
      socket.emit('space:join', spaceId, () => {
        clearTimeout(timer);
        resolve();
      });
    }));
  };

  if (socket.connected) join();
  socket.on('connect', join);

  return () => {
    socket.off('connect', join);
    joins.delete(spaceId);
    if (socket.connected) socket.emit('space:leave', spaceId);
  };
}

export type CatchUpResult = 'ok' | 'failed' | 'superseded';

// Conversations that may have missed socket events and still need a
// successful catch-up read. Module-level so the knowledge survives an effect
// being recreated, or a conversation opened while the socket is down.
const needsCatchUp = new Set<string>();
// Oldest entries are evicted past this size. A conversation opened again
// later does a fresh history read anyway.
const MAX_PENDING_CATCH_UPS = 50;

function markNeedsCatchUp(key: string) {
  needsCatchUp.delete(key);
  needsCatchUp.add(key);
  while (needsCatchUp.size > MAX_PENDING_CATCH_UPS) {
    const oldest = needsCatchUp.values().next().value;
    if (oldest === undefined) break;
    needsCatchUp.delete(oldest);
  }
}

/** How many conversations are waiting to catch up (for tests). */
export function pendingCatchUpCount(): number {
  return needsCatchUp.size;
}

/**
 * Run `catchUp` on the next connect whenever `key` may have missed events:
 * the socket was down when this started watching, or dropped since. The
 * flag clears only after a catch-up succeeds with no disconnect during it;
 * a failed one keeps it, and `retry()` runs another. A watcher created while
 * connected runs any catch-up still pending for `key` at once.
 *
 * `ready` is waited for first. New messages only arrive once the conversation
 * has been joined again, so a read made before that could miss one.
 */
export function watchCatchUp(
  socket: Pick<SpaceSocket, 'connected' | 'on' | 'off'>,
  key: string,
  catchUp: () => Promise<CatchUpResult>,
  ready?: () => Promise<void>,
) {
  if (!socket.connected) markNeedsCatchUp(key);
  let drops = 0;
  let disposed = false;
  const run = async (): Promise<CatchUpResult> => {
    const dropsAtStart = drops;
    if (ready) {
      // Every listener of this connect runs first, the one that joins included.
      await Promise.resolve();
      await ready();
      if (disposed) return 'superseded';
    }
    const result = await catchUp();
    if (!disposed && result === 'ok' && drops === dropsAtStart) needsCatchUp.delete(key);
    return result;
  };
  const onDisconnect = () => {
    drops += 1;
    markNeedsCatchUp(key);
  };
  const onConnect = () => {
    if (needsCatchUp.has(key)) void run();
  };
  socket.on('disconnect', onDisconnect);
  socket.on('connect', onConnect);
  // Created while already connected with work left over (for example a
  // failed catch-up before the effect re-ran): do it now, not on the next connect.
  if (socket.connected && needsCatchUp.has(key)) void run();
  return {
    retry: () => {
      markNeedsCatchUp(key);
      return run();
    },
    dispose: () => {
      disposed = true;
      socket.off('disconnect', onDisconnect);
      socket.off('connect', onConnect);
    },
  };
}

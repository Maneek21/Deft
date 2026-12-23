import type { MemberJoinedEvent } from './public-spaces';

type SpaceSocket = {
  connected: boolean;
  emit: (event: string, ...args: unknown[]) => unknown;
  on: (event: string, listener: (event?: MemberJoinedEvent) => void) => unknown;
  off: (event: string, listener: (event?: MemberJoinedEvent) => void) => unknown;
};

// The newest join of each open conversation; settles when the server has
// handled it.
const joins = new Map<string, Promise<void>>();

/** Settles when the server has handled the newest join of this conversation, or at once when there is none. */
export function spaceJoined(spaceId: string): Promise<void> {
  return joins.get(spaceId) ?? Promise.resolve();
}

// How long an opening chat holds its history read for the join. A read made
// after the join misses nothing, so one is enough; a join that takes longer
// must not keep the chat empty.
const OPENING_JOIN_WAIT_MS = 500;

/**
 * Waits, on a connected socket, until this conversation's join is handled and
 * whoever waits for it has started reading. Gives up after OPENING_JOIN_WAIT_MS.
 */
export async function openingJoinHandled(socket: Pick<SpaceSocket, 'connected'>, spaceId: string): Promise<void> {
  // The chat asks to join in the same commit that opens it.
  await Promise.resolve();
  if (!socket.connected || !joins.has(spaceId)) return;
  await settlesInTime(spaceJoined(spaceId), OPENING_JOIN_WAIT_MS);
  await new Promise((resolve) => setTimeout(resolve, 0));
}

// Initial history can be read before the room starts receiving events.
// Both the open chat and its thread wait on the same checked join, including
// a watcher that starts between the join request and its answer.
const joinWatchers = new Set<(joined: Promise<void>) => void>();
const catchUpJoins = new WeakSet<Promise<void>>();
const notifiedJoins = new WeakSet<Promise<void>>();

function expectCatchUp(joined: Promise<void>) {
  if (notifiedJoins.has(joined)) return;
  notifiedJoins.add(joined);
  for (const listener of joinWatchers) listener(joined);
}

// Pause before sending a join the server could not finish yet, doubling each time.
const JOIN_RETRY_FIRST_MS = 1_000;
const JOIN_RETRY_MAX_MS = 30_000;

function asksToRetry(reply: unknown): boolean {
  return typeof reply === 'object' && reply !== null && (reply as { retry?: unknown }).retry === true;
}

/** Keep the active space subscription alive across reconnects and re-adds. */
export function subscribeToSpace(socket: SpaceSocket, spaceId: string, userId?: string) {
  // Bumped by every new join and by leaving, so an older join stops.
  let generation = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    generation += 1;
    clearTimeout(retryTimer);
    retryTimer = undefined;
  };
  const join = () => {
    stop();
    const mine = generation;
    let tries = 0;
    let settled = false;
    const joined = new Promise<void>((resolve) => {
      const send = () => socket.emit('space:join', spaceId, (reply?: unknown) => {
        if (generation !== mine) return;
        if (!asksToRetry(reply)) {
          settled = true;
          catchUpJoins.delete(joined);
          notifiedJoins.delete(joined);
          resolve();
          return;
        }
        if (tries === 0) expectCatchUp(joined);
        const wait = Math.min(JOIN_RETRY_MAX_MS, JOIN_RETRY_FIRST_MS * 2 ** tries);
        tries += 1;
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          if (generation === mine && socket.connected) send();
        }, wait);
      });
      send();
    });
    if (!settled) catchUpJoins.add(joined);
    joins.set(spaceId, joined);
    return joined;
  };

  const onAdded = (event?: MemberJoinedEvent) => {
    if (!socket.connected || !userId || event?.space_id !== spaceId || event.user_id !== userId) return;
    // This notice can be stale. Request the usual server check, never
    // restore a room locally or rejoin a call.
    expectCatchUp(join());
  };
  if (socket.connected) expectCatchUp(join());
  socket.on('connect', join);
  socket.on('space:member_joined', onAdded);

  return () => {
    stop();
    socket.off('connect', join);
    socket.off('space:member_joined', onAdded);
    joins.delete(spaceId);
    if (socket.connected) socket.emit('space:leave', spaceId);
  };
}

// A join that is not confirmed must not keep the catch-up waiting for longer.
const JOIN_WAIT_MS = 5_000;

/** True when `joined` settles in time. */
function settlesInTime(joined: Promise<void>, waitMs = JOIN_WAIT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), waitMs);
    void joined.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

export type CatchUpResult = 'ok' | 'failed' | 'superseded';

// Conversations that may have missed socket events and still need a
// successful catch-up read, each with the number of its latest mark. Only a
// read started after that mark may clear it. Module-level so the knowledge
// survives an effect being recreated, or a conversation opened while the
// socket is down.
const needsCatchUp = new Map<string, number>();
let marks = 0;
// Oldest entries are evicted past this size. A conversation opened again
// later does a fresh history read anyway.
const MAX_PENDING_CATCH_UPS = 50;

function markNeedsCatchUp(key: string) {
  needsCatchUp.delete(key);
  needsCatchUp.set(key, ++marks);
  while (needsCatchUp.size > MAX_PENDING_CATCH_UPS) {
    const oldest = needsCatchUp.keys().next().value;
    if (oldest === undefined) break;
    needsCatchUp.delete(oldest);
  }
}

/** How many conversations are waiting to catch up (for tests). */
export function pendingCatchUpCount(): number {
  return needsCatchUp.size;
}

/**
 * Run `catchUp` after a connected subscription starts, or on the next
 * connect if the socket was down when watching started or dropped since. The
 * flag clears only after a catch-up succeeds while connected throughout and
 * nothing marked `key` again since it started; a failed one keeps it, and
 * `retry()` runs another. A watcher created while
 * connected runs any catch-up still pending for `key` at once.
 *
 * `ready` is waited for first. New messages only arrive once the conversation
 * has been joined again, so a read made before that could miss one. When it
 * takes too long the page reads anyway, and once more when it is ready. A
 * join the server asks to send again also leads to a read once it is handled.
 */
export function watchCatchUp(
  socket: Pick<SpaceSocket, 'connected' | 'on' | 'off'>,
  key: string,
  catchUp: () => Promise<CatchUpResult>,
  ready?: () => Promise<void>,
) {
  if (!socket.connected) markNeedsCatchUp(key);
  let disposed = false;
  let runs = 0;
  let latestRun: Promise<CatchUpResult> | undefined;
  // The wait for the newest join seen. Runs on the same join share its
  // deadline, so a Retry or a resend request cannot put the read off.
  let wait: { joined: Promise<void>; inTime: Promise<boolean>; settled: boolean; followUp: boolean } | undefined;
  const waitFor = (joined: Promise<void>) => {
    if (wait?.joined === joined) return wait;
    const next = { joined, inTime: settlesInTime(joined), settled: false, followUp: false };
    void joined.then(() => { next.settled = true; });
    wait = next;
    return next;
  };
  const run = (): Promise<CatchUpResult> => {
    runs += 1;
    latestRun = read(runs);
    return latestRun;
  };
  const read = async (mine: number): Promise<CatchUpResult> => {
    // A disconnect, a delayed join or a Retry while this read is in flight
    // marks the conversation again; this read then leaves the mark in place.
    const markAtStart = needsCatchUp.get(key);
    let live = socket.connected;
    if (ready) {
      // Every listener of this connect runs first, the one that joins included.
      await Promise.resolve();
      const current = waitFor(ready());
      const inTime = (await current.inTime) || current.settled;
      if (disposed) return 'superseded';
      // A newer run waits for the newest join and reads after it.
      if (mine !== runs && latestRun) return latestRun;
      if (!inTime) {
        live = false;
        if (!current.followUp) {
          current.followUp = true;
          void current.joined.then(() => {
            if (!disposed && needsCatchUp.has(key)) void run();
          });
        }
      }
    }
    const result = await catchUp();
    if (!disposed && result === 'ok' && live && needsCatchUp.get(key) === markAtStart) needsCatchUp.delete(key);
    return result;
  };
  const onDisconnect = () => markNeedsCatchUp(key);
  const onConnect = () => {
    if (needsCatchUp.has(key)) void run();
  };
  const onJoin = (joined: Promise<void>) => {
    if (disposed || !ready || ready() !== joined) return;
    markNeedsCatchUp(key);
    void run();
  };
  socket.on('disconnect', onDisconnect);
  socket.on('connect', onConnect);
  joinWatchers.add(onJoin);
  if (socket.connected && ready && catchUpJoins.has(ready())) markNeedsCatchUp(key);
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
      joinWatchers.delete(onJoin);
    },
  };
}

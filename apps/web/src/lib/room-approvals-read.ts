/**
 * How a room's approval lists are read (Q06): the pending approvals under its
 * messages (`/api/agent/actions/pending-by-space`) and their receipts
 * (`/api/agent/actions/settled-by-space`).
 *
 * Both sit under `/api/agent/*`, whose per-user limit is the agent's (30 a
 * minute in production, middleware/rate-limit.ts). Every switch to a room read
 * both again, so moving between a few DMs spent the minute and the lists came
 * back 429. And SWR never polls a key whose last read failed, and the receipts
 * were never retried, so "Could not load approvals." stayed until the room was
 * opened again.
 *
 * So:
 * - a room opened again within ROOM_APPROVALS_DEDUPE_MS shows what was just
 *   read, without a new read. An approval event or decision anywhere drops
 *   that for every room this tab has read (useRoomApprovalsInvalidation, in
 *   the app layout), so a room is never kept on a list older than one;
 * - after a 429 no room reads either list until its Retry-After has passed
 *   (one cooldown for the viewer, since the limit is theirs): a switch back, a
 *   focus or an event inside it waits, and then reads once per room;
 * - a failed read is read again on its own, one retry per room at a time,
 *   dropped once a read works, and not while the tab is hidden;
 * - no read runs in a hidden tab: it waits until the tab is shown again, and
 *   everything asked for meanwhile is that one read.
 *
 * And since the 170 retest (quick switches between DMs, with reloads, still
 * showed the error):
 * - one read per room list at a time, shared by everything that asks for it,
 *   unless fresh data was asked for after it went out (an approval event, a
 *   decision, a reconnect: markRoomApprovalsStale); then one more read follows
 *   it, and everyone waiting on the older read gets the newer one's answer;
 * - a switch to another conversation cancels the read of the room left, and
 *   a cancelled read is never shown as an error;
 * - a 429 is read again once, quietly, after its Retry-After with back-off;
 *   only if that also fails does the room show "Could not load approvals."
 *   with Retry;
 * - each wait (a Retry-After, a hidden tab) lets go of its timer and its
 *   listeners as soon as it ends or its read is cancelled.
 */
import { parseRetryAfterMs, refreshBackoffDelayMs } from './api';

/** Back to a room within this long, nothing is read again; longer than a quick round of DMs, shorter than the poll. */
export const ROOM_APPROVALS_DEDUPE_MS = 20_000;

/** A Retry-After the server did not say is taken as this; one it did is honoured up to the limit's window. */
const DEFAULT_RETRY_AFTER_MS = 5_000;
const MAX_RETRY_AFTER_MS = 60_000;

/** The keys of a room's two approval lists. */
const ROOM_APPROVALS_KEY = /^\/api\/agent\/actions\/(pending|settled)-by-space\?/;
export function isRoomApprovalsKey(key: unknown): key is string {
  return typeof key === 'string' && ROOM_APPROVALS_KEY.test(key);
}

/** A read the server refused with `status`; a 429 says when to try again. */
export class RoomApprovalsReadError extends Error {
  constructor(readonly status: number, readonly retryAfterMs: number, what: string) {
    super(`Unable to load ${what} (${status})`);
    this.name = 'RoomApprovalsReadError';
  }
}

export function roomApprovalsReadError(response: Pick<Response, 'status' | 'headers'>, what: string): RoomApprovalsReadError {
  return new RoomApprovalsReadError(response.status, parseRetryAfterMs(response.headers.get('Retry-After')), what);
}

export function isRateLimitedRead(error: unknown): boolean {
  return error instanceof RoomApprovalsReadError && error.status === 429;
}

export type Clock = {
  now: () => number;
  set: (run: () => void, ms: number) => unknown;
  clear: (handle: unknown) => void;
  /** Whether nobody can see the tab; the page's visibility when left out. */
  hidden?: () => boolean;
  /** Runs `run` once the tab may be visible again, and returns how to stop waiting; the page's visibilitychange when left out. */
  onVisible?: (run: () => void) => () => void;
  /** The spread of a retry's wait; Math.random when left out. */
  random?: () => number;
};
const pageHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
function onPageVisible(run: () => void): () => void {
  if (typeof document === 'undefined') {
    run();
    return () => undefined;
  }
  const stop = () => document.removeEventListener('visibilitychange', listener);
  const listener = () => {
    if (document.visibilityState === 'hidden') return;
    stop();
    run();
  };
  document.addEventListener('visibilitychange', listener);
  return stop;
}
const browserClock: Clock = {
  now: () => Date.now(),
  set: (run, ms) => setTimeout(run, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Until when this tab's reads of either list wait: the viewer's Retry-After. */
let cooldownUntil = 0;

/**
 * How a room list's view comes and goes: how long after the last view of a
 * room is gone its read in flight is cancelled. A view that comes straight
 * back (React remounting the room, the thread panel opening beside it) keeps
 * the read.
 */
export const ROOM_APPROVALS_LEAVE_MS = 0;

/** A read cancelled because nobody looks at its room any more (a switch to another conversation). Never shown. */
export class RoomApprovalsReadAborted extends Error {
  constructor(readonly key: string) {
    super('The approvals read was cancelled');
    this.name = 'RoomApprovalsReadAborted';
  }
}

export function isAbortedRead(error: unknown): boolean {
  return error instanceof RoomApprovalsReadAborted
    || (typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'RoomApprovalsReadAborted');
}

/** The error a room's list shows: none for a read cancelled by a switch, which says nothing about the list. */
export function shownRoomApprovalsError<E>(error: E): E | undefined {
  return isAbortedRead(error) ? undefined : error;
}

type Flight = {
  /** Its own read: the request, its quiet retry and their waits. */
  run: Promise<unknown>;
  /** What its callers get: its own answer, or that of the read that followed it (`next`). */
  result: Promise<unknown>;
  controller: AbortController;
  /** Whether its request is out, and how many times fresh data had been asked for when it went. */
  sent: boolean;
  covers: number;
  /** When its request went out (the clock's time). */
  sentAt?: number;
  /** The read still running before it (it starts once that one is done), and the one that follows it. */
  prev?: Flight;
  next?: Flight;
  /** Refused (429) with a read following it: when that read sends the one quiet retry in its place. */
  retryAt?: number;
};
/** The newest read of each room list: waiting (a Retry-After, a hidden tab, the read before it) or sent. */
const flights = new Map<string, Flight>();
/** How many times fresh data was asked for, by room list. */
const stale = new Map<string, number>();
/** How many of those the last read that worked had gone out after, by room list. */
const answered = new Map<string, number>();
/** How many views show each room list, and the cancel waiting for a room nobody shows any more. */
const views = new Map<string, number>();
const leaving = new Map<string, unknown>();

/**
 * Fresh data was asked for (an approval event, a decision, a reconnect): a
 * read of `key` already out may hold a list from before, so the next ask is
 * not answered with it. One more read follows it instead (readRoomApprovals).
 */
export function markRoomApprovalsStale(key: string): void {
  if (!isRoomApprovalsKey(key)) return;
  stale.set(key, (stale.get(key) ?? 0) + 1);
}

/**
 * When the viewer's approval events started to flow on the current
 * connection: the server joins the room they go to (`org-user:<org>:<user>`)
 * only after its access checks, well after Socket.IO's own CONNECT, and sends
 * `presence:init` once it has (apps/api/src/socket.ts). Null until that
 * arrives on this connection, and again from a disconnect on.
 */
let eventsReadyAt: number | null = null;

/** `presence:init` arrived on this connection: approval events reach this tab from now on (lib/socket.ts). */
export function noteRoomApprovalEventsReady(at: number = Date.now()): void {
  if (eventsReadyAt === null) eventsReadyAt = at;
}

/** A new connection that is not ready yet, a disconnect, or a logout: approval events may not arrive (lib/socket.ts). */
export function noteRoomApprovalEventsDown(): void {
  eventsReadyAt = null;
}

/**
 * A conversation's catch-up on a join: a read of `key` that went out after
 * the approval events started to flow on this connection missed none, since
 * every event after it marks it stale on its own, so the catch-up joins it
 * (one read per list on a switch). Any other read is marked stale and one
 * more read follows it: one from before readiness (a reload, a reconnect,
 * the gap between CONNECT and the server's room joins), from while the
 * socket was down, or from an earlier connection. Until readiness this is
 * the plain markRoomApprovalsStale.
 */
export function markRoomApprovalsStaleAfterOutage(key: string): void {
  const flight = flights.get(key);
  if (eventsReadyAt !== null && flight?.sent && flight.sentAt !== undefined && flight.sentAt > eventsReadyAt) return;
  markRoomApprovalsStale(key);
}

type CatchUpSocket = {
  connected?: boolean;
  on: (event: string, listener: (event?: { space_id?: unknown; user_id?: unknown }) => void) => unknown;
  off: (event: string, listener: (event?: { space_id?: unknown; user_id?: unknown }) => void) => unknown;
};

/**
 * How a conversation's catch-up marks its two lists (components/space-chat.tsx).
 * A catch-up that is a plain join on a live connection uses
 * markRoomApprovalsStaleAfterOutage. A catch-up after the viewer was added to
 * the conversation again (`space:member_joined`: a read sent before the
 * membership took effect must not answer it), its Retry (`force`), and any
 * catch-up while the socket is down always mark the lists stale.
 */
export function watchRoomApprovalsCatchUp(socket: CatchUpSocket, spaceId: string, userId: string | null | undefined) {
  let fresh = false;
  const onAdded = (event?: { space_id?: unknown; user_id?: unknown }) => {
    if (userId && event?.space_id === spaceId && event.user_id === userId) fresh = true;
  };
  socket.on('space:member_joined', onAdded);
  return {
    /** The next catch-up reads both lists afresh, whatever is in flight. */
    force(): void {
      fresh = true;
    },
    /** Marks `keys` for the catch-up about to read them. */
    mark(keys: readonly string[]): void {
      const plain = fresh || !socket.connected;
      fresh = false;
      for (const key of keys) {
        if (plain) markRoomApprovalsStale(key);
        else markRoomApprovalsStaleAfterOutage(key);
      }
    },
    dispose(): void {
      socket.off('space:member_joined', onAdded);
    },
  };
}

/**
 * Whether the last read of `key` that worked went out after every ask for
 * fresh data so far: a re-read queued for an event it already covered (an
 * event while the tab was hidden, read once on return) would only read the
 * same list again. Always false for a key that is not a room list.
 */
export function roomApprovalsUpToDate(key: string): boolean {
  return isRoomApprovalsKey(key) && answered.has(key) && answered.get(key) === (stale.get(key) ?? 0);
}

/**
 * Waits for what `arm` starts (a timer, the tab shown again), or the read's
 * cancel, whichever comes first; either way the other is let go: the timer
 * cleared, the listeners removed.
 */
function waitFor(signal: AbortSignal, key: string, arm: (done: () => void) => () => void): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new RoomApprovalsReadAborted(key));
      return;
    }
    let disarm: (() => void) | null = null;
    let over = false;
    const finish = () => {
      over = true;
      signal.removeEventListener('abort', cancelled);
      disarm?.();
    };
    const cancelled = () => {
      finish();
      reject(new RoomApprovalsReadAborted(key));
    };
    signal.addEventListener('abort', cancelled);
    const stop = arm(() => {
      if (over) return;
      finish();
      resolve();
    });
    if (over) stop();
    else disarm = stop;
  });
}

/** `work`, or the read's cancel, whichever is first; the cancel's listener is removed either way. */
function unlessCancelled<T>(work: Promise<T>, signal: AbortSignal, key: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      work.catch(() => undefined);
      reject(new RoomApprovalsReadAborted(key));
      return;
    }
    const cancelled = () => reject(new RoomApprovalsReadAborted(key));
    signal.addEventListener('abort', cancelled, { once: true });
    work.then(
      (value) => { signal.removeEventListener('abort', cancelled); resolve(value); },
      (error: unknown) => { signal.removeEventListener('abort', cancelled); reject(signal.aborted ? new RoomApprovalsReadAborted(key) : error); },
    );
  });
}

/** Until the viewer's cooldown has passed and the tab is visible: nobody sees the list, and a read would spend the limit. */
async function untilReadable(signal: AbortSignal, key: string, clock: Clock): Promise<void> {
  const hidden = clock.hidden ?? pageHidden;
  const onVisible = clock.onVisible ?? onPageVisible;
  for (;;) {
    const ahead = cooldownUntil - clock.now();
    if (ahead > 0) {
      await waitFor(signal, key, (done) => {
        const timer = clock.set(done, ahead);
        return () => clock.clear(timer);
      });
      continue;
    }
    // No read in a hidden tab, fresh or after a wait: what is asked for meanwhile joins it, read once when shown.
    if (!hidden()) break;
    await waitFor(signal, key, onVisible);
  }
  if (signal.aborted) throw new RoomApprovalsReadAborted(key);
}

function noteRateLimit(error: unknown, clock: Clock): number {
  const after = Math.min(MAX_RETRY_AFTER_MS, (error as RoomApprovalsReadError).retryAfterMs || DEFAULT_RETRY_AFTER_MS);
  cooldownUntil = Math.max(cooldownUntil, clock.now() + after);
  return after;
}

/**
 * One read of a room list: after the read before it, after the cooldown, in a
 * visible tab, and on a 429 once more, quietly, after its Retry-After with
 * back-off. Only a second failure reaches the list (and its "Could not load
 * approvals." with Retry). A cancel ends it at once.
 *
 * After a 429 exactly one retry goes out. When a newer read follows this one,
 * that read sends it, after the same wait (it is a fresh read, so it covers
 * every ask for fresh data before it), and this one sends nothing more: its
 * callers get the newer read's answer.
 */
async function runRead<T>(key: string, read: (signal: AbortSignal) => Promise<T>, flight: Flight, clock: Clock): Promise<T> {
  const { signal } = flight.controller;
  const pause = (ms: number) => waitFor(signal, key, (done) => {
    const timer = clock.set(done, ms);
    return () => clock.clear(timer);
  });
  /** This read is the one retry after a 429: a 429 now goes to the list. */
  let retrying = false;
  const prev = flight.prev;
  if (prev) {
    // The read before it holds a list from before the latest ask for fresh data: this one goes out after it.
    await unlessCancelled(prev.run.then(() => undefined, () => undefined), signal, key);
    flight.prev = undefined;
    if (prev.retryAt !== undefined) {
      // That read was refused and left its quiet retry to this one.
      retrying = true;
      const ahead = prev.retryAt - clock.now();
      if (ahead > 0) await pause(ahead);
    }
  }
  const attempt = async () => {
    await untilReadable(signal, key, clock);
    flight.sent = true;
    flight.covers = stale.get(key) ?? 0;
    flight.sentAt = clock.now();
    const list = await unlessCancelled(read(signal), signal, key);
    answered.set(key, flight.covers);
    return list;
  };
  try {
    return await attempt();
  } catch (error) {
    if (!isRateLimitedRead(error)) throw error;
    const after = noteRateLimit(error, clock);
    if (retrying) throw error;
    // The quiet retry: no sooner than Retry-After, spread so limited tabs do not all come back together.
    const delay = refreshBackoffDelayMs(0, after, clock.random);
    if (flight.next) {
      // A newer read follows: it sends the retry, and this read's callers get its answer (followed).
      flight.retryAt = clock.now() + delay;
      throw error;
    }
    // Until it goes out, every ask joins it: a retry is a fresh read.
    flight.sent = false;
    await pause(delay);
    try {
      return await attempt();
    } catch (again) {
      if (isRateLimitedRead(again)) noteRateLimit(again, clock);
      throw again;
    }
  }
}

/** What a flight's callers get: its answer, or, once a read followed it, that read's. */
function followed(flight: Flight): Promise<unknown> {
  return flight.run.then(
    (value) => (flight.next ? flight.next.result : value),
    (error: unknown) => (flight.next ? flight.next.result : Promise.reject(error)),
  );
}

/** Cancels the newest read of `key` and any read still running before it. */
function cancelReads(key: string): void {
  for (let flight = flights.get(key); flight; flight = flight.prev) flight.controller.abort();
}

/**
 * Reads the room list `key` with `read`, given a signal that a switch to
 * another conversation aborts (watchRoomApprovals):
 * - one read per room list at a time: an ask joins the read there is, unless
 *   that read went out before the latest ask for fresh data
 *   (markRoomApprovalsStale). Then one more read is sent once it is done, and
 *   asks meanwhile join that one; everyone waiting on the older read gets the
 *   newer one's answer, never the older list, nor an error for it;
 * - not before the viewer's cooldown has passed, nor in a hidden tab: shown
 *   again, it reads once, joined by SWR's own revalidation on focus;
 * - a 429 starts (or lengthens) the cooldown, and the read is tried once more,
 *   quietly, after its Retry-After with back-off; only if that fails too does
 *   the list show its error;
 * - a cancelled read rejects with RoomApprovalsReadAborted, which no list shows.
 */
export function readRoomApprovals<T>(key: string, read: (signal: AbortSignal) => Promise<T>, clock: Clock = browserClock): Promise<T> {
  const current = flights.get(key);
  if (current && (!current.sent || current.covers === (stale.get(key) ?? 0))) return current.result as Promise<T>;
  const flight: Flight = { run: Promise.resolve(), result: Promise.resolve(), controller: new AbortController(), sent: false, covers: 0, prev: current };
  if (current) current.next = flight;
  flight.run = runRead(key, read, flight, clock).finally(() => {
    if (flights.get(key) === flight) flights.delete(key);
  });
  flight.run.catch(() => undefined);
  flight.result = followed(flight);
  flight.result.catch(() => undefined);
  flights.set(key, flight);
  return flight.result as Promise<T>;
}

/**
 * A view of the room list `key` (the channel, its thread panel): while one is
 * shown its read runs; once the last is gone (a switch to another
 * conversation) the read in flight, the one waiting out a Retry-After or a
 * hidden tab, and the retry waiting for SWR are cancelled, and their timers
 * and listeners let go. Returns the release.
 */
export function watchRoomApprovals(key: string, clock: Clock = browserClock): () => void {
  clock.clear(leaving.get(key));
  leaving.delete(key);
  views.set(key, (views.get(key) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (views.get(key) ?? 1) - 1;
    if (left > 0) { views.set(key, left); return; }
    views.delete(key);
    leaving.set(key, clock.set(() => {
      leaving.delete(key);
      if (views.has(key)) return;
      cancelReads(key);
      clock.clear(retries.get(key));
      retries.delete(key);
    }, ROOM_APPROVALS_LEAVE_MS));
  };
}

/** For tests: forget the cooldown, the reads, the asks for fresh data and the retries. */
export function resetRoomApprovalsReads(clock: Clock = browserClock): void {
  cooldownUntil = 0;
  eventsReadyAt = null;
  for (const key of [...flights.keys()]) cancelReads(key);
  flights.clear();
  stale.clear();
  answered.clear();
  views.clear();
  for (const handle of leaving.values()) clock.clear(handle);
  leaving.clear();
  for (const handle of retries.values()) clock.clear(handle);
  retries.clear();
}

/**
 * When to read again after a failed read, the `retryCount`th in a row. A 429
 * not before its Retry-After (up to a minute, the limit's window); any other
 * failure as SWR's default would, with a growing wait (capped at 2^8 × 5 s)
 * and no end, since SWR does not poll a key whose last read failed.
 */
export function roomApprovalsRetryDelayMs(error: unknown, retryCount: number, random: () => number = Math.random): number {
  if (isRateLimitedRead(error)) {
    return refreshBackoffDelayMs(Math.max(0, retryCount - 1), (error as RoomApprovalsReadError).retryAfterMs || DEFAULT_RETRY_AFTER_MS, random);
  }
  return Math.round((random() + 0.5) * 5_000 * 2 ** Math.min(retryCount, 8));
}

/** The one retry each room key has waiting. */
const retries = new Map<string, unknown>();

type RetryOptions = { retryCount: number; dedupe?: boolean };
type Revalidate = (options: RetryOptions) => unknown;

type RetryConfig = { isVisible?: () => boolean } | null | undefined;
const hidden = (config: RetryConfig) => typeof config?.isVisible === 'function' && !config.isVisible();

/**
 * SWR's onErrorRetry for a room's approval reads: one retry per key, the
 * newest, and none from a tab nobody looks at, which would only spend the
 * viewer's limit (SWR reads again on focus, after the cooldown).
 */
export function roomApprovalsErrorRetry(error: Error, key: string, config: RetryConfig, revalidate: Revalidate, options: RetryOptions, clock: Clock = browserClock): void {
  clock.clear(retries.get(key));
  retries.delete(key);
  // A cancelled read is not a failure: its room is not shown, and opening it again reads it.
  if (isAbortedRead(error) || hidden(config)) return;
  const delay = roomApprovalsRetryDelayMs(error, options.retryCount);
  retries.set(key, clock.set(() => {
    retries.delete(key);
    if (hidden(config)) return;
    void revalidate(options);
  }, delay));
}

/** SWR's onSuccess: a read that worked drops the retry still waiting for its key. */
export function roomApprovalsReadWorked(_data: unknown, key: string, _config?: unknown, clock: Clock = browserClock): void {
  clock.clear(retries.get(key));
  retries.delete(key);
}

/** The SWR options both lists, in the channel and in its thread panel, are read with. */
export const ROOM_APPROVALS_READ_OPTIONS = {
  dedupingInterval: ROOM_APPROVALS_DEDUPE_MS,
  onErrorRetry: (error: Error, key: string, config: RetryConfig, revalidate: Revalidate, options: RetryOptions) =>
    roomApprovalsErrorRetry(error, key, config, revalidate, options),
  onSuccess: (data: unknown, key: string) => roomApprovalsReadWorked(data, key),
} as const;

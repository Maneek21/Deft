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
 * - a read that waited out the cooldown does not run in a tab hidden by then:
 *   it waits until the tab is shown again and runs once then.
 *
 * And since the 170 retest (quick switches between DMs, with reloads, still
 * showed the error):
 * - one read per room list at a time, shared by everything that asks for it;
 * - a switch to another conversation cancels the read of the room left, and
 *   a cancelled read is never shown as an error;
 * - a 429 is read again once, quietly, after its Retry-After with back-off;
 *   only if that also fails does the room show "Could not load approvals."
 *   with Retry.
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
  wait: (ms: number) => Promise<void>;
  set: (run: () => void, ms: number) => unknown;
  clear: (handle: unknown) => void;
  /** Whether nobody can see the tab; the page's visibility when left out. */
  hidden?: () => boolean;
  /** Settles when the tab may be visible again; the page's next visibilitychange when left out. */
  whenVisible?: () => Promise<void>;
  /** The spread of a retry's wait; Math.random when left out. */
  random?: () => number;
};
const pageHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
const nextVisibilityChange = () => new Promise<void>((resolve) => {
  if (typeof document === 'undefined') return resolve();
  document.addEventListener('visibilitychange', () => resolve(), { once: true });
});
const browserClock: Clock = {
  now: () => Date.now(),
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  set: (run, ms) => setTimeout(run, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Until when this tab's reads of either list wait: the viewer's Retry-After. */
let cooldownUntil = 0;

/**
 * How recently a read of a room must have been sent for a new ask to join it
 * rather than read again. Shorter than the delay after an approval event
 * (use-room-pending-approvals-refresh.ts, 750 ms), so the re-read an event
 * asks for never joins a read sent before the event.
 */
export const ROOM_APPROVALS_JOIN_MS = 500;

/**
 * How long after the last view of a room is gone its read in flight is
 * cancelled. A view that comes straight back (React remounting the room, the
 * thread panel opening beside it) keeps the read.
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

type Flight = { promise: Promise<unknown>; controller: AbortController; sentAt: number | null };
/** The one read of each room list: waiting (a Retry-After, a hidden tab) or sent. */
const flights = new Map<string, Flight>();
/** How many views show each room list, and the cancel waiting for a room nobody shows any more. */
const views = new Map<string, number>();
const leaving = new Map<string, unknown>();

/** A promise that rejects when `signal` aborts, with the read's own reason. */
function onAbort(signal: AbortSignal, key: string): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    const fail = () => reject(new RoomApprovalsReadAborted(key));
    if (signal.aborted) fail();
    else signal.addEventListener('abort', fail, { once: true });
  });
}

/** `ms` on the clock, or the read's cancel, whichever is first. */
function waitOrAbort(ms: number, signal: AbortSignal, key: string, clock: Clock): Promise<void> {
  const aborted = onAbort(signal, key);
  aborted.catch(() => undefined);
  return Promise.race([clock.wait(ms), aborted]);
}

/** Until the viewer's cooldown has passed and the tab is visible: nobody sees the list, and a read would spend the limit. */
async function untilReadable(signal: AbortSignal, key: string, clock: Clock, waited = false): Promise<void> {
  const hidden = clock.hidden ?? pageHidden;
  const whenVisible = clock.whenVisible ?? nextVisibilityChange;
  for (;;) {
    const ahead = cooldownUntil - clock.now();
    if (ahead > 0) {
      await waitOrAbort(ahead, signal, key, clock);
      waited = true;
      continue;
    }
    // A read that waited (a Retry-After) does not run in a tab hidden by then.
    if (!waited || !hidden()) break;
    const aborted = onAbort(signal, key);
    aborted.catch(() => undefined);
    await Promise.race([whenVisible(), aborted]);
  }
  if (signal.aborted) throw new RoomApprovalsReadAborted(key);
}

function noteRateLimit(error: unknown, clock: Clock): number {
  const after = Math.min(MAX_RETRY_AFTER_MS, (error as RoomApprovalsReadError).retryAfterMs || DEFAULT_RETRY_AFTER_MS);
  cooldownUntil = Math.max(cooldownUntil, clock.now() + after);
  return after;
}

/**
 * One read of a room list: after the cooldown, and on a 429 once more, quietly,
 * after its Retry-After with back-off. Only a second failure reaches the list
 * (and its "Could not load approvals." with Retry). A cancel ends it at once.
 */
async function runRead<T>(key: string, read: (signal: AbortSignal) => Promise<T>, flight: Flight, clock: Clock): Promise<T> {
  const { signal } = flight.controller;
  const attempt = async (waited: boolean) => {
    await untilReadable(signal, key, clock, waited);
    flight.sentAt = clock.now();
    try {
      // A read that does not hear its signal still ends at the cancel.
      const aborted = onAbort(signal, key);
      aborted.catch(() => undefined);
      return await Promise.race([read(signal), aborted]);
    } catch (error) {
      if (signal.aborted) throw new RoomApprovalsReadAborted(key);
      throw error;
    }
  };
  try {
    return await attempt(false);
  } catch (error) {
    if (!isRateLimitedRead(error)) throw error;
    const after = noteRateLimit(error, clock);
    // The quiet retry: no sooner than Retry-After, spread so limited tabs do not all come back together.
    flight.sentAt = null;
    await waitOrAbort(refreshBackoffDelayMs(0, after, clock.random), signal, key, clock);
    try {
      return await attempt(true);
    } catch (again) {
      if (isRateLimitedRead(again)) noteRateLimit(again, clock);
      throw again;
    }
  }
}

/**
 * Reads the room list `key` with `read`, given a signal that a switch to
 * another conversation aborts (watchRoomApprovals):
 * - one read per room list at a time: an ask while a read waits (a
 *   Retry-After, a hidden tab), or within ROOM_APPROVALS_JOIN_MS of sending
 *   it, joins it; a later ask replaces it, and the older read is cancelled;
 * - not before the viewer's cooldown has passed, nor in a tab hidden by then
 *   (Q06, round 3): shown again, it reads once, joined by SWR's own
 *   revalidation on focus;
 * - a 429 starts (or lengthens) the cooldown, and the read is tried once more,
 *   quietly, after its Retry-After with back-off; only if that fails too does
 *   the list show its error;
 * - a cancelled read rejects with RoomApprovalsReadAborted, which no list shows.
 */
export function readRoomApprovals<T>(key: string, read: (signal: AbortSignal) => Promise<T>, clock: Clock = browserClock): Promise<T> {
  const current = flights.get(key);
  if (current && (current.sentAt === null || clock.now() - current.sentAt < ROOM_APPROVALS_JOIN_MS)) return current.promise as Promise<T>;
  if (current) current.controller.abort();
  const flight: Flight = { promise: Promise.resolve(), controller: new AbortController(), sentAt: null };
  flight.promise = runRead(key, read, flight, clock).finally(() => {
    if (flights.get(key) === flight) flights.delete(key);
  });
  flights.set(key, flight);
  return flight.promise as Promise<T>;
}

/**
 * A view of the room list `key` (the channel, its thread panel): while one is
 * shown its read runs; once the last is gone (a switch to another
 * conversation) the read in flight, the one waiting out a Retry-After and the
 * retry waiting for SWR are cancelled. Returns the release.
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
      flights.get(key)?.controller.abort();
      clock.clear(retries.get(key));
      retries.delete(key);
    }, ROOM_APPROVALS_LEAVE_MS));
  };
}

/** For tests: forget the cooldown and the retries. */
export function resetRoomApprovalsReads(clock: Clock = browserClock): void {
  cooldownUntil = 0;
  for (const flight of flights.values()) flight.controller.abort();
  flights.clear();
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

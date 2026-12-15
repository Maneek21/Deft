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
/** One waiting read per room, shared by everything that asks for it meanwhile. */
const waiting = new Map<string, Promise<unknown>>();

/**
 * Reads the room list `key` with `read`, but not before the viewer's
 * cooldown has passed: a read asked for meanwhile waits, and every ask for the
 * same key joins one read, until that read has run. A 429 starts (or
 * lengthens) the cooldown. A tab hidden when the cooldown ends reads nothing
 * until it is shown again: nobody sees the list, and the read would spend the
 * viewer's limit (Q06, round 3). Shown again, it reads once, joined by SWR's
 * own revalidation on focus.
 */
export function readRoomApprovals<T>(key: string, read: () => Promise<T>, clock: Clock = browserClock): Promise<T> {
  const joined = waiting.get(key) as Promise<T> | undefined;
  if (joined) return joined;
  const ahead = cooldownUntil - clock.now();
  if (ahead > 0) {
    const hidden = clock.hidden ?? pageHidden;
    const whenVisible = clock.whenVisible ?? nextVisibilityChange;
    const later = clock.wait(ahead).then(async () => {
      while (hidden()) await whenVisible();
      waiting.delete(key);
      return readRoomApprovals(key, read, clock);
    }, (error) => { waiting.delete(key); throw error; });
    waiting.set(key, later);
    return later;
  }
  return read().catch((error: unknown) => {
    if (isRateLimitedRead(error)) {
      const after = Math.min(MAX_RETRY_AFTER_MS, (error as RoomApprovalsReadError).retryAfterMs || DEFAULT_RETRY_AFTER_MS);
      cooldownUntil = Math.max(cooldownUntil, clock.now() + after);
    }
    throw error;
  });
}

/** For tests: forget the cooldown and the retries. */
export function resetRoomApprovalsReads(clock: Clock = browserClock): void {
  cooldownUntil = 0;
  waiting.clear();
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
  if (hidden(config)) return;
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

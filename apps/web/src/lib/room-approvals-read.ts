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
 * So: a room opened again within ROOM_APPROVALS_DEDUPE_MS shows what was just
 * read, without a new read (the viewer's approval events still re-read at
 * once: they mutate, which no deduping holds back), and a 429 is read again
 * once its Retry-After has passed, on its own.
 */
import { parseRetryAfterMs, refreshBackoffDelayMs } from './api';

/** Back to a room within this long, nothing is read again; longer than a quick round of DMs, shorter than the poll. */
export const ROOM_APPROVALS_DEDUPE_MS = 20_000;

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

/**
 * When to read again after a failed read, the `retryCount`th in a row; null for
 * never. A 429 is always read again, never before its Retry-After (up to a
 * minute, the limit's window); any other failure as SWR would by default, five
 * times with a growing wait.
 */
export function roomApprovalsRetryDelayMs(error: unknown, retryCount: number, random: () => number = Math.random): number | null {
  if (error instanceof RoomApprovalsReadError && error.status === 429) {
    return refreshBackoffDelayMs(Math.max(0, retryCount - 1), error.retryAfterMs || 5_000, random);
  }
  if (retryCount > 5) return null;
  return Math.round((random() + 0.5) * 5_000 * 2 ** Math.min(retryCount, 8));
}

type Revalidate = (options: { retryCount: number }) => unknown;

/** SWR's onErrorRetry for a room's approval reads. */
export function roomApprovalsErrorRetry(error: Error, _key: string, _config: unknown, revalidate: Revalidate, { retryCount }: { retryCount: number }): void {
  const delay = roomApprovalsRetryDelayMs(error, retryCount);
  if (delay === null) return;
  setTimeout(() => { void revalidate({ retryCount }); }, delay);
}

/** The SWR options both lists, in the channel and in its thread panel, are read with. */
export const ROOM_APPROVALS_READ_OPTIONS = {
  dedupingInterval: ROOM_APPROVALS_DEDUPE_MS,
  onErrorRetry: roomApprovalsErrorRetry,
} as const;

'use client';

/**
 * When a room re-reads its pending approvals (the cards under chat messages).
 *
 * The people a room shows an approval card to are the action's reviewers,
 * and each of them has an Inbox item for it: raising, changing or resolving
 * the approval sends them `attention:new` or `attention:updated` with
 * `source_type: 'agent_action'` (lib/attention.ts, upsertAttentionItem). A
 * pending action raised without its item gets one at the reviewer's next
 * Inbox count poll (the backfill, every 15 seconds), which sends the event
 * then. So a room re-reads on those events, and polls only as a fallback,
 * every 30 seconds instead of every 5: each open room polled 12 times a
 * minute, which planned a large database statement on every pooled connection
 * and ran into the per-user rate limit with a few tabs open (release 152).
 *
 * Events that arrive together (an approval raised, seen and decided; the
 * room and its thread panel both listening) make one re-read per room, at
 * most one every ROOM_PENDING_APPROVALS_EVENT_DELAY_MS, so a burst cannot
 * spend the per-user limit an approve click needs.
 */
import { useEffect } from 'react';
import { useSWRConfig } from 'swr';
import { api } from '@/lib/api';
import { requestSignal } from '@/lib/request-signal';
import { getSocket } from '@/lib/socket';
import { isRoomApprovalsKey, markRoomApprovalsStale, roomApprovalsUpToDate } from '@/lib/room-approvals-read';

/** The fallback poll of a room's pending approvals. */
export const ROOM_PENDING_APPROVALS_REFRESH_MS = 30_000;

/** How long after an approval event a room re-reads; later events until then join that re-read. */
export const ROOM_PENDING_APPROVALS_EVENT_DELAY_MS = 750;

/**
 * How long a room's read of its pending approvals may take, body included,
 * before it is given up (an error SWR shows as a failed read). Every read then
 * settles: SWR's poll waits for the read in flight before its next one, so a
 * read that never settled stopped the room's poll for good (astra, review of
 * 0b32f025).
 */
export const ROOM_PENDING_APPROVALS_REQUEST_TIMEOUT_MS = 20_000;

/**
 * How long a re-read may hold its room in the scheduler. Longer than a read
 * can take (ROOM_PENDING_APPROVALS_REQUEST_TIMEOUT_MS), so it never starts a
 * second read beside one still running, whose response SWR would drop; it
 * only guards against a refresh that never settles for another reason.
 */
export const ROOM_PENDING_APPROVALS_READ_TIMEOUT_MS = 30_000;

/** Statuses whose response has no body. */
const NO_BODY = new Set([101, 103, 204, 205, 304]);

/**
 * The request for a room's pending approvals (`/api/agent/actions/pending-by-space?space_id=…`),
 * given up after the timeout. The signal aborts the fetch and its body; the
 * race also ends a wait the signal cannot reach, such as a session refresh
 * after a 401 waiting on another tab's lock (astra, review of 995f3401).
 * `cancel`, when given, aborts it as well: the room is no longer shown. The
 * two are joined as every request joins them (lib/api.ts, requestSignal, which
 * also works where AbortSignal.any is missing). The body is read here, under
 * both, so that once it is read every listener is removed; the response
 * returned holds it.
 */
export async function roomPendingApprovalsRequest(url: string, timeoutMs = ROOM_PENDING_APPROVALS_REQUEST_TIMEOUT_MS, cancel?: AbortSignal): Promise<Response> {
  // A switch to another conversation cancels the read too (lib/room-approvals-read.ts, watchRoomApprovals).
  const { signal, cleanup } = requestSignal(cancel, timeoutMs);
  let ended: () => void = () => undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    ended = () => reject(signal.reason);
    if (signal.aborted) ended();
    else signal.addEventListener('abort', ended, { once: true });
  });
  timedOut.catch(() => undefined);
  try {
    const response = await Promise.race([api.fetch(url, { signal }), timedOut]);
    const body = await Promise.race([response.text(), timedOut]);
    return new Response(NO_BODY.has(response.status) ? null : body, { status: response.status, statusText: response.statusText, headers: response.headers });
  } finally {
    signal.removeEventListener('abort', ended);
    cleanup?.();
  }
}

/** The Inbox events a room re-reads its approvals on (lib/attention.ts, emitAttention). */
export const APPROVAL_ATTENTION_EVENTS = ['attention:new', 'attention:updated'] as const;

/** An Inbox event about an approval (the item of an agent action). */
export function isApprovalAttentionEvent(item: unknown): boolean {
  return typeof item === 'object' && item !== null && (item as { source_type?: unknown }).source_type === 'agent_action';
}

type Timers = { set: (run: () => void, ms: number) => unknown; clear?: (handle: unknown) => void };
const browserTimers: Timers = { set: (run, ms) => setTimeout(run, ms), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) };

type RoomRefresh = { refresh: () => unknown; reading: boolean; again: boolean };

/** One pending or running re-read per room (SWR key), shared by every view of that room in this tab. */
const rooms = new Map<string, RoomRefresh>();

/**
 * Re-read the room `key` ROOM_PENDING_APPROVALS_EVENT_DELAY_MS after an event,
 * one read at a time. Events before the read starts join it; events while it
 * runs queue one more read after it completes. A read started while another
 * runs would replace it (SWR drops the older response), so events closer
 * together than a read takes would otherwise keep the card from ever
 * updating (astra, review of b0ee15db). Reads settle within
 * ROOM_PENDING_APPROVALS_REQUEST_TIMEOUT_MS; a refresh that still has not
 * after ROOM_PENDING_APPROVALS_READ_TIMEOUT_MS releases the room, and the
 * queued read runs (astra, review of ad034701). `refresh` re-reads the room's
 * own key.
 */
export function scheduleRoomPendingApprovalsRefresh(key: string, refresh: () => unknown, timers: Timers = browserTimers): void {
  // From now on a read of this room that is already out does not answer the re-read (lib/room-approvals-read.ts).
  markRoomApprovalsStale(key);
  const current = rooms.get(key);
  if (current) {
    current.refresh = refresh;
    if (current.reading) current.again = true;
    return;
  }
  const entry: RoomRefresh = { refresh, reading: false, again: false };
  rooms.set(key, entry);
  const read = () => timers.set(() => {
    // Already covered: a read that went out after every event so far has answered (a hidden tab's return, a
    // quiet retry after a 429), so this re-read would only read the same list again.
    if (roomApprovalsUpToDate(key)) {
      rooms.delete(key);
      return;
    }
    entry.reading = true;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      // The watchdog below is not needed once the refresh has settled (or was cancelled).
      timers.clear?.(watchdog);
      entry.reading = false;
      // Events during the read queue one more, unless the read that worked went out after all of them (a hidden
      // tab reads once on return, covering every event while it was hidden).
      const again = entry.again && !roomApprovalsUpToDate(key);
      entry.again = false;
      if (again) read();
      else rooms.delete(key);
    };
    const watchdog = timers.set(release, ROOM_PENDING_APPROVALS_READ_TIMEOUT_MS);
    Promise.resolve()
      .then(() => entry.refresh())
      .catch(() => undefined)
      .then(release);
  }, ROOM_PENDING_APPROVALS_EVENT_DELAY_MS);
  read();
}

/**
 * Re-read the room `key`'s pending approvals on the viewer's approval Inbox
 * events. It re-reads that key itself (SWR's global mutate), not the
 * component's current key, so a read scheduled before a switch to another
 * room still re-reads the room it was for.
 */
export function useRoomPendingApprovalsRefresh(key: string | null) {
  const { mutate } = useSWRConfig();
  useEffect(() => {
    if (!key) return;
    const token = localStorage.getItem('deft-access-token');
    if (!token) return;
    const socket = getSocket(token);
    const onAttention = (item: unknown) => {
      if (isApprovalAttentionEvent(item)) scheduleRoomPendingApprovalsRefresh(key, () => mutate(key));
    };
    for (const event of APPROVAL_ATTENTION_EVENTS) socket.on(event, onAttention);
    return () => {
      for (const event of APPROVAL_ATTENTION_EVENTS) socket.off(event, onAttention);
    };
  }, [key, mutate]);
}

/**
 * The viewer's whole queue of pending approvals (hooks/use-pending-approvals.ts),
 * behind Home's hero, its Needs you card and its agent card.
 */
export const PENDING_APPROVALS_KEY = '/api/agent/actions/pending';

/**
 * After an approval event or decision, every room list this tab has read
 * (`/api/agent/actions/(pending|settled)-by-space`): a room on screen re-reads
 * (joining its own listener's re-read, so one read), and one not on screen
 * loses its dedupe (SWR's mutate of a key nothing shows reads nothing and
 * forgets the last read), so opening it again reads it (Q06). Without this a
 * room left and re-opened within the dedupe kept a list from before the event:
 * no card for an approval raised meanwhile, or Approve on one already decided.
 * The viewer's queue (PENDING_APPROVALS_KEY) is re-read the same way, so Home
 * stops saying an approval waits once it was decided elsewhere, without
 * waiting for its 15-second poll. A decision and its own event make one read
 * of each key, not two.
 */
export function invalidateRoomApprovals(
  cache: { keys(): IterableIterator<string> },
  mutate: (key: string) => unknown,
  timers: Timers = browserTimers,
): void {
  for (const key of [...cache.keys()]) {
    if (isRoomApprovalsKey(key)) scheduleRoomPendingApprovalsRefresh(key, () => mutate(key), timers);
  }
  scheduleRoomPendingApprovalsRefresh(PENDING_APPROVALS_KEY, () => mutate(PENDING_APPROVALS_KEY), timers);
}

/** The listener behind invalidateRoomApprovals, always mounted (the app layout): approval events reach a room off screen too. */
export function useRoomApprovalsInvalidation(viewer: string | null | undefined) {
  const { cache, mutate } = useSWRConfig();
  useEffect(() => {
    if (!viewer) return;
    const token = localStorage.getItem('deft-access-token');
    if (!token) return;
    const socket = getSocket(token);
    const onAttention = (item: unknown) => {
      if (isApprovalAttentionEvent(item)) invalidateRoomApprovals(cache, (key) => mutate(key));
    };
    for (const event of APPROVAL_ATTENTION_EVENTS) socket.on(event, onAttention);
    return () => {
      for (const event of APPROVAL_ATTENTION_EVENTS) socket.off(event, onAttention);
    };
  }, [viewer, cache, mutate]);
}

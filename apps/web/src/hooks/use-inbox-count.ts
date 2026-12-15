'use client';

/**
 * useInboxCount — lightweight SWR hook for the inbox unread count.
 * Polls the durable attention feed for unseen Needs-you items. The same
 * answer carries how many Needs-you items are open, so Home's Needs you says
 * what the Notifications lane of that name holds (Q17) without a second request.
 *
 * Notifications reads the same counts with its own list, on its transitions
 * and the viewer's attention events, so each of its reads is published here
 * (publishInboxCount) and the count re-reads on those events itself: Home and
 * the bell never trail Notifications by a poll.
 */
import { useEffect } from 'react';
import useSWR, { mutate as globalMutate } from 'swr';
import { api } from '@/lib/api';
import { getSocket } from '@/lib/socket';

export const INBOX_COUNT_KEY = '/api/attention?lane=needs_you&limit=1';

export type InboxCounts = { unseen: number; open: number | null };

/** The Needs-you counts an attention answer carries; null without an unseen count. */
export function inboxCountsFrom(counts: { needs_you?: { unseen?: unknown; count?: unknown } } | null | undefined): InboxCounts | null {
  const unseen = counts?.needs_you?.unseen;
  const open = counts?.needs_you?.count;
  return typeof unseen === 'number' ? { unseen, open: typeof open === 'number' ? open : null } : null;
}

/** The count's own reads still running in this tab. */
let countReads = 0;

// A read that fails throws, so SWR keeps the last count that loaded (one failed poll changes nothing on screen).
// Null is an answer without the counts: the bell shows none for it, and Home does not call that a day with nothing.
async function fetchCount(): Promise<InboxCounts | null> {
  countReads += 1;
  try {
    const res = await api.get(INBOX_COUNT_KEY);
    if (!res.ok) throw new Error(`Unable to load the count (${res.status})`);
    const body = await res.json() as { counts?: { needs_you?: { unseen?: number; count?: number } } };
    return inboxCountsFrom(body.counts);
  } finally {
    countReads -= 1;
  }
}

type Mutate = (key: string, data?: InboxCounts, options?: { revalidate: boolean }) => unknown;

/**
 * Puts the counts of a newer attention read in the shared count, without
 * reading it again. Not while the count's own read is running: writing then
 * would make SWR drop that read, which may have started after this answer
 * left the server, and keep the older counts. That read lands on its own.
 */
export function publishInboxCount(
  counts: Parameters<typeof inboxCountsFrom>[0],
  mutate: Mutate = globalMutate as unknown as Mutate,
  reading: () => boolean = () => countReads > 0,
): void {
  const next = inboxCountsFrom(counts);
  if (next && !reading()) void mutate(INBOX_COUNT_KEY, next, { revalidate: false });
}

/** Attention events that come together (seen, then resolved) make one re-read of the count. */
const EVENT_DELAY_MS = 400;
let pending: ReturnType<typeof setTimeout> | null = null;
function refreshSoon() {
  if (pending) return;
  pending = setTimeout(() => { pending = null; void globalMutate(INBOX_COUNT_KEY); }, EVENT_DELAY_MS);
}

export function useInboxCount() {
  const { data, error, mutate } = useSWR<InboxCounts | null>(
    INBOX_COUNT_KEY,
    fetchCount,
    { refreshInterval: 15_000, revalidateOnFocus: true },
  );
  useEffect(() => {
    const token = localStorage.getItem('deft-access-token');
    if (!token) return;
    const socket = getSocket(token);
    socket.on('attention:new', refreshSoon);
    socket.on('attention:updated', refreshSoon);
    return () => {
      socket.off('attention:new', refreshSoon);
      socket.off('attention:updated', refreshSoon);
    };
  }, []);
  const count = data?.unseen ?? 0;
  // The last counts that loaded stand through a failed poll: only with none held is the count unknown (round 3, point 5).
  const known = Boolean(data);
  const settledRead = data !== undefined || Boolean(error);
  const open = data ? data.open : null;
  return {
    count,
    hasUnread: count > 0,
    known,
    /** Open items in the Needs you lane (what Notifications lists there); null while not known. */
    open,
    /** No count is held and none could be read (not merely still loading). */
    failed: settledRead && !data,
    /** The open count is not known and will not be until a read works: failed, or the answer left it out. */
    openFailed: settledRead && open === null,
    /** Reads the count again. */
    retry: () => { void mutate(); },
  };
}

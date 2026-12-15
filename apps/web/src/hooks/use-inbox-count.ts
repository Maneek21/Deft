'use client';

/**
 * useInboxCount — lightweight SWR hook for the inbox unread count.
 * Polls the durable attention feed for unseen Needs-you items. The same
 * answer carries how many Needs-you items are open, so Home's Needs you says
 * what the Notifications lane of that name holds (Q17) without a second request.
 */
import useSWR from 'swr';
import { api } from '@/lib/api';

type Counts = { unseen: number; open: number | null };

// Null is a count that did not load. The bell shows none for it, and Home does not call that a day with nothing.
async function fetchCount(): Promise<Counts | null> {
  const res = await api.get('/api/attention?lane=needs_you&limit=1');
  if (!res.ok) return null;
  const body = await res.json() as { counts?: { needs_you?: { unseen?: number; count?: number } } };
  const unseen = body.counts?.needs_you?.unseen;
  const open = body.counts?.needs_you?.count;
  return typeof unseen === 'number' ? { unseen, open: typeof open === 'number' ? open : null } : null;
}

export function useInboxCount() {
  const { data, error } = useSWR<Counts | null>(
    '/api/attention?lane=needs_you&limit=1',
    fetchCount,
    { refreshInterval: 15_000, revalidateOnFocus: true },
  );
  const count = data?.unseen ?? 0;
  const known = Boolean(data) && !error;
  return {
    count,
    hasUnread: count > 0,
    known,
    /** Open items in the Needs you lane (what Notifications lists there); null while not known. */
    open: known ? data!.open : null,
    /** The count could not be read (not merely still loading). */
    failed: Boolean(error) || data === null,
  };
}

'use client';

/**
 * useInboxCount — lightweight SWR hook for the inbox unread count.
 * Polls the durable attention feed for unseen Needs-you items.
 */
import useSWR from 'swr';
import { api } from '@/lib/api';

// Null is a count that did not load. The bell shows none for it, and Home does not call that a day with nothing.
async function fetchCount(): Promise<number | null> {
  const res = await api.get('/api/attention?lane=needs_you&limit=1');
  if (!res.ok) return null;
  const body = await res.json() as { counts?: { needs_you?: { unseen?: number } } };
  const unseen = body.counts?.needs_you?.unseen;
  return typeof unseen === 'number' ? unseen : null;
}

export function useInboxCount() {
  const { data, error } = useSWR<number | null>(
    '/api/attention?lane=needs_you&limit=1',
    fetchCount,
    { refreshInterval: 15_000, revalidateOnFocus: true },
  );
  const count = data ?? 0;
  return { count, hasUnread: count > 0, known: typeof data === 'number' && !error };
}

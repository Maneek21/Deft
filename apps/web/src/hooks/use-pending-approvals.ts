'use client';

/**
 * usePendingApprovals — SWR-poll the agent-actions pending queue so the
 * Agent nav entry + notification bell can surface a red count from any
 * screen in the app.
 */
import useSWR from 'swr';
import { api } from '@/lib/api';

type PendingAction = { id: string };

// A request that fails is an error, never an empty queue: the screen says it could not load. An answer of neither
// shape is a failure too. The status goes with a refusal, so that "no access" is told apart.
async function fetchPending(): Promise<PendingAction[]> {
  const res = await api.get('/api/agent/actions/pending');
  if (!res.ok) throw Object.assign(new Error('Couldn’t load approvals.'), { status: res.status });
  const body = (await res.json()) as unknown;
  if (Array.isArray(body)) return body as PendingAction[];
  if (body && typeof body === 'object' && Array.isArray((body as { actions?: unknown }).actions)) {
    return (body as { actions: PendingAction[] }).actions;
  }
  throw new Error('Couldn’t load approvals.');
}

export function usePendingApprovals() {
  const { data, error, isLoading, mutate } = useSWR<PendingAction[]>(
    '/api/agent/actions/pending',
    fetchPending,
    {
      refreshInterval: 15_000, revalidateOnFocus: true, fallbackData: [],
      // Being refused is an answer: asking again at once changes nothing.
      shouldRetryOnError: (failure: { status?: number }) => failure?.status !== 403,
    },
  );
  // Refused is not a failed load, and what loaded before is no longer this person's to see.
  const denied = (error as { status?: number } | undefined)?.status === 403;
  // After another failure the count is the last one that loaded, if any did.
  const queue = denied ? [] : data ?? [];
  const count = queue.length;
  // The requests waiting, once the queue has answered: what is not in it was decided. Null while that is unknown.
  const ids = denied ? [] : error || isLoading ? null : queue.map((action) => action.id);
  return { count, ids, denied, hasPending: count > 0, isLoading, failed: Boolean(error) && !denied, retry: () => { void mutate(); } };
}

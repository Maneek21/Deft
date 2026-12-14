'use client';

/**
 * usePendingApprovals — SWR-poll the agent-actions pending queue so the
 * Agent nav entry + notification bell can surface a red count from any
 * screen in the app.
 */
import useSWR from 'swr';
import { api } from '@/lib/api';

type PendingAction = { id: string };

// A request that fails is an error, never an empty queue: the screen says it could not load.
async function fetchPending(): Promise<PendingAction[]> {
  const res = await api.get('/api/agent/actions/pending');
  if (!res.ok) throw new Error('Couldn’t load approvals.');
  const body = (await res.json()) as unknown;
  if (Array.isArray(body)) return body as PendingAction[];
  if (body && typeof body === 'object' && Array.isArray((body as { actions?: unknown }).actions)) {
    return (body as { actions: PendingAction[] }).actions;
  }
  return [];
}

export function usePendingApprovals() {
  const { data, error, isLoading, mutate } = useSWR<PendingAction[]>(
    '/api/agent/actions/pending',
    fetchPending,
    { refreshInterval: 15_000, revalidateOnFocus: true, fallbackData: [] },
  );
  // After a failure the count is the last one that loaded, if any did.
  const count = data?.length ?? 0;
  return { count, hasPending: count > 0, isLoading, failed: Boolean(error), retry: () => { void mutate(); } };
}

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
// shape, or with a request that has no id, is a failure too. Being refused is an answer of its own, null: it takes the
// place of whatever was cached, so that a later failed poll cannot bring it back.
async function fetchPending(): Promise<PendingAction[] | null> {
  const res = await api.get('/api/agent/actions/pending');
  if (res.status === 403) return null;
  if (!res.ok) throw new Error('Couldn’t load approvals.');
  const body = (await res.json()) as unknown;
  const list = Array.isArray(body) ? body : (body as { actions?: unknown } | null)?.actions;
  const identified = (action: unknown) => {
    const id = (action as PendingAction | null)?.id;
    return typeof id === 'string' && id !== '';
  };
  if (!Array.isArray(list) || !list.every(identified)) throw new Error('Couldn’t load approvals.');
  return list as PendingAction[];
}

export function usePendingApprovals() {
  const { data, error, isLoading, mutate } = useSWR<PendingAction[] | null>(
    '/api/agent/actions/pending',
    fetchPending,
    // Being refused is not asked again on the clock: asking changes nothing.
    { refreshInterval: (latest) => (latest === null ? 0 : 15_000), revalidateOnFocus: true },
  );
  const denied = data === null;
  const queue = data ?? [];
  // After a failure the count is the last one that loaded, if any did.
  const count = queue.length;
  // The requests last confirmed as waiting: what is not among them was decided. Null until the queue has answered.
  const ids = data === undefined ? null : queue.map((action) => action.id);
  return { count, ids, denied, hasPending: count > 0, isLoading, failed: Boolean(error) && !denied, retry: () => { void mutate(); } };
}

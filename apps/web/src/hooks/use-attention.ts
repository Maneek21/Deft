'use client';

import { useCallback, useEffect, useState } from 'react';
import useSWRInfinite from 'swr/infinite';
import { api } from '@/lib/api';
import { onConnectionReturn } from '@/lib/connection-return';
import { keepingRefusal, listWorked, LoadError, PausedLoadError } from '@/lib/load-error';
import { getSocket } from '@/lib/socket';
import { groupReloads } from '@/lib/visible-refresh';
import { publishInboxCount } from '@/hooks/use-inbox-count';
import { useAuth } from '@/lib/auth-context';
import type { ApprovalFacts } from '@/lib/approval-action';
import { sessionSWRKey, sessionSWRPath, sessionSWRScope, isActiveSessionCacheKey, getActiveSessionCacheScope } from '@/lib/session-cache';

/** After the first live notice, later ones reload the open list at most this often. What the person does reloads it at once. */
const EVENT_RELOAD_MS = 3_000;

export type AttentionLane = 'needs_you' | 'updates';
export type AttentionState =
  | 'open_unseen'
  | 'open_seen'
  | 'acknowledged'
  | 'snoozed'
  | 'resolved'
  | 'expired'
  | 'superseded';

export type AttentionApproval = {
  has_receipt: boolean;
  proposer: string | null;
  source: string | null;
  id: string;
  action: string;
  params: Record<string, unknown>;
  approval_tier: 'auto' | 'quick' | 'full';
  approval_status: string;
  result: unknown;
  error: string | null;
  agent_employee_id: string | null;
  employee_name: string | null;
  employee_slug: string | null;
  employee_avatar: string | null;
  /** Absent from servers that predate it: the card then keeps its controls. */
  viewer_can_approve?: boolean;
  viewer_can_reject?: boolean;
} & Partial<ApprovalFacts>;

export type AttentionItem = {
  id: string;
  org_id: string;
  user_id: string;
  kind: string;
  lane: AttentionLane;
  priority: 'critical' | 'high' | 'normal' | 'low';
  state: AttentionState;
  source_type: string;
  source_id: string;
  title: string;
  body: string | null;
  link: string | null;
  metadata: Record<string, unknown>;
  last_event_at: string;
  event_count: number;
  snoozed_until: string | null;
  created_at: string;
  approval: AttentionApproval | null;
  /** Only on a guest's own notice of an event: where the meeting is, read just now. */
  meeting?: { url: string } | { channel: { id: string; name: string | null } };
};

type AttentionResponse = {
  session_scope: string;
  items: AttentionItem[];
  counts: Record<AttentionLane, { count: number; unseen: number }>;
  next_cursor: string | null;
};

async function fetchAttention(key: string): Promise<AttentionResponse> {
  if (!isActiveSessionCacheKey(key)) throw new Error('Attention access changed.');
  const response = await api.get(sessionSWRPath(key));
  if (!isActiveSessionCacheKey(key)) { await response.body?.cancel(); throw new Error('Attention access changed.'); }
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string; code?: string } | null;
    if (response.status === 503 && body?.code === 'PAUSED') throw new PausedLoadError();
    throw new LoadError(response.status, body?.error ?? 'Failed to load attention');
  }
  const value = await response.json();
  if (!isActiveSessionCacheKey(key)) throw new Error('Attention access changed.');
  return { ...value, session_scope: sessionSWRScope(key)! } as AttentionResponse;
}
/** The page's lists and the bell's read the same thing: a refusal of one holds for the others. */
const feedOf = (scope: string | null) => `attention ${scope}`;
const readAttention = (key: string) => {
  const [list, cursor] = sessionSWRPath(key).split('&cursor=');
  return keepingRefusal(feedOf(sessionSWRScope(key)), list!, () => fetchAttention(key), cursor !== undefined);
};

export function useAttention(options: {
  lane?: AttentionLane;
  state?: 'open' | 'all' | string;
  limit?: number;
} = {}) {
  const { sessionCacheScope } = useAuth();
  const query = new URLSearchParams();
  if (options.lane) query.set('lane', options.lane);
  if (options.state) query.set('state', options.state);
  query.set('limit', String(options.limit ?? 60));
  const baseQuery = query.toString();
  const getKey = (pageIndex: number, previousPage: AttentionResponse | null) => {
    if (pageIndex > 0 && previousPage?.session_scope !== sessionCacheScope) return null;
    if (pageIndex > 0 && !previousPage?.next_cursor) return null;
    const pageQuery = new URLSearchParams(baseQuery);
    if (pageIndex > 0 && previousPage?.next_cursor) pageQuery.set('cursor', previousPage.next_cursor);
    return sessionSWRKey(sessionCacheScope, `/api/attention?${pageQuery.toString()}`);
  };
  const [reads, setReads] = useState(0);
  const { data, error, isLoading, isValidating, mutate, size, setSize } = useSWRInfinite<AttentionResponse>(getKey, readAttention, {
    refreshInterval: 30_000,
    revalidateOnFocus: true,
    onSuccess: (read) => {
      listWorked(feedOf(sessionCacheScope), `/api/attention?${baseQuery}`);
      // The bell and Home read the same counts on a slower poll: give them this newer answer (Q17).
      const first = read?.[0];
      if (first && first.session_scope === getActiveSessionCacheScope()) publishInboxCount(first.counts);
      setReads((read) => read + 1);
    },
  });
  const pages = data?.filter((page) => page.session_scope === sessionCacheScope) ?? [];
  const firstPage = pages[0];
  const lastPage = pages[pages.length - 1];
  const items = pages.flatMap((page) => page.items);

  useEffect(() => {
    const token = localStorage.getItem('deft-access-token');
    if (!token || !sessionCacheScope) return;
    const socket = getSocket(token);
    const refresh = () => { if (getActiveSessionCacheScope() === sessionCacheScope) void mutate(); };
    const reloads = groupReloads(refresh, EVENT_RELOAD_MS);
    socket.on('attention:new', reloads.ask);
    socket.on('attention:updated', reloads.ask);
    // An app that is deleted, turned off or brought back takes its requests and notices with it.
    socket.on('module:changed', reloads.ask);
    const stopReturn = onConnectionReturn(socket, reloads.ask);
    return () => {
      stopReturn();
      reloads.stop();
      socket.off('attention:new', reloads.ask);
      socket.off('attention:updated', reloads.ask);
      socket.off('module:changed', reloads.ask);
    };
  }, [mutate, sessionCacheScope]);

  const transition = useCallback(async (
    id: string,
    action: 'seen' | 'acknowledge' | 'resolve' | 'snooze',
    body: Record<string, unknown> = {},
  ) => {
    if (!sessionCacheScope || getActiveSessionCacheScope() !== sessionCacheScope) throw new Error('Attention access changed.');
    const response = await api.post(`/api/attention/${id}/${action}`, body);
    if (getActiveSessionCacheScope() !== sessionCacheScope) throw new Error('Attention access changed.');
    // 404: the item is gone, no longer the reader's (its source deleted or access lost), or already past
    // this state (another tab, or it expired): refresh so the row shows what is true, quietly.
    if (response.status === 404) {
      await mutate();
      if (getActiveSessionCacheScope() !== sessionCacheScope) throw new Error('Attention access changed.');
      return null;
    }
    if (!response.ok) {
      const payload = await response.json().catch(() => null) as { error?: string } | null;
      throw new Error(payload?.error ?? `Could not ${action} item`);
    }
    const value = await response.json();
    if (getActiveSessionCacheScope() !== sessionCacheScope) throw new Error('Attention access changed.');
    await mutate();
    if (getActiveSessionCacheScope() !== sessionCacheScope) throw new Error('Attention access changed.');
    return value;
  }, [mutate, sessionCacheScope]);

  const markAllSeen = useCallback(async (lane?: AttentionLane, signal?: AbortSignal) => {
    if (!sessionCacheScope || getActiveSessionCacheScope() !== sessionCacheScope) throw new Error('Attention access changed.');
    const response = await api.post('/api/attention/mark-all-seen', { lane }, { signal });
    if (getActiveSessionCacheScope() !== sessionCacheScope) throw new Error('Attention access changed.');
    if (!response.ok) throw new Error('Could not mark attention items seen');
    await mutate();
    if (getActiveSessionCacheScope() !== sessionCacheScope) throw new Error('Attention access changed.');
  }, [mutate, sessionCacheScope]);

  const feedback = useCallback(async (id: string, value: 'not_for_me' | 'not_urgent') => {
    if (!sessionCacheScope || getActiveSessionCacheScope() !== sessionCacheScope) throw new Error('Attention access changed.');
    const response = await api.post(`/api/attention/${id}/feedback`, { feedback: value });
    if (getActiveSessionCacheScope() !== sessionCacheScope) throw new Error('Attention access changed.');
    // 404: the item is gone or no longer the reader's, as for a state change above: refresh, quietly.
    if (response.status === 404) {
      await mutate();
      if (getActiveSessionCacheScope() !== sessionCacheScope) throw new Error('Attention access changed.');
      return;
    }
    if (!response.ok) throw new Error('Could not save attention feedback');
    await mutate();
    if (getActiveSessionCacheScope() !== sessionCacheScope) throw new Error('Attention access changed.');
  }, [mutate, sessionCacheScope]);

  return {
    items,
    counts: firstPage?.counts ?? {
      needs_you: { count: 0, unseen: 0 },
      updates: { count: 0, unseen: 0 },
    },
    nextCursor: lastPage?.next_cursor ?? null,
    hasMore: Boolean(lastPage?.next_cursor),
    loadMore: () => setSize(size + 1),
    isLoadingMore: isValidating && Boolean(data) && (data?.length ?? 0) < size,
    error,
    isLoading,
    /** Counts the reads that worked: the items alone do not say that they were read again. */
    reads,
    /** A read is under way. */
    isReading: isValidating,
    refresh: mutate,
    markSeen: (id: string) => transition(id, 'seen'),
    acknowledge: (id: string) => transition(id, 'acknowledge'),
    resolve: (id: string, resolution = 'dismissed') => transition(id, 'resolve', { resolution }),
    snooze: (id: string, until: Date) => transition(id, 'snooze', { until: until.toISOString() }),
    markAllSeen,
    feedback,
  };
}

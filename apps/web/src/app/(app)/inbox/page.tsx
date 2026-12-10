'use client';

import { useCallback, useEffect, useMemo, useRef } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import useSWR from 'swr';
import { CheckCircle2, History, Inbox as InboxIcon } from 'lucide-react';
import { AgentActionCard, type AgentAction } from '@/components/agent-action-card';
import { AccessRequestActions, ClosedAccessRequest, accessRequestIdOf, useClosedAccessRequests } from '@/components/access-request-actions';
import { AttentionRow } from '@/components/attention-row';
import { fetchScopedJson, membersKey, spacesKey } from '@/components/documents/document-keys';
import { useAttention, type AttentionLane } from '@/hooks/use-attention';
import { useRetainedApprovalFailures } from '@/hooks/use-retained-approval-failures';
import { accessRequestRow } from '@/lib/access-requests';
import { sharedWithYouRow } from '@/lib/shared-with-you';
import { readSpaceListThroughLedger } from '@/lib/space-access';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { useChatContext } from '@/lib/chat-context';
import { namesWithDefty } from '@/lib/collab-people';
import { stripHtml } from '@/lib/strip-html';
import { formatRelative } from '@/lib/time';
import { deepLinkedApprovalState, inboxTabFromQuery } from '@/lib/inbox-deep-link';

type InboxTab = AttentionLane | 'activity';

type WorkIntent = {
  id: string;
  kind: string;
  status: string;
  title: string;
  summary: string | null;
  source_user_name: string | null;
  space_name: string | null;
  failure_reason: string | null;
  converted_task_id: string | null;
  updated_at: string;
};

async function fetchWorkIntents(url: string): Promise<{ intents: WorkIntent[] }> {
  const response = await api.get(url);
  if (!response.ok) throw new Error('Could not load activity history');
  return response.json() as Promise<{ intents: WorkIntent[] }>;
}

async function readApiError(response: Response, fallback: string) {
  const body = await response.json().catch(() => null) as { error?: string } | null;
  return body?.error ?? `${fallback} (${response.status})`;
}

export default function InboxPage() {
  const params = useSearchParams();
  const pathname = usePathname();
  const router = useRouter();
  // /approvals and approval links (?tab=approvals&action=<id>) open Needs you.
  const tab: InboxTab = inboxTabFromQuery({ lane: params.get('lane'), tab: params.get('tab') });
  const linkedActionId = tab === 'needs_you' ? params.get('action') : null;
  const lane = tab === 'activity' ? undefined : tab;
  const state = tab === 'activity' ? 'resolved,expired,superseded' : 'open';
  const {
    items,
    counts,
    error,
    isLoading,
    refresh,
    markSeen,
    acknowledge,
    resolve,
    snooze,
    markAllSeen,
    feedback,
    hasMore,
    loadMore,
    isLoadingMore,
  } = useAttention({ lane, state });
  // The reader's members list (the people rule), to name people in rows composed for this reader (B3; B4 reuses it).
  const { org, sessionCacheScope } = useAuth();
  const members = useSWR<Array<{ id: string; name: string | null }>>(sessionCacheScope ? membersKey(sessionCacheScope) : null, fetchScopedJson, {
    revalidateOnFocus: false,
  });
  const deftyUserId = org?.defty_user_id ?? null;
  const names: ReadonlyMap<string, string> = useMemo(() => namesWithDefty(new Map((Array.isArray(members.data) ? members.data : [])
    .filter((m) => typeof m.name === 'string' && m.name.trim()).map((m) => [m.id, m.name!] as const)), deftyUserId), [members.data, deftyUserId]);
  // The reader's own chats, to name a chat in a "Shared with you" row (B4 fix round 1): one they aren't in reads "a chat".
  // A lost chat leaves this list at once (the layout's access-loss handler), and each read filters through the
  // layout's record of lost chats, so a read already in flight then can't bring the name back (fix round 2).
  const { spaceLossLedger } = useChatContext();
  const fetchChats = useCallback((key: string) => readSpaceListThroughLedger(spaceLossLedger,
    () => fetchScopedJson<Array<{ id: string; name: string | null }>>(key)), [spaceLossLedger]);
  const spaces = useSWR<Array<{ id: string; name: string | null }>>(sessionCacheScope ? spacesKey(sessionCacheScope) : null, fetchChats, {
    revalidateOnFocus: false,
  });
  const chats: ReadonlyMap<string, string> = useMemo(() => new Map((Array.isArray(spaces.data) ? spaces.data : [])
    .filter((s) => typeof s.id === 'string').map((s) => [s.id, typeof s.name === 'string' ? s.name : ''] as const)), [spaces.data]);
  const seenLaneRef = useRef<string | null>(null);
  const { data: activityData, error: activityError, isLoading: activityLoading, mutate: refreshActivity } = useSWR(
    tab === 'activity' ? '/api/work-intents?limit=40' : null,
    fetchWorkIntents,
    { refreshInterval: 30_000, revalidateOnFocus: true },
  );

  useEffect(() => {
    if (!lane || isLoading || seenLaneRef.current === lane) return;
    if (!items.some((item) => item.state === 'open_unseen')) return;
    seenLaneRef.current = lane;
    void markAllSeen(lane);
  }, [isLoading, items, lane, markAllSeen]);

  const setTab = useCallback((next: InboxTab) => {
    const nextParams = new URLSearchParams(params.toString());
    nextParams.delete('tab');
    nextParams.delete('action');
    if (next === 'needs_you') nextParams.delete('lane');
    else nextParams.set('lane', next);
    const query = nextParams.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
  }, [params, pathname, router]);

  const { retain, retainedFor } = useRetainedApprovalFailures();
  // A request for access closed by another answer stays readable until OK, even once a refresh drops its row (B3 browser pass F3).
  const closedRequests = useClosedAccessRequests(sessionCacheScope);

  const handleApprove = useCallback(async (action: AgentAction) => {
    const response = await api.post(`/api/agent/actions/${action.id}/approve`, {});
    if (!response.ok) throw new Error(await readApiError(response, 'Approve failed'));
    const result = await response.json().catch(() => ({ status: 'approved' }));
    // A failed approval stays on screen with its reason after the refresh drops it.
    retain(tab, action, result);
    await refresh();
    return result;
  }, [refresh, retain, tab]);

  const handleReject = useCallback(async (actionId: string) => {
    const response = await api.post(`/api/agent/actions/${actionId}/reject`, {});
    if (!response.ok) throw new Error(await readApiError(response, 'Dismiss failed'));
    const result = await response.json().catch(() => ({ status: 'rejected' }));
    await refresh();
    return result;
  }, [refresh]);

  const historicIntents = useMemo(
    () => (activityData?.intents ?? []).filter((intent) => intent.status !== 'proposed').slice(0, 30),
    [activityData?.intents],
  );
  const failedApprovals = retainedFor(tab, items.flatMap((item) => (item.approval ? [item.approval] : [])));
  const droppedRequests = closedRequests.droppedFrom(tab, items
    .filter((item) => item.source_type === 'document_access_request').map((item) => accessRequestIdOf(item)));
  const totalOpen = counts.needs_you.count + counts.updates.count;
  const linkedApprovalState = deepLinkedApprovalState({
    actionId: linkedActionId,
    approvalIds: [
      ...items.flatMap((item) => (item.approval ? [item.approval.id] : [])),
      ...failedApprovals.map((action) => action.id),
    ],
    loading: isLoading,
    hasMore,
    failed: Boolean(error),
  });
  // A linked approval further down the list: keep loading pages until it is
  // found or the list ends. A failed page stops this until Try again (or
  // SWR's own retry) loads it.
  useEffect(() => {
    if (linkedApprovalState === 'pending' && !error && hasMore && !isLoading && !isLoadingMore) void loadMore();
  }, [error, hasMore, isLoading, isLoadingMore, linkedApprovalState, loadMore]);
  const scrolledToRef = useRef<string | null>(null);
  useEffect(() => {
    if (linkedApprovalState !== 'found' || !linkedActionId || scrolledToRef.current === linkedActionId) return;
    scrolledToRef.current = linkedActionId;
    document.getElementById(`approval-${linkedActionId}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [linkedActionId, linkedApprovalState]);
  const loading = isLoading || (tab === 'activity' && activityLoading);
  const loadError = error ?? (tab === 'activity' ? activityError : null);

  return (
    <div className="h-full min-h-0 overflow-y-auto overflow-x-hidden">
      <div className="mx-auto max-w-[760px] px-4 py-6 md:px-6 md:py-8">
        <header className="mb-5 flex items-end justify-between gap-4">
          <div>
            <h1 className="text-[20px] font-semibold" style={{ color: 'var(--foreground)', fontFamily: 'var(--font-heading)' }}>
              Inbox
            </h1>
            <p className="mt-1 text-[13px]" style={{ color: 'var(--muted)' }}>
              {loading
                ? 'Loading attention...'
                : tab === 'needs_you'
                  ? `${counts.needs_you.count} item${counts.needs_you.count === 1 ? '' : 's'} waiting on you`
                  : tab === 'updates'
                    ? `${counts.updates.count} useful update${counts.updates.count === 1 ? '' : 's'}`
                    : 'Resolved work and processing receipts'}
            </p>
          </div>
          {lane && counts[lane].unseen > 0 && (
            <button type="button" onClick={() => void markAllSeen(lane)} className="deft-pill min-h-[32px]">
              Mark seen
            </button>
          )}
        </header>

        <nav className="mb-5 flex items-center gap-1.5 overflow-x-auto whitespace-nowrap" role="tablist" aria-label="Inbox lanes">
          <button type="button" onClick={() => setTab('needs_you')} className="deft-pill" data-active={tab === 'needs_you'} role="tab" aria-selected={tab === 'needs_you'}>
            Needs you
            {counts.needs_you.count > 0 && <span className="ml-1">{counts.needs_you.count}</span>}
          </button>
          <button type="button" onClick={() => setTab('updates')} className="deft-pill" data-active={tab === 'updates'} role="tab" aria-selected={tab === 'updates'}>
            Updates
            {counts.updates.count > 0 && <span className="ml-1">{counts.updates.count}</span>}
          </button>
          <span className="mx-0.5 h-5 w-px shrink-0" style={{ background: 'var(--border)' }} />
          <button type="button" onClick={() => setTab('activity')} className="deft-pill inline-flex items-center gap-1.5" data-active={tab === 'activity'} role="tab" aria-selected={tab === 'activity'}>
            <History size={13} strokeWidth={1.7} /> Activity
          </button>
        </nav>

        {linkedApprovalState === 'missing' && (
          <div role="status" className="mb-4 rounded-lg border px-4 py-3 text-[13px]" style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}>
            The approval you opened has closed or is no longer available.
          </div>
        )}

        {loading ? (
          <p className="py-10 text-center text-[13px]" style={{ color: 'var(--muted)' }}>Loading...</p>
        ) : loadError ? (
          <div className="rounded-lg border border-dashed px-4 py-8 text-center text-[13px]" style={{ borderColor: 'var(--border)', color: 'var(--status-red)' }}>
            <p>{loadError instanceof Error ? loadError.message : 'Could not load Inbox.'}</p>
            <button
              type="button"
              className="deft-pill mt-3"
              style={{ color: 'var(--on-surface)' }}
              onClick={() => { void (error ? refresh() : refreshActivity()); }}
            >
              Try again
            </button>
          </div>
        ) : items.length === 0 && failedApprovals.length === 0 && droppedRequests.length === 0 && (tab !== 'activity' || historicIntents.length === 0) ? (
          <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed py-12 text-center" style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}>
            {tab === 'needs_you' ? <CheckCircle2 size={22} strokeWidth={1.5} /> : <InboxIcon size={22} strokeWidth={1.5} />}
            <p className="text-[13px]">{tab === 'needs_you' ? "Nothing is waiting on you." : tab === 'updates' ? "You're caught up." : 'No activity receipts yet.'}</p>
          </div>
        ) : (
          <div className="min-w-0">
            {failedApprovals.map((action) => (
              <div key={action.id} className="mb-3">
                <AgentActionCard action={action} onApprove={() => undefined} onReject={() => undefined} />
              </div>
            ))}
            {droppedRequests.map(({ requestId, message }) => (
              <ClosedAccessRequest key={`closed-request:${requestId}`} message={message}
                onOk={() => { closedRequests.dismiss(requestId); void refresh(); }} />
            ))}
            {items.map((item) => {
              if (item.kind === 'approval' && item.approval) {
                const action: AgentAction = {
                  id: item.approval.id,
                  has_receipt: item.approval.has_receipt,
                  action: item.approval.action,
                  proposer: item.approval.proposer,
                  source: item.approval.source,
                  params: item.approval.params,
                  result: item.approval.result,
                  error: item.approval.error,
                  approval_status: item.approval.approval_status,
                  approval_tier: item.approval.approval_tier,
                  created_at: item.created_at,
                  employee_name: item.approval.employee_name,
                  viewer_can_approve: item.approval.viewer_can_approve,
                  viewer_can_reject: item.approval.viewer_can_reject,
                };
                const linked = action.id === linkedActionId;
                return (
                  <div
                    key={item.id}
                    id={`approval-${action.id}`}
                    className="mb-3 rounded-lg"
                    data-linked={linked || undefined}
                    aria-current={linked ? 'true' : undefined}
                    style={linked ? { outline: '2px solid var(--primary)', outlineOffset: 2 } : undefined}
                  >
                    <AgentActionCard
                      action={action}
                      onApprove={() => handleApprove(action)}
                      onReject={() => handleReject(action.id)}
                    />
                  </div>
                );
              }
              return (
                <AttentionRow
                  key={item.id}
                  item={item}
                  {...(item.source_type === 'document_access_request' ? {
                    display: accessRequestRow(item, names),
                    actions: <AccessRequestActions item={item} closedMessage={closedRequests.closedMessageFor(accessRequestIdOf(item))}
                      onClosed={(requestId, message) => closedRequests.markClosed(requestId, message, tab)}
                      onDone={() => { closedRequests.dismiss(accessRequestIdOf(item)); void refresh(); }} />,
                  } : item.kind === 'document_shared' ? {
                    display: sharedWithYouRow(item, names, chats) ?? undefined,
                  } : {})}
                  onSeen={() => { void markSeen(item.id); }}
                  onAcknowledge={() => { void acknowledge(item.id); }}
                  onResolve={() => { void resolve(item.id); }}
                  onSnooze={() => { void snooze(item.id, new Date(Date.now() + 60 * 60 * 1000)); }}
                  onFeedback={(value) => { void feedback(item.id, value); }}
                />
              );
            })}

            {tab === 'activity' && historicIntents.length > 0 && (
              <section className="mt-7">
                <h2 className="mb-2 text-[11px] font-semibold uppercase tracking-[0.04em]" style={{ color: 'var(--muted)' }}>
                  Work capture history
                </h2>
                <div className="divide-y" style={{ borderColor: 'var(--border)' }}>
                  {historicIntents.map((intent) => (
                    <div key={intent.id} className="flex items-start gap-3 py-3" style={{ borderColor: 'var(--border)' }}>
                      <CheckCircle2 size={15} className="mt-0.5 shrink-0" style={{ color: intent.status === 'failed' ? 'var(--status-red)' : 'var(--muted)' }} />
                      <div className="min-w-0 flex-1">
                        <p className="text-[13px] font-medium" style={{ color: 'var(--foreground)' }}>{intent.title}</p>
                        <p className="mt-0.5 line-clamp-2 text-[12px]" style={{ color: 'var(--muted)' }}>
                          {stripHtml(intent.failure_reason ?? intent.summary ?? `${intent.kind.replaceAll('_', ' ')} ${intent.status}`)}
                        </p>
                        <p className="mt-1 text-[11px]" style={{ color: 'var(--outline)' }}>
                          {[intent.space_name ? `#${intent.space_name}` : null, formatRelative(intent.updated_at)].filter(Boolean).join(' · ')}
                        </p>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {tab !== 'activity' && hasMore && (
              <div className="mt-5 flex justify-center">
                <button type="button" className="deft-pill" disabled={isLoadingMore} onClick={() => { void loadMore(); }}>
                  {isLoadingMore ? 'Loading...' : 'Load more'}
                </button>
              </div>
            )}
          </div>
        )}

        {tab !== 'activity' && totalOpen === 0 && !loading && items.length > 0 && (
          <p className="mt-5 text-center text-[11px]" style={{ color: 'var(--outline)' }}>All current attention is cleared.</p>
        )}
      </div>
    </div>
  );
}

'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import useSWR from 'swr';
import { AlertTriangle, Bell, CheckCircle2, History } from 'lucide-react';
import { AgentActionCard, type AgentAction } from '@/components/agent-action-card';
import { AccessRequestActions, ClosedAccessRequest, accessRequestIdOf, useClosedAccessRequests } from '@/components/access-request-actions';
import { AttentionRow, RowActionHelp, RowActionHelpButton, rowActionsOf } from '@/components/attention-row';
import { Callout } from '@/components/controls/callout';
import { fetchScopedJson, membersKey, spacesKey } from '@/components/documents/document-keys';
import { EmptyState } from '@/components/empty-state';
import { PageHeader } from '@/components/page-header';
import { SegmentedTabs, segmentedTabId } from '@/components/segmented-tabs';
import { useAttention, type AttentionLane } from '@/hooks/use-attention';
import { useNotificationPlace, useRowFocus } from '@/hooks/use-notification-place';
import { actionFromApproval } from '@/lib/approval-action';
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

const LIST_ID = 'notifications-list';
const HELP_ID = 'notifications-row-help';
const EMPTY: Record<InboxTab, { title: string; description: string }> = {
  needs_you: { title: 'Nothing is waiting on you.', description: 'Mentions, approvals and tasks that need your answer come here. Look in Updates for news.' },
  updates: { title: "You're caught up.", description: 'News about your work comes here. Look in Needs you for what wants an answer.' },
  activity: { title: 'No activity receipts yet.', description: 'What you clear, and what Deft has finished, is kept here.' },
};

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

  const boxRef = useRef<HTMLDivElement>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  /** A row button that failed says so; the row is then still there to press again. */
  const run = (change: Promise<unknown>) => {
    setNotice(null);
    change.catch(() => setNotice('That did not go through. Try again.'));
  };

  const { decide, retainedFor } = useRetainedApprovalFailures();
  // A request for access closed by another answer stays readable until OK, even once a refresh drops its row (B3 browser pass F3).
  const closedRequests = useClosedAccessRequests(sessionCacheScope);

  // Its receipt, or the reason it failed, stays on screen after the refresh drops it.
  const handleApprove = useCallback((action: AgentAction) => decide(tab, action, 'approve', refresh), [decide, refresh, tab]);
  const handleReject = useCallback((action: AgentAction) => decide(tab, action, 'reject', refresh), [decide, refresh, tab]);

  const historicIntents = useMemo(
    () => (activityData?.intents ?? []).filter((intent) => intent.status !== 'proposed').slice(0, 30),
    [activityData?.intents],
  );
  const failedApprovals = retainedFor(tab, items.flatMap((item) => (item.approval ? [item.approval] : [])));
  const droppedRequests = closedRequests.droppedFrom(tab, items
    .filter((item) => item.source_type === 'document_access_request').map((item) => accessRequestIdOf(item)));
  const totalOpen = counts.needs_you.count + counts.updates.count;
  const loading = isLoading || (tab === 'activity' && activityLoading);
  const loadError = error ?? (tab === 'activity' ? activityError : null);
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
  const { returning, remember } = useNotificationPlace(boxRef, !loading && !loadError && items.length > 0);
  const keepFocus = useRowFocus(boxRef, `#${segmentedTabId(LIST_ID, tab)}`);
  const scrolledToRef = useRef<string | null>(null);
  useEffect(() => {
    if (linkedApprovalState !== 'found' || !linkedActionId || scrolledToRef.current === linkedActionId) return;
    scrolledToRef.current = linkedActionId;
    // Back to this page: the list is already where it was left.
    if (returning) return;
    document.getElementById(`approval-${linkedActionId}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [linkedActionId, linkedApprovalState, returning]);

  const closed = tab === 'activity';
  // A count that did not load is not shown as zero.
  const count = (of: AttentionLane) => (isLoading || error ? undefined : counts[of].count);
  const waiting = counts.needs_you.count;
  const useful = counts.updates.count;
  const note = loading ? 'Loading…'
    : loadError ? (closed ? 'Could not load your activity.' : 'Could not load the count.')
      : tab === 'needs_you' ? `${waiting} item${waiting === 1 ? '' : 's'} waiting on you`
        : tab === 'updates' ? `${useful} useful update${useful === 1 ? '' : 's'}`
          : 'Resolved work and processing receipts';
  const rowActions = loading || loadError ? [] : rowActionsOf(items, true);
  const empty = EMPTY[tab];

  return (
    <div ref={boxRef} onClickCapture={remember} onClick={keepFocus} className="h-full min-h-0 overflow-y-auto overflow-x-hidden">
      <div className="mx-auto max-w-[760px] pb-6 pt-1 md:pt-6">
        <PageHeader
          title="Notifications"
          note={note}
          actions={((lane && counts[lane].unseen > 0) || rowActions.length > 0) && (
            <>
              {lane && counts[lane].unseen > 0 && (
                <button type="button" data-row-action="seen" onClick={() => run(markAllSeen(lane))} className="deft-btn deft-btn-secondary">
                  Mark seen
                </button>
              )}
              {rowActions.length > 0 && <RowActionHelpButton id={HELP_ID} open={helpOpen} onToggle={() => setHelpOpen((open) => !open)} />}
            </>
          )}
          tabs={(
            <SegmentedTabs
              label="Notifications lists"
              panelId={LIST_ID}
              value={tab}
              onChange={setTab}
              items={[
                { id: 'needs_you', label: 'Needs you', count: count('needs_you') },
                { id: 'updates', label: 'Updates', count: count('updates') },
                { id: 'activity', label: 'Activity', icon: <History size={14} strokeWidth={1.7} aria-hidden="true" /> },
              ]}
            />
          )}
        />

        <div id={LIST_ID} role="tabpanel" aria-labelledby={segmentedTabId(LIST_ID, tab)} className="min-w-0 px-4">
          {helpOpen && rowActions.length > 0 && <div className="mb-3"><RowActionHelp id={HELP_ID} actions={rowActions} /></div>}
          {notice && (
            <div className="mb-3">
              <Callout tone="error" urgent onClose={() => setNotice(null)}>{notice}</Callout>
            </div>
          )}
          {linkedApprovalState === 'missing' && (
            <div className="mb-3">
              <Callout tone="info">The approval you opened has closed or is no longer available.</Callout>
            </div>
          )}

          {loading ? (
            <p role="status" className="py-10 text-center text-[13px]" style={{ color: 'var(--outline)' }}>Loading…</p>
          ) : loadError ? (
            <Callout tone="error" action={(
              <button type="button" className="deft-btn deft-btn-secondary deft-btn-sm" onClick={() => { void (error ? refresh() : refreshActivity()); }}>
                Try again
              </button>
            )}>
              <p className="[overflow-wrap:anywhere]">{loadError instanceof Error ? loadError.message : 'Could not load Notifications.'}</p>
            </Callout>
          ) : items.length === 0 && failedApprovals.length === 0 && droppedRequests.length === 0 && (!closed || historicIntents.length === 0) ? (
            <EmptyState
              icon={tab === 'needs_you' ? <CheckCircle2 size={20} strokeWidth={1.6} aria-hidden="true" /> : <Bell size={20} strokeWidth={1.6} aria-hidden="true" />}
              title={empty.title}
              description={empty.description}
            />
          ) : (
            <>
              {failedApprovals.map((action) => (
                <div key={action.id} className="pb-3">
                  <AgentActionCard action={action} onApprove={() => undefined} onReject={() => undefined} />
                </div>
              ))}
              {droppedRequests.map(({ requestId, message }) => (
                <ClosedAccessRequest key={`closed-request:${requestId}`} message={message}
                  onOk={() => { closedRequests.dismiss(requestId); void refresh(); }} />
              ))}
              {items.map((item) => {
                if (item.kind === 'approval' && item.approval) {
                  // What was decided here stands above; this row is an older read of it.
                  if (failedApprovals.some((kept) => kept.id === item.approval!.id)) return null;
                  const action: AgentAction = actionFromApproval(item);
                  const linked = action.id === linkedActionId;
                  return (
                    <div
                      key={item.id}
                      id={`approval-${action.id}`}
                      data-notification={item.id}
                      className="my-3 w-full max-w-[460px] rounded-[var(--radius-xl)] sm:max-w-[540px] [&>section]:mt-0"
                      data-linked={linked || undefined}
                      aria-current={linked ? 'true' : undefined}
                      style={linked ? { outline: '2px solid var(--primary-container)', outlineOffset: 2 } : undefined}
                    >
                      <AgentActionCard
                        action={action}
                        onApprove={() => handleApprove(action)}
                        onReject={() => handleReject(action)}
                      />
                    </div>
                  );
                }
                return (
                  <AttentionRow
                    key={item.id}
<<<<<<< HEAD
                    item={item}
                    {...(item.source_type === 'document_access_request' ? {
                      display: accessRequestRow(item, names),
                      actions: <AccessRequestActions item={item} closedMessage={closedRequests.closedMessageFor(accessRequestIdOf(item))}
                        onClosed={(requestId, message) => closedRequests.markClosed(requestId, message, tab)}
                        onDone={() => { closedRequests.dismiss(accessRequestIdOf(item)); void refresh(); }} />,
                    } : item.kind === 'document_shared' ? {
                      display: sharedWithYouRow(item, names, chats) ?? undefined,
                    } : {})}
                    onSeen={() => { void markSeen(item.id).catch(() => undefined); }}
                    onAcknowledge={() => run(acknowledge(item.id))}
                    onResolve={() => run(resolve(item.id))}
                    onSnooze={() => run(snooze(item.id, new Date(Date.now() + 60 * 60 * 1000)))}
                    onFeedback={(value) => run(feedback(item.id, value))}
                  />
=======
                    id={`approval-${action.id}`}
                    className="mb-3 rounded-lg"
                    data-linked={linked || undefined}
                    aria-current={linked ? 'true' : undefined}
                    style={linked ? { outline: '2px solid var(--primary)', outlineOffset: 2 } : undefined}
                  >
                    <AgentActionCard
                      action={action}
                      onApprove={() => handleApprove(action)}
                      onReject={() => handleReject(action)}
                      keepIn={tab}
                    />
                  </div>
>>>>>>> origin/approvals/170-card
                );
              })}

              {closed && historicIntents.length > 0 && (
                <section className="mt-7">
                  <h2 className="deft-section-title mb-1" style={{ color: 'var(--on-surface)' }}>Work capture history</h2>
                  {historicIntents.map((intent) => (
                    <div key={intent.id} className="flex items-start gap-3 border-b px-1 py-3 last:border-b-0" style={{ borderColor: 'var(--ghost-border)' }}>
                      {intent.status === 'failed'
                        ? <AlertTriangle size={16} className="mt-0.5 shrink-0" style={{ color: 'var(--status-blocked-fg)' }} aria-label="Failed" role="img" />
                        : <CheckCircle2 size={16} className="mt-0.5 shrink-0" style={{ color: 'var(--outline)' }} aria-hidden="true" />}
                      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                        <p className="text-[14px] font-medium leading-5" style={{ color: 'var(--on-surface)' }}>{intent.title}</p>
                        <p className="mt-0.5 line-clamp-2 text-[13px] leading-[18px]" style={{ color: 'var(--on-surface-variant)' }}>
                          {stripHtml(intent.failure_reason ?? intent.summary ?? `${intent.kind.replaceAll('_', ' ')} ${intent.status}`)}
                        </p>
                        <p className="mt-1 text-[12px] font-medium leading-4" style={{ color: 'var(--outline)' }}>
                          {[intent.space_name ? `#${intent.space_name}` : null, formatRelative(intent.updated_at)].filter(Boolean).join(' · ')}
                        </p>
                      </div>
                    </div>
                  ))}
                </section>
              )}

              {!closed && hasMore && (
                <div className="mt-5 flex justify-center">
                  <button type="button" className="deft-btn deft-btn-secondary" aria-busy={isLoadingMore} disabled={isLoadingMore} onClick={() => { void loadMore(); }}>
                    {isLoadingMore ? 'Loading…' : 'Load more'}
                  </button>
                </div>
              )}
            </>
          )}

          {!closed && totalOpen === 0 && !loading && !loadError && items.length > 0 && (
            <p className="mt-5 text-center text-[12px]" style={{ color: 'var(--outline)' }}>All current attention is cleared.</p>
          )}
        </div>
      </div>
    </div>
  );
}

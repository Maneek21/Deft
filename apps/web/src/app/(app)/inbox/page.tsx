'use client';

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import useSWR from 'swr';
import { AlertTriangle, Bell, CheckCircle2, History } from 'lucide-react';
import { AgentActionCard, type AgentAction } from '@/components/agent-action-card';
import { AccessRequestActions, ClosedAccessRequest, accessRequestIdOf, useClosedAccessRequests } from '@/components/access-request-actions';
import { AttentionRow, RowActionHelp, RowActionHelpButton, rowActionsOf } from '@/components/attention-row';
import { eventRowParts } from '@/components/calendar/event-reply';
import { Callout } from '@/components/controls/callout';
import { fetchScopedJson, membersKey, spacesKey } from '@/components/documents/document-keys';
import { EmptyState } from '@/components/empty-state';
import { PageHeader } from '@/components/page-header';
import { SegmentedTabs, segmentedTabId } from '@/components/segmented-tabs';
import { useAttention, type AttentionItem, type AttentionLane } from '@/hooks/use-attention';
import { showReceipt, useNotificationPlace, useRowFocus } from '@/hooks/use-notification-place';
import { actionFromApproval } from '@/lib/approval-action';
import { useRetainedApprovalFailures } from '@/hooks/use-retained-approval-failures';
import { accessRequestRow } from '@/lib/access-requests';
import { sharedWithYouRow } from '@/lib/shared-with-you';
import { readSpaceListThroughLedger } from '@/lib/space-access';
import { api } from '@/lib/api';
import { isNoAccess, isPausedLoadError, keepingRefusal, listWorked, LoadError } from '@/lib/load-error';
import { PAUSED_READ_MESSAGE } from '@/lib/paused-notice';
import { getActiveSessionCacheScope } from '@/lib/session-cache';
import { approvalRowId, inCards, inListOrder, type NotificationEntry } from '@/lib/notification-order';
import { useAuth } from '@/lib/auth-context';
import { useChatContext } from '@/lib/chat-context';
import { namesWithDefty } from '@/lib/collab-people';
import { stripHtml } from '@/lib/strip-html';
import { formatRelative } from '@/lib/time';
import { deepLinkedApprovalState, inboxTabFromQuery } from '@/lib/inbox-deep-link';

type InboxTab = AttentionLane | 'activity';

const LIST_ID = 'notifications-list';
const HELP_ID = 'notifications-row-help';
/** A row's piece of the card it shares with its neighbours (`inCards`): the sides of `deft-soft-card`, with the line under the row. */
const CARD_ROW = 'relative min-w-0 border-x bg-[var(--surface-container)] px-3 before:pointer-events-none before:absolute before:inset-0 before:-z-10 before:shadow-[var(--shadow-card)]';
const EMPTY: Record<InboxTab, { title: string; description: string }> = {
  needs_you: { title: 'Nothing is waiting on you.', description: 'Mentions, approvals and tasks that need your answer come here. Look in Updates for news.' },
  updates: { title: "You're caught up.", description: 'News about your work comes here. Look in Needs you for what wants an answer.' },
  activity: { title: 'No activity yet.', description: 'Clear a row in Needs you or Updates and it moves here. What Deft has finished is kept here too.' },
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

const workFeed = () => `work ${getActiveSessionCacheScope()}`;
const fetchWorkIntents = (url: string): Promise<{ intents: WorkIntent[] }> => keepingRefusal(workFeed(), 'intents', async () => {
  const response = await api.get(url);
  if (!response.ok) throw new LoadError(response.status, 'Could not load activity history');
  return response.json() as Promise<{ intents: WorkIntent[] }>;
});

const watchVisibility = (changed: () => void) => {
  document.addEventListener('visibilitychange', changed);
  return () => document.removeEventListener('visibilitychange', changed);
};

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
    reads,
    isReading,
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
  const autoSeen = useRef<{ lane: AttentionLane; failedAt: number | null; stop: AbortController } | null>(null);
  const openedAt = useRef<{ lane: AttentionLane; reads: number } | null>(null);
  const readsNow = useRef(reads);
  // Which tab's "Mark seen" failed, said on that tab only. A late answer to an earlier press says nothing any more.
  const [notSeen, setNotSeen] = useState<Partial<Record<AttentionLane, boolean>>>({});
  const markTries = useRef({ needs_you: 0, updates: 0 });
  const sayNotSeen = useCallback((of: AttentionLane, failed: boolean) => setNotSeen((now) => (Boolean(now[of]) === failed ? now : { ...now, [of]: failed })), []);
  const { data: activityData, error: activityError, isLoading: activityLoading, mutate: refreshActivity } = useSWR(
    tab === 'activity' ? '/api/work-intents?limit=40' : null,
    fetchWorkIntents,
    { refreshInterval: 30_000, revalidateOnFocus: true, onSuccess: () => listWorked(workFeed(), 'intents') },
  );

  // Behind another tab or app nobody sees the list: what arrives there stays unseen, or its alert would not be sent.
  const onScreen = useSyncExternalStore(watchVisibility, () => document.visibilityState === 'visible', () => false);
  // The same behind another list or another page, and for the next person.
  useEffect(() => () => {
    autoSeen.current?.stop.abort();
    autoSeen.current = null;
  }, [lane, sessionCacheScope]);
  useEffect(() => {
    readsNow.current = reads;
    // Coming back is opening the page again. A request still waiting, say for a renewed session, would mark what
    // arrives from now on.
    if (!onScreen) {
      autoSeen.current?.stop.abort();
      autoSeen.current = null;
      openedAt.current = null;
      return;
    }
    const last = autoSeen.current;
    if (lane && openedAt.current?.lane !== lane) openedAt.current = { lane, reads };
    if (!lane || isLoading || error || (last?.lane === lane && (last.failedAt === null || last.failedAt === reads))) return;
    const sent = { lane, failedAt: null as number | null, stop: new AbortController() };
    if (!items.some((item) => item.state === 'open_unseen')) {
      // The list was read and nothing in it is new: what comes from now on stays new until it is pressed, or the page is opened again.
      if (reads > (openedAt.current?.reads ?? reads)) autoSeen.current = sent;
      if (isReading || autoSeen.current?.lane === lane) return;
      // Back within two seconds the list is there and not read again. A read of an older one starts in the next frame.
      // A timer, since a hidden tab draws no frames.
      const timer = setTimeout(() => { autoSeen.current = sent; }, 100);
      return () => clearTimeout(timer);
    }
    autoSeen.current = sent;
    // Nobody pressed anything, so a failure is not said: the next read of the list tries again.
    markAllSeen(lane, sent.stop.signal).catch(() => { sent.failedAt = readsNow.current; });
  }, [error, isLoading, isReading, items, lane, markAllSeen, onScreen, reads]);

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
  if (lane && notSeen[lane] && !error && !isLoading && counts[lane].unseen === 0) sayNotSeen(lane, false);
  const pressMarkSeen = (of: AttentionLane) => {
    const attempt = ++markTries.current[of];
    sayNotSeen(of, false);
    markAllSeen(of).catch(() => { if (attempt === markTries.current[of]) sayNotSeen(of, true); });
  };

  const { decide, retainedFor } = useRetainedApprovalFailures();
  // A request for access closed by another answer stays readable until OK, even once a refresh drops its row (B3 browser pass F3).
  const closedRequests = useClosedAccessRequests(sessionCacheScope);

  // Its receipt, or the reason it failed, stays on screen after the refresh drops it.
  const handleApprove = useCallback((action: AgentAction, mark?: string) => decide(tab, action, 'approve', refresh, mark), [decide, refresh, tab]);
  const handleReject = useCallback((action: AgentAction) => decide(tab, action, 'reject', refresh), [decide, refresh, tab]);

  const historicIntents = useMemo(
    () => (activityData?.intents ?? []).filter((intent) => intent.status !== 'proposed').slice(0, 30),
    [activityData?.intents],
  );
  const failedApprovals = retainedFor(tab, items.flatMap((item) => (item.approval ? [item.approval] : [])));
  const droppedRequests = closedRequests.droppedFrom(tab, items
    .filter((item) => item.source_type === 'document_access_request').map((item) => accessRequestIdOf(item)));
  const kept = [
    ...failedApprovals.map((action) => ({ id: approvalRowId(action.id), at: action.listed_at ?? action.created_at, itemId: action.listed_id, action, requestId: null, message: '' })),
    ...droppedRequests.map(({ row, at, ...request }) => ({ id: row ?? `closed-request:${request.requestId}`, at, itemId: row, action: null, ...request })),
  ];
  const entries = inListOrder(items, kept);
  const totalOpen = counts.needs_you.count + counts.updates.count;
  const loadError = error ?? (tab === 'activity' ? activityError : null);
  // Once a first read has failed that stays on screen, with its Try again, while it is read again.
  const loading = !loadError && (isLoading || (tab === 'activity' && activityLoading));
  // Each read on its own: one that only failed does not hide that the other was refused.
  const noAccess = isNoAccess(error) || (tab === 'activity' && isNoAccess(activityError));
  // Said only when nothing else failed: another failure keeps its own words and its Try again.
  const failures = [error, tab === 'activity' ? activityError : null].filter(Boolean);
  const paused = failures.length > 0 && failures.every(isPausedLoadError);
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
  const { returning, remember } = useNotificationPlace(boxRef, !loading && !noAccess && entries.length > 0);
  const keepFocus = useRowFocus(boxRef, `#${segmentedTabId(LIST_ID, tab)}`);
  const scrolledToRef = useRef<string | null>(null);
  const [openedWith] = useState(linkedActionId);
  useEffect(() => {
    if (linkedApprovalState !== 'found' || !linkedActionId || scrolledToRef.current === linkedActionId) return;
    scrolledToRef.current = linkedActionId;
    // Back to this page: the list is already where it was left.
    if (returning && linkedActionId === openedWith) return;
    document.getElementById(`approval-${linkedActionId}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [linkedActionId, linkedApprovalState, openedWith, returning]);

  const closed = tab === 'activity';
  // A count that did not load is not shown as zero.
  const count = (of: AttentionLane) => (isLoading || error ? undefined : counts[of].count);
  const waiting = counts.needs_you.count;
  const useful = counts.updates.count;
  // While the list says "Loading…" the line only keeps its height, so the list does not jump.
  const note = loading || noAccess || paused ? '\u00a0'
    : loadError ? (closed ? 'Could not load your activity.' : 'Could not load the count.')
      : tab === 'needs_you' ? `${waiting} item${waiting === 1 ? '' : 's'} waiting on you`
        : tab === 'updates' ? `${useful} useful update${useful === 1 ? '' : 's'}`
          : 'Resolved work and processing receipts';
  const unseen = lane && !loadError ? counts[lane].unseen : 0;
  const rowActions = loading || noAccess ? [] : rowActionsOf(items, true);
  const empty = EMPTY[tab];

  /** An approval, and what was decided of it here, in one place: the card turns into its receipt. */
  const approvalRow = (id: string, action: AgentAction) => {
    const linked = action.id === linkedActionId;
    return (
      <div
        key={id}
        id={`approval-${action.id}`}
        data-notification={id}
        className="mb-3 w-full min-w-0 rounded-[var(--radius-xl)] [&>div]:mt-0 [&>div]:max-w-none [&>section]:mt-0 [&>section]:max-w-none"
        data-linked={linked || undefined}
        aria-current={linked ? 'true' : undefined}
        style={linked ? { outline: '2px solid var(--primary-container)', outlineOffset: 2 } : undefined}
      >
        <AgentActionCard
          action={action}
          onApprove={(mark) => handleApprove(action, mark)}
          onReject={() => handleReject(action)}
          keepIn={tab}
        />
      </div>
    );
  };
  const waitingApproval = (id: string, item: AttentionItem) => {
    const action: AgentAction = actionFromApproval(item);
    return approvalRow(id, action);
  };
  const plainRow = ({ id, item, kept: closedRow }: NotificationEntry<(typeof kept)[number]>) => {
    if (!item) {
      const { requestId, message } = closedRow;
      return (
        <ClosedAccessRequest row={id} message={message}
          onOk={() => { if (requestId) closedRequests.dismiss(requestId); void refresh(); }} />
      );
    }
    return (
      <AttentionRow
        item={item}
        {...(item.source_type === 'document_access_request' ? {
          display: accessRequestRow(item, names),
          actions: <AccessRequestActions item={item} closedMessage={closedRequests.closedMessageFor(accessRequestIdOf(item))}
            onClosed={(requestId, message) => closedRequests.markClosed(requestId, message, tab, { row: id, at: item.last_event_at })}
            onDone={() => { closedRequests.dismiss(accessRequestIdOf(item)); void refresh(); }} />,
        } : item.kind === 'document_shared' ? {
          display: sharedWithYouRow(item, names, chats) ?? undefined,
        } : eventRowParts(item, () => { void refresh(); }))}
        onSeen={() => markSeen(item.id)}
        onAcknowledge={() => acknowledge(item.id)}
        onResolve={() => resolve(item.id)}
        onSnooze={() => snooze(item.id, new Date(Date.now() + 60 * 60 * 1000))}
        onFeedback={(value) => feedback(item.id, value)}
      />
    );
  };

  return (
    <div ref={boxRef} onFocus={showReceipt} onClickCapture={(event) => { remember(event); keepFocus(event); }} className="h-full min-h-0 overflow-y-auto overflow-x-hidden">
      <div className="mx-auto max-w-[760px] pb-6 pt-1 md:pt-6">
        <PageHeader
          title="Notifications"
          note={note}
          actions={((lane && unseen > 0) || rowActions.length > 0) && (
            <>
              {lane && unseen > 0 && (
                <button type="button" data-row-action="seen" onClick={() => pressMarkSeen(lane)} className="deft-btn deft-btn-secondary">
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
          {lane && notSeen[lane] && !noAccess && !paused && (
            <div className="mb-3">
              <Callout tone="error" urgent onClose={() => sayNotSeen(lane, false)}>These were not marked as seen. Try again.</Callout>
            </div>
          )}
          {linkedApprovalState === 'missing' && (
            <div className="mb-3">
              <Callout tone="info">The approval you opened has closed or is no longer available.</Callout>
            </div>
          )}

          {loading ? (
            <p role="status" className="py-10 text-center text-[13px]" style={{ color: 'var(--outline)' }}>Loading…</p>
          ) : noAccess ? (
            <Callout tone="error">{closed ? "You don't have access to this activity." : "You don't have access to these notifications."}</Callout>
          ) : (
            <>
              {loadError && (
                <div className="mb-3">
                  {paused ? (
                    <Callout tone="info">{PAUSED_READ_MESSAGE}</Callout>
                  ) : (
                    <Callout tone="error" action={(
                      <button type="button" data-row-action="again" className="deft-btn deft-btn-secondary deft-btn-sm" onClick={() => {
                        if (error) void refresh();
                        if (closed && activityError) void refreshActivity();
                      }}>
                        Try again
                      </button>
                    )}>
                      {closed ? 'Could not load your activity.' : 'Could not load your notifications.'}
                    </Callout>
                  )}
                </div>
              )}
              {items.length === 0 && failedApprovals.length === 0 && droppedRequests.length === 0 && !loadError && (!closed || historicIntents.length === 0) && (
                <EmptyState
                  icon={tab === 'needs_you' ? <CheckCircle2 size={20} strokeWidth={1.6} aria-hidden="true" /> : <Bell size={20} strokeWidth={1.6} aria-hidden="true" />}
                  title={empty.title}
                  description={empty.description}
                />
              )}
              {/* Their shadows lie under all of them, so that a row casts none on the next one of its card. */}
              <div className="relative isolate min-w-0">
                {inCards(entries).map(({ entry, approval, first, last }) => {
                  if (!approval) {
                    return (
                      <div key={entry.id} data-card-row="" style={{ borderColor: 'var(--ghost-border)' }}
                        className={`${CARD_ROW} ${first ? 'rounded-t-[var(--radius-xl)] border-t pt-1 before:rounded-t-[var(--radius-xl)]' : ''} ${last ? 'mb-3 rounded-b-[var(--radius-xl)] border-b pb-1 before:rounded-b-[var(--radius-xl)]' : '[&>.border-b]:border-b!'}`}>
                        {plainRow(entry)}
                      </div>
                    );
                  }
                  if (entry.item) return waitingApproval(entry.id, entry.item);
                  return entry.kept.action && approvalRow(entry.id, entry.kept.action);
                })}
              </div>

              {closed && historicIntents.length > 0 && (
                <section className="mt-7">
                  <h2 className="deft-section-title mb-2" style={{ color: 'var(--on-surface)' }}>Work capture history</h2>
                  <div className="deft-soft-card min-w-0 px-3 py-1">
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
                          <p className="deft-num mt-1 text-[12px] font-medium leading-4" style={{ color: 'var(--outline)' }}>
                            {[intent.space_name ? `#${intent.space_name}` : null, formatRelative(intent.updated_at)].filter(Boolean).join(' · ')}
                          </p>
                        </div>
                      </div>
                    ))}
                  </div>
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

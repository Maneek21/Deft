'use client';

import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Clock } from 'lucide-react';
import { Callout } from '@/components/controls/callout';
import { EmptyState } from '@/components/empty-state';
import { PageHeader } from '@/components/page-header';
import {
  DeleteRefused,
  DeleteUnknown,
  ReminderCard,
  reminderSourceMessageId,
  type Reminder,
} from '@/components/reminder-card';
import { useNotificationPlace, useRowFocus } from '@/hooks/use-notification-place';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { isNoAccess, keepingRefusal, listWorked, LoadError } from '@/lib/load-error';
import { isPausedRefusal, PAUSED_READ_MESSAGE, PAUSED_WRITE_MESSAGE } from '@/lib/paused-notice';
import { getActiveSessionCacheScope } from '@/lib/session-cache';
import { onSessionEnd } from '@/lib/session-local-data';

const TITLE_ID = 'reminders-title';
const LIST_ID = 'reminders-list';
const REMINDERS_PATH = '/api/reminders';

type FeedHistory = {
  clock: number;
  readSeq: number;
  deletedAt: Map<string, number>;
};

type FeedEvent =
  | { kind: 'deleted'; id: string }
  | { kind: 'replaced'; reminders: Reminder[] }
  | { kind: 'read_failed'; error: unknown }
  | { kind: 'access_lost'; error: unknown };

type FeedListener = (feed: string, event: FeedEvent) => void;

const feedHistories = new Map<string, FeedHistory>();
const feedListeners = new Set<FeedListener>();
onSessionEnd(() => { feedHistories.clear(); });

const isAccessLostError = (error: unknown): boolean =>
  isNoAccess(error) || (error instanceof LoadError && error.status === 401);

function historyOf(feed: string): FeedHistory {
  let history = feedHistories.get(feed);
  if (!history) {
    history = { clock: 0, readSeq: 0, deletedAt: new Map() };
    feedHistories.set(feed, history);
  }
  return history;
}

function recordDeleted(feed: string, scope: string | null, id: string): void {
  if (scope !== getActiveSessionCacheScope()) return;
  const history = historyOf(feed);
  history.deletedAt.set(id, ++history.clock);
  for (const listener of feedListeners) listener(feed, { kind: 'deleted', id });
}

function recordReplaced(feed: string, scope: string | null, reminders: Reminder[]): void {
  if (scope !== getActiveSessionCacheScope()) return;
  for (const listener of feedListeners) listener(feed, { kind: 'replaced', reminders });
}

function recordReadFailed(feed: string, scope: string | null, error: unknown): void {
  if (scope !== getActiveSessionCacheScope()) return;
  for (const listener of feedListeners) listener(feed, { kind: 'read_failed', error });
}

function recordAccessLost(feed: string, scope: string | null, error: unknown): void {
  if (scope !== getActiveSessionCacheScope()) return;
  historyOf(feed).readSeq += 1;
  if (isNoAccess(error)) {
    void keepingRefusal(feed, REMINDERS_PATH, () => Promise.reject(error)).catch(() => {});
  }
  for (const listener of feedListeners) listener(feed, { kind: 'access_lost', error });
}

type RemindersTab = 'all' | 'snoozed';

const TABS: ReadonlyArray<{ id: RemindersTab; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'snoozed', label: 'Snoozed' },
];

const EMPTY: Record<RemindersTab, { title: string; description: string }> = {
  all: {
    title: 'No reminders',
    description: 'Set reminders from the message action menu in chat',
  },
  snoozed: {
    title: 'No snoozed messages',
    description: 'Choose Remind me on a message.',
  },
};

const tabId = (id: RemindersTab) => `${LIST_ID}-tab-${id}`;

class PausedLoadError extends LoadError {
  constructor() {
    super(503, PAUSED_READ_MESSAGE);
    this.name = 'PausedLoadError';
  }
}

async function readReminders(feed: string): Promise<Reminder[]> {
  return keepingRefusal(feed, REMINDERS_PATH, async () => {
    const res = await api.get(REMINDERS_PATH);
    if (!res.ok) {
      if (await isPausedRefusal(res)) throw new PausedLoadError();
      throw new LoadError(res.status, 'Reminders failed to load');
    }
    return res.json() as Promise<Reminder[]>;
  });
}

function loadErrorMessage(error: unknown): string {
  if (error instanceof PausedLoadError) return PAUSED_READ_MESSAGE;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return "You're offline. Couldn't load your reminders.";
  }
  return "Couldn't load your reminders.";
}

export default function RemindersPage() {
  const searchParams = useSearchParams();
  const pathname = usePathname();
  const router = useRouter();
  const { sessionCacheScope } = useAuth();
  const feed = `reminders ${sessionCacheScope ?? 'anon'}`;
  const searchString = searchParams.toString();
  const tab: RemindersTab = searchParams.get('tab') === 'snoozed' ? 'snoozed' : 'all';

  const [reminders, setReminders] = useState<Reminder[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<unknown>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  const loadingRef = useRef(true);
  const prevFeed = useRef(feed);

  const updateLoading = useCallback((next: boolean) => {
    loadingRef.current = next;
    setLoading(next);
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (prevFeed.current === feed) return;
    prevFeed.current = feed;
    setReminders([]);
    setLoadError(null);
    updateLoading(true);
  }, [feed, updateLoading]);

  useEffect(() => {
    const onFeedEvent: FeedListener = (eventFeed, event) => {
      if (eventFeed !== feed) return;
      if (event.kind === 'deleted') {
        setReminders((prev) => prev.filter((r) => r.id !== event.id));
        return;
      }
      if (event.kind === 'replaced') {
        setReminders(event.reminders);
        setLoadError(null);
        updateLoading(false);
        return;
      }
      if (event.kind === 'read_failed') {
        if (!loadingRef.current) return;
        setLoadError(event.error ?? true);
        updateLoading(false);
        return;
      }
      setReminders([]);
      setLoadError(event.error);
      updateLoading(false);
    };
    feedListeners.add(onFeedEvent);
    return () => { feedListeners.delete(onFeedEvent); };
  }, [feed, updateLoading]);

  const load = useCallback(async () => {
    const capturedFeed = feed;
    const capturedScope = sessionCacheScope;
    const history = historyOf(capturedFeed);
    const seq = ++history.readSeq;
    const startedAt = history.clock;
    try {
      const read = await readReminders(capturedFeed);
      if (!mounted.current || prevFeed.current !== capturedFeed || capturedScope !== getActiveSessionCacheScope() || seq !== historyOf(capturedFeed).readSeq) return;
      listWorked(capturedFeed, REMINDERS_PATH);
      const { deletedAt } = historyOf(capturedFeed);
      const current = read.filter((item) => (deletedAt.get(item.id) ?? 0) <= startedAt);
      setReminders(current);
      setLoadError(null);
    } catch (error: unknown) {
      if (!mounted.current || prevFeed.current !== capturedFeed || capturedScope !== getActiveSessionCacheScope() || seq !== historyOf(capturedFeed).readSeq) return;
      if (isAccessLostError(error)) setReminders([]);
      setLoadError(error ?? true);
    } finally {
      if (mounted.current && prevFeed.current === capturedFeed && capturedScope === getActiveSessionCacheScope() && seq === historyOf(capturedFeed).readSeq) {
        updateLoading(false);
      }
    }
  }, [feed, sessionCacheScope, updateLoading]);

  // Refresh on mount and whenever entering All or Snoozed (including browser Back/Forward).
  useEffect(() => { void load(); }, [load, tab]);

  // Refresh on return to the page or when the connection comes back.
  useEffect(() => {
    let lastVisibleRefresh = -Infinity;
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      lastVisibleRefresh = Date.now();
      void load();
    };
    const onFocus = () => {
      if (document.visibilityState === 'hidden') return;
      if (Date.now() - lastVisibleRefresh < 250) return;
      void load();
    };
    const onOnline = () => { void load(); };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onFocus);
    window.addEventListener('online', onOnline);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('online', onOnline);
    };
  }, [load]);

  const setTab = useCallback((next: RemindersTab) => {
    if (next === tab) return;
    const nextParams = new URLSearchParams(searchString);
    if (next === 'all') nextParams.delete('tab');
    else nextParams.set('tab', next);
    const query = nextParams.toString();
    router.push(query ? `${pathname}?${query}` : pathname, { scroll: false });
  }, [pathname, router, searchString, tab]);

  const moveTab = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const tabs = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')];
    const at = tabs.indexOf(event.target as HTMLElement);
    if (at < 0) return;
    const keys: Record<string, number | undefined> = {
      ArrowRight: (at + 1) % tabs.length,
      ArrowLeft: (at - 1 + tabs.length) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    };
    const next = keys[event.key];
    if (next === undefined) return;
    event.preventDefault();
    tabs[next]?.focus({ preventScroll: true });
    const target = TABS[next];
    if (target && target.id !== tab) setTab(target.id);
  };

  const handleDelete = async (id: string) => {
    const capturedFeed = feed;
    const capturedScope = sessionCacheScope;
    let response: Response | null = null;
    try {
      response = await api.delete(`/api/reminders/${id}`);
    } catch {
      response = null;
    }
    if (!response?.ok) {
      if (response && await isPausedRefusal(response)) {
        throw new DeleteRefused(PAUSED_WRITE_MESSAGE);
      }
      const accessError = response ? new LoadError(response.status, 'Reminders access lost') : null;
      if (accessError && isAccessLostError(accessError)) {
        recordAccessLost(capturedFeed, capturedScope, accessError);
        throw new DeleteRefused('You no longer have access to these reminders.');
      }
      if (capturedScope !== getActiveSessionCacheScope()) throw new DeleteUnknown();
      // Its answer may have been lost on the way: the list knows whether it is still there. Only this one is judged by it;
      // another may have been deleted since it was asked for.
      const history = historyOf(capturedFeed);
      const startedAt = history.clock;
      const recoverySeq = ++history.readSeq;
      const now = await readReminders(capturedFeed).catch((error: unknown) => {
        if (capturedScope === getActiveSessionCacheScope() && recoverySeq === historyOf(capturedFeed).readSeq) {
          if (isAccessLostError(error)) recordAccessLost(capturedFeed, capturedScope, error);
          else recordReadFailed(capturedFeed, capturedScope, error);
        }
        throw new DeleteUnknown();
      });
      if (capturedScope !== getActiveSessionCacheScope() || recoverySeq !== historyOf(capturedFeed).readSeq) {
        throw new DeleteUnknown();
      }
      listWorked(capturedFeed, REMINDERS_PATH);
      const { deletedAt } = historyOf(capturedFeed);
      const current = now.filter((item) => (deletedAt.get(item.id) ?? 0) <= startedAt);
      recordReplaced(capturedFeed, capturedScope, current);
      if (now.some((r) => r.id === id)) throw new Error('Reminder was not deleted');
    }
    recordDeleted(capturedFeed, capturedScope, id);
  };

  const visibleReminders = tab === 'snoozed'
    ? reminders.filter((r) => reminderSourceMessageId(r.source_message_id) !== null)
    : reminders;

  const { remember } = useNotificationPlace(boxRef, !loading && !loadError);
  const keepFocus = useRowFocus(boxRef, `#${TITLE_ID}`);

  const now = new Date();
  const groups = [
    { title: 'Upcoming', items: visibleReminders.filter((r) => new Date(r.remind_at) > now) },
    { title: 'Past', items: visibleReminders.filter((r) => !(new Date(r.remind_at) > now)) },
  ].filter((group) => group.items.length > 0);
  const empty = EMPTY[tab];

  return (
    <div
      ref={boxRef}
      onClickCapture={(event) => {
        remember(event);
        keepFocus(event);
      }}
      className="h-full min-h-0 overflow-y-auto overflow-x-hidden"
    >
      <div className="mx-auto max-w-[760px] pb-6 pt-1 md:pt-6">
        <div id={TITLE_ID} tabIndex={-1} className="outline-none">
          <PageHeader
            title="Reminders"
            tabs={(
              <div className="border-b border-[var(--ghost-border)]">
                <div
                  role="tablist"
                  aria-label="Reminder lists"
                  onKeyDown={moveTab}
                  className="grid w-full grid-cols-2 min-[728px]:inline-flex min-[728px]:w-auto min-[728px]:gap-5"
                >
                  {TABS.map((item) => {
                    const selected = item.id === tab;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="tab"
                        id={tabId(item.id)}
                        aria-selected={selected}
                        aria-controls={selected ? LIST_ID : undefined}
                        tabIndex={selected ? 0 : -1}
                        onClick={() => setTab(item.id)}
                        className={`inline-flex min-h-11 items-center justify-center rounded-t-[var(--radius-sm)] px-3 py-2 text-[14px] leading-5 transition-colors hover:text-[var(--on-surface)] min-[728px]:min-h-9 min-[728px]:px-1 pointer-coarse:min-h-11 ${selected ? 'font-semibold underline decoration-2 underline-offset-[8px]' : 'font-medium'}`}
                        style={selected ? { color: 'var(--on-surface)', textDecorationColor: 'var(--primary)' } : { color: 'var(--on-surface-variant)' }}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          />
        </div>
        <div id={LIST_ID} role="tabpanel" aria-labelledby={tabId(tab)} className="grid min-w-0 gap-6 px-4">
          {loading ? (
            <p role="status" className="py-10 text-center text-[13px]" style={{ color: 'var(--outline)' }}>Loading…</p>
          ) : isAccessLostError(loadError) ? (
            <Callout tone="error">{"You don't have access to these reminders."}</Callout>
          ) : loadError ? (
            <Callout tone="error" action={(
              <button type="button" data-row-action="again" className="deft-btn deft-btn-secondary deft-btn-sm" onClick={() => { void load(); }}>Try again</button>
            )}>
              {loadErrorMessage(loadError)}
            </Callout>
          ) : visibleReminders.length === 0 ? (
            <EmptyState
              icon={<Clock size={20} strokeWidth={1.6} aria-hidden="true" />}
              title={empty.title}
              description={empty.description}
            />
          ) : groups.map((group) => (
            <section key={group.title} className="min-w-0">
              <h2 className="deft-section-title mb-2" style={{ color: 'var(--on-surface)' }}>{group.title}</h2>
              <div className="grid min-w-0 gap-2">
                {group.items.map((r) => <ReminderCard key={r.id} reminder={r} onDelete={handleDelete} />)}
              </div>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}

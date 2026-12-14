'use client';

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent as PressEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import { Bell, ChevronRight } from 'lucide-react';
import { AgentActionCard, type AgentAction } from '@/components/agent-action-card';
import { AttentionRow, RowActionHelp, RowActionHelpButton, rowActionsOf } from '@/components/attention-row';
import { Callout } from '@/components/controls/callout';
import { useAttention } from '@/hooks/use-attention';
import { useRowFocus } from '@/hooks/use-notification-place';
import { actionFromApproval } from '@/lib/approval-action';
import { useRetainedApprovalFailures } from '@/hooks/use-retained-approval-failures';
import { api } from '@/lib/api';

const HELP_ID = 'bell-row-help';
const ALL_ID = 'bell-open-notifications';

/**
 * Opens over the page, beside the side menu (which clips what is inside it, so the panel hangs on the body). On a phone
 * it is a sheet at the bottom. The keyboard goes into it and, on Escape, back to the bell.
 */
export function NotificationPanel({ onClose, anchorRef }: { onClose: () => void; anchorRef: RefObject<HTMLElement | null> }) {
  const ref = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState({ left: 0, top: 0 });
  useLayoutEffect(() => {
    const measure = () => {
      const anchor = anchorRef.current;
      // The bell this hangs on is gone: the window crossed the phone's width.
      if (!anchor?.getClientRects().length) return onClose();
      const bell = anchor.getBoundingClientRect();
      const menu = anchor.closest('aside')?.getBoundingClientRect();
      setPlace({ left: (menu ?? bell).right + 8, top: Math.max(bell.top, 12) });
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [anchorRef, onClose]);
  useEffect(() => { ref.current?.focus({ preventScroll: true }); }, []);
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
  } = useAttention({ lane: 'needs_you', state: 'open', limit: 12 });

  useEffect(() => {
    const handlePointer = (event: MouseEvent) => {
      const target = event.target as Node;
      // The bell closes it itself.
      if (ref.current && !ref.current.contains(target) && !anchorRef.current?.contains(target)) onClose();
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (ref.current?.contains(document.activeElement)) anchorRef.current?.focus();
        onClose();
      }
      if (event.key !== 'Tab' || !ref.current?.contains(document.activeElement)) return;
      const stops = Array.from(ref.current.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex="0"]'))
        .filter((element) => element.getClientRects().length > 0);
      const [first, last] = [stops[0], stops.at(-1)];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === ref.current)) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener('mousedown', handlePointer);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handlePointer);
      document.removeEventListener('keydown', handleKey);
    };
  }, [onClose, anchorRef]);

  const { retain, retainedFor } = useRetainedApprovalFailures();
  const failedApprovals = retainedFor('needs_you', items.flatMap((item) => (item.approval ? [item.approval] : [])));

  const [helpOpen, setHelpOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const rowActions = isLoading || error ? [] : rowActionsOf(items, false);
  const keepFocus = useRowFocus(ref, `#${ALL_ID}`);
  /** A row button that failed says so; the row is then still there to press again. */
  const run = (change: Promise<unknown>) => {
    setNotice(null);
    change.catch(() => setNotice('That did not go through. Try again.'));
  };
  /** A link opens its page here, and the panel would lie over it. A link opened in a new tab leaves the panel open. */
  const pressed = (event: PressEvent<HTMLElement>) => {
    keepFocus(event);
    if ((event.target as Element).closest('a[href]') && !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) onClose();
  };

  const mutateApproval = async (card: AgentAction, action: 'approve' | 'reject') => {
    const response = await api.post(`/api/agent/actions/${card.id}/${action}`, {});
    if (!response.ok) {
      const body = await response.json().catch(() => null) as { error?: string } | null;
      throw new Error(body?.error ?? `${action} failed`);
    }
    const result = await response.json().catch(() => ({ status: action === 'approve' ? 'approved' : 'rejected' }));
    // Its receipt, or the reason it failed, stays on screen after the refresh drops it.
    if (action === 'approve') retain('needs_you', card, result);
    await refresh();
    return result;
  };

  return createPortal(
    <div
      ref={ref}
      role="dialog"
      tabIndex={-1}
      aria-label="Notifications"
      onClick={pressed}
      className="fixed bottom-0 left-0 right-0 z-[9999] flex max-h-[70vh] flex-col overflow-hidden rounded-t-2xl outline-none md:bottom-auto md:left-[var(--panel-left)] md:right-auto md:top-[var(--panel-top)] md:max-h-[min(540px,calc(100dvh-var(--panel-top)-12px))] md:w-[min(400px,calc(100vw-var(--panel-left)-12px))] md:rounded-2xl"
      style={{ '--panel-left': `${place.left}px`, '--panel-top': `${place.top}px`, background: 'var(--surface-container)', border: '1px solid var(--ghost-border)', boxShadow: 'var(--shadow-pop)', paddingBottom: 'env(safe-area-inset-bottom)' } as CSSProperties}
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b px-4 py-2.5" style={{ borderColor: 'var(--ghost-border)' }}>
        <div className="min-w-0">
          <p className="deft-section-title" style={{ color: 'var(--on-surface)' }}>Notifications</p>
          <p className="text-[12px] leading-4" style={{ color: 'var(--on-surface-variant)' }}>
            {isLoading ? 'Loading…' : error ? 'Could not load the count' : `Needs you: ${counts.needs_you.count} open`}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {rowActions.length > 0 && <RowActionHelpButton id={HELP_ID} open={helpOpen} onToggle={() => setHelpOpen((open) => !open)} />}
          <button type="button" onClick={() => run(markAllSeen('needs_you'))} disabled={counts.needs_you.unseen === 0} className="deft-btn deft-btn-secondary deft-btn-sm">
            Mark seen
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3">
        {helpOpen && rowActions.length > 0 && <div className="pt-3"><RowActionHelp id={HELP_ID} actions={rowActions} /></div>}
        {notice && <div className="pt-3"><Callout tone="error" urgent onClose={() => setNotice(null)}>{notice}</Callout></div>}
        {isLoading ? (
          <p role="status" className="py-10 text-center text-[13px]" style={{ color: 'var(--outline)' }}>Loading…</p>
        ) : error && items.length === 0 ? (
          <div className="py-3">
            <Callout tone="error" action={<button type="button" className="deft-btn deft-btn-secondary deft-btn-sm" onClick={() => { void refresh(); }}>Try again</button>}>
              Could not load your notifications.
            </Callout>
          </div>
        ) : items.length === 0 && failedApprovals.length === 0 ? (
          <div className="flex flex-col items-center gap-2 py-12" style={{ color: 'var(--on-surface-variant)' }}>
            <Bell size={20} strokeWidth={1.6} aria-hidden="true" />
            <span className="text-[13px]">Nothing is waiting on you.</span>
          </div>
        ) : <>{failedApprovals.map((action) => (
          <div key={action.id} className="py-2">
            <AgentActionCard action={action} variant="compact" onApprove={() => undefined} onReject={() => undefined} />
          </div>
        ))}{items.map((item) => {
          if (item.kind === 'approval' && item.approval) {
            const action: AgentAction = actionFromApproval(item);
            return (
              <div key={item.id} data-notification={item.id} className="py-2">
                <AgentActionCard
                  action={action}
                  variant="compact"
                  onApprove={() => mutateApproval(action, 'approve')}
                  onReject={() => mutateApproval(action, 'reject')}
                />
              </div>
            );
          }
          return (
            <AttentionRow
              key={item.id}
              item={item}
              onSeen={() => { void markSeen(item.id).catch(() => undefined); }}
              onAcknowledge={() => run(acknowledge(item.id))}
              onResolve={() => run(resolve(item.id))}
              onSnooze={() => run(snooze(item.id, new Date(Date.now() + 60 * 60 * 1000)))}
            />
          );
        })}</>}
      </div>

      <Link id={ALL_ID} href="/inbox" className="flex min-h-11 shrink-0 items-center justify-center gap-1 border-t px-4 py-2 text-[13px] font-medium" style={{ borderColor: 'var(--ghost-border)', color: 'var(--primary)' }}>
        Open Notifications <ChevronRight size={14} aria-hidden="true" />
      </Link>
    </div>,
    document.body,
  );
}

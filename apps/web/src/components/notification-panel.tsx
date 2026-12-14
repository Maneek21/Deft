'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import { Bell, ChevronRight } from 'lucide-react';
import { AgentActionCard, type AgentAction } from '@/components/agent-action-card';
import { AttentionRow } from '@/components/attention-row';
import { openedBy, OverlayParentContext, useOverlayDismiss } from '@/components/overlay-primitives';
import { useAttention } from '@/hooks/use-attention';
import { actionFromApproval } from '@/lib/approval-action';
import { useRetainedApprovalFailures } from '@/hooks/use-retained-approval-failures';
import { focusStops, useKeepFocusIn } from '@/hooks/use-keep-focus-in';
import { SEARCH_OPENED_EVENT } from '@/lib/global-shortcuts';
import { api } from '@/lib/api';

/**
 * Opens over the page, beside the side menu (which clips what is inside it, so the panel hangs on the body). On a phone
 * it is a sheet at the bottom. The keyboard goes into it, stays in it, and on Escape goes back to the bell. A window
 * opened from one of its cards lies over it, and takes the presses and Escape until it closes.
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
    // Opened while the menu was still folding or opening: its edge is only now where it stays.
    const aside = anchorRef.current?.closest('aside');
    aside?.addEventListener('transitionend', measure);
    return () => {
      window.removeEventListener('resize', measure);
      aside?.removeEventListener('transitionend', measure);
    };
  }, [anchorRef, onClose]);

  const dismiss = useCallback(() => {
    // The press or the key was for a window above the list.
    if (document.querySelector('[aria-modal="true"]')) return;
    const active = document.activeElement;
    if (!active || active === document.body || ref.current?.contains(active)) anchorRef.current?.focus();
    onClose();
  }, [anchorRef, onClose]);
  // Escape is heard below, so that one a menu, a field or a window in the list has already used does not close it too.
  const layer = useOverlayDismiss({ open: true, onClose: dismiss, refs: [ref, anchorRef], closeOnEscape: false });

  useEffect(() => {
    const list = ref.current;
    if (!list) return;
    list.focus({ preventScroll: true });
    // A window opened from a card that has gone by the time it closes: the keyboard comes back to the list.
    openedBy.set(list, () => list);
  }, []);
  useKeepFocusIn(ref);
  const {
    items,
    counts,
    isLoading,
    refresh,
    markSeen,
    acknowledge,
    resolve,
    snooze,
    markAllSeen,
  } = useAttention({ lane: 'needs_you', state: 'open', limit: 12 });

  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        dismiss();
        return;
      }
      const list = ref.current;
      const active = document.activeElement;
      if (event.key !== 'Tab' || !list || document.querySelector('[aria-modal="true"]')) return;
      const lost = !active || active === document.body;
      if (!lost && !list.contains(active)) return;
      const stops = focusStops(list);
      const [first, last] = [stops[0], stops.at(-1)];
      if (event.shiftKey && (lost || active === first || active === list)) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && (lost || active === last)) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener('keydown', handleKey);
    // Search takes the keyboard with it, so the bell does not get it back.
    document.addEventListener(SEARCH_OPENED_EVENT, onClose);
    return () => {
      document.removeEventListener('keydown', handleKey);
      document.removeEventListener(SEARCH_OPENED_EVENT, onClose);
    };
  }, [dismiss, onClose]);

  const { retain, retainedFor } = useRetainedApprovalFailures();
  const failedApprovals = retainedFor('needs_you', items.flatMap((item) => (item.approval ? [item.approval] : [])));

  const mutateApproval = async (card: AgentAction, action: 'approve' | 'reject') => {
    const response = await api.post(`/api/agent/actions/${card.id}/${action}`, {});
    if (!response.ok) {
      const body = await response.json().catch(() => null) as { error?: string } | null;
      throw new Error(body?.error ?? `${action} failed`);
    }
    const result = await response.json().catch(() => ({ status: action === 'approve' ? 'approved' : 'rejected' }));
    // A failed approval stays on screen with its reason after the refresh drops it.
    if (action === 'approve') retain('needs_you', card, result);
    await refresh();
    return result;
  };

  return createPortal(
    <OverlayParentContext.Provider value={layer}>
    <div
      ref={ref}
      role="dialog"
      data-overlay=""
      tabIndex={-1}
      aria-label="Needs your attention"
      className="deft-menu-surface fixed bottom-0 left-0 right-0 z-[85] flex max-h-[70vh] flex-col overflow-hidden outline-none max-md:rounded-b-none max-md:rounded-t-2xl md:bottom-auto md:left-[var(--panel-left)] md:right-auto md:top-[var(--panel-top)] md:max-h-[min(540px,calc(100dvh-var(--panel-top)-12px))] md:w-[min(380px,calc(100vw-var(--panel-left)-12px))]"
      style={{ '--panel-left': `${place.left}px`, '--panel-top': `${place.top}px`, paddingBottom: 'env(safe-area-inset-bottom)' } as CSSProperties}
    >
      <div className="flex shrink-0 items-center justify-between border-b px-4 py-3" style={{ borderColor: 'var(--border)' }}>
        <div>
          <p className="text-[13px] font-semibold" style={{ color: 'var(--foreground)' }}>Needs you</p>
          <p className="text-[11px]" style={{ color: 'var(--muted)' }}>{counts.needs_you.count} open</p>
        </div>
        <button type="button" onClick={() => void markAllSeen('needs_you')} disabled={counts.needs_you.unseen === 0} className="deft-pill min-h-[30px] disabled:opacity-45">
          Mark seen
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-3">
        {isLoading ? (
          <p className="py-10 text-center text-[12px]" style={{ color: 'var(--muted)' }}>Loading...</p>
        ) : items.length === 0 && failedApprovals.length === 0 ? (
          <div className="flex flex-col items-center gap-2 py-12" style={{ color: 'var(--muted)' }}>
            <Bell size={22} strokeWidth={1.5} />
            <span className="text-[13px]">Nothing is waiting on you.</span>
          </div>
        ) : <>{failedApprovals.map((action) => (
          <div key={action.id} data-approval="" className="py-2">
            <AgentActionCard action={action} variant="compact" onApprove={() => undefined} onReject={() => undefined} />
          </div>
        ))}{items.map((item) => {
          if (item.kind === 'approval' && item.approval) {
            const action: AgentAction = actionFromApproval(item);
            return (
              <div key={item.id} data-approval="" className="py-2">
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
              onSeen={() => { void markSeen(item.id); }}
              onAcknowledge={() => { void acknowledge(item.id); }}
              onResolve={() => { void resolve(item.id); }}
              onSnooze={() => { void snooze(item.id, new Date(Date.now() + 60 * 60 * 1000)); }}
            />
          );
        })}</>}
      </div>

      <Link href="/inbox" onClick={onClose} className="flex shrink-0 items-center justify-center gap-1 border-t px-4 py-2.5 text-[12px] font-medium" style={{ borderColor: 'var(--border)', color: 'var(--accent)' }}>
        Open Inbox <ChevronRight size={13} />
      </Link>
    </div>
    </OverlayParentContext.Provider>,
    document.body,
  );
}

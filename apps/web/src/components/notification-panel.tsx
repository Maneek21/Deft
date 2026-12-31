'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent as PressEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import { Bell, ChevronRight } from 'lucide-react';
import { AgentActionCard, type AgentAction } from '@/components/agent-action-card';
import { AttentionRow, RowActionHelp, RowActionHelpButton, rowActionsOf } from '@/components/attention-row';
import { Callout } from '@/components/controls/callout';
import { openedBy, OverlayParentContext, useOverlayDismiss } from '@/components/overlay-primitives';
import { eventRowParts } from '@/components/calendar/event-reply';
import { useAttention } from '@/hooks/use-attention';
import { showReceipt, useBellRowFocus } from '@/hooks/use-notification-place';
import { actionFromApproval } from '@/lib/approval-action';
import { useRetainedApprovalFailures } from '@/hooks/use-retained-approval-failures';
import { focusStops, useKeepFocusIn, windowOpen } from '@/hooks/use-keep-focus-in';
import { SEARCH_OPENED_EVENT } from '@/lib/global-shortcuts';
import { isNoAccess, isPausedLoadError } from '@/lib/load-error';
import { PAUSED_PANEL_MESSAGE } from '@/lib/paused-notice';
import { approvalRowId, inListOrder } from '@/lib/notification-order';

const HELP_ID = 'bell-row-help';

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
    if (windowOpen()) return;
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
  const rowPressed = useBellRowFocus(ref);
  const {
    items,
    counts,
    error,
    isLoading: reading,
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
      if (event.key !== 'Tab' || !list || windowOpen()) return;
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

  const { decide, retainedFor } = useRetainedApprovalFailures();
  const failedApprovals = retainedFor('needs_you', items.flatMap((item) => (item.approval ? [item.approval] : [])));

  const [helpOpen, setHelpOpen] = useState(false);
  const [notSeen, setNotSeen] = useState(false);
  const noAccess = isNoAccess(error);
  const paused = isPausedLoadError(error);
  // Once a first read has failed that stays on screen, with its Try again, while it is read again.
  const isLoading = reading && !error;
  if (notSeen && !error && !isLoading && counts.needs_you.unseen === 0) setNotSeen(false);
  const entries = inListOrder(items, failedApprovals.map((action) => ({ id: approvalRowId(action.id), at: action.listed_at ?? action.created_at, itemId: action.listed_id, action })));
  const rowActions = isLoading || noAccess ? [] : rowActionsOf(items, false);
  const pressMarkSeen = () => {
    setNotSeen(false);
    markAllSeen('needs_you').catch(() => setNotSeen(true));
  };
  /** A link opens its page here, and the panel would lie over it. A link opened in a new tab leaves the panel open. */
  const pressed = (event: PressEvent<HTMLElement>) => {
    const link = (event.target as Element).closest<HTMLAnchorElement>('a[href]');
    if (link && !(link.target && link.target !== '_self') && !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) onClose();
  };

  // Its receipt, or the reason it failed, stays on screen after the refresh drops it.
  const mutateApproval = (card: AgentAction, action: 'approve' | 'reject', mark?: string) => decide('needs_you', card, action, refresh, mark);
  /** An approval, and what was decided of it here, in one place: the card turns into its receipt. */
  const approvalRow = (id: string, card: AgentAction) => (
    <div key={id} data-approval="" data-notification={id} className="py-2">
      <AgentActionCard
        action={card}
        variant="compact"
        onApprove={(mark) => mutateApproval(card, 'approve', mark)}
        onReject={() => mutateApproval(card, 'reject')}
        keepIn="needs_you"
      />
    </div>
  );

  return createPortal(
    <OverlayParentContext.Provider value={layer}>
    <div
      ref={ref}
      role="dialog"
      data-overlay=""
      tabIndex={-1}
      aria-label="Notifications"
      onClick={pressed}
      onClickCapture={rowPressed}
      onFocus={showReceipt}
      className="deft-menu-surface deft-motion-panel fixed bottom-0 left-0 right-0 z-[85] flex max-h-[70vh] flex-col overflow-hidden outline-none max-md:rounded-b-none max-md:rounded-t-2xl md:bottom-auto md:left-[var(--panel-left)] md:right-auto md:top-[var(--panel-top)] md:max-h-[min(540px,calc(100dvh-var(--panel-top)-12px))] md:w-[min(400px,calc(100vw-var(--panel-left)-12px))]"
      style={{ '--panel-left': `${place.left}px`, '--panel-top': `${place.top}px`, '--motion-origin': 'top left', paddingBottom: 'env(safe-area-inset-bottom)' } as CSSProperties}
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b px-4 py-2.5" style={{ borderColor: 'var(--ghost-border)' }}>
        <div className="min-w-0">
          <p className="deft-section-title" style={{ color: 'var(--on-surface)' }}>Notifications</p>
          <p className="text-[12px] leading-4" style={{ color: 'var(--on-surface-variant)' }}>
            {/* While the list says "Loading…" the line only keeps its height. */}
            {isLoading || noAccess || paused ? '\u00a0' : error ? 'Could not load the count' : `Needs you: ${counts.needs_you.count} open`}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button type="button" onClick={pressMarkSeen} disabled={noAccess || paused || counts.needs_you.unseen === 0} className="deft-btn deft-btn-secondary deft-btn-sm">
            Mark seen
          </button>
          {rowActions.length > 0 && <RowActionHelpButton id={HELP_ID} open={helpOpen} onToggle={() => setHelpOpen((open) => !open)} />}
        </div>
      </div>

      {/* Above the part that scrolls, beside the button it is about. */}
      {notSeen && !noAccess && !paused && <div className="shrink-0 px-3 pt-3"><Callout tone="error" urgent onClose={() => setNotSeen(false)}>These were not marked as seen. Try again.</Callout></div>}
      <div className="min-h-0 flex-1 overflow-y-auto px-3">
        {helpOpen && rowActions.length > 0 && <div className="pt-3"><RowActionHelp id={HELP_ID} actions={rowActions} /></div>}
        {/* Older rows stay under it: they are still the reader's, and may only be late. */}
        {error && !noAccess && (
          <div className="py-3">
            {paused ? (
              <Callout tone="info">{PAUSED_PANEL_MESSAGE}</Callout>
            ) : (
              <Callout tone="error" action={<button type="button" className="deft-btn deft-btn-secondary deft-btn-sm" onClick={() => { void refresh(); }}>Try again</button>}>
                Could not load your notifications.
              </Callout>
            )}
          </div>
        )}
        {isLoading ? (
          <p role="status" className="py-10 text-center text-[13px]" style={{ color: 'var(--outline)' }}>Loading…</p>
        ) : noAccess ? (
          <div className="py-3"><Callout tone="error">{"You don't have access to these notifications."}</Callout></div>
        ) : items.length === 0 && failedApprovals.length === 0 ? (error ? null :
          <div className="flex flex-col items-center gap-2 py-12" style={{ color: 'var(--on-surface-variant)' }}>
            <Bell size={20} strokeWidth={1.6} aria-hidden="true" />
            <span className="text-[13px]">Nothing is waiting on you.</span>
          </div>
        ) : entries.map(({ id, item, kept }) => {
          if (kept) return approvalRow(id, kept.action);
          if (item.kind === 'approval' && item.approval) {
            const action: AgentAction = actionFromApproval(item);
            return approvalRow(id, action);
          }
          return (
            <AttentionRow
              key={id}
              item={item}
              {...eventRowParts(item, () => { void refresh(); })}
              onSeen={() => markSeen(item.id)}
              onAcknowledge={() => acknowledge(item.id)}
              onResolve={() => resolve(item.id)}
              onSnooze={() => snooze(item.id, new Date(Date.now() + 60 * 60 * 1000))}
            />
          );
        })}
      </div>

      <Link href="/inbox" className="flex min-h-11 shrink-0 items-center justify-center gap-1 border-t px-4 py-2 text-[13px] font-medium" style={{ borderColor: 'var(--ghost-border)', color: 'var(--primary)' }}>
        Open Notifications <ChevronRight size={14} aria-hidden="true" />
      </Link>
    </div>
    </OverlayParentContext.Provider>,
    document.body,
  );
}

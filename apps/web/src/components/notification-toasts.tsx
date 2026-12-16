'use client';

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type FocusEvent } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import {
  NOTIFICATION_TOAST_MS,
  NOTIFICATION_TOAST_PHONE_BELOW,
  NOTIFICATION_TOAST_SUMMARY_ID,
  phoneNotificationToast,
  type NotificationToast,
  type NotificationToastStack,
} from '@/lib/notification-toast';
import { prefersReducedMotion } from '@/lib/motion';

/** How long a card takes to fade out once its time is up. */
const FADE_MS = 200;

/**
 * The in-app pop-ups for arriving notifications (169), rendered by the (app) layout inside the shell's bottom notice
 * column (components/bottom-notices.tsx), so they stack with its other notices instead of covering them.
 *
 * The region is on the page all the time, empty until something arrives, so a screen reader announces each new
 * card (politely). Each card opens its item, can be dismissed, and fades on its own after NOTIFICATION_TOAST_MS,
 * but not while the pointer is over it or keyboard focus is in it. Which notifications pop up, and the stack of
 * three with "+N more", are lib/notification-toast.ts.
 *
 * Below 640 px (a phone) the bottom of the screen is the open conversation's last message, an approval card's
 * Approve and Decline, and the message box: there, one card at a time stands under the bar at the top of the screen
 * instead, and two or more arrivals show as one "N new messages" card that opens the Inbox (phoneNotificationToast).
 */
export function NotificationToasts({
  stack, onOpen, onDismiss, onMore, onDismissAll,
}: {
  stack: NotificationToastStack;
  onOpen: (card: NotificationToast) => void;
  onDismiss: (id: string) => void;
  onMore: () => void;
  /** Closes every card: the phone's "N new messages" card stands for all of them. */
  onDismissAll?: () => void;
}) {
  const phone = useSyncExternalStore(subscribePhone, isPhone, () => false);
  if (phone) return <PhoneToast stack={stack} onOpen={onOpen} onDismiss={onDismiss} onMore={onMore} onDismissAll={onDismissAll} />;
  return (
    <div role="region" aria-label="Notifications" aria-live="polite" className="flex flex-shrink-0 flex-col gap-2 empty:absolute">
      {stack.cards.map((card) => (
        <ToastCard key={card.id} card={card} onOpen={onOpen} onDismiss={onDismiss} />
      ))}
      {stack.more > 0 && (
        <button
          type="button"
          onClick={onMore}
          className="deft-control pointer-events-auto min-h-[32px] self-end rounded-lg px-3 py-1.5 text-[12px] font-medium"
          style={{ background: 'var(--surface-container)', border: '1px solid var(--ghost-border)', boxShadow: 'var(--shadow-pop)', color: 'var(--foreground)' }}
        >
          +{stack.more} more
        </button>
      )}
    </div>
  );
}

const PHONE_QUERY = `(max-width: ${NOTIFICATION_TOAST_PHONE_BELOW - 0.02}px)`;
const isPhone = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(PHONE_QUERY).matches;
function subscribePhone(listener: () => void) {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  const query = window.matchMedia(PHONE_QUERY);
  query.addEventListener('change', listener);
  return () => query.removeEventListener('change', listener);
}

/** The gap under the bar at the top of the screen, or under the top edge where a page has no bar. */
const UNDER_BAR = 8;

/** Where the phone's card stands: just under the app's top bar (components/app-header.tsx), measured, not guessed. */
function useUnderTopBar(watch: unknown): number {
  const [top, setTop] = useState(56);
  useEffect(() => {
    const place = () => {
      const bars = [...document.querySelectorAll<HTMLElement>('[data-app-bar]')].map((bar) => bar.getBoundingClientRect()).filter((rect) => rect.height > 0);
      setTop(Math.round(Math.max(0, ...bars.map((rect) => rect.bottom)) + UNDER_BAR));
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [watch]);
  return top;
}

/** A phone's one card, under the top bar; the region stays on the page while empty, so an arrival is announced. */
function PhoneToast({
  stack, onOpen, onDismiss, onMore, onDismissAll,
}: {
  stack: NotificationToastStack;
  onOpen: (card: NotificationToast) => void;
  onDismiss: (id: string) => void;
  onMore: () => void;
  onDismissAll?: () => void;
}) {
  const card = phoneNotificationToast(stack);
  const summary = card?.id === NOTIFICATION_TOAST_SUMMARY_ID;
  const top = useUnderTopBar(card?.id);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useEffect(() => { setSlot(document.body); }, []);
  const dismissAll = useCallback(() => {
    if (onDismissAll) onDismissAll();
    else for (const one of stack.cards) onDismiss(one.id);
  }, [onDismissAll, onDismiss, stack.cards]);
  const open = useCallback((chosen: NotificationToast) => { if (chosen.id === NOTIFICATION_TOAST_SUMMARY_ID) onMore(); else onOpen(chosen); }, [onMore, onOpen]);
  const dismiss = useCallback((id: string) => { if (id === NOTIFICATION_TOAST_SUMMARY_ID) dismissAll(); else onDismiss(id); }, [dismissAll, onDismiss]);
  if (!slot) return null;
  return createPortal(
    <div
      role="region"
      aria-label="Notifications"
      aria-live="polite"
      data-notification-toasts-top=""
      className="pointer-events-none fixed left-4 right-4 z-[70] flex flex-col"
      style={{ top }}
    >
      {/* Keyed by the count, so each new arrival gives the card its full time again. */}
      {card && <ToastCard key={summary ? `${card.id}-${card.title}` : card.id} card={card} onOpen={open} onDismiss={dismiss} />}
    </div>,
    slot,
  );
}

function ToastCard({
  card, onOpen, onDismiss,
}: {
  card: NotificationToast;
  onOpen: (card: NotificationToast) => void;
  onDismiss: (id: string) => void;
}) {
  const [leaving, setLeaving] = useState(false);
  const remaining = useRef(NOTIFICATION_TOAST_MS);
  const startedAt = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const hovered = useRef(false);
  const focused = useRef(false);

  const stop = useCallback(() => {
    if (timer.current === undefined) return;
    clearTimeout(timer.current);
    timer.current = undefined;
    remaining.current = Math.max(0, remaining.current - (Date.now() - startedAt.current));
  }, []);
  const start = useCallback(() => {
    if (timer.current !== undefined || hovered.current || focused.current) return;
    startedAt.current = Date.now();
    timer.current = setTimeout(() => {
      timer.current = undefined;
      setLeaving(true);
    }, remaining.current);
  }, []);

  // Stopped, not just cleared, on cleanup: an effect run twice (React's StrictMode, or a remount) starts the
  // time again from where it was, instead of finding a stale timer and leaving the card up for good.
  useEffect(() => {
    start();
    return stop;
  }, [start, stop]);

  useEffect(() => {
    if (!leaving) return;
    // Under reduced motion it goes at once (motion 170).
    if (prefersReducedMotion()) { onDismiss(card.id); return; }
    const done = setTimeout(() => onDismiss(card.id), FADE_MS);
    return () => clearTimeout(done);
  }, [leaving, card.id, onDismiss]);

  const pause = () => { if (!leaving) stop(); };
  const resume = () => { if (!leaving) start(); };
  const onBlur = (event: FocusEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    focused.current = false;
    resume();
  };

  return (
    <div
      data-notification-toast
      onMouseEnter={() => { hovered.current = true; pause(); }}
      onMouseLeave={() => { hovered.current = false; resume(); }}
      onFocus={() => { focused.current = true; pause(); }}
      onBlur={onBlur}
      // Leaving (motion 170): nothing on it can be reached, by pointer or keyboard, while it fades.
      inert={leaving}
      className="deft-motion-rise pointer-events-auto flex items-start gap-1 rounded-xl p-2 motion-safe:transition-opacity motion-safe:duration-200 motion-safe:ease-[var(--ease-leave)]"
      style={{
        background: 'var(--surface-container)',
        border: '1px solid var(--ghost-border)',
        boxShadow: 'var(--shadow-pop)',
        color: 'var(--foreground)',
        opacity: leaving ? 0 : 1,
        pointerEvents: leaving ? 'none' : undefined,
      }}
    >
      <button type="button" onClick={() => onOpen(card)} className="min-w-0 flex-1 rounded-lg px-1.5 py-1 text-left">
        <span data-toast-title className="block truncate text-[13px] font-medium" style={{ color: 'var(--foreground)' }}>{card.title}</span>
        {card.body && (
          <span className="mt-0.5 line-clamp-2 block break-words text-[12px] leading-[1.4]" style={{ color: 'var(--muted)' }}>{card.body}</span>
        )}
      </button>
      <button
        type="button"
        aria-label="Dismiss notification"
        onClick={() => onDismiss(card.id)}
        className="deft-control flex h-8 w-8 shrink-0 items-center justify-center rounded-lg"
        style={{ color: 'var(--muted)' }}
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}

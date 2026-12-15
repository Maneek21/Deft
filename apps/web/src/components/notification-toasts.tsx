'use client';

import { useCallback, useEffect, useRef, useState, type FocusEvent } from 'react';
import { X } from 'lucide-react';
import { NOTIFICATION_TOAST_MS, type NotificationToast, type NotificationToastStack } from '@/lib/notification-toast';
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
 */
export function NotificationToasts({
  stack, onOpen, onDismiss, onMore,
}: {
  stack: NotificationToastStack;
  onOpen: (card: NotificationToast) => void;
  onDismiss: (id: string) => void;
  onMore: () => void;
}) {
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

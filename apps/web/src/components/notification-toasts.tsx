'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type FocusEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import {
  NOTIFICATION_TOAST_MS,
  NOTIFICATION_TOAST_PHONE_BELOW,
  NOTIFICATION_TOAST_SHORT_BELOW,
  NOTIFICATION_TOAST_SUMMARY_ID,
  phoneNotificationToast,
  type NotificationToast,
  type NotificationToastStack,
} from '@/lib/notification-toast';
import { prefersReducedMotion } from '@/lib/motion';

/** How long a card takes to fade out once its time is up. */
const FADE_MS = 200;

/**
 * The in-app pop-ups for arriving notifications (169). Each card opens its item, can be dismissed, and fades on its
 * own after NOTIFICATION_TOAST_MS, but not while the pointer is over it or keyboard focus is in it. Which
 * notifications pop up, and the stack of three with "+N more", are lib/notification-toast.ts. The region is on the
 * page all the time, empty until something arrives, so a screen reader announces each new card (politely).
 *
 * Where they stand: in an open conversation, at every width, the bottom of the screen is its last message, an
 * approval card's buttons and the message box, so the cards take their own room right under the conversation's header
 * (NoticeSlot) instead of lying over any of it. On other pages they stand in the shell's bottom notice column
 * (components/bottom-notices.tsx), stacked with its other notices, as the (app) layout renders them.
 *
 * Below 640 px wide, or under 500 px high (a phone, also on its side), there is one card at a time, and two or more
 * arrivals show as one "N new messages" card (or "N new notifications" when they are not all messages) that opens the
 * Inbox (phoneNotificationToast). While a phone's open call sheet is up, the card waits, its time not yet started.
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
  const { slot, held } = useRoomPlace();
  const card = phone && !held ? phoneNotificationToast(stack) : null;
  const summary = card?.id === NOTIFICATION_TOAST_SUMMARY_ID;
  // How far down the cards reach in a conversation, for the bottom notice column to stop under them
  // (components/bottom-notices.tsx).
  const region = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = region.current;
    const root = document.documentElement;
    if (!element || !slot) { root.style.removeProperty('--notice-top'); return; }
    const write = () => {
      const rect = element.getBoundingClientRect();
      if (rect.height > 0) root.style.setProperty('--notice-top', `${Math.ceil(rect.bottom)}px`);
      else root.style.removeProperty('--notice-top');
    };
    write();
    const sizes = typeof ResizeObserver === 'function' ? new ResizeObserver(write) : null;
    sizes?.observe(element);
    return () => { sizes?.disconnect(); root.style.removeProperty('--notice-top'); };
  }, [slot, phone]);
  const dismissAll = useCallback(() => {
    if (onDismissAll) onDismissAll();
    else for (const one of stack.cards) onDismiss(one.id);
  }, [onDismissAll, onDismiss, stack.cards]);
  const open = useCallback((chosen: NotificationToast) => { if (chosen.id === NOTIFICATION_TOAST_SUMMARY_ID) onMore(); else onOpen(chosen); }, [onMore, onOpen]);
  const dismiss = useCallback((id: string) => { if (id === NOTIFICATION_TOAST_SUMMARY_ID) dismissAll(); else onDismiss(id); }, [dismissAll, onDismiss]);
  const shown = phone ? Boolean(card) : stack.cards.length > 0 || stack.more > 0;

  const content = (
    <div
      ref={region}
      role="region"
      aria-label="Notifications"
      aria-live="polite"
      data-notification-toasts-top={slot ? '' : undefined}
      className={slot
        // In a conversation: under its header, as wide as a card is on a computer, at the right.
        ? `pointer-events-none flex flex-col gap-2 sm:ml-auto sm:w-full sm:max-w-[384px] ${shown ? 'px-3 py-2' : ''}`
        : 'flex flex-shrink-0 flex-col gap-2 empty:absolute'}
    >
      {phone
        // The summary stays the same card as more arrive: its count changes in place (one polite update per arrival),
        // focus on it stays, and each arrival gives it its full time again, unless the pointer or focus holds it.
        ? card && <ToastCard key={card.id} card={card} life={summary ? card.title : undefined} onOpen={open} onDismiss={dismiss} />
        : (
          <>
            {stack.cards.map((one) => (
              <ToastCard key={one.id} card={one} onOpen={onOpen} onDismiss={onDismiss} />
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
          </>
        )}
    </div>
  );
  return slot ? createPortal(content, slot) : content;
}

/** A phone: narrow, or short (a phone on its side). */
const PHONE_QUERY = `(max-width: ${NOTIFICATION_TOAST_PHONE_BELOW - 0.02}px), (max-height: ${NOTIFICATION_TOAST_SHORT_BELOW - 0.02}px)`;
const isPhone = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(PHONE_QUERY).matches;
function subscribePhone(listener: () => void) {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  const query = window.matchMedia(PHONE_QUERY);
  query.addEventListener('change', listener);
  return () => query.removeEventListener('change', listener);
}

/**
 * Where the cards go, looked at again whenever the page's elements change (at most once a frame) or the screen
 * changes size: the open conversation's room for them (NoticeSlot), if one is on screen, and whether a phone's open
 * call sheet is up (components/huddle-overlay.tsx). The sheet covers most of the screen, with its own header and
 * Minimize at the top, so a card waits until it closes.
 */
function useRoomPlace(): { slot: HTMLElement | null; held: boolean } {
  const [place, setPlace] = useState<{ slot: HTMLElement | null; held: boolean }>({ slot: null, held: false });
  useLayoutEffect(() => {
    const look = () => {
      const held = [...document.querySelectorAll('[data-huddle-view="sheet-phone"]')].some((sheet) => sheet.getBoundingClientRect().height > 0);
      const slot = roomSlot();
      setPlace((now) => (now.slot === slot && now.held === held ? now : { slot, held }));
    };
    look();
    let frame = 0;
    const soon = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; look(); }); };
    const changes = typeof MutationObserver === 'function' ? new MutationObserver(soon) : null;
    changes?.observe(document.body, { childList: true, subtree: true });
    window.addEventListener('resize', soon);
    return () => { changes?.disconnect(); window.removeEventListener('resize', soon); if (frame) cancelAnimationFrame(frame); };
  }, []);
  return place;
}

/** What floats over a conversation and is not part of the page under it: the notices and the call. */
const FLOATING = '#deft-bottom-notices, [data-notification-toasts-top], [data-huddle-view]';

/**
 * The conversation on screen's room for the cards (NoticeSlot): the last one whose conversation is not covered by
 * another (on a phone an open thread lies over its channel). The notices and the call floating over it do not count.
 */
function roomSlot(): HTMLElement | null {
  const slots = [...document.querySelectorAll<HTMLElement>('[data-notice-slot]')].filter((slot) => {
    const column = slot.parentElement;
    const rect = column?.getBoundingClientRect();
    if (!column || !rect || rect.width === 0 || rect.height === 0) return false;
    let hit: Element | null | undefined = document.elementsFromPoint(rect.left + rect.width / 2, Math.max(rect.top, 0) + 4).find((element) => !element.closest(FLOATING));
    // The conversation it is in: a thread can be drawn inside its channel's column, over it.
    while (hit && !hit.querySelector(':scope > [data-notice-slot]')) hit = hit.parentElement;
    return hit === column;
  });
  return slots[slots.length - 1] ?? null;
}

/**
 * A conversation's room for its notification cards, right under its header (space-chat.tsx, thread-panel.tsx). The
 * cards take their own room there instead of lying over anything: the messages give way to them, and the list scrolls
 * by as much as they move, so nothing on screen moves and no message, card or button is ever under a card. A
 * conversation too short to scroll that far is given the difference at its end for as long as it needs it.
 */
export function NoticeSlot({ listRef }: { listRef: RefObject<HTMLElement | null> }) {
  const slot = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = slot.current;
    if (!element || typeof ResizeObserver !== 'function') return;
    let height = element.getBoundingClientRect().height;
    // The list is read when it is needed: a conversation shows it only once its messages have loaded.
    let list: HTMLElement | null = null;
    let extra = 0;
    let base = 0;
    // Where the messages and the list's box stood on screen when last settled. Measured, not counted: when the cards
    // get smaller the browser may already have moved the list, and said so, before this hears of it.
    let contentAt = 0;
    let boxAt = 0;
    const content = (into: HTMLElement) => (into.firstElementChild ?? into).getBoundingClientRect().top;
    const record = () => { if (list) { boxAt = list.getBoundingClientRect().top; contentAt = content(list); } };
    // Room at the end, only as much as scrolling to `at` needs: none once the list is long enough by itself.
    const room = (into: HTMLElement, at: number) => {
      const top = into.getBoundingClientRect().top;
      const end = Math.max(0, ...[...into.children].map((child) => child.getBoundingClientRect().bottom - top)) + into.scrollTop;
      const need = Math.max(0, Math.ceil(at + into.clientHeight - end - base));
      if (need === extra) return;
      extra = need;
      into.style.paddingBottom = extra ? `${base + extra}px` : '';
    };
    const sizes = new ResizeObserver(() => {
      const now = element.getBoundingClientRect().height;
      const change = now - height;
      height = now;
      const into = meet();
      if (!into) return;
      // The list changed size for its own reasons: that is where things stand now.
      if (!change) { record(); return; }
      const want = Math.max(0, into.scrollTop + content(into) - contentAt);
      room(into, want);
      into.scrollTop = want;
      record();
    });
    const meet = () => {
      const now = listRef.current;
      if (now === list) return list;
      if (list) { list.style.paddingBottom = ''; sizes.unobserve(list); }
      list = now;
      extra = 0;
      base = list ? parseFloat(getComputedStyle(list).paddingBottom) || 0 : 0;
      if (list) sizes.observe(list);
      record();
      return list;
    };
    // A scroll of the person's own (the list's box where it was): where they are now, and less room once not needed.
    const onScroll = (event: Event) => {
      const target = listRef.current;
      if (!target || event.target !== target) return;
      meet();
      if (Math.abs(target.getBoundingClientRect().top - boxAt) > 0.5) return;
      if (extra) room(target, target.scrollTop);
      contentAt = content(target);
    };
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    sizes.observe(element);
    meet();
    return () => {
      sizes.disconnect();
      document.removeEventListener('scroll', onScroll, { capture: true });
      if (list) list.style.paddingBottom = '';
    };
  }, [listRef]);
  return <div ref={slot} data-notice-slot="" className="flex-shrink-0" />;
}

function ToastCard({
  card, life, onOpen, onDismiss,
}: {
  card: NotificationToast;
  /** When this changes, the card's time starts again from the full NOTIFICATION_TOAST_MS (a new arrival). */
  life?: string;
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

  // A new arrival on the same card: its full time again, still held while the pointer or focus is on it.
  const lived = useRef(life);
  useEffect(() => {
    if (lived.current === life) return;
    lived.current = life;
    stop();
    remaining.current = NOTIFICATION_TOAST_MS;
    setLeaving(false);
    start();
  }, [life, start, stop]);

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
      <button type="button" onClick={() => onOpen(card)} className="flex min-w-0 flex-1 flex-col justify-center rounded-lg px-1.5 py-1 text-left max-sm:min-h-11 pointer-coarse:min-h-11">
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

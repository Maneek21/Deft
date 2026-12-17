'use client';

import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { KeepDarkNote } from '@/components/keep-dark-note';
import { BOTTOM_EDGE_ID, COLUMN_BOTTOM, useNoticeColumn } from '@/lib/bottom-dock';

const BOTTOM_NOTICES_ID = 'deft-bottom-notices';
const COLUMN = 'fixed left-4 right-4 sm:left-auto sm:w-[360px]';
/** How far the notices' shadow (--shadow-pop) reaches around them; on the right the screen ends first. */
const ROOM = { top: 20, right: 16, bottom: 40, left: 30 };
/** The gap below the column: nothing but shadow goes past it. */
const GAP = 8;

/**
 * One fixed column at the bottom of the app shell for everything that pops up:
 * alerts, huddle invitations, errors, the iPhone install hint, the dashboard's
 * AI notice. They stack in it instead of covering each other, and, being fixed,
 * never move the page (164 S2). It stands above the open message box, the call
 * strip and the phone keyboard (lib/bottom-dock.ts), and scrolls when they leave
 * it too little room. The column grows upward: what the layout renders first
 * stays at the bottom, and a notice that arrives later (BottomNotice) is placed
 * above it, so nothing already on screen moves. Rendered once by the (app) layout.
 */
export function BottomNotices({ children }: { children?: ReactNode }) {
  const column = useRef<HTMLDivElement>(null);
  useNoticeColumn(column);
  useArrivals(column);
  return (
    <>
      {/* The bottom edge and the column's sides, for lib/bottom-dock.ts to measure from. */}
      <div id={BOTTOM_EDGE_ID} aria-hidden="true" className={`${COLUMN} bottom-0 h-0 pointer-events-none`} />
      <div
        ref={column}
        id={BOTTOM_NOTICES_ID}
        className={`${COLUMN} box-content`}
        // Scrolled, a notice would show in the room below, over the message box or the call: that is cut off then.
        onScroll={({ currentTarget }) => { currentTarget.style.clipPath = currentTarget.scrollTop < 0 ? `inset(0 0 ${ROOM.bottom - GAP}px 0)` : ''; }}
        style={{
          // The padding leaves room for the notices' shadows; the margin takes it back.
          padding: `${ROOM.top}px ${ROOM.right}px ${ROOM.bottom}px ${ROOM.left}px`,
          margin: `-${ROOM.top}px -${ROOM.right}px -${ROOM.bottom}px -${ROOM.left}px`,
          position: 'fixed',
          zIndex: 70,
          bottom: COLUMN_BOTTOM,
          // Up to the keyboard's ceiling, or to the notification cards under an open conversation's header (--notice-top),
          // whichever is lower.
          maxHeight: `calc(100dvh - ${COLUMN_BOTTOM} - max(var(--dock-ceiling, 0px), var(--notice-top, 0px)) - ${ROOM.top}px)`,
          overflowX: 'hidden',
          overflowY: 'auto',
          overscrollBehavior: 'contain',
          // useArrivals keeps the place; the browser must not do it as well.
          overflowAnchor: 'none',
          display: 'flex',
          flexDirection: 'column-reverse',
          gap: 8,
          pointerEvents: 'none',
        }}
      >
        {children}
        {/* Asked once, of whoever's screen changed with the new default. */}
        <KeepDarkNote />
      </div>
    </>
  );
}

/**
 * With too little room for all of them, a notice that has just arrived is brought into view. One that somebody is
 * using (the pointer is on it, or the keyboard) stays where it is, and the new one is shown when they are done.
 * An invitation (`data-notice-first`) goes before all others, for as long as it is there.
 */
function useArrivals(column: RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    const element = column.current;
    if (!element) return;
    let waiting: Element | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let held: { on: Element; up: number } | null = null;
    const up = (on: Element) => element.getBoundingClientRect().bottom - on.getBoundingClientRect().top;
    const used = () => (element.contains(document.activeElement) ? document.activeElement
      // After a tap a phone keeps "hover" where the finger was.
      : window.matchMedia('(hover: hover)').matches ? [...element.querySelectorAll(':hover')].pop() ?? null : null);
    const hold = () => { const on = used(); held = on && { on, up: up(on) }; };
    const reveal = () => {
      hold();
      if (!waiting?.isConnected) waiting = null;
      // Looked for by itself: what arrived after it may have gone again while somebody was on another notice.
      const next = element.querySelector('[data-notice-first]') ?? waiting;
      if (held || !next) return;
      const card = next.getBoundingClientRect();
      const view = element.getBoundingClientRect();
      element.scrollTop += Math.max(Math.min(0, card.top - view.top - ROOM.top), card.bottom - view.bottom + ROOM.bottom);
      // What an invitation went before is shown after it.
      if (next === waiting) waiting = null;
    };
    const arrivals = new MutationObserver((records) => {
      // A notice stands in the column itself or in one of its lists; what changes inside a notice is not an arrival.
      const added = records.filter(({ target }) => target === element || (target.parentNode === element && (target as Element).getAttribute('role') === 'region'))
        .flatMap((record) => [...record.addedNodes]).filter((node): node is Element => node instanceof Element && node.tagName !== 'BUTTON');
      waiting = added.pop() ?? waiting;
      if (held?.on.isConnected && held.on === used()) element.scrollTop -= up(held.on) - held.up;
      reveal();
    });
    arrivals.observe(element, { childList: true, subtree: true });
    // A moment later: focus is then where it went.
    const later = () => { clearTimeout(timer); timer = setTimeout(reveal); };
    element.addEventListener('mouseover', hold);
    element.addEventListener('focusin', hold);
    element.addEventListener('scroll', hold);
    element.addEventListener('mouseleave', later);
    element.addEventListener('focusout', later);
    return () => {
      clearTimeout(timer);
      arrivals.disconnect();
      element.removeEventListener('mouseover', hold);
      element.removeEventListener('focusin', hold);
      element.removeEventListener('scroll', hold);
      element.removeEventListener('mouseleave', later);
      element.removeEventListener('focusout', later);
    };
  }, [column]);
}

/** Shows its children in the shell's bottom notice column (nothing until it is found). */
export function BottomNotice({ children }: { children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setSlot(document.getElementById(BOTTOM_NOTICES_ID));
  }, []);
  if (!slot) return null;
  // order 1: above the layout's own notices, whatever the DOM order.
  return createPortal(<div style={{ pointerEvents: 'auto', order: 1, flexShrink: 0 }}>{children}</div>, slot);
}

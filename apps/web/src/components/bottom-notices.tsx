'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { KeepDarkNote } from '@/components/keep-dark-note';
import { BOTTOM_EDGE_ID, COLUMN_BOTTOM, useNoticeColumn } from '@/lib/bottom-dock';

const BOTTOM_NOTICES_ID = 'deft-bottom-notices';
const COLUMN = 'fixed left-4 right-4 sm:left-auto sm:w-[360px]';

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
  // With too little room, what has just arrived is what shows: it is at the top.
  useEffect(() => {
    const element = column.current;
    if (!element) return;
    const arrivals = new MutationObserver((records) => {
      const arrived = records.some((record) => record.addedNodes.length > 0);
      if (arrived && element.scrollHeight > element.clientHeight) element.scrollTop = -element.scrollHeight;
    });
    arrivals.observe(element, { childList: true, subtree: true });
    return () => arrivals.disconnect();
  }, []);
  return (
    <>
      {/* The bottom edge and the column's sides, for lib/bottom-dock.ts to measure from. */}
      <div id={BOTTOM_EDGE_ID} aria-hidden="true" className={`${COLUMN} bottom-0 h-0 pointer-events-none`} />
      <div
        ref={column}
        id={BOTTOM_NOTICES_ID}
        // The padding leaves room for the notices' shadows; the margin takes it back.
        className={`${COLUMN} -m-2 box-content p-2`}
        style={{
          position: 'fixed',
          zIndex: 70,
          bottom: COLUMN_BOTTOM,
          maxHeight: `calc(100dvh - ${COLUMN_BOTTOM} - var(--dock-ceiling, 0px) - 16px)`,
          overflowX: 'hidden',
          overflowY: 'auto',
          overscrollBehavior: 'contain',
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

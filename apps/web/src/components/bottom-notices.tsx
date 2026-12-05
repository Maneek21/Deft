'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

const BOTTOM_NOTICES_ID = 'deft-bottom-notices';

/**
 * One fixed column at the bottom of the app shell for small notices (the
 * iPhone install hint, the dashboard's AI notice). Notices stack in it
 * instead of covering each other, and, being fixed, never move the page
 * (164 S2). Rendered once by the (app) layout.
 */
export function BottomNotices({ children }: { children?: ReactNode }) {
  return (
    <div
      id={BOTTOM_NOTICES_ID}
      className="left-4 right-4 sm:left-auto sm:w-[360px]"
      style={{
        position: 'fixed',
        zIndex: 70,
        bottom: 'calc(env(safe-area-inset-bottom, 0px) + 16px)',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        pointerEvents: 'none',
      }}
    >
      {children}
    </div>
  );
}

/** Shows its children in the shell's bottom notice column (nothing until it is found). */
export function BottomNotice({ children }: { children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setSlot(document.getElementById(BOTTOM_NOTICES_ID));
  }, []);
  if (!slot) return null;
  return createPortal(<div style={{ pointerEvents: 'auto' }}>{children}</div>, slot);
}

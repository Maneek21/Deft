'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';
import { Bell } from 'lucide-react';
import { partOnDemand } from '@/lib/load-part';
import { SEARCH_OPENED_EVENT } from '@/lib/global-shortcuts';
import { useInboxCount } from '@/hooks/use-inbox-count';

/** The panel brings the approval cards with it: fetched when it is first opened, or when the bell is about to be pressed. */
const NotificationPanel = partOnDemand(() => import('./notification-panel').then((part) => part.NotificationPanel));

/**
 * The bell, its count and its quick panel: in the side menu from 768 px, in the bar on a phone. The count stands beside
 * the bell, or under it in the folded menu (`stacked`), never on it.
 */
export function NotificationBell({ stacked = false, className = '' }: { stacked?: boolean; className?: string }) {
  const [open, setOpen] = useState(false);
  /** Pressed, and the panel is still on its way. */
  const [waiting, setWaiting] = useState(false);
  const { count } = useInboxCount();
  const bellRef = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const reopen = useCallback(() => setOpen(true), []);

  // Whoever goes on to something else meanwhile no longer wants it: it would come later and take the keyboard from there.
  useEffect(() => {
    if (!waiting) return;
    const elsewhere = ({ target }: Event) => {
      if (target !== document.body && !bellRef.current?.contains(target as Node)) close();
    };
    // Not `close` itself: the panel listens with that one, and taking it off here would take it off there.
    const search = () => close();
    document.addEventListener('pointerdown', elsewhere, true);
    document.addEventListener('keydown', elsewhere, true);
    document.addEventListener(SEARCH_OPENED_EVENT, search);
    return () => {
      document.removeEventListener('pointerdown', elsewhere, true);
      document.removeEventListener('keydown', elsewhere, true);
      document.removeEventListener(SEARCH_OPENED_EVENT, search);
    };
  }, [waiting, close]);
  const pathname = usePathname();
  const page = useRef(pathname);
  useEffect(() => {
    if (page.current === pathname) return;
    page.current = pathname;
    if (waiting) close();
  }, [pathname, waiting, close]);

  return (
    <>
      <button
        ref={bellRef}
        type="button"
        onPointerEnter={NotificationPanel.preload}
        onFocus={NotificationPanel.preload}
        onClick={() => { if (!waiting) setOpen((current) => !current); }}
        aria-label={count > 0 ? `Notifications, ${count} unread` : 'Notifications'}
        aria-expanded={open && !waiting}
        aria-busy={waiting || undefined}
        aria-haspopup="dialog"
        title="Notifications"
        className={`deft-icon-button flex-shrink-0 gap-1 ${stacked ? 'flex-col py-1.5' : count > 0 ? 'px-1.5' : ''} ${className}`}
      >
        <Bell size={16} strokeWidth={1.5} className="flex-shrink-0" />
        {count > 0 && (
          <span aria-hidden="true" className="deft-count text-white" style={{ background: 'var(--accent-fill)' }}>
            {count > 99 ? '99+' : count}
          </span>
        )}
      </button>
      {open && <NotificationPanel onClose={close} onReopen={reopen} onLoading={setWaiting} anchorRef={bellRef} />}
    </>
  );
}

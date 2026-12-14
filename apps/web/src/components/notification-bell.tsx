'use client';

import { useCallback, useRef, useState } from 'react';
import { Bell } from 'lucide-react';
import { NotificationPanel } from './notification-panel';
import { useInboxCount } from '@/hooks/use-inbox-count';

/** The bell, its count and its quick panel: in the side menu from 768 px, in the bar on a phone. */
export function NotificationBell({ className = '' }: { className?: string }) {
  const [open, setOpen] = useState(false);
  const { count } = useInboxCount();
  const bellRef = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);

  return (
    <>
      <button
        ref={bellRef}
        type="button"
        onClick={() => setOpen((current) => !current)}
        aria-label={count > 0 ? `Notifications, ${count} unread` : 'Notifications'}
        aria-expanded={open}
        aria-haspopup="dialog"
        title="Notifications"
        className={`deft-icon-button flex-shrink-0 ${className}`}
      >
        <span className="relative inline-flex">
          <Bell size={16} strokeWidth={1.5} />
          {count > 0 && (
            <span
              aria-hidden="true"
              className="deft-num absolute -right-2.5 -top-2 min-w-[15px] rounded-full px-1 text-center text-[11px] font-semibold leading-[15px] text-white"
              style={{ background: 'var(--accent-fill)' }}
            >
              {count > 99 ? '99+' : count}
            </span>
          )}
        </span>
      </button>
      {open && <NotificationPanel onClose={close} anchorRef={bellRef} />}
    </>
  );
}

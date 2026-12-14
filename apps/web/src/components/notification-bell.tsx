'use client';

import { useCallback, useRef, useState } from 'react';
import { Bell } from 'lucide-react';
import { NotificationPanel } from './notification-panel';
import { useInboxCount } from '@/hooks/use-inbox-count';

/**
 * The bell, its count and its quick panel: in the side menu from 768 px, in the bar on a phone. The count stands beside
 * the bell, or under it in the folded menu (`stacked`), never on it.
 */
export function NotificationBell({ stacked = false, className = '' }: { stacked?: boolean; className?: string }) {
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
        className={`deft-icon-button flex-shrink-0 gap-1 ${stacked ? 'flex-col py-1.5' : count > 0 ? 'px-1.5' : ''} ${className}`}
      >
        <Bell size={16} strokeWidth={1.5} className="flex-shrink-0" />
        {count > 0 && (
          <span aria-hidden="true" className="deft-count text-white" style={{ background: 'var(--accent-fill)' }}>
            {count > 99 ? '99+' : count}
          </span>
        )}
      </button>
      {open && <NotificationPanel onClose={close} anchorRef={bellRef} />}
    </>
  );
}

'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import { Menu, Moon } from 'lucide-react';
import { Logo } from './brand/logo';
import { NotificationBell } from './notification-bell';
import { SearchButton } from './search-button';
import { useAuth } from '@/lib/auth-context';
import { isDoNotDisturbStatus } from '@/lib/notification-toast';

/**
 * The bar above the page on a phone. From 768 px its search, bell and Do Not Disturb sign are in the side menu, and all
 * that is left here is a line naming the page, on the pages that set one.
 */
export function AppHeader({
  onMenuClick,
  pageContext,
}: {
  onMenuClick?: () => void;
  pageContext?: ReactNode;
}) {
  const { user } = useAuth();
  return (
    <div data-app-bar="" className={`flex h-12 flex-shrink-0 items-center gap-1 px-4 ${pageContext ? 'md:h-11 md:px-6' : 'md:hidden'}`}>
      {onMenuClick && (
        <button
          type="button"
          onClick={onMenuClick}
          aria-label="Open navigation"
          title="Open navigation"
          className="deft-icon-button -ml-2 flex-shrink-0 md:hidden"
        >
          <Menu size={18} strokeWidth={1.5} />
        </button>
      )}
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {pageContext ?? (
          <Link href="/dashboard" title="Dashboard" className="deft-control inline-flex flex-shrink-0 items-center">
            <Logo variant="wordmark" className="h-6 w-auto" />
          </Link>
        )}
      </div>
      <SearchButton variant="icon" className="md:hidden" />
      {isDoNotDisturbStatus(user?.status_text) && <DoNotDisturbSign className="px-1 md:hidden" />}
      <NotificationBell className="md:hidden" />
    </div>
  );
}

/**
 * The moon: pop-ups and sounds are held back. Beside the person's name in the side menu, in the bar on a phone.
 * `decorative` where the words are written beside it.
 */
export function DoNotDisturbSign({ decorative = false, className = '' }: { decorative?: boolean; className?: string }) {
  return (
    <span {...(decorative ? { 'aria-hidden': true } : { role: 'img', 'aria-label': 'Do Not Disturb is on', title: 'Do Not Disturb is on' })} data-dnd-sign="" className={`inline-flex flex-shrink-0 items-center ${className}`} style={{ color: 'var(--warning)' }}>
      <Moon size={16} strokeWidth={1.5} aria-hidden="true" />
    </span>
  );
}

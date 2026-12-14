'use client';

import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { Search } from 'lucide-react';

const OPEN_COMMAND_PALETTE_EVENT = 'deft:open-command-palette';

/** Search is one palette everywhere; its name says what this page's people usually look for. */
export function searchLabelFor(pathname: string | null): string {
  if (pathname?.startsWith('/chat')) return 'Search messages';
  if (pathname?.startsWith('/tasks')) return 'Search tasks';
  return 'Search workspace';
}

/** Opens the search palette: a field at the top of the side menu, an icon in the folded menu and in the phone's bar. */
export function SearchButton({ variant, className = '' }: { variant: 'field' | 'icon'; className?: string }) {
  const label = searchLabelFor(usePathname());
  const [shortcut, setShortcut] = useState('Ctrl K');
  useEffect(() => { setShortcut(/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl K'); }, []);
  const open = () => { document.dispatchEvent(new CustomEvent(OPEN_COMMAND_PALETTE_EVENT)); };

  if (variant === 'icon') {
    return (
      <button type="button" onClick={open} aria-label={label} title={`${label}… ${shortcut}`} className={`deft-icon-button flex-shrink-0 ${className}`}>
        <Search size={18} strokeWidth={1.5} />
      </button>
    );
  }
  return (
    <button type="button" onClick={open} aria-label={label} title={`${label}… ${shortcut}`} className={`deft-input cursor-pointer items-center gap-2.5 text-start ${className}`}>
      <Search size={16} strokeWidth={1.5} className="flex-shrink-0" style={{ color: 'var(--on-surface-variant)' }} />
      <span className="min-w-0 flex-1 truncate text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Search</span>
      <kbd className="deft-key flex-shrink-0" style={{ color: 'var(--on-surface-variant)' }}>{shortcut}</kbd>
    </button>
  );
}

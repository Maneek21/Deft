'use client';

import { useEffect, useRef, type KeyboardEvent, type ReactNode, type RefObject } from 'react';

/** Where an arrow key, Home or End goes among `count` things in a row, from `at`; null for another key. */
function nextPlace(key: string, at: number, count: number, back: string, on: string): number | null {
  if (key === back) return (at - 1 + count) % count;
  if (key === on) return (at + 1) % count;
  if (key === 'Home') return 0;
  return key === 'End' ? count - 1 : null;
}

/** The arrow keys in the tools of a message, which are one Tab stop. A key in a popup of theirs is not for them. */
export function moveInToolbar(event: KeyboardEvent<HTMLElement>) {
  const tools = [...event.currentTarget.querySelectorAll<HTMLElement>(':scope > button, :scope > div > button')];
  const at = tools.indexOf(event.target as HTMLElement);
  const next = at < 0 ? null : nextPlace(event.key, at, tools.length, 'ArrowLeft', 'ArrowRight');
  if (next === null) return;
  event.preventDefault();
  tools[next]!.focus();
}

/** One row of a message's menu: an icon and what it does. `indent` lines a choice up under the row that opened it. */
export function MessageMenuItem({ icon, label, onClick, danger = false, expanded, indent = false }: {
  icon?: ReactNode; label: string; onClick: () => void; danger?: boolean; expanded?: boolean; indent?: boolean;
}) {
  return (
    <button type="button" role="menuitem" aria-expanded={expanded} onClick={onClick} style={danger ? { color: 'var(--danger)' } : undefined}
      className={`deft-menu-item mx-1 flex w-[calc(100%-0.5rem)] items-center gap-2.5 py-1.5 pr-3 text-left text-[13px] ${indent ? 'pl-10' : 'pl-3'}`}>
      {icon} {label}
    </button>
  );
}

/**
 * The times that open under Remind me, maybe past the menu's edge: the first one (`selector`) comes into view, again
 * whenever the menu gets another size (it is placed anew for its new height).
 */
export function useTimesInView(openFor: string | null, selector: string) {
  useEffect(() => {
    const first = openFor ? document.querySelector(selector) : null;
    const menu = first?.closest('[role="menu"]');
    if (!first || !menu) return;
    const sized = new ResizeObserver(() => first.scrollIntoView({ block: 'nearest' }));
    sized.observe(menu);
    // From the first scroll on, the person moves the list themselves.
    const stop = () => {
      sized.disconnect();
      for (const move of ['wheel', 'touchmove']) menu.removeEventListener(move, stop);
    };
    for (const move of ['wheel', 'touchmove']) menu.addEventListener(move, stop, { passive: true });
    return stop;
  }, [openFor, selector]);
}

/** What the arrow keys move between in a message's menu. */
const MENU_ITEMS = 'button:not(:disabled), a[role="menuitem"]';

/**
 * The items of a message's menu: the first takes the focus, the arrow keys move between them, and Tab leaves. Once the
 * menu is gone the focus is back at its button, unless it has moved on (to a dialog, or to what was pressed). An item may
 * be a button, or a link that is a menu item (one that opens a page).
 */
export function MenuKeys({ returnRef, onLeave, children }: { returnRef: RefObject<HTMLElement | null>; onLeave: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>(MENU_ITEMS)?.focus({ preventScroll: true });
    return () => {
      requestAnimationFrame(() => {
        if (document.activeElement === document.body) returnRef.current?.focus({ preventScroll: true });
      });
    };
  }, [returnRef]);
  return (
    <div
      ref={ref}
      onKeyDown={(event) => {
        if (event.key === 'Tab') {
          event.preventDefault();
          onLeave();
          return;
        }
        const items = [...event.currentTarget.querySelectorAll<HTMLElement>(MENU_ITEMS)];
        const at = items.indexOf(event.target as HTMLElement);
        const next = at < 0 ? null : nextPlace(event.key, at, items.length, 'ArrowUp', 'ArrowDown');
        if (next === null) return;
        event.preventDefault();
        items[next]!.focus();
      }}
    >
      {children}
    </div>
  );
}

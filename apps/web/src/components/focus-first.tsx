'use client';

import { useEffect, useRef, type ReactNode } from 'react';

/**
 * A menu is drawn at the end of the page, so the keyboard is taken there when it opens: to what is chosen, else to the
 * first control. In a long menu that scrolls into view. The overlay gives the keyboard back on close.
 */
export function FocusFirst({ className, children }: { className?: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const menu = ref.current;
    const first = menu?.querySelector<HTMLElement>('[aria-current="true"]') ?? menu?.querySelector<HTMLElement>('input, button');
    if (!first) return;
    first.focus({ preventScroll: true });
    // Only the menu scrolls, never the page behind it.
    const list = first.closest<HTMLElement>('[data-overlay]');
    if (!list) return;
    const [item, view] = [first.getBoundingClientRect(), list.getBoundingClientRect()];
    if (item.bottom > view.bottom || item.top < view.top) list.scrollTop += item.top - view.top - (view.height - item.height) / 2;
  }, []);
  return <div ref={ref} className={className}>{children}</div>;
}

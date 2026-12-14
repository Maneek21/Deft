'use client';

import { useEffect, useRef, type ReactNode } from 'react';

/**
 * A menu is drawn at the end of the page, so the keyboard is taken there when it opens: to what is chosen, else to the
 * first control. The overlay gives it back on close.
 */
export function FocusFirst({ className, children }: { className?: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const menu = ref.current;
    (menu?.querySelector<HTMLElement>('[aria-current="true"]') ?? menu?.querySelector<HTMLElement>('input, button'))?.focus({ preventScroll: true });
  }, []);
  return <div ref={ref} className={className}>{children}</div>;
}

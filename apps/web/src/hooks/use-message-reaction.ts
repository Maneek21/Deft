'use client';

import { useEffect, useState, type RefObject } from 'react';

export const QUICK_REACTION_EMOJIS = ['👍', '❤️', '🎉'] as const;
export const QUICK_REACTION_MIN_VIEWPORT = 768;
export const QUICK_REACTION_MIN_WIDTH = 340;

export function watchQuickReactionsEnabled(containerRef: RefObject<HTMLElement | null>, onUpdate: (enabled: boolean) => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    onUpdate(false);
    return () => {};
  }
  const viewportMq = window.matchMedia(`(min-width: ${QUICK_REACTION_MIN_VIEWPORT}px)`);
  const fineMq = window.matchMedia('(pointer: fine)');
  const coarseMq = window.matchMedia('(pointer: coarse)');
  const mqs = [viewportMq, fineMq, coarseMq] as const;
  let width = containerRef.current?.getBoundingClientRect().width ?? 0;
  const update = () => onUpdate(viewportMq.matches && window.innerWidth >= QUICK_REACTION_MIN_VIEWPORT && fineMq.matches && !coarseMq.matches && width >= QUICK_REACTION_MIN_WIDTH);
  const onChange = () => {
    width = containerRef.current?.getBoundingClientRect().width ?? 0;
    update();
  };
  update();
  for (const mq of mqs) mq.addEventListener?.('change', onChange);
  window.addEventListener('resize', onChange);
  const el = containerRef.current;
  const observer = el && typeof ResizeObserver !== 'undefined' ? new ResizeObserver((entries) => {
    width = entries[entries.length - 1]?.contentRect.width ?? el.getBoundingClientRect().width;
    update();
  }) : null;
  if (el && observer) observer.observe(el);
  return () => {
    observer?.disconnect();
    for (const mq of mqs) mq.removeEventListener?.('change', onChange);
    window.removeEventListener('resize', onChange);
  };
}

/** True only on desktop >=768px with a fine pointer and >=340px of usable row toolbar space. */
export function useQuickReactionsEnabled(containerRef: RefObject<HTMLElement | null>): boolean {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => watchQuickReactionsEnabled(containerRef, setEnabled), [containerRef]);
  return enabled;
}

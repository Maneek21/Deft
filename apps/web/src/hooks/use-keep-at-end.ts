'use client';

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createEndKeeper } from '@/lib/keep-at-end';

const useBrowserLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/**
 * Keeps the scrolling `list` at its end while `content`, the one element that holds everything in it, or the list
 * itself changes size (lib/keep-at-end.ts). `onAway` hears how far the end is, after a scroll and after a change of size.
 */
export function useKeepAtEnd(list: RefObject<HTMLElement | null>, content: RefObject<HTMLElement | null>, onAway?: (distance: number) => void) {
  const [keeper] = useState(() => createEndKeeper(() => list.current));
  const hear = useRef(onAway);
  hear.current = onAway;

  useBrowserLayoutEffect(() => {
    const scroller = list.current;
    const inside = content.current;
    if (!scroller || !inside) return;
    const tell = (distance: number | null) => { if (distance !== null) hear.current?.(distance); };
    const onScroll = () => tell(keeper.scrolled());
    const onPress = () => keeper.pressed();
    const onWheel = () => keeper.wheeled();
    scroller.addEventListener('scroll', onScroll, { passive: true });
    scroller.addEventListener('wheel', onWheel, { passive: true });
    scroller.addEventListener('pointerdown', onPress, { passive: true });
    scroller.addEventListener('keydown', onPress);
    const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => tell(keeper.resized()));
    sizes?.observe(scroller);
    sizes?.observe(inside);
    return () => {
      sizes?.disconnect();
      scroller.removeEventListener('scroll', onScroll);
      scroller.removeEventListener('wheel', onWheel);
      scroller.removeEventListener('pointerdown', onPress);
      scroller.removeEventListener('keydown', onPress);
    };
  }, [keeper, list, content]);

  return keeper;
}

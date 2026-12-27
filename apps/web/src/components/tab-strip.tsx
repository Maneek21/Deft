'use client';

import { useEffect, useRef, useState, type HTMLAttributes, type ReactNode } from 'react';

type Props = HTMLAttributes<HTMLDivElement> & {
  children: ReactNode;
  /** Fades the right edge while there is more to scroll to. Never at the end, nor while the focus is inside. Default true. */
  fade?: boolean;
};

/**
 * Horizontally-scrollable strip with a right-edge mask-fade affordance.
 * Use for rows of filters and chips, or any chrome where mobile users would otherwise miss off-screen content.
 * A switch between views is SegmentedTabs, which keeps its open tab in view.
 * It has no role of its own: a caller whose children are role="tab" passes
 * role="tablist" (a tablist without tabs fails WCAG, 164 P11).
 */
export function TabStrip({ children, fade = true, className = '', onScroll, ...rest }: Props) {
  const strip = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(true);
  const moreRef = useRef(true);
  const measure = () => {
    const el = strip.current;
    if (!el) return;
    const next = el.scrollWidth - el.clientWidth - el.scrollLeft > 1;
    // Only a new answer is an update, as in the sheet's cell actions: no key typed beside the strip waits for one.
    if (next === moreRef.current) return;
    setMore(next);
    moreRef.current = next;
  };
  // Its children change with the caller's render, so it measures after each one, and when its own width changes.
  useEffect(measure);
  useEffect(() => {
    if (!strip.current || typeof ResizeObserver === 'undefined') return;
    const resized = new ResizeObserver(measure);
    resized.observe(strip.current);
    return () => resized.disconnect();
  }, []);
  return (
    <div
      ref={strip}
      onScroll={(event) => { measure(); onScroll?.(event); }}
      // The strip would cut a focus ring off. With the fade a 4 px edge gives it room; without, the strip's own line must
      // stay against its tabs, so the ring is drawn inside them, as in a row.
      className={`flex gap-1.5 overflow-x-auto overflow-y-hidden no-scrollbar ${fade ? '-m-1 p-1 max-[721px]:py-1.5 pointer-coarse:py-1.5 ' : '[&_:focus-visible]:-outline-offset-4! '}${fade && more ? '[mask-image:linear-gradient(to_right,black_calc(100%_-_24px),transparent)] focus-within:[mask-image:none] ' : ''}${className}`}
      {...rest}
    >
      {children}
    </div>
  );
}

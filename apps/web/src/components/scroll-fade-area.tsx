'use client';

// A vertical scroll area that fades its edge where more content is hidden
// (DOCS-UI polish2 P12: the sidebar's drive tree was cut off mid-row above
// Settings with no sign that it scrolls). The bottom edge fades while there is
// more below, the top edge once it is scrolled. It re-measures on scroll and
// whenever the area or its content changes size (a branch opening, say).

import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';

const FADE = '24px';

export function scrollFadeMask(top: boolean, bottom: boolean): string | undefined {
  if (!top && !bottom) return undefined;
  return `linear-gradient(to bottom, ${top ? `transparent 0, black ${FADE}` : 'black 0'}, ${bottom ? `black calc(100% - ${FADE}), transparent 100%` : 'black 100%'})`;
}

export function ScrollFadeArea({ className = '', children }: { className?: string; children: ReactNode }) {
  const area = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ top: false, bottom: false });
  const measure = useCallback(() => {
    const element = area.current;
    if (!element) return;
    const top = element.scrollTop > 1;
    const bottom = element.scrollTop + element.clientHeight < element.scrollHeight - 1;
    setEdges((current) => (current.top === top && current.bottom === bottom ? current : { top, bottom }));
  }, []);
  useEffect(() => {
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    if (area.current) observer.observe(area.current);
    if (content.current) observer.observe(content.current);
    return () => observer.disconnect();
  }, [measure]);
  const mask = scrollFadeMask(edges.top, edges.bottom);
  const style: CSSProperties | undefined = mask ? { WebkitMaskImage: mask, maskImage: mask } : undefined;
  return (
    <div ref={area} onScroll={measure} className={className} style={style}
      data-fade-top={edges.top || undefined} data-fade-bottom={edges.bottom || undefined}>
      <div ref={content}>{children}</div>
    </div>
  );
}

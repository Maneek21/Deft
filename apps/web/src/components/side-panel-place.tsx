'use client';

import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

const PANEL = 400;
/** A conversation keeps at least this much width beside a panel. */
const CONVERSATION = 640;

/** Whether a side panel lies over a conversation this wide instead of standing beside it. */
export const panelLiesOver = (room: number) => room - PANEL < CONVERSATION;

/**
 * The place of a side panel of Chat (a thread, Knowledge), in a row that is `relative`: beside the conversation, or over
 * its right edge when it would leave the conversation too narrow. On a phone the panel covers the screen by itself.
 */
export function SidePanelPlace({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [over, setOver] = useState(false);

  useLayoutEffect(() => {
    const room = ref.current?.parentElement;
    if (!room) return;
    const measure = () => setOver(panelLiesOver(room.clientWidth));
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const resized = new ResizeObserver(measure);
    resized.observe(room);
    return () => resized.disconnect();
  }, []);

  return (
    <div
      ref={ref}
      data-side-panel={over ? 'over' : 'beside'}
      className={over ? 'contents md:absolute md:inset-y-0 md:right-0 md:z-30 md:flex md:shadow-[var(--shadow-pop)]' : 'contents'}
    >
      {children}
    </div>
  );
}

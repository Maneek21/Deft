'use client';

import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

const PANEL = 400;
/** A conversation keeps at least this much width beside a panel. */
const CONVERSATION = 640;
/** With less than this beside the panel, a message box has no room for its buttons. */
const MESSAGE_BOX = 340;

/** How a side panel stands: beside the conversation, over its right part, or over so much that its message box is covered. */
export type PanelLies = 'beside' | 'over' | 'covers';

/** How a side panel stands with a conversation this wide. */
export const panelLies = (room: number): PanelLies => {
  const left = room - PANEL;
  return left >= CONVERSATION ? 'beside' : left >= MESSAGE_BOX ? 'over' : 'covers';
};
/** The right padding of what must stay clear of a panel that lies over the conversation: the panel's width. */
export const besidePanel = (lies: PanelLies) => (lies === 'over' ? 'md:pr-[400px]' : '');

/**
 * The place of a side panel of Chat (a thread, Knowledge), in a row that is `relative`: beside the conversation, or over
 * its right edge when it would leave the conversation too narrow. On a phone the panel covers the screen by itself.
 * `onLies` tells the conversation how it lies, so its message box keeps clear of it (`besidePanel`).
 */
export function SidePanelPlace({ onLies, children }: { onLies?: (lies: PanelLies) => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [lies, setLies] = useState<PanelLies>('beside');
  const over = lies !== 'beside';

  useLayoutEffect(() => {
    const room = ref.current?.parentElement;
    if (!room) return;
    const measure = () => setLies(panelLies(room.clientWidth));
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const resized = new ResizeObserver(measure);
    resized.observe(room);
    return () => resized.disconnect();
  }, []);
  useLayoutEffect(() => {
    onLies?.(lies);
    return () => onLies?.('beside');
  }, [lies, onLies]);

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

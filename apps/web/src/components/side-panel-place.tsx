'use client';

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

const PANEL = 400;
/** A conversation keeps at least this much width beside a panel. */
const CONVERSATION = 640;
/** With less than this beside the panel, a message box has no room for its buttons. */
const MESSAGE_BOX = 340;

/** Below this window width, the styles' `md`, a panel fills the screen; one rule for both panels and for the room behind them. */
const fillsScreen = () => window.innerWidth < 768;

/** Whether a side panel fills the screen. */
export function usePanelFillsScreen() {
  // Known from the first draw: beside the room for one frame, a panel would leave a phone's room no width, and its place is lost.
  const [fills, setFills] = useState(() => typeof window !== 'undefined' && fillsScreen());
  useEffect(() => {
    const check = () => setFills(fillsScreen());
    check();
    window.addEventListener('resize', check);
    return () => window.removeEventListener('resize', check);
  }, []);
  return fills;
}

/** How a side panel stands: beside the conversation, over its right part (the conversation wraps beside it), or over all of it. */
export type PanelLies = 'beside' | 'over' | 'covers';

/** How a side panel stands with a conversation this wide. */
export const panelLies = (room: number): PanelLies => {
  const left = room - PANEL;
  return left >= CONVERSATION ? 'beside' : left >= MESSAGE_BOX ? 'over' : 'covers';
};

/**
 * The place of a side panel of Chat (a thread, Knowledge), in a row that is `relative`: beside the conversation, or over
 * its right edge when it would leave the conversation too narrow, or over all of it when nothing useful would be left.
 * On a phone the panel covers the screen by itself.
 * `onLies` tells the conversation how it lies, so what can be pressed there keeps clear of it. `behind`: another panel lies
 * over this one, and nothing in it can be reached.
 */
export function SidePanelPlace({ onLies, behind = false, children }: { onLies?: (lies: PanelLies) => void; behind?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [lies, setLies] = useState<PanelLies>('beside');
  const over = lies !== 'beside';

  useLayoutEffect(() => {
    const room = ref.current?.parentElement;
    if (!room) return;
    const measure = () => setLies(fillsScreen() ? 'covers' : panelLies(room.clientWidth));
    measure();
    window.addEventListener('resize', measure);
    const resized = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    resized?.observe(room);
    return () => {
      window.removeEventListener('resize', measure);
      resized?.disconnect();
    };
  }, []);
  useLayoutEffect(() => {
    onLies?.(lies);
    return () => onLies?.('beside');
  }, [lies, onLies]);

  return (
    <div
      ref={ref}
      inert={behind}
      data-side-panel={over ? 'over' : 'beside'}
      className={over ? `contents md:absolute md:inset-y-0 md:right-0 md:z-30 md:flex md:shadow-[var(--shadow-pop)] ${lies === 'covers' ? 'md:left-0 md:*:w-full' : ''}` : 'contents'}
    >
      {children}
    </div>
  );
}

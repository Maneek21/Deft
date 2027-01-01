'use client';

import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useSlidingIndicator } from '@/lib/motion';

export type SegmentedTab<T extends string = string> = {
  id: T;
  label: string;
  /** A number after the label. Nothing shows while it is unknown, nor for 0 without `showZero`. */
  count?: number;
  icon?: ReactNode;
  /** Shows the waiting ring before the label. */
  busy?: boolean;
};

/** The id of a view's tab, for the `aria-labelledby` of the panel named in `panelId`. */
export const segmentedTabId = (panelId: string, id: string) => `${panelId}-tab-${id}`;

/** Brings a tab into view by moving the track alone: scrollIntoView would also move the page. */
function bringIntoView(list: HTMLElement, tab: HTMLElement | null) {
  if (!tab) return;
  const from = tab.getBoundingClientRect();
  const view = list.getBoundingClientRect();
  const edge = 4;
  if (from.left < view.left + edge) list.scrollLeft -= view.left + edge - from.left;
  else if (from.right > view.right - edge) list.scrollLeft += from.right - view.right + edge;
}

/**
 * The one switch between views: Chat and Docs, Board and Table, the Notifications lists. The open view's tab is raised.
 * The track is as wide as its tabs. Where they do not fit it scrolls inside itself, with the open tab in view.
 * For views that are pages of their own, put `deft-tabs no-scrollbar` on a <nav> and `deft-tab` with `aria-current="page"`
 * on its links. For filters use `.deft-pill`.
 *
 * Left and Right move to the next tab and open it, Home and End to the first and last. With activation="manual" they only
 * move the focus, and Enter, Space or a press opens: for views that take a moment to load.
 */
export function SegmentedTabs<T extends string>({ label, items, value, onChange, panelId, showZero = false, activation = 'automatic', className = '' }: {
  /** Names the list of tabs for assistive technology. */
  label: string;
  items: ReadonlyArray<SegmentedTab<T>>;
  value: T;
  onChange: (id: T) => void;
  /** The id of the element that holds the open view. Give it role="tabpanel" and aria-labelledby={segmentedTabId(…)}. */
  panelId?: string;
  /** Also shows a count of 0, where an empty list is worth saying: "Marketplace 0". */
  showZero?: boolean;
  activation?: 'automatic' | 'manual';
  className?: string;
}) {
  const track = useRef<HTMLDivElement>(null);
  const pill = useRef<HTMLSpanElement>(null);
  const chosen = items.findIndex((item) => item.id === value);
  // The pill slides from the tab that was open to the one that is now (motion 170). Not on the first render.
  useSlidingIndicator(track, pill, value, (list) => list.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]'));
  const order = items.map((item) => item.id).join('\n');

  // The tab the arrows moved to without opening it: it is the way on and back until the focus leaves the list.
  const [visited, setVisited] = useState<T | null>(null);
  const visitedAt = items.findIndex((item) => item.id === visited);
  const stop = visitedAt >= 0 ? visitedAt : Math.max(chosen, 0);

  // Keeps the open tab in view, or the one the arrows are on. A count that arrives makes its tab wider, so each tab is
  // watched as well as the track — excluding the sliding indicator and seeding initial widths right after the first
  // scroll so unchanged initial ResizeObserver delivery never undoes an immediate user scroll while early width changes
  // are still caught.
  useEffect(() => {
    const list = track.current;
    if (!list) return;
    const show = () => bringIntoView(list, list.querySelector<HTMLElement>('[role="tab"][tabindex="0"]'));
    show();
    if (typeof ResizeObserver === 'undefined') return;
    const boxes: HTMLElement[] = [list, ...list.querySelectorAll<HTMLElement>('[role="tab"]')];
    const widths = new WeakMap<Element, number>();
    for (const box of boxes) widths.set(box, box.getBoundingClientRect().width);
    const resized = new ResizeObserver((entries) => {
      let changed = false;
      for (const entry of entries) {
        const width = entry.target.getBoundingClientRect().width;
        const prev = widths.get(entry.target);
        if (prev === undefined) {
          widths.set(entry.target, width);
        } else if (Math.abs(width - prev) > 0.5) {
          widths.set(entry.target, width);
          changed = true;
        }
      }
      if (changed) show();
    });
    for (const box of boxes) resized.observe(box);
    return () => resized.disconnect();
  }, [value, order, stop]);

  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const tabs = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')];
    const at = tabs.indexOf(event.target as HTMLElement);
    if (at < 0) return;
    const keys: Record<string, number | undefined> = { ArrowRight: (at + 1) % tabs.length, ArrowLeft: (at - 1 + tabs.length) % tabs.length, Home: 0, End: tabs.length - 1 };
    const next = keys[event.key];
    if (next === undefined) return;
    event.preventDefault();
    tabs[next]!.focus({ preventScroll: true });
    // Also when it is the same tab again, after somebody scrolled the track away from it.
    bringIntoView(event.currentTarget, tabs[next]!);
    if (activation === 'manual') {
      setVisited(items[next]!.id);
      return;
    }
    if (items[next]!.id !== value) onChange(items[next]!.id);
  };

  return (
    <div ref={track} role="tablist" aria-label={label} onKeyDown={move}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setVisited(null); }} className={`deft-tabs no-scrollbar${className ? ` ${className}` : ''}`}>
      <span ref={pill} aria-hidden="true" className="deft-tab-indicator" />
      {items.map((item, index) => (
        <button
          key={item.id}
          type="button"
          role="tab"
          id={panelId ? segmentedTabId(panelId, item.id) : undefined}
          aria-selected={index === chosen}
          aria-controls={panelId && index === chosen ? panelId : undefined}
          aria-busy={item.busy || undefined}
          tabIndex={index === stop ? 0 : -1}
          title={item.label.length > 24 ? item.label : undefined}
          onClick={() => { setVisited(null); if (item.id !== value) onChange(item.id); }}
          className="deft-tab"
        >
          {item.icon}
          <span className="deft-tab-label" data-label={item.label}><span>{item.label}</span></span>
          {item.count !== undefined && (showZero || item.count > 0) && <span className="deft-count">{item.count}</span>}
        </button>
      ))}
    </div>
  );
}

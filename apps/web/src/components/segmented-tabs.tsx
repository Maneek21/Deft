'use client';

import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';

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

/**
 * The one switch between views: Chat and Docs, Board and Table, the Notifications lists. The open view's tab is raised.
 * The track is as wide as its tabs. Where they do not fit it scrolls inside itself, with the open tab in view.
 * For views that are pages of their own, put `deft-tabs no-scrollbar` on a <nav> and `deft-tab` with `aria-current="page"`
 * on its links. For filters use `.deft-pill`.
 *
 * Left and Right move to the next tab and open it, Home and End to the first and last.
 */
export function SegmentedTabs<T extends string>({ label, items, value, onChange, panelId, showZero = false, className = '' }: {
  /** Names the list of tabs for assistive technology. */
  label: string;
  items: ReadonlyArray<SegmentedTab<T>>;
  value: T;
  onChange: (id: T) => void;
  /** The id of the element that holds the open view. Give it role="tabpanel" and aria-labelledby={segmentedTabId(…)}. */
  panelId?: string;
  /** Also shows a count of 0, where an empty list is worth saying: "Marketplace 0". */
  showZero?: boolean;
  className?: string;
}) {
  const track = useRef<HTMLDivElement>(null);
  const chosen = items.findIndex((item) => item.id === value);
  const order = items.map((item) => item.id).join('\n');

  // Keeps the open tab in view by moving the track alone: scrollIntoView would also move the page. A count that arrives
  // makes its tab wider, so each tab is watched as well as the track.
  useEffect(() => {
    const list = track.current;
    if (!list) return;
    const show = () => {
      const tab = list.querySelector<HTMLElement>('[aria-selected="true"]');
      if (!tab) return;
      const from = tab.getBoundingClientRect();
      const view = list.getBoundingClientRect();
      const edge = 4;
      if (from.left < view.left + edge) list.scrollLeft -= view.left + edge - from.left;
      else if (from.right > view.right - edge) list.scrollLeft += from.right - view.right + edge;
    };
    show();
    const resized = new ResizeObserver(show);
    for (const box of [list, ...list.children]) resized.observe(box);
    return () => resized.disconnect();
  }, [value, order]);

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
    if (items[next]!.id !== value) onChange(items[next]!.id);
  };

  return (
    <div ref={track} role="tablist" aria-label={label} onKeyDown={move} className={`deft-tabs no-scrollbar${className ? ` ${className}` : ''}`}>
      {items.map((item, index) => (
        <button
          key={item.id}
          type="button"
          role="tab"
          id={panelId ? segmentedTabId(panelId, item.id) : undefined}
          aria-selected={index === chosen}
          aria-controls={panelId && index === chosen ? panelId : undefined}
          aria-busy={item.busy || undefined}
          tabIndex={index === Math.max(chosen, 0) ? 0 : -1}
          title={item.label.length > 24 ? item.label : undefined}
          onClick={() => { if (item.id !== value) onChange(item.id); }}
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

'use client';

import { useEffect, useRef, useState } from 'react';
import { plural } from '@/lib/calendar';
import { timePartsInUserTimezone } from '@/lib/time';

export const ROW_HEIGHT = 60;
/** Room above the first hour shown for its label, which sits above the hour line. */
export const HOUR_LABEL_ROOM = 12;

/** The app's 44 px target rule applies: the same media query as the shared control classes in globals.css. */
const TOUCH_FLOOR_QUERY = '(pointer: coarse), (max-width: 720px)';

export function useTouchFloor(): boolean {
  const [matches, setMatches] = useState(false);
  useEffect(() => {
    const query = window.matchMedia?.(TOUCH_FLOOR_QUERY);
    if (!query) return;
    const update = () => setMatches(query.matches);
    update();
    query.addEventListener?.('change', update);
    return () => query.removeEventListener?.('change', update);
  }, []);
  return matches;
}

/**
 * A day column's inner width, which caps how many columns of boxes fit (0 until measured: no cap).
 * The absolutely positioned boxes' percentage widths resolve against the column's padding box, so only the
 * borders (border-l) come off the border-box width; padding stays in. Fractional (not clientWidth, which rounds).
 */
export function useColumnWidth() {
  const columnRef = useRef<HTMLDivElement>(null);
  const [columnWidth, setColumnWidth] = useState(0);
  useEffect(() => {
    const column = columnRef.current;
    if (!column) return;
    const measure = () => {
      const style = window.getComputedStyle(column);
      const px = (value: string) => Number.parseFloat(value) || 0;
      const inner = column.getBoundingClientRect().width - px(style.borderLeftWidth) - px(style.borderRightWidth);
      setColumnWidth(Math.max(0, inner));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(column);
    return () => observer.disconnect();
  }, []);
  return [columnRef, columnWidth] as const;
}

/** A box's place across the column: its share of the width, 4 px in from each side. */
export function boxPlacement(place: { column: number; columns: number }) {
  return {
    left: `calc(${(place.column * 100) / place.columns}% + 4px)`,
    width: `calc(${100 / place.columns}% - 8px)`,
  };
}

/** Where a timed event starts in its day and how long it lasts, in the account's zone; never under 30 minutes. */
export function eventSpan(metadata: { start: string; end?: string }): { startMin: number; durationMin: number } {
  const start = new Date(metadata.start);
  const end = metadata.end ? new Date(metadata.end) : new Date(start.getTime() + 3600000);
  const parts = timePartsInUserTimezone(metadata.start);
  return { startMin: parts.hour * 60 + parts.minute, durationMin: Math.max(30, (end.getTime() - start.getTime()) / 60000) };
}

/*
 * One rule for a narrow event box, in Week and in Day, decided by the box's own width (a container query): the title,
 * on as many lines as fit, and under it the short start time for an event of this length or longer; no end, place or
 * count. A time is never cut off. The whole story stays in the box's name.
 */
export const START_TIME_FROM_MIN = 45;

/** The title lines a narrow box has room for, at 14 px a line, after `taken` px of padding and of the time's line. */
export const narrowTitleLines = (height: number, taken: number) => Math.max(1, Math.floor((height - taken) / 14));

/** "10:00 AM" without its AM or PM, for a narrow box. */
export const shortTime = (time: string) => time.replace(/\s*[AP]\.?M\.?$/i, '');

/** A box's whole story, for assistive technology and the tooltip: title, times, place and how many attend. */
export function eventName(title: string, range: string, metadata: { location?: string; attendees?: unknown[] }): string {
  const count = metadata.attendees?.length ?? 0;
  return [title, range, metadata.location, count > 0 ? plural(count, 'attendee') : null].filter(Boolean).join(', ');
}

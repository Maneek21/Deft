'use client';

import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

const useBrowserLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/** The row at the top of what the person reads, and how far below the list's top edge it starts. */
export type ReadingPlace = { id: string; offset: number };

type Row = { getBoundingClientRect(): { top: number; bottom: number } };

/**
 * The first row whose bottom is below the list's top edge. Rows are in document order, so their positions only grow:
 * a binary search measures a handful of them, however long the conversation.
 */
export function readingPlace(listTop: number, rows: ArrayLike<Row>, idOf: (row: Row) => string | null): ReadingPlace | null {
  let low = 0;
  let high = rows.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (rows[middle]!.getBoundingClientRect().bottom > listTop) { found = middle; high = middle - 1; } else low = middle + 1;
  }
  if (found < 0) return null;
  const id = idOf(rows[found]!);
  return id ? { id, offset: rows[found]!.getBoundingClientRect().top - listTop } : null;
}

/** How far to scroll so the row read before is where it was: 0 when it has not moved, or is gone. */
export function steadyBy(listTop: number, before: ReadingPlace, row: Row | null): number {
  if (!row) return 0;
  const moved = row.getBoundingClientRect().top - listTop - before.offset;
  return Math.abs(moved) >= 1 ? moved : 0;
}

/** Where the person reads in `scroller` now: its top row and that row's offset. */
function noteIn(scroller: HTMLElement | null, rowSelector: string, idAttribute: string): ReadingPlace | null {
  if (!scroller || scroller.clientHeight === 0) return null;
  return readingPlace(scroller.getBoundingClientRect().top, scroller.querySelectorAll(rowSelector),
    (row) => (row as unknown as Element).getAttribute(idAttribute));
}

/** Puts the row read before back where it was in `scroller`. */
function holdIn(scroller: HTMLElement, before: ReadingPlace, rowSelector: string, idAttribute: string) {
  const row = Array.from(scroller.querySelectorAll(rowSelector)).find((element) => element.getAttribute(idAttribute) === before.id) ?? null;
  const by = steadyBy(scroller.getBoundingClientRect().top, before, row);
  if (by !== 0) scroller.scrollTop += by;
}

/**
 * When `changeKey` changes (an approval card moved to the agent's message, 170 piece 32), what the person is reading
 * stays where it is: the row at the top of the list is put back in its place. Not while the list keeps to its end
 * (hooks/use-keep-at-end.ts), which does its own keeping. Browsers that anchor scrolling themselves leave nothing to
 * put back.
 */
export function useSteadyReading(list: RefObject<HTMLElement | null>, keeper: { readonly staying: boolean }, changeKey: string,
  rowSelector: string, idAttribute: string) {
  const place = useRef<ReadingPlace | null>(null);
  // Declared before the note below, so it compares with the place read before this change.
  useBrowserLayoutEffect(() => {
    const scroller = list.current;
    const before = place.current;
    if (scroller && before && !keeper.staying) holdIn(scroller, before, rowSelector, idAttribute);
  }, [changeKey, list, keeper, rowSelector, idAttribute]);
  // After every change on screen, where the person is reading now.
  useBrowserLayoutEffect(() => { place.current = noteIn(list.current, rowSelector, idAttribute); });
  useEffect(() => {
    const scroller = list.current;
    if (!scroller) return;
    let frame = 0;
    const onScroll = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => { place.current = noteIn(scroller, rowSelector, idAttribute); });
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => { scroller.removeEventListener('scroll', onScroll); cancelAnimationFrame(frame); };
  }, [list, rowSelector, idAttribute]);
}

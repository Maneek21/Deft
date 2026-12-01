// Where each timed event sits in the Day view (U15 fix rounds 1 and 2, O1).
// Each event's box starts at its start time and is as tall as its duration,
// but never shorter than `minHeight`: 28 px on a desktop pointer, 44 px on
// phones and coarse pointers (the tap-target floor). A box grown past its
// duration would cover the next event, so events whose boxes overlap
// (back-to-back short events, or events at the same time) share the width in
// side-by-side columns: every box keeps its whole height and stays reachable
// on its own. Events that don't overlap keep the full width, as before.
//
// Round 2: the columns are capped by what fits at 44 px wide
// (`maxDayColumns`). In a group that needs more, the events from the last
// column on collapse into one "+N more" box in the last column, which opens
// the day's event list.

export type DayEventSlot = { startMin: number; durationMin: number };
export type DayEventPlacement = { top: number; height: number; column: number; columns: number };
/** The "+N more" box of a group past the cap: where it sits, and the events it stands for (indices, earliest first). */
export type DayEventMore = DayEventPlacement & { indices: number[] };

/** The smallest box width, and the gap each box gives up (4 px each side: `calc(100%/columns - 8px)`). */
const MIN_BOX_WIDTH = 44;
const BOX_GAP = 8;

/**
 * How many columns fit the events column's inner `width` px (the padding box
 * the boxes' percentages resolve against, without the border) with every box
 * at least 44 px wide; no cap while the width isn't measured. The check is the
 * width the CSS gives each box: `width / columns − 8`.
 */
export function maxDayColumns(width: number): number {
  if (!Number.isFinite(width) || width <= 0) return Infinity;
  let columns = Math.max(1, Math.floor(width / (MIN_BOX_WIDTH + BOX_GAP)));
  while (columns > 1 && width / columns - BOX_GAP < MIN_BOX_WIDTH) columns -= 1;
  return columns;
}

/** "3 more events at 10:00": the name of the "+N more" box. */
export function moreEventsLabel(count: number, time: string): string {
  return `${count} more ${count === 1 ? 'event' : 'events'} at ${time}`;
}

/** The Day view's all-day section shows this many items, then "+N more" (DOCS-UI verify V19). */
export const ALL_DAY_LIMIT = 3;

/** "17 more all-day items": the name of the all-day section's "+N more" button. */
export function moreAllDayLabel(count: number): string {
  return `${count} more all-day ${count === 1 ? 'item' : 'items'}`;
}

/** Polish3 D8: the Day view's documents section, "+N more" (documents have their own section, apart from all-day events). */
export function moreDocumentsLabel(count: number): string {
  return `${count} more ${count === 1 ? 'document' : 'documents'}`;
}

/**
 * Each event's box, in the order given (null for an event folded into a
 * "+N more" box), and the "+N more" boxes of the groups that need more than
 * `maxColumns` columns.
 */
export function layoutDayEventsCapped(
  events: readonly DayEventSlot[], rowHeight: number, minHeight: number, maxColumns: number,
): { boxes: Array<DayEventPlacement | null>; more: DayEventMore[] } {
  const cap = Math.max(1, Math.floor(maxColumns) || 1);
  const perMinute = rowHeight / 60;
  const placed = events.map((event, index) => {
    const top = event.startMin * perMinute;
    const height = Math.max(minHeight, event.durationMin * perMinute);
    return { index, top, bottom: top + height, height };
  });
  // Earliest first; at the same start, the longer first (it takes the left column).
  const order = [...placed].sort((a, b) => a.top - b.top || b.height - a.height || a.index - b.index);
  const boxes: Array<DayEventPlacement | null> = new Array(events.length).fill(null);
  const more: DayEventMore[] = [];

  let group: Array<{ index: number; top: number; bottom: number; height: number; column: number }> = [];
  let columnBottoms: number[] = [];
  let groupBottom = -Infinity;
  const closeGroup = () => {
    const columns = columnBottoms.length;
    if (columns <= cap) {
      for (const box of group) boxes[box.index] = { top: box.top, height: box.height, column: box.column, columns };
    } else {
      // Columns 0 … cap−2 show; everything from the last column on goes into one "+N more" box there.
      const folded = group.filter((box) => box.column >= cap - 1);
      for (const box of group) if (box.column < cap - 1) boxes[box.index] = { top: box.top, height: box.height, column: box.column, columns: cap };
      const top = Math.min(...folded.map((box) => box.top));
      const bottom = Math.max(...folded.map((box) => box.bottom));
      more.push({
        top, height: bottom - top, column: cap - 1, columns: cap,
        indices: [...folded].sort((a, b) => a.top - b.top || a.index - b.index).map((box) => box.index),
      });
    }
    group = [];
    columnBottoms = [];
  };

  for (const box of order) {
    // A box that starts at or after every box so far in the group ends starts a new group.
    if (group.length > 0 && box.top >= groupBottom) closeGroup();
    // The leftmost column that is free by this box's top, else a new column.
    let column = columnBottoms.findIndex((bottom) => bottom <= box.top);
    if (column < 0) column = columnBottoms.length;
    columnBottoms[column] = box.bottom;
    group.push({ ...box, column });
    groupBottom = group.length === 1 ? box.bottom : Math.max(groupBottom, box.bottom);
  }
  if (group.length > 0) closeGroup();
  return { boxes, more };
}

/** Each event's box, in the order given: top and height in px, and its column out of `columns` in its overlapping group (no cap). */
export function layoutDayEvents(events: readonly DayEventSlot[], rowHeight: number, minHeight: number): DayEventPlacement[] {
  return layoutDayEventsCapped(events, rowHeight, minHeight, Infinity).boxes as DayEventPlacement[];
}

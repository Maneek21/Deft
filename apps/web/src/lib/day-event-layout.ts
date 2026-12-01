// Where each timed event sits in the Day view (U15 fix round 1, O1). Each
// event's box starts at its start time and is as tall as its duration, but
// never shorter than `minHeight`: 28 px on a desktop pointer, 44 px on phones
// and coarse pointers (the tap-target floor). A box grown past its duration
// would cover the next event, so events whose boxes overlap (back-to-back
// short events, or events at the same time) share the width in side-by-side
// columns: every box keeps its whole height and stays reachable on its own.
// Events that don't overlap keep the full width, as before.

export type DayEventSlot = { startMin: number; durationMin: number };
export type DayEventPlacement = { top: number; height: number; column: number; columns: number };

/** Each event's box, in the order given: top and height in px, and its column out of `columns` in its overlapping group. */
export function layoutDayEvents(events: readonly DayEventSlot[], rowHeight: number, minHeight: number): DayEventPlacement[] {
  const perMinute = rowHeight / 60;
  const boxes = events.map((event, index) => {
    const top = event.startMin * perMinute;
    const height = Math.max(minHeight, event.durationMin * perMinute);
    return { index, top, bottom: top + height, height };
  });
  // Earliest first; at the same start, the longer first (it takes the left column).
  const order = [...boxes].sort((a, b) => a.top - b.top || b.height - a.height || a.index - b.index);
  const placements: DayEventPlacement[] = new Array(events.length);

  let group: Array<{ index: number; top: number; height: number; column: number }> = [];
  let columnBottoms: number[] = [];
  let groupBottom = -Infinity;
  const closeGroup = () => {
    for (const box of group) placements[box.index] = { top: box.top, height: box.height, column: box.column, columns: columnBottoms.length };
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
    group.push({ index: box.index, top: box.top, height: box.height, column });
    groupBottom = group.length === 1 ? box.bottom : Math.max(groupBottom, box.bottom);
  }
  closeGroup();
  return placements;
}

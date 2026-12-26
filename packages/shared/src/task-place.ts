/** A task in a column of the board, by its place. Tasks that share a place stand in the order of their numbers. */
export type PlacedTask = { id: string; sort_order: number };

/** The next place the database can tell from `place`: it keeps places in single precision, and writes large ones rounded. */
export function nextPlace(place: number): number {
  const kept = Math.fround(place);
  const next = Math.fround(kept + 1);
  return next > kept ? next : Math.fround(kept + Math.abs(kept) * 2 ** -22);
}

/** The middle of two places, or null where the database can keep none between them. */
export function middlePlace(before: number, after: number): number | null {
  const middle = Math.fround((before + after) / 2);
  return middle > Math.fround(before) && middle < Math.fround(after) ? middle : null;
}

/**
 * The place of a task that is put into `column` at position `at` (1 or later). `column` is in its order and without that
 * task. Where the one before and the one after leave no room, as tasks that never got a place of their own do, the ones
 * after it move on, and only as many as it takes: every other place stays the number it was.
 */
export function placeTask(column: readonly PlacedTask[], at: number): { place: number; moved: PlacedTask[] } {
  const before = column[at - 1]!.sort_order;
  const middle = at < column.length ? middlePlace(before, column[at]!.sort_order) : null;
  if (middle !== null) return { place: middle, moved: [] };
  const place = nextPlace(before);
  const moved: PlacedTask[] = [];
  let last = place;
  for (const { id, sort_order } of column.slice(at)) {
    if (Math.fround(sort_order) > last) break;
    last = nextPlace(last);
    moved.push({ id, sort_order: last });
  }
  return { place, moved };
}

// A permanent row sort, planned as plain data: the new row order and the
// formulas to rewrite. The API applies the plan to the Y.Doc under the
// document's writer lock; nothing here touches Yjs.
import { parseCellKey, cellKey } from './ids.js';
import { rewriteFormulasForRowSort } from './formula/refs.js';
import type { ComputedCellValue, SheetSnapshotV1 } from './types.js';

/**
 * Orders two evaluated cells for a sort. Empty cells sort last in both
 * directions (the Excel and Sheets convention); then numbers, text (ignoring
 * case), booleans and errors, each kind among its own.
 */
export function compareComputedForSort(a: ComputedCellValue | undefined, b: ComputedCellValue | undefined, dir: 1 | -1): number {
  const aEmpty = !a || a.t === 'empty';
  const bEmpty = !b || b.t === 'empty';
  if (aEmpty && bEmpty) return 0;
  if (aEmpty) return 1;
  if (bEmpty) return -1;

  const rank = (v: ComputedCellValue): number => {
    if (v.t === 'number') return 0;
    if (v.t === 'string') return 1;
    if (v.t === 'boolean') return 2;
    return 3; // error
  };
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return (ra - rb) * dir;

  if (a.t === 'number' && b.t === 'number') {
    return (a.v === b.v ? 0 : a.v < b.v ? -1 : 1) * dir;
  }
  if (a.t === 'string' && b.t === 'string') {
    const la = a.v.toLowerCase();
    const lb = b.v.toLowerCase();
    return (la === lb ? 0 : la < lb ? -1 : 1) * dir;
  }
  if (a.t === 'boolean' && b.t === 'boolean') {
    return (a.v === b.v ? 0 : a.v ? 1 : -1) * dir;
  }
  if (a.t === 'error' && b.t === 'error') {
    return (a.e === b.e ? 0 : a.e < b.e ? -1 : 1) * dir;
  }
  return 0;
}

/** How many rows stay at the top of a sort or a filter: the fixed ones. With `preserveHeaderRow` at least row 1, and none when it is false. */
export function pinnedRowCount(snapshot: SheetSnapshotV1, preserveHeaderRow?: boolean): number {
  if (preserveHeaderRow === false) return 0;
  return Math.min(snapshot.rows.length, Math.max(preserveHeaderRow ? 1 : 0, snapshot.meta.frozenRows));
}

export type RowSortPlan = {
  /** Every row of the sheet, in its order after the sort. */
  rows: string[];
  /** `cellKey -> canonical formula` for the formulas the sort rewrites (rewriteFormulasForRowSort). */
  formulaUpdates: Record<string, string>;
  /** The rows that were sorted, as indexes into the sheet: `start` to `end - 1`. */
  block: { start: number; end: number };
};

/**
 * Plans a permanent sort of a sheet's rows by one column, as Excel sorts from
 * a single cell:
 *
 * - The first `pinnedCount` rows (the header) never move.
 * - The sort covers one block of rows. The block starts at the first row
 *   below the header that has content, and runs down to the first fully
 *   empty row after that (ruled 7 Dec 2026: empty rows right below the
 *   header are skipped, they do not end the block). Every row after
 *   that empty row stays where it is, so a total kept below a blank row never
 *   moves. With no empty row, every row below the header is sorted.
 * - Within the block, rows are ordered by the column's evaluated value
 *   (`values`, from evaluateSheet on the same snapshot), ties keeping their
 *   order, and an empty cell in the sorted column going to the block's end.
 * - Formulas are rewritten so that references keep naming places on the
 *   grid, as in Excel (rewriteFormulasForRowSort).
 *
 * A row is empty when none of its cells in the sheet's columns holds a value.
 */
export function planRowSort(i: {
  snapshot: SheetSnapshotV1;
  values: Readonly<Record<string, ComputedCellValue>>;
  colId: string;
  direction: 'asc' | 'desc';
  pinnedCount: number;
}): RowSortPlan {
  const { rows, cols, cells } = i.snapshot;
  const liveCols = new Set(cols);
  const withContent = new Set<string>();
  for (const [key, raw] of Object.entries(cells)) {
    if (raw === '') continue;
    const at = parseCellKey(key);
    if (at && liveCols.has(at.colId)) withContent.add(at.rowId);
  }

  let start = Math.min(rows.length, Math.max(0, i.pinnedCount));
  while (start < rows.length && !withContent.has(rows[start]!)) start += 1;
  let end = start;
  while (end < rows.length && withContent.has(rows[end]!)) end += 1;

  const dir: 1 | -1 = i.direction === 'asc' ? 1 : -1;
  const sorted = rows.slice(start, end)
    .map((rowId, index) => ({ rowId, index, value: i.values[cellKey(rowId, i.colId)] }))
    .sort((a, b) => compareComputedForSort(a.value, b.value, dir) || a.index - b.index)
    .map((entry) => entry.rowId);
  const next = [...rows.slice(0, start), ...sorted, ...rows.slice(end)];
  return { rows: next, formulaUpdates: rewriteFormulasForRowSort(cells, rows, next), block: { start, end } };
}

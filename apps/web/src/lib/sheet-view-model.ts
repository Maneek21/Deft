// View-local sort, filter, selection, and keyboard navigation model for Spreadsheets v1.
//
// Sort and filter are strictly view-local by default so one collaborator
// filtering or sorting never disrupts another collaborator's live viewport.
import {
  cellKey,
  columnIndexToLetter,
  formatA1RangeLabel,
  formatA1Ref,
  parseUserInputToRaw,
  SHEET_LIMITS,
  type ComputedCellValue,
  type SheetCommentAnchorInput,
  type SheetComputedV1,
  type SheetSnapshotV1,
} from '@deft/sheet-schema';

export type SortDirection = 'asc' | 'desc';

export type SheetSortSpec = {
  colId: string;
  direction: SortDirection;
  /** Whether row 0 is a heading and stays at the top. Left out, it is one while the sheet keeps it fixed. */
  preserveHeaderRow?: boolean;
};

export type ColumnFilterOp =
  | 'contains'
  | 'equals'
  | 'gt'
  | 'lt'
  | 'is_empty'
  | 'is_not_empty'
  | 'in';

export type ColumnFilter = {
  colId: string;
  op: ColumnFilterOp;
  value?: string;
  values?: string[];
};

export type SheetSelection = {
  anchorRow: number;
  anchorCol: number;
  focusRow: number;
  focusCol: number;
  /** Exact survivors of a range split or shortened by a peer. */
  members?: { rows: number[]; cols: number[] };
  /** The old cells are gone. Navigation or an explicit choice arms the new cell for editing. */
  replaced?: boolean;
};

export type NormalizedSelection = {
  minRow: number;
  maxRow: number;
  minCol: number;
  maxCol: number;
  rows: number[];
  cols: number[];
};

function span(a: number, b: number) {
  const start = Math.min(a, b);
  return Array.from({ length: Math.abs(a - b) + 1 }, (_, i) => start + i);
}

export function normalizeSelection(sel: SheetSelection): NormalizedSelection {
  const rows = sel.members?.rows ?? span(sel.anchorRow, sel.focusRow);
  const cols = sel.members?.cols ?? span(sel.anchorCol, sel.focusCol);
  return {
    minRow: rows[0]!, maxRow: rows[rows.length - 1]!, rows,
    minCol: cols[0]!, maxCol: cols[cols.length - 1]!, cols,
  };
}

type SelectionView = { snapshot: SheetSnapshotV1; visibleRowIndices: readonly number[] };

/** Translate the old visible positions through their IDs, including the interior of a range. */
export function followSelection(sel: SheetSelection, before: SelectionView, after: SelectionView): SheetSelection {
  const rowCount = after.visibleRowIndices.length;
  const colCount = after.snapshot.cols.length;
  const fallback = clampSelectionToView(sel, rowCount, colCount);
  if (!before.visibleRowIndices.length || !before.snapshot.cols.length) return fallback ?? sel;
  if (!fallback) {
    return { anchorRow: 0, anchorCol: 0, focusRow: 0, focusCol: 0, replaced: true };
  }
  const norm = normalizeSelection(sel);
  const rowPositions = new Map(after.visibleRowIndices.map((r, i) => [after.snapshot.rows[r]!, i]));
  const colPositions = new Map(after.snapshot.cols.map((c, i) => [c, i]));
  const row = (i: number) => rowPositions.get(before.snapshot.rows[before.visibleRowIndices[i]!]!);
  const col = (i: number) => colPositions.get(before.snapshot.cols[i]!);
  const rows = norm.rows.map(row).filter((i) => i !== undefined);
  const cols = norm.cols.map(col).filter((i) => i !== undefined);
  const anchorRow = row(sel.anchorRow) ?? rows[sel.anchorRow <= sel.focusRow ? 0 : rows.length - 1] ?? fallback.anchorRow;
  const anchorCol = col(sel.anchorCol) ?? cols[sel.anchorCol <= sel.focusCol ? 0 : cols.length - 1] ?? fallback.anchorCol;
  if (!rows.length || !cols.length) {
    return { anchorRow, anchorCol, focusRow: anchorRow, focusCol: anchorCol, replaced: true };
  }
  const focusRow = row(sel.focusRow) ?? rows[sel.anchorRow <= sel.focusRow ? rows.length - 1 : 0]!;
  const focusCol = col(sel.focusCol) ?? cols[sel.anchorCol <= sel.focusCol ? cols.length - 1 : 0]!;
  rows.sort((a, b) => a - b);
  cols.sort((a, b) => a - b);
  const rectangle = (indices: number[], a: number, b: number) =>
    indices.length === Math.abs(a - b) + 1 && indices[0] === Math.min(a, b) && indices.at(-1) === Math.max(a, b);
  const next = { anchorRow, anchorCol, focusRow, focusCol, replaced: sel.replaced };
  // A shortened rectangle also needs an explicit boundary: a paste sized for the
  // old range must not spill onto its new neighbours.
  if (!sel.members && rows.length === norm.rows.length && cols.length === norm.cols.length
    && rectangle(rows, anchorRow, focusRow) && rectangle(cols, anchorCol, focusCol)) return next;
  return { ...next, members: { rows, cols } };
}

export function isCellInSelection(row: number, col: number, sel: NormalizedSelection): boolean {
  return row >= sel.minRow && row <= sel.maxRow && col >= sel.minCol && col <= sel.maxCol
    && (sel.rows.length === sel.maxRow - sel.minRow + 1 || sel.rows.includes(row))
    && (sel.cols.length === sel.maxCol - sel.minCol + 1 || sel.cols.includes(col));
}

/** The addresses of the chosen cells, by the numbers their rows have in the sheet: a sorted or filtered view shows them in other places. */
export function formatSelectionLabel(sel: SheetSelection, visibleRowIndices: readonly number[]): string {
  const n = normalizeSelection(sel);
  let [first, last] = [Infinity, -Infinity];
  for (const place of n.rows) {
    const row = visibleRowIndices[place] ?? place;
    first = Math.min(first, row);
    last = Math.max(last, row);
  }
  if (n.rows.length !== last - first + 1 || n.cols.length !== n.maxCol - n.minCol + 1) {
    return `${n.rows.length * n.cols.length} cells`;
  }
  const start = formatA1Ref(first, n.minCol);
  if (first === last && n.minCol === n.maxCol) return start;
  return `${start}:${formatA1Ref(last, n.maxCol)}`;
}

export function columnHeaderLabel(colIndex: number, name?: string): string {
  const letter = columnIndexToLetter(colIndex);
  if (!name || name === letter) return letter;
  return `${letter} · ${name}`;
}

function matchesFilter(val: ComputedCellValue | undefined, filter: ColumnFilter): boolean {
  const isEmpty = !val || val.t === 'empty' || val.d.trim() === '';
  if (filter.op === 'is_empty') return isEmpty;
  if (filter.op === 'is_not_empty') return !isEmpty;

  const display = val ? val.d : '';
  const typed = filter.value ?? '';
  const needle = typed.toLowerCase();

  if (filter.op === 'contains') {
    return display.toLowerCase().includes(needle);
  }
  if (filter.op === 'equals') {
    // A number is found by its value however it is written, and by what the cell shows.
    return display.toLowerCase() === needle || (val?.t === 'number' && val.v === parseUserInputToRaw(typed));
  }
  if (filter.op === 'in') {
    const allowed = new Set((filter.values ?? []).map((v) => v.toLowerCase()));
    const rawVal = val?.t === 'string' ? val.v.toLowerCase() : display.toLowerCase();
    return allowed.has(display.toLowerCase()) || allowed.has(rawVal);
  }
  if (filter.op === 'gt' || filter.op === 'lt') {
    // Without a value yet it filters nothing, as "contains" does.
    if (typed.trim() === '') return true;
    if (isEmpty) return false;
    const read = parseUserInputToRaw(typed);
    const target = typeof read === 'number' ? read : Number(typed);
    if (!Number.isFinite(target)) return false;
    const cellNum = val?.t === 'number' ? val.v : Number(display.replace(/,/g, ''));
    if (!Number.isFinite(cellNum)) return false;
    return filter.op === 'gt' ? cellNum > target : cellNum < target;
  }
  return true;
}

function compareComputedForSort(a: ComputedCellValue | undefined, b: ComputedCellValue | undefined, dir: SortDirection): number {
  const aEmpty = !a || a.t === 'empty';
  const bEmpty = !b || b.t === 'empty';
  // Empty cells always sort to the bottom regardless of direction (Excel/Sheets convention).
  if (aEmpty && bEmpty) return 0;
  if (aEmpty) return 1;
  if (bEmpty) return -1;

  let cmp = 0;
  if (a.t === 'number' && b.t === 'number') {
    cmp = a.v - b.v;
  } else if (a.t === 'boolean' && b.t === 'boolean') {
    cmp = (a.v ? 1 : 0) - (b.v ? 1 : 0);
  } else {
    cmp = a.d.localeCompare(b.d, undefined, { numeric: true, sensitivity: 'base' });
  }
  return dir === 'asc' ? cmp : -cmp;
}

/**
 * Computes the ordered list of source row indices visible under the active
 * view-local filters and sort spec. Always returns a fresh array of indices
 * into `snapshot.rows`.
 */
export function computeVisibleRowIndices(
  snapshot: SheetSnapshotV1,
  computed: SheetComputedV1,
  filters: readonly ColumnFilter[],
  sort: SheetSortSpec | null,
): number[] {
  const rowCount = snapshot.rows.length;
  const preserveHeader = sort?.preserveHeaderRow ?? snapshot.meta.frozenRows > 0;
  const indices: number[] = [];

  for (let r = 0; r < rowCount; r += 1) {
    if (r === 0 && preserveHeader) {
      indices.push(0);
      continue;
    }
    const rowId = snapshot.rows[r]!;
    let pass = true;
    for (const f of filters) {
      const val = computed.values[cellKey(rowId, f.colId)];
      if (!matchesFilter(val, f)) {
        pass = false;
        break;
      }
    }
    if (pass) indices.push(r);
  }

  if (sort) {
    const startAt = preserveHeader && indices[0] === 0 ? 1 : 0;
    const sortable = indices.slice(startAt);
    sortable.sort((riA, riB) => {
      const valA = computed.values[cellKey(snapshot.rows[riA]!, sort.colId)];
      const valB = computed.values[cellKey(snapshot.rows[riB]!, sort.colId)];
      const cmp = compareComputedForSort(valA, valB, sort.direction);
      return cmp !== 0 ? cmp : riA - riB; // stable tie-break
    });
    return startAt === 1 ? [0, ...sortable] : sortable;
  }

  return indices;
}

export type MoveDirection = 'up' | 'down' | 'left' | 'right' | 'home' | 'end' | 'pageUp' | 'pageDown';

/** Moves or extends a grid selection cleanly clamped to `[0, rowCount) × [0, colCount)`. */
export function moveSelection(
  sel: SheetSelection,
  direction: MoveDirection,
  rowCount: number,
  colCount: number,
  opts: { extend?: boolean; pageSize?: number } = {},
): SheetSelection {
  if (rowCount <= 0 || colCount <= 0) return sel;
  const clampRow = (r: number) => Math.max(0, Math.min(rowCount - 1, r));
  const clampCol = (c: number) => Math.max(0, Math.min(colCount - 1, c));
  const page = opts.pageSize ?? 20;

  let nextRow = opts.extend ? sel.focusRow : sel.anchorRow;
  let nextCol = opts.extend ? sel.focusCol : sel.anchorCol;

  switch (direction) {
    case 'up': nextRow = clampRow(nextRow - 1); break;
    case 'down': nextRow = clampRow(nextRow + 1); break;
    case 'left': nextCol = clampCol(nextCol - 1); break;
    case 'right': nextCol = clampCol(nextCol + 1); break;
    case 'home': nextCol = 0; break;
    case 'end': nextCol = colCount - 1; break;
    case 'pageUp': nextRow = clampRow(nextRow - page); break;
    case 'pageDown': nextRow = clampRow(nextRow + page); break;
  }

  if (opts.extend) {
    return { anchorRow: sel.anchorRow, anchorCol: sel.anchorCol, focusRow: nextRow, focusCol: nextCol };
  }
  return { anchorRow: nextRow, anchorCol: nextCol, focusRow: nextRow, focusCol: nextCol };
}

/** Clamps a grid selection to `[0, rowCount) × [0, colCount)`, or returns null when the view is empty. */
export function clampSelectionToView(sel: SheetSelection, rowCount: number, colCount: number): SheetSelection | null {
  if (rowCount <= 0 || colCount <= 0) return null;
  const clampR = (r: number) => Math.max(0, Math.min(rowCount - 1, r));
  const clampC = (c: number) => Math.max(0, Math.min(colCount - 1, c));
  return {
    ...sel,
    anchorRow: clampR(sel.anchorRow),
    anchorCol: clampC(sel.anchorCol),
    focusRow: clampR(sel.focusRow),
    focusCol: clampC(sel.focusCol),
  };
}

/**
 * Inserts or replaces a formula A1 cell/range reference at `[selStart, selEnd]`
 * inside `draft` (or replaces an active drag-inserted span `[replaceSpan.start, replaceSpan.end]`).
 * Returns the updated draft and the inserted span `[insertStart, insertEnd]` so
 * subsequent range-drag moves update the exact inserted reference cleanly.
 */
export function insertOrReplaceFormulaRef(
  draft: string,
  selStart: number,
  selEnd: number,
  refText: string,
  replaceSpan?: { start: number; end: number } | null,
): { nextDraft: string; insertStart: number; insertEnd: number } {
  const start = Math.max(0, Math.min(draft.length, replaceSpan ? replaceSpan.start : selStart));
  const end = Math.max(start, Math.min(draft.length, replaceSpan ? replaceSpan.end : selEnd));
  const nextDraft = `${draft.slice(0, start)}${refText}${draft.slice(end)}`;
  return { nextDraft, insertStart: start, insertEnd: start + refText.length };
}

export type SheetCommentDraftResult =
  | {
      ok: true;
      draft: { block_id: string; anchor: SheetCommentAnchorInput; label: string };
    }
  | {
      ok: false;
      message: string;
    };

/**
 * Builds a corners-only spreadsheet comment draft from the current visible selection.
 * Under local sort/filter, refuses multi-row selections whose underlying rows are not
 * contiguous in `snapshot.rows` so server corner expansion never includes hidden/unselected rows.
 */
export function buildSheetCommentDraftFromSelection(
  snapshot: SheetSnapshotV1,
  visibleRowIndices: readonly number[],
  selection: SheetSelection,
): SheetCommentDraftResult {
  const norm = normalizeSelection(selection);
  if (norm.cols.length !== norm.maxCol - norm.minCol + 1) {
    return { ok: false, message: 'Select adjacent columns to comment on these cells.' };
  }
  const srcIndices: number[] = [];
  let minSrc = Infinity;
  let maxSrc = -Infinity;
  for (const vr of norm.rows) {
    const srcIdx = visibleRowIndices[vr];
    if (srcIdx === undefined || !snapshot.rows[srcIdx]) {
      return { ok: false, message: 'Select at least one cell to comment.' };
    }
    srcIndices.push(srcIdx);
    if (srcIdx < minSrc) minSrc = srcIdx;
    if (srcIdx > maxSrc) maxSrc = srcIdx;
  }
  if (srcIndices.length === 0) {
    return { ok: false, message: 'Select at least one cell to comment.' };
  }
  if (maxSrc - minSrc + 1 !== srcIndices.length) {
    return {
      ok: false,
      message: 'Clear the local sort or filter, or select a single row, to comment on these cells.',
    };
  }
  if (srcIndices.length > SHEET_LIMITS.maxCommentRows) {
    return {
      ok: false,
      message: `A comment can span at most ${SHEET_LIMITS.maxCommentRows} rows.`,
    };
  }
  const startRowId = snapshot.rows[minSrc]!;
  const endRowId = snapshot.rows[maxSrc]!;
  const startColId = snapshot.cols[norm.minCol];
  const endColId = snapshot.cols[norm.maxCol];
  if (!startColId || !endColId) {
    return { ok: false, message: 'Select at least one cell to comment.' };
  }
  return {
    ok: true,
    draft: {
      block_id: cellKey(startRowId, startColId),
      anchor: { kind: 'sheet_range', startRowId, endRowId, startColId, endColId },
      label: formatA1RangeLabel(minSrc, norm.minCol, maxSrc, norm.maxCol),
    },
  };
}

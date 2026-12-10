// View-local sort, filter, selection, and keyboard navigation model for Spreadsheets v1.
//
// Sort and filter are strictly view-local by default so one collaborator
// filtering or sorting never disrupts another collaborator's live viewport.
import {
  cellKey,
  columnIndexToLetter,
  formatA1RangeLabel,
  formatA1Ref,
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
  /** When true, row 0 is treated as a header and stays pinned at the top. */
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
};

export type NormalizedSelection = {
  minRow: number;
  maxRow: number;
  minCol: number;
  maxCol: number;
};

export function normalizeSelection(sel: SheetSelection): NormalizedSelection {
  return {
    minRow: Math.min(sel.anchorRow, sel.focusRow),
    maxRow: Math.max(sel.anchorRow, sel.focusRow),
    minCol: Math.min(sel.anchorCol, sel.focusCol),
    maxCol: Math.max(sel.anchorCol, sel.focusCol),
  };
}

export function isCellInSelection(row: number, col: number, sel: NormalizedSelection): boolean {
  return row >= sel.minRow && row <= sel.maxRow && col >= sel.minCol && col <= sel.maxCol;
}

export function formatSelectionLabel(sel: SheetSelection): string {
  const n = normalizeSelection(sel);
  const start = formatA1Ref(n.minRow, n.minCol);
  if (n.minRow === n.maxRow && n.minCol === n.maxCol) return start;
  return `${start}:${formatA1Ref(n.maxRow, n.maxCol)}`;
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
  const needle = (filter.value ?? '').toLowerCase();

  if (filter.op === 'contains') {
    return display.toLowerCase().includes(needle);
  }
  if (filter.op === 'equals') {
    return display.toLowerCase() === needle;
  }
  if (filter.op === 'in') {
    const allowed = new Set((filter.values ?? []).map((v) => v.toLowerCase()));
    const rawVal = val?.t === 'string' ? val.v.toLowerCase() : display.toLowerCase();
    return allowed.has(display.toLowerCase()) || allowed.has(rawVal);
  }
  if (filter.op === 'gt' || filter.op === 'lt') {
    const target = Number(filter.value);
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
  const preserveHeader = sort?.preserveHeaderRow ?? (filters.length > 0);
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
    return { ...sel, focusRow: nextRow, focusCol: nextCol };
  }
  return { anchorRow: nextRow, anchorCol: nextCol, focusRow: nextRow, focusCol: nextCol };
}

/** Clamps a grid selection to `[0, rowCount) × [0, colCount)`, or returns null when the view is empty. */
export function clampSelectionToView(sel: SheetSelection, rowCount: number, colCount: number): SheetSelection | null {
  if (rowCount <= 0 || colCount <= 0) return null;
  const clampR = (r: number) => Math.max(0, Math.min(rowCount - 1, r));
  const clampC = (c: number) => Math.max(0, Math.min(colCount - 1, c));
  return {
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
  const srcIndices: number[] = [];
  let minSrc = Infinity;
  let maxSrc = -Infinity;
  for (let vr = norm.minRow; vr <= norm.maxRow; vr += 1) {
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

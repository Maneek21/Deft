// Stable cell/range comment anchor creation & resolution for Spreadsheets v1 (spec §4).
//
// Every spreadsheet comment uses consistent explicit member-set semantics:
// the anchored cells at any point in time are the Cartesian product
// `surviving(rowIds) × surviving(colIds)`. Clients submit only corner IDs;
// the server derives `rowIds` (<= 500), `colIds` (<= 50), `blockId`, and `label`.
import { cellKey, formatA1Ref } from './ids.js';
import { SHEET_LIMITS } from './limits.js';
import type { SheetCommentAnchor } from './types.js';

export const MAX_ANCHOR_ROW_IDS = SHEET_LIMITS.maxCommentRows;

export type SheetCommentCorners = {
  startRowId: string;
  endRowId: string;
  startColId: string;
  endColId: string;
};

/** Client-submitted corners-only spreadsheet comment anchor payload (spec §4.1). */
export type SheetCommentAnchorInput = SheetCommentCorners & Pick<SheetCommentAnchor, 'kind'>;

export type BuildSheetAnchorResult =
  | {
      ok: true;
      blockId: string;
      anchor: SheetCommentAnchor;
    }
  | {
      ok: false;
      code: 'CELL_NOT_FOUND' | 'COMMENT_RANGE_TOO_LARGE';
      message: string;
    };

export type ResolvedSheetAnchor =
  | {
      orphaned: true;
      label: string;
    }
  | {
      orphaned: false;
      minRow: number;
      maxRow: number;
      minCol: number;
      maxCol: number;
      badgeRow: number;
      badgeCol: number;
      survivingRowIds: string[];
      survivingColIds: string[];
      survivingRowIndices: number[];
      survivingColIndices: number[];
      /** Current A1 label after inserts, deletes, or sorts (e.g. "B6" or "B6:D8"). */
      label: string;
    };

export function formatA1RangeLabel(minRow: number, minCol: number, maxRow: number, maxCol: number): string {
  const start = formatA1Ref(minRow, minCol);
  if (minRow === maxRow && minCol === maxCol) return start;
  return `${start}:${formatA1Ref(maxRow, maxCol)}`;
}

/**
 * Server-side anchor derivation from client-submitted corner IDs (spec §4.1).
 * Verifies all four corners exist (`CELL_NOT_FOUND`), enforces the 500-row cap
 * (`COMMENT_RANGE_TOO_LARGE`), and derives exact ordered `rowIds` & `colIds`.
 */
export function buildSheetCommentAnchorFromCorners(
  rows: readonly string[],
  cols: readonly string[],
  corners: SheetCommentCorners,
): BuildSheetAnchorResult {
  const rStart = rows.indexOf(corners.startRowId);
  const rEnd = rows.indexOf(corners.endRowId);
  const cStart = cols.indexOf(corners.startColId);
  const cEnd = cols.indexOf(corners.endColId);

  if (rStart < 0 || rEnd < 0 || cStart < 0 || cEnd < 0) {
    return {
      ok: false,
      code: 'CELL_NOT_FOUND',
      message: 'That cell or range is not in the spreadsheet',
    };
  }

  const minRow = Math.min(rStart, rEnd);
  const maxRow = Math.max(rStart, rEnd);
  const minCol = Math.min(cStart, cEnd);
  const maxCol = Math.max(cStart, cEnd);

  const rowCount = maxRow - minRow + 1;
  const colCount = maxCol - minCol + 1;
  if (rowCount > MAX_ANCHOR_ROW_IDS || colCount > SHEET_LIMITS.maxCols) {
    return {
      ok: false,
      code: 'COMMENT_RANGE_TOO_LARGE',
      message: `A spreadsheet comment can span at most ${MAX_ANCHOR_ROW_IDS} rows`,
    };
  }

  const startRowId = rows[minRow]!;
  const endRowId = rows[maxRow]!;
  const startColId = cols[minCol]!;
  const endColId = cols[maxCol]!;

  return {
    ok: true,
    blockId: cellKey(startRowId, startColId),
    anchor: {
      kind: 'sheet_range',
      startRowId,
      endRowId,
      startColId,
      endColId,
      rowIds: rows.slice(minRow, maxRow + 1),
      colIds: cols.slice(minCol, maxCol + 1),
      label: formatA1RangeLabel(minRow, minCol, maxRow, maxCol),
    },
  };
}

/** Creates a validated `SheetCommentAnchor` from 0-based grid coordinates (enforces <= 500 rows). */
export function createSheetCommentAnchor(
  rows: readonly string[],
  cols: readonly string[],
  range: { startRow: number; endRow: number; startCol: number; endCol: number },
): SheetCommentAnchor | null {
  const minRow = Math.min(range.startRow, range.endRow);
  const maxRow = Math.max(range.startRow, range.endRow);
  const minCol = Math.min(range.startCol, range.endCol);
  const maxCol = Math.max(range.startCol, range.endCol);

  if (minRow < 0 || maxRow >= rows.length || minCol < 0 || maxCol >= cols.length) {
    return null;
  }
  const built = buildSheetCommentAnchorFromCorners(rows, cols, {
    startRowId: rows[minRow]!,
    endRowId: rows[maxRow]!,
    startColId: cols[minCol]!,
    endColId: cols[maxCol]!,
  });
  return built.ok ? built.anchor : null;
}

/**
 * Resolves a stored `SheetCommentAnchor` against the current row and column
 * orders using pure explicit member-set semantics (`surviving(rowIds) × surviving(colIds)`):
 * - Inserts above/left shift resolved indices & A1 label automatically.
 * - Inserts inside a multi-row range do NOT retroactively add the new row/col to the member set.
 * - Permanent sort keeps the comment pinned to its exact surviving member rows.
 * - Deleting some rows/cols shrinks to surviving members; deleting all rows or all cols sets `orphaned: true`.
 * - Version restore bringing deleted IDs back re-anchors automatically.
 */
export function resolveSheetCommentAnchor(
  anchor: Pick<SheetCommentAnchor, 'startRowId' | 'endRowId' | 'startColId' | 'endColId' | 'colIds' | 'label'> & {
    rowIds?: readonly string[];
  },
  rows: readonly string[],
  cols: readonly string[],
): ResolvedSheetAnchor {
  const rowIndex = new Map<string, number>(rows.map((id, i) => [id, i]));
  const colIndex = new Map<string, number>(cols.map((id, i) => [id, i]));

  const candidateCols = anchor.colIds.length > 0
    ? anchor.colIds
    : anchor.startColId === anchor.endColId
      ? [anchor.startColId]
      : [anchor.startColId, anchor.endColId];

  const seenCols = new Set<string>();
  const survivingCols: Array<{ id: string; idx: number }> = [];
  for (const cId of candidateCols) {
    if (seenCols.has(cId)) continue;
    seenCols.add(cId);
    const idx = colIndex.get(cId);
    if (idx !== undefined) survivingCols.push({ id: cId, idx });
  }
  if (survivingCols.length === 0) {
    return { orphaned: true, label: anchor.label };
  }
  survivingCols.sort((a, b) => a.idx - b.idx);

  const candidateRows = anchor.rowIds && anchor.rowIds.length > 0
    ? anchor.rowIds
    : anchor.startRowId === anchor.endRowId
      ? [anchor.startRowId]
      : [anchor.startRowId, anchor.endRowId];

  const seenRows = new Set<string>();
  const survivingRows: Array<{ id: string; idx: number }> = [];
  for (const rId of candidateRows) {
    if (seenRows.has(rId)) continue;
    seenRows.add(rId);
    const idx = rowIndex.get(rId);
    if (idx !== undefined) survivingRows.push({ id: rId, idx });
  }
  if (survivingRows.length === 0) {
    return { orphaned: true, label: anchor.label };
  }
  survivingRows.sort((a, b) => a.idx - b.idx);

  const minRow = survivingRows[0]!.idx;
  const maxRow = survivingRows[survivingRows.length - 1]!.idx;
  const minCol = survivingCols[0]!.idx;
  const maxCol = survivingCols[survivingCols.length - 1]!.idx;

  return {
    orphaned: false,
    minRow,
    maxRow,
    minCol,
    maxCol,
    badgeRow: minRow,
    badgeCol: minCol,
    survivingRowIds: survivingRows.map((r) => r.id),
    survivingColIds: survivingCols.map((c) => c.id),
    survivingRowIndices: survivingRows.map((r) => r.idx),
    survivingColIndices: survivingCols.map((c) => c.idx),
    label: formatA1RangeLabel(minRow, minCol, maxRow, maxCol),
  };
}

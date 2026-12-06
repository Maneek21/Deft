// Stable cell/range comment anchor creation & resolution for Spreadsheets v1 (spec §4).
import { formatA1Ref } from './ids.js';
import type { SheetCommentAnchor } from './types.js';

export const MAX_ANCHOR_ROW_IDS = 200;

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
      survivingRowIds: string[];
      survivingColIds: string[];
      /** Current A1 label after inserts, deletes, or sorts (e.g. "B6" or "B6:D8"). */
      label: string;
    };

export function formatA1RangeLabel(minRow: number, minCol: number, maxRow: number, maxCol: number): string {
  const start = formatA1Ref(minRow, minCol);
  if (minRow === maxRow && minCol === maxCol) return start;
  return `${start}:${formatA1Ref(maxRow, maxCol)}`;
}

/** Creates a validated `SheetCommentAnchor` from 0-based grid coordinates. */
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

  const startRowId = rows[minRow]!;
  const endRowId = rows[maxRow]!;
  const startColId = cols[minCol]!;
  const endColId = cols[maxCol]!;

  const rowCount = maxRow - minRow + 1;
  const rowIds = rowCount <= MAX_ANCHOR_ROW_IDS ? rows.slice(minRow, maxRow + 1) : undefined;
  const colIds = cols.slice(minCol, maxCol + 1);

  return {
    kind: 'sheet_range',
    startRowId,
    endRowId,
    startColId,
    endColId,
    ...(rowIds ? { rowIds } : {}),
    colIds,
    label: formatA1RangeLabel(minRow, minCol, maxRow, maxCol),
  };
}

/**
 * Resolves a stored `SheetCommentAnchor` against the current row and column
 * orders.
 * - Inserts above/below shift the resolved A1 label automatically.
 * - Inserts inside a multi-row range expand the bounding box naturally.
 * - Deleting some rows/cols from a multi-cell range shrinks it to surviving members.
 * - Deleting all anchored rows or all anchored cols marks `orphaned: true`.
 * - Version restore bringing deleted IDs back re-anchors automatically.
 */
export function resolveSheetCommentAnchor(
  anchor: SheetCommentAnchor,
  rows: readonly string[],
  cols: readonly string[],
): ResolvedSheetAnchor {
  const rowIndex = new Map<string, number>(rows.map((id, i) => [id, i]));
  const colIndex = new Map<string, number>(cols.map((id, i) => [id, i]));

  // Resolve surviving columns
  const candidateCols = anchor.colIds.length > 0
    ? anchor.colIds
    : anchor.startColId === anchor.endColId
      ? [anchor.startColId]
      : [anchor.startColId, anchor.endColId];

  const survivingCols: Array<{ id: string; idx: number }> = [];
  for (const cId of candidateCols) {
    const idx = colIndex.get(cId);
    if (idx !== undefined) survivingCols.push({ id: cId, idx });
  }
  if (survivingCols.length === 0) {
    return { orphaned: true, label: anchor.label };
  }
  survivingCols.sort((a, b) => a.idx - b.idx);
  const minCol = survivingCols[0]!.idx;
  const maxCol = survivingCols[survivingCols.length - 1]!.idx;

  // Resolve surviving rows
  let minRow: number;
  let maxRow: number;
  let survivingRowIds: string[];

  if (anchor.rowIds && anchor.rowIds.length > 0) {
    const survivingRows: Array<{ id: string; idx: number }> = [];
    for (const rId of anchor.rowIds) {
      const idx = rowIndex.get(rId);
      if (idx !== undefined) survivingRows.push({ id: rId, idx });
    }
    if (survivingRows.length === 0) {
      return { orphaned: true, label: anchor.label };
    }
    survivingRows.sort((a, b) => a.idx - b.idx);
    minRow = survivingRows[0]!.idx;
    maxRow = survivingRows[survivingRows.length - 1]!.idx;
    survivingRowIds = survivingRows.map((r) => r.id);
  } else {
    const iStart = rowIndex.get(anchor.startRowId);
    const iEnd = rowIndex.get(anchor.endRowId);
    if (iStart === undefined && iEnd === undefined) {
      return { orphaned: true, label: anchor.label };
    }
    if (iStart !== undefined && iEnd !== undefined) {
      minRow = Math.min(iStart, iEnd);
      maxRow = Math.max(iStart, iEnd);
    } else {
      const only = iStart ?? iEnd!;
      minRow = only;
      maxRow = only;
    }
    survivingRowIds = rows.slice(minRow, maxRow + 1);
  }

  return {
    orphaned: false,
    minRow,
    maxRow,
    minCol,
    maxCol,
    survivingRowIds,
    survivingColIds: survivingCols.map((c) => c.id),
    label: formatA1RangeLabel(minRow, minCol, maxRow, maxCol),
  };
}

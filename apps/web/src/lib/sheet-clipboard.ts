// Copy/paste serialization (TSV + internal formula-preserving payload) for Spreadsheets v1.
import {
  a1ToCanonical,
  canonicalToA1,
  cellKey,
  generateColId,
  generateRowId,
  parseUserInputToRaw,
  SHEET_LIMITS,
  shiftFormulaRefs,
  withoutNullCharacters,
  type CellRawValue,
  type SheetComputedV1,
  type SheetSnapshotV1,
} from '@deft/sheet-schema';
import { normalizeSelection, type SheetSelection } from './sheet-view-model';

export const DEFT_SHEET_CLIPBOARD_MIME = 'application/x-deft-sheet-cells';

export type InternalClipboardPayload = {
  v: 1;
  originRow: number;
  originCol: number;
  /** Actual snapshot source row index for each row in `matrix` (handles sorted/filtered views). */
  sourceRowIndices: number[];
  /** A peer may have moved columns between selected ones. */
  sourceColIndices?: number[];
  /** Row-major 2D matrix of raw values (formulas expressed in A1 notation). */
  matrix: Array<Array<CellRawValue | null>>;
};

function escapeTsvCell(text: string): string {
  if (/[\t\r\n"]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/**
 * Serializes the selected cells into both plain TSV (formatted display values
 * for pasting into external apps) and an internal formula-preserving payload
 * (A1 formulas + origin coordinates so in-sheet paste shifts relative refs).
 */
export function serializeSelectionForClipboard(
  snapshot: SheetSnapshotV1,
  computed: SheetComputedV1,
  selection: SheetSelection,
  visibleRowIndices: readonly number[],
): { tsv: string; internal: InternalClipboardPayload } {
  const norm = normalizeSelection(selection);
  const rowIndexMap = new Map<string, number>(snapshot.rows.map((id, i) => [id, i]));
  const colIndexMap = new Map<string, number>(snapshot.cols.map((id, i) => [id, i]));

  const tsvRows: string[] = [];
  const matrix: Array<Array<CellRawValue | null>> = [];
  const sourceRowIndices: number[] = [];

  const firstSourceRow = visibleRowIndices[norm.minRow] ?? norm.minRow;

  for (const vr of norm.rows) {
    const srcRow = visibleRowIndices[vr];
    if (srcRow === undefined) continue;
    const rowId = snapshot.rows[srcRow];
    if (!rowId) continue;

    const tsvCols: string[] = [];
    const rawCols: Array<CellRawValue | null> = [];
    for (const c of norm.cols) {
      const colId = snapshot.cols[c];
      if (!colId) continue;
      const key = cellKey(rowId, colId);
      const comp = computed.values[key];
      tsvCols.push(escapeTsvCell(comp ? comp.d : ''));

      const raw = snapshot.cells[key];
      if (raw === undefined) {
        rawCols.push(null);
      } else if (typeof raw === 'string' && raw.startsWith('=')) {
        rawCols.push(canonicalToA1(raw, rowIndexMap, colIndexMap));
      } else {
        rawCols.push(raw);
      }
    }
    tsvRows.push(tsvCols.join('\t'));
    matrix.push(rawCols);
    sourceRowIndices.push(srcRow);
  }

  return {
    tsv: tsvRows.join('\n'),
    internal: {
      v: 1,
      originRow: firstSourceRow,
      originCol: norm.minCol,
      sourceRowIndices,
      ...(selection.members ? { sourceColIndices: norm.cols } : {}),
      matrix,
    },
  };
}

/** Parses RFC-4180-style TSV clipboard text (supporting quoted multiline cells). */
export function parseTsvMatrix(text: string): string[][] {
  if (text === '') return [];
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const trimmed = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (trimmed[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field === '') {
      inQuotes = true;
    } else if (ch === '\t') {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field);
  rows.push(row);
  return rows;
}

export type PastePlanResult =
  | {
      ok: true;
      updates: Record<string, CellRawValue | null>;
      endVisibleRow: number;
      endCol: number;
      /** New rows and columns the paste needs at the end of the sheet, by id. */
      grow: { rows: string[]; cols: string[] };
    }
  | {
      ok: false;
      reason: 'CELL_LIMIT_EXCEEDED' | 'FORMULA_TOO_LONG' | 'CELL_TOO_LONG' | 'NO_ROOM';
      message: string;
    };

/** "3 rows and 1 column", without the part that is nothing. */
export function countRowsAndCols(rows: number, cols: number): string {
  const count = (n: number, one: string) => (n > 0 ? [`${n.toLocaleString('en-US')} ${one}${n === 1 ? '' : 's'}`] : []);
  return [...count(rows, 'row'), ...count(cols, 'column')].join(' and ');
}

function noRoomMessage(rows: number, cols: number, filteredOrSorted: boolean): string {
  const doNotFit = (r: number, c: number) => `${countRowsAndCols(r, c)} ${r + c === 1 ? 'does' : 'do'} not fit`;
  if (rows > 0 && filteredOrSorted) {
    return [
      `Nothing was pasted: ${doNotFit(rows, 0)} below the rows shown${cols > 0 ? `, and ${doNotFit(0, cols)}` : ''}.`,
      'Reset the view to see every row in its own order, then paste again.',
      ...(cols > 0 ? [`A sheet has at most ${SHEET_LIMITS.maxCols} columns. Copy fewer cells, or paste further left.`] : []),
    ].join(' ');
  }
  const limits = countRowsAndCols(rows > 0 ? SHEET_LIMITS.maxRows : 0, cols > 0 ? SHEET_LIMITS.maxCols : 0);
  const where = [...(rows > 0 ? ['higher up'] : []), ...(cols > 0 ? ['further left'] : [])].join(' or ');
  return `Nothing was pasted: ${doNotFit(rows, cols)}. A sheet has at most ${limits}. Copy fewer cells, or paste ${where}.`;
}

/**
 * Computes the cell mutations for pasting either an internal formula-carrying
 * payload or external TSV text starting at `(targetVisibleRow, targetCol)`.
 * Every cell that holds something is written, on new rows and columns where the
 * sheet ends too early, or the paste is refused: it is never written in part.
 */
export function buildPastePlan(args: {
  snapshot: SheetSnapshotV1;
  visibleRowIndices: readonly number[];
  targetVisibleRow: number;
  targetCol: number;
  targetMembers?: SheetSelection['members'];
  text: string;
  internal?: InternalClipboardPayload | null;
  /** A new row has no place of its own in a filtered or sorted view, so none is added there. */
  filteredOrSorted?: boolean;
}): PastePlanResult {
  const { targetVisibleRow, targetCol, targetMembers, text, internal, filteredOrSorted = false } = args;
  const matrix: Array<Array<CellRawValue | null>> = internal
    ? internal.matrix
    : parseTsvMatrix(text).map((row) => row.map((s) => s));

  if (matrix.length === 0) {
    return { ok: true, updates: {}, endVisibleRow: targetVisibleRow, endCol: targetCol, grow: { rows: [], cols: [] } };
  }

  // Blank cells past the end of the sheet need no room.
  let height = 0;
  let width = 0;
  matrix.forEach((row, dr) => row.forEach((value, dc) => {
    if (value === null || value === undefined || value === '') return;
    height = dr + 1;
    width = Math.max(width, dc + 1);
  }));
  const { rows: oldRows, cols: oldCols } = args.snapshot;
  const grow: { rows: string[]; cols: string[] } = { rows: [], cols: [] };
  if (targetMembers) {
    if (matrix.length > targetMembers.rows.length || matrix.some((row) => row.length > targetMembers.cols.length)) {
      return { ok: false, reason: 'NO_ROOM', message: 'The selection changed. Select where to paste again.' };
    }
  } else {
    const moreRows = Math.max(0, targetVisibleRow + height - args.visibleRowIndices.length);
    const moreCols = Math.max(0, targetCol + width - oldCols.length);
    const overRows = filteredOrSorted ? moreRows : Math.max(0, oldRows.length + moreRows - SHEET_LIMITS.maxRows);
    const overCols = Math.max(0, oldCols.length + moreCols - SHEET_LIMITS.maxCols);
    if (overRows > 0 || overCols > 0) {
      return { ok: false, reason: 'NO_ROOM', message: noRoomMessage(overRows, overCols, filteredOrSorted) };
    }
    const rowIds = new Set(oldRows);
    const colIds = new Set(oldCols);
    while (grow.rows.length < moreRows) { const id = generateRowId(rowIds); rowIds.add(id); grow.rows.push(id); }
    while (grow.cols.length < moreCols) { const id = generateColId(colIds); colIds.add(id); grow.cols.push(id); }
  }
  // The sheet as it will be, so that formulas can name the new cells too.
  const snapshot = { ...args.snapshot, rows: [...oldRows, ...grow.rows], cols: [...oldCols, ...grow.cols] };
  const visibleRowIndices = [...args.visibleRowIndices, ...grow.rows.map((_, i) => oldRows.length + i)];

  const updates: Record<string, CellRawValue | null> = {};
  let maxVR = targetVisibleRow;
  let maxC = targetCol;

  let existingPopulated = Object.keys(snapshot.cells).length;

  for (let dr = 0; dr < matrix.length; dr += 1) {
    const vr = targetMembers ? targetMembers.rows[dr]! : targetVisibleRow + dr;
    const srcRow = visibleRowIndices[vr];
    // Only blank rows are left past the end.
    if (srcRow === undefined || srcRow >= snapshot.rows.length) continue;
    const rowId = snapshot.rows[srcRow]!;
    const srcMatrixRow = matrix[dr]!;

    for (let dc = 0; dc < srcMatrixRow.length; dc += 1) {
      const c = targetMembers ? targetMembers.cols[dc]! : targetCol + dc;
      if (c >= snapshot.cols.length) continue;
      const colId = snapshot.cols[c]!;
      const colMeta = snapshot.colMeta[colId];
      const key = cellKey(rowId, colId);
      const copied = srcMatrixRow[dc];
      const val = typeof copied === 'string' ? withoutNullCharacters(copied) : copied;

      let nextRaw: CellRawValue | null;
      if (val === null || val === undefined || val === '') {
        nextRaw = null;
      } else if (internal && typeof val === 'string' && val.startsWith('=')) {
        const srcRowOrigin = internal.sourceRowIndices?.[dr] ?? (internal.originRow + dr);
        const deltaRow = srcRow - srcRowOrigin;
        const deltaCol = c - (internal.sourceColIndices?.[dc] ?? (internal.originCol + dc));
        const shifted = shiftFormulaRefs(val, deltaRow, deltaCol, snapshot.rows.length, snapshot.cols.length);
        nextRaw = a1ToCanonical(shifted, snapshot.rows, snapshot.cols);
      } else if (internal) {
        // Internal payload already holds canonical raw primitives (preserving escaped literals `'=...` and leading-zero strings).
        nextRaw = val;
      } else if (typeof val === 'string') {
        const parsed = parseUserInputToRaw(val, colMeta);
        nextRaw = typeof parsed === 'string' && parsed.startsWith('=')
          ? a1ToCanonical(parsed, snapshot.rows, snapshot.cols)
          : parsed;
      } else {
        nextRaw = val;
      }

      if (typeof nextRaw === 'string' && nextRaw.startsWith('=') && nextRaw.length > SHEET_LIMITS.maxFormulaChars) {
        return {
          ok: false,
          reason: 'FORMULA_TOO_LONG',
          message: `Pasted formula exceeds the ${SHEET_LIMITS.maxFormulaChars.toLocaleString()} character limit.`,
        };
      }
      if (typeof nextRaw === 'string' && nextRaw.length > SHEET_LIMITS.maxCellChars) {
        return {
          ok: false,
          reason: 'CELL_TOO_LONG',
          message: `Pasted cell text exceeds the ${SHEET_LIMITS.maxCellChars.toLocaleString()} character limit.`,
        };
      }

      const wasPopulated = snapshot.cells[key] !== undefined;
      const willBePopulated = nextRaw !== null;
      if (!wasPopulated && willBePopulated) existingPopulated += 1;
      else if (wasPopulated && !willBePopulated) existingPopulated -= 1;

      updates[key] = nextRaw;
      maxVR = Math.max(maxVR, vr);
      maxC = Math.max(maxC, c);
    }
  }

  if (existingPopulated > SHEET_LIMITS.maxPopulatedCells) {
    return {
      ok: false,
      reason: 'CELL_LIMIT_EXCEEDED',
      message: `Paste would exceed the ${SHEET_LIMITS.maxPopulatedCells.toLocaleString()} populated cell limit.`,
    };
  }

  return { ok: true, updates, endVisibleRow: maxVR, endCol: maxC, grow };
}

// Structured snapshot diff for Spreadsheets v1 version compare (spec §5).
import { evaluateSheet } from './formula/evaluator.js';
import { canonicalToA1 } from './formula/refs.js';
import { formatA1Ref, parseCellKey } from './ids.js';
import { SHEET_LIMITS } from './limits.js';
import { isFormulaRaw } from './types.js';
import type {
  CellRawValue,
  ColumnMeta,
  SheetComputedV1,
  SheetSnapshotV1,
} from './types.js';

export const MAX_SHEET_DIFF_CELLS = 500;

export type SheetColumnDiff = {
  colId: string;
  change: 'added' | 'removed' | 'changed';
  before: ColumnMeta | null;
  after: ColumnMeta | null;
};

export type SheetCellDiff = {
  cellKey: string;
  cellRef: string;
  rowId: string;
  colId: string;
  change: 'added' | 'removed' | 'changed';
  beforeRaw: CellRawValue | null;
  afterRaw: CellRawValue | null;
  beforeDisplay: string;
  afterDisplay: string;
};

export type SheetSnapshotDiff = {
  addedRows: string[];
  removedRows: string[];
  addedCols: string[];
  removedCols: string[];
  columnChanges: SheetColumnDiff[];
  cellChanges: SheetCellDiff[];
  totalCellChanges: number;
  truncated: boolean;
};

function formatRawForDiff(
  raw: CellRawValue | undefined,
  rowIndex: ReadonlyMap<string, number>,
  colIndex: ReadonlyMap<string, number>,
): CellRawValue | null {
  if (raw === undefined) return null;
  if (typeof raw === 'string' && raw.startsWith('=')) {
    return canonicalToA1(raw, rowIndex, colIndex);
  }
  return raw;
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, idx) => deepEqualJson(v, b[idx]));
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj).filter((k) => aObj[k] !== undefined);
  const bKeys = Object.keys(bObj).filter((k) => bObj[k] !== undefined);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((k) => k in bObj && deepEqualJson(aObj[k], bObj[k]));
}

/**
 * Full ordered equality of two spreadsheet snapshots: compares sheet metadata
 * (frozenRows/frozenCols), exact row order, exact column order, column metadata,
 * and every populated cell raw value. Used by History Restore checks so permanent
 * sorts, column reorders, and sheet-meta edits are never treated as "Same as current".
 */
export function sameSheetSnapshots(a: SheetSnapshotV1, b: SheetSnapshotV1): boolean {
  if (
    a.meta.formatVersion !== b.meta.formatVersion
    || a.meta.frozenRows !== b.meta.frozenRows
    || a.meta.frozenCols !== b.meta.frozenCols
  ) {
    return false;
  }
  if (a.rows.length !== b.rows.length) return false;
  for (let i = 0; i < a.rows.length; i += 1) {
    if (a.rows[i] !== b.rows[i]) return false;
  }
  if (a.cols.length !== b.cols.length) return false;
  for (let i = 0; i < a.cols.length; i += 1) {
    if (a.cols[i] !== b.cols[i]) return false;
  }
  for (const colId of a.cols) {
    if (!deepEqualJson(a.colMeta[colId] ?? null, b.colMeta[colId] ?? null)) return false;
  }
  const aCellKeys = Object.keys(a.cells).filter((k) => a.cells[k] !== undefined);
  const bCellKeys = Object.keys(b.cells).filter((k) => b.cells[k] !== undefined);
  if (aCellKeys.length !== bCellKeys.length) return false;
  for (const k of aCellKeys) {
    if (a.cells[k] !== b.cells[k]) return false;
  }
  return true;
}

export function diffSheetSnapshots(
  from: SheetSnapshotV1,
  to: SheetSnapshotV1,
  opts: {
    fromComputed?: SheetComputedV1;
    toComputed?: SheetComputedV1;
    maxChanges?: number;
    maxDurationMs?: number;
    /** The workspace's, for the TODAY() and NOW() of values worked out here. */
    timeZone?: string;
    /** Optional predicate applied BEFORE the `maxChanges` cap (e.g. `agents_only=1`). */
    filterCellKey?: (key: string) => boolean;
  } = {},
): SheetSnapshotDiff {
  const maxChanges = opts.maxChanges ?? MAX_SHEET_DIFF_CELLS;
  const evalOpts = { timeZone: opts.timeZone, maxDurationMs: opts.maxDurationMs ?? SHEET_LIMITS.maxServerEvalMs };
  const fromComp = opts.fromComputed ?? evaluateSheet(from, evalOpts);
  const toComp = opts.toComputed ?? evaluateSheet(to, evalOpts);

  const fromRowSet = new Set(from.rows);
  const toRowSet = new Set(to.rows);
  const addedRows = to.rows.filter((r) => !fromRowSet.has(r));
  const removedRows = from.rows.filter((r) => !toRowSet.has(r));

  const rowsReordered = addedRows.length === 0 && removedRows.length === 0
    && from.rows.some((id, i) => id !== to.rows[i]);

  const fromColSet = new Set(from.cols);
  const toColSet = new Set(to.cols);
  const addedCols = to.cols.filter((c) => !fromColSet.has(c));
  const removedCols = from.cols.filter((c) => !toColSet.has(c));

  const columnChanges: SheetColumnDiff[] = [];
  for (const colId of addedCols) {
    columnChanges.push({ colId, change: 'added', before: null, after: to.colMeta[colId] ?? null });
  }
  for (const colId of removedCols) {
    columnChanges.push({ colId, change: 'removed', before: from.colMeta[colId] ?? null, after: null });
  }
  for (const colId of to.cols) {
    if (!fromColSet.has(colId)) continue;
    const before = from.colMeta[colId] ?? null;
    const after = to.colMeta[colId] ?? null;
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      columnChanges.push({ colId, change: 'changed', before, after });
    }
  }

  const fromRowIdx = new Map(from.rows.map((id, i) => [id, i]));
  const fromColIdx = new Map(from.cols.map((id, i) => [id, i]));
  const toRowIdx = new Map(to.rows.map((id, i) => [id, i]));
  const toColIdx = new Map(to.cols.map((id, i) => [id, i]));

  const allKeys = new Set<string>([...Object.keys(from.cells), ...Object.keys(to.cells)]);
  const cellChanges: SheetCellDiff[] = [];
  let totalCellChanges = 0;

  for (const key of allKeys) {
    const beforeRawVal = from.cells[key];
    const afterRawVal = to.cells[key];
    const beforeDisp = fromComp.values[key]?.d ?? '';
    const afterDisp = toComp.values[key]?.d ?? '';
    if (beforeRawVal === afterRawVal && beforeDisp === afterDisp) continue;
    if (opts.filterCellKey && !opts.filterCellKey(key)) continue;

    // Sorting can rewrite stable references without changing a stationary formula or its result.
    if (rowsReordered && beforeDisp === afterDisp && isFormulaRaw(beforeRawVal) && isFormulaRaw(afterRawVal)) {
      const cell = parseCellKey(key);
      if (cell && fromRowIdx.get(cell.rowId) === toRowIdx.get(cell.rowId)
        && fromColIdx.get(cell.colId) === toColIdx.get(cell.colId)
        && deepEqualJson(fromComp.values[key], toComp.values[key])
        && canonicalToA1(beforeRawVal, fromRowIdx, fromColIdx) === canonicalToA1(afterRawVal, toRowIdx, toColIdx)) continue;
    }

    totalCellChanges += 1;
    if (cellChanges.length >= maxChanges) continue;

    const parsed = parseCellKey(key);
    if (!parsed) continue;
    const rIdx = toRowIdx.get(parsed.rowId) ?? fromRowIdx.get(parsed.rowId) ?? 0;
    const cIdx = toColIdx.get(parsed.colId) ?? fromColIdx.get(parsed.colId) ?? 0;
    const change: SheetCellDiff['change'] = beforeRawVal === undefined
      ? 'added'
      : afterRawVal === undefined
        ? 'removed'
        : 'changed';

    cellChanges.push({
      cellKey: key,
      cellRef: formatA1Ref(rIdx, cIdx),
      rowId: parsed.rowId,
      colId: parsed.colId,
      change,
      beforeRaw: formatRawForDiff(beforeRawVal, fromRowIdx, fromColIdx),
      afterRaw: formatRawForDiff(afterRawVal, toRowIdx, toColIdx),
      beforeDisplay: beforeDisp,
      afterDisplay: afterDisp,
    });
  }

  return {
    addedRows,
    removedRows,
    addedCols,
    removedCols,
    columnChanges,
    cellChanges,
    totalCellChanges,
    truncated: totalCellChanges > cellChanges.length,
  };
}

'use client';

// React state & Yjs binding hook for Spreadsheets v1.
//
// Keeps a local SheetEvaluator synchronized with a live Y.Doc (or static
// read-only snapshot), manages view-local sort & filter state, exposes batched
// CRDT mutations (with range-endpoint shrinking on delete and Y.UndoManager),
// and projects remote collaborator selections from Hocuspocus awareness.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Y from 'yjs';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import {
  a1ToCanonical,
  canonicalToA1,
  cellKey,
  columnIndexToLetter,
  countPopulatedCellsInYDoc,
  createEmptySnapshot,
  CURRENCY_CODES,
  DATE_FORMATS,
  generateColId,
  generateRowId,
  parseUserInputToRaw,
  rewriteDeletedRangeEndpoints,
  SHEET_LIMITS,
  SHEET_YDOC_KEYS,
  SheetEvaluator,
  withoutNullCharacters,
  yDocToSnapshot,
  type CellRawValue,
  type ColumnFormat,
  type ColumnMeta,
  type CurrencyCode,
  type DateFormat,
  type PickListOption,
  type SheetComputedV1,
  type SheetSnapshotV1,
} from '@deft/sheet-schema';
import { api } from '@/lib/api';
import { LiveSheetValues } from '@/lib/sheet-live-values';
import { SHEET_SORT_STATE_MAX_CHARS, sheetStateFingerprint, whenEditsAcknowledged } from '@/lib/sheet-sort-fence';
import {
  clampSelectionToView,
  computeVisibleRowIndices,
  followSelection,
  normalizeSelection,
  type ColumnFilter,
  type SheetSelection,
  type SheetSortSpec,
} from '@/lib/sheet-view-model';

const CURRENCY_SET = new Set<string>(CURRENCY_CODES);
const DATE_FORMAT_SET = new Set<string>(DATE_FORMATS);

/** Sanitizes a ColumnMeta patch so every Yjs write strictly conforms to server `assertStrictColumnMeta`. */
export function sanitizeColumnMetaPatch(existing: ColumnMeta, patch: Partial<ColumnMeta>): ColumnMeta {
  const nextType = patch.type ?? existing.type;
  const rawName = withoutNullCharacters(patch.name ?? existing.name).trim().slice(0, SHEET_LIMITS.maxLabelChars);
  const rawFormat = patch.format !== undefined ? patch.format : existing.format;
  let cleanFormat: ColumnFormat | undefined;
  if (rawFormat && typeof rawFormat === 'object') {
    const out: ColumnFormat = {};
    if (typeof rawFormat.decimals === 'number' && Number.isFinite(rawFormat.decimals)) {
      out.decimals = Math.max(0, Math.min(8, Math.round(rawFormat.decimals)));
    }
    if (typeof rawFormat.currency === 'string' && CURRENCY_SET.has(rawFormat.currency)) {
      out.currency = rawFormat.currency as CurrencyCode;
    }
    if (typeof rawFormat.thousands === 'boolean') {
      out.thousands = rawFormat.thousands;
    }
    if (typeof rawFormat.dateFormat === 'string' && DATE_FORMAT_SET.has(rawFormat.dateFormat)) {
      out.dateFormat = rawFormat.dateFormat as DateFormat;
    }
    if (Object.keys(out).length > 0) cleanFormat = out;
  }

  let cleanOptions: PickListOption[] | undefined;
  if (nextType === 'select') {
    const sourceOpts = patch.options ?? existing.options ?? [];
    const seen = new Set<string>();
    cleanOptions = [];
    for (const item of sourceOpts) {
      if (cleanOptions.length >= SHEET_LIMITS.maxSelectOptions) break;
      const id = item.id.trim().slice(0, 64);
      const label = withoutNullCharacters(item.label).trim().slice(0, SHEET_LIMITS.maxLabelChars);
      if (!id || !label || seen.has(id)) continue;
      seen.add(id);
      cleanOptions.push({
        id,
        label,
        ...(typeof item.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(item.color) ? { color: item.color } : {}),
      });
    }
  }

  return {
    name: rawName || 'Column',
    type: nextType,
    width: Math.max(SHEET_LIMITS.minColWidth, Math.min(SHEET_LIMITS.maxColWidth, Math.round(patch.width ?? existing.width))),
    ...(cleanFormat ? { format: cleanFormat } : {}),
    ...(cleanOptions !== undefined ? { options: cleanOptions } : {}),
  };
}

/** New rows and columns for the end of the sheet, and the last row and column they were planned to follow. */
export type SheetGrowth = { rows: string[]; cols: string[]; afterRow: string; afterCol: string };

/** `changed`: somebody changed the sheet meanwhile. Otherwise the sheet refused, and `message` says why. */
export type CellBatchResult = { ok: true } | { ok: false; changed: true } | { ok: false; changed: false; message: string };

/** The rows and columns that are in the sheet: a deleted one can still be listed. */
function livingRowsAndCols(ydoc: Y.Doc): { rows: Set<string>; cols: Set<string> } {
  const deletedRows = ydoc.getMap<boolean>(SHEET_YDOC_KEYS.deletedRows);
  const deletedCols = ydoc.getMap<boolean>(SHEET_YDOC_KEYS.deletedCols);
  return {
    rows: new Set(ydoc.getArray<string>(SHEET_YDOC_KEYS.rows).toArray().filter((id) => deletedRows.get(id) !== true)),
    cols: new Set(ydoc.getArray<string>(SHEET_YDOC_KEYS.cols).toArray().filter((id) => deletedCols.get(id) !== true)),
  };
}

/** Where in the stored list a new row or column goes to become number `at` of those in the sheet. */
function placeInList(list: Y.Array<string>, living: Set<string>, at: number): number {
  const next = [...living][Math.max(0, at)];
  return next === undefined ? list.length : list.toArray().indexOf(next);
}

/** Why the sheet does not take these values: one is too long, or too many cells would be filled. */
function cellBatchRefusal(ydoc: Y.Doc, updates: Record<string, CellRawValue | null>, grow?: SheetGrowth): string | null {
  const cellsMap = ydoc.getMap<CellRawValue>(SHEET_YDOC_KEYS.cells);
  for (const val of Object.values(updates)) {
    if (typeof val === 'string') {
      if (val.startsWith('=') && val.length > SHEET_LIMITS.maxFormulaChars) {
        return `Formulas may be at most ${SHEET_LIMITS.maxFormulaChars.toLocaleString()} characters.`;
      }
      if (!val.startsWith('=') && val.length > SHEET_LIMITS.maxCellChars) {
        return `Cell text may be at most ${SHEET_LIMITS.maxCellChars.toLocaleString()} characters.`;
      }
    }
  }
  const { rows, cols } = livingRowsAndCols(ydoc);
  grow?.rows.forEach((id) => rows.add(id));
  grow?.cols.forEach((id) => cols.add(id));
  const count = countPopulatedCellsInYDoc(ydoc);
  let nextCount = count;
  for (const [key, val] of Object.entries(updates)) {
    const [rowId, colId] = key.split(':') as [string, string];
    if (!rows.has(rowId) || !cols.has(colId)) continue;
    const was = cellsMap.get(key);
    const had = was !== undefined && was !== null && was !== '';
    const willHave = val !== null && val !== undefined && val !== '';
    if (!had && willHave) nextCount += 1;
    else if (had && !willHave) nextCount -= 1;
  }
  if (nextCount > SHEET_LIMITS.maxPopulatedCells && nextCount > count) {
    return `Reached the ${SHEET_LIMITS.maxPopulatedCells.toLocaleString()} populated cell limit.`;
  }
  return null;
}

/** Validates a batch of cell updates against v1 cell/formula length & populated-cell caps before it touches Yjs. */
export function applyCellBatchToYDoc(
  ydoc: Y.Doc,
  updates: Record<string, CellRawValue | null>,
  origin: unknown = LOCAL_UNDO_ORIGIN,
  grow?: SheetGrowth,
): { ok: true } | { ok: false; message: string } {
  const refusal = cellBatchRefusal(ydoc, updates, grow);
  if (refusal !== null) return { ok: false, message: refusal };
  const cellsMap = ydoc.getMap<CellRawValue>(SHEET_YDOC_KEYS.cells);
  ydoc.transact(() => {
    if (grow && grow.rows.length > 0) ydoc.getArray<string>(SHEET_YDOC_KEYS.rows).push(grow.rows);
    if (grow && grow.cols.length > 0) {
      const cols = ydoc.getArray<string>(SHEET_YDOC_KEYS.cols);
      const colMeta = ydoc.getMap<ColumnMeta>(SHEET_YDOC_KEYS.colMeta);
      const before = livingRowsAndCols(ydoc).cols.size;
      grow.cols.forEach((id, i) => {
        colMeta.set(id, { name: columnIndexToLetter(before + i), type: 'auto', width: SHEET_LIMITS.defaultColWidth });
      });
      cols.push(grow.cols);
    }
    for (const [key, val] of Object.entries(updates)) {
      if (val === null || val === undefined || val === '') {
        cellsMap.delete(key);
      } else {
        cellsMap.set(key, val);
      }
    }
  }, origin);
  return { ok: true };
}

/** Whether a cell in `expected` is gone or holds something else, or the sheet no longer has the end or the room `grow` needs. */
function sheetChanged(ydoc: Y.Doc, expected: Record<string, CellRawValue | null>, grow?: SheetGrowth): boolean {
  // Only the named cells are read: reading the whole sheet refuses one that has grown past its limits.
  const { rows, cols } = livingRowsAndCols(ydoc);
  const cells = ydoc.getMap<CellRawValue>(SHEET_YDOC_KEYS.cells);
  if (grow) {
    if (grow.rows.length > 0 && ([...rows].at(-1) !== grow.afterRow || rows.size + grow.rows.length > SHEET_LIMITS.maxRows)) return true;
    if (grow.cols.length > 0 && ([...cols].at(-1) !== grow.afterCol || cols.size + grow.cols.length > SHEET_LIMITS.maxCols)) return true;
    for (const id of grow.rows) rows.add(id);
    for (const id of grow.cols) cols.add(id);
  }
  return Object.entries(expected).some(([key, was]) => {
    const [rowId, colId] = key.split(':') as [string, string];
    if (!rows.has(rowId) || !cols.has(colId)) return true;
    const now = cells.get(key);
    return (now === undefined || now === '' ? null : now) !== was;
  });
}

/**
 * Writes only if every cell in `expected` is still there and still holds what it held. The check and the write run
 * in one go, against the shared sheet itself, so nobody else's change can come between them. With `grow`, the new rows
 * and columns are added in the same step, and only while the sheet still ends where it did and has room for them.
 */
export function applyCellBatchToYDocIfUnchanged(
  ydoc: Y.Doc,
  updates: Record<string, CellRawValue | null>,
  expected: Record<string, CellRawValue | null>,
  origin: unknown = LOCAL_UNDO_ORIGIN,
  grow?: SheetGrowth,
): CellBatchResult {
  if (sheetChanged(ydoc, expected, grow)) return { ok: false, changed: true };
  const res = applyCellBatchToYDoc(ydoc, updates, origin, grow);
  return res.ok ? res : { ...res, changed: false };
}

/**
 * The last cut: its own undo step, and whether its watch is `over`. A change to its cells, any other undo step coming,
 * growing or going, and `stop` all end the watch, and from then on the cut is final.
 */
export type CutStep = { step: Y.UndoManager['undoStack'][number]; held: Record<string, CellRawValue | null>; over: boolean; stop: () => void };
const emptied = (held: Record<string, CellRawValue | null>) => Object.fromEntries(Object.keys(held).map((key) => [key, null]));

/** Empties the cut cells while they still hold what was copied. The cut is an undo step of its own. `onStop` runs once, when its watch ends. */
export function cutCellsInYDoc(ydoc: Y.Doc, um: Y.UndoManager, held: Record<string, CellRawValue | null>, onStop?: () => void): { res: CellBatchResult; cut: CutStep | null } {
  const last = um.undoStack.at(-1);
  um.stopCapturing();
  const res = applyCellBatchToYDocIfUnchanged(ydoc, emptied(held), held);
  um.stopCapturing();
  const step = um.undoStack.at(-1);
  if (!step || step === last) return { res, cut: null };
  const cells = ydoc.getMap<CellRawValue>(SHEET_YDOC_KEYS.cells);
  const watch = (event: Y.YMapEvent<CellRawValue>) => {
    if (!Object.keys(held).some((key) => event.keysChanged.has(key))) return;
    stop();
  };
  const stop = () => {
    if (cut.over) return;
    cut.over = true;
    cells.unobserve(watch);
    um.off('stack-item-added', stop);
    um.off('stack-item-updated', stop);
    um.off('stack-item-popped', stop);
    um.off('stack-cleared', stop);
    onStop?.();
  };
  const cut: CutStep = { step, held, over: false, stop };
  // The cut's own step is there by now, so what the undo manager tells next is another change, an undo, a redo or a clearing.
  cells.observe(watch);
  um.on('stack-item-added', stop);
  um.on('stack-item-updated', stop);
  um.on('stack-item-popped', stop);
  um.on('stack-cleared', stop);
  return { res, cut };
}

/** Undoes a cut, but only while its watch is not over and its cells are still there and blank. Otherwise nothing changes. Either way the cut is final afterwards. */
export function takeCutBackInYDoc(ydoc: Y.Doc, um: Y.UndoManager, cut: CutStep): boolean {
  const { over } = cut;
  cut.stop();
  if (over || um.undoStack.at(-1) !== cut.step || sheetChanged(ydoc, emptied(cut.held))) return false;
  if (cellBatchRefusal(ydoc, cut.held) !== null) return false;
  um.undo();
  return true;
}

/** Atomically deletes rows from `sheet_rows` and writes `sheet_deleted_rows` tombstones (spec §1.3). */
export function deleteRowsInYDoc(
  ydoc: Y.Doc,
  rowIds: string[],
  origin: unknown = LOCAL_UNDO_ORIGIN,
): { ok: true } | { ok: false; message: string } {
  const rowsArr = ydoc.getArray<string>(SHEET_YDOC_KEYS.rows);
  const deletedRowsMap = ydoc.getMap<boolean>(SHEET_YDOC_KEYS.deletedRows);
  const cellsMap = ydoc.getMap<CellRawValue>(SHEET_YDOC_KEYS.cells);
  const snap = yDocToSnapshot(ydoc);
  const delSet = new Set(rowIds.filter((id) => snap.rows.includes(id)));
  if (delSet.size === 0) return { ok: true };
  if (snap.rows.length - delSet.size < 1) {
    return { ok: false, message: 'A spreadsheet must keep at least 1 row.' };
  }
  const formulaUpdates = rewriteDeletedRangeEndpoints(snap.cells, snap.rows, delSet, snap.cols, new Set());
  ydoc.transact(() => {
    for (const [k, updated] of Object.entries(formulaUpdates)) cellsMap.set(k, updated);
    for (const k of Object.keys(snap.cells)) {
      const rId = k.split(':')[0]!;
      if (delSet.has(rId)) cellsMap.delete(k);
    }
    for (const rId of delSet) deletedRowsMap.set(rId, true);
    for (let i = rowsArr.length - 1; i >= 0; i -= 1) {
      if (delSet.has(rowsArr.get(i))) rowsArr.delete(i, 1);
    }
  }, origin);
  return { ok: true };
}

/** Atomically deletes columns from `sheet_cols` and writes `sheet_deleted_cols` tombstones (spec §1.3). */
export function deleteColsInYDoc(
  ydoc: Y.Doc,
  colIds: string[],
  origin: unknown = LOCAL_UNDO_ORIGIN,
): { ok: true } | { ok: false; message: string } {
  const colsArr = ydoc.getArray<string>(SHEET_YDOC_KEYS.cols);
  const deletedColsMap = ydoc.getMap<boolean>(SHEET_YDOC_KEYS.deletedCols);
  const colMetaMap = ydoc.getMap<ColumnMeta>(SHEET_YDOC_KEYS.colMeta);
  const cellsMap = ydoc.getMap<CellRawValue>(SHEET_YDOC_KEYS.cells);
  const snap = yDocToSnapshot(ydoc);
  const delSet = new Set(colIds.filter((id) => snap.cols.includes(id)));
  if (delSet.size === 0) return { ok: true };
  if (snap.cols.length - delSet.size < 1) {
    return { ok: false, message: 'A spreadsheet must keep at least 1 column.' };
  }
  const formulaUpdates = rewriteDeletedRangeEndpoints(snap.cells, snap.rows, new Set(), snap.cols, delSet);
  ydoc.transact(() => {
    for (const [k, updated] of Object.entries(formulaUpdates)) cellsMap.set(k, updated);
    for (const k of Object.keys(snap.cells)) {
      const cId = k.split(':')[1]!;
      if (delSet.has(cId)) cellsMap.delete(k);
    }
    for (const cId of delSet) {
      colMetaMap.delete(cId);
      deletedColsMap.set(cId, true);
    }
    for (let i = colsArr.length - 1; i >= 0; i -= 1) {
      if (delSet.has(colsArr.get(i))) colsArr.delete(i, 1);
    }
  }, origin);
  return { ok: true };
}

export type RemoteSheetSelection = {
  clientId: number;
  userId: string;
  color: string;
  startRowId: string;
  startColId: string;
  endRowId: string;
  endColId: string;
};

export type SheetModel = {
  snapshot: SheetSnapshotV1;
  computed: SheetComputedV1;
  visibleRowIndices: number[];
  rowIndexMap: ReadonlyMap<string, number>;
  colIndexMap: ReadonlyMap<string, number>;
  populatedCount: number;
  sizeWarning: boolean;
  selection: SheetSelection;
  /** `from` is the sheet the positions in `next` belong to, when that is not the one on screen. */
  setSelection: (next: SheetSelection | ((prev: SheetSelection) => SheetSelection), from?: Pick<SheetModel, 'snapshot' | 'visibleRowIndices'>) => void;
  sort: SheetSortSpec | null;
  setSort: (next: SheetSortSpec | null) => void;
  filters: ColumnFilter[];
  setFilter: (filter: ColumnFilter) => void;
  removeFilter: (colId: string) => void;
  clearViewFilters: () => void;
  remoteSelections: RemoteSheetSelection[];
  canUndo: boolean;
  canRedo: boolean;
  notice: string | null;
  showNotice: (message: string) => void;
  clearNotice: () => void;
  getCellDisplayFormulaOrRaw: (rowId: string, colId: string) => string;
  /** Saves typed text. False when the cell has changed or gone since it held `was`; nothing is written then. */
  setCellInputIfUnchanged: (rowId: string, colId: string, input: string, was: CellRawValue | null) => boolean;
  /** The same for several cells at once. */
  applyCellBatchIfUnchanged: (
    updates: Record<string, CellRawValue | null>,
    expected: Record<string, CellRawValue | null>,
    grow?: SheetGrowth,
  ) => CellBatchResult;
  /** Empties the cells of a cut while they hold what was copied. */
  cutCells: (held: Record<string, CellRawValue | null>) => CellBatchResult;
  /** Undoes the last cut if nothing came after it. False when the cells stay cut. */
  takeCutBack: () => boolean;
  setCellRaw: (rowId: string, colId: string, raw: CellRawValue | null) => void;
  clearSelectionCells: () => void;
  insertRow: (atIndex: number) => void;
  deleteRows: (rowIds: string[]) => void;
  insertCol: (atIndex: number) => void;
  deleteCols: (colIds: string[]) => void;
  updateColMeta: (colId: string, patch: Partial<ColumnMeta>) => void;
  sortSheetPermanently: (colId: string, direction: 'asc' | 'desc', preserveHeaderRow?: boolean) => Promise<void>;
  setFrozenRows: (count: number) => void;
  undo: () => void;
  redo: () => void;
};

export const LOCAL_UNDO_ORIGIN = 'sheet-local-edit';
const CANNOT_EDIT: CellBatchResult = { ok: false, changed: false, message: 'You cannot edit this sheet.' };

type SheetView = Pick<SheetModel, 'snapshot' | 'computed' | 'selection' | 'visibleRowIndices' | 'filters' | 'sort'> & {
  remoteMoves: number;
};

// Publish data and selection together so a key can never see positions from the previous view.
// Keep local commands' usual position semantics unless a peer has split the range.
function updateView(prev: SheetView, change: Partial<Pick<SheetView, 'snapshot' | 'computed' | 'filters' | 'sort'>>, remote = false): SheetView {
  const next = { ...prev, ...change };
  if (remote) {
    // A filter on a deleted column would hide every row in the view.
    next.filters = next.filters.filter((f) => next.snapshot.cols.includes(f.colId));
    if (next.sort && !next.snapshot.cols.includes(next.sort.colId)) next.sort = null;
  }
  next.visibleRowIndices = computeVisibleRowIndices(next.snapshot, next.computed, next.filters, next.sort);
  // Keep the selection object stable during ordinary edits. Otherwise the grid scrolls
  // back to the active cell each time someone types elsewhere.
  if (prev.snapshot.cols.length === next.snapshot.cols.length
    && prev.snapshot.cols.every((id, i) => next.snapshot.cols[i] === id)
    && prev.visibleRowIndices.length === next.visibleRowIndices.length
    && prev.visibleRowIndices.every((r, i) => prev.snapshot.rows[r] === next.snapshot.rows[next.visibleRowIndices[i]!])) {
    return next;
  }
  if (remote) next.remoteMoves += 1;
  next.selection = remote || prev.selection.members
    ? followSelection(prev.selection, prev, next)
    : clampSelectionToView(prev.selection, next.visibleRowIndices.length, next.snapshot.cols.length) ?? prev.selection;
  return next;
}

export function useSheetModel(args: {
  documentId?: string | null;
  ydoc?: Y.Doc | null;
  provider?: HocuspocusProvider | null;
  initialSnapshot?: SheetSnapshotV1 | null;
  initialComputed?: SheetComputedV1 | null;
  canEdit: boolean;
  userId?: string | null;
  userColor?: string;
  /** The workspace's, for TODAY() and NOW(). */
  timeZone?: string;
}): SheetModel {
  const { documentId, ydoc, provider, initialSnapshot, initialComputed, canEdit, userId, userColor, timeZone } = args;

  const undoManagerRef = useRef<Y.UndoManager | null>(null);
  const lastCutRef = useRef<CutStep | null>(null);

  const [view, setView] = useState<SheetView>(() => {
    let snapshot = initialSnapshot;
    if (ydoc) {
      try {
        snapshot = yDocToSnapshot(ydoc);
      } catch {
        // Use the initial snapshot until the live sheet is ready.
      }
    }
    snapshot ??= createEmptySnapshot();
    const computed = initialComputed ?? new SheetEvaluator(snapshot).evaluateAll({ timeZone });
    return {
      snapshot, computed, filters: [], sort: null, remoteMoves: 0,
      visibleRowIndices: computeVisibleRowIndices(snapshot, computed, [], null),
      selection: { anchorRow: 0, anchorCol: 0, focusRow: 0, focusCol: 0 },
    };
  });
  const { snapshot, computed, selection, sort, filters, visibleRowIndices } = view;
  const setSelection = useCallback<SheetModel['setSelection']>((next, from = view) => {
    setView((prev) => {
      // Absolute positions come from the view that handled the event. A remote update
      // can already be queued even if React hasn't drawn it yet (or the clipboard waited).
      const selection = typeof next === 'function' ? next(prev.selection)
        : prev.remoteMoves === view.remoteMoves ? next : followSelection(next, from, prev);
      return { ...prev, selection };
    });
  }, [view]);
  const setSort = useCallback((sort: SheetSortSpec | null) => setView((prev) => updateView(prev, { sort })), []);

  const [sizeWarning, setSizeWarning] = useState(false);
  const [remoteSelections, setRemoteSelections] = useState<RemoteSheetSelection[]>([]);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // Sync static read-only snapshot updates
  useEffect(() => {
    if (ydoc || !initialSnapshot) return;
    const computed = initialComputed ?? new SheetEvaluator(initialSnapshot).evaluateAll({ timeZone });
    setView((prev) => updateView(prev, { snapshot: initialSnapshot, computed }, true));
  }, [ydoc, initialSnapshot, initialComputed, timeZone]);

  // Bind live Y.Doc + UndoManager
  useEffect(() => {
    if (!ydoc) return;

    const live = new LiveSheetValues(ydoc, timeZone);
    const rebuildFromDoc = (remote: boolean, change?: Y.Transaction) => {
      try {
        const values = live.read(change);
        setView((prev) => updateView(prev, values, remote));
        const metaMap = ydoc.getMap('deft_meta');
        setSizeWarning(metaMap.get('size_warning') === true);
      } catch {
        // Transient partial Yjs state during initial sync — next transaction settles it.
      }
    };

    rebuildFromDoc(false);

    const um = new Y.UndoManager(
      [
        ydoc.getMap(SHEET_YDOC_KEYS.meta),
        ydoc.getArray(SHEET_YDOC_KEYS.rows),
        ydoc.getArray(SHEET_YDOC_KEYS.cols),
        ydoc.getMap(SHEET_YDOC_KEYS.deletedRows),
        ydoc.getMap(SHEET_YDOC_KEYS.deletedCols),
        ydoc.getMap(SHEET_YDOC_KEYS.colMeta),
        ydoc.getMap(SHEET_YDOC_KEYS.cells),
      ],
      { trackedOrigins: new Set([LOCAL_UNDO_ORIGIN]) },
    );
    undoManagerRef.current = um;

    const syncUndoFlags = () => {
      setCanUndo(um.undoStack.length > 0);
      setCanRedo(um.redoStack.length > 0);
    };
    um.on('stack-item-added', syncUndoFlags);
    um.on('stack-item-popped', syncUndoFlags);
    syncUndoFlags();

    const onUpdate = (_update: Uint8Array, origin: unknown, _doc: Y.Doc, change: Y.Transaction) => rebuildFromDoc(origin !== LOCAL_UNDO_ORIGIN && origin !== um, change);
    ydoc.on('update', onUpdate);

    return () => {
      ydoc.off('update', onUpdate);
      um.off('stack-item-added', syncUndoFlags);
      um.off('stack-item-popped', syncUndoFlags);
      um.destroy();
      undoManagerRef.current = null;
      lastCutRef.current?.stop();
    };
  }, [ydoc, timeZone]);

  const rowIndexMap = useMemo(() => new Map(snapshot.rows.map((id, i) => [id, i])), [snapshot.rows]);
  const colIndexMap = useMemo(() => new Map(snapshot.cols.map((id, i) => [id, i])), [snapshot.cols]);
  const populatedCount = useMemo(() => Object.keys(snapshot.cells).length, [snapshot.cells]);

  // Publish local selection to awareness and subscribe to remote selections
  useEffect(() => {
    const awareness = provider?.awareness;
    if (!awareness) {
      setRemoteSelections([]);
      return;
    }

    const readRemotes = () => {
      const localId = awareness.clientID;
      const list: RemoteSheetSelection[] = [];
      for (const [clientId, raw] of awareness.getStates()) {
        if (clientId === localId || !raw || typeof raw !== 'object') continue;
        const st = raw as {
          user?: { id?: string; color?: string };
          sheetSelection?: { startRowId: string; startColId: string; endRowId: string; endColId: string } | null;
        };
        if (!st.user?.id || !st.sheetSelection) continue;
        list.push({
          clientId,
          userId: st.user.id,
          color: st.user.color ?? '#2563eb',
          ...st.sheetSelection,
        });
      }
      setRemoteSelections(list);
    };

    awareness.on('change', readRemotes);
    readRemotes();
    return () => {
      awareness.off('change', readRemotes);
    };
  }, [provider]);

  useEffect(() => {
    const awareness = provider?.awareness;
    if (!awareness || !userId) return;
    const norm = normalizeSelection(selection);
    // Awareness can describe one rectangle. For split ranges share just the active cell.
    const rStart = snapshot.rows[visibleRowIndices[selection.members ? selection.anchorRow : norm.minRow] ?? -1];
    const rEnd = snapshot.rows[visibleRowIndices[selection.members ? selection.anchorRow : norm.maxRow] ?? -1];
    const cStart = snapshot.cols[selection.members ? selection.anchorCol : norm.minCol];
    const cEnd = snapshot.cols[selection.members ? selection.anchorCol : norm.maxCol];
    awareness.setLocalStateField('user', { id: userId, color: userColor ?? '#2563eb' });
    if (rStart && rEnd && cStart && cEnd) {
      awareness.setLocalStateField('sheetSelection', {
        startRowId: rStart,
        startColId: cStart,
        endRowId: rEnd,
        endColId: cEnd,
      });
    } else {
      awareness.setLocalStateField('sheetSelection', null);
    }
  }, [provider, userId, userColor, selection, snapshot.rows, snapshot.cols, visibleRowIndices]);

  const getCellDisplayFormulaOrRaw = useCallback(
    (rowId: string, colId: string): string => {
      const raw = snapshot.cells[cellKey(rowId, colId)];
      if (raw === undefined) return '';
      if (typeof raw === 'string' && raw.startsWith('=')) {
        return canonicalToA1(raw, rowIndexMap, colIndexMap);
      }
      if (typeof raw === 'boolean') return raw ? 'TRUE' : 'FALSE';
      return String(raw);
    },
    [snapshot.cells, rowIndexMap, colIndexMap],
  );

  const applyCellBatchIfUnchanged = useCallback(
    (updates: Record<string, CellRawValue | null>, expected: Record<string, CellRawValue | null>, grow?: SheetGrowth): CellBatchResult => {
      if (!canEdit || !ydoc) return CANNOT_EDIT;
      return applyCellBatchToYDocIfUnchanged(ydoc, updates, expected, LOCAL_UNDO_ORIGIN, grow);
    },
    [canEdit, ydoc],
  );

  const cutCells = useCallback(
    (held: Record<string, CellRawValue | null>): CellBatchResult => {
      const um = undoManagerRef.current;
      if (!canEdit || !ydoc || !um) {
        lastCutRef.current?.stop();
        return CANNOT_EDIT;
      }
      const { res, cut } = cutCellsInYDoc(ydoc, um, held, () => { lastCutRef.current = null; });
      lastCutRef.current?.stop();
      lastCutRef.current = cut;
      return res;
    },
    [canEdit, ydoc],
  );

  const takeCutBack = useCallback(() => {
    const um = undoManagerRef.current;
    const cut = lastCutRef.current;
    if (!cut) return false;
    if (!canEdit || !ydoc || !um) {
      cut.stop();
      return false;
    }
    return takeCutBackInYDoc(ydoc, um, cut);
  }, [canEdit, ydoc]);

  const setCellRaw = useCallback(
    (rowId: string, colId: string, raw: CellRawValue | null) => {
      const key = cellKey(rowId, colId);
      const res = applyCellBatchIfUnchanged({ [key]: raw }, { [key]: snapshot.cells[key] ?? null });
      if (!res.ok) setNotice(res.changed ? 'That cell changed. Nothing was saved.' : res.message);
    },
    [applyCellBatchIfUnchanged, snapshot.cells],
  );

  const setCellInputIfUnchanged = useCallback(
    (rowId: string, colId: string, input: string, was: CellRawValue | null) => {
      const parsed = parseUserInputToRaw(withoutNullCharacters(input), snapshot.colMeta[colId]);
      const finalVal = typeof parsed === 'string' && parsed.startsWith('=')
        ? a1ToCanonical(parsed, snapshot.rows, snapshot.cols)
        : parsed;
      const key = cellKey(rowId, colId);
      const res = applyCellBatchIfUnchanged({ [key]: finalVal }, { [key]: was });
      if (!res.ok && !res.changed) setNotice(res.message);
      return res.ok || !res.changed;
    },
    [snapshot.colMeta, snapshot.rows, snapshot.cols, applyCellBatchIfUnchanged],
  );

  const clearSelectionCells = useCallback(() => {
    if (!canEdit || !ydoc || selection.replaced) return;
    const norm = normalizeSelection(selection);
    const updates: Record<string, null> = {};
    const expected: Record<string, CellRawValue | null> = {};
    for (const vr of norm.rows) {
      const rowId = snapshot.rows[visibleRowIndices[vr] ?? -1];
      if (!rowId) continue;
      for (const c of norm.cols) {
        const key = cellKey(rowId, snapshot.cols[c]!);
        if (snapshot.cells[key] === undefined) continue;
        updates[key] = null;
        expected[key] = snapshot.cells[key];
      }
    }
    const res = applyCellBatchIfUnchanged(updates, expected);
    if (!res.ok) setNotice(res.changed ? 'Those cells changed. Nothing was cleared.' : res.message);
  }, [canEdit, ydoc, selection, visibleRowIndices, snapshot, applyCellBatchIfUnchanged]);

  const insertRow = useCallback(
    (atIndex: number) => {
      if (!canEdit || !ydoc) return;
      const rowsArr = ydoc.getArray<string>(SHEET_YDOC_KEYS.rows);
      const { rows: living } = livingRowsAndCols(ydoc);
      if (living.size >= SHEET_LIMITS.maxRows) {
        setNotice(`Spreadsheets support up to ${SHEET_LIMITS.maxRows.toLocaleString()} rows.`);
        return;
      }
      const existing = new Set(rowsArr.toArray());
      const newId = generateRowId(existing);
      const pos = placeInList(rowsArr, living, atIndex);
      ydoc.transact(() => {
        rowsArr.insert(pos, [newId]);
      }, LOCAL_UNDO_ORIGIN);
    },
    [canEdit, ydoc],
  );

  const deleteRows = useCallback(
    (rowIds: string[]) => {
      if (!canEdit || !ydoc || rowIds.length === 0) return;
      const res = deleteRowsInYDoc(ydoc, rowIds, LOCAL_UNDO_ORIGIN);
      if (!res.ok) setNotice(res.message);
    },
    [canEdit, ydoc],
  );

  const insertCol = useCallback(
    (atIndex: number) => {
      if (!canEdit || !ydoc) return;
      const colsArr = ydoc.getArray<string>(SHEET_YDOC_KEYS.cols);
      const colMetaMap = ydoc.getMap<ColumnMeta>(SHEET_YDOC_KEYS.colMeta);
      const { cols: living } = livingRowsAndCols(ydoc);
      if (living.size >= SHEET_LIMITS.maxCols) {
        setNotice(`Spreadsheets support up to ${SHEET_LIMITS.maxCols} columns.`);
        return;
      }
      const existing = new Set(colsArr.toArray());
      const newId = generateColId(existing);
      const pos = placeInList(colsArr, living, atIndex);
      ydoc.transact(() => {
        colsArr.insert(pos, [newId]);
        colMetaMap.set(newId, {
          name: columnIndexToLetter(Math.max(0, Math.min(living.size, atIndex))),
          type: 'auto',
          width: SHEET_LIMITS.defaultColWidth,
        });
      }, LOCAL_UNDO_ORIGIN);
    },
    [canEdit, ydoc],
  );

  const deleteCols = useCallback(
    (colIds: string[]) => {
      if (!canEdit || !ydoc || colIds.length === 0) return;
      const res = deleteColsInYDoc(ydoc, colIds, LOCAL_UNDO_ORIGIN);
      if (!res.ok) setNotice(res.message);
    },
    [canEdit, ydoc],
  );

  const updateColMeta = useCallback(
    (colId: string, patch: Partial<ColumnMeta>) => {
      if (!canEdit || !ydoc) return;
      const colMetaMap = ydoc.getMap<ColumnMeta>(SHEET_YDOC_KEYS.colMeta);
      const existing = colMetaMap.get(colId) ?? { name: 'Column', type: 'auto' as const, width: SHEET_LIMITS.defaultColWidth };
      const next = sanitizeColumnMetaPatch(existing, patch);
      ydoc.transact(() => {
        colMetaMap.set(colId, next);
      }, LOCAL_UNDO_ORIGIN);
    },
    [canEdit, ydoc],
  );

  /** Server-mediated, revision-fenced permanent sort (spec §1.3). Never mutates
   * sheet_rows via client-side delete-and-reinsert, preventing concurrent sort
   * duplication and preserving sheet_deleted_rows tombstones. */
  const sortSheetPermanently = useCallback(
    async (colId: string, direction: 'asc' | 'desc', preserveHeaderRow?: boolean) => {
      if (!canEdit || !documentId) return;
      try {
        // The fence: the sheet state this person holds, sent once the live server has acknowledged their own
        // edits. So their own unsaved edits never refuse their sort, and an edit by someone else that has not
        // reached this copy still does (lib/sheet-sort-fence.ts).
        let fence: { expected_state: string } | { expected_revision: number } | null = null;
        if (ydoc && provider) {
          if (!(await whenEditsAcknowledged(provider))) {
            setNotice('Your latest edits are still being saved. Please try sorting again in a moment.');
            return;
          }
          const state = sheetStateFingerprint(ydoc);
          if (state.length <= SHEET_SORT_STATE_MAX_CHARS) fence = { expected_state: state };
        }
        if (!fence) {
          // No live copy here (or a fingerprint too long to send): the stored revision, as before.
          const readRes = await api.get(`/api/documents/${encodeURIComponent(documentId)}/sheet`);
          if (!readRes.ok) {
            setNotice('Could not read the latest spreadsheet revision before sorting.');
            return;
          }
          const readBody = (await readRes.json()) as { sheet?: { revision?: number } };
          if (typeof readBody.sheet?.revision === 'number') fence = { expected_revision: readBody.sheet.revision };
        }
        const res = await api.post(`/api/documents/${encodeURIComponent(documentId)}/sheet/sort`, {
          col_id: colId,
          direction,
          preserve_header_row: preserveHeaderRow,
          ...(fence ?? {}),
        });
        if (res.status === 409) {
          setNotice('Another edit landed while sorting — the sheet has refreshed; please try sorting again.');
          return;
        }
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          setNotice(body.error ?? 'Could not sort the spreadsheet.');
          return;
        }
        setSort(null);
      } catch {
        setNotice('Could not sort the spreadsheet.');
      }
    },
    [canEdit, documentId, ydoc, provider, setSort],
  );

  const setFrozenRows = useCallback(
    (count: number) => {
      if (!canEdit || !ydoc) return;
      const clamped = Math.max(0, Math.min(10, Math.trunc(count)));
      ydoc.transact(() => {
        ydoc.getMap(SHEET_YDOC_KEYS.meta).set('frozenRows', clamped);
      }, LOCAL_UNDO_ORIGIN);
    },
    [canEdit, ydoc],
  );

  const setFilter = useCallback((filter: ColumnFilter) => {
    setView((prev) => updateView(prev, { filters: [...prev.filters.filter((f) => f.colId !== filter.colId), filter] }));
  }, []);

  const removeFilter = useCallback((colId: string) => {
    setView((prev) => updateView(prev, { filters: prev.filters.filter((f) => f.colId !== colId) }));
  }, []);

  const clearViewFilters = useCallback(() => {
    setView((prev) => updateView(prev, { filters: [], sort: null }));
  }, []);

  const undo = useCallback(() => { undoManagerRef.current?.undo(); }, []);
  const redo = useCallback(() => { undoManagerRef.current?.redo(); }, []);

  return {
    snapshot,
    computed,
    visibleRowIndices,
    rowIndexMap,
    colIndexMap,
    populatedCount,
    sizeWarning,
    selection,
    setSelection,
    sort,
    setSort,
    filters,
    setFilter,
    removeFilter,
    clearViewFilters,
    remoteSelections,
    canUndo,
    canRedo,
    notice,
    showNotice: setNotice,
    clearNotice: () => setNotice(null),
    getCellDisplayFormulaOrRaw,
    setCellInputIfUnchanged,
    applyCellBatchIfUnchanged,
    cutCells,
    takeCutBack,
    setCellRaw,
    clearSelectionCells,
    insertRow,
    deleteRows,
    insertCol,
    deleteCols,
    updateColMeta,
    sortSheetPermanently,
    setFrozenRows,
    undo,
    redo,
  };
}

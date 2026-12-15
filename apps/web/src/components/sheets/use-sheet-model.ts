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
import { SHEET_SORT_STATE_MAX_CHARS, sheetStateFingerprint, whenEditsAcknowledged } from '@/lib/sheet-sort-fence';
import {
  clampSelectionToView,
  computeVisibleRowIndices,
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
  const rawName = (patch.name ?? existing.name).trim().slice(0, SHEET_LIMITS.maxLabelChars);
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
      const label = item.label.trim().slice(0, SHEET_LIMITS.maxLabelChars);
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

/** Validates a batch of cell updates against v1 cell/formula length & populated-cell caps without mutating Yjs. */
export function applyCellBatchToYDoc(
  ydoc: Y.Doc,
  updates: Record<string, CellRawValue | null>,
  origin: unknown = LOCAL_UNDO_ORIGIN,
): { ok: true } | { ok: false; message: string } {
  const cellsMap = ydoc.getMap<CellRawValue>(SHEET_YDOC_KEYS.cells);
  for (const val of Object.values(updates)) {
    if (typeof val === 'string') {
      if (val.startsWith('=') && val.length > SHEET_LIMITS.maxFormulaChars) {
        return { ok: false, message: `Formulas may be at most ${SHEET_LIMITS.maxFormulaChars.toLocaleString()} characters.` };
      }
      if (!val.startsWith('=') && val.length > SHEET_LIMITS.maxCellChars) {
        return { ok: false, message: `Cell text may be at most ${SHEET_LIMITS.maxCellChars.toLocaleString()} characters.` };
      }
    }
  }
  let nextCount = cellsMap.size;
  for (const [key, val] of Object.entries(updates)) {
    const had = cellsMap.has(key);
    const willHave = val !== null && val !== undefined && val !== '';
    if (!had && willHave) nextCount += 1;
    else if (had && !willHave) nextCount -= 1;
  }
  if (nextCount > SHEET_LIMITS.maxPopulatedCells && nextCount > cellsMap.size) {
    return { ok: false, message: `Reached the ${SHEET_LIMITS.maxPopulatedCells.toLocaleString()} populated cell limit.` };
  }
  ydoc.transact(() => {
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

/**
 * Writes only if every cell in `expected` is still there and still holds what it held. The check and the write run
 * in one go, against the shared sheet itself, so nobody else's change can come between them.
 */
export function applyCellBatchToYDocIfUnchanged(
  ydoc: Y.Doc,
  updates: Record<string, CellRawValue | null>,
  expected: Record<string, CellRawValue | null>,
  origin: unknown = LOCAL_UNDO_ORIGIN,
): { ok: true } | { ok: false; changed: true } | { ok: false; changed: false; message: string } {
  // Only the named cells are read: reading the whole sheet refuses one that has grown past its limits.
  const rows = new Set(ydoc.getArray<string>(SHEET_YDOC_KEYS.rows).toArray());
  const cols = new Set(ydoc.getArray<string>(SHEET_YDOC_KEYS.cols).toArray());
  const deletedRows = ydoc.getMap<boolean>(SHEET_YDOC_KEYS.deletedRows);
  const deletedCols = ydoc.getMap<boolean>(SHEET_YDOC_KEYS.deletedCols);
  const cells = ydoc.getMap<CellRawValue>(SHEET_YDOC_KEYS.cells);
  const moved = Object.entries(expected).some(([key, was]) => {
    const [rowId, colId] = key.split(':') as [string, string];
    if (!rows.has(rowId) || deletedRows.get(rowId) === true) return true;
    if (!cols.has(colId) || deletedCols.get(colId) === true) return true;
    const now = cells.get(key);
    return (now === undefined || now === '' ? null : now) !== was;
  });
  if (moved) return { ok: false, changed: true };
  const res = applyCellBatchToYDoc(ydoc, updates, origin);
  return res.ok ? res : { ...res, changed: false };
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
  setSelection: (next: SheetSelection | ((prev: SheetSelection) => SheetSelection)) => void;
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
  ) => boolean;
  setCellRaw: (rowId: string, colId: string, raw: CellRawValue | null) => void;
  applyCellBatch: (updates: Record<string, CellRawValue | null>) => void;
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

export function useSheetModel(args: {
  documentId?: string | null;
  ydoc?: Y.Doc | null;
  provider?: HocuspocusProvider | null;
  initialSnapshot?: SheetSnapshotV1 | null;
  initialComputed?: SheetComputedV1 | null;
  canEdit: boolean;
  userId?: string | null;
  userColor?: string;
}): SheetModel {
  const { documentId, ydoc, provider, initialSnapshot, initialComputed, canEdit, userId, userColor } = args;

  const evaluatorRef = useRef<SheetEvaluator | null>(null);
  const undoManagerRef = useRef<Y.UndoManager | null>(null);

  const [snapshot, setSnapshot] = useState<SheetSnapshotV1>(() => {
    if (ydoc) {
      try {
        return yDocToSnapshot(ydoc);
      } catch {
        return initialSnapshot ?? createEmptySnapshot();
      }
    }
    return initialSnapshot ?? createEmptySnapshot();
  });

  const [computed, setComputed] = useState<SheetComputedV1>(() => {
    if (initialComputed) return initialComputed;
    const ev = new SheetEvaluator(snapshot);
    evaluatorRef.current = ev;
    return ev.evaluateAll();
  });

  const [sizeWarning, setSizeWarning] = useState(false);
  const [selection, setSelection] = useState<SheetSelection>({ anchorRow: 0, anchorCol: 0, focusRow: 0, focusCol: 0 });
  const [sort, setSort] = useState<SheetSortSpec | null>(null);
  const [filters, setFilters] = useState<ColumnFilter[]>([]);
  const [remoteSelections, setRemoteSelections] = useState<RemoteSheetSelection[]>([]);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // Sync static read-only snapshot updates
  useEffect(() => {
    if (ydoc || !initialSnapshot) return;
    setSnapshot(initialSnapshot);
    if (initialComputed) {
      setComputed(initialComputed);
    } else {
      const ev = new SheetEvaluator(initialSnapshot);
      evaluatorRef.current = ev;
      setComputed(ev.evaluateAll());
    }
  }, [ydoc, initialSnapshot, initialComputed]);

  // Bind live Y.Doc + UndoManager
  useEffect(() => {
    if (!ydoc) return;

    const rebuildFromDoc = () => {
      try {
        const nextSnap = yDocToSnapshot(ydoc);
        const ev = evaluatorRef.current ?? new SheetEvaluator();
        evaluatorRef.current = ev;
        ev.loadSnapshot(nextSnap);
        const nextComputed = ev.evaluateAll();
        setSnapshot(nextSnap);
        setComputed(nextComputed);
        const metaMap = ydoc.getMap('deft_meta');
        setSizeWarning(metaMap.get('size_warning') === true);
      } catch {
        // Transient partial Yjs state during initial sync — next transaction settles it.
      }
    };

    rebuildFromDoc();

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

    const onUpdate = () => rebuildFromDoc();
    ydoc.on('update', onUpdate);

    return () => {
      ydoc.off('update', onUpdate);
      um.off('stack-item-added', syncUndoFlags);
      um.off('stack-item-popped', syncUndoFlags);
      um.destroy();
      undoManagerRef.current = null;
    };
  }, [ydoc]);

  const rowIndexMap = useMemo(() => new Map(snapshot.rows.map((id, i) => [id, i])), [snapshot.rows]);
  const colIndexMap = useMemo(() => new Map(snapshot.cols.map((id, i) => [id, i])), [snapshot.cols]);
  const visibleRowIndices = useMemo(
    () => computeVisibleRowIndices(snapshot, computed, filters, sort),
    [snapshot, computed, filters, sort],
  );
  const populatedCount = useMemo(() => Object.keys(snapshot.cells).length, [snapshot.cells]);

  // Reconcile selection whenever row/col counts or visible filtered rows shrink.
  useEffect(() => {
    setSelection((prev) => {
      const clamped = clampSelectionToView(prev, visibleRowIndices.length, snapshot.cols.length);
      if (!clamped) return prev;
      if (
        clamped.anchorRow === prev.anchorRow
        && clamped.anchorCol === prev.anchorCol
        && clamped.focusRow === prev.focusRow
        && clamped.focusCol === prev.focusCol
      ) {
        return prev;
      }
      return clamped;
    });
  }, [visibleRowIndices.length, snapshot.cols.length]);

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
    const rStart = snapshot.rows[visibleRowIndices[norm.minRow] ?? norm.minRow];
    const rEnd = snapshot.rows[visibleRowIndices[norm.maxRow] ?? norm.maxRow];
    const cStart = snapshot.cols[norm.minCol];
    const cEnd = snapshot.cols[norm.maxCol];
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

  const applyCellBatch = useCallback(
    (updates: Record<string, CellRawValue | null>) => {
      if (!canEdit || !ydoc) return;
      const res = applyCellBatchToYDoc(ydoc, updates, LOCAL_UNDO_ORIGIN);
      if (!res.ok) setNotice(res.message);
    },
    [canEdit, ydoc],
  );

  const setCellRaw = useCallback(
    (rowId: string, colId: string, raw: CellRawValue | null) => {
      applyCellBatch({ [cellKey(rowId, colId)]: raw });
    },
    [applyCellBatch],
  );

  const applyCellBatchIfUnchanged = useCallback(
    (updates: Record<string, CellRawValue | null>, expected: Record<string, CellRawValue | null>) => {
      if (!canEdit || !ydoc) return true;
      const res = applyCellBatchToYDocIfUnchanged(ydoc, updates, expected, LOCAL_UNDO_ORIGIN);
      if (res.ok) return true;
      if (res.changed) return false;
      setNotice(res.message);
      return true;
    },
    [canEdit, ydoc],
  );

  const setCellInputIfUnchanged = useCallback(
    (rowId: string, colId: string, input: string, was: CellRawValue | null) => {
      const parsed = parseUserInputToRaw(input, snapshot.colMeta[colId]);
      const finalVal = typeof parsed === 'string' && parsed.startsWith('=')
        ? a1ToCanonical(parsed, snapshot.rows, snapshot.cols)
        : parsed;
      const key = cellKey(rowId, colId);
      return applyCellBatchIfUnchanged({ [key]: finalVal }, { [key]: was });
    },
    [snapshot.colMeta, snapshot.rows, snapshot.cols, applyCellBatchIfUnchanged],
  );

  const clearSelectionCells = useCallback(() => {
    if (!canEdit || !ydoc) return;
    const norm = normalizeSelection(selection);
    const updates: Record<string, null> = {};
    for (let vr = norm.minRow; vr <= norm.maxRow; vr += 1) {
      const srcRow = visibleRowIndices[vr];
      if (srcRow === undefined) continue;
      const rowId = snapshot.rows[srcRow];
      if (!rowId) continue;
      for (let c = norm.minCol; c <= norm.maxCol; c += 1) {
        const colId = snapshot.cols[c];
        if (colId) updates[cellKey(rowId, colId)] = null;
      }
    }
    applyCellBatch(updates);
  }, [canEdit, ydoc, selection, visibleRowIndices, snapshot.rows, snapshot.cols, applyCellBatch]);

  const insertRow = useCallback(
    (atIndex: number) => {
      if (!canEdit || !ydoc) return;
      const rowsArr = ydoc.getArray<string>(SHEET_YDOC_KEYS.rows);
      if (rowsArr.length >= SHEET_LIMITS.maxRows) {
        setNotice(`Spreadsheets support up to ${SHEET_LIMITS.maxRows.toLocaleString()} rows.`);
        return;
      }
      const existing = new Set(rowsArr.toArray());
      const newId = generateRowId(existing);
      const pos = Math.max(0, Math.min(rowsArr.length, atIndex));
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
      if (colsArr.length >= SHEET_LIMITS.maxCols) {
        setNotice(`Spreadsheets support up to ${SHEET_LIMITS.maxCols} columns.`);
        return;
      }
      const existing = new Set(colsArr.toArray());
      const newId = generateColId(existing);
      const pos = Math.max(0, Math.min(colsArr.length, atIndex));
      ydoc.transact(() => {
        colsArr.insert(pos, [newId]);
        colMetaMap.set(newId, {
          name: columnIndexToLetter(pos),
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
    async (colId: string, direction: 'asc' | 'desc', preserveHeaderRow = true) => {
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
    [canEdit, documentId, ydoc, provider],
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
    setFilters((prev) => [...prev.filter((f) => f.colId !== filter.colId), filter]);
  }, []);

  const removeFilter = useCallback((colId: string) => {
    setFilters((prev) => prev.filter((f) => f.colId !== colId));
  }, []);

  const clearViewFilters = useCallback(() => {
    setFilters([]);
    setSort(null);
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
    setCellRaw,
    applyCellBatch,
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

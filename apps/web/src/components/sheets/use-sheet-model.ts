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
  generateColId,
  generateRowId,
  parseUserInputToRaw,
  rewriteDeletedRangeEndpoints,
  SHEET_LIMITS,
  SHEET_YDOC_KEYS,
  SheetEvaluator,
  yDocToSnapshot,
  type CellRawValue,
  type ColumnMeta,
  type SheetComputedV1,
  type SheetSnapshotV1,
} from '@deft/sheet-schema';
import { api } from '@/lib/api';
import {
  computeVisibleRowIndices,
  normalizeSelection,
  type ColumnFilter,
  type SheetSelection,
  type SheetSortSpec,
} from '@/lib/sheet-view-model';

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
  setCellInput: (rowId: string, colId: string, input: string) => void;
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

const LOCAL_UNDO_ORIGIN = 'sheet-local-edit';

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
      const cellsMap = ydoc.getMap<CellRawValue>(SHEET_YDOC_KEYS.cells);
      // Pre-check populated cell cap before mutating
      let nextCount = cellsMap.size;
      for (const [key, val] of Object.entries(updates)) {
        const had = cellsMap.has(key);
        const willHave = val !== null && val !== undefined && val !== '';
        if (!had && willHave) nextCount += 1;
        else if (had && !willHave) nextCount -= 1;
      }
      if (nextCount > SHEET_LIMITS.maxPopulatedCells && nextCount > cellsMap.size) {
        setNotice(`Reached the ${SHEET_LIMITS.maxPopulatedCells.toLocaleString()} populated cell limit.`);
        return;
      }
      for (const val of Object.values(updates)) {
        if (typeof val === 'string' && val.startsWith('=') && val.length > SHEET_LIMITS.maxFormulaChars) {
          setNotice(`Formulas may be at most ${SHEET_LIMITS.maxFormulaChars.toLocaleString()} characters.`);
          return;
        }
      }
      ydoc.transact(() => {
        for (const [key, val] of Object.entries(updates)) {
          if (val === null || val === undefined || val === '') {
            cellsMap.delete(key);
          } else {
            const clamped = typeof val === 'string' && val.length > SHEET_LIMITS.maxCellChars
              ? val.slice(0, SHEET_LIMITS.maxCellChars)
              : val;
            cellsMap.set(key, clamped);
          }
        }
      }, LOCAL_UNDO_ORIGIN);
    },
    [canEdit, ydoc],
  );

  const setCellRaw = useCallback(
    (rowId: string, colId: string, raw: CellRawValue | null) => {
      applyCellBatch({ [cellKey(rowId, colId)]: raw });
    },
    [applyCellBatch],
  );

  const setCellInput = useCallback(
    (rowId: string, colId: string, input: string) => {
      if (!canEdit || !ydoc) return;
      const col = snapshot.colMeta[colId];
      const parsed = parseUserInputToRaw(input, col);
      if (parsed === null) {
        setCellRaw(rowId, colId, null);
        return;
      }
      const finalVal = typeof parsed === 'string' && parsed.startsWith('=')
        ? a1ToCanonical(parsed, snapshot.rows, snapshot.cols)
        : parsed;
      setCellRaw(rowId, colId, finalVal);
    },
    [canEdit, ydoc, snapshot.colMeta, snapshot.rows, snapshot.cols, setCellRaw],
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
      const rowsArr = ydoc.getArray<string>(SHEET_YDOC_KEYS.rows);
      const deletedRowsMap = ydoc.getMap<boolean>(SHEET_YDOC_KEYS.deletedRows);
      const cellsMap = ydoc.getMap<CellRawValue>(SHEET_YDOC_KEYS.cells);
      const snap = yDocToSnapshot(ydoc);
      const delSet = new Set(rowIds.filter((id) => snap.rows.includes(id)));
      if (delSet.size === 0) return;
      if (snap.rows.length - delSet.size < 1) {
        setNotice('A spreadsheet must keep at least 1 row.');
        return;
      }
      const formulaUpdates = rewriteDeletedRangeEndpoints(snap.cells, snap.rows, delSet, snap.cols, new Set());

      ydoc.transact(() => {
        for (const [k, updated] of Object.entries(formulaUpdates)) cellsMap.set(k, updated);
        for (const k of Object.keys(snap.cells)) {
          const rId = k.split(':')[0]!;
          if (delSet.has(rId)) cellsMap.delete(k);
        }
        // Record deletion tombstones atomically alongside sheet_rows removal so
        // delayed socket deletes never resurrect across a server permanent sort (spec §1.3).
        for (const rId of delSet) deletedRowsMap.set(rId, true);
        for (let i = rowsArr.length - 1; i >= 0; i -= 1) {
          if (delSet.has(rowsArr.get(i))) rowsArr.delete(i, 1);
        }
      }, LOCAL_UNDO_ORIGIN);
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
      const colsArr = ydoc.getArray<string>(SHEET_YDOC_KEYS.cols);
      const deletedColsMap = ydoc.getMap<boolean>(SHEET_YDOC_KEYS.deletedCols);
      const colMetaMap = ydoc.getMap<ColumnMeta>(SHEET_YDOC_KEYS.colMeta);
      const cellsMap = ydoc.getMap<CellRawValue>(SHEET_YDOC_KEYS.cells);
      const snap = yDocToSnapshot(ydoc);
      const delSet = new Set(colIds.filter((id) => snap.cols.includes(id)));
      if (delSet.size === 0) return;
      if (snap.cols.length - delSet.size < 1) {
        setNotice('A spreadsheet must keep at least 1 column.');
        return;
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
      }, LOCAL_UNDO_ORIGIN);
    },
    [canEdit, ydoc],
  );

  const updateColMeta = useCallback(
    (colId: string, patch: Partial<ColumnMeta>) => {
      if (!canEdit || !ydoc) return;
      const colMetaMap = ydoc.getMap<ColumnMeta>(SHEET_YDOC_KEYS.colMeta);
      const existing = colMetaMap.get(colId) ?? { name: 'Column', type: 'auto' as const, width: SHEET_LIMITS.defaultColWidth };
      const nextType = patch.type ?? existing.type;
      const rawName = (patch.name ?? existing.name).trim().slice(0, SHEET_LIMITS.maxLabelChars);
      const nextFormat = patch.format !== undefined ? patch.format : existing.format;
      const hasFormat = nextFormat && Object.keys(nextFormat).length > 0;
      const next: ColumnMeta = {
        name: rawName || 'Column',
        type: nextType,
        width: Math.max(SHEET_LIMITS.minColWidth, Math.min(SHEET_LIMITS.maxColWidth, Math.round(patch.width ?? existing.width))),
        ...(hasFormat ? { format: nextFormat } : {}),
        ...(nextType === 'select' ? { options: patch.options ?? existing.options ?? [] } : {}),
      };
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
        const readRes = await api.get(`/api/documents/${encodeURIComponent(documentId)}/sheet`);
        if (!readRes.ok) {
          setNotice('Could not read the latest spreadsheet revision before sorting.');
          return;
        }
        const readBody = (await readRes.json()) as { sheet?: { revision?: number } };
        const expectedRevision = typeof readBody.sheet?.revision === 'number' ? readBody.sheet.revision : undefined;
        const res = await api.post(`/api/documents/${encodeURIComponent(documentId)}/sheet/sort`, {
          col_id: colId,
          direction,
          preserve_header_row: preserveHeaderRow,
          ...(expectedRevision !== undefined ? { expected_revision: expectedRevision } : {}),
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
    [canEdit, documentId],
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
    setCellInput,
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

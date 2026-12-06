'use client';

// Dual-axis virtualised 2D spreadsheet grid (@tanstack/react-virtual, MIT).
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ChevronDown, Filter } from 'lucide-react';
import {
  cellKey,
  formatA1Ref,
  SHEET_LIMITS,
  type ColumnMeta,
  type ComputedCellValue,
} from '@deft/sheet-schema';
import { collaboratorName } from '@/lib/collab-people';
import {
  columnHeaderLabel,
  formatSelectionLabel,
  isCellInSelection,
  moveSelection,
  normalizeSelection,
} from '@/lib/sheet-view-model';
import {
  buildPastePlan,
  DEFT_SHEET_CLIPBOARD_MIME,
  serializeSelectionForClipboard,
  type InternalClipboardPayload,
} from '@/lib/sheet-clipboard';
import { SheetColumnMenu } from './sheet-column-menu';
import { SheetFormulaBar } from './sheet-formula-bar';
import { SheetToolbar } from './sheet-toolbar';
import type { SheetModel } from './use-sheet-model';

const ROW_HEIGHT = 30;
const HEADER_HEIGHT = 32;
const GUTTER_WIDTH = 48;

export function SheetGrid({
  model,
  canEdit,
  names,
}: {
  model: SheetModel;
  canEdit: boolean;
  names: ReadonlyMap<string, string>;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const inlineInputRef = useRef<HTMLInputElement>(null);

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [openColMenuId, setOpenColMenuId] = useState<string | null>(null);
  const [rowMenuIdx, setRowMenuIdx] = useState<number | null>(null);
  const [draggingSelection, setDraggingSelection] = useState(false);
  const [internalClipFallback, setInternalClipFallback] = useState<InternalClipboardPayload | null>(null);

  const { snapshot, computed, visibleRowIndices, selection, setSelection } = model;
  const normSel = useMemo(() => normalizeSelection(selection), [selection]);
  const selectionLabel = useMemo(() => formatSelectionLabel(selection), [selection]);

  const activeSrcRowIdx = visibleRowIndices[selection.anchorRow] ?? 0;
  const activeRowId = snapshot.rows[activeSrcRowIdx] ?? null;
  const activeColId = snapshot.cols[selection.anchorCol] ?? null;
  const activeColMeta: ColumnMeta | null = activeColId ? (snapshot.colMeta[activeColId] ?? null) : null;

  const activeCellFormulaOrRaw = useMemo(() => {
    if (!activeRowId || !activeColId) return '';
    return model.getCellDisplayFormulaOrRaw(activeRowId, activeColId);
  }, [activeRowId, activeColId, model]);

  // Keep draft synced when moving selection while not editing
  useEffect(() => {
    if (!editing) {
      setDraft(activeCellFormulaOrRaw);
    }
  }, [editing, activeCellFormulaOrRaw]);

  useEffect(() => {
    if (editing) {
      inlineInputRef.current?.focus();
    }
  }, [editing]);

  // Stop mouse-drag selection on global mouseup
  useEffect(() => {
    if (!draggingSelection) return;
    const stop = () => setDraggingSelection(false);
    window.addEventListener('mouseup', stop);
    return () => window.removeEventListener('mouseup', stop);
  }, [draggingSelection]);

  const colWidthOf = useCallback(
    (colIndex: number) => {
      const colId = snapshot.cols[colIndex];
      const w = colId ? snapshot.colMeta[colId]?.width : undefined;
      return w && w >= SHEET_LIMITS.minColWidth ? w : SHEET_LIMITS.defaultColWidth;
    },
    [snapshot.cols, snapshot.colMeta],
  );

  const rowVirtualizer = useVirtualizer({
    count: visibleRowIndices.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 10,
    initialRect: { width: 1024, height: 600 },
  });

  const colVirtualizer = useVirtualizer({
    horizontal: true,
    count: snapshot.cols.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: colWidthOf,
    overscan: 3,
    initialRect: { width: 1024, height: 600 },
  });

  // Re-measure column virtualizer when widths change
  useEffect(() => {
    colVirtualizer.measure();
  }, [snapshot.colMeta, colVirtualizer]);

  const beginEdit = useCallback(
    (seed?: string) => {
      if (!canEdit || !activeRowId || !activeColId) return;
      setDraft(seed !== undefined ? seed : activeCellFormulaOrRaw);
      setEditing(true);
    },
    [canEdit, activeRowId, activeColId, activeCellFormulaOrRaw],
  );

  const commitEdit = useCallback(
    (moveDown = false) => {
      if (!editing) return;
      if (canEdit && activeRowId && activeColId) {
        model.setCellInput(activeRowId, activeColId, draft);
      }
      setEditing(false);
      if (moveDown) {
        setSelection((prev) => moveSelection(prev, 'down', visibleRowIndices.length, snapshot.cols.length));
      }
      gridRef.current?.focus();
    },
    [editing, canEdit, activeRowId, activeColId, draft, model, setSelection, visibleRowIndices.length, snapshot.cols.length],
  );

  const cancelEdit = useCallback(() => {
    setEditing(false);
    setDraft(activeCellFormulaOrRaw);
    gridRef.current?.focus();
  }, [activeCellFormulaOrRaw]);

  const handleCopy = useCallback(
    (e: ClipboardEvent<HTMLDivElement>) => {
      if (editing) return;
      e.preventDefault();
      const { tsv, internal } = serializeSelectionForClipboard(snapshot, computed, selection, visibleRowIndices);
      setInternalClipFallback(internal);
      e.clipboardData.setData('text/plain', tsv);
      try {
        e.clipboardData.setData(DEFT_SHEET_CLIPBOARD_MIME, JSON.stringify(internal));
      } catch {
        // Some browsers reject custom MIME types; internalClipFallback handles same-tab paste.
      }
    },
    [editing, snapshot, computed, selection, visibleRowIndices],
  );

  const handleCut = useCallback(
    (e: ClipboardEvent<HTMLDivElement>) => {
      if (editing || !canEdit) return;
      handleCopy(e);
      model.clearSelectionCells();
    },
    [editing, canEdit, handleCopy, model],
  );

  const handlePaste = useCallback(
    (e: ClipboardEvent<HTMLDivElement>) => {
      if (editing || !canEdit) return;
      e.preventDefault();
      const text = e.clipboardData.getData('text/plain');
      let internal: InternalClipboardPayload | null = null;
      try {
        const rawInternal = e.clipboardData.getData(DEFT_SHEET_CLIPBOARD_MIME);
        if (rawInternal) {
          internal = JSON.parse(rawInternal) as InternalClipboardPayload;
        } else if (internalClipFallback) {
          const { tsv } = serializeSelectionForClipboard(snapshot, computed, selection, visibleRowIndices);
          if (text === tsv) internal = internalClipFallback;
        }
      } catch {
        internal = null;
      }

      const plan = buildPastePlan({
        snapshot,
        visibleRowIndices,
        targetVisibleRow: normSel.minRow,
        targetCol: normSel.minCol,
        text,
        internal,
      });
      if (!plan.ok) {
        model.showNotice(plan.message);
        return;
      }
      model.applyCellBatch(plan.updates);
      setSelection({
        anchorRow: normSel.minRow,
        anchorCol: normSel.minCol,
        focusRow: plan.endVisibleRow,
        focusCol: plan.endCol,
      });
    },
    [editing, canEdit, internalClipFallback, snapshot, computed, selection, visibleRowIndices, normSel, model, setSelection],
  );

  const onGridKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      if (editing) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) model.redo();
        else model.undo();
        return;
      }
      if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        model.redo();
        return;
      }
      if (mod && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        if (visibleRowIndices.length > 0 && snapshot.cols.length > 0) {
          setSelection({ anchorRow: 0, anchorCol: 0, focusRow: visibleRowIndices.length - 1, focusCol: snapshot.cols.length - 1 });
        }
        return;
      }

      const rows = visibleRowIndices.length;
      const cols = snapshot.cols.length;

      if (e.key === 'ArrowUp') { e.preventDefault(); setSelection((s) => moveSelection(s, 'up', rows, cols, { extend: e.shiftKey })); return; }
      if (e.key === 'ArrowDown') { e.preventDefault(); setSelection((s) => moveSelection(s, 'down', rows, cols, { extend: e.shiftKey })); return; }
      if (e.key === 'ArrowLeft') { e.preventDefault(); setSelection((s) => moveSelection(s, 'left', rows, cols, { extend: e.shiftKey })); return; }
      if (e.key === 'ArrowRight') { e.preventDefault(); setSelection((s) => moveSelection(s, 'right', rows, cols, { extend: e.shiftKey })); return; }
      if (e.key === 'Tab') { e.preventDefault(); setSelection((s) => moveSelection(s, e.shiftKey ? 'left' : 'right', rows, cols)); return; }
      if (e.key === 'Home') { e.preventDefault(); setSelection((s) => moveSelection(s, 'home', rows, cols, { extend: e.shiftKey })); return; }
      if (e.key === 'End') { e.preventDefault(); setSelection((s) => moveSelection(s, 'end', rows, cols, { extend: e.shiftKey })); return; }
      if (e.key === 'PageUp') { e.preventDefault(); setSelection((s) => moveSelection(s, 'pageUp', rows, cols, { extend: e.shiftKey })); return; }
      if (e.key === 'PageDown') { e.preventDefault(); setSelection((s) => moveSelection(s, 'pageDown', rows, cols, { extend: e.shiftKey })); return; }

      if (!canEdit) return;

      if (e.key === 'Enter' || e.key === 'F2') {
        e.preventDefault();
        beginEdit();
        return;
      }
      if (e.key === ' ' && activeRowId && activeColId && activeColMeta?.type === 'checkbox') {
        e.preventDefault();
        const curVal = computed.values[cellKey(activeRowId, activeColId)];
        const checked = curVal?.t === 'boolean' ? curVal.v : curVal?.d === 'TRUE';
        model.setCellRaw(activeRowId, activeColId, !checked);
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        model.clearSelectionCells();
        return;
      }
      if (!mod && !e.altKey && e.key.length === 1) {
        e.preventDefault();
        beginEdit(e.key);
      }
    },
    [editing, canEdit, visibleRowIndices.length, snapshot.cols.length, setSelection, beginEdit, model, activeRowId, activeColId, activeColMeta?.type, computed.values],
  );

  // Column drag resize
  const startColResize = (colId: string, startWidth: number, e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const onMove = (ev: globalThis.MouseEvent) => {
      const next = Math.max(SHEET_LIMITS.minColWidth, Math.min(SHEET_LIMITS.maxColWidth, startWidth + (ev.clientX - startX)));
      model.updateColMeta(colId, { width: next });
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  // Map remote selections to visible cell keys for lightweight lookup
  const remoteOutlineByCell = useMemo(() => {
    const map = new Map<string, { color: string; label: string }>();
    for (const remote of model.remoteSelections) {
      const rIdx = model.rowIndexMap.get(remote.startRowId);
      const cIdx = model.colIndexMap.get(remote.startColId);
      if (rIdx === undefined || cIdx === undefined) continue;
      map.set(`${remote.startRowId}:${remote.startColId}`, {
        color: remote.color,
        label: collaboratorName(names, remote.userId),
      });
    }
    return map;
  }, [model.remoteSelections, model.rowIndexMap, model.colIndexMap, names]);

  const totalWidth = colVirtualizer.getTotalSize() + GUTTER_WIDTH;
  const totalHeight = rowVirtualizer.getTotalSize() + HEADER_HEIGHT;

  const openColIdx = openColMenuId ? (model.colIndexMap.get(openColMenuId) ?? -1) : -1;
  const openColMeta = openColMenuId ? snapshot.colMeta[openColMenuId] : undefined;

  const activeComputed = activeRowId && activeColId ? computed.values[cellKey(activeRowId, activeColId)] : undefined;
  const liveStatusText = `${selectionLabel}${activeComputed && activeComputed.t !== 'empty' ? `: ${activeComputed.d}` : ': empty'}${model.sort ? `, sorted ${model.sort.direction}` : ''}${model.filters.length > 0 ? `, ${model.filters.length} filter${model.filters.length === 1 ? '' : 's'} active` : ''}`;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" style={{ background: 'var(--surface)' }}>
      <span className="sr-only" role="status" aria-live="polite">{liveStatusText}</span>
      <SheetToolbar
        canEdit={canEdit}
        canUndo={model.canUndo}
        canRedo={model.canRedo}
        onUndo={model.undo}
        onRedo={model.redo}
        activeColId={activeColId}
        activeColMeta={activeColMeta}
        onChangeColType={(colId, type) => model.updateColMeta(colId, { type })}
        onAddRow={() => model.insertRow(snapshot.rows.length)}
        onAddCol={() => model.insertCol(snapshot.cols.length)}
        frozenRows={snapshot.meta.frozenRows}
        onToggleFreezeHeader={() => model.setFrozenRows(snapshot.meta.frozenRows > 0 ? 0 : 1)}
        sort={model.sort}
        filters={model.filters}
        onClearView={model.clearViewFilters}
        rowCount={snapshot.rows.length}
        colCount={snapshot.cols.length}
        populatedCount={model.populatedCount}
        sizeWarning={model.sizeWarning}
      />

      <SheetFormulaBar
        selectionLabel={selectionLabel}
        value={editing ? draft : activeCellFormulaOrRaw}
        editing={editing}
        canEdit={canEdit}
        onChange={setDraft}
        onFocusEdit={() => beginEdit()}
        onCommit={commitEdit}
        onCancel={cancelEdit}
      />

      {model.notice && (
        <div
          role="alert"
          className="flex items-center justify-between border-b px-3 py-1.5 text-[12px]"
          style={{ background: 'var(--surface-container-high)', borderColor: 'var(--outline-variant)', color: 'var(--danger)' }}
        >
          <span>{model.notice}</span>
          <button type="button" onClick={model.clearNotice} className="underline">Dismiss</button>
        </div>
      )}

      {/* Virtualised 2D Grid Viewport */}
      <div
        ref={scrollRef}
        className="relative min-h-0 flex-1 overflow-auto overscroll-contain select-none"
      >
        <div
          ref={gridRef}
          role="grid"
          tabIndex={0}
          aria-label="Spreadsheet grid"
          aria-rowcount={visibleRowIndices.length}
          aria-colcount={snapshot.cols.length}
          onKeyDown={onGridKeyDown}
          onCopy={handleCopy}
          onCut={handleCut}
          onPaste={handlePaste}
          className="relative outline-none"
          style={{ width: totalWidth, height: totalHeight }}
        >
          {/* Sticky Top-Left Corner */}
          <div
            className="sticky left-0 top-0 z-30 flex items-center justify-center border-b border-r text-[11px] font-medium"
            style={{
              width: GUTTER_WIDTH,
              height: HEADER_HEIGHT,
              background: 'var(--surface-container)',
              borderColor: 'var(--outline-variant)',
              color: 'var(--on-surface-variant)',
            }}
          />

          {/* Sticky Column Headers */}
          <div
            className="sticky top-0 z-20"
            style={{ height: HEADER_HEIGHT, marginTop: -HEADER_HEIGHT, marginLeft: GUTTER_WIDTH }}
          >
            {colVirtualizer.getVirtualItems().map((vCol) => {
              const colId = snapshot.cols[vCol.index]!;
              const meta = snapshot.colMeta[colId] ?? { name: '', type: 'auto' as const, width: SHEET_LIMITS.defaultColWidth };
              const hasFilter = model.filters.some((f) => f.colId === colId);
              const isSorted = model.sort?.colId === colId;
              const isSelectedCol = vCol.index >= normSel.minCol && vCol.index <= normSel.maxCol;

              return (
                <div
                  key={colId}
                  role="columnheader"
                  aria-colindex={vCol.index + 1}
                  aria-sort={isSorted ? (model.sort?.direction === 'asc' ? 'ascending' : 'descending') : 'none'}
                  className="absolute top-0 flex items-center justify-between border-b border-r px-2 text-[12px] font-medium"
                  style={{
                    left: vCol.start,
                    width: vCol.size,
                    height: HEADER_HEIGHT,
                    background: isSelectedCol ? 'var(--surface-container-high)' : 'var(--surface-container)',
                    borderColor: 'var(--outline-variant)',
                    color: 'var(--on-surface)',
                  }}
                >
                  <span className="truncate">
                    {columnHeaderLabel(vCol.index, meta.name)}
                    {isSorted ? (model.sort?.direction === 'asc' ? ' ↑' : ' ↓') : ''}
                  </span>
                  <div className="flex shrink-0 items-center gap-0.5">
                    {hasFilter && <Filter size={11} style={{ color: 'var(--primary)' }} />}
                    <button
                      type="button"
                      aria-label={`Column ${columnHeaderLabel(vCol.index, meta.name)} menu`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setOpenColMenuId((cur) => (cur === colId ? null : colId));
                      }}
                      className="rounded p-0.5 hover:bg-[var(--bg-hover)]"
                    >
                      <ChevronDown size={13} />
                    </button>
                  </div>
                  {canEdit && (
                    <div
                      aria-hidden="true"
                      onMouseDown={(e) => startColResize(colId, vCol.size, e)}
                      className="absolute right-0 top-0 h-full w-1.5 cursor-col-resize hover:bg-[var(--primary)]"
                    />
                  )}
                </div>
              );
            })}
          </div>

          {/* Virtualised Rows */}
          {rowVirtualizer.getVirtualItems().map((vRow) => {
            const srcRowIdx = visibleRowIndices[vRow.index]!;
            const rowId = snapshot.rows[srcRowIdx]!;
            const isSelectedRow = vRow.index >= normSel.minRow && vRow.index <= normSel.maxRow;
            const isFrozenTop = vRow.index < snapshot.meta.frozenRows;

            return (
              <div
                key={rowId}
                role="row"
                aria-rowindex={vRow.index + 1}
                className="absolute left-0 flex"
                style={{
                  top: HEADER_HEIGHT + vRow.start,
                  height: ROW_HEIGHT,
                  width: totalWidth,
                  zIndex: isFrozenTop ? 15 : 1,
                }}
              >
                {/* Sticky Row Gutter */}
                <button
                  type="button"
                  aria-label={`Row ${srcRowIdx + 1} actions`}
                  onClick={() => setRowMenuIdx((cur) => (cur === srcRowIdx ? null : srcRowIdx))}
                  className="sticky left-0 z-10 flex shrink-0 items-center justify-center border-b border-r text-[11px] tabular-nums hover:bg-[var(--bg-hover)]"
                  style={{
                    width: GUTTER_WIDTH,
                    height: ROW_HEIGHT,
                    background: isSelectedRow ? 'var(--surface-container-high)' : 'var(--surface-container)',
                    borderColor: 'var(--outline-variant)',
                    color: 'var(--on-surface-variant)',
                  }}
                >
                  {srcRowIdx + 1}
                </button>

                {/* Virtualised Cells in Row */}
                <div className="relative flex-1" style={{ height: ROW_HEIGHT }}>
                  {colVirtualizer.getVirtualItems().map((vCol) => {
                    const colId = snapshot.cols[vCol.index]!;
                    const meta = snapshot.colMeta[colId];
                    const k = cellKey(rowId, colId);
                    const val: ComputedCellValue | undefined = computed.values[k];
                    const isAnchor = vRow.index === selection.anchorRow && vCol.index === selection.anchorCol;
                    const inSel = isCellInSelection(vRow.index, vCol.index, normSel);
                    const remote = remoteOutlineByCell.get(k);
                    const isNumeric = val?.t === 'number' || meta?.type === 'number' || meta?.type === 'currency';
                    const isError = val?.t === 'error';

                    return (
                      <div
                        key={colId}
                        role="gridcell"
                        aria-colindex={vCol.index + 1}
                        aria-selected={inSel}
                        aria-readonly={!canEdit || undefined}
                        title={isError ? val.e : undefined}
                        data-cell={`${vRow.index}:${vCol.index}`}
                        onMouseDown={(e) => {
                          // Formula point-and-click: clicking a cell while editing a formula inserts its A1 ref.
                          if (editing && draft.startsWith('=') && !isAnchor) {
                            e.preventDefault();
                            const ref = formatA1Ref(srcRowIdx, vCol.index);
                            setDraft((prev) => `${prev}${ref}`);
                            inlineInputRef.current?.focus();
                            return;
                          }
                          if (editing && !isAnchor) commitEdit(false);
                          if (e.shiftKey) {
                            setSelection((prev) => ({ ...prev, focusRow: vRow.index, focusCol: vCol.index }));
                          } else {
                            setSelection({ anchorRow: vRow.index, anchorCol: vCol.index, focusRow: vRow.index, focusCol: vCol.index });
                            setDraggingSelection(true);
                          }
                          setOpenColMenuId(null);
                          setRowMenuIdx(null);
                        }}
                        onMouseEnter={() => {
                          if (draggingSelection) {
                            setSelection((prev) => ({ ...prev, focusRow: vRow.index, focusCol: vCol.index }));
                          }
                        }}
                        onDoubleClick={() => beginEdit()}
                        className={`absolute top-0 flex items-center overflow-hidden border-b border-r px-2 text-[13px] ${isNumeric ? 'justify-end tabular-nums' : 'justify-start'}`}
                        style={{
                          left: vCol.start,
                          width: vCol.size,
                          height: ROW_HEIGHT,
                          background: inSel && !isAnchor
                            ? 'color-mix(in srgb, var(--primary) 12%, var(--surface))'
                            : isFrozenTop
                              ? 'var(--surface-container)'
                              : 'var(--surface)',
                          borderColor: 'var(--outline-variant)',
                          color: isError ? 'var(--danger)' : 'var(--on-surface)',
                          boxShadow: isAnchor
                            ? 'inset 0 0 0 2px var(--primary)'
                            : remote
                              ? `inset 0 0 0 2px ${remote.color}`
                              : undefined,
                        }}
                      >
                        {isAnchor && editing ? (
                          meta?.type === 'select' && meta.options && meta.options.length > 0 ? (
                            <select
                              autoFocus
                              aria-label="Pick-list value"
                              value={draft}
                              onChange={(e) => {
                                model.setCellRaw(rowId, colId, e.target.value || null);
                                setEditing(false);
                                gridRef.current?.focus();
                              }}
                              onBlur={() => setEditing(false)}
                              className="h-full w-full bg-transparent text-[13px] outline-none"
                            >
                              <option value="">—</option>
                              {meta.options.map((opt) => (
                                <option key={opt.id} value={opt.id}>{opt.label}</option>
                              ))}
                            </select>
                          ) : (
                            <input
                              ref={inlineInputRef}
                              type={meta?.type === 'date' && !draft.startsWith('=') ? 'date' : 'text'}
                              value={draft}
                              onChange={(e) => setDraft(e.target.value)}
                              onKeyDown={(e) => {
                                e.stopPropagation();
                                if (e.key === 'Enter') { e.preventDefault(); commitEdit(true); }
                                else if (e.key === 'Escape') { e.preventDefault(); cancelEdit(); }
                                else if (e.key === 'Tab') {
                                  e.preventDefault();
                                  commitEdit(false);
                                  setSelection((s) => moveSelection(s, e.shiftKey ? 'left' : 'right', visibleRowIndices.length, snapshot.cols.length));
                                }
                              }}
                              onBlur={() => commitEdit(false)}
                              className="h-full w-full bg-transparent font-mono text-[13px] outline-none"
                            />
                          )
                        ) : meta?.type === 'checkbox' ? (
                          <input
                            type="checkbox"
                            aria-label={`Checkbox row ${srcRowIdx + 1} col ${vCol.index + 1}`}
                            checked={val?.t === 'boolean' ? val.v : val?.d === 'TRUE'}
                            disabled={!canEdit}
                            onChange={(e) => model.setCellRaw(rowId, colId, e.target.checked)}
                            onMouseDown={(e) => e.stopPropagation()}
                            className="mx-auto h-4 w-4 accent-[var(--primary)]"
                          />
                        ) : meta?.type === 'select' && val && val.t !== 'empty' ? (
                          <span
                            className="truncate rounded-full px-2 py-0.5 text-[11px] font-medium"
                            style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface)' }}
                          >
                            {val.d}
                          </span>
                        ) : (
                          <span className="truncate">{val ? val.d : ''}</span>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>

        {/* Column Options Popover */}
        {openColMenuId && openColMeta && openColIdx >= 0 && (
          <div className="fixed right-6 top-36 z-40">
            <SheetColumnMenu
              colId={openColMenuId}
              colIndex={openColIdx}
              meta={openColMeta}
              canEdit={canEdit}
              activeSort={model.sort}
              activeFilter={model.filters.find((f) => f.colId === openColMenuId) ?? null}
              onClose={() => setOpenColMenuId(null)}
              onUpdateMeta={(patch) => model.updateColMeta(openColMenuId, patch)}
              onSortView={(dir) => model.setSort({ colId: openColMenuId, direction: dir, preserveHeaderRow: true })}
              onSortPermanent={(dir) => { void model.sortSheetPermanently(openColMenuId, dir, true); }}
              onSetFilter={model.setFilter}
              onClearFilter={() => model.removeFilter(openColMenuId)}
              onInsertLeft={() => model.insertCol(openColIdx)}
              onInsertRight={() => model.insertCol(openColIdx + 1)}
              onDeleteCol={() => model.deleteCols([openColMenuId])}
            />
          </div>
        )}

        {/* Row Actions Popover */}
        {rowMenuIdx !== null && canEdit && snapshot.rows[rowMenuIdx] && (
          <div
            role="menu"
            className="fixed left-16 top-44 z-40 flex flex-col rounded-lg border py-1 text-[12px] shadow-lg"
            style={{ background: 'var(--surface-container)', borderColor: 'var(--outline-variant)', color: 'var(--on-surface)' }}
          >
            <button
              type="button"
              onClick={() => { model.insertRow(rowMenuIdx); setRowMenuIdx(null); }}
              className="px-3 py-1.5 text-left hover:bg-[var(--bg-hover)]"
            >
              Insert row above
            </button>
            <button
              type="button"
              onClick={() => { model.insertRow(rowMenuIdx + 1); setRowMenuIdx(null); }}
              className="px-3 py-1.5 text-left hover:bg-[var(--bg-hover)]"
            >
              Insert row below
            </button>
            <button
              type="button"
              onClick={() => { model.deleteRows([snapshot.rows[rowMenuIdx]!]); setRowMenuIdx(null); }}
              className="px-3 py-1.5 text-left hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--danger)' }}
            >
              Delete row {rowMenuIdx + 1}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

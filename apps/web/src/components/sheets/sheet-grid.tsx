'use client';

// Dual-axis virtualised 2D spreadsheet grid (@tanstack/react-virtual, MIT).
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CompositionEvent,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import { flushSync } from 'react-dom';
import { defaultRangeExtractor, useVirtualizer, type Range } from '@tanstack/react-virtual';
import { ChevronDown, Filter } from 'lucide-react';
import {
  cellKey,
  formatA1Range,
  formatA1Ref,
  resolveSheetCommentAnchor,
  SHEET_LIMITS,
  type CellRawValue,
  type ColumnMeta,
  type ComputedCellValue,
} from '@deft/sheet-schema';
import { AnchoredOverlay, AppMenu, type AppMenuItem } from '@/components/overlay-primitives';
import { collaboratorName } from '@/lib/collab-people';
import { beginsWithYear, LAST_DATE, typedDate, typedWith, yearFirstDate } from '@/lib/typed-date';
import { isSheetRangeAnchor, type CommentDraft, type CommentThread } from '@/lib/document-comments';
import {
  buildSheetCommentDraftFromSelection,
  clampSelectionToView,
  columnHeaderLabel,
  formatSelectionLabel,
  insertOrReplaceFormulaRef,
  isCellInSelection,
  moveSelection,
  normalizeSelection,
} from '@/lib/sheet-view-model';
import {
  buildPastePlan,
  countRowsAndCols,
  DEFT_SHEET_CLIPBOARD_MIME,
  serializeSelectionForClipboard,
  type InternalClipboardPayload,
} from '@/lib/sheet-clipboard';
import { SheetCellActions } from './sheet-cell-actions';
import { SheetColumnMenu } from './sheet-column-menu';
import { SheetFormulaBar } from './sheet-formula-bar';
import { SheetToolbar } from './sheet-toolbar';
import { cellEditable, oneLine, removeTyped, typedEnd, typedText, useCellTyping } from './use-cell-typing';
import type { SheetModel } from './use-sheet-model';

const ROW_HEIGHT = 30;
const HEADER_HEIGHT = 32;
const GUTTER_WIDTH = 48;
/** How long "Copied." and its like stay. */
const FLASH_MS = 2500;

/**
 * What goes to the clipboard when the copied cells show nothing but do hold something (a formula such as =""):
 * a zero-width space, so that an emptied clipboard or a picture, which read as no text, are never taken for it.
 */
const BLANK_COPY = '\u200B';
/** What copying and pasting need of the event, React's or the browser's own. */
type GridClipboardEvent = { clipboardData: DataTransfer; preventDefault: () => void };
type Copied = { tsv: string; internal: InternalClipboardPayload };
function clipboardTextFor({ tsv, internal }: Copied): string {
  return !tsv && internal.matrix.some((row) => row.some((value) => value !== null)) ? BLANK_COPY : tsv;
}
/** Whether the clipboard still holds what this sheet put there. */
function isOwnCopy(text: string, copied: Copied): boolean {
  return text !== '' && text.replace(/\r\n/g, '\n') === clipboardTextFor(copied);
}

/** Copied cells by their own ids, each with the value that was copied. */
type HeldCells = Array<[string, CellRawValue | null]>;
/** The end of a Cut, from the button or the keyboard: the copied cells go only while they all hold what was copied. */
function removeCopied(model: SheetModel, held: HeldCells): boolean {
  const res = model.cutCells(Object.fromEntries(held));
  if (res.ok) return true;
  model.showNotice(res.changed ? 'Those cells changed while they were being copied, so nothing was removed.' : `Nothing was removed. ${res.message}`);
  return false;
}

/** The rows or columns to draw: those near the visible part, and always the selected cell's own. */
const withIndex = (index: number | undefined) => (range: Range) => {
  const drawn = defaultRangeExtractor(range);
  return index === undefined || drawn.includes(index) ? drawn : [...drawn, index].sort((a, b) => a - b);
};

/** What React says when it refuses an update, in development and in production. */
const REFUSED = /^Maximum update depth exceeded|^Minified React error #185;/;

/**
 * Takes what was typed. React refuses an update, once, while something else on the page keeps updating, and would then
 * take the letter out of the field again. The refusal is still reported. `take` may run twice, so it sets and never adds.
 */
function takeTyped(take: () => void): void {
  try {
    take();
  } catch (error) {
    if (!(error instanceof Error && REFUSED.test(error.message))) throw error;
    take();
    reportError(error);
  }
}

type FormulaPickDrag = {
  startRowId: string;
  startColId: string;
  insertStart: number;
  insertEnd: number;
};

export function SheetGrid({
  model,
  canEdit,
  canComment,
  names,
  comments,
  activeCommentId,
  onOpenComment,
  onComment,
  onExportCsv,
  onImportCsvFile,
  csvBusy,
  onExportExcel,
  onImportExcelFile,
}: {
  model: SheetModel;
  canEdit: boolean;
  canComment?: boolean;
  names: ReadonlyMap<string, string>;
  comments?: readonly CommentThread[];
  activeCommentId?: string | null;
  onOpenComment?: (commentId: string) => void;
  onComment?: (draft: CommentDraft) => void;
  onExportCsv?: () => void;
  onImportCsvFile?: (file: File) => void;
  csvBusy?: boolean;
  onExportExcel?: () => void;
  onImportExcelFile?: (file: File) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const inlineInputRef = useRef<HTMLInputElement>(null);
  const formulaBarInputRef = useRef<HTMLInputElement>(null);
  const cancellingRef = useRef(false);
  const editingRef = useRef(false);
  const editSourceRef = useRef<'inline' | 'bar'>('inline');
  const formulaPickRef = useRef<FormulaPickDrag | null>(null);
  const formulaPickCleanupRef = useRef<(() => void) | null>(null);
  const focusPendingRef = useRef(false);
  // On while this component moves the focus itself, or the window was left: such a focus does not scroll the sheet.
  const quietFocusRef = useRef(false);
  const draftRef = useRef('');
  const cellBarRef = useRef<HTMLDivElement>(null);
  const rowMenuAnchor = useRef<HTMLElement | null>(null);
  const colMenuAnchor = useRef<HTMLElement | null>(null);
  // The cell being edited by its own ids, and what it held when the editor opened: others may move or change it.
  // `pickList`: the edit began in a pick-list, and the column has been one ever since.
  const editTargetRef = useRef<{ rowId: string; colId: string; raw: CellRawValue | null; text: string; pickList: boolean } | null>(null);

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  // A date cell opened by a key that is no digit takes text, and so does one whose column became dates while it was open:
  // nothing typed is lost.
  const [dateAsText, setDateAsText] = useState(false);
  // The digit that opened a date field and should have landed in it. A 0 is left out: the field shows nothing for it, and
  // a date without it is the same date.
  const openedByRef = useRef<string | null>(null);
  // What the keys have written into a date field; once they begin with a year it goes on as text, to be read as a date.
  const dateKeysRef = useRef<string | null>(null);
  const yearFirstRef = useRef(false);
  const [openColMenuId, setOpenColMenuId] = useState<string | null>(null);
  const [rowMenuId, setRowMenuId] = useState<string | null>(null);
  const [draggingSelection, setDraggingSelection] = useState(false);
  const [formulaPicking, setFormulaPicking] = useState(false);
  // Touch has no Shift key: while this is on, the next cell tapped extends the selection.
  const [rangeMode, setRangeMode] = useState(false);
  const [internalClipFallback, setInternalClipFallback] = useState<{ tsv: string; internal: InternalClipboardPayload } | null>(null);

  // What the last cut copied, until it is pasted: a paste that writes nothing takes that cut back.
  const cutRef = useRef<string | null>(null);

  // A short line that says what a button did; it leaves by itself.
  const [flash, setFlash] = useState<string | null>(null);
  useEffect(() => {
    if (!flash) return;
    const timer = setTimeout(() => setFlash(null), FLASH_MS);
    return () => clearTimeout(timer);
  }, [flash]);

  draftRef.current = draft;

  const { snapshot, computed, visibleRowIndices, selection, setSelection } = model;
  // Read after a wait (the clipboard answers later): the sheet may have changed by then.
  const latestRef = useRef(model);
  latestRef.current = model;
  const effectiveSelection = useMemo(
    () => clampSelectionToView(selection, visibleRowIndices.length, snapshot.cols.length),
    [selection, visibleRowIndices.length, snapshot.cols.length],
  );
  const normSel = useMemo(
    () => (effectiveSelection ? normalizeSelection(effectiveSelection) : null),
    [effectiveSelection],
  );
  const selectionLabel = useMemo(
    () => (effectiveSelection ? formatSelectionLabel(effectiveSelection, visibleRowIndices) : '—'),
    [effectiveSelection, visibleRowIndices],
  );

  const activeSrcRowIdx = effectiveSelection ? visibleRowIndices[effectiveSelection.anchorRow] : undefined;
  const activeRowId = activeSrcRowIdx !== undefined ? (snapshot.rows[activeSrcRowIdx] ?? null) : null;
  const activeColId = effectiveSelection ? (snapshot.cols[effectiveSelection.anchorCol] ?? null) : null;
  const activeColMeta: ColumnMeta | null = activeColId ? (snapshot.colMeta[activeColId] ?? null) : null;
  const activeCellDomId = effectiveSelection ? `sheet-cell-${effectiveSelection.anchorRow}-${effectiveSelection.anchorCol}` : null;
  const editTarget = editTargetRef.current;
  const editingHere = editing && editTarget?.rowId === activeRowId && editTarget.colId === activeColId;

  const focusQuietly = useCallback((el: HTMLElement | null) => {
    quietFocusRef.current = true;
    el?.focus({ preventScroll: true });
    quietFocusRef.current = false;
  }, []);

  const hasPickList = (meta: ColumnMeta | null | undefined) => meta?.type === 'select' && (meta.options?.length ?? 0) > 0;
  const activePickList = hasPickList(activeColMeta);
  const typing = useCellTyping({ canEdit, textCell: activeColMeta?.type !== 'checkbox' && !activePickList, editingRef, gridRef, focusQuietly });
  const { activeRef: typedInCellRef, end: endTypingInCell, cellRef: activeCellRef } = typing;

  // A replacement looks selected, but an in-flight key (including autorepeat) still belongs to
  // the old cell. A click or keyboard navigation makes a fresh selection.
  const canWriteSelection = useCallback(() => {
    if (!selection.replaced) return true;
    setFlash('That cell is gone. Select a cell to edit it.');
    return false;
  }, [selection.replaced]);

  const activeCellFormulaOrRaw = useMemo(() => {
    if (!activeRowId || !activeColId) return '';
    return model.getCellDisplayFormulaOrRaw(activeRowId, activeColId);
  }, [activeRowId, activeColId, model]);

  // Keep draft synced when moving selection while not editing. An edit may have begun after this render: its text stays.
  useEffect(() => {
    if (!editing && !editingRef.current) {
      cancellingRef.current = false;
      setDraft(activeCellFormulaOrRaw);
    }
  }, [editing, activeCellFormulaOrRaw]);

  useEffect(() => {
    if (editingHere && !typing.active && editSourceRef.current === 'inline') {
      inlineInputRef.current?.focus();
    }
  }, [editingHere, typing.active, activeCellDomId]);

  const stopFormulaPick = useCallback(() => {
    formulaPickRef.current = null;
    setFormulaPicking(false);
    formulaPickCleanupRef.current?.();
    formulaPickCleanupRef.current = null;
  }, []);

  /** Ends an edit that cannot be saved. Changed text is quoted, so that it is not lost. */
  const dropEdit = useCallback((why: string) => {
    if (!editingRef.current) return;
    editingRef.current = false;
    stopFormulaPick();
    endTypingInCell();
    if (draftRef.current !== editTargetRef.current?.text) {
      model.showNotice(`${why}, so your text was not saved: “${draftRef.current}”`);
    }
    focusPendingRef.current = true;
    setEditing(false);
  }, [model, stopFormulaPick, endTypingInCell]);

  // Before anything else is done with a key or a press, so that no text is taken after the right to edit went.
  useLayoutEffect(() => {
    if (editing && !canEdit) dropEdit('You can no longer edit this sheet');
  }, [editing, canEdit, dropEdit]);

  useLayoutEffect(() => {
    if (editing && !editingHere) dropEdit('That cell is no longer visible');
  }, [editing, editingHere, dropEdit]);

  // The column can get another type while someone types in its cell. The edit then goes on in the cell's input, as one
  // that was open there. A pick-list has none, so there the edit ends, wherever it was typed.
  useLayoutEffect(() => {
    if (!editingHere || !editTargetRef.current) return;
    if (!activePickList) editTargetRef.current.pickList = false;
    else if (!editTargetRef.current.pickList) dropEdit('This column is a pick-list now');
    if (!typing.takesText && typing.active) endTypingInCell();
  }, [typing.takesText, typing.active, editingHere, activePickList, endTypingInCell, dropEdit]);

  useEffect(() => () => {
    formulaPickCleanupRef.current?.();
    formulaPickCleanupRef.current = null;
  }, []);

  // Stop mouse-drag selection and formula range picking on global mouseup
  useEffect(() => {
    if (!draggingSelection && !formulaPicking) return;
    const stop = () => {
      setDraggingSelection(false);
      stopFormulaPick();
    };
    window.addEventListener('mouseup', stop);
    return () => window.removeEventListener('mouseup', stop);
  }, [draggingSelection, formulaPicking, stopFormulaPick]);

  const colWidthOf = useCallback(
    (colIndex: number) => {
      const colId = snapshot.cols[colIndex];
      const w = colId ? snapshot.colMeta[colId]?.width : undefined;
      return w && w >= SHEET_LIMITS.minColWidth ? w : SHEET_LIMITS.defaultColWidth;
    },
    [snapshot.cols, snapshot.colMeta],
  );

  const frozenRowCount = Math.min(visibleRowIndices.length, Math.max(0, snapshot.meta.frozenRows));
  const frozenColCount = Math.min(snapshot.cols.length, Math.max(0, snapshot.meta.frozenCols));

  const { frozenColStarts, frozenColsWidth } = useMemo(() => {
    const starts: number[] = [];
    let acc = 0;
    for (let c = 0; c < frozenColCount; c += 1) {
      starts.push(acc);
      acc += colWidthOf(c);
    }
    return { frozenColStarts: starts, frozenColsWidth: acc };
  }, [frozenColCount, colWidthOf]);

  // The selected cell stays drawn wherever the sheet is scrolled to, so it keeps the focus and an open editor its text.
  const anchorRow = effectiveSelection?.anchorRow;
  const anchorCol = effectiveSelection?.anchorCol;
  const rowRangeExtractor = useMemo(() => withIndex(anchorRow), [anchorRow]);
  const colRangeExtractor = useMemo(() => withIndex(anchorCol), [anchorCol]);

  const rowVirtualizer = useVirtualizer({
    rangeExtractor: rowRangeExtractor,
    count: visibleRowIndices.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 10,
    paddingStart: HEADER_HEIGHT,
    scrollPaddingStart: HEADER_HEIGHT + frozenRowCount * ROW_HEIGHT,
    initialRect: { width: 1024, height: 600 },
  });

  const colVirtualizer = useVirtualizer({
    horizontal: true,
    rangeExtractor: colRangeExtractor,
    count: snapshot.cols.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: colWidthOf,
    overscan: 3,
    paddingStart: GUTTER_WIDTH,
    scrollPaddingStart: GUTTER_WIDTH + frozenColsWidth,
    initialRect: { width: 1024, height: 600 },
  });

  // Re-measure column virtualizer when widths change
  useEffect(() => {
    colVirtualizer.measure();
  }, [snapshot.colMeta, colVirtualizer]);

  const scrollToCell = useCallback((row: number, col: number) => {
    if (row >= frozenRowCount) rowVirtualizer.scrollToIndex(row, { align: 'auto' });
    if (col >= frozenColCount) colVirtualizer.scrollToIndex(col, { align: 'auto' });
  }, [frozenRowCount, frozenColCount, rowVirtualizer, colVirtualizer]);

  // Keep keyboard-selected cells scrolled into view across both axes (spec §10.2).
  // Rows and columns that come or go around the selected cell leave the sheet where it is.
  const shownRef = useRef<{ cell: string; rows: readonly number[]; cols: readonly string[] } | null>(null);
  useEffect(() => {
    if (!scrollRef.current || !effectiveSelection) return;
    const { focusRow, focusCol, replaced } = effectiveSelection;
    const before = shownRef.current;
    const cell = `${snapshot.rows[visibleRowIndices[focusRow]!]}:${snapshot.cols[focusCol]}`;
    shownRef.current = { cell, rows: visibleRowIndices, cols: snapshot.cols };
    const sheetChanged = before !== null && (before.rows !== visibleRowIndices || before.cols !== snapshot.cols);
    if (sheetChanged && (replaced || before.cell === cell)) return;
    scrollToCell(focusRow, focusCol);
  }, [effectiveSelection, scrollToCell, visibleRowIndices, snapshot.rows, snapshot.cols]);

  const showActiveCell = useCallback(() => {
    if (anchorRow !== undefined && anchorCol !== undefined) scrollToCell(anchorRow, anchorCol);
  }, [anchorRow, anchorCol, scrollToCell]);

  const focusActiveCell = useCallback(() => {
    if (activeCellDomId) {
      const el = document.getElementById(activeCellDomId);
      if (el) {
        focusQuietly(el);
        focusPendingRef.current = false;
        return;
      }
    }
    focusQuietly(gridRef.current);
  }, [activeCellDomId, focusQuietly]);

  // Moving across a frozen band unmounts even a keyed cell. Remember grid focus
  // before the browser drops it on the document body.
  const trackActiveCell = useCallback((cell: HTMLDivElement | null) => {
    if (!cell) return;
    activeCellRef.current = cell;
    return () => {
      if (cell.ownerDocument.activeElement === cell) focusPendingRef.current = true;
      endTypingInCell();
      if (activeCellRef.current === cell) activeCellRef.current = null;
    };
  }, [endTypingInCell, activeCellRef]);

  const beginEdit = useCallback(
    (seed?: string, source: 'inline' | 'bar' = 'inline', digit: string | null = null) => {
      if (!canEdit || !activeRowId || !activeColId) return;
      cancellingRef.current = false;
      editingRef.current = true;
      editSourceRef.current = source;
      editTargetRef.current = {
        rowId: activeRowId,
        colId: activeColId,
        raw: snapshot.cells[cellKey(activeRowId, activeColId)] ?? null,
        text: activeCellFormulaOrRaw,
        pickList: activePickList,
      };
      openedByRef.current = digit === '0' ? null : digit;
      dateKeysRef.current = digit ?? '';
      yearFirstRef.current = false;
      setDateAsText(activeColMeta?.type !== 'date' || (seed !== undefined && digit === null));
      setDraft(seed !== undefined ? seed : activeCellFormulaOrRaw);
      setEditing(true);
      if (source === 'inline') showActiveCell();
    },
    [canEdit, activeRowId, activeColId, activeColMeta?.type, activeCellFormulaOrRaw, activePickList, snapshot.cells, showActiveCell],
  );

  const commitEdit = useCallback(
    (moveDown = false, restoreFocus = true) => {
      if (!editingRef.current || cancellingRef.current) return;
      editingRef.current = false;
      stopFormulaPick();
      endTypingInCell();
      // An edit that changed nothing just ends: writing it back could undo someone else's change.
      const target = editTargetRef.current;
      let typed = draftRef.current;
      const field = editSourceRef.current === 'inline' ? inlineInputRef.current : null;
      if (target && field?.type === 'date') {
        const date = typedDate(field);
        if (date === null) model.showNotice('That date was not finished, so it was not saved.');
        if (date === null || typed !== target.text) typed = date ?? target.text;
      } else if (target && field && yearFirstRef.current && /^[\d\s\-/.]+$/.test(typed)) {
        const date = yearFirstDate(typed);
        if (date === null) model.showNotice('That date was not finished, so it was not saved.');
        typed = date ?? target.text;
      }
      if (target && typed !== target.text
        && !model.setCellInputIfUnchanged(target.rowId, target.colId, typed, target.raw)) {
        model.showNotice(`Someone else changed or removed that cell, so your text was not saved: “${typed}”`);
      }
      setEditing(false);
      if (moveDown) {
        focusPendingRef.current = restoreFocus;
        setSelection((prev) => moveSelection(prev, 'down', visibleRowIndices.length, snapshot.cols.length));
      } else if (restoreFocus) {
        focusPendingRef.current = true;
        focusActiveCell();
      } else {
        focusPendingRef.current = false;
      }
    },
    [stopFormulaPick, endTypingInCell, model, setSelection, visibleRowIndices.length, snapshot.cols.length, focusActiveCell],
  );

  // The page closes with a cell still open for typing (Back, a notice): no blur comes, so the text goes in here.
  const commitRef = useRef(commitEdit);
  useLayoutEffect(() => { commitRef.current = commitEdit; });
  useLayoutEffect(() => () => commitRef.current(false, false), []);

  const cancelEdit = useCallback(() => {
    // Synchronous guards prevent the inline input's blur handler from committing the cancelled draft.
    cancellingRef.current = true;
    editingRef.current = false;
    stopFormulaPick();
    endTypingInCell();
    focusPendingRef.current = true;
    setEditing(false);
    setDraft(activeCellFormulaOrRaw);
    focusActiveCell();
  }, [activeCellFormulaOrRaw, stopFormulaPick, endTypingInCell, focusActiveCell]);

  /** Text the browser itself put in a cell: from a composition, a dead key or an emoji picker. */
  const onCellInput = (e: FormEvent<HTMLDivElement>) => {
    const cell = e.target as HTMLElement;
    if (cell.getAttribute('role') !== 'gridcell') return;
    const text = typedText(cell);
    if (!typing.accepts(cell) || (!typedInCellRef.current && (!text || !canWriteSelection()))) {
      removeTyped(cell);
      return;
    }
    if (!typedInCellRef.current) {
      takeTyped(() => {
        beginEdit('', 'inline');
        typing.start();
      });
    } else {
      showEditor(cell, typedEnd(cell));
    }
    draftRef.current = text;
    takeTyped(() => setDraft(text));
  };

  // A cancelled composition that leaves nothing typed leaves the cell as it was.
  const onCellCompositionEnd = (e: CompositionEvent<HTMLDivElement>) => {
    if (typedInCellRef.current && e.target === activeCellRef.current && !typedText(activeCellRef.current)) cancelEdit();
  };

  /** What is typed in the cell goes on in its input, which has the focus and the caret at the end when this returns. */
  const goOnInInput = useCallback(() => {
    flushSync(endTypingInCell);
    const input = inlineInputRef.current;
    input?.focus();
    input?.setSelectionRange(input.value.length, input.value.length);
  }, [endTypingInCell]);

  const activeFormulaInput = () =>
    editSourceRef.current === 'bar' ? formulaBarInputRef.current : inlineInputRef.current;

  const insertFormulaRefAtCaret = useCallback((srcRowIdx: number, colIdx: number) => {
    endTypingInCell();
    const inputEl = activeFormulaInput();
    const current = draftRef.current;
    const selStart = inputEl?.selectionStart ?? current.length;
    const selEnd = inputEl?.selectionEnd ?? current.length;
    const refText = formatA1Ref(srcRowIdx, colIdx);
    const { nextDraft, insertStart, insertEnd } = insertOrReplaceFormulaRef(current, selStart, selEnd, refText);
    formulaPickCleanupRef.current?.();
    formulaPickRef.current = { startRowId: snapshot.rows[srcRowIdx]!, startColId: snapshot.cols[colIdx]!, insertStart, insertEnd };
    setFormulaPicking(true);
    const onMouseUp = () => {
      stopFormulaPick();
    };
    window.addEventListener('mouseup', onMouseUp, { once: true });
    formulaPickCleanupRef.current = () => window.removeEventListener('mouseup', onMouseUp);
    setDraft(nextDraft);
    requestAnimationFrame(() => {
      const el = activeFormulaInput();
      if (el) {
        el.focus({ preventScroll: true });
        el.setSelectionRange(insertEnd, insertEnd);
      }
    });
  }, [stopFormulaPick, endTypingInCell, snapshot.rows, snapshot.cols]);

  const extendFormulaPickRange = useCallback((srcRowIdx: number, colIdx: number) => {
    const pick = formulaPickRef.current;
    if (!pick) return;
    const startRow = model.rowIndexMap.get(pick.startRowId);
    const startCol = model.colIndexMap.get(pick.startColId);
    if (startRow === undefined || startCol === undefined) {
      stopFormulaPick();
      return;
    }
    const refText = formatA1Range(
      Math.min(startRow, srcRowIdx),
      Math.min(startCol, colIdx),
      Math.max(startRow, srcRowIdx),
      Math.max(startCol, colIdx),
    );
    const { nextDraft, insertStart, insertEnd } = insertOrReplaceFormulaRef(
      draftRef.current,
      0,
      0,
      refText,
      { start: pick.insertStart, end: pick.insertEnd },
    );
    formulaPickRef.current = { ...pick, insertStart, insertEnd };
    setDraft(nextDraft);
    requestAnimationFrame(() => {
      const el = activeFormulaInput();
      if (el) {
        el.focus({ preventScroll: true });
        el.setSelectionRange(insertEnd, insertEnd);
      }
    });
  }, [model.rowIndexMap, model.colIndexMap, stopFormulaPick]);

  const selectedCells = useCallback((): HeldCells => {
    const held: HeldCells = [];
    if (!normSel) return held;
    for (const vr of normSel.rows) {
      const rowId = snapshot.rows[visibleRowIndices[vr] ?? -1];
      for (const c of normSel.cols) {
        const colId = snapshot.cols[c];
        if (rowId && colId) held.push([cellKey(rowId, colId), snapshot.cells[cellKey(rowId, colId)] ?? null]);
      }
    }
    return held;
  }, [normSel, snapshot, visibleRowIndices]);

  const handleCopy = useCallback(
    (e: GridClipboardEvent) => {
      if (editing || !effectiveSelection) return;
      e.preventDefault();
      setRangeMode(false);
      const { tsv, internal } = serializeSelectionForClipboard(snapshot, computed, effectiveSelection, visibleRowIndices);
      setInternalClipFallback({ tsv, internal });
      e.clipboardData.setData('text/plain', clipboardTextFor({ tsv, internal }));
      try {
        e.clipboardData.setData(DEFT_SHEET_CLIPBOARD_MIME, JSON.stringify(internal));
      } catch {
        // Some browsers reject custom MIME types; internalClipFallback handles same-tab paste.
      }
    },
    [editing, effectiveSelection, snapshot, computed, visibleRowIndices],
  );

  const handleCut = useCallback(
    (e: GridClipboardEvent) => {
      if (editing || !canEdit || !effectiveSelection) return;
      if (!canWriteSelection()) { e.preventDefault(); return; }
      const held = selectedCells();
      const { internal } = serializeSelectionForClipboard(snapshot, computed, effectiveSelection, visibleRowIndices);
      handleCopy(e);
      cutRef.current = removeCopied(model, held) ? JSON.stringify(internal) : null;
    },
    [editing, canEdit, effectiveSelection, selectedCells, handleCopy, model, canWriteSelection, snapshot, computed, visibleRowIndices],
  );

  const pasteText = useCallback(
    (text: string, internal: InternalClipboardPayload | null) => {
      if (!normSel || !canWriteSelection()) return;
      const ownCut = internal !== null && JSON.stringify(internal) === cutRef.current;
      const refuse = (message: string) => {
        if (!ownCut) {
          latestRef.current.showNotice(message);
          return;
        }
        cutRef.current = null;
        const back = latestRef.current.takeCutBack();
        latestRef.current.showNotice(`${message} The cut cells are ${back ? 'back in their place' : 'still on the clipboard'}.`);
      };
      const plan = buildPastePlan({
        snapshot,
        visibleRowIndices,
        targetVisibleRow: normSel.minRow,
        targetCol: normSel.minCol,
        targetMembers: selection.members,
        text,
        internal,
        filteredOrSorted: model.sort !== null || model.filters.length > 0,
      });
      if (!plan.ok) {
        refuse(plan.message);
        return;
      }
      // Browser clipboard reads may finish after a move or deletion. The plan already
      // names the original cells. Check them in the live document and move the highlight too.
      const expected = Object.fromEntries(Object.keys(plan.updates).map((key) => [key, snapshot.cells[key] ?? null]));
      const latest = latestRef.current;
      const grow = { ...plan.grow, afterRow: snapshot.rows.at(-1)!, afterCol: snapshot.cols.at(-1)! };
      const res = latest.applyCellBatchIfUnchanged(plan.updates, expected, grow);
      if (!res.ok) {
        refuse(res.changed ? 'Those cells changed. Nothing was pasted.' : `Nothing was pasted. ${res.message}`);
        return;
      }
      if (ownCut) cutRef.current = null;
      const added = countRowsAndCols(plan.grow.rows.length, plan.grow.cols.length);
      if (added) setFlash(`Added ${added}.`);
      const pasted = {
        anchorRow: normSel.minRow,
        anchorCol: normSel.minCol,
        focusRow: plan.endVisibleRow,
        focusCol: plan.endCol,
        members: selection.members && {
          rows: normSel.rows.filter((r) => r <= plan.endVisibleRow),
          cols: normSel.cols.filter((c) => c <= plan.endCol),
        },
      };
      // These places are the ones in the sheet as it was planned, with its new rows and columns.
      setSelection(pasted, {
        snapshot: { ...snapshot, rows: [...snapshot.rows, ...plan.grow.rows], cols: [...snapshot.cols, ...plan.grow.cols] },
        visibleRowIndices: [...visibleRowIndices, ...plan.grow.rows.map((_, i) => snapshot.rows.length + i)],
      });
    },
    [snapshot, visibleRowIndices, normSel, model, setSelection, selection.members, canWriteSelection],
  );

  const handlePaste = useCallback(
    (e: GridClipboardEvent) => {
      if (typedInCellRef.current) {
        // Pasted from a menu while typing in the cell: it goes on in the input, with the pasted text.
        e.preventDefault();
        const text = oneLine(e.clipboardData.getData('text/plain').replace(/(\r\n|\r|\n)$/, ''));
        goOnInInput();
        if (!document.execCommand('insertText', false, text)) setDraft(draftRef.current + text);
        return;
      }
      if (editing || !normSel) return;
      e.preventDefault();
      if (!canEdit) {
        setFlash('Nothing was pasted: you cannot edit this sheet.');
        return;
      }
      setRangeMode(false);
      const text = e.clipboardData.getData('text/plain');
      let internal: InternalClipboardPayload | null = null;
      try {
        const rawInternal = e.clipboardData.getData(DEFT_SHEET_CLIPBOARD_MIME);
        if (rawInternal) {
          internal = JSON.parse(rawInternal) as InternalClipboardPayload;
        } else if (internalClipFallback && isOwnCopy(text, internalClipFallback)) {
          internal = internalClipFallback.internal;
        }
      } catch {
        internal = null;
      }
      // The mark of a blank formula copied elsewhere, without what it stood for: nothing to paste.
      if (text === BLANK_COPY && !internal) return;
      pasteText(text === BLANK_COPY ? '' : text, internal);
    },
    [editing, canEdit, internalClipFallback, normSel, pasteText, goOnInInput, typedInCellRef],
  );

  // Firefox sends copy, cut and paste to where text was last selected, not to the focused cell.
  useEffect(() => {
    const take = (handle: (e: GridClipboardEvent) => void) => (event: ClipboardEvent) => {
      const grid = gridRef.current;
      if (event.defaultPrevented || !grid || !event.clipboardData || !grid.contains(document.activeElement) || grid.contains(event.target as Node)) return;
      handle({ clipboardData: event.clipboardData, preventDefault: () => event.preventDefault() });
    };
    const [copy, cut, paste] = [take(handleCopy), take(handleCut), take(handlePaste)];
    document.addEventListener('copy', copy);
    document.addEventListener('cut', cut);
    document.addEventListener('paste', paste);
    return () => {
      document.removeEventListener('copy', copy);
      document.removeEventListener('cut', cut);
      document.removeEventListener('paste', paste);
    };
  }, [handleCopy, handleCut, handlePaste]);

  // The toolbar buttons have no clipboard event, so they ask the browser. It may refuse.
  const writeSelection = useCallback(async () => {
    if (!effectiveSelection) return null;
    const copied = serializeSelectionForClipboard(snapshot, computed, effectiveSelection, visibleRowIndices);
    try {
      await navigator.clipboard.writeText(clipboardTextFor(copied));
    } catch {
      model.showNotice('Could not copy: the browser did not allow clipboard access.');
      return null;
    }
    setInternalClipFallback(copied);
    return copied;
  }, [effectiveSelection, snapshot, computed, visibleRowIndices, model]);

  const copyFromToolbar = useCallback(async () => {
    setRangeMode(false);
    if (await writeSelection()) setFlash('Copied.');
  }, [writeSelection]);

  const cutFromToolbar = useCallback(async () => {
    setRangeMode(false);
    if (!canEdit || !normSel || !canWriteSelection()) return;
    // The cells as they are now: the choice and the sheet may both move while the clipboard answers.
    const held = selectedCells();
    // Nothing is removed unless it reached the clipboard first.
    const copied = await writeSelection();
    if (!copied) return;
    cutRef.current = removeCopied(latestRef.current, held) ? JSON.stringify(copied.internal) : null;
  }, [canEdit, normSel, selectedCells, writeSelection, canWriteSelection]);

  const pasteFromToolbar = useCallback(async () => {
    setRangeMode(false);
    if (!canEdit) return;
    let text: string;
    try {
      text = await navigator.clipboard.readText();
    } catch {
      model.showNotice('Could not read the clipboard: the browser did not allow access.');
      return;
    }
    const own = internalClipFallback && isOwnCopy(text, internalClipFallback) ? internalClipFallback.internal : null;
    // No text is an emptied clipboard or a picture: never an old copy.
    if (!text || (text === BLANK_COPY && !own)) {
      setFlash('The clipboard is empty.');
      return;
    }
    pasteText(text === BLANK_COPY ? '' : text, own);
  }, [canEdit, internalClipFallback, model, pasteText]);

  const clearFromToolbar = () => {
    setRangeMode(false);
    if (canWriteSelection()) model.clearSelectionCells();
  };

  const selectAll = useCallback(() => {
    if (visibleRowIndices.length === 0 || snapshot.cols.length === 0) return;
    setRangeMode(false);
    setSelection({ anchorRow: 0, anchorCol: 0, focusRow: visibleRowIndices.length - 1, focusCol: snapshot.cols.length - 1 });
  }, [visibleRowIndices.length, snapshot.cols.length, setSelection]);

  // null when the chosen cell is not a checkbox.
  const activeValue = activeRowId && activeColId ? computed.values[cellKey(activeRowId, activeColId)] : undefined;
  const activeChecked = activeRowId && activeColId && activeColMeta?.type === 'checkbox'
    ? (activeValue?.t === 'boolean' ? activeValue.v : activeValue?.d === 'TRUE')
    : null;
  const toggleCheckbox = useCallback(() => {
    if (!canEdit || !activeRowId || !activeColId || activeChecked === null || !canWriteSelection()) return;
    model.setCellRaw(activeRowId, activeColId, !activeChecked);
  }, [canEdit, activeRowId, activeColId, activeChecked, model, canWriteSelection]);

  // A menu can move rows and columns, so what is being typed goes into its own cell first.
  const finishEdit = () => commitEdit(false, false);
  const openColumnMenu = (colId: string, button: HTMLElement) => {
    finishEdit();
    colMenuAnchor.current = button;
    setRowMenuId(null);
    setOpenColMenuId((cur) => (cur === colId ? null : colId));
  };
  const openRowMenu = (rowIndex: number, button: HTMLElement) => {
    finishEdit();
    rowMenuAnchor.current = button;
    setOpenColMenuId(null);
    const rowId = snapshot.rows[rowIndex] ?? null;
    setRowMenuId((cur) => (cur === rowId ? null : rowId));
  };

  const closeColumnMenu = () => {
    // A name being typed there is saved as when its field is left.
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.closest('[data-overlay]')) active.blur();
    setOpenColMenuId(null);
  };
  // A header that was scrolled away is gone, and the menu stays where it was.
  useLayoutEffect(() => {
    if (colMenuAnchor.current && !colMenuAnchor.current.isConnected) colMenuAnchor.current = null;
  });

  // After a menu the keyboard is the sheet's again: what was pressed in it is gone, and so may the row or column be.
  const focusActiveCellRef = useRef(focusActiveCell);
  focusActiveCellRef.current = focusActiveCell;
  const menuOpen = rowMenuId !== null || openColMenuId !== null;
  useEffect(() => {
    if (!menuOpen) return;
    return () => {
      requestAnimationFrame(() => {
        const active = document.activeElement;
        // Not when the focus went on to something else.
        if (!active || active === document.body || active.closest('[role="row"] > button, [role="columnheader"] button')) focusActiveCellRef.current();
      });
    };
  }, [menuOpen]);

  const editFromToolbar = () => {
    // Dates and pick-lists have their own control in the cell; everything else is typed in the formula bar.
    const picks = activeColMeta?.type === 'date'
      || (activeColMeta?.type === 'select' && (activeColMeta.options?.length ?? 0) > 0);
    if (picks) beginEdit(undefined, 'inline');
    else formulaBarInputRef.current?.focus();
  };

  const onGridKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      if (['Shift', 'Control', 'Alt', 'AltGraph', 'Meta', 'CapsLock'].includes(e.key)) return;
      const browsersKey = typing.isBrowsersKey(e);
      if (typedInCellRef.current) {
        if (e.key === 'Enter') { e.preventDefault(); commitEdit(true); }
        else if (e.key === 'Escape') { e.preventDefault(); cancelEdit(); }
        else if (e.key === 'Tab') {
          e.preventDefault();
          commitEdit(false, true);
          setSelection((s) => moveSelection(s, e.shiftKey ? 'left' : 'right', visibleRowIndices.length, snapshot.cols.length));
        } else {
          // The browser carries out this key in the input.
          if (!browsersKey) goOnInInput();
          // It is text by now, so a sign such as ? is no shortcut of the app.
          if (!e.metaKey && !e.ctrlKey) e.nativeEvent.stopImmediatePropagation();
        }
        return;
      }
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
        selectAll();
        return;
      }

      const rows = visibleRowIndices.length;
      const cols = snapshot.cols.length;
      if (rows === 0 || cols === 0) return;

      if (e.key === 'ArrowUp') { e.preventDefault(); focusPendingRef.current = true; setSelection((s) => moveSelection(s, 'up', rows, cols, { extend: e.shiftKey })); return; }
      if (e.key === 'ArrowDown') { e.preventDefault(); focusPendingRef.current = true; setSelection((s) => moveSelection(s, 'down', rows, cols, { extend: e.shiftKey })); return; }
      if (e.key === 'ArrowLeft') { e.preventDefault(); focusPendingRef.current = true; setSelection((s) => moveSelection(s, 'left', rows, cols, { extend: e.shiftKey })); return; }
      if (e.key === 'ArrowRight') { e.preventDefault(); focusPendingRef.current = true; setSelection((s) => moveSelection(s, 'right', rows, cols, { extend: e.shiftKey })); return; }
      if (e.key === 'Tab') { e.preventDefault(); focusPendingRef.current = true; setSelection((s) => moveSelection(s, e.shiftKey ? 'left' : 'right', rows, cols)); return; }
      if (e.key === 'Home') { e.preventDefault(); focusPendingRef.current = true; setSelection((s) => moveSelection(s, 'home', rows, cols, { extend: e.shiftKey })); return; }
      if (e.key === 'End') { e.preventDefault(); focusPendingRef.current = true; setSelection((s) => moveSelection(s, 'end', rows, cols, { extend: e.shiftKey })); return; }
      if (e.key === 'PageUp') { e.preventDefault(); focusPendingRef.current = true; setSelection((s) => moveSelection(s, 'pageUp', rows, cols, { extend: e.shiftKey })); return; }
      if (e.key === 'PageDown') { e.preventDefault(); focusPendingRef.current = true; setSelection((s) => moveSelection(s, 'pageDown', rows, cols, { extend: e.shiftKey })); return; }

      if (!canEdit || !activeRowId || !activeColId) return;

      if (e.key === 'Enter' || e.key === 'F2') {
        e.preventDefault();
        if (canWriteSelection()) takeTyped(() => beginEdit(undefined, 'inline'));
        return;
      }
      if (e.key === ' ' && activeColMeta?.type === 'checkbox') {
        e.preventDefault();
        toggleCheckbox();
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        setRangeMode(false);
        if (canWriteSelection()) model.clearSelectionCells();
        return;
      }
      if (!mod && !e.altKey && e.key.length === 1) {
        // What a dead key or an input method makes of the letter is known to the browser only: it writes it in the cell.
        if (browsersKey) { e.nativeEvent.stopImmediatePropagation(); return; }
        // A digit is left to the browser: the date field that opens has the focus by the time it is written.
        const digit = activeColMeta?.type === 'date' && /^\d$/.test(e.key) ? e.key : null;
        if (digit === null) e.preventDefault();
        if (canWriteSelection()) takeTyped(() => beginEdit(digit === null ? e.key : '', 'inline', digit));
      }
    },
    [editing, canEdit, visibleRowIndices.length, snapshot.cols.length, setSelection, beginEdit, model, activeRowId, activeColId, activeColMeta?.type, selectAll, toggleCheckbox, canWriteSelection, commitEdit, cancelEdit, goOnInInput, typing, typedInCellRef],
  );

  // Undo and redo work from the sheet's buttons too. A field keeps its own.
  const onSheetKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const key = e.key.toLowerCase();
    if (e.defaultPrevented || !canEdit || editing || !(e.metaKey || e.ctrlKey) || (key !== 'z' && key !== 'y')) return;
    if (!(e.target instanceof HTMLButtonElement)) return;
    e.preventDefault();
    if (key === 'y' || e.shiftKey) model.redo();
    else model.undo();
  };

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

  // Map open spreadsheet comments to surviving member cells & top-left badge cells (spec §4.2)
  const { commentBadgeByCell, activeCommentCells } = useMemo(() => {
    const badges = new Map<string, string>();
    const activeCells = new Set<string>();
    for (const thread of comments ?? []) {
      if (thread.resolved_at || !isSheetRangeAnchor(thread.anchor)) continue;
      const resolved = resolveSheetCommentAnchor(thread.anchor, snapshot.rows, snapshot.cols);
      if (resolved.orphaned) continue;
      const badgeRowId = snapshot.rows[resolved.badgeRow];
      const badgeColId = snapshot.cols[resolved.badgeCol];
      if (badgeRowId && badgeColId) {
        const badgeKey = cellKey(badgeRowId, badgeColId);
        if (!badges.has(badgeKey) || thread.id === activeCommentId) {
          badges.set(badgeKey, thread.id);
        }
      }
      if (thread.id === activeCommentId) {
        for (const rId of resolved.survivingRowIds) {
          for (const cId of resolved.survivingColIds) {
            activeCells.add(cellKey(rId, cId));
          }
        }
      }
    }
    return { commentBadgeByCell: badges, activeCommentCells: activeCells };
  }, [comments, activeCommentId, snapshot.rows, snapshot.cols]);

  const handleStartComment = useCallback(() => {
    if (!canComment || !onComment || !effectiveSelection) return;
    const result = buildSheetCommentDraftFromSelection(snapshot, visibleRowIndices, effectiveSelection);
    if (!result.ok) {
      model.showNotice(result.message);
      return;
    }
    onComment(result.draft);
  }, [canComment, onComment, effectiveSelection, snapshot, visibleRowIndices, model]);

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

  const activeThreadId = activeRowId && activeColId ? commentBadgeByCell.get(cellKey(activeRowId, activeColId)) : undefined;

  const totalWidth = colVirtualizer.getTotalSize();
  const totalHeight = rowVirtualizer.getTotalSize();

  // Always keep frozen columns/rows mounted alongside virtualized scrolling items.
  // Read getVirtualItems() on every render so scroll updates refresh mounted slices.
  const virtualCols = colVirtualizer.getVirtualItems();
  const virtualRows = rowVirtualizer.getVirtualItems();
  const frozenCols = useMemo(
    () => Array.from({ length: frozenColCount }, (_, c) => ({ index: c, start: frozenColStarts[c]!, size: colWidthOf(c) })),
    [frozenColCount, frozenColStarts, colWidthOf],
  );
  const nonFrozenVirtualCols = useMemo(
    () => virtualCols.filter((vCol) => vCol.index >= frozenColCount),
    [virtualCols, frozenColCount],
  );

  const nonFrozenVirtualRows = useMemo(
    () => virtualRows.filter((vRow) => vRow.index >= frozenRowCount),
    [virtualRows, frozenRowCount],
  );

  // Track whether the active gridcell is currently mounted so `role="grid"` can act as
  // the single fallback tab stop while there is none (an empty view, or a grid without a size yet).
  const activeCellMounted = effectiveSelection !== null
    && (effectiveSelection.anchorRow < frozenRowCount
      || nonFrozenVirtualRows.some((r) => r.index === effectiveSelection.anchorRow))
    && (effectiveSelection.anchorCol < frozenColCount
      || nonFrozenVirtualCols.some((c) => c.index === effectiveSelection.anchorCol));

  // Move DOM focus to the active gridcell whenever keyboard/click navigation updates selection,
  // retrying once the virtualizer mounts a cell that was previously off-screen.
  useEffect(() => {
    if (editing || !activeCellDomId) return;
    const activeEl = document.activeElement;
    const focusInGrid = Boolean(
      activeEl instanceof HTMLElement
      && gridRef.current?.contains(activeEl)
      && (activeEl === gridRef.current || activeEl.getAttribute('role') === 'gridcell'),
    );
    if (!focusPendingRef.current && !focusInGrid) return;
    const target = document.getElementById(activeCellDomId);
    if (target) {
      if (document.activeElement !== target) {
        focusQuietly(target);
      }
      focusPendingRef.current = false;
    } else if (document.activeElement !== gridRef.current) {
      focusQuietly(gridRef.current);
    }
  }, [editing, activeCellDomId, activeRowId, activeColId, virtualRows, virtualCols, focusQuietly]);

  // Typing into an editor that was scrolled away brings it back. A column still partly in sight is left to the
  // browser, which follows the caret: a wide one may not fit whole.
  const showEditor = (input: HTMLElement, textEnd = Infinity) => {
    if (!effectiveSelection || !scrollRef.current) return;
    const box = input.getBoundingClientRect();
    const port = scrollRef.current.getBoundingClientRect();
    const colInSight = Math.min(box.right, textEnd) > port.left + GUTTER_WIDTH + frozenColsWidth && box.left < port.right;
    scrollToCell(effectiveSelection.anchorRow, colInSight ? -1 : effectiveSelection.anchorCol);
  };

  const openColIdx = openColMenuId ? (model.colIndexMap.get(openColMenuId) ?? -1) : -1;
  const openColMeta = openColMenuId ? snapshot.colMeta[openColMenuId] : undefined;

  // The menu belongs to the row it was opened on, wherever that row has moved to since.
  const rowMenuIdx = rowMenuId === null ? null : (model.rowIndexMap.get(rowMenuId) ?? null);
  useEffect(() => {
    if (rowMenuId !== null && rowMenuIdx === null) setRowMenuId(null);
  }, [rowMenuId, rowMenuIdx]);
  const rowMenuItems: AppMenuItem[] = rowMenuIdx === null || rowMenuId === null ? [] : [
    { label: 'Insert row above', onSelect: () => model.insertRow(rowMenuIdx) },
    { label: 'Insert row below', onSelect: () => model.insertRow(rowMenuIdx + 1) },
    { label: `Delete row ${rowMenuIdx + 1}`, danger: true, onSelect: () => model.deleteRows([rowMenuId]) },
  ];

  const liveStatusText = `${selectionLabel}${activeValue && activeValue.t !== 'empty' ? `: ${activeValue.d}` : ': empty'}${model.sort ? `, sorted ${model.sort.direction}` : ''}${model.filters.length > 0 ? `, ${model.filters.length} filter${model.filters.length === 1 ? '' : 's'} active` : ''}`;

  const renderDataCell = (
    vRowIndex: number,
    srcRowIdx: number,
    rowId: string,
    isFrozenTop: boolean,
    col: { index: number; start: number; size: number; frozen: boolean },
  ) => {
    const colId = snapshot.cols[col.index]!;
    const meta = snapshot.colMeta[colId];
    const k = cellKey(rowId, colId);
    const val: ComputedCellValue | undefined = computed.values[k];
    const isAnchor = effectiveSelection !== null
      && vRowIndex === effectiveSelection.anchorRow
      && col.index === effectiveSelection.anchorCol;
    const inSel = normSel !== null && isCellInSelection(vRowIndex, col.index, normSel);
    const remote = remoteOutlineByCell.get(k);
    const commentThreadId = commentBadgeByCell.get(k);
    const inActiveComment = activeCommentCells.has(k);
    const isNumeric = val?.t === 'number' || meta?.type === 'number' || meta?.type === 'currency';
    const isError = val?.t === 'error';
    const takesText = isAnchor && typing.takesText;
    const typingHere = isAnchor && editingHere && typing.active;

    return (
      <div
        key={colId}
        ref={isAnchor ? trackActiveCell : undefined}
        id={`sheet-cell-${vRowIndex}-${col.index}`}
        role="gridcell"
        tabIndex={isAnchor ? 0 : -1}
        aria-colindex={col.index + 1}
        aria-selected={inSel}
        aria-readonly={!canEdit || undefined}
        contentEditable={takesText ? cellEditable() : undefined}
        suppressContentEditableWarning
        // A cell that takes text is read by its text alone, without the names of the buttons in it.
        aria-label={takesText && commentThreadId && !typingHere ? `${val?.d || 'Empty'}, has a comment` : undefined}
        spellCheck={takesText ? false : undefined}
        title={isError ? val.e : undefined}
        data-cell={`${vRowIndex}:${col.index}`}
        onMouseDown={(e) => {
          // Formula point-and-click: clicking a cell while editing a `=` formula inserts its A1 ref at caret.
          if (editing && draftRef.current.startsWith('=') && !isAnchor) {
            e.preventDefault();
            insertFormulaRefAtCaret(srcRowIdx, col.index);
            return;
          }
          if (editing && !isAnchor) commitEdit(false, false);
          focusPendingRef.current = true;
          const bar = cellBarRef.current;
          const barShown = bar !== null && window.getComputedStyle(bar).display !== 'none';
          // A range choice left on when its bar went (a wider window) is over: tick boxes take presses again.
          if (rangeMode && !barShown) setRangeMode(false);
          if (e.shiftKey || (rangeMode && barShown)) {
            setSelection(({ anchorRow, anchorCol }) => ({ anchorRow, anchorCol, focusRow: vRowIndex, focusCol: col.index }));
          } else {
            setSelection({ anchorRow: vRowIndex, anchorCol: col.index, focusRow: vRowIndex, focusCol: col.index });
            setDraggingSelection(true);
          }
          setOpenColMenuId(null);
          setRowMenuId(null);
        }}
        onMouseEnter={() => {
          if (formulaPickRef.current && editing && draftRef.current.startsWith('=')) {
            extendFormulaPickRange(srcRowIdx, col.index);
            return;
          }
          if (draggingSelection) {
            setSelection(({ anchorRow, anchorCol }) => ({ anchorRow, anchorCol, focusRow: vRowIndex, focusCol: col.index }));
          }
        }}
        onDoubleClick={() => { if (!typedInCellRef.current) beginEdit(undefined, 'inline'); }}
        className={`${col.frozen ? 'relative shrink-0' : 'absolute top-0'} flex items-center overflow-hidden border-b border-r px-2 text-[13px] outline-none ${isNumeric ? 'justify-end tabular-nums' : 'justify-start'}`}
        style={{
          ...(col.frozen ? {} : { left: col.start - GUTTER_WIDTH - frozenColsWidth }),
          width: col.size,
          height: ROW_HEIGHT,
          background: inSel && !isAnchor
            ? 'var(--bg-active)'
            : inActiveComment
              ? 'color-mix(in srgb, var(--warning) 18%, var(--surface))'
              : isFrozenTop || col.frozen
                ? 'var(--surface-container)'
                : 'var(--surface)',
          borderColor: 'var(--outline-variant)',
          color: isError ? 'var(--danger)' : 'var(--on-surface)',
          // The cells around it would cut off a focus ring outside: it lies on the edge of the chosen cell.
          outlineOffset: -2,
          boxShadow: isAnchor
            ? 'inset 0 0 0 2px var(--primary-container)'
            : remote
              ? `inset 0 0 0 2px ${remote.color}`
              : undefined,
        }}
      >
        {takesText && (
          <span
            key="typing"
            data-cell-typing=""
            className="pointer-events-none absolute inset-0 block select-text overflow-hidden whitespace-pre px-2 text-left font-mono"
            style={{ lineHeight: `${ROW_HEIGHT}px`, color: 'var(--on-surface)', caretColor: typingHere ? undefined : 'transparent' }}
          />
        )}
        <span key="content" data-cell-content="" contentEditable={takesText ? false : undefined} className="contents">
        {typingHere ? null : isAnchor && editingHere ? (
          hasPickList(meta) ? (
            <select
              autoFocus
              aria-label="Pick-list value"
              value={draft}
              onMouseDown={(e) => e.stopPropagation()}
              onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); cancelEdit(); } }}
              onChange={(e) => {
                model.setCellRaw(rowId, colId, e.target.value || null);
                editingRef.current = false;
                focusPendingRef.current = true;
                setEditing(false);
              }}
              onBlur={() => {
                editingRef.current = false;
                focusPendingRef.current = false;
                setEditing(false);
              }}
              className="h-full w-full bg-transparent text-[13px] outline-none"
            >
              <option value="">—</option>
              {meta?.options?.map((opt) => (
                <option key={opt.id} value={opt.id}>{opt.label}</option>
              ))}
            </select>
          ) : (
            <input
              ref={inlineInputRef}
              type={meta?.type === 'date' && !dateAsText && !draft.startsWith('=') ? 'date' : 'text'}
              max={meta?.type === 'date' ? LAST_DATE : undefined}
              value={draft}
              onMouseDown={(e) => {
                e.stopPropagation();
                dateKeysRef.current = '';
              }}
              onFocus={() => { editSourceRef.current = 'inline'; }}
              onChange={(e) => {
                const { value } = e.target;
                takeTyped(() => setDraft(value));
                showEditor(e.currentTarget);
              }}
              onKeyDown={(e) => {
                e.stopPropagation();
                const digit = openedByRef.current;
                openedByRef.current = null;
                if (digit !== null && !e.currentTarget.value && !e.currentTarget.validity.badInput && /^[^\s]$/.test(e.key)) {
                  // This browser did not hand the first digit on: go on as text rather than save another day.
                  e.preventDefault();
                  takeTyped(() => { setDateAsText(true); setDraft(digit + e.key); });
                  return;
                }
                if (e.currentTarget.type === 'date' && !e.altKey && !e.ctrlKey && !e.metaKey && beginsWithYear(dateKeysRef.current, e.key)) {
                  e.preventDefault();
                  yearFirstRef.current = true;
                  takeTyped(() => { setDateAsText(true); setDraft(dateKeysRef.current + e.key); });
                  return;
                }
                dateKeysRef.current = typedWith(dateKeysRef.current, e.key);
                if (e.key === 'Enter') { e.preventDefault(); commitEdit(true); }
                else if (e.key === 'Escape') { e.preventDefault(); cancelEdit(); }
                else if (e.key === 'Tab') {
                  e.preventDefault();
                  commitEdit(false, true);
                  setSelection((s) => moveSelection(s, e.shiftKey ? 'left' : 'right', visibleRowIndices.length, snapshot.cols.length));
                }
              }}
              onBlur={(e) => {
                if (cancellingRef.current) {
                  cancellingRef.current = false;
                  return;
                }
                if (e.relatedTarget === formulaBarInputRef.current && e.currentTarget.type === 'text' && !yearFirstRef.current) {
                  // The formula bar goes on with the same text.
                  editSourceRef.current = 'bar';
                  return;
                }
                if (!formulaPickRef.current) commitEdit(false, false);
              }}
              className="h-full w-full bg-transparent font-mono text-[13px] outline-none"
              style={{ outline: 'none' }}
            />
          )
        ) : meta?.type === 'checkbox' ? (
          <input
            type="checkbox"
            tabIndex={-1}
            aria-label={`Checkbox row ${srcRowIdx + 1} col ${col.index + 1}`}
            checked={val?.t === 'boolean' ? val.v : val?.d === 'TRUE'}
            disabled={!canEdit}
            onChange={(e) => model.setCellRaw(rowId, colId, e.target.checked)}
            onMouseDown={(e) => e.stopPropagation()}
            // While a range is being chosen a press goes through the box to its cell, and ends the range there.
            className={`mx-auto h-4 w-4 accent-[var(--accent-fill)]${rangeMode ? ' pointer-events-none' : ''}`}
          />
        ) : meta?.type === 'select' && val && val.t !== 'empty' ? (
          <span className="deft-chip min-w-0">
            <span className="truncate">{val.d}</span>
          </span>
        ) : (
          <span className="truncate">{val ? val.d : ''}</span>
        )}
        {commentThreadId && (
          <button
            type="button"
            tabIndex={-1}
            aria-label="Open cell comment"
            data-sheet-comment-badge={commentThreadId}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onOpenComment?.(commentThreadId);
            }}
            className="absolute right-0 top-0 h-2.5 w-2.5"
            style={{
              background: 'var(--warning)',
              clipPath: 'polygon(100% 0, 0 0, 100% 100%)',
            }}
          />
        )}
        </span>
      </div>
    );
  };

  const renderDataRow = (vRowIndex: number, styleTop: number | null, isFrozenTop: boolean) => {
    const srcRowIdx = visibleRowIndices[vRowIndex]!;
    const rowId = snapshot.rows[srcRowIdx]!;
    const isSelectedRow = normSel?.rows.includes(vRowIndex);

    return (
      <div
        key={rowId}
        role="row"
        aria-rowindex={vRowIndex + 2}
        className={isFrozenTop ? 'relative flex' : 'absolute left-0 flex'}
        style={{
          ...(styleTop !== null ? { top: styleTop } : {}),
          height: ROW_HEIGHT,
          width: totalWidth,
          zIndex: isFrozenTop ? 20 : 1,
        }}
      >
        {/* Sticky Row Gutter */}
        <button
          type="button"
          tabIndex={-1}
          aria-label={`Row ${srcRowIdx + 1} actions`}
          aria-haspopup={canEdit ? 'menu' : undefined}
          onClick={(e) => openRowMenu(srcRowIdx, e.currentTarget)}
          className="sticky left-0 z-30 flex shrink-0 items-center justify-center border-b border-r text-[11px] tabular-nums hover:bg-[var(--bg-hover)]"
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

        {/* Pinned Frozen Columns Band */}
        {frozenCols.length > 0 && (
          <div
            data-sheet-frozen-cols=""
            className="sticky z-20 flex shrink-0"
            style={{ left: GUTTER_WIDTH, width: frozenColsWidth, height: ROW_HEIGHT }}
          >
            {frozenCols.map((col) => renderDataCell(vRowIndex, srcRowIdx, rowId, isFrozenTop, { ...col, frozen: true }))}
          </div>
        )}

        {/* Non-frozen Virtualised Cells in Row */}
        <div className="relative flex-1" style={{ height: ROW_HEIGHT }}>
          {nonFrozenVirtualCols.map((vCol) =>
            renderDataCell(vRowIndex, srcRowIdx, rowId, isFrozenTop, { index: vCol.index, start: vCol.start, size: vCol.size, frozen: false }),
          )}
        </div>
      </div>
    );
  };

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
      style={{ background: 'var(--surface)' }}
      {...typing.compositionProps}
      onKeyDown={onSheetKeyDown}
    >
      <span className="sr-only" role="status" aria-live="polite">{liveStatusText}</span>
      <SheetToolbar
        canEdit={canEdit}
        canComment={canComment}
        onComment={onComment && normSel ? handleStartComment : undefined}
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
        onExportCsv={onExportCsv}
        onImportCsvFile={onImportCsvFile}
        csvBusy={csvBusy}
        onExportExcel={onExportExcel}
        onImportExcelFile={onImportExcelFile}
      />

      <SheetFormulaBar
        selectionLabel={selectionLabel}
        value={editingHere ? draft : activeCellFormulaOrRaw}
        editing={editingHere}
        canEdit={canEdit && activeRowId !== null && activeColId !== null}
        inputRef={formulaBarInputRef}
        onChange={(text) => takeTyped(() => setDraft(text))}
        onFocusEdit={() => takeTyped(() => beginEdit(undefined, 'bar'))}
        onCommit={commitEdit}
        onCancel={cancelEdit}
      />

      <SheetCellActions
        barRef={cellBarRef}
        canEdit={canEdit}
        editing={editing}
        hasCell={activeRowId !== null && activeColId !== null}
        checked={activeChecked}
        rangeMode={rangeMode}
        onEdit={editFromToolbar}
        onToggleCheck={toggleCheckbox}
        onCopy={() => { void copyFromToolbar(); }}
        onCut={() => { void cutFromToolbar(); }}
        onPaste={() => { void pasteFromToolbar(); }}
        onClear={clearFromToolbar}
        onToggleRange={() => setRangeMode((on) => !on)}
        onSelectAll={selectAll}
        onOpenComment={activeThreadId && onOpenComment ? () => onOpenComment(activeThreadId) : undefined}
        onColumnMenu={(button) => { if (activeColId) openColumnMenu(activeColId, button); }}
        onRowMenu={(button) => { if (activeSrcRowIdx !== undefined) openRowMenu(activeSrcRowIdx, button); }}
      />

      {model.notice && (
        <div
          role="alert"
          className="flex items-center justify-between border-b px-3 py-1.5 text-[12px]"
          style={{ background: 'var(--surface-container-high)', borderColor: 'var(--outline-variant)', color: 'var(--danger)' }}
        >
          {/* It can quote what was typed, which may be one long link or many lines. */}
          <span className="max-h-24 min-w-0 overflow-y-auto [overflow-wrap:anywhere]">{model.notice}</span>
          <button type="button" onClick={model.clearNotice} className="deft-btn deft-btn-ghost deft-btn-sm shrink-0">Dismiss</button>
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
          tabIndex={activeCellMounted ? -1 : 0}
          aria-label="Spreadsheet grid"
          aria-rowcount={visibleRowIndices.length + 1}
          aria-colcount={snapshot.cols.length}
          onFocus={(e) => {
            // Tabbing in shows the selected cell.
            const quiet = quietFocusRef.current;
            quietFocusRef.current = false;
            if (!quiet && e.target.id === activeCellDomId && !e.currentTarget.contains(e.relatedTarget)) showActiveCell();
          }}
          onBlur={(e) => {
            // Leaving the window keeps the focused element, and coming back focuses it again.
            quietFocusRef.current = e.target.ownerDocument.activeElement === e.target;
            if (!typedInCellRef.current || e.target !== activeCellRef.current) return;
            if (e.relatedTarget === formulaBarInputRef.current) {
              // The formula bar goes on with the same text.
              editSourceRef.current = 'bar';
              endTypingInCell();
            } else commitEdit(false, false);
          }}
          onInput={onCellInput}
          onCompositionEnd={onCellCompositionEnd}
          onKeyDown={onGridKeyDown}
          onCopy={handleCopy}
          onCut={handleCut}
          onPaste={handlePaste}
          className="relative outline-none"
          style={{ width: totalWidth, height: totalHeight }}
        >
          {/* Sticky Header Row (WAI-ARIA row 1) */}
          <div
            role="row"
            aria-rowindex={1}
            className="sticky top-0 z-30 flex"
            style={{ width: totalWidth, height: HEADER_HEIGHT }}
          >
            {/* Sticky Top-Left Corner */}
            <div
              className="sticky left-0 z-40 flex shrink-0 items-center justify-center border-b border-r text-[11px] font-medium"
              style={{
                width: GUTTER_WIDTH,
                height: HEADER_HEIGHT,
                background: 'var(--surface-container)',
                borderColor: 'var(--outline-variant)',
                color: 'var(--on-surface-variant)',
              }}
            />

            {/* Frozen Column Headers */}
            {frozenCols.length > 0 && (
              <div className="sticky z-30 flex shrink-0" style={{ left: GUTTER_WIDTH, width: frozenColsWidth, height: HEADER_HEIGHT }}>
                {frozenCols.map((col) => {
                  const colId = snapshot.cols[col.index]!;
                  const meta = snapshot.colMeta[colId] ?? { name: '', type: 'auto' as const, width: SHEET_LIMITS.defaultColWidth };
                  const hasFilter = model.filters.some((f) => f.colId === colId);
                  const isSorted = model.sort?.colId === colId;
                  const isSelectedCol = normSel?.cols.includes(col.index);
                  return (
                    <div
                      key={colId}
                      role="columnheader"
                      aria-colindex={col.index + 1}
                      aria-sort={isSorted ? (model.sort?.direction === 'asc' ? 'ascending' : 'descending') : 'none'}
                      className="relative flex shrink-0 items-center justify-between border-b border-r px-2 text-[12px] font-medium"
                      style={{
                        width: col.size,
                        height: HEADER_HEIGHT,
                        background: isSelectedCol ? 'var(--surface-container-high)' : 'var(--surface-container)',
                        borderColor: 'var(--outline-variant)',
                        color: 'var(--on-surface)',
                      }}
                    >
                      <span className="min-w-0 flex-1 truncate">
                        {columnHeaderLabel(col.index, meta.name)}
                        {isSorted ? (model.sort?.direction === 'asc' ? ' ↑' : ' ↓') : ''}
                      </span>
                      <div className="flex shrink-0 items-center gap-0.5">
                        {hasFilter && <Filter size={11} style={{ color: 'var(--primary)' }} />}
                        <button
                          type="button"
                          tabIndex={-1}
                          aria-label={`Column ${columnHeaderLabel(col.index, meta.name)} menu`}
                          aria-haspopup="dialog"
                          aria-expanded={openColMenuId === colId}
                          onClick={(e) => {
                            e.stopPropagation();
                            openColumnMenu(colId, e.currentTarget);
                          }}
                          className="flex h-6 w-5 shrink-0 items-center justify-center rounded-sm hover:bg-[var(--bg-hover)]"
                        >
                          <ChevronDown size={13} />
                        </button>
                      </div>
                      {canEdit && (
                        <div
                          aria-hidden="true"
                          onMouseDown={(e) => startColResize(colId, col.size, e)}
                          className="absolute right-0 top-0 h-full w-1.5 cursor-col-resize hover:bg-[var(--primary-container)]"
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* Virtualised Non-Frozen Column Headers */}
            <div className="relative flex-1" style={{ height: HEADER_HEIGHT }}>
              {nonFrozenVirtualCols.map((col) => {
                const colId = snapshot.cols[col.index]!;
                const meta = snapshot.colMeta[colId] ?? { name: '', type: 'auto' as const, width: SHEET_LIMITS.defaultColWidth };
                const hasFilter = model.filters.some((f) => f.colId === colId);
                const isSorted = model.sort?.colId === colId;
                const isSelectedCol = normSel?.cols.includes(col.index);

                return (
                  <div
                    key={colId}
                    role="columnheader"
                    aria-colindex={col.index + 1}
                    aria-sort={isSorted ? (model.sort?.direction === 'asc' ? 'ascending' : 'descending') : 'none'}
                    className="absolute top-0 flex items-center justify-between border-b border-r px-2 text-[12px] font-medium"
                    style={{
                      left: col.start - GUTTER_WIDTH - frozenColsWidth,
                      width: col.size,
                      height: HEADER_HEIGHT,
                      background: isSelectedCol ? 'var(--surface-container-high)' : 'var(--surface-container)',
                      borderColor: 'var(--outline-variant)',
                      color: 'var(--on-surface)',
                    }}
                  >
                    <span className="min-w-0 flex-1 truncate">
                      {columnHeaderLabel(col.index, meta.name)}
                      {isSorted ? (model.sort?.direction === 'asc' ? ' ↑' : ' ↓') : ''}
                    </span>
                    <div className="flex shrink-0 items-center gap-0.5">
                      {hasFilter && <Filter size={11} style={{ color: 'var(--primary)' }} />}
                      <button
                        type="button"
                        tabIndex={-1}
                        aria-label={`Column ${columnHeaderLabel(col.index, meta.name)} menu`}
                        aria-haspopup="dialog"
                        aria-expanded={openColMenuId === colId}
                        onClick={(e) => {
                          e.stopPropagation();
                          openColumnMenu(colId, e.currentTarget);
                        }}
                        className="flex h-6 w-5 shrink-0 items-center justify-center rounded-sm hover:bg-[var(--bg-hover)]"
                      >
                        <ChevronDown size={13} />
                      </button>
                    </div>
                    {canEdit && (
                      <div
                        aria-hidden="true"
                        onMouseDown={(e) => startColResize(colId, col.size, e)}
                        className="absolute right-0 top-0 h-full w-1.5 cursor-col-resize hover:bg-[var(--primary-container)]"
                      />
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Sticky Frozen Rows Band (always mounted & pinned below header row) */}
          {frozenRowCount > 0 && (
            <div
              data-sheet-frozen-rows=""
              className="sticky z-20"
              style={{ top: HEADER_HEIGHT, height: frozenRowCount * ROW_HEIGHT, width: totalWidth }}
            >
              {Array.from({ length: frozenRowCount }, (_, idx) => renderDataRow(idx, null, true))}
            </div>
          )}

          {/* Virtualised Scrolling Rows */}
          {nonFrozenVirtualRows.map((vRow) => renderDataRow(vRow.index, vRow.start, false))}
        </div>

        {/* Column Options Popover */}
        {openColMenuId && openColMeta && openColIdx >= 0 && (
          <AnchoredOverlay
            key={openColMenuId}
            open
            onClose={closeColumnMenu}
            anchorRef={colMenuAnchor}
            width={288}
            align="start"
            ariaLabel={`Column ${openColMeta.name} options`}
          >
            <SheetColumnMenu
              colId={openColMenuId}
              colIndex={openColIdx}
              meta={openColMeta}
              canEdit={canEdit}
              activeSort={model.sort}
              activeFilter={model.filters.find((f) => f.colId === openColMenuId) ?? null}
              onClose={closeColumnMenu}
              onUpdateMeta={(patch) => model.updateColMeta(openColMenuId, patch)}
              onSortView={(dir) => model.setSort({ colId: openColMenuId, direction: dir })}
              onSortPermanent={(dir) => { void model.sortSheetPermanently(openColMenuId, dir, snapshot.meta.frozenRows > 0); }}
              onSetFilter={model.setFilter}
              onClearFilter={() => model.removeFilter(openColMenuId)}
              onInsertLeft={() => model.insertCol(openColIdx)}
              onInsertRight={() => model.insertCol(openColIdx + 1)}
              onDeleteCol={() => model.deleteCols([openColMenuId])}
            />
          </AnchoredOverlay>
        )}
      </div>

      <AppMenu
        open={rowMenuItems.length > 0 && canEdit}
        onClose={() => setRowMenuId(null)}
        anchorRef={rowMenuAnchor}
        items={rowMenuItems}
        ariaLabel={rowMenuIdx === null ? 'Row actions' : `Row ${rowMenuIdx + 1} actions`}
      />
      {flash && (
        <p
          role="status"
          data-sheet-flash=""
          className="deft-menu-surface pointer-events-none absolute bottom-3 left-1/2 z-40 -translate-x-1/2 whitespace-nowrap px-3 py-1.5 text-[12px]"
          style={{ color: 'var(--on-surface)' }}
        >
          {flash}
        </p>
      )}
    </div>
  );
}

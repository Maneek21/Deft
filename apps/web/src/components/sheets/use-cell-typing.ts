'use client';

import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';

// The chosen cell takes text itself, because a browser starts a composition (Chinese, Japanese, Korean, a dead key) only
// where text can go. What is typed lands in a slot of its own, beside the cell's content, which React draws. This hook
// knows the slot and which keys belong to the browser; what is typed becomes the draft of the grid's own edit.

const typingSlot = (cell: HTMLElement) => cell.querySelector<HTMLElement>(':scope > [data-cell-typing]');
/** Everything the browser wrote: in the slot, or beside it. */
const typedNodes = (cell: HTMLElement) => [
  ...Array.from(typingSlot(cell)?.childNodes ?? []),
  ...Array.from(cell.childNodes).filter((node) => !(node instanceof HTMLElement && ('cellTyping' in node.dataset || 'cellContent' in node.dataset))),
];
/** A cell has one line: a line break becomes a space, as in a text input. */
export const oneLine = (text: string) => text.replace(/\r\n|\r|\n/g, ' ');
export const typedText = (cell: HTMLElement) => oneLine(typedNodes(cell).map((node) => node.textContent).join(''));
/** Where the typed text ends on the screen. By then the browser has moved the caret to the edge of the sheet, under the row numbers. */
export const typedEnd = (cell: HTMLElement) => {
  const range = document.createRange();
  range.selectNodeContents(typingSlot(cell) ?? cell);
  return range.getBoundingClientRect().right;
};
export const removeTyped = (cell: HTMLElement) => typedNodes(cell).forEach((node) => node.remove());

/** How text may get into a chosen cell. Dropped text, formatting, line breaks and the browser's own paste and undo may not. */
const TYPING = new Set(['insertText', 'insertCompositionText', 'insertFromComposition', 'deleteCompositionText', 'insertReplacementText']);

/** Safari sends the Enter that ends a composition right after its end, with only the old key code to tell. */
const LATE_ENTER_MS = 50;

let editable: 'plaintext-only' | 'true' | undefined;
/** Plain text where the browser knows it. Elsewhere any text, and `TYPING` keeps the rest out. */
export function cellEditable(): 'plaintext-only' | 'true' {
  if (editable) return editable;
  const probe = document.createElement('div');
  probe.setAttribute('contenteditable', 'plaintext-only');
  editable = probe.contentEditable === 'plaintext-only' ? 'plaintext-only' : 'true';
  return editable;
}

export function useCellTyping({ canEdit, textCell, editingRef, gridRef, focusQuietly }: {
  canEdit: boolean;
  /** Whether the chosen cell is one to type in: no tick box, no pick-list. */
  textCell: boolean;
  editingRef: RefObject<boolean>;
  gridRef: RefObject<HTMLDivElement | null>;
  focusQuietly: (el: HTMLElement | null) => void;
}) {
  const cellRef = useRef<HTMLDivElement | null>(null);
  // The edit is being typed in the cell itself; the next key that is no composition moves it to the input.
  const [active, setActive] = useState(false);
  const activeRef = useRef(false);
  const composingRef = useRef(false);
  const endingRef = useRef(false);
  const deadKeyRef = useRef(false);
  // When a composition ended that has had no Enter of its own: one may still come.
  const lateEnterRef = useRef<number | null>(null);
  const hadEnterRef = useRef(false);

  // Not on a touch screen, where a cell that takes text would open the keyboard at every tap.
  const [touch, setTouch] = useState(true);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia('(pointer: coarse)');
    const apply = () => setTouch(query.matches);
    apply();
    query.addEventListener('change', apply);
    return () => query.removeEventListener('change', apply);
  }, []);
  const on = canEdit && !touch;
  const takesText = on && textCell;

  const start = useCallback(() => {
    activeRef.current = true;
    setActive(true);
  }, []);

  /** Takes what was typed out of the cell; the draft holds it. */
  const end = useCallback(() => {
    if (!activeRef.current) return;
    activeRef.current = false;
    setActive(false);
    const cell = cellRef.current;
    if (!cell) return;
    if (composingRef.current && document.activeElement === cell && document.hasFocus()) {
      // Only leaving the cell ends a composition for the input method too. Leaving the window ends it as well.
      endingRef.current = true;
      cell.blur();
      endingRef.current = false;
    }
    composingRef.current = false;
    removeTyped(cell);
  }, []);

  /** Whether text that arrived in `cell` is what someone types there now. A cell that lost the focus can still get some. */
  const accepts = (cell: HTMLElement) => takesText && !endingRef.current && cell === cellRef.current && document.activeElement === cell;

  /** Whether the browser makes text of this key in the cell: a dead key, the letter after it, the first key of a composition. */
  const isBrowsersKey = (e: KeyboardEvent) => {
    const afterDeadKey = deadKeyRef.current;
    deadKeyRef.current = e.key === 'Dead';
    if (!cellRef.current?.isContentEditable) return false;
    if (e.key === 'Dead' || (afterDeadKey && e.key.length === 1)) return true;
    return e.keyCode === 229 && !e.ctrlKey && !e.metaKey && (e.key.length === 1 || e.key === 'Process' || e.key === 'Unidentified');
  };

  /** For everything in the sheet that is typed in: a key of a composition, such as the Enter that ends one, is no key for the sheet. */
  const compositionProps = {
    onCompositionStartCapture: () => {
      composingRef.current = true;
      hadEnterRef.current = false;
    },
    onCompositionEndCapture: (e: { timeStamp: number }) => {
      composingRef.current = false;
      deadKeyRef.current = false;
      lateEnterRef.current = hadEnterRef.current ? null : e.timeStamp;
    },
    // Another field has the focus: an Enter is for that one.
    onFocusCapture: () => { lateEnterRef.current = null; },
    onKeyDownCapture: (e: KeyboardEvent) => {
      const ended = lateEnterRef.current;
      lateEnterRef.current = null;
      const late = ended !== null && e.key === 'Enter' && e.keyCode === 229 && Math.abs(e.timeStamp - ended) < LATE_ENTER_MS;
      if (e.nativeEvent.isComposing && e.key === 'Enter') hadEnterRef.current = true;
      if (e.nativeEvent.isComposing || late) e.stopPropagation();
    },
  };

  useEffect(() => {
    const el = gridRef.current;
    if (!el || !on) return;
    const onBeforeInput = (e: InputEvent) => {
      if (e.target === cellRef.current && !TYPING.has(e.inputType)) e.preventDefault();
    };
    // The caret waits in the slot, so that typing never takes the cell's content for selected text.
    const placeCaret = () => {
      const cell = cellRef.current;
      const picked = document.getSelection();
      if (!cell || document.activeElement !== cell || !picked || activeRef.current) return;
      const slot = typingSlot(cell);
      // Copy and paste go where the caret is: one left outside the sheet would take them from a cell without a slot.
      if (!slot) { if (picked.rangeCount > 0 && !cell.contains(picked.anchorNode)) picked.removeAllRanges(); return; }
      if (!picked.isCollapsed || !slot.contains(picked.anchorNode)) picked.collapse(slot, 0);
    };
    // A press with Shift focuses the cell it lands on; text goes to the chosen one, so that one takes the focus back.
    const onFocusIn = (e: FocusEvent) => {
      const cell = cellRef.current;
      if (cell && !editingRef.current && e.target !== cell && (e.target as HTMLElement).getAttribute('role') === 'gridcell') focusQuietly(cell);
      placeCaret();
    };
    el.addEventListener('beforeinput', onBeforeInput);
    el.addEventListener('focusin', onFocusIn);
    // A press moves the caret after the focus, and the browser tells late: a key may come before that.
    el.addEventListener('keydown', placeCaret, true);
    document.addEventListener('selectionchange', placeCaret);
    return () => {
      el.removeEventListener('beforeinput', onBeforeInput);
      el.removeEventListener('focusin', onFocusIn);
      el.removeEventListener('keydown', placeCaret, true);
      document.removeEventListener('selectionchange', placeCaret);
    };
  }, [on, editingRef, gridRef, focusQuietly]);

  return { takesText, cellRef, active, activeRef, start, end, accepts, isBrowsersKey, compositionProps };
}

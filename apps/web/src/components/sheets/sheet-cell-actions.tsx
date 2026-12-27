'use client';

// Everything you can do to the selected cell, as buttons: on a touch or narrow
// screen there is no right click, no keyboard shortcut and no Shift key.
import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from 'react';
import {
  ClipboardPaste,
  Columns3,
  Copy,
  Eraser,
  Grid2x2Check,
  MessageSquare,
  Pencil,
  Rows3,
  Scissors,
  Square,
  SquareCheck,
  SquareDashedMousePointer,
} from 'lucide-react';

function Action({ label, text, icon, onClick, disabled, pressed, popup }: {
  label: string;
  text: string;
  icon: ReactNode;
  onClick: (event: MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  pressed?: boolean;
  popup?: 'menu' | 'dialog';
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed}
      aria-haspopup={popup}
      disabled={disabled}
      onClick={onClick}
      className={`deft-btn deft-btn-ghost deft-btn-sm shrink-0 ${pressed ? 'border-[var(--primary-container)] bg-[var(--bg-active)] text-[var(--primary)]' : ''}`}
    >
      {icon}
      {text}
    </button>
  );
}

/** The bar scrolls sideways; while there is more to the right, its right edge fades (as TabStrip's does). */
const FADE = 'linear-gradient(to right, black 0, black calc(100% - 24px), transparent 100%)';

export function SheetCellActions({
  barRef,
  canEdit,
  editing,
  hasCell,
  checked,
  rangeMode,
  onEdit,
  onToggleCheck,
  onCopy,
  onCut,
  onPaste,
  onClear,
  onToggleRange,
  onSelectAll,
  onOpenComment,
  onColumnMenu,
  onRowMenu,
}: {
  barRef: RefObject<HTMLDivElement | null>;
  canEdit: boolean;
  editing: boolean;
  /** False when no cell is chosen (nothing to show): every action that needs one is off. */
  hasCell: boolean;
  /** For a checkbox cell, whether it is ticked; null for any other cell. */
  checked: boolean | null;
  rangeMode: boolean;
  onEdit: () => void;
  onToggleCheck: () => void;
  onCopy: () => void;
  onCut: () => void;
  onPaste: () => void;
  onClear: () => void;
  onToggleRange: () => void;
  onSelectAll: () => void;
  /** Only when the selected cell carries a comment. */
  onOpenComment?: () => void;
  onColumnMenu: (button: HTMLButtonElement) => void;
  onRowMenu: (button: HTMLButtonElement) => void;
}) {
  const [more, setMore] = useState(false);
  const moreRef = useRef(false);
  const measure = useCallback(() => {
    const bar = barRef.current;
    if (!bar) return;
    const next = bar.scrollLeft + bar.clientWidth < bar.scrollWidth - 1;
    // Only a new answer is an update: one after every render would wait behind each key typed in the sheet, and React
    // counts those as an endless loop once fifty keys come without a pause.
    if (next === moreRef.current) return;
    setMore(next);
    // Last, so that an update React refuses is tried again at the next measure.
    moreRef.current = next;
  }, [barRef]);
  // Every render: the buttons themselves change with the cell. The observer catches a screen that turns or narrows.
  useEffect(measure);
  useEffect(() => {
    const bar = barRef.current;
    // Absent where nothing is laid out (server render, a headless test).
    if (!bar || typeof ResizeObserver === 'undefined') return;
    const resized = new ResizeObserver(measure);
    resized.observe(bar);
    return () => resized.disconnect();
  }, [barRef, measure]);

  return (
    <div
      ref={barRef}
      role="group"
      aria-label="Cell actions"
      onScroll={measure}
      className="no-scrollbar hidden shrink-0 items-center gap-1 overflow-x-auto border-b px-2 py-1 pointer-coarse:flex max-[721px]:flex print:hidden!"
      style={{
        background: 'var(--surface)',
        borderColor: 'var(--outline-variant)',
        ...(more ? { maskImage: FADE, WebkitMaskImage: FADE } : {}),
      }}
    >
      {canEdit && (checked === null
        ? <Action label="Edit cell" text="Edit" icon={<Pencil size={15} />} onClick={onEdit} disabled={editing || !hasCell} />
        : (
          <Action
            label={checked ? 'Untick cell' : 'Tick cell'}
            text={checked ? 'Untick' : 'Tick'}
            icon={checked ? <Square size={15} /> : <SquareCheck size={15} />}
            onClick={onToggleCheck}
            disabled={editing}
          />
        ))}
      <Action label="Copy" text="Copy" icon={<Copy size={15} />} onClick={onCopy} disabled={editing || !hasCell} />
      {canEdit && (
        <>
          <Action label="Cut" text="Cut" icon={<Scissors size={15} />} onClick={onCut} disabled={editing || !hasCell} />
          <Action label="Paste" text="Paste" icon={<ClipboardPaste size={15} />} onClick={onPaste} disabled={editing || !hasCell} />
          <Action label="Clear" text="Clear" icon={<Eraser size={15} />} onClick={onClear} disabled={editing || !hasCell} />
        </>
      )}
      <Action label="Select range" text="Select range" icon={<SquareDashedMousePointer size={15} />} onClick={onToggleRange} pressed={rangeMode} disabled={!hasCell} />
      {/* Off while editing: moving the selection would send the text being typed to another cell. */}
      <Action label="Select all" text="Select all" icon={<Grid2x2Check size={15} />} onClick={onSelectAll} disabled={editing || !hasCell} />
      {onOpenComment && <Action label="Open comment" text="Open comment" icon={<MessageSquare size={15} />} onClick={onOpenComment} />}
      <Action label="Column menu" text="Column menu" icon={<Columns3 size={15} />} onClick={(event) => onColumnMenu(event.currentTarget)} disabled={!hasCell} popup="dialog" />
      {canEdit && <Action label="Row menu" text="Row menu" icon={<Rows3 size={15} />} onClick={(event) => onRowMenu(event.currentTarget)} disabled={!hasCell} popup="menu" />}
    </div>
  );
}

'use client';

// Everything you can do to the selected cell, as buttons: on a touch or narrow
// screen there is no right click, no keyboard shortcut and no Shift key.
import type { ReactNode } from 'react';
import {
  ClipboardPaste,
  Columns3,
  Copy,
  Eraser,
  MessageSquare,
  Pencil,
  Rows3,
  Scissors,
  SquareDashedMousePointer,
} from 'lucide-react';

function Action({ label, text, icon, onClick, disabled, pressed }: {
  label: string;
  text: string;
  icon: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  pressed?: boolean;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={`deft-btn deft-btn-ghost deft-btn-sm shrink-0 ${pressed ? 'border-[var(--primary-container)] bg-[var(--bg-active)] text-[var(--primary)]' : ''}`}
    >
      {icon}
      {text}
    </button>
  );
}

export function SheetCellActions({
  canEdit,
  editing,
  rangeMode,
  onEdit,
  onCopy,
  onCut,
  onPaste,
  onClear,
  onToggleRange,
  onOpenComment,
  onColumnOptions,
  onRowOptions,
}: {
  canEdit: boolean;
  editing: boolean;
  rangeMode: boolean;
  onEdit: () => void;
  onCopy: () => void;
  onCut: () => void;
  onPaste: () => void;
  onClear: () => void;
  onToggleRange: () => void;
  /** Only when the selected cell carries a comment. */
  onOpenComment?: () => void;
  onColumnOptions: () => void;
  onRowOptions: () => void;
}) {
  return (
    <div
      role="toolbar"
      aria-label="Cell actions"
      className="no-scrollbar hidden shrink-0 items-center gap-1 overflow-x-auto border-b px-2 py-1 pointer-coarse:flex max-[721px]:flex"
      style={{ background: 'var(--surface)', borderColor: 'var(--outline-variant)' }}
    >
      {canEdit && <Action label="Edit cell" text="Edit" icon={<Pencil size={15} />} onClick={onEdit} />}
      <Action label="Copy" text="Copy" icon={<Copy size={15} />} onClick={onCopy} disabled={editing} />
      {canEdit && (
        <>
          <Action label="Cut" text="Cut" icon={<Scissors size={15} />} onClick={onCut} disabled={editing} />
          <Action label="Paste" text="Paste" icon={<ClipboardPaste size={15} />} onClick={onPaste} disabled={editing} />
          <Action label="Clear" text="Clear" icon={<Eraser size={15} />} onClick={onClear} disabled={editing} />
        </>
      )}
      <Action label="Select range" text="Select range" icon={<SquareDashedMousePointer size={15} />} onClick={onToggleRange} pressed={rangeMode} />
      {onOpenComment && <Action label="Open comment" text="Open comment" icon={<MessageSquare size={15} />} onClick={onOpenComment} />}
      <Action label="Column options" text="Column" icon={<Columns3 size={15} />} onClick={onColumnOptions} />
      {canEdit && <Action label="Row options" text="Row" icon={<Rows3 size={15} />} onClick={onRowOptions} />}
    </div>
  );
}

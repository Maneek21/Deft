'use client';

// Formula bar: shows active cell A1 address and edits raw value / A1 formula.
import { useEffect, useRef, type KeyboardEvent, type RefObject } from 'react';
import { Check, FunctionSquare, X } from 'lucide-react';

export function SheetFormulaBar({
  selectionLabel,
  value,
  editing,
  canEdit,
  inputRef: externalRef,
  onChange,
  onFocusEdit,
  onCommit,
  onCancel,
}: {
  selectionLabel: string;
  value: string;
  editing: boolean;
  canEdit: boolean;
  inputRef?: RefObject<HTMLInputElement | null>;
  onChange: (next: string) => void;
  onFocusEdit: () => void;
  onCommit: (moveDown?: boolean) => void;
  onCancel: () => void;
}) {
  const internalRef = useRef<HTMLInputElement>(null);
  const inputRef = externalRef ?? internalRef;

  useEffect(() => {
    if (!editing && document.activeElement === inputRef.current) {
      inputRef.current?.blur();
    }
  }, [editing]);

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      onCommit(true);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onCancel();
    }
  };

  return (
    <div
      className="flex h-9 shrink-0 items-center gap-2 border-b px-3 text-[13px]"
      style={{ background: 'var(--surface-container)', borderColor: 'var(--outline-variant)' }}
    >
      <span
        aria-label="Selected cell"
        data-sheet-selection-label=""
        className="flex h-6 min-w-[64px] items-center justify-center rounded border px-2 font-mono text-[12px] font-medium"
        style={{
          background: 'var(--surface)',
          borderColor: 'var(--outline-variant)',
          color: 'var(--on-surface)',
        }}
      >
        {selectionLabel}
      </span>
      <FunctionSquare size={15} strokeWidth={1.6} aria-hidden="true" style={{ color: 'var(--on-surface-variant)' }} />
      <input
        ref={inputRef}
        type="text"
        aria-label="Formula bar"
        data-sheet-formula-input=""
        value={value}
        readOnly={!canEdit}
        placeholder={canEdit ? 'Enter a value or formula (e.g. =SUM(A1:A10))' : 'Read-only'}
        onFocus={() => { if (canEdit && !editing) onFocusEdit(); }}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        className="h-7 min-w-0 flex-1 rounded bg-transparent px-1.5 font-mono text-[13px] outline-none focus:ring-1"
        style={{ color: 'var(--on-surface)' }}
      />
      {canEdit && editing && (
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-label="Cancel edit"
            onClick={onCancel}
            className="flex h-6 w-6 items-center justify-center rounded hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--on-surface-variant)' }}
          >
            <X size={14} />
          </button>
          <button
            type="button"
            aria-label="Commit edit"
            onClick={() => onCommit(false)}
            className="flex h-6 w-6 items-center justify-center rounded hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--primary)' }}
          >
            <Check size={14} />
          </button>
        </div>
      )}
    </div>
  );
}

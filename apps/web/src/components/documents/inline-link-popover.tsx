'use client';

// Floating inline link editor opened by Cmd/Ctrl+K when text is selected in
// the editable document body (or from the toolbar Link button).

import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { Editor } from '@tiptap/react';
import type { Transaction } from '@tiptap/pm/state';
import { Check, Link2, Trash2, X } from 'lucide-react';
import { normalizeLinkHref } from '@/lib/editor/wiki-link';

export type InlineLinkState = {
  from: number;
  to: number;
  initialHref: string;
  hasExistingLink: boolean;
  top: number;
  left: number;
};

/** Computes a clamped viewport position for the popover from the current editor selection. */
export function readLinkPopoverState(editor: Editor): InlineLinkState | null {
  if (editor.isDestroyed || !editor.isEditable) return null;
  const { from, to, empty } = editor.state.selection;
  const hasExistingLink = editor.isActive('link');
  if (empty && !hasExistingLink) return null;
  const attrs = editor.getAttributes('link') as { href?: unknown };
  const initialHref = typeof attrs.href === 'string' ? attrs.href : '';
  try {
    const start = editor.view.coordsAtPos(from);
    const end = editor.view.coordsAtPos(to);
    const width = 320;
    const height = 84;
    const rawLeft = Math.min(start.left, end.left);
    const left = Math.min(Math.max(rawLeft, 12), window.innerWidth - width - 12);
    const below = Math.max(start.bottom, end.bottom) + 8;
    const top = below + height > window.innerHeight
      ? Math.max(Math.min(start.top, end.top) - height - 8, 12)
      : below;
    return { from, to, initialHref, hasExistingLink, top, left };
  } catch {
    return null;
  }
}

export function InlineLinkPopover({
  editor,
  state,
  onClose,
}: {
  editor: Editor;
  state: InlineLinkState;
  onClose: () => void;
}) {
  const [value, setValue] = useState(state.initialHref);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLFormElement>(null);
  const rangeRef = useRef({ from: state.from, to: state.to });

  useEffect(() => {
    rangeRef.current = { from: state.from, to: state.to };
    setValue(state.initialHref);
    setError(null);
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [state]);

  // Keep the saved selection mapped through any concurrent collaborator edits while the popover is open.
  useEffect(() => {
    const onTransaction = ({ transaction }: { transaction: Transaction }) => {
      if (!transaction.docChanged) return;
      rangeRef.current = {
        from: transaction.mapping.map(rangeRef.current.from, 1),
        to: transaction.mapping.map(rangeRef.current.to, -1),
      };
    };
    editor.on('transaction', onTransaction);
    return () => { editor.off('transaction', onTransaction); };
  }, [editor]);

  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        editor.commands.focus();
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [editor, onClose]);

  const applyRange = () => {
    const maxPos = editor.state.doc.content.size;
    const from = Math.max(0, Math.min(rangeRef.current.from, maxPos));
    const to = Math.max(from, Math.min(rangeRef.current.to, maxPos));
    return { from, to };
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const normalized = normalizeLinkHref(value);
    if (!normalized.ok) {
      setError(normalized.error);
      return;
    }
    if (editor.isDestroyed || !editor.isEditable) {
      onClose();
      return;
    }
    const { from, to } = applyRange();
    const chain = editor.chain().focus().setTextSelection({ from, to });
    if (normalized.href === null) {
      if (from === to) chain.extendMarkRange('link').unsetLink().run();
      else chain.unsetLink().run();
    } else {
      const attrs = {
        href: normalized.href,
        target: normalized.internal ? null : '_blank',
        rel: normalized.internal ? null : 'noopener noreferrer nofollow',
      };
      if (from === to) chain.extendMarkRange('link').setLink(attrs).run();
      else chain.setLink(attrs).run();
    }
    onClose();
  };

  const handleRemove = () => {
    if (!editor.isDestroyed && editor.isEditable) {
      const { from, to } = applyRange();
      const chain = editor.chain().focus().setTextSelection({ from, to });
      if (from === to) chain.extendMarkRange('link').unsetLink().run();
      else chain.unsetLink().run();
    }
    onClose();
  };

  return (
    <form
      ref={containerRef}
      role="dialog"
      aria-label="Insert or edit link"
      onSubmit={handleSubmit}
      className="fixed z-40 w-[320px] max-w-[calc(100vw-24px)] rounded-xl border p-2 shadow-xl"
      style={{
        top: state.top,
        left: state.left,
        background: 'var(--surface-container-low)',
        borderColor: 'var(--outline-variant)',
      }}
    >
      <div className="flex items-center gap-1.5">
        <Link2 size={14} strokeWidth={1.75} aria-hidden className="ml-1 flex-shrink-0" style={{ color: 'var(--outline)' }} />
        <input
          ref={inputRef}
          type="text"
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            if (error) setError(null);
          }}
          placeholder="Paste link or /d/document-id…"
          aria-label="Link URL"
          className="min-w-0 flex-1 rounded-md bg-transparent px-1.5 py-1 text-[13px] outline-none"
          style={{ color: 'var(--on-surface)' }}
        />
        <button
          type="submit"
          aria-label="Apply link"
          title="Apply link"
          className="deft-control flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md"
          style={{ background: 'var(--accent)', color: '#fff' }}
        >
          <Check size={14} strokeWidth={2} />
        </button>
        {state.hasExistingLink && (
          <button
            type="button"
            onClick={handleRemove}
            aria-label="Remove link"
            title="Remove link"
            className="deft-control flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--on-surface-variant)' }}
          >
            <Trash2 size={14} strokeWidth={1.75} />
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            onClose();
            editor.commands.focus();
          }}
          aria-label="Cancel"
          title="Cancel"
          className="deft-control flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md hover:bg-[var(--bg-hover)]"
          style={{ color: 'var(--on-surface-variant)' }}
        >
          <X size={14} strokeWidth={1.75} />
        </button>
      </div>
      {error && (
        <p role="alert" className="mt-1.5 px-1 text-[11px]" style={{ color: 'var(--danger-text, #dc2626)' }}>
          {error}
        </p>
      )}
    </form>
  );
}

'use client';

// Floating inline link editor opened by Cmd/Ctrl+K when text is selected in
// the editable document body (or from the toolbar Link button).
//
// Preserves the target range as Yjs relative positions (lib/comment-anchors.ts)
// so concurrent collaborator edits and Yjs block replacements never drift the
// selection; refuses to apply or remove when the anchor no longer resolves.

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { getMarkRange } from '@tiptap/core';
import type { Editor } from '@tiptap/react';
import type * as Y from 'yjs';
import { Check, Link2, Trash2, X } from 'lucide-react';
import { encodeAnchor, resolveAnchor } from '@/lib/comment-anchors';
import { normalizeLinkHref } from '@/lib/editor/wiki-link';

export type InlineLinkState = {
  anchor: { from: string; to: string };
  initialHref: string;
  hasExistingLink: boolean;
  top: number;
  left: number;
};

/** Computes a Yjs-anchored popover state from the current editor selection. */
export function readLinkPopoverState(editor: Editor, ydoc: Y.Doc): InlineLinkState | null {
  if (editor.isDestroyed || !editor.isEditable) return null;
  const { from, to, empty, $from } = editor.state.selection;
  const hasExistingLink = editor.isActive('link');
  let rangeFrom = from;
  let rangeTo = to;
  if (empty) {
    if (!hasExistingLink) return null;
    const linkType = editor.state.schema.marks.link;
    const markRange = linkType ? getMarkRange($from, linkType) : null;
    if (!markRange || markRange.from >= markRange.to) return null;
    rangeFrom = markRange.from;
    rangeTo = markRange.to;
  }
  const attrs = editor.getAttributes('link') as { href?: unknown };
  const initialHref = typeof attrs.href === 'string' ? attrs.href : '';
  try {
    const anchor = encodeAnchor(ydoc, rangeFrom, rangeTo, editor.state);
    const start = editor.view.coordsAtPos(rangeFrom);
    const end = editor.view.coordsAtPos(rangeTo);
    const width = 320;
    const height = 84;
    const rawLeft = Math.min(start.left, end.left);
    const left = Math.min(Math.max(rawLeft, 12), window.innerWidth - width - 12);
    const below = Math.max(start.bottom, end.bottom) + 8;
    const top = below + height > window.innerHeight
      ? Math.max(Math.min(start.top, end.top) - height - 8, 12)
      : below;
    return { anchor: { from: anchor.from, to: anchor.to }, initialHref, hasExistingLink, top, left };
  } catch {
    return null;
  }
}

export function InlineLinkPopover({
  editor,
  ydoc,
  state,
  onClose,
  onNotice,
}: {
  editor: Editor;
  ydoc: Y.Doc;
  state: InlineLinkState;
  onClose: () => void;
  onNotice?: (text: string) => void;
}) {
  const [value, setValue] = useState(state.initialHref);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    setValue(state.initialHref);
    setError(null);
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [state]);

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

  const resolveCurrentRange = () => resolveAnchor(ydoc, state.anchor, editor.state);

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
    const resolved = resolveCurrentRange();
    if (!resolved) {
      onNotice?.('The selected text changed before the link could be applied.');
      onClose();
      return;
    }
    const chain = editor.chain().focus().setTextSelection(resolved);
    if (normalized.href === null) {
      chain.unsetLink().run();
    } else {
      chain.setLink({
        href: normalized.href,
        target: normalized.internal ? null : '_blank',
        rel: normalized.internal ? null : 'noopener noreferrer nofollow',
      }).run();
    }
    onClose();
  };

  const handleRemove = () => {
    if (!editor.isDestroyed && editor.isEditable) {
      const resolved = resolveCurrentRange();
      if (!resolved) {
        onNotice?.('The selected text changed before the link could be removed.');
        onClose();
        return;
      }
      editor.chain().focus().setTextSelection(resolved).unsetLink().run();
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

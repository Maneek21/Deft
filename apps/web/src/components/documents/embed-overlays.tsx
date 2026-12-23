'use client';

// What the document editor shows for adding an embed: the "/embed" form, and
// the "Show as embed" offer by an address pasted on a line of its own. Both
// act on the document as it is when pressed (lib/editor/document-embeds.ts).

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { Editor } from '@tiptap/react';
import { X } from 'lucide-react';
import { EMBED_NAME_MAX } from '@deft/doc-schema/embeds';
import {
  EMBED_AS_LINK_NOTICE, EMBED_SITES_ERROR, acceptEmbedOffer, insertFromEmbedForm, offeredParagraph, type EmbedOffer,
} from '@/lib/editor/document-embeds';

/** Beside the caret, inside the window. */
function placeAtCaret(editor: Editor, width: number, height: number): { top: number; left: number } {
  try {
    const caret = editor.view.coordsAtPos(editor.state.selection.from);
    const below = caret.bottom + 8;
    return {
      top: below + height > window.innerHeight ? Math.max(caret.top - height - 8, 12) : below,
      left: Math.max(Math.min(caret.left, window.innerWidth - width - 12), 12),
    };
  } catch {
    return { top: 80, left: 12 };
  }
}

export function EmbedForm({ editor, onClose, onNotice }: { editor: Editor; onClose: () => void; onNotice?: (text: string) => void }) {
  const [address, setAddress] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [place] = useState(() => placeAtCaret(editor, 340, 200));
  const formRef = useRef<HTMLFormElement>(null);
  const addressRef = useRef<HTMLInputElement>(null);
  const ids = useId();
  useEffect(() => {
    // After the slash menu has given the focus back to the text.
    const timer = window.setTimeout(() => addressRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, []);
  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      if (formRef.current && !formRef.current.contains(event.target as Node)) onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      editor.commands.focus();
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [editor, onClose]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (editor.isDestroyed || !editor.isEditable) {
      onClose();
      return;
    }
    const result = insertFromEmbedForm(editor, address, name);
    if (result.kind === 'error') {
      setError(EMBED_SITES_ERROR);
      addressRef.current?.focus();
      return;
    }
    if (result.kind === 'link') onNotice?.(EMBED_AS_LINK_NOTICE);
    onClose();
  };
  return (
    <form ref={formRef} role="dialog" aria-label="Embed" onSubmit={submit} style={place}
      className="deft-menu-surface fixed z-40 flex w-[340px] max-w-[calc(100vw-24px)] flex-col gap-2.5 p-3">
      <div className="flex flex-col gap-1">
        <label htmlFor={`${ids}-address`} className="text-[12px] font-medium text-[var(--on-surface-variant)]">Figma, YouTube or Loom address</label>
        <input ref={addressRef} id={`${ids}-address`} type="text" inputMode="url" autoComplete="off" spellCheck={false} className="deft-input px-2" value={address}
          aria-invalid={error !== null} aria-describedby={error ? `${ids}-error` : undefined}
          onChange={(event) => { setAddress(event.target.value); setError(null); }} />
        {error && <p id={`${ids}-error`} role="alert" className="text-[12px] text-[var(--error)]">{error}</p>}
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${ids}-name`} className="text-[12px] font-medium text-[var(--on-surface-variant)]">Name (optional)</label>
        <input id={`${ids}-name`} type="text" autoComplete="off" className="deft-input px-2" value={name} maxLength={EMBED_NAME_MAX} onChange={(event) => setName(event.target.value)} />
      </div>
      <div className="flex justify-end gap-2">
        <button type="button" className="deft-btn deft-btn-sm deft-btn-ghost" onClick={() => { onClose(); editor.commands.focus(); }}>Cancel</button>
        <button type="submit" className="deft-btn deft-btn-sm deft-btn-primary" disabled={!address.trim()}>Add</button>
      </div>
    </form>
  );
}

export function EmbedOfferBar({ editor, offer, onClose }: { editor: Editor; offer: EmbedOffer; onClose: () => void }) {
  const [place, setPlace] = useState<{ top: number; left: number } | null>(null);
  useEffect(() => {
    /** Follows its line; gone once the line changes or the person writes somewhere else. */
    const follow = () => {
      if (editor.isDestroyed) return;
      const found = offeredParagraph(editor.state.doc, offer.blockId);
      const { from } = editor.state.selection;
      if (!found || from < found.pos || from > found.pos + found.node.nodeSize) {
        onClose();
        return;
      }
      const dom = editor.view.nodeDOM(found.pos);
      if (!(dom instanceof HTMLElement)) return;
      const box = dom.getBoundingClientRect();
      setPlace({ top: box.bottom + 4, left: Math.max(Math.min(box.left, window.innerWidth - 190), 8) });
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      editor.commands.focus();
    };
    follow();
    editor.on('transaction', follow);
    window.addEventListener('scroll', follow, true);
    window.addEventListener('resize', follow);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      editor.off('transaction', follow);
      window.removeEventListener('scroll', follow, true);
      window.removeEventListener('resize', follow);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [editor, offer, onClose]);
  if (!place) return null;
  return (
    <div role="group" aria-label="Pasted address" style={place} className="deft-menu-surface fixed z-30 flex items-center gap-0.5 p-1 print:hidden">
      <span role="status" className="sr-only">This address can be shown as an embed. Press Tab to reach the button.</span>
      <button type="button" className="deft-btn deft-btn-sm deft-btn-ghost" onMouseDown={(event) => event.preventDefault()}
        onClick={() => { acceptEmbedOffer(editor, offer); onClose(); }}>Show as embed</button>
      <button type="button" aria-label="Keep the link" title="Keep the link" className="deft-icon-button" onMouseDown={(event) => event.preventDefault()}
        onClick={() => { onClose(); editor.commands.focus(); }}>
        <X size={14} strokeWidth={1.75} aria-hidden />
      </button>
    </div>
  );
}

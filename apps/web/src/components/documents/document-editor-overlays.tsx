'use client';

// What the live document editor draws over its text (S6), kept out of
// document-editor.tsx:
// - CommentButton: a "Comment" button by the selected text, for comment
//   access and up. It reads the browser's selection, so it works in a
//   read-only editor too (a commenter's), and makes a draft: the selection's
//   top-level block and its anchor (lib/comment-anchors.ts).
// - AuthorshipHover: hovering a block shows "Written by {name}, {time} ·
//   Last changed by {name}" (lib/document-authorship.ts), from S5's ids,
//   named through the viewer's members list. The page passes authors only
//   to someone who can edit and isn't a guest.

import { useEffect, useRef, useState } from 'react';
import type { Editor } from '@tiptap/react';
import type * as Y from 'yjs';
import { MessageSquarePlus } from 'lucide-react';
import { encodeAnchor } from '@/lib/comment-anchors';
import { authorshipLine, type BlockAuthor } from '@/lib/document-authorship';
import type { CommentDraft } from '@/lib/document-comments';

/** The selection's range in the document and its top-level block, or null when nothing in the editor is selected. */
type Selected = { from: number; to: number; blockId: string; rect: { top: number; bottom: number; left: number; right: number } };

/** The top-level block at `pos`, by its id (`attrs.id`). */
function topBlockId(editor: Editor, pos: number): string | null {
  const doc = editor.state.doc;
  const $pos = doc.resolve(Math.min(Math.max(pos, 0), doc.content.size));
  const block = $pos.depth >= 1 ? $pos.node(1) : doc.nodeAt(pos);
  const id = block?.attrs?.id;
  return typeof id === 'string' && id ? id : null;
}

function readSelection(editor: Editor): Selected | null {
  if (editor.isDestroyed) return null;
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const dom = editor.view.dom;
  if (!dom.contains(range.startContainer) || !dom.contains(range.endContainer)) return null;
  try {
    const start = editor.view.posAtDOM(range.startContainer, range.startOffset);
    const end = editor.view.posAtDOM(range.endContainer, range.endOffset);
    const from = Math.min(start, end);
    const to = Math.max(start, end);
    if (from === to || !editor.state.doc.textBetween(from, to, ' ').trim()) return null;
    const blockId = topBlockId(editor, from);
    if (!blockId) return null;
    const box = range.getBoundingClientRect();
    return { from, to, blockId, rect: { top: box.top, bottom: box.bottom, left: box.left, right: box.right } };
  } catch {
    return null;
  }
}

export function CommentButton({ editor, ydoc, onComment }: { editor: Editor; ydoc: Y.Doc; onComment: (draft: CommentDraft) => void }) {
  const [selected, setSelected] = useState<Selected | null>(null);
  useEffect(() => {
    let frame = 0;
    const read = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setSelected(readSelection(editor)));
    };
    document.addEventListener('selectionchange', read);
    window.addEventListener('scroll', read, true);
    window.addEventListener('resize', read);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('selectionchange', read);
      window.removeEventListener('scroll', read, true);
      window.removeEventListener('resize', read);
    };
  }, [editor]);
  if (!selected) return null;
  const comment = () => {
    // Read again at the click: the document may have changed since the selection was made.
    const now = readSelection(editor) ?? selected;
    onComment({ block_id: now.blockId, anchor: encodeAnchor(ydoc, now.from, now.to, editor.state) });
    window.getSelection()?.removeAllRanges();
    setSelected(null);
  };
  const width = 120;
  const left = Math.min(Math.max(selected.rect.left, 8), window.innerWidth - width - 8);
  const below = selected.rect.bottom + 6;
  const top = below + 44 > window.innerHeight ? Math.max(selected.rect.top - 44, 8) : below;
  return (
    <button
      type="button"
      // Keeps the selection while pressing.
      onMouseDown={(event) => event.preventDefault()}
      onClick={comment}
      className="deft-btn deft-btn-sm deft-btn-secondary fixed z-30 shadow-md"
      style={{ top, left }}
    >
      <MessageSquarePlus size={14} strokeWidth={1.75} />
      Comment
    </button>
  );
}

/** How long the pointer rests on a block before its authorship shows. */
const HOVER_DELAY_MS = 400;

export function AuthorshipHover({ editor, authors, names }: {
  editor: Editor; authors: Readonly<Record<string, BlockAuthor>>; names: ReadonlyMap<string, string>;
}) {
  const [hovered, setHovered] = useState<{ blockId: string; top: number; left: number } | null>(null);
  const timer = useRef<number | null>(null);
  const current = useRef<string | null>(null);
  useEffect(() => {
    const dom = editor.view.dom;
    const clear = () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = null;
    };
    const leave = () => {
      clear();
      current.current = null;
      setHovered(null);
    };
    const move = (event: MouseEvent) => {
      if (editor.isDestroyed) return;
      const at = editor.view.posAtCoords({ left: event.clientX, top: event.clientY });
      const doc = editor.state.doc;
      const $pos = at ? doc.resolve(Math.min(at.inside >= 0 ? at.inside : at.pos, doc.content.size)) : null;
      const depth1 = $pos && $pos.depth >= 1 ? $pos.before(1) : null;
      const block = depth1 !== null ? doc.nodeAt(depth1) : null;
      const blockId = typeof block?.attrs?.id === 'string' ? block.attrs.id : null;
      if (blockId === current.current) return;
      clear();
      current.current = blockId;
      setHovered(null);
      if (!blockId || depth1 === null) return;
      timer.current = window.setTimeout(() => {
        const element = editor.view.nodeDOM(depth1);
        if (!(element instanceof HTMLElement)) return;
        const box = element.getBoundingClientRect();
        setHovered({ blockId, top: box.top, left: box.left });
      }, HOVER_DELAY_MS);
    };
    dom.addEventListener('mousemove', move);
    dom.addEventListener('mouseleave', leave);
    window.addEventListener('scroll', leave, true);
    return () => {
      clear();
      dom.removeEventListener('mousemove', move);
      dom.removeEventListener('mouseleave', leave);
      window.removeEventListener('scroll', leave, true);
    };
  }, [editor]);
  const author = hovered ? authors[hovered.blockId] : undefined;
  if (!hovered || !author) return null;
  const line = authorshipLine(author, names);
  // Above the block, inside the window; below its top edge when there is no room above.
  const top = hovered.top - 30 >= 8 ? hovered.top - 30 : hovered.top + 4;
  return (
    <div role="tooltip" className="pointer-events-none fixed z-30 max-w-[min(420px,calc(100vw-16px))] truncate rounded-md px-2 py-1 text-[12px] shadow-md"
      style={{ top, left: Math.max(hovered.left, 8), background: 'var(--surface-container-high)', color: 'var(--on-surface)', border: '1px solid var(--outline-variant)' }}>
      {line}
    </div>
  );
}

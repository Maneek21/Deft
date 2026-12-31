'use client';

// What the live document editor draws over its text (S6), kept out of
// document-editor.tsx:
// - CommentButton: a "Comment" button by the selected text, for comment
//   access and up. It reads the browser's selection, so it works in a
//   read-only editor too (a commenter's), and makes a draft: the selection's
//   top-level block and its anchor (lib/comment-anchors.ts).
// - AuthorshipHover: hovering a block shows "Written by {name} · Last
//   changed by {name}, {time}" (lib/document-authorship.ts), from S5's ids,
//   named through the viewer's members list. The page passes authors only
//   to someone who can edit and isn't a guest. Every change to the document
//   (a collaborator's live edit, or one's own) stamps the blocks it touched;
//   when the hovered block changed at or after the moment the authors shown
//   were asked for (`readAt`), on hovering it or as it changes under the
//   pointer, it asks the page to read them again (`onStale`, VID-Q2): at most
//   once per answer and once per AUTHORS_ASK_MIN_MS, and only while a block is
//   hovered.
// - TableBar: rows and columns for the table the cursor is in.

import { useEffect, useRef, useState } from 'react';
import { useEditorState, type Editor } from '@tiptap/react';
import type { Selection, Transaction } from '@tiptap/pm/state';
import type * as Y from 'yjs';
import { MessageSquarePlus, Minus, Plus, Trash2 } from 'lucide-react';
import { authorshipLine, type BlockAuthor } from '@/lib/document-authorship';
import type { CommentDraft } from '@/lib/document-comments';
import { authorshipStale, changedTopBlockIds, commentDraftAt, selectionBlockId, topBlockAt } from '@/lib/editor/overlay-targets';

/** The selection's range in the document and where it is on screen, or null when nothing in the editor is selected. */
type Selected = { from: number; to: number; rect: { top: number; bottom: number; left: number; right: number } };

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
    if (!selectionBlockId(editor.state.doc, from)) return null;
    const box = range.getBoundingClientRect();
    return { from, to, rect: { top: box.top, bottom: box.bottom, left: box.left, right: box.right } };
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
    // Fix round 1: the selection is read again at the click and nothing read earlier is reused, since the document may
    // have changed since (someone else's edit). No selection that still reads, no draft.
    const draft = commentDraftAt(ydoc, editor.state, readSelection(editor));
    setSelected(null);
    if (!draft) return;
    onComment(draft);
    window.getSelection()?.removeAllRanges();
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
/** The least time between two asks for the authors (VID-Q2), so a block typed in under the pointer is not a poll. */
const AUTHORS_ASK_MIN_MS = 5_000;

export function AuthorshipHover({ editor, authors, readAt = 0, names, onStale }: {
  editor: Editor; authors: Readonly<Record<string, BlockAuthor>>; names: ReadonlyMap<string, string>;
  /** When the authors shown were asked for (epoch ms, this browser's clock). */
  readAt?: number;
  /** Asks for the authors again: the hovered block changed since they were asked for. At most once per `readAt`. */
  onStale?: () => void;
}) {
  const [hovered, setHovered] = useState<{ blockId: string; top: number; left: number } | null>(null);
  const timer = useRef<number | null>(null);
  const current = useRef<string | null>(null);
  // VID-Q2: when each block last changed in this editor; whether a new read was asked for since `readAt`; when the
  // last ask was, and a deferred check for an ask that came too soon after it.
  const changedAt = useRef(new Map<string, number>());
  const asked = useRef(false);
  const lastAsk = useRef(0);
  const deferred = useRef<number | null>(null);
  const checkRef = useRef<(() => void) | null>(null);
  const staleRef = useRef(onStale);
  const readAtRef = useRef(readAt);
  useEffect(() => { staleRef.current = onStale; }, [onStale]);
  useEffect(() => {
    readAtRef.current = readAt;
    asked.current = false;
    // VID-Q2 review 3: a change made while that read was in flight is newer than it, so check again (throttled).
    checkRef.current?.();
  }, [readAt]);
  useEffect(() => {
    /** Asks for the authors again when the hovered block changed since they were asked for (the header). */
    const check = () => {
      const blockId = current.current;
      if (!blockId || asked.current || !staleRef.current || editor.isDestroyed) return;
      if (!authorshipStale(changedAt.current, blockId, readAtRef.current)) return;
      const wait = lastAsk.current + AUTHORS_ASK_MIN_MS - Date.now();
      if (wait > 0) {
        if (deferred.current === null) {
          deferred.current = window.setTimeout(() => {
            deferred.current = null;
            check();
          }, wait);
        }
        return;
      }
      asked.current = true;
      lastAsk.current = Date.now();
      staleRef.current();
    };
    const onTransaction = ({ transaction }: { transaction: Transaction }) => {
      if (!transaction.docChanged) return;
      const at = Date.now();
      for (const id of changedTopBlockIds(transaction.before, transaction.doc)) changedAt.current.set(id, at);
      check();
    };
    checkRef.current = check;
    editor.on('transaction', onTransaction);
    return () => {
      editor.off('transaction', onTransaction);
      if (deferred.current !== null) window.clearTimeout(deferred.current);
      deferred.current = null;
      checkRef.current = null;
    };
  }, [editor]);
  useEffect(() => {
    const dom = editor.view.dom;
    let frame = 0;
    let lastPoint: { left: number; top: number } | null = null;
    const clear = () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = null;
    };
    const cancelFrame = () => {
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
    };
    const leave = () => {
      cancelFrame();
      lastPoint = null;
      clear();
      current.current = null;
      setHovered(null);
    };
    const scheduleHover = () => {
      frame = 0;
      if (editor.isDestroyed || !lastPoint) return;
      const point = lastPoint;
      clear();
      timer.current = window.setTimeout(() => {
        timer.current = null;
        if (editor.isDestroyed) return;
        // Fix round 1: `inside` is the position before the node under the pointer, at depth 0 for an ordinary paragraph;
        // topBlockAt handles that and a block's text alike.
        const target = topBlockAt(editor.state.doc, editor.view.posAtCoords(point));
        const blockId = target?.blockId ?? null;
        if (!target) {
          if (current.current !== null) {
            current.current = null;
            setHovered(null);
          }
          return;
        }
        if (blockId === current.current) return;
        current.current = blockId;
        const element = editor.view.nodeDOM(target.before);
        if (!(element instanceof HTMLElement)) {
          setHovered(null);
          return;
        }
        checkRef.current?.();
        const box = element.getBoundingClientRect();
        setHovered({ blockId: target.blockId, top: box.top, left: box.left });
      }, HOVER_DELAY_MS);
    };
    const move = (event: MouseEvent) => {
      if (editor.isDestroyed) return;
      lastPoint = { left: event.clientX, top: event.clientY };
      if (!frame) frame = requestAnimationFrame(scheduleHover);
    };
    dom.addEventListener('mousemove', move, { passive: true });
    dom.addEventListener('mouseleave', leave);
    window.addEventListener('scroll', leave, true);
    return () => {
      cancelFrame();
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
      style={{ top, left: Math.max(hovered.left, 8), background: 'var(--surface-container)', color: 'var(--on-surface)', border: '1px solid var(--ghost-border)' }}>
      {line}
    </div>
  );
}

/** Where the table is that rows and columns are added to and deleted from: by the moving end of the selection, as the library does. */
function tableRange({ $head }: Selection): { from: number; to: number } | null {
  for (let depth = $head.depth; depth > 0; depth -= 1) {
    if ($head.node(depth).type.name === 'table') return { from: $head.before(depth), to: $head.after(depth) };
  }
  return null;
}
function tableElement(editor: Editor): HTMLElement | null {
  const range = editor.isDestroyed ? null : tableRange(editor.state.selection);
  const dom = range && editor.view.nodeDOM(range.from);
  return dom instanceof HTMLElement ? dom : null;
}

/**
 * Below the table with the cursor, or at the foot of the text area while the table goes on under it; hidden while no part
 * of the table is in view. It stands right after the formatting bar and before the
 * text in the page, so Shift+Tab from the first cell reaches it.
 */
export function TableBar({ editor }: { editor: Editor }) {
  const inTable = useEditorState({ editor, selector: ({ editor: e }) => e.isActive('table') && tableRange(e.state.selection) !== null });
  const [place, setPlace] = useState<{ top: number; left: number } | null>(null);
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!inTable) return;
    let frame = 0;
    const read = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const table = tableElement(editor)?.getBoundingClientRect();
        if (!table || !bar.current) return;
        // What the page shows of the text: under the formatting bar before this one, down to the page's own end.
        const above = bar.current.previousElementSibling?.getBoundingClientRect().bottom ?? 0;
        const area = bar.current.closest('main')?.getBoundingClientRect();
        const below = Math.min(window.innerHeight, area?.bottom ?? Infinity);
        const right = Math.min(window.innerWidth, area?.right ?? Infinity);
        if (table.bottom <= above || table.top >= below) {
          setPlace(null);
          return;
        }
        const from = Math.max(0, area?.left ?? 0) + 8;
        // On a narrow page its buttons go on in a second row.
        bar.current.style.maxWidth = `${right - from - 8}px`;
        const { offsetWidth: width, offsetHeight: height } = bar.current;
        setPlace({
          top: Math.max(8, Math.min(table.bottom + 6, below - height - 8)),
          left: Math.max(from, Math.min(table.left, right - width - 8)),
        });
      });
    };
    read();
    editor.on('transaction', read);
    window.addEventListener('scroll', read, true);
    window.addEventListener('resize', read);
    // A side panel changes the text area's size, not the window's.
    const text = bar.current?.closest('main');
    const size = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(read);
    if (text) size?.observe(text);
    return () => {
      size?.disconnect();
      cancelAnimationFrame(frame);
      editor.off('transaction', read);
      window.removeEventListener('scroll', read, true);
      window.removeEventListener('resize', read);
      setPlace(null);
    };
  }, [editor, inTable]);
  if (!inTable) return null;
  const chain = () => editor.chain().focus();
  // The library's own deletes the table the selection begins in, which can be one around this.
  const deleteTable = () => chain().command(({ state, tr }) => {
    const range = tableRange(state.selection);
    if (range) tr.delete(range.from, range.to).scrollIntoView();
    return range !== null;
  }).run();
  // The last row or column can't go by itself: the table goes with it.
  const actions = [
    { label: 'Add row', icon: Plus, run: () => chain().addRowAfter().run() },
    { label: 'Delete row', icon: Minus, run: () => chain().deleteRow().run() || deleteTable() },
    { label: 'Add column', icon: Plus, run: () => chain().addColumnAfter().run() },
    { label: 'Delete column', icon: Minus, run: () => chain().deleteColumn().run() || deleteTable() },
    { label: 'Delete table', icon: Trash2, run: deleteTable },
  ];
  return (
    <div
      ref={bar}
      role="toolbar"
      aria-label="Table"
      className="deft-menu-surface fixed z-20 flex max-w-[calc(100vw-1rem)] flex-wrap items-center gap-0.5 p-1 print:hidden"
      style={place ? place : { top: 0, left: 0, visibility: 'hidden' }}
    >
      {actions.map(({ label, icon: Icon, run }) => (
        <button
          key={label}
          type="button"
          onMouseDown={(event) => event.preventDefault()}
          onClick={run}
          className="deft-control flex h-8 items-center gap-1 rounded-sm px-2 text-[12px] font-medium text-[var(--on-surface-variant)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--on-surface)]"
        >
          <Icon size={13} strokeWidth={1.75} aria-hidden="true" /> {label}
        </button>
      ))}
    </div>
  );
}

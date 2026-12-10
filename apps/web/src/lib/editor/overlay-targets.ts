// What the document editor's overlays point at (S6; document-editor-overlays.tsx),
// as pure functions of the editor state so they can be checked without a browser.
// - topBlockAt: the top-level block under the pointer, from posAtCoords's
//   { pos, inside }. `inside` is the position before the innermost node the
//   point is in, so for an ordinary paragraph it is at depth 0 (the block
//   itself); `pos` is in its text. Either way the block is found.
// - commentDraftAt: a new thread's draft for a selection read just now, or
//   null. It never reuses positions read earlier, and fails closed: a range
//   outside the document, an empty one, or one not in a block with an id
//   gives no draft, and nothing throws.

import type { Node as PMNode } from '@tiptap/pm/model';
import type { EditorState } from '@tiptap/pm/state';
import type * as Y from 'yjs';
import { encodeAnchor } from '@/lib/comment-anchors';
import type { TextCommentDraft } from '@/lib/document-comments';

const idOf = (node: PMNode | null | undefined): string | null => {
  const id = node?.attrs?.id;
  return typeof id === 'string' && id ? id : null;
};

/** The top-level block containing `pos` (a position strictly inside it), with where it starts. */
function topBlockContaining(doc: PMNode, pos: number): { blockId: string; before: number } | null {
  if (!Number.isInteger(pos) || pos < 0 || pos > doc.content.size) return null;
  const $pos = doc.resolve(pos);
  if ($pos.depth < 1) return null;
  const before = $pos.before(1);
  const blockId = idOf(doc.nodeAt(before));
  return blockId ? { blockId, before } : null;
}

/** The top-level block starting at `pos` (depth 0, right before it). */
function topBlockStartingAt(doc: PMNode, pos: number): { blockId: string; before: number } | null {
  if (!Number.isInteger(pos) || pos < 0 || pos >= doc.content.size) return null;
  if (doc.resolve(pos).depth !== 0) return null;
  const blockId = idOf(doc.nodeAt(pos));
  return blockId ? { blockId, before: pos } : null;
}

/** The document's top-level blocks by id (the first with each id), as they are now. */
export function topBlocksById(doc: PMNode): Map<string, PMNode> {
  const blocks = new Map<string, PMNode>();
  doc.forEach((node) => {
    const id = idOf(node);
    if (id && !blocks.has(id)) blocks.set(id, node);
  });
  return blocks;
}

/**
 * The ids of the top-level blocks of `next` that are new or changed since `previous` (a transaction's doc before and
 * after, VID-Q2). ProseMirror shares unchanged nodes between the two, so an unchanged block is the same node; one
 * that is a new node with the same content is not counted either.
 */
export function changedTopBlockIds(previous: PMNode, next: PMNode): string[] {
  const before = topBlocksById(previous);
  const changed: string[] = [];
  const seen = new Set<string>();
  next.forEach((node) => {
    const id = idOf(node);
    if (!id || seen.has(id)) return;
    seen.add(id);
    const then = before.get(id);
    if (!then || (then !== node && !node.eq(then))) changed.push(id);
  });
  return changed;
}

/**
 * True when block `blockId` changed in this editor (`changedAt`, epoch ms) at or after `readAt`, when the authors
 * shown were asked for: they may not know about that change yet (VID-Q2).
 */
export function authorshipStale(changedAt: ReadonlyMap<string, number>, blockId: string, readAt: number): boolean {
  const at = changedAt.get(blockId);
  return at !== undefined && at >= readAt;
}

/** The top-level block under a posAtCoords result, by id, and where it starts; null between blocks or without an id. */
export function topBlockAt(doc: PMNode, at: { pos: number; inside: number } | null): { blockId: string; before: number } | null {
  if (!at) return null;
  if (at.inside >= 0) {
    const found = topBlockStartingAt(doc, at.inside) ?? topBlockContaining(doc, at.inside);
    if (found) return found;
  }
  return topBlockContaining(doc, at.pos);
}

/** The top-level block a selection starts in, by id; null when it has none. */
export function selectionBlockId(doc: PMNode, from: number): string | null {
  return topBlockContaining(doc, from)?.blockId ?? topBlockStartingAt(doc, from)?.blockId ?? null;
}

/** A new thread's draft for `range` in `state` (read just now), or null when the range isn't a commentable selection. */
export function commentDraftAt(ydoc: Y.Doc, state: EditorState, range: { from: number; to: number } | null): TextCommentDraft | null {
  if (!range) return null;
  const size = state.doc.content.size;
  const from = Math.min(range.from, range.to);
  const to = Math.max(range.from, range.to);
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to > size || from === to) return null;
  try {
    if (!state.doc.textBetween(from, to, ' ').trim()) return null;
    const blockId = selectionBlockId(state.doc, from);
    if (!blockId) return null;
    return { block_id: blockId, anchor: encodeAnchor(ydoc, from, to, state) };
  } catch {
    return null;
  }
}

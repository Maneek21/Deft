// Where a comment sits in a document (S6): a text range kept as two Yjs
// relative positions, so it follows the text through everyone's edits, plus
// the text quoted when the comment was made. The positions are base64 of
// Y.encodeRelativePosition and are stored as the comment's `anchor`
// ({ from, to, quote }, S1's commentAnchorSchema).

import type * as Y from 'yjs';
import type { EditorState } from '@tiptap/pm/state';

/** A selection's anchor: its two ends as base64 relative positions, and the text between them. */
export function encodeAnchor(ydoc: Y.Doc, from: number, to: number, state: EditorState): { from: string; to: string; quote: string } {
  void ydoc; void from; void to; void state;
  throw new Error('not implemented');
}

/** Where an anchor is in the document now, or null when its text is gone (or the anchor can't be read). */
export function resolveAnchor(ydoc: Y.Doc, anchor: { from: string; to: string }, state: EditorState): { from: number; to: number } | null {
  void ydoc; void anchor; void state;
  throw new Error('not implemented');
}

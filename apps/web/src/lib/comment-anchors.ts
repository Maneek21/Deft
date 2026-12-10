// Where a comment sits in a document (S6): a text range kept as two Yjs
// relative positions, so it follows the text through everyone's edits, plus
// the text quoted when the comment was made. The positions are base64 of
// Y.encodeRelativePosition and are stored as the comment's `anchor`
// ({ from, to, quote }, S1's commentAnchorSchema).
//
// Positions map through the live editor's Yjs binding (ySyncPlugin's
// mapping from Yjs types to editor nodes). A state without one (no editor
// view yet) maps through a mapping built from the fragment as it is now.

import * as Y from 'yjs';
import type { EditorState } from '@tiptap/pm/state';
import {
  absolutePositionToRelativePosition, initProseMirrorDoc, relativePositionToAbsolutePosition, ySyncPluginKey, type ProsemirrorMapping,
} from '@tiptap/y-tiptap';

/** The fragment the editor binds and the API stores (@deft/doc-schema's DOCUMENT_FRAGMENT). */
const FRAGMENT = 'default';

/** The longest quote kept (S1's commentAnchorSchema allows 2,000 characters). */
const MAX_QUOTE = 2000;

function mappingFor(fragment: Y.XmlFragment, state: EditorState): ProsemirrorMapping {
  return ySyncPluginKey.getState(state)?.binding.mapping ?? initProseMirrorDoc(fragment, state.schema).mapping;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** A selection's anchor: its two ends as base64 relative positions, and the text between them. */
export function encodeAnchor(ydoc: Y.Doc, from: number, to: number, state: EditorState): { from: string; to: string; quote: string } {
  const fragment = ydoc.getXmlFragment(FRAGMENT);
  const mapping = mappingFor(fragment, state);
  const start = Math.min(from, to);
  const end = Math.max(from, to);
  const encode = (pos: number) => toBase64(Y.encodeRelativePosition(absolutePositionToRelativePosition(pos, fragment, mapping)));
  return { from: encode(start), to: encode(end), quote: state.doc.textBetween(start, end, ' ').slice(0, MAX_QUOTE) };
}

/** Where an anchor is in the document now, or null when its text is gone (or the anchor can't be read). */
export function resolveAnchor(ydoc: Y.Doc, anchor: { from: string; to: string }, state: EditorState): { from: number; to: number } | null {
  const fragment = ydoc.getXmlFragment(FRAGMENT);
  try {
    const mapping = mappingFor(fragment, state);
    const resolve = (encoded: string) => relativePositionToAbsolutePosition(ydoc, fragment, Y.decodeRelativePosition(fromBase64(encoded)), mapping);
    const from = resolve(anchor.from);
    const to = resolve(anchor.to);
    const size = state.doc.content.size;
    if (from === null || to === null || from >= to || from < 0 || to > size) return null;
    return { from, to };
  } catch {
    return null;
  }
}

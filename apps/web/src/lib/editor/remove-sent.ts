import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Selection, type EditorState, type Transaction } from '@tiptap/pm/state';

/**
 * What was sent from a box that stays open for typing meanwhile. Make it when sending, and let it `see` every change of
 * the box from then on: the text alone cannot tell words added after "No" from "Nothing" typed over it.
 */
export class SentText {
  private readonly sent: ProseMirrorNode;
  private readonly end: number;
  private cursor: number;
  private touched = false;

  constructor(state: EditorState) {
    this.sent = state.doc;
    this.end = Selection.atEnd(state.doc).to;
    this.cursor = state.selection.from;
  }

  /**
   * A change that starts before the end of what was sent touches it. The others come after it, so its end never moves.
   * The cursor counts too: an "o" typed before the last letter of "No" is reported as one added at the end.
   */
  see(...changes: readonly Transaction[]) {
    for (const change of changes) {
      if (change.docChanged && this.cursor < this.end) this.touched = true;
      for (const map of change.mapping.maps) map.forEach((start) => { if (start < this.end) this.touched = true; });
      this.cursor = change.selection.from;
    }
  }

  /**
   * Takes out what was sent; what was added after it stays. Once the sent text itself was touched, all of the box stays:
   * a word too many is better than a word lost.
   */
  remove(tr: Transaction): Transaction {
    const differs = tr.doc.content.findDiffStart(this.sent.content);
    // Bold and other marks move nothing, so they only show here.
    if (this.touched || (differs !== null && differs < this.end)) return tr;
    if (differs === null) return tr.delete(0, tr.doc.content.size);
    const at = tr.doc.resolve(differs);
    // Typed on in the last line.
    if (at.parent.isTextblock) return tr.delete(Selection.atStart(this.sent).from, differs);
    // On a new line or a new item of a list: what stands before it goes whole.
    tr.delete(at.start(), differs);
    return at.depth > 0 ? tr.delete(0, at.before(1)) : tr;
  }
}

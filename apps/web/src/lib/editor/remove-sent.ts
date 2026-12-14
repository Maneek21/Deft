import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Selection, type Transaction } from '@tiptap/pm/state';

/**
 * What was sent from a box that stays open for typing meanwhile. Make it when sending, and let it `see` every change of
 * the box from then on: the text alone cannot tell words added after "No" from "Nothing" typed over it.
 */
export class SentText {
  private readonly end: number;
  private touched = false;

  constructor(private readonly sent: ProseMirrorNode) {
    this.end = Selection.atEnd(sent).to;
  }

  /** A change that starts before the end of what was sent touches it. The others come after it, so its end never moves. */
  see(...changes: readonly Transaction[]) {
    for (const change of changes) for (const map of change.mapping.maps) map.forEach((start) => { if (start < this.end) this.touched = true; });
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

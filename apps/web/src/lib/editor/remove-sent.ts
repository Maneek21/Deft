import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Selection, type Transaction } from '@tiptap/pm/state';

/**
 * Takes what was sent out of a box that stayed open for typing meanwhile. What was added after it stays. Where the sent
 * text itself was changed, all of it stays: a word too many is better than a word lost.
 */
export function removeSent(tr: Transaction, sent: ProseMirrorNode): Transaction {
  const differs = tr.doc.content.findDiffStart(sent.content);
  if (differs === null) return tr.delete(0, tr.doc.content.size);
  if (differs < Selection.atEnd(sent).from) return tr;
  // Typed on in the last line, or on a new one.
  return tr.delete(tr.doc.resolve(differs).depth === 0 ? 0 : Selection.atStart(sent).from, differs);
}

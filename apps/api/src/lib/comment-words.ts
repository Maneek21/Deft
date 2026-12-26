// Whether the words a comment is on are still in the document. The web editor
// keeps them as two Yjs relative positions and the text between
// (apps/web/src/lib/comment-anchors.ts). When the words are deleted the two
// positions meet. They also meet when the words were written again in the same
// place (a restored version, an agent's edit of the paragraph), so the quoted
// text is looked for there before the words count as gone.
import * as Y from 'yjs';
import type { DocumentCommentAnchor } from '@deft/db/documents';
import { DOCUMENT_FRAGMENT } from '@deft/doc-schema';
import { readCurrentDocument, readFromLiveDocument } from '../collab/server.js';

type Thread = { id: string; block_id: string | null; anchor: DocumentCommentAnchor | null };

const plainText = (text: Y.XmlText): string => (text.toDelta() as Array<{ insert: unknown }>)
  .map((part) => (typeof part.insert === 'string' ? part.insert : '\ufffc')).join('');

const textIn = (node: Y.XmlFragment | Y.XmlElement): string => node.toArray()
  .map((child) => (child instanceof Y.XmlText ? plainText(child) : child instanceof Y.XmlElement ? ` ${textIn(child)}` : '')).join('');

function wordsAreGone(doc: Y.Doc, thread: Thread): boolean {
  const { anchor } = thread;
  if (!anchor || 'kind' in anchor || !anchor.from || !anchor.to || !anchor.quote?.trim()) return false;
  const place = (encoded: string) => Y.createAbsolutePositionFromRelativePosition(
    Y.decodeRelativePosition(new Uint8Array(Buffer.from(encoded, 'base64'))), doc);
  let from: Y.AbsolutePosition | null;
  let to: Y.AbsolutePosition | null;
  try {
    [from, to] = [place(anchor.from), place(anchor.to)];
  } catch {
    return false;
  }
  // Ends in two different lines: some of the words may be left, and nobody is told otherwise.
  if (!from || !to || from.type !== to.type) return false;
  const line = from.type as Y.AbstractType<unknown>;
  if (line._item?.deleted) {
    const block = doc.getXmlFragment(DOCUMENT_FRAGMENT).toArray()
      .find((node): node is Y.XmlElement => node instanceof Y.XmlElement && node.getAttribute('id') === thread.block_id);
    return !!block && !textIn(block).includes(anchor.quote);
  }
  if (!(line instanceof Y.XmlText) || from.index < to.index) return false;
  const near = plainText(line).slice(Math.max(0, from.index - anchor.quote.length), from.index + anchor.quote.length);
  return !near.includes(anchor.quote);
}

/** The ids of the `threads` whose words were deleted, in the document as it is now. */
export async function threadsWithoutTheirWords(orgId: string, documentId: string, threads: readonly Thread[]): Promise<Set<string>> {
  const onWords = threads.filter(({ anchor }) => anchor && 'from' in anchor && anchor.from);
  const find = (doc: Y.Doc) => new Set(onWords.filter((thread) => wordsAreGone(doc, thread)).map((thread) => thread.id));
  if (onWords.length === 0) return new Set();
  const live = readFromLiveDocument(documentId, orgId, ({ document }) => find(document));
  if (live) return live;
  const stored = await readCurrentDocument(documentId, orgId);
  if (!stored) return new Set();
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, stored);
    return find(doc);
  } catch {
    return new Set();
  } finally {
    doc.destroy();
  }
}

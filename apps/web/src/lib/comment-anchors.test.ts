import assert from 'node:assert/strict';
import test from 'node:test';
import * as Y from 'yjs';
import { EditorState } from '@tiptap/pm/state';
import { initProseMirrorDoc, prosemirrorJSONToYDoc } from '@tiptap/y-tiptap';
import { DOCUMENT_FRAGMENT, getDocumentSchema } from '@deft/doc-schema';
import { encodeAnchor, resolveAnchor } from './comment-anchors';

// A comment's anchor (S6): two Yjs relative positions, base64, so the range
// follows its text through other people's edits.

const paragraph = (id: string, text: string) => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] });

function ydocOf(...blocks: unknown[]): Y.Doc {
  return prosemirrorJSONToYDoc(getDocumentSchema(), { type: 'doc', content: blocks }, DOCUMENT_FRAGMENT);
}

/** The editor state for the Yjs document as it is now (what the live editor shows). */
function stateOf(ydoc: Y.Doc): EditorState {
  const { doc } = initProseMirrorDoc(ydoc.getXmlFragment(DOCUMENT_FRAGMENT), getDocumentSchema());
  return EditorState.create({ schema: getDocumentSchema(), doc });
}

/** Where `text` starts and ends in the state's document (its only occurrence). */
function rangeOfText(state: EditorState, text: string): { from: number; to: number } {
  const found: Array<{ from: number; to: number }> = [];
  state.doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return;
    const at = node.text.indexOf(text);
    if (at >= 0) found.push({ from: pos + at, to: pos + at + text.length });
  });
  assert.equal(found.length, 1, text);
  return found[0]!;
}

/** Another person's copy of the document: edits there reach `ydoc` only when synced. */
function peerOf(ydoc: Y.Doc): Y.Doc {
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(ydoc));
  return peer;
}

const sync = (from: Y.Doc, to: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));

function insertParagraphAtTop(ydoc: Y.Doc, id: string, text: string) {
  const block = new Y.XmlElement('paragraph');
  block.setAttribute('id', id);
  block.insert(0, [new Y.XmlText(text)]);
  ydoc.getXmlFragment(DOCUMENT_FRAGMENT).insert(0, [block]);
}

test('an anchor encoded before a concurrent insert above it still resolves to the same text', () => {
  const mine = ydocOf(paragraph('a', 'First block'), paragraph('b', 'The quoted words sit here'));
  const theirs = peerOf(mine);
  const before = stateOf(mine);
  const range = rangeOfText(before, 'quoted words');
  const anchor = encodeAnchor(mine, range.from, range.to, before);
  assert.equal(anchor.quote, 'quoted words');
  assert.equal(typeof anchor.from, 'string');
  assert.equal(typeof anchor.to, 'string');

  // Someone else adds a block above it, and types in the first block, at the same time.
  insertParagraphAtTop(theirs, 'z', 'A new block from someone else');
  (theirs.getXmlFragment(DOCUMENT_FRAGMENT).get(1) as Y.XmlElement).toArray().forEach((child) => {
    if (child instanceof Y.XmlText) child.insert(0, 'Edited: ');
  });
  sync(theirs, mine);

  const after = stateOf(mine);
  const resolved = resolveAnchor(mine, anchor, after);
  assert.ok(resolved, 'the anchor resolves');
  assert.ok(resolved.from > range.from, 'the range moved down with the insert');
  assert.equal(after.doc.textBetween(resolved.from, resolved.to), 'quoted words');
});

test('an anchor resolves where it was encoded when nothing changed', () => {
  const ydoc = ydocOf(paragraph('a', 'Only this block'));
  const state = stateOf(ydoc);
  const range = rangeOfText(state, 'this');
  assert.deepEqual(resolveAnchor(ydoc, encodeAnchor(ydoc, range.from, range.to, state), state), range);
});

test('an anchor whose block was removed resolves to null', () => {
  const mine = ydocOf(paragraph('a', 'Keep this'), paragraph('b', 'Remove this one'));
  const state = stateOf(mine);
  const range = rangeOfText(state, 'this one');
  const anchor = encodeAnchor(mine, range.from, range.to, state);
  const theirs = peerOf(mine);
  theirs.getXmlFragment(DOCUMENT_FRAGMENT).delete(1, 1);
  sync(theirs, mine);
  assert.equal(resolveAnchor(mine, anchor, stateOf(mine)), null);
});

test('an anchor that is not base64 of a relative position resolves to null', () => {
  const ydoc = ydocOf(paragraph('a', 'Text'));
  assert.equal(resolveAnchor(ydoc, { from: 'not an anchor', to: '%%%' }, stateOf(ydoc)), null);
});

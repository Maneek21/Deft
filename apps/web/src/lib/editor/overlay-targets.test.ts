import assert from 'node:assert/strict';
import test from 'node:test';
import * as Y from 'yjs';
import { EditorState } from '@tiptap/pm/state';
import { initProseMirrorDoc, prosemirrorJSONToYDoc } from '@tiptap/y-tiptap';
import { DOCUMENT_FRAGMENT, getDocumentSchema } from '@deft/doc-schema';
import { resolveAnchor } from '@/lib/comment-anchors';
import { authorshipStale, changedTopBlockIds, commentDraftAt, topBlockAt, topBlocksById } from './overlay-targets';

// What the editor's overlays point at (S6 fix round 1): the block under the pointer for the authorship hover, and a
// new thread's draft for the selection at the moment Comment is pressed.

const paragraph = (id: string, text: string) => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] });
const heading = (id: string, text: string) => ({ type: 'heading', attrs: { id, level: 2 }, content: [{ type: 'text', text }] });

function ydocOf(...blocks: unknown[]): Y.Doc {
  return prosemirrorJSONToYDoc(getDocumentSchema(), { type: 'doc', content: blocks }, DOCUMENT_FRAGMENT);
}

function stateOf(ydoc: Y.Doc): EditorState {
  const { doc } = initProseMirrorDoc(ydoc.getXmlFragment(DOCUMENT_FRAGMENT), getDocumentSchema());
  return EditorState.create({ schema: getDocumentSchema(), doc });
}

function rangeOfText(state: EditorState, text: string): { from: number; to: number } {
  const found: Array<{ from: number; to: number }> = [];
  state.doc.descendants((node, pos) => {
    const at = node.isText && node.text ? node.text.indexOf(text) : -1;
    if (at >= 0) found.push({ from: pos + at, to: pos + at + text.length });
  });
  assert.equal(found.length, 1, text);
  return found[0]!;
}

/** Where each top-level block starts. */
function starts(state: EditorState): number[] {
  const out: number[] = [];
  state.doc.forEach((_node, offset) => out.push(offset));
  return out;
}

test('hovering the text of an ordinary paragraph finds that paragraph, as posAtCoords reports it', () => {
  const state = stateOf(ydocOf(heading('h', 'Title'), paragraph('a', 'First paragraph'), paragraph('b', 'Second paragraph')));
  const [h, a, b] = starts(state);
  // posAtCoords over a top-level paragraph's text: `pos` in the text, `inside` the position before the paragraph,
  // which is at depth 0 (the review's finding: resolving `inside` alone found no block).
  assert.equal(state.doc.resolve(b!).depth, 0);
  const inSecond = rangeOfText(state, 'Second').from + 2;
  assert.deepEqual(topBlockAt(state.doc, { pos: inSecond, inside: b! }), { blockId: 'b', before: b });
  assert.deepEqual(topBlockAt(state.doc, { pos: rangeOfText(state, 'First').from, inside: a! }), { blockId: 'a', before: a });
  assert.deepEqual(topBlockAt(state.doc, { pos: rangeOfText(state, 'Title').from + 1, inside: h! }), { blockId: 'h', before: h });
  // Without `inside` (the pointer beside the text), `pos` still finds the block.
  assert.deepEqual(topBlockAt(state.doc, { pos: inSecond, inside: -1 }), { blockId: 'b', before: b });
  // Between blocks, or off the document: nothing.
  assert.equal(topBlockAt(state.doc, { pos: b!, inside: -1 }), null);
  assert.equal(topBlockAt(state.doc, null), null);
});

test('Comment after the selection was invalidated by someone else makes no draft and throws nothing', () => {
  const mine = ydocOf(paragraph('a', 'Keep this'), paragraph('b', 'The selected words go away'));
  const before = stateOf(mine);
  const selected = rangeOfText(before, 'selected words');
  // A selection that reads now gives a draft on its own block, anchored to its own text.
  const draft = commentDraftAt(mine, before, selected);
  assert.ok(draft);
  assert.equal(draft.block_id, 'b');
  assert.equal(draft.anchor.quote, 'selected words');

  // Someone else removes the block the selection was in.
  const theirs = new Y.Doc();
  Y.applyUpdate(theirs, Y.encodeStateAsUpdate(mine));
  theirs.getXmlFragment(DOCUMENT_FRAGMENT).delete(1, 1);
  Y.applyUpdate(mine, Y.encodeStateAsUpdate(theirs, Y.encodeStateVector(mine)));
  const after = stateOf(mine);
  assert.ok(selected.to > after.doc.content.size, 'the old range now points outside the document');

  // The selection no longer reads (null), or the old range is offered: no draft, no exception.
  assert.doesNotThrow(() => commentDraftAt(mine, after, null));
  assert.equal(commentDraftAt(mine, after, null), null);
  assert.doesNotThrow(() => commentDraftAt(mine, after, selected));
  assert.equal(commentDraftAt(mine, after, selected), null);
  // An empty selection, or one starting before the document, gives none either.
  assert.equal(commentDraftAt(mine, after, { from: 1, to: 1 }), null);
  assert.equal(commentDraftAt(mine, after, { from: -3, to: 2 }), null);

  // A fresh selection on what is there now is anchored to that text.
  const fresh = rangeOfText(after, 'Keep');
  const again = commentDraftAt(mine, after, fresh);
  assert.ok(again);
  assert.equal(again.block_id, 'a');
  const resolved = resolveAnchor(mine, again.anchor, after);
  assert.ok(resolved);
  assert.equal(after.doc.textBetween(resolved.from, resolved.to), 'Keep');
});

test('VID-Q2: the blocks a change touched, and whether the authors shown were asked for before it', () => {
  const ydoc = ydocOf(paragraph('a', 'Alpha'), paragraph('b', 'Bravo'));
  const before = stateOf(ydoc);
  assert.deepEqual([...topBlocksById(before.doc).keys()], ['a', 'b']);
  assert.deepEqual(changedTopBlockIds(before.doc, stateOf(ydoc).doc), [], 'the same content, even as new nodes');

  const run = ydoc.getXmlFragment(DOCUMENT_FRAGMENT).toArray()[1] as Y.XmlElement;
  (run.get(0) as Y.XmlText).insert(5, ' and more');
  assert.deepEqual(changedTopBlockIds(before.doc, stateOf(ydoc).doc), ['b'], 'a collaborator changed b');
  const grown = stateOf(ydocOf(paragraph('a', 'Alpha'), paragraph('b', 'Bravo'), paragraph('c', 'New')));
  assert.deepEqual(changedTopBlockIds(before.doc, grown.doc), ['c'], 'a block new since');

  // The authors were asked for at 1000: a change at 900 is in them, one at 1000 or later may not be.
  const changedAt = new Map([['a', 900], ['b', 1000], ['c', 1500]]);
  assert.equal(authorshipStale(changedAt, 'a', 1000), false);
  assert.equal(authorshipStale(changedAt, 'b', 1000), true, 'a change made as the read started');
  assert.equal(authorshipStale(changedAt, 'c', 1000), true, 'a change made while the read was in flight');
  assert.equal(authorshipStale(changedAt, 'z', 1000), false, 'a block nobody changed here');
});

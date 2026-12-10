import assert from 'node:assert/strict';
import test from 'node:test';
import { EditorState } from '@tiptap/pm/state';
import { initProseMirrorDoc, prosemirrorJSONToYDoc } from '@tiptap/y-tiptap';
import { DOCUMENT_FRAGMENT, getDocumentSchema } from '@deft/doc-schema';
import { encodeAnchor } from '@/lib/comment-anchors';
import { commentHighlightsKey, commentHighlightsPlugin } from './comment-highlights';

// Open comments drawn in the document (S6): decorations from each thread's anchor, never a change to the document.

const paragraph = (id: string, text: string) => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] });

function setup() {
  const ydoc = prosemirrorJSONToYDoc(getDocumentSchema(), { type: 'doc', content: [paragraph('a', 'Alpha words'), paragraph('b', 'Bravo words')] }, DOCUMENT_FRAGMENT);
  const { doc } = initProseMirrorDoc(ydoc.getXmlFragment(DOCUMENT_FRAGMENT), getDocumentSchema());
  const opened: string[] = [];
  const state = EditorState.create({ schema: getDocumentSchema(), doc, plugins: [commentHighlightsPlugin(ydoc, (id) => opened.push(id))] });
  return { ydoc, state, opened };
}

function textRange(state: EditorState, text: string) {
  let found: { from: number; to: number } | null = null;
  state.doc.descendants((node, pos) => {
    const at = node.isText ? node.text!.indexOf(text) : -1;
    if (at >= 0) found = { from: pos + at, to: pos + at + text.length };
  });
  assert.ok(found, text);
  return found as { from: number; to: number };
}

const drawn = (state: EditorState) => (commentHighlightsKey.getState(state)?.decorations.find() ?? [])
  .map((decoration) => ({ id: (decoration.spec as { commentId: string }).commentId, text: state.doc.textBetween(decoration.from, decoration.to) }));

test('an open thread is drawn over the text it is on, and follows a local edit before it', () => {
  const { ydoc, state } = setup();
  const range = textRange(state, 'Bravo');
  const anchor = encodeAnchor(ydoc, range.from, range.to, state);
  const set = state.apply(state.tr.setMeta(commentHighlightsKey, { highlights: [{ id: 'c1', from: anchor.from, to: anchor.to }], active: null }));
  assert.equal(set.doc.eq(state.doc), true, 'the document is unchanged');
  assert.deepEqual(drawn(set), [{ id: 'c1', text: 'Bravo' }]);
  const edited = set.apply(set.tr.insertText('New ', 1));
  assert.deepEqual(drawn(edited), [{ id: 'c1', text: 'Bravo' }]);
});

test('a thread whose text is gone is not drawn', () => {
  const { ydoc, state } = setup();
  const range = textRange(state, 'Alpha');
  const anchor = encodeAnchor(ydoc, range.from, range.to, state);
  ydoc.getXmlFragment(DOCUMENT_FRAGMENT).delete(0, 1);
  const { doc } = initProseMirrorDoc(ydoc.getXmlFragment(DOCUMENT_FRAGMENT), getDocumentSchema());
  const now = EditorState.create({ schema: getDocumentSchema(), doc, plugins: state.plugins });
  const set = now.apply(now.tr.setMeta(commentHighlightsKey, { highlights: [{ id: 'gone', from: anchor.from, to: anchor.to }], active: null }));
  assert.deepEqual(drawn(set), []);
});

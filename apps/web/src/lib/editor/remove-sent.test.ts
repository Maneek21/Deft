import assert from 'node:assert/strict';
import test from 'node:test';
import { Schema, type Node } from '@tiptap/pm/model';
import { EditorState, TextSelection, type Transaction } from '@tiptap/pm/state';
import { SentText } from './remove-sent';

const schema = new Schema({
  nodes: { doc: { content: 'block+' }, paragraph: { group: 'block', content: 'text*' }, list: { group: 'block', content: 'item+' }, item: { content: 'paragraph block*' }, text: {} },
  marks: { bold: {} },
});
const line = (text: string) => schema.node('paragraph', null, text ? [schema.text(text)] : []);
const list = (...items: string[]) => schema.node('list', null, items.map((text) => schema.node('item', null, [line(text)])));
const ends = (doc: Node) => TextSelection.atEnd(doc).from;
/** Sends `blocks`, makes each change in turn while they are on their way, and says what the box holds once they arrived. */
const left = (blocks: Node[], ...changes: Array<(tr: Transaction) => Transaction>) => {
  const doc = schema.node('doc', null, blocks);
  let state = EditorState.create({ doc, selection: TextSelection.atEnd(doc) });
  const sent = new SentText(state);
  for (const change of changes) { const tr = change(state.tr); sent.see(tr); state = state.apply(tr); }
  const { doc: after } = sent.remove(state.tr);
  after.check();
  return after.textBetween(0, after.content.size, '|');
};
const typeOver = (text: string) => (tr: Transaction) => tr.insertText(text, 1, ends(tr.doc));
const typeOn = (text: string) => (tr: Transaction) => tr.insertText(text, ends(tr.doc));
const enter = (depth = 1) => (tr: Transaction) => tr.split(ends(tr.doc), depth);

test('the sent words go, and what was added after them stays', () => {
  assert.equal(left([line('No')]), '');
  assert.equal(left([line('one'), line('two')]), '');
  assert.equal(left([line('No')], typeOn(' more'), typeOn(' words')), ' more words');
  assert.equal(left([line('one'), line('two')], typeOn(' more')), ' more');
  assert.equal(left([line('No')], enter(), typeOn('Next')), 'Next');
  assert.equal(left([line('No')], typeOn(' mo'), (tr) => tr.delete(ends(tr.doc) - 3, ends(tr.doc)), typeOn('!')), '!');
  assert.equal(left([line('Bring'), list('tea')], enter(2), typeOn('milk')), 'milk');
});

test('once the sent words were touched, all of the box stays', () => {
  assert.equal(left([line('No')], typeOver('Yes')), 'Yes');
  assert.equal(left([line('No')], typeOver('Nothing is ready')), 'Nothing is ready');
  // Typed over letter by letter, and as a browser may report it: only the letters that differ.
  assert.equal(left([line('No')], typeOver('N'), typeOn('othing')), 'Nothing');
  assert.equal(left([line('No')], (tr) => tr.delete(2, 3), typeOn('othing')), 'Nothing');
  const before = (tr: Transaction) => tr.setSelection(TextSelection.create(tr.doc, 2));
  assert.equal(left([line('No')], before, typeOn('o')), 'Noo', 'an o typed before the last one, reported at the end');
  assert.equal(left([line('No')], before, (tr) => tr.setSelection(TextSelection.atEnd(tr.doc)), typeOn('!')), '!', 'only looked at');
  assert.equal(left([line('one two')], (tr) => tr.insertText('big ', 5)), 'one big two');
  assert.equal(left([line('one')], (tr) => tr.insertText('so ', 1)), 'so one');
  assert.equal(left([line('one')], (tr) => tr.delete(1, 4)), '');
  assert.equal(left([line('one')], (tr) => tr.addMark(1, 4, schema.marks.bold.create()), typeOn(' more')), 'one more');
});

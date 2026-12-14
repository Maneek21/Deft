import assert from 'node:assert/strict';
import test from 'node:test';
import { Schema } from '@tiptap/pm/model';
import { EditorState } from '@tiptap/pm/state';
import { removeSent } from './remove-sent';

const schema = new Schema({ nodes: { doc: { content: 'block+' }, paragraph: { group: 'block', content: 'text*' }, text: {} } });
const doc = (...lines: string[]) => schema.node('doc', null, lines.map((line) => schema.node('paragraph', null, line ? [schema.text(line)] : [])));
/** The lines that are left in the box. */
const left = (sent: string[], now: string[]) => {
  const { doc: after } = removeSent(EditorState.create({ doc: doc(...now) }).tr, doc(...sent));
  after.check();
  return after.content.content.map((line) => line.textContent);
};

test('the sent words go, and what was typed after them stays', () => {
  assert.deepEqual(left(['one'], ['one']), ['']);
  assert.deepEqual(left(['one', 'two'], ['one', 'two']), ['']);
  assert.deepEqual(left(['one'], ['one more']), [' more']);
  assert.deepEqual(left(['one', 'two'], ['one', 'two more']), [' more']);
  assert.deepEqual(left(['one'], ['one', 'next']), ['next']);
});

test('where the sent words were changed nothing is taken', () => {
  assert.deepEqual(left(['one two'], ['one big two']), ['one big two']);
  assert.deepEqual(left(['one'], ['so one']), ['so one']);
  assert.deepEqual(left(['one'], ['']), ['']);
  assert.deepEqual(left(['one'], ['other']), ['other']);
});

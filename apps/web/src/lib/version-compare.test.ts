import assert from 'node:assert/strict';
import test from 'node:test';
import type { JSONContent } from '@tiptap/core';
import { compareVersions } from './version-compare';

// History's "Changes" (DOCS-UI U13, design 3.6): a version against the document as it is now, top-level block by
// block id. Changed, new and removed blocks, in the current order, a removed block at its old place.

const p = (id: string | null, text: string): JSONContent => ({
  type: 'paragraph', attrs: id === null ? {} : { id }, content: [{ type: 'text', text }],
});
const doc = (...blocks: JSONContent[]): JSONContent => ({ type: 'doc', content: blocks });

test('equal documents have no changes, whatever the attribute key order', () => {
  const a = doc(p('a', 'One'), p('b', 'Two'));
  const b = doc({ attrs: { id: 'a' }, content: [{ text: 'One', type: 'text' }], type: 'paragraph' }, p('b', 'Two'));
  assert.deepEqual(compareVersions(a, b), []);
  assert.deepEqual(compareVersions(null, null), []);
});

test('a changed paragraph gives its before and after', () => {
  const rows = compareVersions(doc(p('a', 'One'), p('b', 'Two')), doc(p('a', 'One'), p('b', 'Two, edited')));
  assert.deepEqual(rows.map((row) => row.block_id), ['b']);
  assert.equal(rows[0]!.before?.content?.[0]?.text, 'Two');
  assert.equal(rows[0]!.after?.content?.[0]?.text, 'Two, edited');
});

test('a new block has no before, in the current order', () => {
  const rows = compareVersions(doc(p('a', 'One'), p('c', 'Three')), doc(p('a', 'One'), p('b', 'New'), p('c', 'Three, edited')));
  assert.deepEqual(rows.map((row) => [row.block_id, row.before === null, row.after === null]), [['b', true, false], ['c', false, false]]);
});

test('a removed block has no after and sits at its old place', () => {
  const version = doc(p('x', 'Gone first'), p('a', 'One'), p('b', 'Gone'), p('c', 'Three'), p('d', 'Gone too'));
  const current = doc(p('a', 'One'), p('n', 'New'), p('c', 'Three, edited'));
  const rows = compareVersions(version, current);
  assert.deepEqual(rows.map((row) => row.block_id), ['x', 'b', 'n', 'c', 'd']);
  assert.equal(rows.find((row) => row.block_id === 'b')!.after, null);
  assert.equal(rows.find((row) => row.block_id === 'b')!.before?.content?.[0]?.text, 'Gone');
  // Everything removed from an emptied document, in its old order.
  assert.deepEqual(compareVersions(version, doc()).map((row) => row.block_id), ['x', 'a', 'b', 'c', 'd']);
  assert.deepEqual(compareVersions(null, doc(p('a', 'One'))).map((row) => [row.block_id, row.before]), [['a', null]]);
});

test('blocks without ids are ignored', () => {
  const rows = compareVersions(doc(p(null, 'Old, no id'), p('a', 'One')), doc(p(null, 'New, no id'), p('a', 'One'), { type: 'horizontalRule' }));
  assert.deepEqual(rows, []);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import type { JSONContent } from '@tiptap/core';
import { compareVersions, documentFingerprint, sameDocument } from './version-compare';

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

// Polish2 r1 (review I3) and r2 (review N1): History's "Same as current" is ordered, full-content equality. Only the
// block-identity ids (`attrs.id` on @deft/doc-schema's BLOCK_ID_TYPES, at any depth) are left out; every other id is
// content, so a native mention pointing at another document, person or task differs (as blockHash rules).
const mention = (kind: string, id: string): JSONContent => ({ type: 'nativeMention', attrs: { kind, id } });
const withMention = (blockId: string, kind: string, target: string): JSONContent => ({
  type: 'paragraph', attrs: { id: blockId }, content: [{ type: 'text', text: 'See ' }, mention(kind, target)],
});

test('polish2 r2 (N1): sameDocument keeps reference ids and ignores only block ids', () => {
  // A mention's target changed: not the same, whatever the block ids.
  assert.equal(sameDocument(doc(withMention('a', 'document', 'doc-one')), doc(withMention('a', 'document', 'doc-two'))), false);
  assert.equal(sameDocument(doc(withMention('a', 'person', 'u-ana')), doc(withMention('a', 'person', 'u-ben'))), false);
  // Its kind changed: not the same.
  assert.equal(sameDocument(doc(withMention('a', 'task', 't-1')), doc(withMention('a', 'document', 't-1'))), false);
  // Only a block id changed, the content identical (mentions included): the same.
  assert.equal(sameDocument(doc(withMention('a', 'document', 'doc-one')), doc(withMention('z', 'document', 'doc-one'))), true);
  assert.equal(sameDocument(doc(p('a', 'One'), p('b', 'Two')), doc(p('x', 'One'), p('y', 'Two'))), true);
  // A nested block's id (a paragraph inside a list item) is block identity too.
  const list = (inner: string) => doc({ type: 'bulletList', attrs: { id: 'l' }, content: [{ type: 'listItem', content: [p(inner, 'Item')] }] });
  assert.equal(sameDocument(list('i1'), list('i2')), true);
  // Order and blocks without ids still count (review I3).
  assert.equal(sameDocument(doc(p('a', 'One'), p('b', 'Two')), doc(p('b', 'Two'), p('a', 'One'))), false);
  assert.equal(sameDocument(doc(p('a', 'One')), doc(p('a', 'One'), p(null, 'Extra'))), false);
  // Sparse and complete JSON for the same content: the same.
  assert.equal(sameDocument(doc({ type: 'paragraph', attrs: { id: 'a', textAlign: null }, content: [{ type: 'text', text: 'One', marks: [] }] }), doc(p('a', 'One'))), true);
  assert.equal(sameDocument(null, doc()), true);
});
// Polish3 fix round 1 (review I2): History rows compare cached fingerprints; equal fingerprints exactly when sameDocument.
test('polish3 r1 (I2): documentFingerprint agrees with sameDocument, and is cached per content object', () => {
  const para = (id: string | undefined, text: string, extra: Record<string, unknown> = {}): JSONContent =>
    ({ type: 'paragraph', attrs: { ...(id ? { id } : {}), ...extra }, content: [{ type: 'text', text }] });
  const doc = (...blocks: JSONContent[]): JSONContent => ({ type: 'doc', content: blocks });
  const pairs: Array<[JSONContent | null, JSONContent | null]> = [
    [doc(para('a', 'One'), para('b', 'Two')), doc(para('x', 'One'), para('y', 'Two'))],
    [doc(para('a', 'One'), para('b', 'Two')), doc(para('b', 'Two'), para('a', 'One'))],
    [doc(para('a', 'One', { align: null })), doc(para('a', 'One'))],
    [doc(para('a', 'One')), doc(para('a', 'One'), para(undefined, 'Extra'))],
    [{ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'k', marks: [] }], attrs: { b: 1, a: 2 } }] },
      { type: 'doc', content: [{ attrs: { a: 2, b: 1 }, type: 'paragraph', content: [{ text: 'k', type: 'text' }] }] }],
    [null, doc()],
  ];
  for (const [left, right] of pairs) {
    assert.equal(documentFingerprint(left) === documentFingerprint(right), sameDocument(left, right), JSON.stringify([left, right]));
  }
  const content = doc(para('a', 'One'));
  assert.equal(documentFingerprint(content), documentFingerprint(content));
});
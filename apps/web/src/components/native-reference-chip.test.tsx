// The document chip (drives S3): it links to /d/<id> and shows the title only
// after the resolver answered that the viewer can open the document. Until
// then it shows a placeholder; when they can't, "Unavailable reference".
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { nativeMentionRef } from '@deft/shared';
import { nativeChipHref, NativeReferenceChip } from './native-reference-chip';

test('a document chip links to /d/<id> only once the viewer may open it', () => {
  const ref = nativeMentionRef('document', 'doc-1');
  assert.equal(nativeChipHref('document', 'doc-1', null), null);
  assert.equal(nativeChipHref('document', 'doc-1', { ref, state: 'unavailable' }), null);
  // The link is always the document's own page, whatever the answer carried.
  assert.equal(nativeChipHref('document', 'doc-1', { ref, state: 'available', label: 'Plan', href: '/elsewhere' }), '/d/doc-1');
  const task = nativeMentionRef('task', 'task-1');
  assert.equal(nativeChipHref('task', 'task-1', { ref: task, state: 'available', label: 'T-1', href: '/tasks?task=task-1' }), '/tasks?task=task-1');
});

test('before it resolves, a document chip shows no title and no link', () => {
  const html = renderToStaticMarkup(<NativeReferenceChip kind="document" id="doc-1" />);
  assert.match(html, /@…/);
  assert.doesNotMatch(html, /href=/);
});

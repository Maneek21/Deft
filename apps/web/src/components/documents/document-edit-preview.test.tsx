import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as preview from './document-edit-preview';

// What stays of the M9 preview module after DOCS-UI U7: the neutral name an
// edit gets for anyone but its asker (rule C4), the ids-only params the card
// falls back to after a refusal (fix round 2, I1), and the BlockChange
// compatibility name. The approval card's before and after, and these
// tests' former card cases, moved to document-suggestion-card.test.tsx.

test('the neutral name and params keep only ids, never the private summary', () => {
  assert.equal(preview.NEUTRAL_DOCUMENT_EDIT, 'Document edit');
  assert.deepEqual(
    preview.neutralDocumentEditParams({ document_id: 'doc-1', suggestion_id: 'sug-1', summary: 'Tighten the retry section', blocks: ['x'], summary_bytes: 25 }),
    { document_id: 'doc-1', suggestion_id: 'sug-1', summary: 'Document edit' },
  );
  assert.deepEqual(preview.neutralDocumentEditParams({ summary: 'Private' }), { summary: 'Document edit' });
});

test('BlockChange still draws a change\'s before and after; the old approval preview is gone', () => {
  const paragraph = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
  const markup = renderToStaticMarkup(createElement(preview.BlockChange, { before: paragraph('Old'), after: paragraph('New'), conflict: false }));
  assert.match(markup, /<del[^>]*>[\s\S]*?Old[\s\S]*?<\/del>/);
  assert.match(markup, /<ins[^>]*>[\s\S]*?New[\s\S]*?<\/ins>/);
  assert.equal('DocumentEditApprovalPreview' in preview, false, 'its refusal logic lives in DocumentSuggestionCard');
});

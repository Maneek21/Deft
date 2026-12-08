import assert from 'node:assert/strict';
import test from 'node:test';
import { collectDocumentBacklinks, documentLinksTo, extractDocumentLinkIds, parseInternalDocumentHref, type DocumentBacklinkCandidate } from '../src/lib/document-links.js';

test('parseInternalDocumentHref accepts internal /d/<id> links and rejects external or deeper paths', () => {
  assert.equal(parseInternalDocumentHref('/d/doc-123'), 'doc-123');
  assert.equal(parseInternalDocumentHref('/d/doc-123?comment=abc'), 'doc-123');
  assert.equal(parseInternalDocumentHref('/d/doc-123#section'), 'doc-123');
  assert.equal(parseInternalDocumentHref('/d/doc-123/'), 'doc-123');
  assert.equal(parseInternalDocumentHref('/d/doc%20123'), 'doc 123');

  assert.equal(parseInternalDocumentHref('//evil.example/d/doc-123'), null);
  assert.equal(parseInternalDocumentHref('https://evil.example/d/doc-123'), null);
  assert.equal(parseInternalDocumentHref('/d/doc-123/extra'), null);
  assert.equal(parseInternalDocumentHref('/d/'), null);
  assert.equal(parseInternalDocumentHref('/drive/123'), null);
  assert.equal(parseInternalDocumentHref('javascript:alert(1)'), null);
  assert.equal(parseInternalDocumentHref('/d/%E0%A4%A'), null);
  assert.equal(parseInternalDocumentHref(null), null);
});

test('extractDocumentLinkIds finds link marks across nested blocks and ignores plain text or native mentions', () => {
  const tree = {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Plain text /d/plain-only should not count' },
          {
            type: 'text',
            text: 'Spec doc',
            marks: [{ type: 'link', attrs: { href: '/d/doc-a' } }],
          },
          {
            type: 'nativeMention',
            attrs: { kind: 'document', id: 'doc-native-only' },
          },
        ],
      },
      {
        type: 'bulletList',
        content: [
          {
            type: 'listItem',
            content: [
              {
                type: 'paragraph',
                content: [
                  {
                    type: 'text',
                    text: 'External',
                    marks: [{ type: 'link', attrs: { href: 'https://example.com/d/doc-ext' } }],
                  },
                  {
                    type: 'text',
                    text: 'Second doc',
                    marks: [{ type: 'link', attrs: { href: '/d/doc-b?tab=1' } }],
                  },
                  {
                    type: 'text',
                    text: 'Duplicate A',
                    marks: [{ type: 'link', attrs: { href: '/d/doc-a#top' } }],
                  },
                  {
                    type: 'text',
                    text: 'Prefix collision',
                    marks: [{ type: 'link', attrs: { href: '/d/doc-a2' } }],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  };

  assert.deepEqual(extractDocumentLinkIds(tree), ['doc-a', 'doc-b', 'doc-a2']);
  assert.equal(documentLinksTo(tree, 'doc-a'), true);
  assert.equal(documentLinksTo(tree, 'doc-b'), true);
  assert.equal(documentLinksTo(tree, 'doc-a2'), true);
  assert.equal(documentLinksTo(tree, 'plain-only'), false);
  assert.equal(documentLinksTo(tree, 'doc-native-only'), false);
  assert.equal(documentLinksTo(tree, 'doc-ext'), false);
  assert.equal(documentLinksTo(tree, 'doc-'), false);
  assert.equal(documentLinksTo(null, 'doc-a'), false);
});

test('collectDocumentBacklinks pages past false-positive substring matches to find older genuine backlinks', async () => {
  const target = 'doc-target';
  const rows: DocumentBacklinkCandidate[] = [];
  for (let i = 0; i < 120; i += 1) {
    const ts = new Date(Date.UTC(2026, 11, 7, 12, 0, 0) - i * 1000).toISOString();
    rows.push({
      id: `noise-${String(i).padStart(3, '0')}`,
      title: `Noise ${i}`,
      updated_at: ts,
      updated_at_raw: ts,
      content_json: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: `See /d/${target} in plain text` }] }],
      },
    });
  }
  const olderTs = new Date(Date.UTC(2026, 11, 6, 12, 0, 0)).toISOString();
  rows.push({
    id: 'real-backlink',
    title: 'Real Spec',
    updated_at: olderTs,
    updated_at_raw: olderTs,
    content_json: {
      type: 'doc',
      content: [{
        type: 'paragraph',
        content: [{ type: 'text', text: 'Target', marks: [{ type: 'link', attrs: { href: `/d/${target}` } }] }],
      }],
    },
  });

  let batches = 0;
  const result = await collectDocumentBacklinks({
    targetDocumentId: target,
    limit: 100,
    batchSize: 50,
    fetchBatch: async (cursor, batchSize) => {
      batches += 1;
      const start = cursor
        ? rows.findIndex((r) => r.updated_at_raw === cursor.updatedAtRaw && r.id === cursor.id) + 1
        : 0;
      return rows.slice(start, start + batchSize);
    },
  });

  assert.equal(batches, 3);
  assert.deepEqual(result, [{
    source_kind: 'document',
    source_id: 'real-backlink',
    title: 'Real Spec',
    link: '/d/real-backlink',
    at: olderTs,
  }]);
});

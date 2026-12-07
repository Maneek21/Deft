import assert from 'node:assert/strict';
import test from 'node:test';
import { documentLinksTo, extractDocumentLinkIds, parseInternalDocumentHref } from '../src/lib/document-links.js';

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

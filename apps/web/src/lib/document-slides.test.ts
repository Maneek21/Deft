import assert from 'node:assert/strict';
import test from 'node:test';
import type { JSONContent } from '@tiptap/core';
import { documentSlides } from './document-slides';

const text = (value: string, marks?: JSONContent['marks']): JSONContent => ({
  type: 'text',
  text: value,
  ...(marks ? { marks } : {}),
});
const paragraph = (...content: JSONContent[]): JSONContent => ({ type: 'paragraph', content });
const heading = (level: number, value: string): JSONContent => ({
  type: 'heading',
  attrs: { id: `h-${level}-${value}`, level },
  content: [text(value)],
});

test('three-slide fixture splits on H1, H2, and divider and stops at task views and tables', () => {
  const doc: JSONContent = {
    type: 'doc',
    content: [
      heading(1, 'What shipped'),
      {
        type: 'bulletList',
        attrs: { id: 'blk-ul-1' },
        content: [
          { type: 'listItem', content: [paragraph(text('Instant receipts'))] },
          { type: 'listItem', content: [paragraph(text('Faster search'))] },
        ],
      },
      heading(2, 'Rollout'),
      paragraph(text('Friday, 10 am')),
      {
        type: 'taskView',
        attrs: {
          id: 'blk-tv-99',
          config: {
            v: 1,
            project_id: 'proj-secret-42',
            filters: { assignee: 'user-secret-7', label_ids: ['lbl-secret-1'] },
            sort: { by: 'priority', dir: 'asc' },
            columns: ['status'],
            limit: 20,
          },
        },
      },
      { type: 'horizontalRule', attrs: { id: 'blk-hr-1' } },
      {
        type: 'table',
        attrs: { id: 'blk-tbl-1' },
        content: [
          {
            type: 'tableRow',
            content: [
              { type: 'tableHeader', content: [paragraph(text('Confidential column'))] },
              { type: 'tableCell', content: [paragraph(text('Confidential row value'))] },
            ],
          },
        ],
      },
    ],
  };

  const slides = documentSlides('Launch review', doc);
  assert.equal(slides.length, 3);
  assert.deepEqual(slides[0], {
    title: 'What shipped',
    blocks: [{
      kind: 'list',
      style: 'bullet',
      items: [
        { blocks: [{ kind: 'paragraph', runs: [{ kind: 'text', text: 'Instant receipts' }] }] },
        { blocks: [{ kind: 'paragraph', runs: [{ kind: 'text', text: 'Faster search' }] }] },
      ],
    }],
  });
  assert.deepEqual(slides[1], {
    title: 'Rollout',
    blocks: [
      { kind: 'paragraph', runs: [{ kind: 'text', text: 'Friday, 10 am' }] },
      { kind: 'placeholder', label: 'Task view', note: 'Exit to view in the document.' },
    ],
  });
  assert.deepEqual(slides[2], {
    title: 'Launch review',
    blocks: [
      { kind: 'placeholder', label: 'Table', note: 'Exit to view in the document.' },
    ],
  });

  const serialized = JSON.stringify(slides);
  for (const leaked of ['proj-secret-42', 'user-secret-7', 'lbl-secret-1', 'blk-tv-99', 'blk-tbl-1', 'Confidential column', 'Confidential row value']) {
    assert.equal(serialized.includes(leaked), false, `must not leak ${leaked}`);
  }
});

test('empty documents, blank titles, preambles, heading-only slides, and repeated separators follow boundary rules', () => {
  assert.deepEqual(documentSlides('Launch review', null), [{ title: 'Launch review', blocks: [] }]);
  assert.deepEqual(documentSlides('   ', { type: 'doc', content: [] }), [{ title: 'Untitled', blocks: [] }]);
  assert.deepEqual(
    documentSlides('', {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [text('   ')] },
        { type: 'horizontalRule' },
        { type: 'tableOfContents' },
        { type: 'horizontalRule' },
      ],
    }),
    [{ title: 'Untitled', blocks: [] }],
  );

  const doc: JSONContent = {
    type: 'doc',
    content: [
      { type: 'horizontalRule' },
      { type: 'paragraph', content: [text('   ')] },
      paragraph(text('Opening context')),
      { type: 'heading', attrs: { level: 1 }, content: [text('   ')] },
      heading(1, 'Heading only'),
      heading(2, 'Second heading only'),
      { type: 'horizontalRule' },
      { type: 'paragraph' },
      { type: 'tableOfContents' },
      { type: 'horizontalRule' },
      paragraph(text('Unheaded follow-up')),
      { type: 'horizontalRule' },
    ],
  };

  const slides = documentSlides('Q4 plan', doc);
  assert.deepEqual(
    slides.map((s) => ({ title: s.title, count: s.blocks.length })),
    [
      { title: 'Q4 plan', count: 1 },
      { title: 'Heading only', count: 0 },
      { title: 'Second heading only', count: 0 },
      { title: 'Q4 plan', count: 1 },
    ],
  );
});

test('H3, nested headings, and literal dashes in text or code never split slides', () => {
  const doc: JSONContent = {
    type: 'doc',
    content: [
      heading(3, 'Subheading stays in body'),
      paragraph(text('---')),
      {
        type: 'blockquote',
        content: [
          heading(1, 'Quoted H1 stays nested'),
          { type: 'horizontalRule' },
          paragraph(text('Quoted body')),
        ],
      },
      {
        type: 'bulletList',
        content: [{
          type: 'listItem',
          content: [heading(2, 'List H2 stays nested'), paragraph(text('Item detail'))],
        }],
      },
      {
        type: 'codeBlock',
        attrs: { language: 'yaml' },
        content: [text('a: 1\n---\nb: 2')],
      },
    ],
  };

  const slides = documentSlides('Notes', doc);
  assert.equal(slides.length, 1);
  assert.equal(slides[0]?.title, 'Notes');
  assert.deepEqual(
    slides[0]?.blocks.map((b) => b.kind),
    ['subheading', 'paragraph', 'quote', 'list', 'code'],
  );
  const code = slides[0]?.blocks[4];
  assert.equal(code?.kind, 'code');
  assert.equal(code?.kind === 'code' ? code.text : '', 'a: 1\n---\nb: 2');
});

test('preserves breaks, lists, checkboxes, quotes, inline code, link text, and toggle summaries while redacting IDs, URLs, media, and unknown atoms', () => {
  const doc: JSONContent = {
    type: 'doc',
    content: [
      heading(1, 'Details'),
      paragraph(
        text('Read '),
        text('the guide', [{ type: 'link', attrs: { href: 'https://secret.example/private?token=abc' } }]),
        { type: 'hardBreak' },
        text('Run '),
        text('pnpm test', [{ type: 'code' }, { type: 'link', attrs: { href: 'https://secret.example/cmd' } }]),
      ),
      paragraph(
        text('Owner: '),
        { type: 'nativeMention', attrs: { kind: 'person', id: 'user-id-888' } },
        text(', '),
        { type: 'nativeMention', attrs: { kind: 'task', id: 'task-id-777' } },
        text(', '),
        { type: 'nativeMention', attrs: { kind: 'document', id: 'doc-id-666' } },
        text(', '),
        { type: 'nativeMention', attrs: { kind: 'wiki_page', id: 'wiki-id-555' } },
        text(', '),
        { type: 'mention', attrs: { id: 'legacy-id-444', label: 'Private Name' } },
        text(', '),
        { type: 'unknownInlineAtom', attrs: { secretId: 'inline-atom-333', url: 'https://inline.secret' } },
      ),
      {
        type: 'orderedList',
        attrs: { start: 3 },
        content: [{ type: 'listItem', content: [paragraph(text('Third step'))] }],
      },
      {
        type: 'orderedList',
        attrs: { start: 2_000_000_000 },
        content: [{ type: 'listItem', content: [paragraph(text('Large valid start'))] }],
      },
      {
        type: 'taskList',
        content: [
          { type: 'taskItem', attrs: { checked: true }, content: [paragraph(text('Shipped'))] },
          { type: 'taskItem', attrs: { checked: false }, content: [paragraph(text('Follow up'))] },
        ],
      },
      {
        type: 'details',
        attrs: { open: true },
        content: [
          { type: 'detailsSummary', content: [text('Summary only')] },
          {
            type: 'detailsContent',
            content: [
              heading(1, 'Hidden heading inside toggle'),
              paragraph(text('Hidden toggle body secret-toggle-999')),
            ],
          },
        ],
      },
      { type: 'tableOfContents', attrs: { id: 'toc-secret-111' } },
      { type: 'image', attrs: { fileId: 'file-secret-222', src: 'https://cdn.secret/img.png', alt: 'secret-alt.png', title: 'secret-title' } },
      { type: 'image', attrs: { src: 'deft-embed:figma/design/SecretFigmaKey123456789012', alt: 'Secret board name' } },
      { type: 'video', attrs: { src: 'https://video.secret/clip.mp4' } },
      { type: 'customWidget', attrs: { id: 'widget-secret-000', url: 'https://widget.secret' } },
    ],
  };

  const slides = documentSlides('Launch review', doc);
  assert.equal(slides.length, 1);
  const blocks = slides[0]!.blocks;
  assert.deepEqual(blocks[0], {
    kind: 'paragraph',
    runs: [
      { kind: 'text', text: 'Read ' },
      { kind: 'text', text: 'the guide' },
      { kind: 'break' },
      { kind: 'text', text: 'Run ' },
      { kind: 'code', text: 'pnpm test' },
    ],
  });
  assert.deepEqual(blocks[1], {
    kind: 'paragraph',
    runs: [
      { kind: 'text', text: 'Owner: ' },
      { kind: 'mention', of: 'person', id: 'user-id-888' },
      { kind: 'text', text: ', ' },
      { kind: 'mention', of: 'task', id: 'task-id-777' },
      { kind: 'text', text: ', ' },
      { kind: 'mention', of: 'document', id: 'doc-id-666' },
      { kind: 'text', text: ', ' },
      { kind: 'mention', of: 'wiki_page', id: 'wiki-id-555' },
      { kind: 'text', text: ', ' },
      { kind: 'text', text: 'Mention' },
      { kind: 'text', text: ', ' },
      { kind: 'text', text: 'Item' },
    ],
  });
  assert.deepEqual(blocks[2], {
    kind: 'list',
    style: 'ordered',
    start: 3,
    items: [{ blocks: [{ kind: 'paragraph', runs: [{ kind: 'text', text: 'Third step' }] }] }],
  });
  assert.equal(blocks[3]?.kind === 'list' ? blocks[3].start : 0, 2_000_000_000);
  assert.deepEqual(blocks[4], {
    kind: 'list',
    style: 'task',
    items: [
      { checked: true, blocks: [{ kind: 'paragraph', runs: [{ kind: 'text', text: 'Shipped' }] }] },
      { checked: false, blocks: [{ kind: 'paragraph', runs: [{ kind: 'text', text: 'Follow up' }] }] },
    ],
  });
  assert.deepEqual(blocks[5], {
    kind: 'toggle',
    runs: [{ kind: 'text', text: 'Summary only' }],
  });
  assert.deepEqual(blocks.slice(6), [
    { kind: 'placeholder', label: 'Image' },
    { kind: 'placeholder', label: 'Embed' },
    { kind: 'placeholder', label: 'Media' },
    { kind: 'placeholder', label: 'Embedded item' },
  ]);

  const serialized = JSON.stringify(slides);
  for (const forbidden of [
    'secret.example', 'token=abc',
    'legacy-id-444', 'Private Name', 'inline-atom-333', 'inline.secret',
    'Hidden heading inside toggle', 'secret-toggle-999', 'toc-secret-111',
    'file-secret-222', 'cdn.secret', 'secret-alt.png', 'secret-title',
    'SecretFigmaKey123456789012', 'Secret board name', 'video.secret', 'widget-secret-000', 'widget.secret',
  ]) {
    assert.equal(serialized.includes(forbidden), false, `must not leak ${forbidden}`);
  }
});

test('ordered lists preserve valid starts up to 2147483647 and keep numbering across skipped empty items', () => {
  const doc: JSONContent = {
    type: 'doc',
    content: [
      heading(1, 'Numbering'),
      {
        type: 'orderedList',
        attrs: { start: 10_000 },
        content: [{ type: 'listItem', content: [paragraph(text('Ten thousand'))] }],
      },
      {
        type: 'orderedList',
        attrs: { start: 2_147_483_648 },
        content: [{ type: 'listItem', content: [paragraph(text('Out of range falls back'))] }],
      },
      {
        type: 'orderedList',
        attrs: { start: 5 },
        content: [
          { type: 'listItem', content: [{ type: 'paragraph', content: [text('   ')] }] },
          { type: 'listItem', content: [paragraph(text('Sixth'))] },
          { type: 'listItem', content: [paragraph(text('Seventh'))] },
        ],
      },
      {
        type: 'orderedList',
        attrs: { start: 1 },
        content: [
          { type: 'listItem', content: [paragraph(text('First'))] },
          { type: 'listItem', content: [{ type: 'tableOfContents' }] },
          { type: 'listItem', content: [paragraph(text('Third'))] },
          { type: 'listItem', content: [paragraph(text('Fourth'))] },
        ],
      },
    ],
  };

  const slides = documentSlides('Deck', doc);
  const blocks = slides[0]!.blocks;
  assert.equal(blocks[0]?.kind === 'list' ? blocks[0].start : 0, 10_000);
  assert.equal(blocks[1]?.kind === 'list' ? blocks[1].start : 0, 1);
  assert.deepEqual(blocks[2], {
    kind: 'list',
    style: 'ordered',
    start: 5,
    items: [
      { value: 6, blocks: [{ kind: 'paragraph', runs: [{ kind: 'text', text: 'Sixth' }] }] },
      { value: 7, blocks: [{ kind: 'paragraph', runs: [{ kind: 'text', text: 'Seventh' }] }] },
    ],
  });
  assert.deepEqual(blocks[3], {
    kind: 'list',
    style: 'ordered',
    start: 1,
    items: [
      { blocks: [{ kind: 'paragraph', runs: [{ kind: 'text', text: 'First' }] }] },
      { value: 3, blocks: [{ kind: 'paragraph', runs: [{ kind: 'text', text: 'Third' }] }] },
      { value: 4, blocks: [{ kind: 'paragraph', runs: [{ kind: 'text', text: 'Fourth' }] }] },
    ],
  });
});

import assert from 'node:assert/strict';
import test from 'node:test';
import type { JSONContent } from '@tiptap/core';
import { documentSlides, MAX_TABLE_COLS, MAX_TABLE_ROWS, outsideImageSrc, placeTableRows, type SlideTableRow } from './document-slides';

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

test('three-slide fixture splits on H1, H2, and divider, projects tables, and stops at task views', () => {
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
              { type: 'tableHeader', content: [paragraph(text('Area'))] },
              { type: 'tableCell', content: [paragraph(text('Ready'))] },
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
      {
        kind: 'table',
        rows: [{
          cells: [
            { header: true, parts: [{ kind: 'runs', runs: [{ kind: 'text', text: 'Area' }] }] },
            { header: false, parts: [{ kind: 'runs', runs: [{ kind: 'text', text: 'Ready' }] }] },
          ],
        }],
      },
    ],
  });

  const serialized = JSON.stringify(slides);
  for (const leaked of ['proj-secret-42', 'user-secret-7', 'lbl-secret-1', 'blk-tv-99', 'blk-tbl-1']) {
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

test('preserves breaks, lists, checkboxes, quotes, inline code, link text, pictures, and toggle bodies while redacting URLs, embeds, media, and unknown atoms', () => {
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
          { type: 'detailsSummary', content: [text('Summary heading')] },
          {
            type: 'detailsContent',
            content: [
              heading(1, 'Nested heading inside toggle'),
              paragraph(text('Toggle body details')),
            ],
          },
        ],
      },
      { type: 'tableOfContents', attrs: { id: 'toc-secret-111' } },
      { type: 'image', attrs: { fileId: 'file-222', src: 'https://cdn.secret/img.png', alt: 'Architecture diagram', title: 'secret-title' } },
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
    open: true,
    runs: [{ kind: 'text', text: 'Summary heading' }],
    blocks: [
      { kind: 'subheading', runs: [{ kind: 'text', text: 'Nested heading inside toggle' }] },
      { kind: 'paragraph', runs: [{ kind: 'text', text: 'Toggle body details' }] },
    ],
  });
  assert.deepEqual(blocks.slice(6), [
    { kind: 'image', fileId: 'file-222', src: null, alt: 'Architecture diagram' },
    { kind: 'placeholder', label: 'Embed' },
    { kind: 'placeholder', label: 'Media' },
    { kind: 'placeholder', label: 'Embedded item' },
  ]);

  const serialized = JSON.stringify(slides);
  for (const forbidden of [
    'secret.example', 'token=abc',
    'legacy-id-444', 'Private Name', 'inline-atom-333', 'inline.secret',
    'toc-secret-111', 'cdn.secret', 'secret-title',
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

test('projects pictures strictly by fileId or https src while keeping alt strictly on image blocks, ignoring caption attrs, rejecting unsafe schemes, and preserving embed/media placeholders', () => {
  assert.equal(outsideImageSrc('https://images.example/photo.png'), 'https://images.example/photo.png');
  assert.equal(outsideImageSrc('http://insecure.example/a.png'), null);
  assert.equal(outsideImageSrc('javascript:alert(1)'), null);
  assert.equal(outsideImageSrc('data:image/png;base64,iVBORw0KGgo='), null);
  assert.equal(outsideImageSrc('/api/files/relative'), null);
  assert.equal(outsideImageSrc('//proto-relative.example/a.png'), null);
  assert.equal(outsideImageSrc('\u00A0https://images.example/nbsp.png'), null);
  assert.equal(outsideImageSrc('\u2003https://images.example/em.png'), null);
  assert.equal(outsideImageSrc(''), null);
  assert.equal(outsideImageSrc(null), null);
  assert.equal(outsideImageSrc(42), null);

  const doc: JSONContent = {
    type: 'doc',
    content: [
      heading(1, 'Pictures'),
      { type: 'image', attrs: { fileId: '  file-abc  ', src: 'https://ignored.example/x.png', alt: '  diagram-2026.png  ' } },
      { type: 'image', attrs: { fileId: 'file-cap', alt: 'Chart alt', caption: 'Ignored caption attr' } },
      { type: 'image', attrs: { fileId: '   ', src: 'https://ignored-ws.example/x.png', alt: 'Secret ws alt', caption: 'Secret ws caption' } },
      { type: 'image', attrs: { fileId: '', src: 'https://images.example/empty-fileid.png', alt: 'Empty fileId fallback' } },
      { type: 'image', attrs: { fileId: 'file-no-alt', alt: '   ' } },
      { type: 'image', attrs: { src: 'https://images.example/photo.png', alt: 'Photo' } },
      { type: 'image', attrs: { src: '\u00A0https://images.example/nbsp.png', alt: 'Secret nbsp alt' } },
      { type: 'image', attrs: { src: '\u2003https://images.example/em.png', alt: 'Secret em alt' } },
      { type: 'image', attrs: { src: 'http://insecure.example/a.png', alt: 'Secret http alt' } },
      { type: 'image', attrs: { src: 'javascript:alert(1)', alt: 'Secret js alt' } },
      { type: 'image', attrs: { src: 'data:image/png;base64,iVBORw0KGgo=', alt: 'Secret data alt' } },
      { type: 'image', attrs: { src: '/api/files/relative-secret', alt: 'Secret relative alt' } },
      { type: 'image', attrs: { src: '//proto-relative.example/a.png', alt: 'Secret proto alt' } },
      { type: 'image', attrs: { src: 'deft-embed:youtube/dQw4w9WgXcQ', alt: 'Secret video title' } },
      { type: 'image', attrs: { src: '  DEFT-EMBED:malformed', alt: 'Secret malformed embed' } },
      { type: 'video', attrs: { src: 'https://video.example/a.mp4' } },
      { type: 'audio', attrs: { src: 'https://audio.example/a.mp3' } },
      { type: 'file', attrs: { src: 'https://file.example/a.pdf' } },
      { type: 'iframe', attrs: { src: 'https://frame.example/embed' } },
      { type: 'embed', attrs: { src: 'https://embed.example/x' } },
    ],
  };

  const slides = documentSlides('Deck', doc);
  assert.deepEqual(slides[0]!.blocks, [
    { kind: 'image', fileId: '  file-abc  ', src: null, alt: 'diagram-2026.png' },
    { kind: 'image', fileId: 'file-cap', src: null, alt: 'Chart alt' },
    { kind: 'image', fileId: '   ', src: null, alt: 'Image' },
    { kind: 'image', fileId: null, src: 'https://images.example/empty-fileid.png', alt: 'Empty fileId fallback' },
    { kind: 'image', fileId: 'file-no-alt', src: null, alt: 'Image' },
    { kind: 'image', fileId: null, src: 'https://images.example/photo.png', alt: 'Photo' },
    { kind: 'image', fileId: null, src: null, alt: 'Image' },
    { kind: 'image', fileId: null, src: null, alt: 'Image' },
    { kind: 'image', fileId: null, src: null, alt: 'Image' },
    { kind: 'image', fileId: null, src: null, alt: 'Image' },
    { kind: 'image', fileId: null, src: null, alt: 'Image' },
    { kind: 'image', fileId: null, src: null, alt: 'Image' },
    { kind: 'image', fileId: null, src: null, alt: 'Image' },
    { kind: 'placeholder', label: 'Embed' },
    { kind: 'placeholder', label: 'Embed' },
    { kind: 'placeholder', label: 'Media' },
    { kind: 'placeholder', label: 'Media' },
    { kind: 'placeholder', label: 'Media' },
    { kind: 'placeholder', label: 'Media' },
    { kind: 'placeholder', label: 'Embed' },
  ]);

  const serialized = JSON.stringify(slides);
  for (const forbidden of [
    'Ignored caption attr', 'ignored.example', 'ignored-ws.example', 'Secret ws alt', 'Secret ws caption', 'Secret nbsp alt', 'Secret em alt',
    'nbsp.png', 'em.png',
    'insecure.example', 'Secret http alt', 'javascript:', 'Secret js alt',
    'data:image', 'Secret data alt', 'relative-secret', 'Secret relative alt',
    'proto-relative.example', 'Secret proto alt', 'dQw4w9WgXcQ', 'Secret video title',
    'Secret malformed embed', 'video.example', 'audio.example', 'file.example', 'frame.example', 'embed.example',
  ]) {
    assert.equal(serialized.includes(forbidden), false, `must not leak ${forbidden}`);
  }
});

test('projects tables with multi-paragraph cells, mentions, and bounded row/column truncation', () => {
  const manyRows = Array.from({ length: MAX_TABLE_ROWS + 3 }, (_, r) => ({
    type: 'tableRow',
    content: Array.from({ length: MAX_TABLE_COLS + 2 }, (_, c) => ({
      type: r === 0 ? 'tableHeader' : 'tableCell',
      content: [paragraph(text(`R${r}C${c}`))],
    })),
  }));

  const doc: JSONContent = {
    type: 'doc',
    content: [
      heading(1, 'Tables'),
      {
        type: 'table',
        content: [
          {
            type: 'tableRow',
            content: [
              { type: 'tableHeader', content: [paragraph(text('Owner'))] },
              { type: 'tableHeader', content: [paragraph(text('Notes'))] },
            ],
          },
          {
            type: 'tableRow',
            content: [
              {
                type: 'tableCell',
                content: [paragraph({ type: 'nativeMention', attrs: { kind: 'person', id: 'u-ana', label: 'Ignored Cell Name' } })],
              },
              {
                type: 'tableCell',
                content: [
                  paragraph(text('Line one')),
                  paragraph(text('   ')),
                  paragraph(text('Run '), text('pnpm test', [{ type: 'code' }])),
                ],
              },
            ],
          },
        ],
      },
      { type: 'table', content: manyRows },
      {
        type: 'table',
        content: [{ type: 'tableRow', content: [{ type: 'tableCell', content: [paragraph(text('   '))] }] }],
      },
    ],
  };

  const slides = documentSlides('Deck', doc);
  const blocks = slides[0]!.blocks;
  assert.equal(blocks.length, 2, 'empty table omitted');
  assert.deepEqual(blocks[0], {
    kind: 'table',
    rows: [
      {
        cells: [
          { header: true, parts: [{ kind: 'runs', runs: [{ kind: 'text', text: 'Owner' }] }] },
          { header: true, parts: [{ kind: 'runs', runs: [{ kind: 'text', text: 'Notes' }] }] },
        ],
      },
      {
        cells: [
          { header: false, parts: [{ kind: 'runs', runs: [{ kind: 'mention', of: 'person', id: 'u-ana' }] }] },
          {
            header: false,
            parts: [{
              kind: 'runs',
              runs: [
                { kind: 'text', text: 'Line one' },
                { kind: 'break' },
                { kind: 'text', text: 'Run ' },
                { kind: 'code', text: 'pnpm test' },
              ],
            }],
          },
        ],
      },
    ],
  });

  const oversized = blocks[1];
  assert.equal(oversized?.kind, 'table');
  if (oversized?.kind === 'table') {
    assert.equal(oversized.truncated, true);
    assert.equal(oversized.rows.length, MAX_TABLE_ROWS);
    assert.equal(oversized.rows[0]!.cells.length, MAX_TABLE_COLS);
    assert.equal(oversized.rows[MAX_TABLE_ROWS - 1]!.cells.length, MAX_TABLE_COLS);
  }
  assert.equal(JSON.stringify(slides).includes('Ignored Cell Name'), false);
});

test('projects open fold-outs, untitled open fold-outs, and standalone detailsSummary while dropping standalone detailsContent', () => {
  const doc: JSONContent = {
    type: 'doc',
    content: [
      heading(1, 'Toggles'),
      {
        type: 'details',
        attrs: { open: true },
        content: [
          { type: 'detailsSummary', content: [text('Open summary')] },
          {
            type: 'detailsContent',
            content: [
              paragraph(text('Body for '), { type: 'nativeMention', attrs: { kind: 'task', id: 'task-1' } }),
              {
                type: 'bulletList',
                content: [{ type: 'listItem', content: [paragraph(text('Nested item'))] }],
              },
            ],
          },
        ],
      },
      {
        type: 'details',
        attrs: { open: true },
        content: [
          { type: 'detailsSummary', content: [text('Summary only')] },
        ],
      },
      {
        type: 'details',
        attrs: { open: true },
        content: [
          { type: 'detailsSummary', content: [text('   ')] },
          { type: 'detailsContent', content: [paragraph(text('Content without summary'))] },
        ],
      },
      {
        type: 'detailsSummary',
        content: [text('Standalone summary')],
      },
      {
        type: 'detailsContent',
        content: [
          paragraph(text('Standalone fold-out text')),
          { type: 'image', attrs: { fileId: 'f-orphan', alt: 'Orphan alt' } },
        ],
      },
      {
        type: 'table',
        content: [{
          type: 'tableRow',
          content: [{
            type: 'tableCell',
            content: [
              { type: 'detailsSummary', content: [text('Cell standalone summary')] },
              {
                type: 'detailsContent',
                content: [
                  paragraph(text('Orphan cell fold-out text')),
                  { type: 'image', attrs: { src: 'https://orphan-cell.example/a.png', alt: 'Orphan cell alt' } },
                ],
              },
            ],
          }],
        }],
      },
    ],
  };

  const slides = documentSlides('Deck', doc);
  assert.deepEqual(slides[0]!.blocks, [
    {
      kind: 'toggle',
      open: true,
      runs: [{ kind: 'text', text: 'Open summary' }],
      blocks: [
        {
          kind: 'paragraph',
          runs: [
            { kind: 'text', text: 'Body for ' },
            { kind: 'mention', of: 'task', id: 'task-1' },
          ],
        },
        {
          kind: 'list',
          style: 'bullet',
          items: [{ blocks: [{ kind: 'paragraph', runs: [{ kind: 'text', text: 'Nested item' }] }] }],
        },
      ],
    },
    { kind: 'toggle', open: true, runs: [{ kind: 'text', text: 'Summary only' }] },
    { kind: 'paragraph', runs: [{ kind: 'text', text: 'Content without summary' }] },
    { kind: 'toggle', open: false, runs: [{ kind: 'text', text: 'Standalone summary' }] },
    {
      kind: 'table',
      rows: [{
        cells: [{
          header: false,
          parts: [{ kind: 'toggle', open: false, runs: [{ kind: 'text', text: 'Cell standalone summary' }] }],
        }],
      }],
    },
  ]);

  const serialized = JSON.stringify(slides);
  for (const forbidden of ['Standalone fold-out text', 'f-orphan', 'Orphan alt', 'Orphan cell fold-out text', 'orphan-cell.example', 'Orphan cell alt']) {
    assert.equal(serialized.includes(forbidden), false, `must not leak ${forbidden}`);
  }
});

test('tables preserve colspan/rowspan, clamp spans to 20x10, project images inside cells, and keep truncation notice when visible slice is empty', () => {
  const doc: JSONContent = {
    type: 'doc',
    content: [
      heading(1, 'Spans and cell images'),
      {
        type: 'table',
        content: [
          {
            type: 'tableRow',
            content: [
              { type: 'tableHeader', attrs: { colspan: 2 }, content: [paragraph(text('Metrics'))] },
              { type: 'tableHeader', attrs: { rowspan: 2 }, content: [paragraph(text('Status'))] },
            ],
          },
          {
            type: 'tableRow',
            content: [
              { type: 'tableHeader', attrs: { colspan: 0, rowspan: -1 }, content: [paragraph(text('Metric'))] },
              { type: 'tableHeader', attrs: { colspan: 1.5 }, content: [paragraph(text('Visual'))] },
            ],
          },
          {
            type: 'tableRow',
            content: [
              { type: 'tableCell', content: [paragraph(text('Latency'))] },
              {
                type: 'tableCell',
                content: [
                  { type: 'image', attrs: { fileId: 'f-cell-img', alt: 'Latency sparkline' } },
                  { type: 'image', attrs: { src: 'deft-embed:figma/design/SecretCellKey1234567890123', alt: 'Secret cell board' } },
                  { type: 'video', attrs: { src: 'https://cell-video.example/clip.mp4' } },
                ],
              },
              { type: 'tableCell', content: [paragraph(text('Green'))] },
            ],
          },
        ],
      },
      // Span clamping at column 10 and row 20
      {
        type: 'table',
        content: Array.from({ length: MAX_TABLE_ROWS + 2 }, (_, r) => ({
          type: 'tableRow',
          content: r === 0
            ? [
              { type: 'tableHeader', attrs: { colspan: 8 }, content: [paragraph(text('Wide'))] },
              { type: 'tableHeader', attrs: { colspan: 5 }, content: [paragraph(text('Clamped col'))] },
            ]
            : r === MAX_TABLE_ROWS - 2
              ? [{ type: 'tableCell', attrs: { rowspan: 5 }, content: [paragraph(text('Clamped row'))] }]
              : [{ type: 'tableCell', content: [paragraph(text(`R${r}`))] }],
        })),
      },
      // Image-only table is not dropped as empty
      {
        type: 'table',
        content: [
          {
            type: 'tableRow',
            content: [
              { type: 'tableCell', content: [{ type: 'image', attrs: { src: 'https://images.example/cell-only.png', alt: 'Icon' } }] },
            ],
          },
        ],
      },
      // Truncated table whose populated cells are only outside 20x10 rows
      {
        type: 'table',
        content: Array.from({ length: MAX_TABLE_ROWS + 2 }, (_, r) => ({
          type: 'tableRow',
          content: [{ type: 'tableCell', content: [paragraph(text(r < MAX_TABLE_ROWS ? '   ' : 'Row 21 data'))] }],
        })),
      },
      // Truncated table whose populated cells are only outside 20x10 columns
      {
        type: 'table',
        content: [{
          type: 'tableRow',
          content: Array.from({ length: MAX_TABLE_COLS + 2 }, (_, c) => ({
            type: 'tableCell',
            content: [paragraph(text(c < MAX_TABLE_COLS ? '   ' : 'Col 11 data'))],
          })),
        }],
      },
    ],
  };

  const slides = documentSlides('Deck', doc);
  const blocks = slides[0]!.blocks;
  assert.equal(blocks.length, 5);

  assert.deepEqual(blocks[0], {
    kind: 'table',
    rows: [
      {
        cells: [
          { header: true, parts: [{ kind: 'runs', runs: [{ kind: 'text', text: 'Metrics' }] }], colSpan: 2 },
          { header: true, parts: [{ kind: 'runs', runs: [{ kind: 'text', text: 'Status' }] }], rowSpan: 2 },
        ],
      },
      {
        cells: [
          { header: true, parts: [{ kind: 'runs', runs: [{ kind: 'text', text: 'Metric' }] }] },
          { header: true, parts: [{ kind: 'runs', runs: [{ kind: 'text', text: 'Visual' }] }] },
        ],
      },
      {
        cells: [
          { header: false, parts: [{ kind: 'runs', runs: [{ kind: 'text', text: 'Latency' }] }] },
          {
            header: false,
            parts: [
              { kind: 'image', fileId: 'f-cell-img', src: null, alt: 'Latency sparkline' },
              {
                kind: 'runs',
                runs: [
                  { kind: 'text', text: 'Embed' },
                  { kind: 'break' },
                  { kind: 'text', text: 'Media' },
                ],
              },
            ],
          },
          { header: false, parts: [{ kind: 'runs', runs: [{ kind: 'text', text: 'Green' }] }] },
        ],
      },
    ],
  });

  const clamped = blocks[1];
  assert.equal(clamped?.kind, 'table');
  if (clamped?.kind === 'table') {
    assert.equal(clamped.truncated, true);
    assert.equal(clamped.rows.length, MAX_TABLE_ROWS);
    assert.equal(clamped.rows[0]!.cells[0]!.colSpan, 8);
    assert.equal(clamped.rows[0]!.cells[1]!.colSpan, 2);
    assert.equal(clamped.rows[MAX_TABLE_ROWS - 2]!.cells[0]!.rowSpan, 2);
  }

  assert.deepEqual(blocks[2], {
    kind: 'table',
    rows: [{
      cells: [{
        header: false,
        parts: [{ kind: 'image', fileId: null, src: 'https://images.example/cell-only.png', alt: 'Icon' }],
      }],
    }],
  });

  assert.deepEqual(blocks[3], {
    kind: 'placeholder',
    label: 'Table',
    note: 'Showing part of the table — exit to view the full table.',
  });
  assert.deepEqual(blocks[4], {
    kind: 'placeholder',
    label: 'Table',
    note: 'Showing part of the table — exit to view the full table.',
  });

  const serialized = JSON.stringify(slides);
  for (const forbidden of ['SecretCellKey1234567890123', 'Secret cell board', 'cell-video.example']) {
    assert.equal(serialized.includes(forbidden), false, `must not leak ${forbidden}`);
  }
});

test('handles extreme table cell node counts without RangeError and enforces recursion depth cap across quotes and fold-outs', () => {
  const manyTextNodes: JSONContent[] = Array.from({ length: 150_000 }, () => text('a'));
  let deepQuote: JSONContent = paragraph(text('Too deep quote'));
  for (let i = 0; i < 22; i += 1) {
    deepQuote = { type: 'blockquote', content: [deepQuote] };
  }
  let deepToggle: JSONContent = paragraph(text('Too deep toggle'));
  for (let i = 0; i < 22; i += 1) {
    deepToggle = {
      type: 'details',
      attrs: { open: true },
      content: [
        { type: 'detailsSummary', content: [text(`Level ${i}`)] },
        { type: 'detailsContent', content: [deepToggle] },
      ],
    };
  }
  let boundaryQuote: JSONContent = paragraph(text('Within cap'));
  for (let i = 0; i < 14; i += 1) {
    boundaryQuote = { type: 'blockquote', content: [boundaryQuote] };
  }

  const doc: JSONContent = {
    type: 'doc',
    content: [
      heading(1, 'Limits'),
      {
        type: 'table',
        content: [{
          type: 'tableRow',
          content: [{ type: 'tableCell', content: [{ type: 'paragraph', content: manyTextNodes }] }],
        }],
      },
      deepQuote,
      deepToggle,
      boundaryQuote,
    ],
  };

  const slides = documentSlides('Limits', doc);
  const blocks = slides[0]!.blocks;
  assert.equal(blocks.length, 3, 'deeply nested content beyond depth cap is omitted cleanly');
  assert.equal(blocks[0]?.kind, 'table');
  if (blocks[0]?.kind === 'table') {
    const firstPart = blocks[0].rows[0]!.cells[0]!.parts[0];
    assert.equal(firstPart?.kind, 'runs');
    if (firstPart?.kind === 'runs') {
      assert.equal(firstPart.runs.length, 150_000);
    }
  }
  const serialized = JSON.stringify(slides);
  assert.equal(serialized.includes('Too deep quote'), false, 'quote content beyond depth 16 is omitted');
  assert.equal(serialized.includes('Too deep toggle'), false, 'toggle content beyond depth 16 is omitted');
  assert.equal(serialized.includes('Within cap'), true, 'content within depth 16 is preserved');
});

test('keeps closed and untitled fold-outs collapsed on slides and inside table cells without inspecting detailsContent while projecting open fold-outs', () => {
  const closedSlideTrap: JSONContent = { type: 'detailsContent' };
  Object.defineProperty(closedSlideTrap, 'content', {
    enumerable: true,
    get() {
      throw new Error('closed slide detailsContent must never be inspected');
    },
  });
  const closedCellTrap: JSONContent = { type: 'detailsContent' };
  Object.defineProperty(closedCellTrap, 'content', {
    enumerable: true,
    get() {
      throw new Error('closed table cell detailsContent must never be inspected');
    },
  });

  const closedRichBody = (prefix: string): JSONContent => ({
    type: 'detailsContent',
    content: [
      paragraph(text(`${prefix} hidden text`)),
      { type: 'image', attrs: { fileId: `f-${prefix}-file`, alt: `${prefix} file alt` } },
      { type: 'image', attrs: { src: `https://${prefix}.example/tracker.png`, alt: `${prefix} ext alt` } },
      {
        type: 'table',
        content: [{
          type: 'tableRow',
          content: [{
            type: 'tableCell',
            content: [
              paragraph(text(`${prefix} table text`)),
              { type: 'image', attrs: { fileId: `f-${prefix}-tbl`, alt: `${prefix} tbl file alt` } },
              { type: 'image', attrs: { src: `https://${prefix}-tbl.example/img.png`, alt: `${prefix} tbl ext alt` } },
            ],
          }],
        }],
      },
      {
        type: 'details',
        attrs: { open: true },
        content: [
          { type: 'detailsSummary', content: [text(`${prefix} nested open title`)] },
          {
            type: 'detailsContent',
            content: [
              paragraph(text(`${prefix} nested open text`)),
              { type: 'image', attrs: { fileId: `f-${prefix}-nested`, alt: `${prefix} nested file alt` } },
              { type: 'image', attrs: { src: `https://${prefix}-nested.example/pixel.png`, alt: `${prefix} nested ext alt` } },
            ],
          },
        ],
      },
    ],
  });

  const doc: JSONContent = {
    type: 'doc',
    content: [
      heading(1, 'Fold-out collapse'),
      {
        type: 'details',
        attrs: { open: false },
        content: [
          { type: 'detailsSummary', content: [text('Closed fold-out')] },
          closedRichBody('closed-slide'),
        ],
      },
      {
        type: 'details',
        content: [
          { type: 'detailsSummary', content: [text('Default closed without open attr')] },
          closedRichBody('default-closed'),
        ],
      },
      {
        type: 'details',
        attrs: { open: false },
        content: [
          { type: 'detailsSummary', content: [text('   ')] },
          closedRichBody('untitled-empty'),
        ],
      },
      {
        type: 'details',
        content: [
          closedRichBody('untitled-missing'),
        ],
      },
      {
        type: 'details',
        attrs: { open: false },
        content: [
          { type: 'detailsSummary', content: [text('Never inspected slide toggle')] },
          closedSlideTrap,
        ],
      },
      {
        type: 'details',
        attrs: { open: true },
        content: [
          { type: 'detailsSummary', content: [text('Open fold-out')] },
          {
            type: 'detailsContent',
            content: [
              paragraph(text('Visible open body')),
              { type: 'image', attrs: { fileId: 'f-open-slide', alt: 'Open file image' } },
              { type: 'image', attrs: { src: 'https://open.example/visible.png', alt: 'Open external image' } },
              {
                type: 'table',
                content: [{
                  type: 'tableRow',
                  content: [{ type: 'tableCell', content: [paragraph(text('Open table cell'))] }],
                }],
              },
              {
                type: 'details',
                attrs: { open: false },
                content: [
                  { type: 'detailsSummary', content: [text('Nested closed inside open')] },
                  closedRichBody('nested-closed-in-open'),
                ],
              },
            ],
          },
        ],
      },
      {
        type: 'detailsContent',
        content: [{ type: 'image', attrs: { src: 'https://standalone.example/hidden.png', alt: 'Standalone hidden alt' } }],
      },
      {
        type: 'table',
        content: [{
          type: 'tableRow',
          content: [
            {
              type: 'tableCell',
              content: [
                {
                  type: 'details',
                  attrs: { open: false },
                  content: [
                    { type: 'detailsSummary', content: [text('Cell closed toggle')] },
                    closedRichBody('cell-closed'),
                  ],
                },
                {
                  type: 'details',
                  content: [
                    { type: 'detailsSummary', content: [text('Cell default closed')] },
                    closedRichBody('cell-default'),
                  ],
                },
                {
                  type: 'details',
                  attrs: { open: false },
                  content: [
                    { type: 'detailsSummary', content: [text('   ')] },
                    closedRichBody('cell-untitled-empty'),
                  ],
                },
                {
                  type: 'details',
                  content: [
                    closedRichBody('cell-untitled-missing'),
                  ],
                },
                {
                  type: 'details',
                  attrs: { open: false },
                  content: [
                    { type: 'detailsSummary', content: [text('Never inspected cell toggle')] },
                    closedCellTrap,
                  ],
                },
              ],
            },
            {
              type: 'tableCell',
              content: [{
                type: 'details',
                attrs: { open: true },
                content: [
                  { type: 'detailsSummary', content: [text('Cell open toggle')] },
                  {
                    type: 'detailsContent',
                    content: [
                      paragraph(text('Visible cell open text')),
                      { type: 'image', attrs: { fileId: 'f-cell-open', alt: 'Cell open file' } },
                      { type: 'image', attrs: { src: 'https://cell-open.example/icon.png', alt: 'Cell open ext' } },
                      {
                        type: 'details',
                        attrs: { open: false },
                        content: [
                          { type: 'detailsSummary', content: [text('Cell nested closed')] },
                          closedRichBody('cell-nested-closed'),
                        ],
                      },
                    ],
                  },
                ],
              }],
            },
          ],
        }],
      },
    ],
  };

  const slides = documentSlides('Deck', doc);
  const blocks = slides[0]!.blocks;
  assert.deepEqual(blocks, [
    { kind: 'toggle', open: false, runs: [{ kind: 'text', text: 'Closed fold-out' }] },
    { kind: 'toggle', open: false, runs: [{ kind: 'text', text: 'Default closed without open attr' }] },
    { kind: 'toggle', open: false, runs: [{ kind: 'text', text: 'Closed section' }] },
    { kind: 'toggle', open: false, runs: [{ kind: 'text', text: 'Closed section' }] },
    { kind: 'toggle', open: false, runs: [{ kind: 'text', text: 'Never inspected slide toggle' }] },
    {
      kind: 'toggle',
      open: true,
      runs: [{ kind: 'text', text: 'Open fold-out' }],
      blocks: [
        { kind: 'paragraph', runs: [{ kind: 'text', text: 'Visible open body' }] },
        { kind: 'image', fileId: 'f-open-slide', src: null, alt: 'Open file image' },
        { kind: 'image', fileId: null, src: 'https://open.example/visible.png', alt: 'Open external image' },
        {
          kind: 'table',
          rows: [{
            cells: [{
              header: false,
              parts: [{ kind: 'runs', runs: [{ kind: 'text', text: 'Open table cell' }] }],
            }],
          }],
        },
        { kind: 'toggle', open: false, runs: [{ kind: 'text', text: 'Nested closed inside open' }] },
      ],
    },
    {
      kind: 'table',
      rows: [{
        cells: [
          {
            header: false,
            parts: [
              { kind: 'toggle', open: false, runs: [{ kind: 'text', text: 'Cell closed toggle' }] },
              { kind: 'toggle', open: false, runs: [{ kind: 'text', text: 'Cell default closed' }] },
              { kind: 'toggle', open: false, runs: [{ kind: 'text', text: 'Closed section' }] },
              { kind: 'toggle', open: false, runs: [{ kind: 'text', text: 'Closed section' }] },
              { kind: 'toggle', open: false, runs: [{ kind: 'text', text: 'Never inspected cell toggle' }] },
            ],
          },
          {
            header: false,
            parts: [{
              kind: 'toggle',
              open: true,
              runs: [{ kind: 'text', text: 'Cell open toggle' }],
              parts: [
                { kind: 'runs', runs: [{ kind: 'text', text: 'Visible cell open text' }] },
                { kind: 'image', fileId: 'f-cell-open', src: null, alt: 'Cell open file' },
                { kind: 'image', fileId: null, src: 'https://cell-open.example/icon.png', alt: 'Cell open ext' },
                { kind: 'toggle', open: false, runs: [{ kind: 'text', text: 'Cell nested closed' }] },
              ],
            }],
          },
        ],
      }],
    },
  ]);

  const serialized = JSON.stringify(slides);
  for (const prefix of [
    'closed-slide',
    'default-closed',
    'untitled-empty',
    'untitled-missing',
    'nested-closed-in-open',
    'cell-closed',
    'cell-default',
    'cell-untitled-empty',
    'cell-untitled-missing',
    'cell-nested-closed',
  ]) {
    for (const forbidden of [
      `${prefix} hidden text`,
      `f-${prefix}-file`,
      `${prefix} file alt`,
      `${prefix}.example`,
      `${prefix} ext alt`,
      `${prefix} table text`,
      `f-${prefix}-tbl`,
      `${prefix}-tbl.example`,
      `${prefix} nested open title`,
      `${prefix} nested open text`,
      `f-${prefix}-nested`,
      `${prefix}-nested.example`,
    ]) {
      assert.equal(serialized.includes(forbidden), false, `must not leak ${forbidden}`);
    }
  }
  assert.equal(serialized.includes('standalone.example'), false, 'must not leak standalone detailsContent URL');
  assert.equal(serialized.includes('Standalone hidden alt'), false, 'must not leak standalone detailsContent alt');
});

test('tables preserve exact part order (text -> image -> text) and taskList checked state inside cells', () => {
  const doc: JSONContent = {
    type: 'doc',
    content: [
      heading(1, 'Ordered cell parts'),
      {
        type: 'table',
        content: [
          {
            type: 'tableRow',
            content: [
              { type: 'tableHeader', content: [paragraph(text('Deliverable'))] },
              { type: 'tableHeader', content: [paragraph(text('Checklist'))] },
            ],
          },
          {
            type: 'tableRow',
            content: [
              {
                type: 'tableCell',
                content: [
                  paragraph(text('Before image')),
                  { type: 'image', attrs: { fileId: 'f-mid', alt: 'Mid chart' } },
                  paragraph(text('After image')),
                ],
              },
              {
                type: 'tableCell',
                content: [
                  paragraph(text('Release gates')),
                  {
                    type: 'taskList',
                    content: [
                      { type: 'taskItem', attrs: { checked: true }, content: [paragraph(text('Canary verified'))] },
                      { type: 'taskItem', attrs: { checked: false }, content: [paragraph(text('Docs updated'))] },
                      { type: 'taskItem', attrs: { checked: true }, content: [paragraph(text('   '))] },
                    ],
                  },
                  paragraph(text('Ready for review')),
                ],
              },
            ],
          },
        ],
      },
    ],
  };

  const slides = documentSlides('Deck', doc);
  assert.deepEqual(slides[0]!.blocks, [
    {
      kind: 'table',
      rows: [
        {
          cells: [
            { header: true, parts: [{ kind: 'runs', runs: [{ kind: 'text', text: 'Deliverable' }] }] },
            { header: true, parts: [{ kind: 'runs', runs: [{ kind: 'text', text: 'Checklist' }] }] },
          ],
        },
        {
          cells: [
            {
              header: false,
              parts: [
                { kind: 'runs', runs: [{ kind: 'text', text: 'Before image' }] },
                { kind: 'image', fileId: 'f-mid', src: null, alt: 'Mid chart' },
                { kind: 'runs', runs: [{ kind: 'text', text: 'After image' }] },
              ],
            },
            {
              header: false,
              parts: [
                { kind: 'runs', runs: [{ kind: 'text', text: 'Release gates' }] },
                {
                  kind: 'taskList',
                  items: [
                    { checked: true, parts: [{ kind: 'runs', runs: [{ kind: 'text', text: 'Canary verified' }] }] },
                    { checked: false, parts: [{ kind: 'runs', runs: [{ kind: 'text', text: 'Docs updated' }] }] },
                  ],
                },
                { kind: 'runs', runs: [{ kind: 'text', text: 'Ready for review' }] },
              ],
            },
          ],
        },
      ],
    },
  ]);
});

test('tables preserve multiline codeBlock formatting and indentation inside cells while keeping inline code marks', () => {
  const multilineCode = '  if (ready) {\n    deploy();\n  }';
  const hardBreakCode = 'line 1\n  line 2';
  const doc: JSONContent = {
    type: 'doc',
    content: [
      heading(1, 'Cell code blocks'),
      {
        type: 'table',
        content: [
          {
            type: 'tableRow',
            content: [
              { type: 'tableHeader', content: [paragraph(text('Step'))] },
              { type: 'tableHeader', content: [paragraph(text('Snippet'))] },
            ],
          },
          {
            type: 'tableRow',
            content: [
              {
                type: 'tableCell',
                content: [
                  paragraph(text('Run '), text('pnpm test', [{ type: 'code' }])),
                  { type: 'codeBlock', content: [text(multilineCode)] },
                  paragraph(text('Done')),
                ],
              },
              {
                type: 'tableCell',
                content: [
                  { type: 'codeBlock', content: [text('   \n  ')] },
                  { type: 'codeBlock', content: [text('line 1'), { type: 'hardBreak' }, text('  line 2')] },
                ],
              },
            ],
          },
        ],
      },
    ],
  };

  const slides = documentSlides('Deck', doc);
  assert.deepEqual(slides[0]!.blocks, [
    {
      kind: 'table',
      rows: [
        {
          cells: [
            { header: true, parts: [{ kind: 'runs', runs: [{ kind: 'text', text: 'Step' }] }] },
            { header: true, parts: [{ kind: 'runs', runs: [{ kind: 'text', text: 'Snippet' }] }] },
          ],
        },
        {
          cells: [
            {
              header: false,
              parts: [
                { kind: 'runs', runs: [{ kind: 'text', text: 'Run ' }, { kind: 'code', text: 'pnpm test' }] },
                { kind: 'code', text: multilineCode },
                { kind: 'runs', runs: [{ kind: 'text', text: 'Done' }] },
              ],
            },
            {
              header: false,
              parts: [
                { kind: 'code', text: hardBreakCode },
              ],
            },
          ],
        },
      ],
    },
  ]);
});

test('placeTableRows keeps simple col/row scopes on simple tables and computes explicit id/headers without colgroup/rowgroup on merged or mid-table-header tables', () => {
  const th = (label: string, extra: { colSpan?: number; rowSpan?: number } = {}) => ({
    header: true,
    parts: label ? [{ kind: 'runs' as const, runs: [{ kind: 'text' as const, text: label }] }] : [],
    ...extra,
  });
  const td = (label: string, extra: { colSpan?: number; rowSpan?: number } = {}) => ({
    header: false,
    parts: label ? [{ kind: 'runs' as const, runs: [{ kind: 'text' as const, text: label }] }] : [],
    ...extra,
  });
  const assertNoGroupScopesOrSelfRefs = (placed: ReturnType<typeof placeTableRows>['placed']) => {
    const headersById = new Map<string, (typeof placed)[number][number]>();
    for (const row of placed) {
      for (const item of row) {
        assert.notEqual(item.scope as string | undefined, 'colgroup', 'must never emit scope="colgroup"');
        assert.notEqual(item.scope as string | undefined, 'rowgroup', 'must never emit scope="rowgroup"');
        if (item.id) {
          assert.equal(item.cell.header, true, `only header cells emit id (${item.id})`);
          assert.equal(headersById.has(item.id), false, `duplicate header id ${item.id}`);
          headersById.set(item.id, item);
        }
      }
    }
    for (const row of placed) {
      for (const item of row) {
        if (item.headers) {
          for (const id of item.headers) {
            assert.notEqual(id, item.id, `cell ${item.id} must not self-reference`);
            assert.equal(headersById.has(id), true, `headers id ${id} must resolve to a th in the table`);
          }
        }
      }
    }
  };

  // 1. Mid-table spanning headers only associate with cells beneath them in their own section, never above or across later sections.
  const midSectionRows: SlideTableRow[] = [
    { cells: [th('Metric'), th('Q1'), th('Q2')] },
    { cells: [th('Latency'), td('12ms'), td('10ms')] },
    { cells: [th('Phase 2 verification', { colSpan: 3 })] },
    { cells: [th('Errors'), td('0.1%'), td('0.0%')] },
    { cells: [th('Phase 3 verification', { colSpan: 3 })] },
    { cells: [th('Uptime'), td('99.9%'), td('100%')] },
  ];
  const midResult = placeTableRows(midSectionRows, 'sec');
  assertNoGroupScopesOrSelfRefs(midResult.placed);
  assert.equal(midResult.headRowCount, 1);
  assert.deepEqual(
    midResult.placed.map((row) => row.map((item) => item.scope)),
    [
      [undefined, undefined, undefined],
      [undefined, undefined, undefined],
      [undefined],
      [undefined, undefined, undefined],
      [undefined],
      [undefined, undefined, undefined],
    ],
  );
  assert.deepEqual(
    midResult.placed.map((row) => row.map((item) => item.id)),
    [
      ['slide-table-sec-h-0-0', 'slide-table-sec-h-0-1', 'slide-table-sec-h-0-2'],
      ['slide-table-sec-h-1-0', undefined, undefined],
      ['slide-table-sec-h-2-0'],
      ['slide-table-sec-h-3-0', undefined, undefined],
      ['slide-table-sec-h-4-0'],
      ['slide-table-sec-h-5-0', undefined, undefined],
    ],
  );
  assert.deepEqual(
    midResult.placed.map((row) => row.map((item) => item.headers)),
    [
      [undefined, undefined, undefined],
      [
        ['slide-table-sec-h-0-0'],
        ['slide-table-sec-h-0-1', 'slide-table-sec-h-1-0'],
        ['slide-table-sec-h-0-2', 'slide-table-sec-h-1-0'],
      ],
      [undefined],
      [
        ['slide-table-sec-h-0-0', 'slide-table-sec-h-2-0'],
        ['slide-table-sec-h-0-1', 'slide-table-sec-h-2-0', 'slide-table-sec-h-3-0'],
        ['slide-table-sec-h-0-2', 'slide-table-sec-h-2-0', 'slide-table-sec-h-3-0'],
      ],
      [undefined],
      [
        ['slide-table-sec-h-0-0', 'slide-table-sec-h-4-0'],
        ['slide-table-sec-h-0-1', 'slide-table-sec-h-4-0', 'slide-table-sec-h-5-0'],
        ['slide-table-sec-h-0-2', 'slide-table-sec-h-4-0', 'slide-table-sec-h-5-0'],
      ],
    ],
  );

  // 2. Merged top header + sub-headers + rowspan=2 header + mid-table spanning header + row header.
  const mergedRows: SlideTableRow[] = [
    { cells: [th('Release metrics', { colSpan: 2 }), th('Owner', { rowSpan: 2 })] },
    { cells: [th('Target'), th('Preview')] },
    { cells: [td('Step one'), td('Visual'), td('Ana')] },
    { cells: [th('Phase 2 rollout', { colSpan: 3 })] },
    { cells: [th('Canary'), td('10%'), td('On track')] },
  ];
  const mergedResult = placeTableRows(mergedRows, 'm1');
  assertNoGroupScopesOrSelfRefs(mergedResult.placed);
  assert.equal(mergedResult.headRowCount, 2);
  assert.deepEqual(
    mergedResult.placed.map((row) => row.map((item) => item.headers)),
    [
      [undefined, undefined],
      [['slide-table-m1-h-0-0'], ['slide-table-m1-h-0-0']],
      [
        ['slide-table-m1-h-0-0', 'slide-table-m1-h-1-0'],
        ['slide-table-m1-h-0-0', 'slide-table-m1-h-1-1'],
        ['slide-table-m1-h-0-2'],
      ],
      [undefined],
      [
        ['slide-table-m1-h-0-0', 'slide-table-m1-h-1-0', 'slide-table-m1-h-3-0'],
        ['slide-table-m1-h-0-0', 'slide-table-m1-h-1-1', 'slide-table-m1-h-3-0', 'slide-table-m1-h-4-0'],
        ['slide-table-m1-h-0-2', 'slide-table-m1-h-3-0', 'slide-table-m1-h-4-0'],
      ],
    ],
  );

  // 3. Row 0 rowspan reaching into a td row uses explicit id/headers (never rowgroup/colgroup).
  const bodySpanRows: SlideTableRow[] = [
    { cells: [th('Group', { rowSpan: 2 }), th('Latency', { colSpan: 2 })] },
    { cells: [td('p50'), td('p99')] },
  ];
  const bodySpanResult = placeTableRows(bodySpanRows, 'b1');
  assertNoGroupScopesOrSelfRefs(bodySpanResult.placed);
  assert.equal(bodySpanResult.headRowCount, 0);
  assert.deepEqual(
    bodySpanResult.placed.map((row) => row.map((item) => item.scope)),
    [
      [undefined, undefined],
      [undefined, undefined],
    ],
  );
  assert.deepEqual(
    bodySpanResult.placed.map((row) => row.map((item) => item.headers)),
    [
      [undefined, undefined],
      [
        ['slide-table-b1-h-0-0', 'slide-table-b1-h-0-1'],
        ['slide-table-b1-h-0-0', 'slide-table-b1-h-0-1'],
      ],
    ],
  );

  // 4. Multiple row-spanning group headers associate only with their own rows (never rowgroup).
  const rowGroupRows: SlideTableRow[] = [
    { cells: [th('Team'), th('Metric'), th('Value')] },
    { cells: [th('Web', { rowSpan: 2 }), th('p50'), td('12ms')] },
    { cells: [th('p99'), td('45ms')] },
    { cells: [th('API', { rowSpan: 2 }), th('p50'), td('8ms')] },
    { cells: [th('p99'), td('30ms')] },
  ];
  const rowGroupResult = placeTableRows(rowGroupRows, 'rg');
  assertNoGroupScopesOrSelfRefs(rowGroupResult.placed);
  assert.deepEqual(
    rowGroupResult.placed.map((row) => row.map((item) => item.headers)),
    [
      [undefined, undefined, undefined],
      [
        ['slide-table-rg-h-0-0'],
        ['slide-table-rg-h-0-1', 'slide-table-rg-h-1-0'],
        ['slide-table-rg-h-0-2', 'slide-table-rg-h-1-0', 'slide-table-rg-h-1-1'],
      ],
      [
        ['slide-table-rg-h-0-1', 'slide-table-rg-h-1-0'],
        ['slide-table-rg-h-0-2', 'slide-table-rg-h-1-0', 'slide-table-rg-h-2-1'],
      ],
      [
        ['slide-table-rg-h-0-0'],
        ['slide-table-rg-h-0-1', 'slide-table-rg-h-3-0'],
        ['slide-table-rg-h-0-2', 'slide-table-rg-h-3-0', 'slide-table-rg-h-3-1'],
      ],
      [
        ['slide-table-rg-h-0-1', 'slide-table-rg-h-3-0'],
        ['slide-table-rg-h-0-2', 'slide-table-rg-h-3-0', 'slide-table-rg-h-4-1'],
      ],
    ],
  );

  // 5. Simple unspanned tables keep scope="col" and scope="row" without id/headers.
  const simpleRows: SlideTableRow[] = [
    { cells: [th('Metric'), th('Q1'), th('Q2')] },
    { cells: [th('Latency'), td('12ms'), td('10ms')] },
  ];
  const simplePlaced = placeTableRows(simpleRows).placed;
  assertNoGroupScopesOrSelfRefs(simplePlaced);
  assert.deepEqual(
    simplePlaced.map((row) => row.map((item) => ({ scope: item.scope, id: item.id, headers: item.headers }))),
    [
      [
        { scope: 'col', id: undefined, headers: undefined },
        { scope: 'col', id: undefined, headers: undefined },
        { scope: 'col', id: undefined, headers: undefined },
      ],
      [
        { scope: 'row', id: undefined, headers: undefined },
        { scope: undefined, id: undefined, headers: undefined },
        { scope: undefined, id: undefined, headers: undefined },
      ],
    ],
  );

  // 6. Ambiguous corner header (data both right and below) omits scope; bottom total row header gets row.
  const ambiguousRows: SlideTableRow[] = [
    { cells: [th('Corner'), td('Right')] },
    { cells: [td('Below'), td('Value')] },
    { cells: [th('Total'), td('100')] },
  ];
  const ambiguousPlaced = placeTableRows(ambiguousRows).placed;
  assertNoGroupScopesOrSelfRefs(ambiguousPlaced);
  assert.deepEqual(
    ambiguousPlaced.map((row) => row.map((item) => item.scope)),
    [
      [undefined, undefined],
      [undefined, undefined],
      ['row', undefined],
    ],
  );

  // 7. Empty corner td in row 0 still leaves Q1/Q2 as col headers.
  const emptyCornerRows: SlideTableRow[] = [
    { cells: [td(''), th('Q1'), th('Q2')] },
    { cells: [th('Latency'), td('12ms'), td('10ms')] },
  ];
  const emptyCornerPlaced = placeTableRows(emptyCornerRows).placed;
  assertNoGroupScopesOrSelfRefs(emptyCornerPlaced);
  assert.deepEqual(
    emptyCornerPlaced.map((row) => row.map((item) => item.scope)),
    [
      [undefined, 'col', 'col'],
      ['row', undefined, undefined],
    ],
  );

  // 8. Header-only table with no data cells omits scope, id, and headers everywhere.
  const headerOnlyRows: SlideTableRow[] = [
    { cells: [th('A'), th('B')] },
    { cells: [th('C'), th('D')] },
  ];
  const headerOnlyPlaced = placeTableRows(headerOnlyRows).placed;
  assertNoGroupScopesOrSelfRefs(headerOnlyPlaced);
  assert.deepEqual(
    headerOnlyPlaced.map((row) => row.map((item) => ({ scope: item.scope, id: item.id, headers: item.headers }))),
    [
      [
        { scope: undefined, id: undefined, headers: undefined },
        { scope: undefined, id: undefined, headers: undefined },
      ],
      [
        { scope: undefined, id: undefined, headers: undefined },
        { scope: undefined, id: undefined, headers: undefined },
      ],
    ],
  );

  // 9. Repeated mid-table spanning section with the same column span replaces earlier top spanning header and sub-headers.
  const repeatedSectionRows: SlideTableRow[] = [
    { cells: [th('2025', { colSpan: 2 })] },
    { cells: [th('Month'), th('Total')] },
    { cells: [td('Jan'), td('100')] },
    { cells: [th('2026', { colSpan: 2 })] },
    { cells: [th('Month'), th('Total')] },
    { cells: [td('Feb'), td('120')] },
  ];
  const repeatedSectionResult = placeTableRows(repeatedSectionRows, 'rep');
  assertNoGroupScopesOrSelfRefs(repeatedSectionResult.placed);
  assert.equal(repeatedSectionResult.headRowCount, 2);
  assert.deepEqual(
    repeatedSectionResult.placed.map((row) => row.map((item) => item.id)),
    [
      ['slide-table-rep-h-0-0'],
      ['slide-table-rep-h-1-0', 'slide-table-rep-h-1-1'],
      [undefined, undefined],
      ['slide-table-rep-h-3-0'],
      ['slide-table-rep-h-4-0', 'slide-table-rep-h-4-1'],
      [undefined, undefined],
    ],
  );
  assert.deepEqual(
    repeatedSectionResult.placed.map((row) => row.map((item) => item.headers)),
    [
      [undefined],
      [['slide-table-rep-h-0-0'], ['slide-table-rep-h-0-0']],
      [
        ['slide-table-rep-h-0-0', 'slide-table-rep-h-1-0'],
        ['slide-table-rep-h-0-0', 'slide-table-rep-h-1-1'],
      ],
      [undefined],
      [['slide-table-rep-h-3-0'], ['slide-table-rep-h-3-0']],
      [
        ['slide-table-rep-h-3-0', 'slide-table-rep-h-4-0'],
        ['slide-table-rep-h-3-0', 'slide-table-rep-h-4-1'],
      ],
    ],
  );
});

test('drops orphaned detailsContent inside malformed lists, quotes, callouts, and tables on slides and in table cells', () => {
  const orphanDetailsContent = (prefix: string): JSONContent => ({
    type: 'detailsContent',
    content: [
      paragraph(
        text(`${prefix} hidden text `),
        { type: 'nativeMention', attrs: { kind: 'person', id: `u-${prefix}` } },
      ),
      { type: 'image', attrs: { fileId: `f-${prefix}`, alt: `${prefix} file alt` } },
      { type: 'image', attrs: { src: `https://${prefix}.example/img.png`, alt: `${prefix} ext alt` } },
    ],
  });

  const trappedDetailsContent = (label: string): JSONContent => {
    const node: JSONContent = { type: 'detailsContent' };
    Object.defineProperty(node, 'content', {
      enumerable: true,
      get() {
        throw new Error(`orphaned detailsContent (${label}) must never be inspected`);
      },
    });
    return node;
  };

  const doc: JSONContent = {
    type: 'doc',
    content: [
      heading(1, 'Malformed containers'),
      {
        type: 'bulletList',
        content: [
          orphanDetailsContent('slide-ul'),
          trappedDetailsContent('slide-ul-trap'),
          { type: 'taskItem', attrs: { checked: true }, content: [paragraph(text('Wrong taskItem in bulletList'))] },
          { type: 'listItem', content: [paragraph(text('Valid bullet item'))] },
        ],
      },
      {
        type: 'orderedList',
        attrs: { start: 1 },
        content: [
          orphanDetailsContent('slide-ol'),
          trappedDetailsContent('slide-ol-trap'),
          { type: 'listItem', content: [paragraph(text('Valid ordered item'))] },
        ],
      },
      {
        type: 'taskList',
        content: [
          orphanDetailsContent('slide-tl'),
          trappedDetailsContent('slide-tl-trap'),
          { type: 'listItem', content: [paragraph(text('Wrong listItem in taskList'))] },
          { type: 'taskItem', attrs: { checked: true }, content: [paragraph(text('Valid task item'))] },
        ],
      },
      {
        type: 'bulletList',
        content: [orphanDetailsContent('slide-ul-only')],
      },
      {
        type: 'orderedList',
        content: [orphanDetailsContent('slide-ol-only')],
      },
      {
        type: 'taskList',
        content: [orphanDetailsContent('slide-tl-only')],
      },
      {
        type: 'blockquote',
        content: [
          orphanDetailsContent('slide-bq'),
          trappedDetailsContent('slide-bq-trap'),
          paragraph(text('Valid quote line')),
        ],
      },
      {
        type: 'callout',
        content: [
          orphanDetailsContent('slide-callout'),
          trappedDetailsContent('slide-callout-trap'),
          paragraph(text('Valid callout line')),
        ],
      },
      {
        type: 'table',
        content: [
          orphanDetailsContent('tbl-direct'),
          trappedDetailsContent('tbl-direct-trap'),
          {
            type: 'tableRow',
            content: [
              orphanDetailsContent('tr-direct'),
              trappedDetailsContent('tr-direct-trap'),
              {
                type: 'tableCell',
                content: [
                  {
                    type: 'bulletList',
                    content: [
                      orphanDetailsContent('cell-ul'),
                      trappedDetailsContent('cell-ul-trap'),
                      { type: 'taskItem', attrs: { checked: true }, content: [paragraph(text('Wrong cell taskItem in bulletList'))] },
                      { type: 'listItem', content: [paragraph(text('Valid cell bullet'))] },
                    ],
                  },
                  {
                    type: 'orderedList',
                    content: [
                      orphanDetailsContent('cell-ol'),
                      trappedDetailsContent('cell-ol-trap'),
                      { type: 'listItem', content: [paragraph(text('Valid cell ordered'))] },
                    ],
                  },
                  {
                    type: 'taskList',
                    content: [
                      orphanDetailsContent('cell-tl'),
                      trappedDetailsContent('cell-tl-trap'),
                      { type: 'listItem', content: [paragraph(text('Wrong cell listItem in taskList'))] },
                      { type: 'taskItem', attrs: { checked: false }, content: [paragraph(text('Valid cell task'))] },
                    ],
                  },
                  {
                    type: 'blockquote',
                    content: [orphanDetailsContent('cell-bq'), trappedDetailsContent('cell-bq-trap')],
                  },
                  {
                    type: 'callout',
                    content: [orphanDetailsContent('cell-callout'), trappedDetailsContent('cell-callout-trap')],
                  },
                  paragraph(text('Inline cell text'), orphanDetailsContent('cell-inline'), trappedDetailsContent('cell-inline-trap')),
                ],
              },
            ],
          },
        ],
      },
    ],
  };

  const slides = documentSlides('Deck', doc);
  assert.deepEqual(slides[0]!.blocks, [
    {
      kind: 'list',
      style: 'bullet',
      items: [{ blocks: [{ kind: 'paragraph', runs: [{ kind: 'text', text: 'Valid bullet item' }] }] }],
    },
    {
      kind: 'list',
      style: 'ordered',
      start: 1,
      items: [{ blocks: [{ kind: 'paragraph', runs: [{ kind: 'text', text: 'Valid ordered item' }] }] }],
    },
    {
      kind: 'list',
      style: 'task',
      items: [{ checked: true, blocks: [{ kind: 'paragraph', runs: [{ kind: 'text', text: 'Valid task item' }] }] }],
    },
    {
      kind: 'quote',
      blocks: [{ kind: 'paragraph', runs: [{ kind: 'text', text: 'Valid quote line' }] }],
    },
    {
      kind: 'quote',
      blocks: [{ kind: 'paragraph', runs: [{ kind: 'text', text: 'Valid callout line' }] }],
    },
    {
      kind: 'table',
      rows: [{
        cells: [{
          header: false,
          parts: [
            {
              kind: 'runs',
              runs: [
                { kind: 'text', text: 'Valid cell bullet' },
                { kind: 'break' },
                { kind: 'text', text: 'Valid cell ordered' },
              ],
            },
            {
              kind: 'taskList',
              items: [{ checked: false, parts: [{ kind: 'runs', runs: [{ kind: 'text', text: 'Valid cell task' }] }] }],
            },
            { kind: 'runs', runs: [{ kind: 'text', text: 'Inline cell text' }] },
          ],
        }],
      }],
    },
  ]);

  const serialized = JSON.stringify(slides);
  for (const prefix of [
    'slide-ul',
    'slide-ol',
    'slide-tl',
    'slide-ul-only',
    'slide-ol-only',
    'slide-tl-only',
    'slide-bq',
    'slide-callout',
    'tbl-direct',
    'tr-direct',
    'cell-ul',
    'cell-ol',
    'cell-tl',
    'cell-bq',
    'cell-callout',
    'cell-inline',
  ]) {
    for (const forbidden of [
      `${prefix} hidden text`,
      `u-${prefix}`,
      `f-${prefix}`,
      `${prefix} file alt`,
      `${prefix}.example`,
      `${prefix} ext alt`,
    ]) {
      assert.equal(serialized.includes(forbidden), false, `must not leak ${forbidden}`);
    }
  }
  for (const wrongKind of [
    'Wrong taskItem in bulletList',
    'Wrong listItem in taskList',
    'Wrong cell taskItem in bulletList',
    'Wrong cell listItem in taskList',
  ]) {
    assert.equal(serialized.includes(wrongKind), false, `must not project ${wrongKind}`);
  }
});

test('treats non-boolean open attrs (null, "true", 1) as closed without inspecting detailsContent and projects untitled open fold-outs inside table cells', () => {
  const hiddenBody = (prefix: string): JSONContent => ({
    type: 'detailsContent',
    content: [
      paragraph(
        text(`${prefix} hidden text `),
        { type: 'nativeMention', attrs: { kind: 'person', id: `u-${prefix}` } },
      ),
      { type: 'image', attrs: { fileId: `f-${prefix}`, alt: `${prefix} file alt` } },
      { type: 'image', attrs: { src: `https://${prefix}.example/pixel.png`, alt: `${prefix} ext alt` } },
    ],
  });

  const trappedBody = (label: string): JSONContent => {
    const node: JSONContent = { type: 'detailsContent' };
    Object.defineProperty(node, 'content', {
      enumerable: true,
      get() {
        throw new Error(`closed fold-out (${label}) must never inspect detailsContent`);
      },
    });
    return node;
  };

  const invalidOpenCases: Array<{ label: string; open: unknown }> = [
    { label: 'null', open: null },
    { label: 'string-true', open: 'true' },
    { label: 'number-one', open: 1 },
  ];

  const doc: JSONContent = {
    type: 'doc',
    content: [
      heading(1, 'Strict open attr and untitled open cell fold-outs'),
      ...invalidOpenCases.flatMap(({ label, open }) => ([
        {
          type: 'details',
          attrs: { open },
          content: [
            { type: 'detailsSummary', content: [text(`Slide open=${label}`)] },
            hiddenBody(`slide-open-${label}`),
          ],
        },
        {
          type: 'details',
          attrs: { open },
          content: [
            { type: 'detailsSummary', content: [text(`Slide trap=${label}`)] },
            trappedBody(`slide-${label}`),
          ],
        },
      ])),
      {
        type: 'table',
        content: [{
          type: 'tableRow',
          content: [
            {
              type: 'tableCell',
              content: invalidOpenCases.flatMap(({ label, open }) => ([
                {
                  type: 'details',
                  attrs: { open },
                  content: [
                    { type: 'detailsSummary', content: [text(`Cell open=${label}`)] },
                    hiddenBody(`cell-open-${label}`),
                  ],
                },
                {
                  type: 'details',
                  attrs: { open },
                  content: [
                    { type: 'detailsSummary', content: [text(`Cell trap=${label}`)] },
                    trappedBody(`cell-${label}`),
                  ],
                },
              ])),
            },
            {
              type: 'tableCell',
              content: [
                {
                  type: 'details',
                  attrs: { open: true },
                  content: [
                    {
                      type: 'detailsContent',
                      content: [
                        paragraph(text('Untitled open cell body without summary')),
                        { type: 'image', attrs: { fileId: 'f-cell-untitled-open', alt: 'Untitled cell diagram' } },
                        { type: 'image', attrs: { src: 'https://untitled-cell.example/chart.png', alt: 'Untitled cell chart' } },
                        { type: 'codeBlock', content: [text('const ok = true;')] },
                        {
                          type: 'taskList',
                          content: [{ type: 'taskItem', attrs: { checked: true }, content: [paragraph(text('Ready'))] }],
                        },
                      ],
                    },
                  ],
                },
                {
                  type: 'details',
                  attrs: { open: true },
                  content: [
                    { type: 'detailsSummary', content: [text('   ')] },
                    {
                      type: 'detailsContent',
                      content: [
                        paragraph(
                          text('Empty summary open body for '),
                          { type: 'nativeMention', attrs: { kind: 'person', id: 'u-open-cell' } },
                        ),
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        }],
      },
    ],
  };

  const slides = documentSlides('Deck', doc);
  assert.deepEqual(slides[0]!.blocks, [
    { kind: 'toggle', open: false, runs: [{ kind: 'text', text: 'Slide open=null' }] },
    { kind: 'toggle', open: false, runs: [{ kind: 'text', text: 'Slide trap=null' }] },
    { kind: 'toggle', open: false, runs: [{ kind: 'text', text: 'Slide open=string-true' }] },
    { kind: 'toggle', open: false, runs: [{ kind: 'text', text: 'Slide trap=string-true' }] },
    { kind: 'toggle', open: false, runs: [{ kind: 'text', text: 'Slide open=number-one' }] },
    { kind: 'toggle', open: false, runs: [{ kind: 'text', text: 'Slide trap=number-one' }] },
    {
      kind: 'table',
      rows: [{
        cells: [
          {
            header: false,
            parts: [
              { kind: 'toggle', open: false, runs: [{ kind: 'text', text: 'Cell open=null' }] },
              { kind: 'toggle', open: false, runs: [{ kind: 'text', text: 'Cell trap=null' }] },
              { kind: 'toggle', open: false, runs: [{ kind: 'text', text: 'Cell open=string-true' }] },
              { kind: 'toggle', open: false, runs: [{ kind: 'text', text: 'Cell trap=string-true' }] },
              { kind: 'toggle', open: false, runs: [{ kind: 'text', text: 'Cell open=number-one' }] },
              { kind: 'toggle', open: false, runs: [{ kind: 'text', text: 'Cell trap=number-one' }] },
            ],
          },
          {
            header: false,
            parts: [
              { kind: 'runs', runs: [{ kind: 'text', text: 'Untitled open cell body without summary' }] },
              { kind: 'image', fileId: 'f-cell-untitled-open', src: null, alt: 'Untitled cell diagram' },
              { kind: 'image', fileId: null, src: 'https://untitled-cell.example/chart.png', alt: 'Untitled cell chart' },
              { kind: 'code', text: 'const ok = true;' },
              {
                kind: 'taskList',
                items: [{ checked: true, parts: [{ kind: 'runs', runs: [{ kind: 'text', text: 'Ready' }] }] }],
              },
              {
                kind: 'runs',
                runs: [
                  { kind: 'text', text: 'Empty summary open body for ' },
                  { kind: 'mention', of: 'person', id: 'u-open-cell' },
                ],
              },
            ],
          },
        ],
      }],
    },
  ]);

  const serialized = JSON.stringify(slides);
  for (const { label } of invalidOpenCases) {
    for (const scope of ['slide', 'cell']) {
      const prefix = `${scope}-open-${label}`;
      for (const forbidden of [
        `${prefix} hidden text`,
        `u-${prefix}`,
        `f-${prefix}`,
        `${prefix} file alt`,
        `${prefix}.example`,
        `${prefix} ext alt`,
      ]) {
        assert.equal(serialized.includes(forbidden), false, `must not leak ${forbidden}`);
      }
    }
  }
});

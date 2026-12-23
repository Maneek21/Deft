/** A Figma, YouTube or Loom block: kept by a copy and an agent's edit, a plain link in every file, never made by an import. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { unzipSync } from 'fflate';
import { jsonToMarkdown, jsonToYDoc, yDocToJson } from '@deft/doc-schema';
import { applyOpsToJson } from '../src/lib/document-edit.js';
import { diffJson } from '../src/lib/document-diff.js';
import { expandExportJson } from '../src/lib/document-export.js';
import { buildDocxBuffer } from '../src/lib/document-export-docx.js';
import { replaceImagesExcept } from '../src/lib/document-images.js';
import { sanitizeImportedJson } from '../src/lib/document-import-sanitize.js';

type Json = Parameters<typeof jsonToYDoc>[0];
const VIDEO = 'dQw4w9WgXcQ';
const LINK = `https://www.youtube.com/watch?v=${VIDEO}&t=90s`;
const embed = (id = 'e1', name: string | null = 'Demo') => ({ type: 'image', attrs: { src: `deft-embed:youtube/${VIDEO}/90`, alt: name, title: null, fileId: null, id } });
const doc = (...content: Json[]): Json => yDocToJson(jsonToYDoc({ type: 'doc', content }));

test('a copy keeps an embed and still drops an image from another site', () => {
  const copied = replaceImagesExcept(doc(embed(), { type: 'image', attrs: { src: 'https://x.example/a.png', id: 'i1' } }), new Set());
  assert.equal(copied.content![0]!.attrs!.src, `deft-embed:youtube/${VIDEO}/90`);
  assert.equal(copied.content![1]!.type, 'paragraph');
  const bad = replaceImagesExcept({ type: 'doc', content: [{ type: 'image', attrs: { src: 'deft-embed:youtube/x', id: 'b' } }] }, new Set());
  assert.equal(bad.content![0]!.type, 'paragraph');
});

test('Markdown and Word files hold a plain link with the name', async () => {
  const prepared = await expandExportJson(doc(embed()), {
    mentionLabels: new Map(), meetingHeader: [], readableFileIds: new Set(), resolveTaskView: async () => [],
  });
  assert.equal(jsonToMarkdown(prepared), `[Demo](${LINK})`);
  const entries = unzipSync(new Uint8Array(await buildDocxBuffer({ title: 'T', content: prepared, images: new Map() })));
  const read = (name: string) => new TextDecoder().decode(entries[name]!);
  assert.match(read('word/document.xml'), /<w:hyperlink[\s\S]*Demo/);
  assert.match(read('word/_rels/document.xml.rels'), /youtube\.com\/watch\?v=dQw4w9WgXcQ&amp;t=90s/);
  assert.doesNotMatch(read('word/document.xml'), /deft-embed|Image not available/);
});

test('an imported file never makes an embed', () => {
  const { json, droppedRemoteImages } = sanitizeImportedJson({ type: 'doc', content: [embed()] });
  assert.equal(json.content![0]!.type, 'paragraph');
  assert.equal(json.content![0]!.content![0]!.marks![0]!.attrs!.href, LINK);
  assert.equal(droppedRemoteImages, 0);
});

test('an agent that writes back the link it read keeps the embed; another text replaces it', () => {
  const now = doc(embed());
  const shown = jsonToMarkdown(now);
  assert.equal(shown, `[Demo](${LINK})`);
  for (const read of [undefined, now.content![0]!]) {
    const op = (markdown: string) => applyOpsToJson(now, [{ op: 'replace', block_id: 'e1', markdown, ...(read ? { read } : {}) }]);
    assert.equal(op(shown).json.content![0]!.attrs!.src, `deft-embed:youtube/${VIDEO}/90`);
    assert.equal(op('Watch the demo').json.content![0]!.type, 'paragraph');
  }
  // A link an agent adds is a link.
  const added = applyOpsToJson(now, [{ op: 'append', markdown: `[Demo](${LINK})` }]);
  assert.equal(added.json.content![1]!.type, 'paragraph');
});

test('history shows an embed by its name and address', () => {
  const [change] = diffJson(doc({ type: 'paragraph', attrs: { id: 'p' } }), doc({ type: 'paragraph', attrs: { id: 'p' } }, embed()));
  assert.equal(change!.change, 'added');
  assert.equal(change!.after_text, `Demo: ${LINK}`);
});

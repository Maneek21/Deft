/** A Figma, YouTube or Loom block: kept by a copy and an agent's edit, a plain link in every file, never made by an import. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { unzipSync } from 'fflate';
import { jsonToMarkdown, jsonToYDoc, markdownToJson, yDocToJson } from '@deft/doc-schema';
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

const text = (value: string): Json => ({ type: 'paragraph', content: [{ type: 'text', text: value }] });
const callout = (...content: Json[]): Json => ({ type: 'callout', attrs: { id: 'c1' }, content });
const toggle = (...content: Json[]): Json => ({ type: 'details', attrs: { id: 't1', open: true }, content: [
  { type: 'detailsSummary', content: [{ type: 'text', text: 'More' }] }, { type: 'detailsContent', content },
] });
const imagesIn = (json: Json): unknown[] => [...(json.type === 'image' ? [json.attrs!.alt] : []), ...(json.content ?? []).flatMap(imagesIn)];
const replace = (now: Json, id: string, markdown: string, read?: Json) => applyOpsToJson(now, [{ op: 'replace', block_id: id, markdown, ...(read ? { read } : {}) }]);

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

test('inside a callout and a toggle both files hold the plain link too', async () => {
  const prepared = await expandExportJson(doc(callout(text('Look'), embed('a', 'In a callout')), toggle(embed('b', 'In a toggle'))), {
    mentionLabels: new Map(), meetingHeader: [], readableFileIds: new Set(), resolveTaskView: async () => [],
  });
  const markdown = jsonToMarkdown(prepared);
  const entries = unzipSync(new Uint8Array(await buildDocxBuffer({ title: 'T', content: prepared, images: new Map() })));
  const word = new TextDecoder().decode(entries['word/document.xml']!);
  for (const name of ['In a callout', 'In a toggle']) {
    assert.ok(markdown.includes(name));
    assert.match(word, new RegExp(`<w:hyperlink(?:(?!</w:hyperlink>)[\\s\\S])*${name}`));
  }
  assert.equal(markdown.split('youtube.com/watch').length, 3);
  assert.doesNotMatch(markdown + word, /deft-embed|data-name|Image not available|!\[/);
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

test('an agent that repeats the link of an embed a person renamed changes nothing', () => {
  const read = doc(embed('e1', 'Demo')).content![0]!;
  const now = doc(embed('e1', 'New name'));
  const same = replace(now, 'e1', `[Demo](${LINK})`, read);
  assert.deepEqual(same.conflictBlockIds, []);
  assert.deepEqual(same.json, now);
  // Another text for a block that changed meanwhile is a conflict, as for any block.
  assert.deepEqual(replace(now, 'e1', 'Watch the demo', read).conflictBlockIds, ['e1']);
});

test('an agent that edits the text around an embed in a callout, a toggle or a list keeps the embed, renamed or not', () => {
  const list = (...content: Json[]): Json => ({ type: 'bulletList', attrs: { id: 'l1' }, content: [{ type: 'listItem', content }] });
  for (const [id, block] of [['c1', callout], ['t1', toggle], ['l1', list]] as const) {
    const was = doc(block(text('Look at this'), embed('e1', 'Demo [1] *a*')));
    const shown = jsonToMarkdown(was);
    const agent = shown.replace('Look at this', 'Watch this');
    assert.notEqual(agent, shown);
    for (const read of [undefined, was.content![0]!]) {
      const same = replace(was, id, shown, read);
      assert.deepEqual([imagesIn(same.json), same.conflictBlockIds], [['Demo [1] *a*'], []], id);
      const edited = replace(was, id, agent, read);
      assert.deepEqual([imagesIn(edited.json), edited.conflictBlockIds], [['Demo [1] *a*'], []], id);
      assert.match(JSON.stringify(edited.json), /Watch this/);
    }
    const renamed = replace(doc(block(text('Look at this'), embed('e1', 'New name'))), id, agent, was.content![0]!);
    assert.deepEqual([imagesIn(renamed.json), renamed.conflictBlockIds], [['New name'], []], id);
    assert.match(JSON.stringify(renamed.json), /Watch this/);
  }
});

test('an agent adds no embed beside one, with a second link or our own HTML', () => {
  const now = doc(callout(embed('e1', 'Demo')));
  const line = `<p data-deft-embed="youtube/${VIDEO}/90" data-name="Demo"><a href="${LINK}">Demo</a></p>`;
  const twice = replace(now, 'c1', `<div data-callout="" data-emoji="💡">${line}${line}</div>`, now.content![0]!);
  assert.deepEqual(imagesIn(twice.json), ['Demo']);
  const added = applyOpsToJson(now, [{ op: 'append', markdown: line }, { op: 'append', markdown: `![Demo](deft-embed:youtube/${VIDEO})` }]);
  assert.deepEqual(imagesIn(added.json), ['Demo']);
  assert.deepEqual(imagesIn(markdownToJson(line)), []);
});

test('history shows an embed by its name and address', () => {
  const [change] = diffJson(doc({ type: 'paragraph', attrs: { id: 'p' } }), doc({ type: 'paragraph', attrs: { id: 'p' } }, embed()));
  assert.equal(change!.change, 'added');
  assert.equal(change!.after_text, `Demo: ${LINK}`);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { jsonToYDoc, yDocToJson, jsonToMarkdown } from '@deft/doc-schema';
import { replaceImagesExcept } from '../src/lib/document-images.js';
const fileId = 'invented-local-file';
const signed = 'https://invented-files.example.test/private.png?token=invented-secret&expires=60';
const image = { type: 'doc', content: [{ type: 'image', attrs: { fileId, src: signed, alt: 'Invented' } }] };
test('canonical Yjs round trip strips delivery credentials from a fileId image', () => {
  const doc = jsonToYDoc(image);
  try {
    const saved = JSON.stringify(yDocToJson(doc));
    assert.ok(saved.includes(fileId));
    assert.doesNotMatch(saved, /https?:|invented-secret|expires=/);
  } finally { doc.destroy(); }
});
test('copying an allowed fileId image strips its signed delivery source', () => {
  const saved = JSON.stringify(replaceImagesExcept(image, new Set([fileId])));
  assert.ok(saved.includes(fileId));
  assert.doesNotMatch(saved, /https?:|invented-secret|expires=/);
});
test('copying an image without attachment permission drops its source and file id', () => {
  const saved = JSON.stringify(replaceImagesExcept(image, new Set()));
  assert.doesNotMatch(saved, /https?:|invented-secret|expires=|invented-local-file/);
  assert.match(saved, /Image not available/);
});
test('Markdown export uses the stable file identity without delivery credentials', () => {
  const markdown = jsonToMarkdown(image);
  assert.ok(markdown.includes(fileId));
  assert.doesNotMatch(markdown, /https?:|invented-secret|expires=/);
});

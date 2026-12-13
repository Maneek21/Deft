import assert from 'node:assert/strict';
import test from 'node:test';
import { unzipSync } from 'fflate';
import { buildDocxBuffer } from '../src/lib/document-export-docx.js';

test('Word export replaces missing pictures without including their source addresses', async () => {
  const parts = unzipSync(await buildDocxBuffer({
    title: 'Field notes',
    content: { type: 'doc', content: [
      { type: 'image', attrs: { fileId: 'missing', src: 'https://pictures.example/one.png' } },
      { type: 'image', attrs: { fileId: 'missing-alt', src: 'https://pictures.example/two.png', alt: 'Site map' } },
    ] },
    images: new Map(),
  }));
  const document = Buffer.from(parts['word/document.xml']!).toString();
  const links = Buffer.from(parts['word/_rels/document.xml.rels']!).toString();
  assert.equal(document.includes('pictures.example'), false, 'no address in the page text');
  assert.equal(links.includes('pictures.example'), false, 'no external image link');
  assert.match(document, /\[Image not available\]/);
  assert.match(document, /\[Image not available: Site map\]/);
});

test('Word export embeds an available picture', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const parts = unzipSync(await buildDocxBuffer({
    title: 'Field notes',
    content: { type: 'doc', content: [{ type: 'image', attrs: { fileId: 'map', alt: 'Site map' } }] },
    images: new Map([['map', { data: png, type: 'png', width: 1, height: 1 }]]),
  }));
  const document = Buffer.from(parts['word/document.xml']!).toString();
  assert.match(document, /<a:blip\b[^>]*r:embed=/);
  assert.doesNotMatch(document, /Image not available/);
  assert.ok(Object.entries(parts).some(([name, data]) => name.startsWith('word/media/') && png.equals(data)));
});

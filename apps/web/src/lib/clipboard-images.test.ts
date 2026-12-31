import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clipboardImageFiles, hasClipboardImagePaste } from './clipboard-images';

type FakeItem = {
  type: string;
  getAsFile: () => File | null;
};

function makeImageFile(name = 'clip.png', type = 'image/png'): File {
  return new File([new Uint8Array([137, 80, 78, 71])], name, { type });
}

function makeClipboard(options: {
  plain?: string;
  html?: string;
  items?: FakeItem[];
  files?: File[];
  getData?: (format: string) => string;
  omitGetData?: boolean;
}): DataTransfer {
  const values = new Map<string, string>();
  if (options.plain !== undefined) values.set('text/plain', options.plain);
  if (options.html !== undefined) values.set('text/html', options.html);
  const data: Record<string, unknown> = {
    items: options.items ?? [],
    files: options.files ?? [],
  };
  if (!options.omitGetData) {
    data.getData = options.getData ?? ((format: string) => values.get(format) ?? '');
  }
  return data as unknown as DataTransfer;
}

test('treats mixed text/plain + text/html + image/png as a text paste', () => {
  const img = makeImageFile('cells.png');
  const data = makeClipboard({
    plain: 'Region\tRevenue\nNorth\t420',
    html: '<table><tr><td>Region</td><td>Revenue</td></tr><tr><td>North</td><td>420</td></tr></table>',
    items: [
      { type: 'text/plain', getAsFile: () => null },
      { type: 'text/html', getAsFile: () => null },
      { type: 'image/png', getAsFile: () => img },
    ],
    files: [img],
  });
  assert.equal(hasClipboardImagePaste(data), false);
  assert.deepEqual(clipboardImageFiles(data), []);
});

test('treats text/plain filename + image/png without text/html as an image paste', () => {
  const img = makeImageFile('photo.png');
  const data = makeClipboard({
    plain: 'photo.png',
    items: [
      { type: 'text/plain', getAsFile: () => null },
      { type: 'image/png', getAsFile: () => img },
    ],
    files: [img],
  });
  assert.equal(hasClipboardImagePaste(data), true);
  assert.deepEqual(clipboardImageFiles(data), [img]);
});

test('treats text/plain filename + whitespace-only text/html + image/png as an image paste', () => {
  const img = makeImageFile('photo.png');
  const data = makeClipboard({
    plain: 'photo.png',
    html: '  \n\t ',
    items: [
      { type: 'text/plain', getAsFile: () => null },
      { type: 'text/html', getAsFile: () => null },
      { type: 'image/png', getAsFile: () => img },
    ],
    files: [img],
  });
  assert.equal(hasClipboardImagePaste(data), true);
  assert.deepEqual(clipboardImageFiles(data), [img]);
});

test('treats text/html <img> + image/png without text/plain as an image paste', () => {
  const img = makeImageFile('copied.png');
  const data = makeClipboard({
    html: '<img src="https://example.test/photo.png" alt="Photo">',
    items: [
      { type: 'text/html', getAsFile: () => null },
      { type: 'image/png', getAsFile: () => img },
    ],
    files: [img],
  });
  assert.equal(hasClipboardImagePaste(data), true);
  assert.deepEqual(clipboardImageFiles(data), [img]);
});

test('treats whitespace-only text/plain + image/png as an image paste', () => {
  const img = makeImageFile('blank-text.png');
  const data = makeClipboard({
    plain: '  \t\r\n ',
    items: [
      { type: 'text/plain', getAsFile: () => null },
      { type: 'image/png', getAsFile: () => img },
    ],
    files: [img],
  });
  assert.equal(hasClipboardImagePaste(data), true);
  assert.deepEqual(clipboardImageFiles(data), [img]);
});

test('treats whitespace-only text/plain + text/html + image/png as an image paste', () => {
  const img = makeImageFile('blank-plain-html.png');
  const data = makeClipboard({
    plain: '  \t\r\n ',
    html: '<img src="https://example.test/photo.png" alt="Photo">',
    items: [
      { type: 'text/plain', getAsFile: () => null },
      { type: 'text/html', getAsFile: () => null },
      { type: 'image/png', getAsFile: () => img },
    ],
    files: [img],
  });
  assert.equal(hasClipboardImagePaste(data), true);
  assert.deepEqual(clipboardImageFiles(data), [img]);
});

test('extracts pure image/png files from clipboard items and skips non-images', () => {
  const first = makeImageFile('one.png');
  const second = makeImageFile('two.webp', 'image/webp');
  const pdf = new File(['%PDF'], 'doc.pdf', { type: 'application/pdf' });
  const data = makeClipboard({
    items: [
      { type: 'image/png', getAsFile: () => first },
      { type: 'application/pdf', getAsFile: () => pdf },
      { type: 'image/webp', getAsFile: () => second },
    ],
  });
  assert.equal(hasClipboardImagePaste(data), true);
  assert.deepEqual(clipboardImageFiles(data), [first, second]);
});

test('falls back to clipboard files when items are empty or item.getAsFile returns null', () => {
  const directImg = makeImageFile('direct.png');
  const pdf = new File(['%PDF'], 'spec.pdf', { type: 'application/pdf' });
  const filesOnly = makeClipboard({
    items: [],
    files: [pdf, directImg],
  });
  assert.equal(hasClipboardImagePaste(filesOnly), true);
  assert.deepEqual(clipboardImageFiles(filesOnly), [directImg]);

  const fallbackImg = makeImageFile('fallback.png');
  const nullItemFile = makeClipboard({
    items: [{ type: 'image/png', getAsFile: () => null }],
    files: [fallbackImg],
  });
  assert.equal(hasClipboardImagePaste(nullItemFile), true);
  assert.deepEqual(clipboardImageFiles(nullItemFile), [fallbackImg]);
});

test('returns false and empty array for null, undefined, and non-image clipboards', () => {
  assert.equal(hasClipboardImagePaste(null), false);
  assert.equal(hasClipboardImagePaste(undefined), false);
  assert.deepEqual(clipboardImageFiles(null), []);
  assert.deepEqual(clipboardImageFiles(undefined), []);

  const pdf = new File(['%PDF'], 'notes.pdf', { type: 'application/pdf' });
  const nonImage = makeClipboard({
    items: [{ type: 'application/pdf', getAsFile: () => pdf }],
    files: [pdf],
  });
  assert.equal(hasClipboardImagePaste(nonImage), false);
  assert.deepEqual(clipboardImageFiles(nonImage), []);
});

test('handles throwing or missing getData safely without blocking image pastes', () => {
  const img = makeImageFile('safe.png');
  const throwingWithImage = makeClipboard({
    getData: () => {
      throw new Error('Clipboard read blocked');
    },
    items: [{ type: 'image/png', getAsFile: () => img }],
  });
  assert.equal(hasClipboardImagePaste(throwingWithImage), true);
  assert.deepEqual(clipboardImageFiles(throwingWithImage), [img]);

  const throwingEmpty = makeClipboard({
    getData: () => {
      throw new Error('Clipboard read blocked');
    },
  });
  assert.equal(hasClipboardImagePaste(throwingEmpty), false);
  assert.deepEqual(clipboardImageFiles(throwingEmpty), []);

  const missingGetData = makeClipboard({
    omitGetData: true,
    files: [img],
  });
  assert.equal(hasClipboardImagePaste(missingGetData), true);
  assert.deepEqual(clipboardImageFiles(missingGetData), [img]);
});

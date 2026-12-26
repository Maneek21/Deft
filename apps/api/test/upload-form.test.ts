// The streamed form reader (lib/upload-form.ts) reads a form as
// Request.formData() does, whatever the pieces it arrives in.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readUploadForm, UploadFormTooLargeError, UploadFormUnreadableError } from '../src/lib/upload-form.js';

const B = '----form7Boundary';
const TYPE = `multipart/form-data; boundary=${B}`;
type Entry = { name: string; type: string; bytes: string } | null;

function inPieces(body: Buffer, size: () => number): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= body.length) return controller.close();
      const end = Math.min(body.length, at + Math.max(1, size()));
      controller.enqueue(new Uint8Array(body.subarray(at, end)));
      at = end;
    },
  });
}

/** Every `file` entry, or 'unreadable'. */
async function streamed(body: Buffer, size: () => number, type = TYPE): Promise<Entry[] | 'unreadable'> {
  const entries: Entry[] = [];
  try {
    await readUploadForm(inPieces(body, size), type, {
      field: 'file', maxBytes: 1024 * 1024,
      onEntry: async (file, bytes) => {
        if (!file) { entries.push(null); return; }
        const parts: Buffer[] = [];
        for await (const chunk of bytes) parts.push(Buffer.from(chunk));
        entries.push({ ...file, bytes: Buffer.concat(parts).toString('hex') });
      },
    });
  } catch (error) {
    if (error instanceof UploadFormUnreadableError) return 'unreadable';
    throw error;
  }
  return entries;
}

async function whole(body: Buffer, type = TYPE): Promise<Entry[] | 'unreadable'> {
  let form: FormData;
  try {
    form = await new Response(new Uint8Array(body), { headers: { 'Content-Type': type } }).formData();
  } catch { return 'unreadable'; }
  return Promise.all(form.getAll('file').map(async (value) => (typeof value === 'string' ? null
    : { name: value.name, type: value.type, bytes: Buffer.from(await value.arrayBuffer()).toString('hex') })));
}

const part = (headers: string, content: string | Buffer) => Buffer.concat([
  Buffer.from(`--${B}\r\n${headers}\r\n\r\n`), Buffer.from(content as string), Buffer.from('\r\n')]);
const form = (...parts: Buffer[]) => Buffer.concat([...parts, Buffer.from(`--${B}--\r\n`)]);
const named = (filename: string, more = '') => `Content-Disposition: form-data; name="file"; filename="${filename}"${more}`;

const NEAR = `one\r\n--${B.slice(0, -1)}\r\n\r\n--\r\r\n-`;
const CASES: Record<string, Buffer> = {
  'one file': form(part(named('a.txt', '\r\nContent-Type: Text/Plain; charset=UTF-8'), 'hello')),
  'no type': form(part(named('a.txt'), 'hello')),
  'an empty file': form(part(named('empty'), '')),
  'an empty file name': form(part(named(''), 'x')),
  'bytes that look like the line between parts': form(part(named('near'), NEAR)),
  'odd letters': form(part(named('Zürich – 東京 %22q%22 100%25 a\\b/../c;d.txt'), 'x')),
  'file name not UTF-8': form(part(named('x'), 'x')).fill(0xff, 80, 81),
  'plain values around it': form(part('Content-Disposition: form-data; name="note"', 'n'.repeat(5000)), part(named('a'), 'x'), part('Content-Disposition: form-data; name="z"', '')),
  'two files': form(part(named('a'), 'first'), part(named('b'), 'second')),
  'a plain value named file': form(part(named('a'), 'first'), part('Content-Disposition: form-data; name="file"', 'text')),
  'another field': form(part('Content-Disposition: form-data; name="picture"; filename="a"', 'x')),
  'base64': form(part(named('a.bin', '\r\nContent-Transfer-Encoding: base64'), Buffer.from('some bytes in base64').toString('base64').replace(/(.{7})/g, '$1\r\n'))),
  'headers in another order': form(part(`X-Other: 1\r\ncontent-type: image/PNG\r\n${named('p.png').toLowerCase()}`, 'x')),
  'line ends around the form': Buffer.concat([Buffer.from('\r\n\r\n'), form(part(named('a'), 'x')), Buffer.from('\r\n')]),
  'no last line end': form(part(named('a'), 'x')).subarray(0, -2),
  'no entries': form(),
  'empty body': Buffer.alloc(0),
  'no headers': form(Buffer.from(`--${B}\r\n\r\nx\r\n`)),
  'no name': form(part('Content-Type: text/plain', 'x')),
  'ended early': form(part(named('a'), 'some content')).subarray(0, -20),
  'another line between parts': Buffer.from(form(part(named('a'), 'x')).toString('latin1').replaceAll(B, `${B.slice(0, -1)}Z`), 'latin1'),
};

for (const [name, body] of Object.entries(CASES)) {
  test(`a form in pieces reads as it does whole: ${name}`, async () => {
    const expected = await whole(body);
    for (const size of [1, 2, 3, 7, 64, 1 << 20]) assert.deepEqual(await streamed(body, () => size), expected, `pieces of ${size}`);
  });
}

// Node's own reader refuses these in version 22 and reads them in 24; no browser sends them.
for (const [name, body] of Object.entries({
  'words before the form': Buffer.concat([Buffer.from('words\r\n'), form(part(named('a'), 'x'))]),
  'words after the form': Buffer.concat([form(part(named('a'), 'x')), Buffer.from('words')]),
})) {
  test(`${name} are refused`, async () => {
    for (const size of [1, 7, 1 << 20]) assert.equal(await streamed(body, () => size), 'unreadable');
  });
}

test('forms cut into random pieces read as they do whole', async () => {
  let seed = 7;
  const random = (below: number) => { seed = (seed * 48271) % 2147483647; return seed % below; };
  const bits = ['\r', '\n', '\r\n', '-', '--', `\r\n--${B.slice(0, 9)}`, 'text', '\0', '\r\n--'];
  for (let round = 0; round < 300; round += 1) {
    const content = Array.from({ length: random(40) }, () => bits[random(bits.length)]).join('');
    let body = form(part(named(`f${round}`), content), ...(random(3) ? [] : [part(named('second'), content)]));
    if (random(5) === 0) body = body.subarray(0, random(body.length));
    assert.deepEqual(await streamed(body, () => 1 + random(30)), await whole(body), `round ${round}`);
  }
});

test('the boundary may be quoted, and a form without one is unreadable', async () => {
  const body = CASES['one file']!;
  for (const type of [`multipart/form-data; boundary="${B}"`, `Multipart/Form-Data; charset=utf-8; boundary=${B}`]) {
    assert.deepEqual(await streamed(body, () => 9, type), await whole(body));
  }
  assert.equal(await streamed(body, () => 9, 'multipart/form-data'), 'unreadable');
});

test('a body over the limit is told so, whatever else is wrong with it', async () => {
  const over = Buffer.alloc(1024 * 1024 + 1, 'a');
  for (const type of [TYPE, 'multipart/form-data', 'text/plain', '']) {
    await assert.rejects(streamed(over, () => 65_536, type), UploadFormTooLargeError);
  }
});

test('part headers past 64 KB are not collected', async () => {
  const body = form(part(named('a', `\r\nX-Long: ${'h'.repeat(70 * 1024)}`), 'x'));
  assert.equal(await streamed(body, () => 65_536), 'unreadable');
});

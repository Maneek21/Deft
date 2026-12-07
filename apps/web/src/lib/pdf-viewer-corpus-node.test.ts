import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CORPUS, hostilePdf, type CorpusCase } from '../../test/fixtures/pdf-corpus/corpus';

// The corpus, checked against the pinned pdf.js itself in Node (no browser, no frame): each
// case reaches the pdf.js path it is meant to. A notice case raises the warning the frame's
// worker channel counts (worker-prelude.js); a picture case decodes to the pixels the
// browser test samples; the assets each case asks for come from the same map the parent
// answers from. The browser test (pdf-viewer-corpus.test.ts) then proves the frame paints
// them, under the app's CSP.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const pkg = path.dirname(require.resolve('pdfjs-dist/package.json'));

const IMAGE_FAILURES = [
  'Warning: Image exceeded maximum allowed size and was removed.',
  'Warning: Unable to decode inline image: ',
  'Warning: Unable to decode image ',
  'Warning: getOperatorList - ignoring XObject: ',
  'Warning: getTransferableImage - failed: ',
  'Warning: Invalid stream: ',
  'Warning: Filter "',
];

// The modern build uses Uint8Array's base64/hex methods, which every browser the viewer
// targets has; Node 24 lacks some of them. Test-only stand-ins (the frame never runs this).
{
  const proto = Uint8Array.prototype as unknown as Record<string, unknown>;
  const ctor = Uint8Array as unknown as Record<string, unknown>;
  proto.toHex ??= function toHex(this: Uint8Array) { return Buffer.from(this).toString('hex'); };
  proto.toBase64 ??= function toBase64(this: Uint8Array) { return Buffer.from(this).toString('base64'); };
  ctor.fromBase64 ??= (text: string) => new Uint8Array(Buffer.from(text, 'base64'));
  ctor.fromHex ??= (text: string) => new Uint8Array(Buffer.from(text, 'hex'));
  for (const Kind of [Map, WeakMap] as unknown as Array<{ prototype: Record<string, unknown> }>) {
    Kind.prototype.getOrInsert ??= function getOrInsert(this: Map<unknown, unknown>, key: unknown, value: unknown) {
      if (!this.has(key)) this.set(key, value);
      return this.get(key);
    };
    Kind.prototype.getOrInsertComputed ??= function getOrInsertComputed(this: Map<unknown, unknown>, key: unknown, make: (k: unknown) => unknown) {
      if (!this.has(key)) this.set(key, make(key));
      return this.get(key);
    };
  }
}

type Pdfjs = typeof import('pdfjs-dist');
let pdfjs: Pdfjs | null = null;
async function load(): Promise<Pdfjs> {
  if (pdfjs) return pdfjs;
  pdfjs = await import(pathToFileURL(path.join(pkg, 'build/pdf.mjs')).href) as Pdfjs;
  pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(path.join(pkg, 'build/pdf.worker.mjs')).href;
  return pdfjs;
}

/** Every asset any document in this file asked for (WASM modules load once per worker). */
const everAsked = new Set<string>();
const DIRS: Record<string, string> = { wasmUrl: 'wasm', standardFontDataUrl: 'standard_fonts', cMapUrl: 'cmaps' };

async function run(bytes: Buffer, raw: boolean) {
  const lib = await load();
  const asked: string[] = [];
  class Factory {
    async fetch({ kind, filename }: { kind: string; filename: string }) {
      asked.push(filename);
      everAsked.add(filename);
      return new Uint8Array(readFileSync(path.join(pkg, DIRS[kind], filename)));
    }
  }
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { if (typeof args[0] === 'string') warnings.push(args[0]); };
  try {
    const task = lib.getDocument({
      data: new Uint8Array(bytes), useWasm: true, BinaryDataFactory: Factory, useWorkerFetch: false,
      cMapUrl: 'deft-asset:cMapUrl/', cMapPacked: true, standardFontDataUrl: 'deft-asset:standardFontDataUrl/', wasmUrl: 'deft-asset:wasmUrl/',
      isOffscreenCanvasSupported: false, isImageDecoderSupported: false, useSystemFonts: false, enableXfa: false,
      maxImageSize: raw ? 16_000_000 : 40_000_000, stopAtErrors: false,
    } as Parameters<Pdfjs['getDocument']>[0]);
    const doc = await task.promise;
    const page = await doc.getPage(1);
    const ops = await page.getOperatorList();
    const text = (await page.getTextContent()).items.map((i) => ('str' in i ? i.str : '')).join('');
    const images: Array<{ width: number; height: number; kind: number; data: Uint8ClampedArray | Uint8Array }> = [];
    for (let i = 0; i < ops.fnArray.length; i += 1) {
      const fn = ops.fnArray[i];
      if (fn === lib.OPS.paintImageXObject) {
        const id = ops.argsArray[i][0] as string;
        const objs = (id.startsWith('g_') ? page.commonObjs : page.objs) as unknown as { get: (id: string, done: (value: unknown) => void) => void };
        const obj = await new Promise((resolve) => { objs.get(id, resolve); }) as typeof images[number];
        images.push(obj);
      } else if (fn === lib.OPS.paintImageMaskXObject) {
        // A mask arrives as an object id; its data is 1 bit per pixel, rows padded to bytes.
        const ref = ops.argsArray[i][0] as { data: string };
        const mask = await new Promise((resolve) => { (page.objs as unknown as { get: (id: string, done: (value: unknown) => void) => void }).get(ref.data, resolve); }) as typeof images[number];
        images.push({ width: mask.width, height: mask.height, data: mask.data, kind: -1 });
      }
    }
    await task.destroy();
    return { warnings, asked, text, images, failures: warnings.filter((w) => IMAGE_FAILURES.some((f) => w.startsWith(f))) };
  } finally {
    console.warn = original;
  }
}

/** The colour at a point of an image drawn by `cm` [a 0 0 d e f], as decoded by pdf.js. */
function sample(image: { width: number; height: number; kind: number; data: Uint8ClampedArray | Uint8Array }, u: number, v: number): number[] {
  const x = Math.min(image.width - 1, Math.floor(u * image.width));
  const y = Math.min(image.height - 1, Math.floor(v * image.height));
  if (image.kind === 3) return [...image.data.slice((y * image.width + x) * 4, (y * image.width + x) * 4 + 3)]; // RGBA_32BPP
  if (image.kind === 2) return [...image.data.slice((y * image.width + x) * 3, (y * image.width + x) * 3 + 3)]; // RGB_24BPP
  if (image.kind === 1 || image.kind === -1) { // GRAYSCALE_1BPP or a mask: 1 bit per pixel, rows padded to bytes
    const rowBytes = (image.width + 7) >> 3;
    const bit = (image.data[y * rowBytes + (x >> 3)] >> (7 - (x & 7))) & 1;
    return [bit, bit, bit];
  }
  throw new Error(`image kind ${image.kind}`);
}

const byName = (name: string): CorpusCase => {
  const found = CORPUS.find((c) => c.name === name);
  assert.ok(found, name);
  return found;
};

test('every notice case raises one of the counted image-failure warnings, on its path', async () => {
  for (const c of CORPUS.filter((x) => x.expect.notice)) {
    const result = await run(c.pdf(), c.expect.raw === true);
    assert.ok(result.failures.length > 0, `${c.name}: ${JSON.stringify(result.warnings)}`);
    if (c.expect.warning) assert.ok(result.failures.some((w) => w.startsWith(`Warning: ${c.expect.warning}`)), `${c.name}: ${JSON.stringify(result.failures)}`);
  }
});

test('the picture cases decode to the colours the browser test samples, with no counted warning', async () => {
  const red = [255, 0, 0];
  const blue = [0, 0, 255];
  for (const name of ['a JPEG photo', 'a JPEG 2000 photo', 'an image with an ICC profile']) {
    const result = await run(byName(name).pdf(), false);
    assert.deepEqual(result.failures, [], name);
    assert.equal(result.images.length, 1, name);
    const near = (got: number[], want: number[]) => got.every((v, i) => Math.abs(v - want[i]) <= 24);
    assert.ok(near(sample(result.images[0], 0.25, 0.5), red), `${name} left: ${sample(result.images[0], 0.25, 0.5)}`);
    assert.ok(near(sample(result.images[0], 0.75, 0.5), blue), `${name} right: ${sample(result.images[0], 0.75, 0.5)}`);
  }
  for (const name of ['a CCITT Group 4 scan', 'a JBIG2 scan', 'a 1-bit image mask']) {
    const result = await run(byName(name).pdf(), false);
    assert.deepEqual(result.failures, [], name);
    assert.equal(result.images.length, 1, name);
    // 1 bit per pixel: the square's centre is 0 (black, or painted for the mask) and a corner 1.
    const centre = sample(result.images[0], 0.5, 0.5)[0];
    const corner = sample(result.images[0], 0.05, 0.05)[0];
    assert.deepEqual([centre, corner], [0, 1], name);
  }
});

test('the scans decode: 35 MP on the default path; 20 MP with raw pixels decodes or is counted', async () => {
  const scan35 = await run(byName('a 600 dpi A4 scan (35 MP) on the default path').pdf(), false);
  assert.deepEqual(scan35.failures, []);
  assert.equal(scan35.images.length, 1);
  const raw20 = await run(byName('a 20 MP image with raw pixels').pdf(), true);
  assert.ok(raw20.failures.length > 0 || raw20.images.length === 1, JSON.stringify(raw20.warnings));
});

test('the assets each case asks for come from the shipped map', async () => {
  // In Node one fake worker serves every document and keeps each WASM module once loaded, so
  // this checks the union; the browser test (one worker per document) checks each case.
  for (const c of CORPUS) await run(c.pdf(), c.expect.raw === true);
  const asked = everAsked;
  for (const c of CORPUS) for (const name of c.expect.assets ?? []) assert.ok(asked.has(name), `${c.name}: ${name} never asked (${[...asked].join(', ')})`);
  // Condition 6 (7 Dec): qcms_bg.wasm ships only if the corpus asks for it. Nothing does,
  // not even the ICC-based image (useWorkerFetch is off), so it is not shipped.
  assert.equal(asked.has('qcms_bg.wasm'), false);
  const manifest = JSON.parse(readFileSync(path.join(web, 'public/pdf-viewer/6.5.438/assets.json'), 'utf8')) as { assets: Record<string, Record<string, string>> };
  const shipped = new Set(Object.values(manifest.assets).flatMap((m) => Object.keys(m)));
  for (const name of asked) assert.ok(shipped.has(name), `${name} is asked but not shipped`);
});

test('the text cases hold their text', async () => {
  assert.match((await run(byName('text in a standard font').pdf(), false)).text, /Deft corpus text/);
  assert.match((await run(byName('Japanese text through a predefined cMap').pdf(), false)).text, /日本/);
});

test('the hostile document opens as a plain page', async () => {
  const result = await run(hostilePdf(), false);
  assert.match(result.text, /Nothing here may run\./);
  assert.deepEqual(result.failures, []);
});

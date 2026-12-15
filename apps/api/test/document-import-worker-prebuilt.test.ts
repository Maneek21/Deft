/**
 * The prebuilt document-import worker entry (no database needed).
 *
 * Builds the bundle with the same build the Docker image runs, then checks:
 * - it is plain JavaScript importing only Node built-ins, run with no loader flags;
 * - the manifest check refuses a missing, tampered or stale bundle;
 * - each sample import (short Markdown, short Word, ~200 KB Markdown), five
 *   times, gives the same plan and `out/` bytes from both entries;
 * - hostile and oversized inputs end with the same status and code from both
 *   entries, through a real Worker with the real resource limits: zip bombs,
 *   nested zips, path traversal, unsafe entries, XXE in Word, too-large text,
 *   the heap cap, the terminate timeout and cancellation.
 */
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import test, { before } from 'node:test';
import { pathToFileURL } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import { prebuiltImportWorkerEntry, runImportWorker, sourceImportWorkerEntry } from '../src/lib/document-import-worker-runner.js';
import type { DetectedImportFormat } from '../src/lib/document-import-worker.js';
import { IMPORT_WORKER_BUNDLE_FILE, IMPORT_WORKER_MANIFEST_FILE } from '../src/lib/import-worker-bundle.js';
import { importWorkerSamples } from '../src/scripts/import-worker-samples.js';
import {
  assertSameImportOutcome,
  compareImportWorkerEntries,
  testPrebuiltImportWorker,
  type Outcome,
  type TestPrebuiltWorker,
} from './import-worker-parity.js';
import { buildRawZip } from './import-zip-fixtures.js';

let built: TestPrebuiltWorker;
before(async () => {
  built = await testPrebuiltImportWorker();
});

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'deft-import-prebuilt-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('the prebuilt entry is plain JavaScript importing only Node built-ins, started with no loader flags', async () => {
  assert.equal(built.entry.kind, 'prebuilt');
  assert.deepEqual(built.entry.execArgv, []);
  assert.ok(built.entry.url.pathname.endsWith(`/${IMPORT_WORKER_BUNDLE_FILE}`));
  // Today's entry keeps the parent's loader flags (tsx here).
  const source = sourceImportWorkerEntry();
  assert.equal(source.kind, 'source');
  assert.ok(source.url.pathname.endsWith('/document-import-worker.ts'));

  const code = await readFile(built.entry.url, 'utf8');
  const builtins = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
  const specifiers = [
    ...code.matchAll(/^\s*import\s[^'"]*?from\s*["']([^"']+)["']/gm),
    ...code.matchAll(/^\s*import\s*["']([^"']+)["']/gm),
    ...code.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g),
  ].map((m) => m[1]!);
  assert.ok(specifiers.length > 0, 'found the bundle imports');
  assert.deepEqual(specifiers.filter((s) => !builtins.has(s)), [], 'the bundle imports nothing but Node built-ins');
  // CommonJS requires inside the bundle are Node built-ins too (ws asks for
  // two optional native add-ons inside try/catch, exactly as from node_modules).
  const required = [...code.matchAll(/__require\("([^"]+)"\)/g)].map((m) => m[1]!);
  assert.deepEqual(
    [...new Set(required.filter((s) => !builtins.has(s)))].sort(),
    ['bufferutil', 'utf-8-validate'],
  );
});

test('the manifest check refuses a missing, tampered or stale bundle', async () => {
  await withTempDir(async (dir) => {
    const copy = join(dir, 'bundle');
    await cp(built.dir, copy, { recursive: true });
    const copyUrl = pathToFileURL(copy + sep);
    assert.equal((await prebuiltImportWorkerEntry(copyUrl))?.kind, 'prebuilt', 'an untouched copy passes');

    // Stale: a source file changed after the build.
    const manifestPath = join(copy, IMPORT_WORKER_MANIFEST_FILE);
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { inputs: Record<string, string> };
    const workerInput = Object.keys(manifest.inputs).find((p) => p.endsWith('apps/api/src/lib/document-import-worker.ts'));
    assert.ok(workerInput, 'the manifest lists the worker source');
    await writeFile(manifestPath, JSON.stringify({ ...manifest, inputs: { ...manifest.inputs, [workerInput]: '0'.repeat(64) } }));
    assert.equal(await prebuiltImportWorkerEntry(copyUrl), null, 'a changed source is refused');

    // An input path that leaves the repository is refused.
    await writeFile(manifestPath, JSON.stringify({ ...manifest, inputs: { ...manifest.inputs, '../outside.ts': '0'.repeat(64) } }));
    assert.equal(await prebuiltImportWorkerEntry(copyUrl), null, 'an escaping input path is refused');

    // Tampered: the bundle no longer matches its manifest.
    await cp(join(built.dir, IMPORT_WORKER_MANIFEST_FILE), manifestPath);
    await writeFile(join(copy, IMPORT_WORKER_BUNDLE_FILE), `${await readFile(join(copy, IMPORT_WORKER_BUNDLE_FILE), 'utf8')}\n// changed\n`);
    assert.equal(await prebuiltImportWorkerEntry(copyUrl), null, 'a changed bundle is refused');

    // Missing.
    assert.equal(await prebuiltImportWorkerEntry(pathToFileURL(join(dir, 'none') + sep)), null, 'a missing bundle is refused');
  });
});

test('each sample, imported five times, gives the same plan and out/ bytes from both entries', async () => {
  for (const sample of importWorkerSamples()) {
    for (let run = 1; run <= 5; run += 1) {
      await withTempDir(async (dir) => {
        const inputPath = join(dir, sample.filename);
        await writeFile(inputPath, sample.bytes);
        const { source, prebuilt } = await compareImportWorkerEntries({
          tempDir: dir,
          inputPath,
          filename: sample.filename,
          formatHint: sample.formatHint,
          compressedBytes: sample.bytes.length,
        });
        assert.ok(source.ok && prebuilt.ok, `${sample.name} run ${run} imports`);
        assert.equal(source.plan.documents.length, 1);
        assert.ok(source.files.length >= 1, 'the import wrote its document under out/');
      });
    }
  }
});

test('the parity check fails on a changed byte or on UUIDs that do not correspond one to one', async () => {
  const small = importWorkerSamples().find((s) => s.name === 'small-md')!;
  await withTempDir(async (dir) => {
    const a = join(dir, 'a');
    await writeFile(join(dir, small.filename), small.bytes);
    const plan = await runImportWorker({
      tempDir: a,
      inputPath: join(dir, small.filename),
      filename: small.filename,
      formatHint: small.formatHint,
      compressedBytes: small.bytes.length,
    }, { entry: built.entry });
    const jsonName = plan.documents[0]!.jsonPath.split(/[\\/]/).pop()!;
    const outcomeIn = (tempDir: string): Outcome => ({
      ok: true,
      tempDir,
      files: [jsonName],
      plan: JSON.parse(JSON.stringify(plan).split(JSON.stringify(a).slice(1, -1)).join(JSON.stringify(tempDir).slice(1, -1))),
    });
    const original = await readFile(join(a, 'out', jsonName), 'utf8');
    const variant = async (name: string, text: string) => {
      const b = join(dir, name);
      await cp(join(a, 'out'), join(b, 'out'), { recursive: true });
      await writeFile(join(b, 'out', jsonName), text);
      return outcomeIn(b);
    };

    await assertSameImportOutcome(outcomeIn(a), await variant('same', original), 'identical copy');

    const changedByte = original.replace('Beacon 2.0', 'Beacon 2.1');
    assert.notEqual(changedByte, original);
    await assert.rejects(assertSameImportOutcome(outcomeIn(a), await variant('byte', changedByte), 'changed byte'), /text differs/);

    const blockId = original.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/)?.[0];
    assert.ok(blockId, 'the document carries a block id');
    // Give the block the document's id: two different ids would map to one.
    const merged = original.split(blockId).join(plan.documents[0]!.id);
    await assert.rejects(assertSameImportOutcome(outcomeIn(a), await variant('uuid', merged), 'merged ids'), /already corresponds/);
  });
});

type Hostile = {
  name: string;
  filename: string;
  formatHint?: DetectedImportFormat;
  bytes: () => Buffer;
  expect: { status: number; code: string; message?: RegExp };
};

const FOUR_POINT_NINE_MB = Math.floor(4.9 * 1024 * 1024);
const NOTION_UUID = '11111111-1111-4111-8111-111111111111';
const docxWith = (documentXml: string) => Buffer.from(zipSync({
  '[Content_Types].xml': strToU8('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>'),
  'word/document.xml': strToU8(documentXml),
}));

const HOSTILE: Hostile[] = [
  {
    name: 'zip bomb: one entry above the compression ratio cap',
    filename: 'ratio-bomb.zip',
    formatHint: 'notion_zip',
    bytes: () => buildRawZip([{ name: 'zeros.md', data: Buffer.alloc(2 * 1024 * 1024, 0x41), compress: true }]),
    expect: { status: 400, code: 'ZIP_BOMB_DETECTED' },
  },
  {
    name: 'zip bomb: compound ratio across a nested wrapper zip',
    filename: 'nested-bomb.zip',
    formatHint: 'notion_zip',
    bytes: () => Buffer.from(zipSync({ [`Export-${NOTION_UUID}.zip`]: zipSync({ 'page.md': Buffer.alloc(1_500_000, 0x61) }, { level: 9 }) }, { level: 9 })),
    expect: { status: 400, code: 'ZIP_BOMB_DETECTED' },
  },
  {
    // Only one wrapper level is opened; a zip inside it is never unpacked.
    name: 'nested zip: a zip inside the wrapper zip is not opened',
    filename: 'double-nested.zip',
    formatHint: 'notion_zip',
    bytes: () => Buffer.from(zipSync({
      [`Export-${NOTION_UUID}.zip`]: zipSync({ 'inner.zip': zipSync({ 'page.md': strToU8('# Deep') }) }),
    })),
    expect: { status: 400, code: 'EMPTY_IMPORT' },
  },
  {
    name: 'path traversal entry',
    filename: 'slip.zip',
    formatHint: 'notion_zip',
    bytes: () => buildRawZip([{ name: '../outside.md', data: Buffer.from('# Escape') }]),
    expect: { status: 400, code: 'PATH_TRAVERSAL' },
  },
  {
    name: 'symlink entry',
    filename: 'symlink.zip',
    formatHint: 'notion_zip',
    bytes: () => buildRawZip([{ name: 'link.md', data: Buffer.from('/etc/passwd'), versionMadeBy: (3 << 8) | 20, externalFileAttributes: (0o120777 << 16) >>> 0 }]),
    expect: { status: 400, code: 'UNSAFE_ARCHIVE' },
  },
  {
    name: 'encrypted entry',
    filename: 'encrypted.zip',
    formatHint: 'notion_zip',
    bytes: () => buildRawZip([{ name: 'secret.md', data: Buffer.from('hello'), compress: true, generalPurposeBitFlag: 0x0001 }]),
    expect: { status: 400, code: 'ENCRYPTED_ARCHIVE' },
  },
  {
    name: 'entry whose header understates its size',
    filename: 'spoof.zip',
    formatHint: 'notion_zip',
    bytes: () => buildRawZip([{ name: 'spoof.md', data: Buffer.alloc(500, 0x41), compress: true, spoofUncompressedSize: 5 }]),
    expect: { status: 400, code: 'INVALID_ARCHIVE' },
  },
  {
    name: 'Word file with a DTD (XXE)',
    filename: 'xxe.docx',
    formatHint: 'docx',
    bytes: () => docxWith('<?xml version="1.0"?><!DOCTYPE w [<!ENTITY x SYSTEM "file:///etc/passwd">]><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>&x;</w:t></w:r></w:p></w:body></w:document>'),
    expect: { status: 400, code: 'UNSAFE_XML' },
  },
  {
    name: 'text file over the 5 MB cap',
    filename: 'big.md',
    formatHint: 'markdown',
    bytes: () => Buffer.alloc(5 * 1024 * 1024 + 1, 0x61),
    expect: { status: 413, code: 'PAYLOAD_TOO_LARGE' },
  },
  {
    name: 'HTML that needs more than the 200 MB heap cap',
    filename: 'heap.html',
    formatHint: 'html',
    bytes: () => Buffer.from('<p>x</p>'.repeat(Math.floor(FOUR_POINT_NINE_MB / 8))),
    expect: { status: 413, code: 'TOO_LARGE', message: /too much memory/ },
  },
  {
    name: 'unknown file type',
    filename: 'script.exe',
    bytes: () => Buffer.from('not a document'),
    expect: { status: 400, code: 'UNSUPPORTED_FORMAT' },
  },
];

function errorOf(o: Outcome): { status?: unknown; code?: unknown; message: string } {
  assert.equal(o.ok, false, 'the import is refused');
  return (o as Extract<Outcome, { ok: false }>).error;
}

for (const h of HOSTILE) {
  test(`hostile input through a Worker on both entries: ${h.name}`, async () => {
    await withTempDir(async (dir) => {
      const bytes = h.bytes();
      const inputPath = join(dir, h.filename);
      await writeFile(inputPath, bytes);
      const { source, prebuilt } = await compareImportWorkerEntries({
        tempDir: dir,
        inputPath,
        filename: h.filename,
        formatHint: h.formatHint ?? null,
        compressedBytes: bytes.length,
      });
      for (const [label, outcome] of [['source', source], ['prebuilt', prebuilt]] as const) {
        const err = errorOf(outcome);
        assert.equal(err.status, h.expect.status, `${label} status`);
        assert.equal(err.code, h.expect.code, `${label} code`);
        if (h.expect.message) assert.match(err.message, h.expect.message, `${label} message`);
      }
    });
  });
}

test('the terminate timeout and cancellation end a prebuilt-entry import as they end a source-entry import', async () => {
  const large = importWorkerSamples().find((s) => s.name === 'large-md')!;
  await withTempDir(async (dir) => {
    const inputPath = join(dir, large.filename);
    await writeFile(inputPath, large.bytes);
    const req = { tempDir: dir, inputPath, filename: large.filename, formatHint: large.formatHint, compressedBytes: large.bytes.length };

    // Timeout: the hard timer terminates the Worker before it can answer.
    const timedOut = await compareImportWorkerEntries(req, { timeoutMs: 25 });
    for (const o of [timedOut.source, timedOut.prebuilt]) {
      assert.deepEqual({ status: errorOf(o).status, code: errorOf(o).code }, { status: 408, code: 'IMPORT_TIMEOUT' });
    }

    // Cancelled while the Worker runs.
    const cancelled = await compareImportWorkerEntries(req, {
      makeSignal: () => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 20);
        return controller.signal;
      },
    });
    for (const o of [cancelled.source, cancelled.prebuilt]) {
      assert.deepEqual({ status: errorOf(o).status, code: errorOf(o).code }, { status: 408, code: 'IMPORT_ABORTED' });
    }

    // Cancelled before it starts.
    const early = await compareImportWorkerEntries(req, { makeSignal: () => AbortSignal.abort() });
    for (const o of [early.source, early.prebuilt]) {
      assert.deepEqual({ status: errorOf(o).status, code: errorOf(o).code }, { status: 408, code: 'IMPORT_ABORTED' });
    }
  });
});

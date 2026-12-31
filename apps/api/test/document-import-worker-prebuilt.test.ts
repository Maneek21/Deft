/**
 * The prebuilt document-import worker entry (no database needed).
 *
 * Builds the bundle with the same build the Docker image runs, then checks:
 * - it is plain JavaScript importing only Node built-ins, run with no loader flags;
 * - the build replaces only its own two files in its output folder;
 * - the manifest lists what decides the bundle, and the check refuses a
 *   missing, tampered or stale bundle, a manifest without the worker entry,
 *   and any input path that is not canonical or resolves outside the
 *   repository (even with a matching hash);
 * - the entry is chosen once per process and logged in one line: prebuilt
 *   only in production or when asked, source on DEFT_IMPORT_WORKER_ENTRY=source,
 *   and a cancel ends an import still waiting for the choice;
 * - each sample import (short Markdown, short Word, ~200 KB Markdown), five
 *   times, gives the same plan and `out/` bytes from both entries;
 * - hostile and oversized inputs end with the same status and code from both
 *   entries, through a real Worker with the real resource limits: zip bombs,
 *   nested zips, too-deep folders, a truncated zip, path traversal, unsafe
 *   entries, DTDs in Word (plain, split across a read chunk, UTF-16),
 *   too-large text, the heap cap, the terminate timeout and cancellation;
 * - the parity check itself fails on a changed byte, on UUIDs that do not
 *   correspond one to one, and on a changed UUID from the input.
 */
import assert from 'node:assert/strict';
import { access, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import test, { after, before } from 'node:test';
import { pathToFileURL } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import {
  ImportWorkerError,
  activeImportWorkerEntry,
  prebuiltImportWorkerEntry,
  resetImportWorkerEntryForTests,
  resolveImportWorkerEntry,
  runImportWorker,
  sourceImportWorkerEntry,
  startImportWorkerEntryCheck,
} from '../src/lib/document-import-worker-runner.js';
import type { DetectedImportFormat } from '../src/lib/document-import-worker.js';
import {
  IMPORT_WORKER_BUNDLE_FILE,
  IMPORT_WORKER_ENTRY_INPUT,
  IMPORT_WORKER_MANIFEST_FILE,
  IMPORT_WORKER_MANIFEST_FORMAT,
  sha256Hex,
  verifyImportWorkerBundle,
  type ImportWorkerBundleCheck,
} from '../src/lib/import-worker-bundle.js';
import { importWorkerSamples } from '../src/scripts/import-worker-samples.js';
import {
  UNRELATED_FILE_IN_BUILD_DIR,
  assertSameImportOutcome,
  compareImportWorkerEntries,
  testPrebuiltImportWorker,
  uuidsInInput,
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

test('the build replaces only its own two files in its output folder', async () => {
  assert.equal(await readFile(join(built.dir, UNRELATED_FILE_IN_BUILD_DIR), 'utf8'), "not the build's\n");
});

test('the manifest lists the worker entry, the build script, the lockfile and package.json files, and no tsconfig file', async () => {
  const manifest = JSON.parse(await readFile(join(built.dir, IMPORT_WORKER_MANIFEST_FILE), 'utf8')) as { format: string; inputs: Record<string, string> };
  const paths = Object.keys(manifest.inputs);
  assert.equal(manifest.format, IMPORT_WORKER_MANIFEST_FORMAT);
  for (const required of [
    IMPORT_WORKER_ENTRY_INPUT,
    'apps/api/src/scripts/build-import-worker.ts',
    'pnpm-lock.yaml',
    'package.json',
    'apps/api/package.json',
    'packages/doc-schema/package.json',
  ]) {
    assert.ok(paths.includes(required), `the manifest lists ${required}`);
  }
  assert.ok(paths.some((p) => /^node_modules\/\.pnpm\/[^/]+\/node_modules\/(@[^/]+\/)?[^/]+\/package\.json$/.test(p)), 'the manifest lists bundled npm packages\' package.json');
  assert.ok(paths.every((p) => !p.includes('\\') && !p.startsWith('/') && !p.split('/').includes('..')), 'every path is canonical');
  // The build passes its TypeScript settings to esbuild inline, so no tsconfig file decides the bundle.
  assert.deepEqual(paths.filter((p) => /(^|\/)[tj]sconfig[^/]*\.json$/.test(p)), []);
});

test('every manifest input is copied into the runtime image, where the API checks it', async () => {
  // The runner stage of the Dockerfile copies these paths from the builder stage.
  const dockerfile = await readFile(new URL('../../../Dockerfile', import.meta.url), 'utf8');
  const runnerAt = dockerfile.search(/^FROM \S+ AS runner\s*$/m);
  assert.ok(runnerAt > 0, 'found the runner stage');
  const runner = dockerfile.slice(runnerAt);
  const copied = [...runner.matchAll(/^COPY --from=builder \/app\/(\S+) \S+\s*$/gm)].map((m) => m[1]!.replace(/\/$/, ''));
  assert.ok(copied.includes('apps/api') && copied.includes('node_modules'), 'found the runner COPY lines');
  const manifest = JSON.parse(await readFile(join(built.dir, IMPORT_WORKER_MANIFEST_FILE), 'utf8')) as { inputs: Record<string, string> };
  const notCopied = Object.keys(manifest.inputs).filter((p) => !copied.some((c) => p === c || p.startsWith(`${c}/`)));
  assert.deepEqual(notCopied, [], 'inputs the runtime image would not have');
});

test('the manifest check refuses a missing, tampered or stale bundle, or a manifest without the worker entry', async () => {
  await withTempDir(async (dir) => {
    const copy = join(dir, 'bundle');
    await cp(built.dir, copy, { recursive: true });
    const copyUrl = pathToFileURL(copy + sep);
    assert.equal((await prebuiltImportWorkerEntry(copyUrl))?.kind, 'prebuilt', 'an untouched copy passes');
    assert.equal((await prebuiltImportWorkerEntry(pathToFileURL(copy)))?.kind, 'prebuilt', 'a folder URL without a trailing slash works too');

    // Stale: a source file changed after the build.
    const manifestPath = join(copy, IMPORT_WORKER_MANIFEST_FILE);
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { inputs: Record<string, string> };
    assert.ok(manifest.inputs[IMPORT_WORKER_ENTRY_INPUT], 'the manifest lists the worker source');
    await writeFile(manifestPath, JSON.stringify({ ...manifest, inputs: { ...manifest.inputs, [IMPORT_WORKER_ENTRY_INPUT]: '0'.repeat(64) } }));
    assert.equal(await prebuiltImportWorkerEntry(copyUrl), null, 'a changed source is refused');

    // A manifest that leaves out the worker entry.
    const { [IMPORT_WORKER_ENTRY_INPUT]: _entry, ...withoutEntry } = manifest.inputs;
    await writeFile(manifestPath, JSON.stringify({ ...manifest, inputs: withoutEntry }));
    assert.deepEqual(await verifyImportWorkerBundle(copyUrl, new URL('../../../', import.meta.url)), { ok: false, reason: 'invalid', detail: 'manifest does not list the worker entry' });

    // Tampered: the bundle no longer matches its manifest.
    await cp(join(built.dir, IMPORT_WORKER_MANIFEST_FILE), manifestPath);
    await writeFile(join(copy, IMPORT_WORKER_BUNDLE_FILE), `${await readFile(join(copy, IMPORT_WORKER_BUNDLE_FILE), 'utf8')}\n// changed\n`);
    assert.equal(await prebuiltImportWorkerEntry(copyUrl), null, 'a changed bundle is refused');

    // Missing.
    assert.equal(await prebuiltImportWorkerEntry(pathToFileURL(join(dir, 'none') + sep)), null, 'a missing bundle is refused');
  });
});

/**
 * A small repository and a bundle folder whose manifest matches it. The file
 * `outside/secret.ts` sits next to the repository, outside it.
 */
async function syntheticLayout(dir: string) {
  const root = join(dir, 'repo');
  const bundleDir = join(root, 'apps', 'api', 'dist', 'import-worker');
  const outsideDir = join(dir, 'outside');
  await mkdir(join(root, 'apps', 'api', 'src', 'lib'), { recursive: true });
  await mkdir(bundleDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  const entrySource = 'export const entry = 1;\n';
  await writeFile(join(root, ...IMPORT_WORKER_ENTRY_INPUT.split('/')), entrySource);
  const outsideSource = 'export const secret = 1;\n';
  await writeFile(join(outsideDir, 'secret.ts'), outsideSource);
  const bundle = 'export {};\n';
  await writeFile(join(bundleDir, IMPORT_WORKER_BUNDLE_FILE), bundle);
  const rootUrl = pathToFileURL(root + sep);
  const bundleUrl = pathToFileURL(bundleDir + sep);
  const check = async (extraInputs: Record<string, string>): Promise<ImportWorkerBundleCheck> => {
    await writeFile(join(bundleDir, IMPORT_WORKER_MANIFEST_FILE), JSON.stringify({
      format: IMPORT_WORKER_MANIFEST_FORMAT,
      bundle: IMPORT_WORKER_BUNDLE_FILE,
      bundleSha256: sha256Hex(Buffer.from(bundle)),
      inputs: { [IMPORT_WORKER_ENTRY_INPUT]: sha256Hex(Buffer.from(entrySource)), ...extraInputs },
    }));
    return verifyImportWorkerBundle(bundleUrl, rootUrl);
  };
  return { root, outsideDir, outsideHash: sha256Hex(Buffer.from(outsideSource)), check };
}

test('manifest input paths must be canonical and stay inside the repository, even when the hash matches', async () => {
  await withTempDir(async (dir) => {
    const layout = await syntheticLayout(dir);
    assert.equal((await layout.check({})).ok, true, 'the synthetic layout passes as it is');
    const outsideAbsolute = join(layout.outsideDir, 'secret.ts');

    for (const path of [
      '../outside/secret.ts',
      '..\\outside\\secret.ts',
      'apps/../../outside/secret.ts',
      outsideAbsolute.split(sep).join('/'),
      outsideAbsolute,
      'C:/outside/secret.ts',
      'C:outside/secret.ts',
      '/outside/secret.ts',
      './apps/api/src/lib/document-import-worker.ts',
      'apps//api/src/lib/document-import-worker.ts',
      '',
    ]) {
      assert.deepEqual(
        await layout.check({ [path]: layout.outsideHash }),
        { ok: false, reason: 'invalid', detail: `input path not canonical: ${JSON.stringify(path)}` },
        `refused: ${JSON.stringify(path)}`,
      );
    }
  });
});

test('a manifest input reached through a symlink or junction that leaves the repository is refused, even when the hash matches', async (t) => {
  await withTempDir(async (dir) => {
    const layout = await syntheticLayout(dir);
    try {
      // A junction on Windows (no extra rights needed); a directory symlink elsewhere.
      await symlink(layout.outsideDir, join(layout.root, 'linked'), 'junction');
      await access(join(layout.root, 'linked', 'secret.ts'));
    } catch {
      t.skip('this platform does not allow creating a directory link here');
      return;
    }
    assert.deepEqual(
      await layout.check({ 'linked/secret.ts': layout.outsideHash }),
      { ok: false, reason: 'invalid', detail: 'input resolves outside the repository: linked/secret.ts' },
    );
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

    const inputUuids = await uuidsInInput(join(dir, small.filename));
    assert.equal(inputUuids.size, 0, 'the small sample holds no UUID of its own');
    await assertSameImportOutcome(outcomeIn(a), await variant('same', original), 'identical copy', inputUuids);

    const changedByte = original.replace('Beacon 2.0', 'Beacon 2.1');
    assert.notEqual(changedByte, original);
    await assert.rejects(assertSameImportOutcome(outcomeIn(a), await variant('byte', changedByte), 'changed byte', inputUuids), /text differs/);

    const blockId = original.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/)?.[0];
    assert.ok(blockId, 'the document carries a block id');
    // Give the block the document's id: two different ids would map to one.
    const merged = original.split(blockId).join(plan.documents[0]!.id);
    await assert.rejects(assertSameImportOutcome(outcomeIn(a), await variant('uuid', merged), 'merged ids', inputUuids), /already corresponds/);
  });
});

test('the parity check fails when one side changes a UUID that came from the input', async () => {
  const literal = '0f1e2d3c-4b5a-4968-8776-655443322110';
  const input = Buffer.from(`# Incident review\n\nTracked as ${literal} in the runbook.\n`);
  await withTempDir(async (dir) => {
    const inputPath = join(dir, 'incident.md');
    await writeFile(inputPath, input);
    const a = join(dir, 'a');
    const plan = await runImportWorker({ tempDir: a, inputPath, filename: 'incident.md', formatHint: 'markdown', compressedBytes: input.length }, { entry: built.entry });
    const jsonName = plan.documents[0]!.jsonPath.split(/[\\/]/).pop()!;
    const original = await readFile(join(a, 'out', jsonName), 'utf8');
    assert.ok(original.includes(literal), 'the imported document keeps the UUID from the input');
    const outcomeIn = (tempDir: string): Outcome => ({
      ok: true,
      tempDir,
      files: [jsonName],
      plan: JSON.parse(JSON.stringify(plan).split(JSON.stringify(a).slice(1, -1)).join(JSON.stringify(tempDir).slice(1, -1))),
    });
    const variant = async (name: string, text: string) => {
      const b = join(dir, name);
      await cp(join(a, 'out'), join(b, 'out'), { recursive: true });
      await writeFile(join(b, 'out', jsonName), text);
      return outcomeIn(b);
    };
    const inputUuids = await uuidsInInput(inputPath);
    assert.deepEqual([...inputUuids], [literal]);
    await assertSameImportOutcome(outcomeIn(a), await variant('same', original), 'identical copy', inputUuids);

    // Replaced consistently by another UUID: a one-to-one pairing alone would accept this.
    const swapped = original.split(literal).join('99999999-8888-4777-8666-555555555555');
    await assert.rejects(
      assertSameImportOutcome(outcomeIn(a), await variant('swapped', swapped), 'changed input UUID', inputUuids),
      /a UUID from the input comes out unchanged/,
    );
    // Only its case changed.
    const upper = original.split(literal).join(literal.toUpperCase());
    await assert.rejects(
      assertSameImportOutcome(outcomeIn(a), await variant('upper', upper), 'changed case', inputUuids),
      /a UUID from the input comes out unchanged/,
    );
  });
});

type Hostile = {
  /** For what a slow machine needs longer for than an import may take. */
  timeoutMs?: number;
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
    name: 'folders nested 21 levels deep, one more than allowed',
    filename: 'deep.zip',
    formatHint: 'notion_zip',
    bytes: () => Buffer.from(zipSync({
      [`${Array.from({ length: 21 }, (_, i) => `level-${i + 1}`).join('/')}/page.md`]: strToU8('# Deep page'),
    })),
    expect: { status: 400, code: 'NESTING_TOO_DEEP' },
  },
  {
    name: 'zip cut off halfway',
    filename: 'truncated.zip',
    formatHint: 'notion_zip',
    bytes: () => {
      const whole = Buffer.from(zipSync({ 'page.md': strToU8(`# Page\n\n${'Some text. '.repeat(200)}`), 'other.md': strToU8('# Other') }));
      return whole.subarray(0, Math.floor(whole.length / 2));
    },
    expect: { status: 400, code: 'INVALID_ARCHIVE' },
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
    name: 'Word file with a DTD split across a 64 KiB read chunk',
    filename: 'split-dtd.docx',
    formatHint: 'docx',
    bytes: () => {
      // `<!DOCTYPE` starts 4 bytes before the 65,536-byte boundary and ends after it.
      const declaration = '<?xml version="1.0"?>';
      const xml = `${declaration}${' '.repeat(65_536 - 4 - declaration.length)}<!DOCTYPE evil><w:document/>`;
      const at = xml.indexOf('<!DOCTYPE');
      assert.ok(at < 65_536 && at + '<!DOCTYPE'.length > 65_536, 'the DTD token straddles the 64 KiB boundary');
      return Buffer.from(zipSync({ '[Content_Types].xml': strToU8('<Types/>'), 'word/document.xml': strToU8(xml) }));
    },
    expect: { status: 400, code: 'UNSAFE_XML' },
  },
  {
    name: 'Word file with a DTD in UTF-16 XML',
    filename: 'utf16.docx',
    formatHint: 'docx',
    bytes: () => Buffer.from(zipSync({
      '[Content_Types].xml': strToU8('<Types/>'),
      'word/document.xml': Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from('<?xml version="1.0"?><!DOCTYPE foo><w:document/>', 'utf16le'),
      ]),
    })),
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
    timeoutMs: 120_000,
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
      }, h.timeoutMs ? { timeoutMs: h.timeoutMs } : {});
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

// ── Choosing the entry (once per process, logged in one line) ──────────────

const ENV_KEYS = ['NODE_ENV', 'DEFT_IMPORT_WORKER_ENTRY'] as const;

async function withEntryEnv(vars: Partial<Record<(typeof ENV_KEYS)[number], string>>, fn: () => Promise<void>): Promise<void> {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) {
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try {
    await fn();
  } finally {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    resetImportWorkerEntryForTests();
  }
}

after(() => resetImportWorkerEntryForTests());

/** The single fixed-string argument of each call. */
function loggedLines(mock: { mock: { calls: Array<{ arguments: unknown[] }> } }): string[] {
  return mock.mock.calls.map((call) => {
    assert.equal(call.arguments.length, 1, 'one argument per line');
    assert.equal(typeof call.arguments[0], 'string');
    return call.arguments[0] as string;
  });
}

async function importSmallWithoutEntry(dir: string, signal?: AbortSignal) {
  const small = importWorkerSamples().find((s) => s.name === 'small-md')!;
  const inputPath = join(dir, small.filename);
  await writeFile(inputPath, small.bytes);
  return runImportWorker({
    tempDir: join(dir, 'run'),
    inputPath,
    filename: small.filename,
    formatHint: small.formatHint,
    compressedBytes: small.bytes.length,
  }, { signal });
}

test('DEFT_IMPORT_WORKER_ENTRY=source forces the source entry, even in production, and says so in one line', async (t) => {
  await withEntryEnv({ NODE_ENV: 'production', DEFT_IMPORT_WORKER_ENTRY: 'source' }, async () => {
    let checks = 0;
    resetImportWorkerEntryForTests({
      bundleDirUrl: pathToFileURL(built.dir + sep),
      verify: async (...args) => {
        checks += 1;
        return verifyImportWorkerBundle(...args);
      },
    });
    const warn = t.mock.method(console, 'warn', () => undefined);
    const entry = await resolveImportWorkerEntry();
    assert.equal(entry.kind, 'source');
    assert.deepEqual(entry.execArgv, sourceImportWorkerEntry().execArgv);
    assert.equal(checks, 0, 'the bundle is not even checked');
    assert.deepEqual(loggedLines(warn), ['[document-import] import worker entry: source (DEFT_IMPORT_WORKER_ENTRY=source)']);
  });
});

test('outside production the source entry is used with no error line, unless the prebuilt entry is asked for', async (t) => {
  const info = t.mock.method(console, 'info', () => undefined);
  const error = t.mock.method(console, 'error', () => undefined);
  await withEntryEnv({ NODE_ENV: 'test' }, async () => {
    resetImportWorkerEntryForTests({ bundleDirUrl: pathToFileURL(built.dir + sep) });
    assert.equal((await resolveImportWorkerEntry()).kind, 'source', 'a fresh bundle on disk is not used in development');
  });
  await withEntryEnv({ NODE_ENV: 'test', DEFT_IMPORT_WORKER_ENTRY: 'prebuilt' }, async () => {
    resetImportWorkerEntryForTests({ bundleDirUrl: pathToFileURL(built.dir + sep) });
    assert.equal((await resolveImportWorkerEntry()).kind, 'prebuilt', 'unless asked for');
  });
  assert.deepEqual(loggedLines(info), [
    '[document-import] import worker entry: source (not production; set DEFT_IMPORT_WORKER_ENTRY=prebuilt to use the bundle)',
    '[document-import] import worker entry: prebuilt (manifest verified against its sources)',
  ]);
  assert.equal(error.mock.callCount(), 0);
});

test('in production the entry is chosen once, from the start check, logged in one line, and used by every import', async (t) => {
  await withEntryEnv({ NODE_ENV: 'production' }, async () => {
    let checks = 0;
    resetImportWorkerEntryForTests({
      bundleDirUrl: pathToFileURL(built.dir + sep),
      verify: async (...args) => {
        checks += 1;
        return verifyImportWorkerBundle(...args);
      },
    });
    const info = t.mock.method(console, 'info', () => undefined);
    startImportWorkerEntryCheck();
    assert.equal(activeImportWorkerEntry(), null, 'still being chosen');
    const entry = await resolveImportWorkerEntry();
    startImportWorkerEntryCheck();
    assert.equal(await resolveImportWorkerEntry(), entry);
    assert.equal(entry.kind, 'prebuilt');
    await withTempDir(async (dir) => {
      const plan = await importSmallWithoutEntry(dir);
      assert.equal(plan.documents[0]!.title, 'The Beacon release checkpoint');
    });
    assert.equal(activeImportWorkerEntry(), entry);
    assert.equal(checks, 1, 'the manifest is checked once per process');
    assert.deepEqual(loggedLines(info), ['[document-import] import worker entry: prebuilt (manifest verified against its sources)']);
  });
});

test('a missing or stale bundle in production falls back to the source entry and logs one error line per process', async (t) => {
  const error = t.mock.method(console, 'error', () => undefined);
  await withTempDir(async (dir) => {
    await withEntryEnv({ NODE_ENV: 'production' }, async () => {
      resetImportWorkerEntryForTests({ bundleDirUrl: pathToFileURL(join(dir, 'none') + sep) });
      startImportWorkerEntryCheck();
      for (let i = 0; i < 3; i += 1) assert.equal((await resolveImportWorkerEntry()).kind, 'source');
      const plan = await importSmallWithoutEntry(dir);
      assert.equal(plan.documents.length, 1, 'imports still work from the source entry');
    });
    assert.deepEqual(loggedLines(error), [
      '[document-import] import worker entry: source, because the prebuilt entry is missing from this build; imports are slower. Rebuild with src/scripts/build-import-worker.ts.',
    ]);

    const copy = join(dir, 'stale');
    await cp(built.dir, copy, { recursive: true });
    const manifestPath = join(copy, IMPORT_WORKER_MANIFEST_FILE);
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { inputs: Record<string, string> };
    await writeFile(manifestPath, JSON.stringify({ ...manifest, inputs: { ...manifest.inputs, [IMPORT_WORKER_ENTRY_INPUT]: '0'.repeat(64) } }));
    await withEntryEnv({ NODE_ENV: 'production' }, async () => {
      resetImportWorkerEntryForTests({ bundleDirUrl: pathToFileURL(copy + sep) });
      for (let i = 0; i < 3; i += 1) assert.equal((await resolveImportWorkerEntry()).kind, 'source');
    });
    assert.equal(error.mock.callCount(), 2);
    assert.equal(
      loggedLines(error)[1],
      '[document-import] import worker entry: source, because the prebuilt entry is stale (its inputs changed after the build); imports are slower. Rebuild with src/scripts/build-import-worker.ts.',
    );
  });
});

test('a cancel ends an import that is still waiting for the entry check, without waiting for the check', async (t) => {
  t.mock.method(console, 'info', () => undefined);
  await withTempDir(async (dir) => {
    await withEntryEnv({ NODE_ENV: 'production' }, async () => {
      let release!: (check: ImportWorkerBundleCheck) => void;
      let checkFinished = false;
      resetImportWorkerEntryForTests({
        bundleDirUrl: pathToFileURL(built.dir + sep),
        verify: () => new Promise<ImportWorkerBundleCheck>((resolve) => {
          release = (check) => {
            checkFinished = true;
            resolve(check);
          };
        }),
      });
      startImportWorkerEntryCheck();
      const controller = new AbortController();
      const waiting = importSmallWithoutEntry(dir, controller.signal);
      setTimeout(() => controller.abort(), 20);
      await assert.rejects(waiting, (err: unknown) => err instanceof ImportWorkerError && err.status === 408 && err.code === 'IMPORT_ABORTED');
      assert.equal(checkFinished, false, 'the import ended while the check was still running');
      assert.equal(activeImportWorkerEntry(), null);

      release(await verifyImportWorkerBundle(pathToFileURL(built.dir + sep), new URL('../../../', import.meta.url)));
      assert.equal((await resolveImportWorkerEntry()).kind, 'prebuilt', 'the check still completes for later imports');
    });
  });
});

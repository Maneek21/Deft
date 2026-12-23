/**
 * A zip of Word, Markdown and HTML files through the import worker: every file
 * that can be read becomes a document, the others are named with a reason.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { strToU8, zipSync, type Zippable } from 'fflate';
import { jsonToText } from '@deft/doc-schema';
import { executeImportWorkerTask, type WorkerImportPlan, type WorkerImportRequest } from '../src/lib/document-import-worker.js';
import { ImportWorkerError, runImportWorkerLeavingOutStuckFiles } from '../src/lib/document-import-worker-runner.js';
import { buildRawZip } from './import-zip-fixtures.js';
import { makePng, OLE_FILE, wordFile } from './word-fixtures.js';

type JSONContent = Parameters<typeof jsonToText>[0];

async function withZip<T>(bytes: Uint8Array, run: (req: WorkerImportRequest) => Promise<T>, filename = 'Handbook.zip'): Promise<T> {
  const tempDir = await mkdtemp(join(tmpdir(), 'deft-import-zip-'));
  try {
    const inputPath = join(tempDir, 'upload.bin');
    await writeFile(inputPath, bytes);
    return await run({ tempDir, inputPath, filename, compressedBytes: bytes.byteLength });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

type Read = { plan: WorkerImportPlan; json: Map<string, JSONContent>; left: string[] };

/** Imports `files` and reads back every document's content, by title. */
async function importZip(files: Zippable | Uint8Array): Promise<Read> {
  return withZip(files instanceof Uint8Array ? files : zipSync(files), async (req) => {
    const plan = await executeImportWorkerTask(req);
    const json = new Map<string, JSONContent>();
    for (const doc of plan.documents) json.set(doc.title, JSON.parse(await readFile(doc.jsonPath, 'utf8')) as JSONContent);
    return { plan, json, left: (await readdir(req.tempDir)).sort() };
  });
}

async function refusal(files: Zippable | Uint8Array): Promise<{ status: number; code: string; message: string }> {
  return withZip(files instanceof Uint8Array ? files : zipSync(files), async (req) => {
    try {
      await executeImportWorkerTask(req);
    } catch (err) {
      return err as { status: number; code: string; message: string };
    }
    throw new Error('the import was not refused');
  });
}

const reasons = (plan: WorkerImportPlan) => Object.fromEntries(plan.report.skipped.map((file) => [file.name, file.reason]));
const links = (json: JSONContent): string[] => [
  ...(json.marks ?? []).filter((mark) => mark.type === 'link').map((mark) => String(mark.attrs?.href)),
  ...(json.content ?? []).flatMap(links),
];

test('Word, Markdown and HTML files in one zip each become a document named after its file, in the zip’s folders, with their pictures', async () => {
  const { plan, json, left } = await importZip({
    'Welcome.docx': wordFile({ heading: 'A warm welcome', paragraphs: ['Hello from Word.'], pictures: [makePng(8, 6), makePng(9, 6)] }),
    'Team/Rules.md': strToU8('# The rules\n\nBe kind.\n\n![Chart](chart.png)\n\nSee [the plan](Plan.html).'),
    'Team/Plan.html': strToU8('<html><head><title>Another title</title></head><body><p>Our plan.</p></body></html>'),
    'Team/chart.png': makePng(10, 6),
    'Team/2026/Goals.docx': wordFile({ paragraphs: ['Grow.'] }),
  });
  assert.deepEqual([...json.keys()].sort(), ['Goals', 'Plan', 'Rules', 'Welcome']);
  assert.deepEqual(plan.folders.map((f) => [f.name, f.parentKey]), [['Team', null], ['2026', plan.folders[0]!.key]]);
  const byTitle = new Map(plan.documents.map((doc) => [doc.title, doc]));
  assert.equal(byTitle.get('Welcome')!.folderKey, null);
  assert.equal(byTitle.get('Goals')!.folderKey, plan.folders[1]!.key);
  assert.equal(byTitle.get('Welcome')!.imageTokens.length, 2);
  assert.equal(byTitle.get('Rules')!.imageTokens.length, 1);
  assert.match(jsonToText(json.get('Welcome')!), /A warm welcome[\s\S]*Hello from Word\./, 'a heading unlike the file name stays in the text');
  assert.deepEqual(links(json.get('Rules')!), [`/d/${byTitle.get('Plan')!.id}`]);
  assert.deepEqual(plan.report.skipped, []);
  assert.deepEqual(left, ['out', 'upload.bin'], 'no unpacked Word file is left behind');
});

test('a heading that repeats the file name is not in the text a second time, and a folder beside a Word file of its name holds sub-pages', async () => {
  const { plan, json } = await importZip({
    'Guide.docx': wordFile({ heading: 'Guide', paragraphs: ['Start here.'] }),
    'Guide/Part one.docx': wordFile({ paragraphs: ['One.'] }),
  });
  assert.equal(jsonToText(json.get('Guide')!).trim(), 'Start here.');
  assert.equal(plan.documents[1]!.parentDocId, plan.documents[0]!.id);
  assert.deepEqual(plan.folders, []);
});

test('a Confluence page keeps the title inside it, since its file name carries a number', async () => {
  const { json } = await importZip({
    'Docs/Getting-started_65601.html': strToU8('<html><head><title>Docs : Getting started</title></head><body><p>Hi</p></body></html>'),
    'Docs/Report 2026.html': strToU8('<html><head><title>Something else</title></head><body><p>Hi</p></body></html>'),
  });
  assert.deepEqual([...json.keys()].sort(), ['Docs : Getting started', 'Report 2026']);
});

test('every file that is not read is named with its reason, and the others are imported', async () => {
  const good = wordFile({ paragraphs: ['Good.'] });
  const damaged = wordFile({ paragraphs: ['Cut off.'] }).slice(0, 400);
  const { plan } = await importZip(buildRawZip([
    { name: 'Good.docx', data: good },
    { name: 'Budget.xlsx', data: strToU8('x') },
    { name: 'Pitch.pptx', data: strToU8('x') },
    { name: 'Contract.pdf', data: strToU8('%PDF-1.7') },
    { name: 'People.csv', data: strToU8('a,b') },
    { name: 'Photo.png', data: makePng(4, 4) },
    { name: 'Logo.svg', data: strToU8('<svg/>') },
    { name: 'Old.doc', data: OLE_FILE },
    { name: 'More.zip', data: zipSync({ 'Inside.md': strToU8('# Inside') }) },
    { name: 'style.css', data: strToU8('p{}') },
    { name: 'Cut.docx', data: damaged },
    { name: 'Empty.docx', data: new Uint8Array() },
    { name: 'Binary.md', data: Uint8Array.from([0, 1, 2, 3]) },
    { name: 'Secret.docx', data: OLE_FILE },
    { name: 'Locked.docx', data: good, compress: true, generalPurposeBitFlag: 0x0001 },
    { name: 'good.DOCX', data: good },
    { name: 'Entities.docx', data: wordFile({ parts: { 'word/document.xml': strToU8('<?xml version="1.0"?><!DOCTYPE w [<!ENTITY x "y">]><w:document/>') } }) },
    { name: 'Huge.md', data: Buffer.alloc(4 * 1024 * 1024 + 1, 'word ') },
    { name: 'Bomb.docx', data: zipSync({ '[Content_Types].xml': strToU8('<Types/>'), 'word/document.xml': new Uint8Array(4 * 1024 * 1024).fill(32) }, { level: 9 }) },
    { name: `${'deep/'.repeat(21)}Deep.docx`, data: good },
  ]));
  assert.deepEqual(plan.documents.map((doc) => doc.title), ['Good']);
  assert.deepEqual(reasons(plan), {
    'Budget.xlsx': 'spreadsheet',
    'Pitch.pptx': 'presentation',
    'Contract.pdf': 'pdf',
    'People.csv': 'csv',
    'Photo.png': 'picture',
    'Logo.svg': 'picture_format',
    'Old.doc': 'other_text',
    'More.zip': 'nested_zip',
    'style.css': 'other',
    'Cut.docx': 'damaged',
    'Empty.docx': 'damaged',
    'Binary.md': 'damaged',
    'Secret.docx': 'password',
    'Locked.docx': 'password',
    'good.DOCX': 'same_name',
    'Entities.docx': 'unsafe',
    'Huge.md': 'too_big',
    'Bomb.docx': 'too_big',
    [`${'deep/'.repeat(21)}Deep.docx`]: 'too_deep',
  });
  assert.ok(plan.report.skipped.every((file) => file.detail.length > 2), 'each reason has words');
  assert.deepEqual(plan.folders, [], 'a skipped file leaves no folder');
});

test('a skipped file leaves nothing that points at it: its links become text and its folder a folder', async () => {
  const { plan, json } = await importZip({
    'Start.md': strToU8('Read [the guide](Zebra.docx) and [the notes](Notes.md).'),
    'Notes.md': strToU8('Notes'),
    'Zebra.docx': strToU8('not a Word file'),
    'Zebra/Stripes.docx': wordFile({ paragraphs: ['Black and white.'] }),
  });
  const notes = plan.documents.find((doc) => doc.title === 'Notes')!;
  assert.deepEqual(links(json.get('Start')!), [`/d/${notes.id}`]);
  assert.match(jsonToText(json.get('Start')!), /the guide/);
  const stripes = plan.documents.find((doc) => doc.title === 'Stripes')!;
  assert.equal(stripes.parentDocId, null);
  assert.equal(plan.folders.find((folder) => folder.key === stripes.folderKey)?.name, 'Zebra');
});

test('what a Word file loses is counted by name: comments, drawings, equations, pictures and a header', async () => {
  const emf = Uint8Array.from([1, 0, 0, 0, 9, 9, 9, 9]);
  const { plan } = await importZip({
    'Review.docx': wordFile({ paragraphs: ['Text'], comments: 2, charts: 1, equations: 1, pictures: [makePng(4, 4), emf], header: 'Confidential' }),
    'Plain.docx': wordFile({ paragraphs: ['Text'], header: '12' }),
  });
  assert.deepEqual(plan.report.notes, [
    { name: 'Review.docx', detail: 'Left out: 2 comments, 1 drawing, 1 equation, 1 picture and 1 header or footer' },
  ]);
  assert.equal(plan.report.warnings.length, 0);
});

test('a picture linked from outside a Word file is never fetched', async () => {
  let requests = 0;
  const server = createServer((_req, res) => { requests += 1; res.end('x'); });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  try {
    const { port } = server.address() as AddressInfo;
    const { plan } = await importZip({ 'Linked.docx': wordFile({ paragraphs: ['Text'], linkedPicture: `http://127.0.0.1:${port}/a.png` }) });
    assert.equal(requests, 0);
    assert.equal(plan.images.length, 0);
    assert.deepEqual(plan.report.notes, [{ name: 'Linked.docx', detail: 'Left out: 1 picture' }]);
  } finally {
    server.close();
  }
});

test('characters the database does not store are replaced', async () => {
  const { plan } = await withZip(zipSync({ 'Odd.docx': wordFile({ paragraphs: ['a&#0;b&#xD800;c \\u0000 é😀'] }) }), async (req) => {
    const read = await executeImportWorkerTask(req);
    const text = await readFile(read.documents[0]!.jsonPath, 'utf8');
    assert.doesNotMatch(text.replace(/\\\\/g, ''), /\\u0000|\\ud[89a-f]/);
    assert.match(jsonToText(JSON.parse(text) as JSONContent), /c \\u0000 é😀/, 'the words themselves are kept');
    return { plan: read };
  });
  assert.equal(plan.documents.length, 1);
});

test('when nothing can be read the refusal says why, with names', async () => {
  const mixed = await refusal({ 'a.xlsx': strToU8('x'), 'b.xlsx': strToU8('x'), 'c.pdf': strToU8('x'), 'd.docx': strToU8('x') });
  assert.equal(mixed.status, 400);
  assert.match(mixed.message, /^Nothing was imported\./);
  for (const part of [/Excel[^.]*: “a\.xlsx”, “b\.xlsx”\./, /PDF file: “c\.pdf”\./, /Damaged[^.]*: “d\.docx”\./]) assert.match(mixed.message, part);
  const empty = await refusal({});
  assert.equal(empty.code, 'EMPTY_IMPORT');
  assert.match(empty.message, /no files/);
  const locked = await refusal({ 'a.docx': OLE_FILE });
  assert.equal(locked.code, 'ENCRYPTED_ARCHIVE');
  assert.match(locked.message, /password[^.]*: “a\.docx”/);
});

test('unsafe paths, links and more than 200 documents refuse the whole zip', async () => {
  const good = wordFile({ paragraphs: ['Good.'] });
  for (const [name, code] of [['../out.docx', 'PATH_TRAVERSAL'], ['/etc/out.docx', 'PATH_TRAVERSAL'], ['C:/out.docx', 'PATH_TRAVERSAL']] as const) {
    assert.equal((await refusal(buildRawZip([{ name: 'Good.docx', data: good }, { name, data: good }]))).code, code, name);
  }
  const symlink = { name: 'link.docx', data: strToU8('/etc/passwd'), externalFileAttributes: (0o120777 << 16) >>> 0 };
  assert.equal((await refusal(buildRawZip([{ name: 'Good.docx', data: good }, symlink]))).code, 'UNSAFE_ARCHIVE');
  const many = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`${i}.docx`, good]));
  const tooMany = await refusal(many);
  assert.equal(tooMany.code, 'TOO_MANY_DOCUMENTS');
  assert.match(tooMany.message, /201.*200/);
});

test('the Word files of one zip share a limit on what they unpack to, and the files past it are named', async () => {
  // About 9 MB each once unpacked, a few hundred KB in the zip: under each file's own limits.
  const filler = Buffer.concat([randomBytes(120_000), Buffer.alloc(9_000_000, 0x20)]);
  const heavy = wordFile({ paragraphs: ['Heavy.'], parts: { 'word/embeddings/data.bin': filler } });
  const files = Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`Doc ${String(i).padStart(2, '0')}.docx`, heavy]));
  const { plan } = await importZip(files);
  assert.ok(plan.documents.length >= 12 && plan.documents.length <= 17, `${plan.documents.length} imported`);
  assert.equal(plan.report.skipped.length, 24 - plan.documents.length, 'every other file is named');
  assert.ok(plan.report.skipped.some((file) => file.reason === 'total_too_big'));
});

test('a file that ends the worker is left out by name and the others are imported', async () => {
  // Stands in for a file that needs more memory than the worker has: a real one takes many seconds to get there.
  const worker = `
    import { parentPort, workerData } from 'node:worker_threads';
    parentPort.postMessage({ readingEntry: 'hungry.docx' });
    if (workerData.skipEntries.length > 0) parentPort.postMessage({ ok: true, plan: { skipped: workerData.skipEntries } });
    else setTimeout(() => process.exit(1), 50);`;
  const entry = { kind: 'source' as const, url: new URL(`data:text/javascript,${encodeURIComponent(worker)}`), execArgv: [] };
  await withZip(zipSync({ 'a.md': strToU8('a') }), async (req) => {
    const plan = await runImportWorkerLeavingOutStuckFiles(req, { entry }) as unknown as { skipped: unknown };
    assert.deepEqual(plan.skipped, [{ key: 'hungry.docx', reason: 'too_big' }]);
    const real = await runImportWorkerLeavingOutStuckFiles({ ...req, skipEntries: [{ key: 'a.md', reason: 'too_big' }] }).catch((err: unknown) => err as ImportWorkerError);
    assert.ok(real instanceof ImportWorkerError);
    assert.deepEqual([real.status, real.code], [413, 'TOO_LARGE'], 'with no other file the import is refused');
    assert.match(real.message, /Too big: “a\.md”/);
  });
});

test('a file that takes too long is left out by name; a cancel still ends the import', async () => {
  // Many small words: not a zip bomb, and more than the reader gets through in the time given.
  const slow = strToU8(`<html><body>${Array.from({ length: 300_000 }, () => `<p>${Math.random().toString(36).slice(2, 6)}</p>`).join('')}</body></html>`);
  await withZip(zipSync({ 'A.md': strToU8('First'), 'Slow.html': slow }), async (req) => {
    const plan = await runImportWorkerLeavingOutStuckFiles(req, { entryTimeoutMs: 2000 });
    assert.deepEqual(plan.documents.map((doc) => doc.title), ['A']);
    assert.deepEqual(reasons(plan), { 'Slow.html': 'too_slow' });
    await assert.rejects(
      runImportWorkerLeavingOutStuckFiles(req, { signal: AbortSignal.timeout(1000) }),
      (err: unknown) => err instanceof ImportWorkerError && err.code === 'IMPORT_ABORTED',
    );
  });
});

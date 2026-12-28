/** An export is on disk before it is called finished: the tar and the folder of the command, and the zip of "Download your data". */
import assert from 'node:assert/strict';
import * as realFs from 'node:fs';
import * as realFiles from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { after, afterEach, before, mock, test } from 'node:test';

const { makeDirectory } = await import('../src/lib/sync-directory.js');
const steps: string[] = [];
const folders: string[] = [];
let failing = false;
/** The files made in the folder that is synced, at that moment. */
const made = (dir: string) => ['out.tar', 'x.zip', 'a.json', 'manifest.json', 'SHA256SUMS'].filter((name) => existsSync(join(dir, name)));
mock.module('../src/lib/sync-directory.js', { namedExports: {
  makeDirectory,
  syncDirectory: async (dir: string) => {
    steps.push(`folder synced with ${made(dir).join()}`);
    folders.push(dir);
    if (failing) throw new Error('stand-in EIO');
  },
} });
mock.module('node:fs', { namedExports: {
  ...realFs,
  createWriteStream: (path: string, options: { flush?: boolean }) => {
    steps.push(`${basename(path).split('.').slice(0, 2).join('.')} written${options.flush ? ' and synced' : ''}`);
    return realFs.createWriteStream(path, options);
  },
} });
/** Set in a test: links are refused, the synced copy fails, and what cannot be removed. */
let noLinks = false;
let copyFails = false;
let stuck: (path: string) => boolean = () => false;
mock.module('node:fs/promises', { namedExports: {
  ...realFiles,
  link: async (from: string, to: string) => {
    if (noLinks) throw Object.assign(new Error('stand-in EPERM'), { code: 'EPERM' });
    return realFiles.link(from, to);
  },
  open: async (path: string, flags: string) => {
    const file = await realFiles.open(path, flags);
    return { sync: async () => { if (copyFails) throw new Error('stand-in EIO'); steps.push(`${basename(path)} copied and synced`); return file.sync(); }, close: () => file.close() };
  },
  rm: async (path: string, options: object) => {
    if (stuck(path)) throw new Error('stand-in EBUSY');
    return realFiles.rm(path, options);
  },
} });
mock.module('../src/lib/workspace-export/export.js', { namedExports: {
  exportWorkspace: async ({ outDir }: { outDir: string }) => {
    await mkdir(outDir, { recursive: true });
    await writeFile(join(outDir, 'a.txt'), 'a');
    return { root: outDir, manifest: { as_of: '2026-12-01T00:00:00.000Z' } };
  },
} });
const { ArchiveWriter } = await import('../src/lib/workspace-export/writer.js');
const { packTar } = await import('../src/lib/workspace-export/tar.js');
const { makeDownload } = await import('../src/lib/workspace-export/member-download.js');

let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'deft-exports-on-disk-'));
  await mkdir(join(dir, 'in'));
  await writeFile(join(dir, 'in', 'a.txt'), 'a');
});
afterEach(async () => {
  steps.length = folders.length = 0; failing = noLinks = copyFails = false; stuck = () => false;
  for (const name of await readdir(dir)) if (name.endsWith('.partial')) await rm(join(dir, name));
  for (const name of ['out.tar', 'made']) await rm(join(dir, name), { recursive: true, force: true });
});
after(() => rm(dir, { recursive: true, force: true }));

/** A small export into a folder that is made for it, as the command does with --folder. */
async function writeFolder(root: string): Promise<void> {
  const writer = await ArchiveWriter.create(root, { onDisk: true });
  try {
    await writer.writeJson('data/people/a.json', {});
    await writer.makeFolder('documents/empty');
    await writer.finish(() => writer.writeJson('manifest.json', {}));
  } catch (error) {
    await writer.abort();
    throw error;
  }
}

test('an exported folder is on disk, every file and folder of it, before the export is written', async () => {
  const root = join(dir, 'made', 'folder');
  await writeFolder(root);
  assert.deepEqual(steps.filter((step) => step.includes('written')).sort(), [
    'SHA256SUMS.partial written and synced', 'a.json written and synced', 'manifest.json written and synced', 'omissions.jsonl written and synced',
  ]);
  for (const path of ['data/people', 'data', 'documents/empty', 'documents', '.']) assert.ok(folders.includes(join(root, path)), path);
  const complete = steps.findIndex((step) => step.startsWith('folder') && step.includes('SHA256SUMS'));
  assert.ok(steps.slice(0, complete).includes('folder synced with manifest.json'), 'the folder holds the files before it is marked as complete');
  assert.equal(complete, steps.length - 1, 'the mark is synced last');
});

test('an exported folder that cannot be synced is not complete', async () => {
  failing = true;
  await assert.rejects(writeFolder(join(dir, 'made')), /EIO/);
  assert.equal(existsSync(join(dir, 'made', 'SHA256SUMS')), false);
});

test('an exported folder whose staging file cannot be removed is not complete', async () => {
  for (const links of [true, false]) {
    noLinks = !links;
    stuck = (path) => path.endsWith('SHA256SUMS.partial');
    const root = join(dir, 'made', links ? 'linked' : 'copied');
    await assert.rejects(writeFolder(root), /EBUSY/);
    assert.equal(existsSync(join(root, 'SHA256SUMS')), false);
  }
});

test('where links are not possible the copied checksums are synced too', async () => {
  noLinks = true;
  await writeFolder(join(dir, 'made'));
  assert.ok(steps.includes('SHA256SUMS copied and synced'));
  copyFails = true;
  await assert.rejects(writeFolder(join(dir, 'made', 'again')), /EIO/);
  assert.equal(existsSync(join(dir, 'made', 'again', 'SHA256SUMS')), false);
});

test('the tar and its folder are on disk before the export is written', async () => {
  await packTar(join(dir, 'in'), join(dir, 'out.tar'), 'out');
  assert.deepEqual(steps, ['out.tar written and synced', 'folder synced with out.tar']);
});

test('a tar whose folder cannot be synced is not written, and nothing of it is left', async () => {
  failing = true;
  await assert.rejects(packTar(join(dir, 'in'), join(dir, 'out.tar'), 'out'), /EIO/);
  assert.deepEqual(await readdir(dir), ['in']);
});

test('a tar that fails says why, and has no final name, also when something cannot be removed', async () => {
  failing = true;
  stuck = (path) => path.endsWith('out.tar');
  await assert.rejects(packTar(join(dir, 'in'), join(dir, 'out.tar'), 'out'), /EIO/);
  await rm(join(dir, 'out.tar'));
  // The staging file is gone already: it is not removed again.
  let partials = 0;
  stuck = (path) => path.endsWith('.partial') && (partials += 1) > 1;
  await assert.rejects(packTar(join(dir, 'in'), join(dir, 'out.tar'), 'out'), /EIO/);
  assert.deepEqual([partials, await readdir(dir)], [1, ['in']]);
  // The staging file stays: the tar does not.
  failing = false;
  stuck = (path) => path.endsWith('.partial');
  await assert.rejects(packTar(join(dir, 'in'), join(dir, 'out.tar'), 'out'), /EBUSY/);
  assert.equal(existsSync(join(dir, 'out.tar')), false);
});

test('where links are refused the tar is copied, and is on disk too', async () => {
  await packTar(join(dir, 'in'), join(dir, 'linked.tar'), 'out', 1);
  steps.length = 0;
  noLinks = true;
  await packTar(join(dir, 'in'), join(dir, 'out.tar'), 'out', 1);
  assert.deepEqual(steps, ['out.tar written and synced', 'out.tar copied and synced', 'folder synced with out.tar']);
  assert.deepEqual(await realFiles.readFile(join(dir, 'out.tar')), await realFiles.readFile(join(dir, 'linked.tar')));
  await rm(join(dir, 'linked.tar'));
  // A file that is there already is left as it is.
  await assert.rejects(packTar(join(dir, 'in'), join(dir, 'out.tar'), 'out', 2), /EEXIST/);
  assert.deepEqual((await readdir(dir)).sort(), ['in', 'out.tar']);
  await rm(join(dir, 'out.tar'));
  copyFails = true;
  await assert.rejects(packTar(join(dir, 'in'), join(dir, 'out.tar'), 'out'), /EIO/);
  assert.deepEqual(await readdir(dir), ['in']);
});

test('the zip of a download has its name on disk before it is ready', async () => {
  const folder = join(dir, 'downloads');
  await makeDirectory(folder, 0o700);
  if (process.platform !== 'win32') assert.equal(statSync(folder).mode & 0o777, 0o700, 'for the server alone');
  assert.equal(dirname(folder), dir);
  const request = {
    folder, id: 'x', orgId: 'o', userId: 'u', topName: 'x', uploads: dir, deftVersion: null,
    limits: { maxBytes: 1e6, keepFreeBytes: 0, roomShare: 0.5, maxMs: 10_000 }, zip: { mostBytes: 1e6, roomBytes: 1e6 },
  };
  assert.equal((await makeDownload(request, 'postgres://unused')).ok, true);
  assert.deepEqual(steps, ['x.zip written and synced', 'folder synced with x.zip']);
  failing = true;
  await rm(join(folder, 'x.zip'));
  assert.deepEqual(await makeDownload(request, 'postgres://unused'), { ok: false, failure: 'error' });
});

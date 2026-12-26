/** An export is on disk before it is called finished: the tar of the command, and the zip of "Download your data". */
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
let failing = false;
/** The files made in the folder that is synced, at that moment. */
const made = (dir: string) => ['out.tar', 'x.zip'].filter((name) => existsSync(join(dir, name)));
mock.module('../src/lib/sync-directory.js', { namedExports: {
  makeDirectory,
  syncDirectory: async (dir: string) => {
    steps.push(`folder synced with ${made(dir).join()}`);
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
const { packTar } = await import('../src/lib/workspace-export/tar.js');
const { makeDownload } = await import('../src/lib/workspace-export/member-download.js');

let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'deft-exports-on-disk-'));
  await mkdir(join(dir, 'in'));
  await writeFile(join(dir, 'in', 'a.txt'), 'a');
});
afterEach(async () => {
  steps.length = 0; failing = noLinks = copyFails = false; stuck = () => false;
  for (const name of await readdir(dir)) if (name.endsWith('.partial')) await rm(join(dir, name));
  await rm(join(dir, 'out.tar'), { force: true });
});
after(() => rm(dir, { recursive: true, force: true }));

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

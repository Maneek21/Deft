// An uploaded file is on disk before the upload is answered (lib/drive-file-store.ts).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

const cwd = process.cwd();
let dir: string;
let store: typeof import('../src/lib/drive-file-store.js');
let root: string;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'deft-on-disk-'));
  // The uploads folder is `uploads` under the working directory, read once at import.
  process.chdir(dir);
  store = await import('../src/lib/drive-file-store.js');
  root = (await import('../src/lib/file-store.js')).localFileStore.rootDir;
  process.chdir(cwd);
});
after(() => rm(dir, { recursive: true, force: true }));

const bytes = () => new Response('hello').body!;

test('the folder is forced to disk after the file is in it and before the answer', async (t) => {
  assert.equal(root.startsWith(dir) || root.includes('deft-on-disk-'), true);
  const key = `${randomUUID()}.txt`;
  const seen: Array<{ folder: string; fileThere: boolean }> = [];
  t.mock.method(store.driveFileDisk, 'syncDirectory', async (folder: string) => {
    seen.push({ folder, fileThere: existsSync(join(root, key)) });
  });
  const written = await store.writeDriveFileStream(key, bytes(), 5);
  assert.equal(written.size, 5);
  assert.equal(seen.length, 2, 'the new uploads folder, then the file');
  assert.equal(seen[0]!.fileThere, false);
  assert.deepEqual(seen[1], { folder: root, fileThere: true });

  const next = `${randomUUID()}.txt`;
  await store.writeDriveFileStream(next, bytes(), 5);
  assert.equal(seen.length, 3, 'a folder that was there before needs no extra step');
});

test('a folder that cannot be forced to disk fails the upload and leaves no file', async (t) => {
  const key = `${randomUUID()}.txt`;
  t.mock.method(store.driveFileDisk, 'syncDirectory', async () => { throw new Error('no disk'); });
  await assert.rejects(store.writeDriveFileStream(key, bytes(), 5), /no disk/);
  assert.equal(existsSync(join(root, key)), false);
  assert.equal(existsSync(join(root, '.drive-parts', key)), false);
});

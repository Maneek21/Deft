/** Uploaded files are written to disk before the upload is confirmed. */
import assert from 'node:assert/strict';
import { basename, join, resolve } from 'node:path';
import { beforeEach, mock, test as nodeTest } from 'node:test';

// A folder is not synced on Windows (lib/sync-directory.ts).
const test = process.platform === 'win32' ? nodeTest.skip : nodeTest;

// Stand-ins for the file handles that record every step. No disk I/O.
const files = new Map<string, string>();
const steps: string[] = [];
/** Paths whose sync fails, and with which code; 'file' is any written file. */
const failing = new Map<string, string>();
/** Folders that cannot be opened, and with which code. */
const closed = new Map<string, string>();
let openFolders = 0;
let held: { path: string; reached: () => void; until: Promise<void> } | null = null;

const failure = (code: string) => Object.assign(new Error(`stand-in ${code}`), { code });
async function sync(label: string, path: string) {
  steps.push(`sync ${label}`);
  if (held?.path === path) { held.reached(); await held.until; }
  if (failing.has(path)) throw failure(failing.get(path)!);
  steps.push(`synced ${label}`);
}
type Handle = { path: string };
const append = (path: string, bytes: Uint8Array) => {
  steps.push('write');
  files.set(path, files.get(path)! + Buffer.from(bytes).toString());
};
mock.module('node:fs/promises', { namedExports: {
  ...await import('node:fs/promises'),
  mkdir: async (path: string) => { steps.push(`mkdir ${basename(path)}`); },
  open: async (path: string, flags: string) => {
    if (flags === 'r') {
      if (closed.has(path)) throw failure(closed.get(path)!);
      openFolders += 1;
      return { sync: () => sync(basename(path), path), close: async () => { openFolders -= 1; } };
    }
    assert.equal(flags, 'wx');
    if (files.has(path)) throw failure('EEXIST');
    files.set(path, '');
    return {
      path,
      write: async (bytes: Uint8Array, offset: number, length: number) => {
        append(path, bytes.subarray(offset, offset + length));
        return { bytesWritten: length };
      },
      writeFile: async (bytes: Uint8Array) => append(path, bytes),
      sync: () => sync('file', 'file'),
      close: async () => { steps.push('close'); },
    };
  },
  writeFile: async (target: Handle, bytes: Uint8Array) => append(target.path, bytes),
  rename: async (from: string, to: string) => {
    steps.push('rename');
    files.set(to, files.get(from)!);
    files.delete(from);
  },
  link: async (from: string, to: string) => {
    if (files.has(to)) throw failure('EEXIST');
    steps.push('link');
    files.set(to, files.get(from)!);
  },
  unlink: async (path: string) => {
    if (!files.delete(path)) throw failure('ENOENT');
    steps.push(`unlink ${basename(path)}`);
  },
} });

const { syncDirectory } = await import('../src/lib/sync-directory.js');
const { LocalFileStore, localFileStore } = await import('../src/lib/file-store.js');
const { writeDriveFileStream } = await import('../src/lib/drive-file-store.js');
const { LocalAppAttachmentObjectStore } = await import('../src/lib/app-attachment-object-store.js');

const objectId = '11111111-1111-4111-8111-111111111111';
const bytes = Buffer.from('new');
const places = [
  {
    name: 'put', key: 'report.txt', dir: join('/stand-in', 'put'),
    write: () => new LocalFileStore('/stand-in/put').put('report.txt', bytes),
    order: ['mkdir put', 'write', 'sync file', 'synced file', 'close', 'rename', 'sync put', 'synced put'],
  },
  {
    name: 'writeDriveFileStream', key: 'drive.txt', dir: localFileStore.rootDir,
    write: () => writeDriveFileStream('drive.txt', new Response(bytes).body!, bytes.length),
    order: ['mkdir uploads', 'mkdir .drive-parts', 'write', 'sync file', 'synced file', 'close', 'link',
      'sync uploads', 'synced uploads', 'unlink drive.txt'],
  },
  {
    name: 'putExclusive', key: objectId, dir: join('/stand-in', 'objects'),
    write: () => new LocalAppAttachmentObjectStore('/stand-in/objects').putExclusive(objectId, bytes, new AbortController().signal),
    order: ['mkdir objects', 'write', 'sync file', 'synced file', 'close', 'sync objects', 'synced objects'],
  },
];

beforeEach(async () => {
  held = null;
  failing.clear();
  closed.clear();
  files.clear();
  // The folders' own entries are synced by the first write; the tests below start after it.
  for (const place of places) await place.write();
  files.clear();
  steps.length = 0;
});

function hold(path: string) {
  let reached!: () => void;
  let release!: () => void;
  const atSync = new Promise<void>((resolve) => { reached = resolve; });
  held = { path, reached, until: new Promise<void>((resolve) => { release = resolve; }) };
  return { atSync, release };
}

for (const { name, key, dir, write, order } of places) {
  const path = join(dir, key);

  test(`${name}: the file, then its folder, are synced before the answer`, async () => {
    const { atSync, release } = hold(dir);
    let answered = false;
    const writing = write().then(() => { answered = true; });
    await Promise.race([atSync, writing]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(answered, false, 'no answer while the folder sync runs');
    release();
    await writing;
    assert.deepEqual(steps, order);
    assert.deepEqual([...files], [[path, 'new']]);
  });

  test(`${name}: a failed file sync is an error`, async () => {
    failing.set('file', 'EIO');
    await assert.rejects(write(), { code: 'EIO' });
    // An app attachment's object stays in place, as after any failed write.
    assert.deepEqual([...files.keys()], name === 'putExclusive' ? [path] : []);
  });

  test(`${name}: a failed folder sync is an error`, async () => {
    failing.set(dir, 'EIO');
    await assert.rejects(write(), { code: 'EIO' });
    assert.deepEqual([...files], name === 'writeDriveFileStream' ? [] : [[path, 'new']]);
    failing.set(dir, 'ENOSPC');
    files.clear();
    await assert.rejects(write());
  });

  test(`${name}: a folder that cannot be opened or synced does not refuse the file`, async () => {
    closed.set(dir, 'EACCES');
    await write();
    assert.deepEqual([...files], [[path, 'new']]);
    closed.clear();
    files.clear();
    failing.set(dir, 'EINVAL');
    await write();
    assert.deepEqual([...files], [[path, 'new']]);
  });

  test(`${name}: every folder above a new one is synced once, before the file is written`, async (t) => {
    const root = resolve(`/new-${name}/uploads/clips`);
    const { rootDir } = localFileStore;
    t.after(() => { Object.assign(localFileStore, { rootDir }); });
    Object.assign(localFileStore, { rootDir: root });
    const writeNew = {
      put: () => localFileStore.put('a', bytes),
      writeDriveFileStream: () => writeDriveFileStream('a', new Response(bytes).body!, bytes.length),
      putExclusive: () => new LocalAppAttachmentObjectStore(root).putExclusive(objectId, bytes, new AbortController().signal),
    }[name]!;
    await writeNew();
    assert.deepEqual(steps.slice(0, steps.indexOf('write')).filter((step) => step.startsWith('sync')),
      ['sync uploads', 'synced uploads', `sync new-${name}`, `synced new-${name}`, 'sync ', 'synced ']);
    files.clear();
    steps.length = 0;
    await writeNew();
    assert.deepEqual(steps.filter((step) => step.startsWith('sync ')), ['sync file', 'sync clips']);
  });
}

test('syncDirectory: a refusal is skipped, any other failure is an error, the handle is closed', async () => {
  for (const at of [closed, failing]) {
    for (const code of ['EACCES', 'EPERM', 'EROFS', 'EISDIR', 'EINVAL', 'EBADF', 'ENOTSUP', 'EOPNOTSUPP']) {
      at.set('/folder', code);
      await syncDirectory('/folder');
    }
    for (const code of ['EIO', 'ENOSPC', 'EDQUOT', 'ENOENT']) {
      at.set('/folder', code);
      await assert.rejects(syncDirectory('/folder'), { code });
    }
    at.clear();
  }
  assert.equal(openFolders, 0);
});

test('put: a failed file sync keeps the bytes that were there', async () => {
  const path = join('/stand-in/put', 'report.txt');
  files.set(path, 'old');
  failing.set('file', 'EIO');
  await assert.rejects(places[0]!.write(), { code: 'EIO' });
  assert.deepEqual([...files], [[path, 'old']]);
});

test('writeDriveFileStream: an existing key is refused and kept', async () => {
  const path = join(localFileStore.rootDir, 'drive.txt');
  files.set(path, 'old');
  await assert.rejects(places[1]!.write(), { code: 'EEXIST' });
  assert.deepEqual([...files], [[path, 'old']]);
});

test('a new folder: its parent is synced once, also for two uploads at once', async () => {
  const store = new LocalFileStore('/new-once/clips');
  const { atSync, release } = hold('/new-once');
  const both = Promise.all([store.put('a', bytes), store.put('b', bytes)]);
  await Promise.race([atSync, both]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([...files.keys()], [], 'both wait for the parent');
  release();
  await both;
  await store.put('c', bytes);
  assert.equal(steps.filter((step) => step === 'sync new-once').length, 1);
  assert.equal(steps.filter((step) => step === 'mkdir clips').length, 3);
  assert.equal(files.size, 3);
});

test('a new folder: a failed sync of its parent is tried again', async () => {
  const store = new LocalFileStore('/new-retry/clips');
  failing.set('/new-retry', 'EIO');
  await assert.rejects(store.put('a', bytes), { code: 'EIO' });
  assert.equal(files.size, 0);
  failing.clear();
  await store.put('a', bytes);
  assert.equal(steps.filter((step) => step === 'sync new-retry').length, 2);
  assert.equal(files.size, 1);
});

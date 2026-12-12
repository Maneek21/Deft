/**
 * Where clip and emoji files live (169): the API's own uploads folder, like
 * every other file, with files from the previous folder still read and
 * deleted. No database.
 *
 * Run: pnpm --filter @deft/api exec tsx --test test/uploaded-media.test.ts
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { localFileStore } from '../src/lib/file-store.js';
import { MovedFolderStore, clipFiles, emojiFiles } from '../src/lib/uploaded-media.js';
import { DEFAULT_WORKSPACE_LIMITS, WorkspaceLimitError, _setVolumeStatsForTest, _setWorkspaceLimitsForTest } from '../src/lib/workspace-limits.js';

afterEach(() => {
  _setWorkspaceLimitsForTest(undefined);
  _setVolumeStatsForTest(null);
});

async function folders(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), 'deft-uploaded-media-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  return { base, current: join(base, 'api', 'uploads', 'clips'), previous: join(base, 'uploads', 'clips') };
}

test('clips and emoji are kept inside the folder every other file is kept in', () => {
  assert.equal(localFileStore.rootDir, resolve('uploads'));
  assert.equal(clipFiles.rootDir, join(localFileStore.rootDir, 'clips'));
  assert.equal(emojiFiles.rootDir, join(localFileStore.rootDir, 'emoji'));
  assert.equal(clipFiles.previousDir, resolve('..', '..', 'uploads', 'clips'));
  assert.equal(emojiFiles.previousDir, resolve('..', '..', 'uploads', 'emoji'));
});

/** True when the code takes the folder the process runs in, or names the uploads folder in a path. Comment lines don't count. */
function buildsUploadsPath(source: string): boolean {
  return source.split('\n').some((line) => !/^\s*(\/\/|\/\*|\*)/.test(line)
    && /\bcwd\(\)|\benv\.PWD\b|['"`/\\]uploads(['"`]|[/\\](clips|emoji|app-attachments))/.test(line));
}

test('the scan sees each way to build the path, also after a route that ends in /*', () => {
  const route = "app.use('/api/x/*', limiter);\n";
  for (const code of [
    "const dir = join(process.cwd(), 'data');",
    "const dir = join(cwd(), 'data');",
    "const dir = `${process.env.PWD}/data`;",
    "const dir = './uploads/clips';",
    "const dir = resolve(import.meta.dirname, '../../../uploads');",
    "const dir = resolve('.', 'uploads');",
  ]) assert.equal(buildsUploadsPath(`${route}${code}\n/* later */`), true, code);
  for (const code of [route, "import { uploadsRoot } from './uploads-root.js';", ' * files in process.cwd()/uploads', "// join(process.cwd(), 'uploads')"])
    assert.equal(buildsUploadsPath(code), false, code);
});

test('only lib/uploads-root.ts builds the path of the uploads folder', async () => {
  const src = fileURLToPath(new URL('../src/', import.meta.url));
  const builders: string[] = [];
  for (const name of await readdir(src, { recursive: true })) {
    if (!name.endsWith('.ts') || name.endsWith('.test.ts')) continue;
    if (buildsUploadsPath(await readFile(join(src, name), 'utf8'))) builders.push(name.replaceAll('\\', '/'));
  }
  assert.deepEqual(builders, ['lib/uploads-root.ts']);
});

test('a new file goes to the current folder only; the previous folder is never created', async (t) => {
  const { base, current, previous } = await folders(t);
  const store = new MovedFolderStore(current, previous);
  await store.put('new.webm', Buffer.from('new'));
  assert.equal(await readFile(join(current, 'new.webm'), 'utf8'), 'new');
  assert.equal((await store.get('new.webm')).toString(), 'new');
  assert.equal(await store.locate('new.webm'), join(current, 'new.webm'));
  assert.deepEqual(await readdir(base), ['api']);
  await store.delete('new.webm');
  assert.equal(await store.stat('new.webm'), null);
});

test('a file in the previous folder is still found, until it is deleted', async (t) => {
  const { current, previous } = await folders(t);
  await mkdir(previous, { recursive: true });
  await writeFile(join(previous, 'old.webm'), 'old');
  const store = new MovedFolderStore(current, previous);
  // The current folder does not exist yet.
  assert.equal((await store.get('old.webm')).toString(), 'old');
  await mkdir(current, { recursive: true });
  assert.equal((await store.get('old.webm')).toString(), 'old');
  assert.equal((await store.stat('old.webm'))?.size, 3);
  assert.equal(await store.locate('old.webm'), join(previous, 'old.webm'));
  await store.delete('old.webm');
  assert.deepEqual(await readdir(previous), []);
  await assert.rejects(store.get('old.webm'), { code: 'ENOENT' });
});

test('a file in both folders: the current one is read, and deleting removes both', async (t) => {
  const { current, previous } = await folders(t);
  for (const [dir, text] of [[current, 'current'], [previous, 'previous']] as const) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'both.webm'), text);
  }
  const store = new MovedFolderStore(current, previous);
  assert.equal((await store.get('both.webm')).toString(), 'current');
  assert.equal(await store.locate('both.webm'), join(current, 'both.webm'));
  await store.delete('both.webm');
  assert.deepEqual([await readdir(current), await readdir(previous)], [[], []]);
});

test('a file in neither folder is missing, also when neither folder exists', async (t) => {
  const { current, previous } = await folders(t);
  const store = new MovedFolderStore(current, previous);
  await assert.rejects(store.get('none.webm'), { code: 'ENOENT' });
  assert.equal(await store.stat('none.webm'), null);
  assert.equal(await store.locate('none.webm'), join(current, 'none.webm'));
  await store.delete('none.webm');
});

test('both paths can be the same folder on disk', async (t) => {
  const { base, current, previous } = await folders(t);
  await mkdir(join(base, 'uploads', 'clips'), { recursive: true });
  await mkdir(join(base, 'api'));
  await symlink(join(base, 'uploads'), join(base, 'api', 'uploads'), 'junction');
  await writeFile(join(previous, 'old.webm'), 'old');
  const store = new MovedFolderStore(current, previous);
  await store.put('new.webm', Buffer.from('new'));
  assert.equal((await store.get('old.webm')).toString(), 'old');
  assert.deepEqual((await readdir(previous)).sort(), ['new.webm', 'old.webm']);
  await store.delete('new.webm');
  await store.delete('old.webm');
  assert.deepEqual(await readdir(previous), []);
});

test('a read that fails for another reason is not answered from the previous folder', async (t) => {
  const { current, previous } = await folders(t);
  await mkdir(join(current, 'odd.webm'), { recursive: true });
  await mkdir(previous, { recursive: true });
  await writeFile(join(previous, 'odd.webm'), 'previous');
  await assert.rejects(new MovedFolderStore(current, previous).get('odd.webm'), (error: NodeJS.ErrnoException) => error.code !== 'ENOENT');
});

test('the storage limit measures the folder the file is written to, and a refused file is not stored', async (t) => {
  const { current, previous } = await folders(t);
  const store = new MovedFolderStore(current, previous);
  const measured: string[] = [];
  let free = 900_000;
  _setWorkspaceLimitsForTest(DEFAULT_WORKSPACE_LIMITS, () => undefined);
  _setVolumeStatsForTest(async (dir) => { measured.push(dir); return { bsize: 4096, blocks: 1_000_000, bfree: free, bavail: free }; });
  await store.put('fits.webm', Buffer.from('fits'));
  free = 50_000; // 95% used, over the 90% limit
  await assert.rejects(store.put('refused.webm', Buffer.from('refused')),
    (error: unknown) => error instanceof WorkspaceLimitError && error.code === 'WORKSPACE_STORAGE_FULL');
  assert.deepEqual(measured, [current, current]);
  assert.deepEqual(await readdir(current), ['fits.webm']);
});

test('a key is one plain file name in both folders', async (t) => {
  const { base, current, previous } = await folders(t);
  for (const dir of [current, previous]) await mkdir(dir, { recursive: true });
  await writeFile(join(base, 'uploads', 'secret.txt'), 'secret');
  await writeFile(join(base, 'api', 'uploads', 'secret.txt'), 'secret');
  const store = new MovedFolderStore(current, previous);
  for (const key of ['', '.', '..', '../secret.txt', '..\\secret.txt', '/etc/passwd', 'nested/file.webm']) {
    await assert.rejects(store.get(key), /Invalid storage key/);
    await assert.rejects(store.put(key, Buffer.from('x')), /Invalid storage key/);
    await assert.rejects(store.stat(key), /Invalid storage key/);
    await assert.rejects(store.locate(key), /Invalid storage key/);
    await assert.rejects(store.delete(key), /Invalid storage key/);
  }
  assert.equal(await readFile(join(base, 'uploads', 'secret.txt'), 'utf8'), 'secret');
});

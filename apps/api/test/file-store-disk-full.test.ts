import assert from 'node:assert/strict';
import { join } from 'node:path';
import { afterEach, mock, test } from 'node:test';
import {
  _setVolumeStatsForTest, _setWorkspaceLimitsForTest, DEFAULT_WORKSPACE_LIMITS, WorkspaceLimitError,
} from '../src/lib/workspace-limits.js';

// Model a write that accepts one byte before running out of room. No disk I/O.
const files = new Map<string, string>();
const removed: string[] = [];
let failure: 'ENOSPC' | 'EDQUOT' | 'open' | null = null;
type Handle = { path: string; sync(): Promise<void>; close(): Promise<void> };
mock.module('node:fs/promises', { namedExports: {
  mkdir: async () => undefined,
  open: async (path: string, flags: string): Promise<Handle> => {
    const handle = { path, sync: async () => undefined, close: async () => undefined };
    if (flags === 'r') return handle;
    assert.equal(flags, 'wx');
    if (failure === 'open') throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    assert.ok(!files.has(path));
    files.set(path, '');
    return handle;
  },
  writeFile: async (target: string | Handle, bytes: Uint8Array) => {
    const path = typeof target === 'string' ? target : target.path;
    files.set(path, Buffer.from(failure ? bytes.subarray(0, 1) : bytes).toString());
    if (failure) throw Object.assign(new Error('write refused'), { code: failure });
  },
  rename: async (from: string, to: string) => {
    files.set(to, files.get(from)!);
    files.delete(from);
  },
  unlink: async (path: string) => { removed.push(path); files.delete(path); },
  readFile: assert.fail,
  stat: assert.fail,
} });

const { LocalFileStore } = await import('../src/lib/file-store.js');
const store = new LocalFileStore('synthetic-store');
const key = 'report.txt';
const path = join(store.rootDir, key);
const put = () => store.put(key, Buffer.from('complete'));
function full(error: unknown): boolean {
  return error instanceof WorkspaceLimitError && error.status === 413
    && error.code === 'WORKSPACE_STORAGE_FULL' && /not saved/.test(error.message);
}

afterEach(() => {
  _setWorkspaceLimitsForTest(undefined);
  _setVolumeStatsForTest(null);
  files.clear();
  removed.length = 0;
  failure = null;
});

test('self-hosted: a full disk reports the storage error and removes the partial upload', async () => {
  _setWorkspaceLimitsForTest(null);
  failure = 'ENOSPC';
  const error = await put().catch((err: unknown) => err);
  assert.deepEqual([full(error), files.size], [true, 0]);
});

test('self-hosted: a failed replacement keeps the old bytes until a successful write', async () => {
  _setWorkspaceLimitsForTest(null);
  files.set(path, 'original');
  failure = 'EDQUOT';
  await assert.rejects(put(), full);
  assert.deepEqual([...files], [[path, 'original']]);
  failure = null;
  await put();
  assert.deepEqual([...files], [[path, 'complete']]);
});

test('a full disk before file creation leaves nothing to unlink', async () => {
  _setWorkspaceLimitsForTest(null);
  failure = 'open';
  await assert.rejects(put(), full);
  assert.deepEqual(removed, []);
});

test('hosted: a reservation refusal precedes creation and a failed write still cleans up', async () => {
  _setWorkspaceLimitsForTest(DEFAULT_WORKSPACE_LIMITS, () => undefined);
  let free = 1;
  _setVolumeStatsForTest(async () => ({ bsize: 4096, blocks: 1_000_000, bfree: free, bavail: free }));
  await assert.rejects(put(), full);
  assert.deepEqual(removed, []);
  assert.equal(files.size, 0);
  free = 900_000;
  failure = 'ENOSPC';
  await assert.rejects(put(), full);
  assert.equal(files.size, 0);
});

import { mkdir, open } from 'node:fs/promises';
import { dirname } from 'node:path';

/** Write a folder's entries to disk, so a new file or folder in it stays. Windows cannot open a folder for this, so it is skipped there. Any failure is an error. */
export async function syncDirectoryStrict(dir: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await open(dir, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** What a file system answers when it does not let a folder be opened or synced. Not EROFS: a failed disk can turn read-only. */
const REFUSALS = new Set(['EACCES', 'EPERM', 'EISDIR', 'EINVAL', 'EBADF', 'ENOTSUP', 'EOPNOTSUPP']);

/** The same, but a folder that cannot be opened or synced is skipped, as PostgreSQL does. A disk error is still an error. */
export async function syncDirectory(dir: string): Promise<void> {
  try {
    await syncDirectoryStrict(dir);
  } catch (error) {
    if (!REFUSALS.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

/** Sync every folder above this one: making it may have made several of them. */
async function syncFoldersAbove(dir: string): Promise<void> {
  for (let above = dirname(dir); above !== dir; dir = above, above = dirname(dir)) await syncDirectory(above);
}

/** Folders whose own entry is on disk, or on its way there, in this process. */
const madeDirectories = new Map<string, Promise<void>>();

/** Make a folder for files. The folders above it are synced once per process; a failed sync is tried again by the next call. `mode`: who may use the ones it makes. */
export async function makeDirectory(dir: string, mode?: number): Promise<void> {
  await mkdir(dir, { recursive: true, mode });
  let synced = madeDirectories.get(dir);
  if (!synced) {
    synced = syncFoldersAbove(dir).catch((error: unknown) => {
      madeDirectories.delete(dir);
      throw error;
    });
    madeDirectories.set(dir, synced);
  }
  await synced;
}

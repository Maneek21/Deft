import { mkdir, open } from 'node:fs/promises';
import { dirname } from 'node:path';

/** Write a folder's entries to disk, so a new file or folder in it stays. Windows cannot open a folder for this, so it is skipped there. */
export async function syncDirectory(dir: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await open(dir, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Folders whose own entry is on disk, or on its way there, in this process. */
const madeDirectories = new Map<string, Promise<void>>();

/** Make a folder for files. Its own entry in its parent is synced once per process; a failed sync is tried again by the next call. */
export async function makeDirectory(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  let synced = madeDirectories.get(dir);
  if (!synced) {
    synced = syncDirectory(dirname(dir)).catch((error: unknown) => {
      madeDirectories.delete(dir);
      throw error;
    });
    madeDirectories.set(dir, synced);
  }
  await synced;
}

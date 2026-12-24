import { open } from 'node:fs/promises';

/**
 * Flush a directory's entries so a new file or folder in it survives a power cut. Windows
 * cannot open a directory for fsync; hosted cells run Linux, so on Windows
 * (development only) this step is skipped.
 */
export async function syncDirectory(dir: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await open(dir, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

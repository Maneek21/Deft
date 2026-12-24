import { randomUUID } from 'node:crypto';
import { open, readFile, rename, stat as fsStat, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { makeDirectory, syncDirectory } from './sync-directory.js';
import { uploadsRoot } from './uploads-root.js';
import { isDiskFullError, reserveStorage, storageFullError } from './workspace-limits.js';

export type StoredFileStat = {
  size: number;
  modifiedAt: Date;
};

export interface FileStore {
  put(key: string, bytes: Uint8Array): Promise<void>;
  get(key: string, options?: Readonly<{ signal?: AbortSignal; maxBytes: number }>): Promise<Buffer>;
  stat(key: string): Promise<StoredFileStat | null>;
  delete(key: string): Promise<void>;
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && 'code' in error
    && error.code === 'ENOENT';
}

/** Where a storage key lives under an uploads folder. A key is one plain file name; anything else is refused. */
export function localStorageKeyPath(rootDir: string, key: string): string {
  const normalized = key.trim();
  if (!normalized || normalized === '.' || normalized === '..' || /[\\/]/.test(normalized)) {
    throw new Error('Invalid storage key');
  }
  return join(rootDir, normalized);
}

export class LocalFileStore implements FileStore {
  readonly rootDir: string;

  constructor(rootDir = uploadsRoot()) {
    this.rootDir = resolve(rootDir);
  }

  private pathFor(key: string): string {
    return localStorageKeyPath(this.rootDir, key);
  }

  /**
   * Publish only complete files, on disk before this returns. A failed replacement must leave the previous bytes intact.
   * When only the folder's sync fails, the new file stays: it may have replaced one that a record points to.
   */
  async put(key: string, bytes: Uint8Array): Promise<void> {
    const path = this.pathFor(key);
    const temporary = join(this.rootDir, `.upload-${randomUUID()}.tmp`);
    let release = (): void => undefined;
    let created = false;
    try {
      await makeDirectory(this.rootDir);
      release = await reserveStorage(this.rootDir, bytes.byteLength);
      const handle = await open(temporary, 'wx');
      created = true;
      try {
        await writeFile(handle, bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, path);
      await syncDirectory(this.rootDir);
    } catch (error) {
      if (created) await unlink(temporary).catch(() => undefined);
      if (!isDiskFullError(error)) throw error;
      console.warn('[workspace-limit] the disk refused a file write (full or over quota)');
      throw storageFullError(null);
    } finally {
      release();
    }
  }

  async get(key: string, options?: Readonly<{ signal?: AbortSignal; maxBytes: number }>): Promise<Buffer> {
    if (!options) return readFile(this.pathFor(key));
    if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 0) throw new Error('Invalid file read limit');
    options.signal?.throwIfAborted();
    const handle = await open(this.pathFor(key), 'r');
    try {
      options.signal?.throwIfAborted();
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of handle.createReadStream({ signal: options.signal, autoClose: false })) {
        size += chunk.length;
        if (size > options.maxBytes) throw new Error('File exceeds read limit');
        chunks.push(chunk);
      }
      options.signal?.throwIfAborted();
      return Buffer.concat(chunks, size);
    } finally { await handle.close(); }
  }

  async stat(key: string): Promise<StoredFileStat | null> {
    try {
      const result = await fsStat(this.pathFor(key));
      return { size: result.size, modifiedAt: result.mtime };
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await unlink(this.pathFor(key));
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
}

export const localFileStore = new LocalFileStore();

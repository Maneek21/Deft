import { createHash, randomUUID } from 'node:crypto';
import { open, readFile, rename, stat as fsStat, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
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

/** The stored bytes are not the ones recorded: missing, another size or another hash. */
export class StoredFileChangedError extends Error {
  constructor() { super('Stored file changed'); this.name = 'StoredFileChangedError'; }
}

/** Where a storage key lives under an uploads folder. A key is one plain file name; anything else is refused. */
export function localStorageKeyPath(rootDir: string, key: string): string {
  const normalized = key.trim();
  if (!normalized || normalized === '.' || normalized === '..' || /[\\/]/.test(normalized)) {
    throw new Error('Invalid storage key');
  }
  return join(rootDir, normalized);
}

const MAX_VERIFIED_SHA_CACHE = 2048;
const verifiedShaCache = new Map<string, string>();

function shaCacheKey(info: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

function getCachedSha256(key: string): string | undefined {
  const hit = verifiedShaCache.get(key);
  if (hit === undefined) return undefined;
  verifiedShaCache.delete(key);
  verifiedShaCache.set(key, hit);
  return hit;
}

function setCachedSha256(key: string, sha256: string): void {
  verifiedShaCache.delete(key);
  verifiedShaCache.set(key, sha256);
  if (verifiedShaCache.size > MAX_VERIFIED_SHA_CACHE) {
    const oldest = verifiedShaCache.keys().next().value;
    if (oldest !== undefined) verifiedShaCache.delete(oldest);
  }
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

  /**
   * Stream bytes into this store's rootDir without buffering the full file in memory.
   * Enforces maxBytes, storage limit reservation on rootDir, fsync, atomic rename, and directory sync.
   */
  async putStream(
    key: string,
    bytes: AsyncIterable<Uint8Array>,
    options: { maxBytes: number; reserve?: number; onChunk?: (chunk: Buffer) => void },
  ): Promise<{ size: number }> {
    const path = this.pathFor(key);
    const temporary = join(this.rootDir, `.upload-${randomUUID()}.tmp`);
    let release = (): void => undefined;
    let created = false;
    let handle: Awaited<ReturnType<typeof open>> | null = null;
    try {
      await makeDirectory(this.rootDir);
      release = await reserveStorage(this.rootDir, Math.min(options.reserve ?? options.maxBytes, options.maxBytes));
      handle = await open(temporary, 'wx');
      created = true;
      let size = 0;
      for await (const raw of bytes) {
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
        size += chunk.byteLength;
        if (size > options.maxBytes) {
          throw new Error('STREAM_TOO_LARGE');
        }
        options.onChunk?.(chunk);
        let offset = 0;
        while (offset < chunk.byteLength) {
          const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
          offset += bytesWritten;
        }
      }
      await handle.sync();
      await handle.close();
      handle = null;
      await rename(temporary, path);
      await syncDirectory(this.rootDir);
      return { size };
    } catch (error) {
      if (handle) await handle.close().catch(() => undefined);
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

  /**
   * Opens `key` and checks, before any byte is sent, that it is exactly
   * `expectedBytes` long and (when `expectedSha256` is non-null) hashes to
   * `expectedSha256`, reusing a bounded LRU cache keyed on
   * `(dev, ino, size, mtimeNs, ctimeNs)` for immutable repeat downloads.
   * Then answers a web stream of the same open file from its start, which
   * verifies size (and hash when non-null) as bytes stream out, holding back
   * its last chunk until the check passes and cutting the response short if
   * the bytes changed meanwhile.
   */
  async openVerified(key: string, expectedBytes: number, expectedSha256: string | null,
    signal?: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(this.pathFor(key), 'r');
    } catch (error) {
      if (isMissing(error)) throw new StoredFileChangedError();
      throw error;
    }
    let cacheKey: string | null = null;
    try {
      const info = await handle.stat({ bigint: true });
      if (Number(info.size) !== expectedBytes) throw new StoredFileChangedError();
      if (expectedSha256 !== null) {
        cacheKey = shaCacheKey(info);
        const cached = getCachedSha256(cacheKey);
        if (cached !== undefined) {
          if (cached !== expectedSha256) {
            verifiedShaCache.delete(cacheKey);
            throw new StoredFileChangedError();
          }
        } else {
          const hash = createHash('sha256');
          const buffer = Buffer.allocUnsafe(64 * 1024);
          let position = 0;
          for (;;) {
            signal?.throwIfAborted();
            const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, position);
            if (bytesRead === 0) break;
            hash.update(buffer.subarray(0, bytesRead));
            position += bytesRead;
            if (position > expectedBytes) break;
          }
          const digest = `sha256:${hash.digest('hex')}`;
          if (position !== expectedBytes || digest !== expectedSha256) throw new StoredFileChangedError();
          setCachedSha256(cacheKey, digest);
        }
      }
    } catch (error) {
      await handle.close().catch(() => undefined);
      throw error;
    }
    // Buffered by bytes (64 KiB), not by chunks: a reader that stops reading never makes the whole file sit in memory.
    const source = Readable.toWeb(handle.createReadStream({ start: 0, highWaterMark: 64 * 1024, autoClose: true }), {
      strategy: new ByteLengthQueuingStrategy({ highWaterMark: 64 * 1024 }),
    }) as unknown as ReadableStream<Uint8Array>;
    const hash = expectedSha256 !== null ? createHash('sha256') : null;
    let size = 0;
    // The last chunk is held back until every byte is checked, so a file that
    // changed after the first pass never reaches its full length: the response
    // is cut short instead of completing.
    let held: Uint8Array | null = null;
    return source.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength;
        if (size > expectedBytes) {
          if (cacheKey) verifiedShaCache.delete(cacheKey);
          controller.error(new StoredFileChangedError());
          return;
        }
        hash?.update(chunk);
        if (held) controller.enqueue(held);
        held = chunk;
      },
      flush(controller) {
        if (size !== expectedBytes || (hash !== null && `sha256:${hash.digest('hex')}` !== expectedSha256)) {
          if (cacheKey) verifiedShaCache.delete(cacheKey);
          controller.error(new StoredFileChangedError());
          return;
        }
        if (held) controller.enqueue(held);
      },
    }));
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

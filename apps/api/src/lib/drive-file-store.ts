// Streaming reads and writes of drive files on the uploads volume (spec 3.2:
// a 1 GB app machine, so a file is never held whole in memory). The bytes
// live in the same folder and under the same kind of key as every other
// upload (lib/file-store.ts localFileStore); this module only adds a
// streamed path beside its whole-buffer one, with the same storage limit:
// room is reserved up front for the declared size (reserveStorage, hosted
// cells refuse at DEFT_HOSTED_LIMIT_STORAGE_PERCENT of the volume), and a
// write the disk refuses is removed and answered as the workspace's storage
// limit.
//
// An upload is written to a part file under PARTS_DIR and linked to its key
// only once every byte has arrived, so a crash mid-upload leaves only a part
// file, which sweepStaleDriveFileParts removes once it is an hour old (the
// worker sweeps every half hour). A write
// that stalls (STALL_MS without a byte) or runs past MAX_UPLOAD_MS is
// cancelled. Concurrent streams are capped per process (and per
// person) by the slots below, so slow clients can't hold the machine; a
// download's slot is freed however it ends (deliverWithRelease).
import { createHash } from 'node:crypto';
import { link, mkdir, open, readdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { ATTACHMENT_HEAD_BYTES } from './attachment-processor.js';
import { localFileStore, localStorageKeyPath } from './file-store.js';
import { makeDirectory, syncDirectory } from './sync-directory.js';
import { isDiskFullError, reserveStorage, storageFullError, storageLimitApplies } from './workspace-limits.js';

/** Where part files live: a folder of the uploads volume no key can name (a key is one plain file name starting with a UUID). */
const PARTS_DIR = '.drive-parts';
/** An upload with no byte for this long is cancelled. */
export const STALL_MS = 30_000;
/** No upload runs longer than this (50 MiB at about 0.5 Mbit/s). */
export const MAX_UPLOAD_MS = 15 * 60_000;

/** Why a streamed write was refused: more bytes than declared, fewer, the request went away, or it stalled. */
export class DriveFileStreamError extends Error {
  constructor(readonly code: 'TOO_LARGE' | 'INCOMPLETE' | 'ABORTED' | 'STALLED') {
    super(code === 'TOO_LARGE' ? 'The file is larger than declared'
      : code === 'INCOMPLETE' ? 'The upload ended early'
        : code === 'STALLED' ? 'The upload stopped sending data' : 'The upload was cancelled');
    this.name = 'DriveFileStreamError';
  }
}

export type StreamedFile = {
  /** Bytes written: always `expectedBytes`. */
  size: number;
  /** `sha256:<hex>` of every byte. */
  contentSha256: string;
  /** The first bytes (at most ATTACHMENT_HEAD_BYTES; all of them for a smaller file), for type detection. */
  head: Buffer;
};

function pathFor(key: string): string {
  return localStorageKeyPath(localFileStore.rootDir, key);
}

function partPathFor(key: string): string {
  localStorageKeyPath(localFileStore.rootDir, key);
  return join(localFileStore.rootDir, PARTS_DIR, key);
}

// ---------------------------------------------------------------------------
// Slots

const MAX_UPLOADS = 6;
const MAX_UPLOADS_PER_PERSON = 3;
const MAX_DOWNLOADS = 16;
const MAX_DOWNLOADS_PER_PERSON = 8;
let uploads = 0;
let downloads = 0;
const uploadsByPerson = new Map<string, number>();
const downloadsByPerson = new Map<string, number>();

/** A slot for one upload by `userId`, or null when the process or the person has too many running. Call the answer once, when done. */
export function takeDriveUploadSlot(userId: string): (() => void) | null {
  const mine = uploadsByPerson.get(userId) ?? 0;
  if (uploads >= MAX_UPLOADS || mine >= MAX_UPLOADS_PER_PERSON) return null;
  uploads += 1;
  uploadsByPerson.set(userId, mine + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    uploads -= 1;
    const left = (uploadsByPerson.get(userId) ?? 1) - 1;
    if (left <= 0) uploadsByPerson.delete(userId); else uploadsByPerson.set(userId, left);
  };
}

/** A slot for one download by `userId`, or null when the process or the person has too many running. Call the answer once, when the stream ends. */
export function takeDriveDownloadSlot(userId: string): (() => void) | null {
  const mine = downloadsByPerson.get(userId) ?? 0;
  if (downloads >= MAX_DOWNLOADS || mine >= MAX_DOWNLOADS_PER_PERSON) return null;
  downloads += 1;
  downloadsByPerson.set(userId, mine + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    downloads -= 1;
    const left = (downloadsByPerson.get(userId) ?? 1) - 1;
    if (left <= 0) downloadsByPerson.delete(userId); else downloadsByPerson.set(userId, left);
  };
}

// ---------------------------------------------------------------------------
// Writing

/** The next chunk, or STALLED when none comes within STALL_MS, or ABORTED/STALLED past the deadline. */
async function readWithin(reader: ReadableStreamDefaultReader<Uint8Array>, deadline: number, signal?: AbortSignal) {
  if (signal?.aborted) throw new DriveFileStreamError('ABORTED');
  const wait = Math.min(STALL_MS, deadline - Date.now());
  if (wait <= 0) throw new DriveFileStreamError('STALLED');
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new DriveFileStreamError('STALLED')), wait); }),
      new Promise<never>((_, reject) => {
        onAbort = () => reject(new DriveFileStreamError('ABORTED'));
        signal?.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Writes `body` to the uploads folder under `key` (a new file; an existing
 * one is never overwritten), holding only ATTACHMENT_HEAD_BYTES of it. It
 * must be exactly `expectedBytes` long: more is refused as soon as it
 * arrives, fewer at the end. On any failure nothing is left under `key`.
 * The caller removes the stored file (discardDriveFile) when the database
 * write that records it fails.
 */
export async function writeDriveFileStream(
  key: string, body: ReadableStream<Uint8Array>, expectedBytes: number, signal?: AbortSignal,
): Promise<StreamedFile> {
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0) throw new Error('Invalid expected size');
  const finalPath = pathFor(key);
  const partPath = partPathFor(key);
  await makeDirectory(localFileStore.rootDir);
  await mkdir(join(localFileStore.rootDir, PARTS_DIR), { recursive: true });
  const release = await reserveStorage(localFileStore.rootDir, expectedBytes);
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  let created = false;
  let linked = false;
  const reader = body.getReader();
  const deadline = Date.now() + MAX_UPLOAD_MS;
  try {
    handle = await open(partPath, 'wx');
    created = true;
    const hash = createHash('sha256');
    const headChunks: Buffer[] = [];
    let headBytes = 0;
    let size = 0;
    for (;;) {
      const next = await readWithin(reader, deadline, signal);
      if (next.done) break;
      const chunk = Buffer.from(next.value.buffer, next.value.byteOffset, next.value.byteLength);
      size += chunk.byteLength;
      if (size > expectedBytes) throw new DriveFileStreamError('TOO_LARGE');
      hash.update(chunk);
      if (headBytes < ATTACHMENT_HEAD_BYTES) {
        const part = chunk.subarray(0, ATTACHMENT_HEAD_BYTES - headBytes);
        headChunks.push(Buffer.from(part));
        headBytes += part.byteLength;
      }
      let offset = 0;
      while (offset < chunk.byteLength) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
        offset += bytesWritten;
      }
    }
    if (size !== expectedBytes) throw new DriveFileStreamError('INCOMPLETE');
    await handle.sync();
    await handle.close();
    handle = null;
    // link, not rename: it refuses to replace an existing key.
    await link(partPath, finalPath);
    linked = true;
    await syncDirectory(localFileStore.rootDir);
    await unlink(partPath).catch(() => undefined);
    created = false;
    return { size, contentSha256: `sha256:${hash.digest('hex')}`, head: Buffer.concat(headChunks, headBytes) };
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    if (handle) await handle.close().catch(() => undefined);
    if (linked) await unlink(finalPath).catch(() => undefined);
    if (created) await unlink(partPath).catch(() => undefined);
    if (isDiskFullError(error) && storageLimitApplies()) {
      console.warn('[workspace-limit] the disk refused a file write (ENOSPC)');
      throw storageFullError(null);
    }
    throw error;
  } finally {
    reader.releaseLock();
    release();
  }
}

/** Removes a stored drive file whose database write failed. */
export async function discardDriveFile(key: string): Promise<void> {
  await unlink(pathFor(key)).catch(() => undefined);
}

/** Removes part files older than `maxAgeMs` (left by a crash mid-upload). Run at boot. Answers how many it removed. */
export async function sweepStaleDriveFileParts(maxAgeMs = 60 * 60_000): Promise<number> {
  const dir = join(localFileStore.rootDir, PARTS_DIR);
  let names: string[];
  try { names = await readdir(dir); } catch { return 0; }
  let removed = 0;
  for (const name of names) {
    try {
      const path = join(dir, name);
      const info = await stat(path);
      if (info.isFile() && Date.now() - info.mtimeMs > maxAgeMs) { await unlink(path); removed += 1; }
    } catch {
      // Gone already, or not ours to judge: left for the next sweep.
    }
  }
  return removed;
}

/** The stored size of `key`, or null when it is missing. */
export async function storedDriveFileSize(key: string): Promise<number | null> {
  try {
    return (await stat(pathFor(key))).size;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'ENOENT') return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Reading

/** The stored bytes are not the ones recorded: missing, another size or another hash. */
export class DriveFileChangedError extends Error {
  constructor() { super('Stored file changed'); this.name = 'DriveFileChangedError'; }
}

/**
 * Opens `key` and checks, before any byte is sent, that it is exactly
 * `expectedBytes` long and hashes to `expectedSha256` (one bounded pass over
 * the open file); then answers a web stream of the same open file from its
 * start, which checks again as it goes (holding back its last chunk until
 * the check passes) and errors, cutting the response short, if the bytes
 * changed meanwhile. DriveFileChangedError when the
 * first check fails or the file is missing.
 */
export async function openVerifiedDriveFile(key: string, expectedBytes: number, expectedSha256: string | null,
  signal?: AbortSignal): Promise<ReadableStream<Uint8Array>> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(pathFor(key), 'r');
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'ENOENT') throw new DriveFileChangedError();
    throw error;
  }
  try {
    const info = await handle.stat();
    if (info.size !== expectedBytes) throw new DriveFileChangedError();
    if (expectedSha256 !== null) {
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
      if (position !== expectedBytes || `sha256:${hash.digest('hex')}` !== expectedSha256) throw new DriveFileChangedError();
    }
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
  // Buffered by bytes (64 KiB), not by chunks: a reader that stops reading never makes the whole file sit in memory.
  const source = Readable.toWeb(handle.createReadStream({ start: 0, highWaterMark: 64 * 1024, autoClose: true }), {
    strategy: new ByteLengthQueuingStrategy({ highWaterMark: 64 * 1024 }),
  }) as unknown as ReadableStream<Uint8Array>;
  const hash = createHash('sha256');
  let size = 0;
  // The last chunk is held back until every byte is checked, so a file that
  // changed after the first pass never reaches its full length: the response
  // is cut short instead of completing.
  let held: Uint8Array | null = null;
  return source.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.byteLength;
      if (size > expectedBytes) {
        controller.error(new DriveFileChangedError());
        return;
      }
      hash.update(chunk);
      if (held) controller.enqueue(held);
      held = chunk;
    },
    flush(controller) {
      if (size !== expectedBytes || (expectedSha256 !== null && `sha256:${hash.digest('hex')}` !== expectedSha256)) {
        controller.error(new DriveFileChangedError());
        return;
      }
      if (held) controller.enqueue(held);
    },
  }));
}

/** A download whose reader takes nothing for this long is ended, and its slot freed. */
export const DELIVERY_STALL_MS = 60_000;
/** No download runs longer than this (50 MiB at about 0.25 Mbit/s). */
export const MAX_DELIVERY_MS = 30 * 60_000;

/**
 * `source` as a response body that calls `release` exactly once, whichever
 * comes first: every byte delivered, the client cancelling, a read failing,
 * the reader taking nothing for `stallMs`, or `maxMs` in all. A client that
 * opens downloads and stops reading them can't hold the download slots.
 */
export function deliverWithRelease(source: ReadableStream<Uint8Array>, release: () => void, options: {
  /** The request's signal: the client going away ends the download. */
  signal?: AbortSignal; stallMs?: number; maxMs?: number;
} = {}): ReadableStream<Uint8Array> {
  const limits = { stallMs: options.stallMs ?? DELIVERY_STALL_MS, maxMs: options.maxMs ?? MAX_DELIVERY_MS };
  const reader = source.getReader();
  let finished = false;
  let stall: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let out: ReadableStreamDefaultController<Uint8Array> | undefined;
  const onAbort = () => fail(new Error('The client went away'));
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(stall);
    clearTimeout(deadline);
    options.signal?.removeEventListener('abort', onAbort);
    release();
  };
  const fail = (error: unknown) => {
    if (finished) return;
    try { out?.error(error); } catch { /* already closed */ }
    void reader.cancel(error).catch(() => undefined);
    finish();
  };
  const arm = () => {
    clearTimeout(stall);
    stall = setTimeout(() => fail(new Error('The download stopped being read')), limits.stallMs);
    stall.unref?.();
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      out = controller;
      deadline = setTimeout(() => fail(new Error('The download took too long')), limits.maxMs);
      deadline.unref?.();
      arm();
      if (options.signal?.aborted) onAbort();
      else options.signal?.addEventListener('abort', onAbort, { once: true });
    },
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (finished) return;
        if (done) {
          controller.close();
          finish();
          return;
        }
        arm();
        controller.enqueue(value);
      } catch (error) {
        fail(error);
      }
    },
    cancel(reason) {
      void reader.cancel(reason).catch(() => undefined);
      finish();
    },
  }, { highWaterMark: 0 });
}

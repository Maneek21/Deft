// The small preview of a picture in chat: at most 800 px on its long side,
// WebP, made in the background after the upload (or after the first view of a
// picture that has none yet) and kept beside the file as an
// attachment_derivatives row, so it is deleted with the file and backed up
// with the database. GET /api/files/:id answers it, under the file's own
// access checks (routes/upload.ts).
//
// A picture that needs none (small already, or moving) or can't have one (too
// many pixels, broken, too slow, or its last try failed) keeps an empty row:
// it is always shown from its file and never tried again. The row's metadata holds the picture's size as shown
// (its EXIF turn applied), so chat can keep its place while it loads.
import { fork } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, eq, sql } from 'drizzle-orm';
import { attachmentDerivatives, files } from '@deft/db/schema';
import { db } from './db.js';
import { localFileStore, localStorageKeyPath } from './file-store.js';
import { enqueue, QUEUE_NAMES, type QueueExecutor } from './queues.js';

export const PICTURE_PREVIEW_JOB = 'picture-preview';
export const PICTURE_PREVIEW_KIND = 'preview';
const PREVIEW_MIME_TYPE = 'image/webp';
const PICTURE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
/** How often a picture is tried before its empty row is kept. */
export const PICTURE_PREVIEW_ATTEMPTS = 2;
/** A picture that takes longer than this gets no preview. */
const MAKE_TIMEOUT_MS = 30_000;
/** Read from src/ whether this module runs from src/ or dist/. */
const CHILD = fileURLToPath(new URL('../../src/lib/picture-preview-child.mjs', import.meta.url));
let childFile = CHILD;
let timeoutMs = MAKE_TIMEOUT_MS;

/** Runs another decoder, or with another time limit; without options, the real ones again. */
export function _setPicturePreviewChildForTest(options: { file?: string; timeoutMs?: number } = {}): void {
  childFile = options.file ?? CHILD;
  timeoutMs = options.timeoutMs ?? MAKE_TIMEOUT_MS;
}

export type PictureSize = { width: number; height: number };

/** The size kept with a preview row, or null. */
export function pictureSize(metadata: unknown): PictureSize | null {
  const { width, height } = (metadata ?? {}) as { width?: unknown; height?: unknown };
  return typeof width === 'number' && typeof height === 'number' && width > 0 && height > 0 ? { width, height } : null;
}

export function canHavePicturePreview(file: Pick<typeof files.$inferSelect, 'detected_mime_type' | 'processing_status'>): boolean {
  return file.processing_status === 'ready' && PICTURE_TYPES.has(file.detected_mime_type ?? '');
}

export async function enqueuePicturePreview(orgId: string, fileId: string, executor?: QueueExecutor): Promise<void> {
  await enqueue(QUEUE_NAMES.AGENT_JOBS, PICTURE_PREVIEW_JOB, { org_id: orgId, file_id: fileId },
    { orgId, dedupeKey: `${PICTURE_PREVIEW_JOB}:${fileId}`, maxAttempts: PICTURE_PREVIEW_ATTEMPTS, ...(executor ? { executor } : {}) });
}

/** The stored preview; 'none' when the file itself is what to show, 'missing' when none was made yet. */
export async function readPicturePreview(orgId: string, fileId: string): Promise<
  { data: Buffer; mimeType: string; size: PictureSize } | 'none' | 'missing'> {
  const [row] = await db.select({
    content: attachmentDerivatives.content, mime_type: attachmentDerivatives.mime_type, metadata: attachmentDerivatives.metadata,
  }).from(attachmentDerivatives).where(and(eq(attachmentDerivatives.org_id, orgId), eq(attachmentDerivatives.file_id, fileId),
    eq(attachmentDerivatives.kind, PICTURE_PREVIEW_KIND))).limit(1);
  if (!row) return 'missing';
  const size = pictureSize(row.metadata);
  return row.content && size ? { data: Buffer.from(row.content, 'base64'), mimeType: row.mime_type, size } : 'none';
}

type ChildAnswer =
  | { outcome: 'made'; data: Uint8Array; width: number; height: number }
  | { outcome: 'none'; width?: number; height?: number }
  | { outcome: 'changed' | 'error' };

/**
 * Runs the decoder in its own process, without this one's environment and
 * with a temp folder of its own, removed once the process has ended. A picture
 * that takes too long is answered 'none'. `signal` (the worker stopping, or
 * the job no longer its own) ends the process and throws.
 */
async function runChild(request: { path: string; sizeBytes: number; sha: string | null }, signal?: AbortSignal): Promise<ChildAnswer> {
  signal?.throwIfAborted();
  const folder = await mkdtemp(join(tmpdir(), 'deft-picture-'));
  try {
    signal?.throwIfAborted();
    return await new Promise((resolve, reject) => {
      const child = fork(childFile, [], {
        env: { MALLOC_ARENA_MAX: '2', TMPDIR: folder }, execArgv: ['--max-old-space-size=64'], serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      let answer: ChildAnswer | undefined;
      let failure: Error | undefined;
      const stop = () => { child.kill('SIGKILL'); };
      const timer = setTimeout(() => {
        answer ??= { outcome: 'none' };
        stop();
      }, timeoutMs);
      signal?.addEventListener('abort', stop, { once: true });
      const clear = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', stop);
      };
      child.once('message', (message) => { answer ??= message as ChildAnswer; });
      child.on('error', (error) => {
        if (failure) return;
        failure = error;
        clear();
        // Never started: no 'close' has to follow.
        if (child.pid === undefined) reject(error);
        else stop();
      });
      child.once('close', () => {
        clear();
        if (signal?.aborted) reject(signal.reason);
        else if (answer) resolve(answer);
        else reject(failure ?? new Error('The picture preview process ended without an answer'));
      });
      child.send(request, () => undefined);
    });
  } finally {
    await rm(folder, { recursive: true, force: true })
      .catch(() => console.warn('[picture-preview] a temp folder could not be removed'));
  }
}

let making: Promise<unknown> | null = null;
let nextWaits = false;

/**
 * Makes and stores one file's preview. One at a time: one more waits its
 * turn, any other is told 'busy'. Nothing is stored for a file deleted
 * meanwhile. When the last try fails, the empty row is kept, unless `signal`
 * ended it.
 */
export async function makePicturePreview(orgId: string, fileId: string, signal?: AbortSignal, lastTry = false): Promise<'stored' | 'skipped' | 'busy'> {
  if (making) {
    if (nextWaits) return 'busy';
    nextWaits = true;
    while (making) await making.catch(() => undefined);
    nextWaits = false;
  }
  const work = makeOne(orgId, fileId, signal, lastTry);
  making = work;
  try { return await work; } finally { if (making === work) making = null; }
}

async function makeOne(orgId: string, fileId: string, signal: AbortSignal | undefined, lastTry: boolean): Promise<'stored' | 'skipped'> {
  const [file] = await db.select().from(files).where(and(eq(files.org_id, orgId), eq(files.id, fileId))).limit(1);
  if (!file || !canHavePicturePreview(file) || await readPicturePreview(orgId, fileId) !== 'missing') return 'skipped';
  let answer = await runChild({
    path: localStorageKeyPath(localFileStore.rootDir, file.storage_key), sizeBytes: file.size_bytes, sha: file.content_sha256,
  }, signal).catch((error): ChildAnswer => {
    if (signal?.aborted || !lastTry) throw error;
    return { outcome: 'none' };
  });
  if (answer.outcome === 'error') {
    if (!lastTry) throw new Error('The picture preview could not be made');
    answer = { outcome: 'none' };
  }
  if (answer.outcome === 'changed') {
    console.warn('[picture-preview] a stored picture is not the one uploaded; it gets no preview');
    return 'skipped';
  }
  const data = answer.outcome === 'made' ? Buffer.from(answer.data) : null;
  const metadata = pictureSize(answer) ?? {};
  await db.execute(sql`
    INSERT INTO attachment_derivatives (org_id, file_id, kind, mime_type, content, size_bytes, metadata)
    SELECT files.org_id, files.id, ${PICTURE_PREVIEW_KIND}, ${PREVIEW_MIME_TYPE}, ${data?.toString('base64') ?? ''}, ${data?.length ?? 0},
      ${JSON.stringify(metadata)}::jsonb
    FROM files WHERE files.org_id = ${orgId} AND files.id = ${fileId}
    ON CONFLICT DO NOTHING`);
  return 'stored';
}

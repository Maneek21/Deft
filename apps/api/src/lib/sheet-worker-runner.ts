// Runs heavy sheet jobs (sheet-jobs.ts) without holding up the server: a small
// sheet here, a large one in a fresh worker thread with a memory limit and a
// time limit, as document imports do (document-import-worker-runner.ts). In
// production the worker starts from its own prebuilt bundle, checked once
// against its sources; otherwise, or when the bundle is missing or stale, from
// the source under the parent's loader flags.
//
// Workers share the processing slots of document import and export
// (impex-admission.ts), so that at most two run at once; another waits its turn.
import { Worker } from 'node:worker_threads';
import { sourceWorkerExecArgv } from './document-import-worker-runner.js';
import { waitForImpexProcessingSlot } from './impex-admission.js';
import { SHEET_WORKER_SPEC, verifyImportWorkerBundle } from './import-worker-bundle.js';
import { executeSheetJob, INLINE_LIMITS, SheetJobRefusal, SheetNeedsWorker, SheetUnreadable, type SheetJob, type SheetJobResults } from './sheet-jobs.js';
import type { SheetWorkerResponse } from './sheet-worker.js';

/** The stored bytes up to which a sheet is small: about 2,000 cells, a few hundredths of a second of work. */
export const SMALL_SHEET_BYTES = 100_000;
const JOB_TIMEOUT_MS = 120_000;
const RESOURCE_LIMITS = { maxOldGenerationSizeMb: 160, maxYoungGenerationSizeMb: 16 };

const SOURCE_URL = new URL('./sheet-worker.ts', import.meta.url);
const BUNDLE_DIR_URL = new URL('../../dist/sheet-worker/', import.meta.url);
const REPO_ROOT_URL = new URL('../../../../', import.meta.url);

export type SheetWorkerEntry = { url: URL; execArgv: string[] };
let entry: Promise<SheetWorkerEntry> | null = null;

async function chooseEntry(): Promise<SheetWorkerEntry> {
  const source = { url: SOURCE_URL, execArgv: sourceWorkerExecArgv() };
  // The import worker's switch holds for this worker too.
  const requested = process.env.DEFT_IMPORT_WORKER_ENTRY;
  if (requested === 'source' || (requested !== 'prebuilt' && process.env.NODE_ENV !== 'production')) return source;
  const check = await verifyImportWorkerBundle(BUNDLE_DIR_URL, REPO_ROOT_URL, SHEET_WORKER_SPEC).catch(() => null);
  if (check?.ok) return { url: check.bundleUrl, execArgv: [] };
  console.error('[sheets] the prebuilt sheet worker is missing or stale, so large sheets are slower. Rebuild with src/scripts/build-import-worker.ts.');
  return source;
}

const cancelled = () => new SheetJobRefusal(400, 'CANCELLED', 'This request was cancelled.');
const failed = () => new Error('the sheet worker failed');

/** Runs `job` in a worker. The caller holds a processing slot. */
export async function runSheetWorker<K extends SheetJob['kind']>(
  job: Extract<SheetJob, { kind: K }>,
  opts: { signal?: AbortSignal; timeoutMs?: number; entry?: SheetWorkerEntry } = {},
): Promise<SheetJobResults[K]> {
  const { url, execArgv } = opts.entry ?? await (entry ??= chooseEntry());
  if (opts.signal?.aborted) throw cancelled();
  return new Promise<SheetJobResults[K]>((resolve, reject) => {
    const worker = new Worker(url, { workerData: job, execArgv, resourceLimits: RESOURCE_LIMITS });
    let settled = false;
    // Its memory is given back before the caller goes on.
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      void worker.terminate().catch(() => undefined).then(finish);
    };
    const fail = (error: Error) => settle(() => reject(error));
    const onAbort = () => fail(cancelled());
    const timer = setTimeout(() => fail(new SheetJobRefusal(400, 'SHEET_TIMEOUT', 'This sheet took too long to work through. Try again with a smaller one.')), opts.timeoutMs ?? JOB_TIMEOUT_MS);
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    worker.once('message', (response: SheetWorkerResponse) => {
      if (response.ok) settle(() => resolve(response.result as SheetJobResults[K]));
      else if (response.refusal) fail(new SheetJobRefusal(response.refusal.status, response.refusal.code, response.refusal.message));
      else fail(new SheetUnreadable());
    });
    worker.once('error', (error: Error & { code?: string }) => fail(error?.code === 'ERR_WORKER_OUT_OF_MEMORY'
      ? new SheetJobRefusal(413, 'TOO_LARGE', 'This sheet needs too much memory to work through.')
      : failed()));
    worker.once('exit', () => fail(failed()));
  });
}

/**
 * Runs a job on what `make` reads: here when `bytes` (the sheet's stored size,
 * and that of a file read into it) is small, else in a worker. `make` runs once
 * the worker's slot is free, so the job never starts from an old state.
 */
export async function runSheetJob<K extends SheetJob['kind']>(
  bytes: number,
  make: () => Extract<SheetJob, { kind: K }> | Promise<Extract<SheetJob, { kind: K }>>,
  opts: { signal?: AbortSignal; /** The caller holds a processing slot already. */ holdsSlot?: boolean } = {},
): Promise<{ job: Extract<SheetJob, { kind: K }>; result: SheetJobResults[K] }> {
  if (bytes <= SMALL_SHEET_BYTES) {
    const job = await make();
    try {
      return { job, result: await executeSheetJob<K>(job, INLINE_LIMITS, opts.signal) };
    } catch (error) {
      if (!(error instanceof SheetNeedsWorker)) throw error;
    }
  }
  const release = opts.holdsSlot ? null : await waitForImpexProcessingSlot(1, opts.signal);
  try {
    const job = await make();
    return { job, result: await runSheetWorker<K>(job, opts) };
  } finally {
    release?.();
  }
}

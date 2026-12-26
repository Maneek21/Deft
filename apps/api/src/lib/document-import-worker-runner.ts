// Main-thread launcher for the isolated document-import Worker thread.
//
// Enforces V8 `resourceLimits` (maxOldGenerationSizeMb: 200) and a hard
// wall-clock `terminate()` timeout so hostile or huge inputs can never OOM-kill
// or stall the main API + Hocuspocus event loop (Opus B1, Sol #1).
//
// Every import gets a fresh Worker. In production (NODE_ENV=production, or
// DEFT_IMPORT_WORKER_ENTRY=prebuilt) its entry is the prebuilt plain-JS bundle
// (`dist/import-worker/`, made at image build by
// `src/scripts/build-import-worker.ts`) when that bundle's manifest matches
// what is on disk; the bundle loads with no loader hooks, which removes most of
// the fixed CPU cost of an import. Otherwise (development, tests, a missing or
// stale bundle, or DEFT_IMPORT_WORKER_ENTRY=source) the entry is the `.ts`
// source run under the parent's loader flags (tsx), as before.
//
// The entry is chosen once per process. The API server starts that choice
// when it starts (`startImportWorkerEntryCheck`), so no import request pays for
// the manifest check; an import that arrives first waits for it, and a cancel
// ends that wait at once.
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { isBuiltServer } from './built-server.js';
import type { ImportSkipReason } from './document-import-skips.js';
import type { WorkerImportPlan, WorkerImportRequest, WorkerProgress, WorkerResponse } from './document-import-worker.js';
import { verifyImportWorkerBundle } from './import-worker-bundle.js';

export class ImportWorkerError extends Error {
  constructor(
    readonly status: 400 | 408 | 413 | 500,
    readonly code: string,
    message: string,
    /** The file of a zip the worker was reading when it ran out of memory or of that file's time. */
    readonly stoppedOn: { key: string; reason: ImportSkipReason } | null = null,
  ) {
    super(message);
    this.name = 'ImportWorkerError';
  }
}

const WORKER_URL = new URL('./document-import-worker.ts', import.meta.url);
/** One file of a zip may take this long, so that a hostile one can't use up the time of all the others. */
const ZIP_ENTRY_TIMEOUT_MS = 20_000;
/** A zip is read again without the file that stopped it at most this often. */
const MAX_ZIP_RETRIES = 10;
const PREBUILT_WORKER_DIR_URL = new URL('../../dist/import-worker/', import.meta.url);
const REPO_ROOT_URL = new URL('../../../../', import.meta.url);
const WORKER_RESOURCE_LIMITS = {
  maxOldGenerationSizeMb: 200,
  maxYoungGenerationSizeMb: 32,
};
/** A zip makes much short-lived garbage, file after file: a smaller space for it saves about 20 MB and no time is lost. */
const ZIP_YOUNG_GENERATION_MB = 8;

/** Keeps only module-loader flags (`--import`, `--loader`, `--require`) from parent `execArgv` so `--test` flags never leak into the worker. */
export function workerExecArgv(): string[] {
  const out: string[] = [];
  const argv = process.execArgv;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--import' || arg === '--loader' || arg === '--require' || arg === '-r') {
      const next = argv[i + 1];
      if (next !== undefined) {
        out.push(arg, next);
        i += 1;
      }
    } else if (arg.startsWith('--import=') || arg.startsWith('--loader=') || arg.startsWith('--require=')) {
      out.push(arg);
    }
  }
  return out;
}

/** The module a fresh import Worker starts from, and the flags it starts with. */
export type ImportWorkerEntry = {
  kind: 'prebuilt' | 'source';
  url: URL;
  execArgv: string[];
};

/** The flags of a worker started from its TypeScript source. The built server runs without tsx, so it has none to hand on. */
export const sourceWorkerExecArgv = (): string[] => (isBuiltServer ? ['--import', 'tsx'] : workerExecArgv());

export function sourceImportWorkerEntry(): ImportWorkerEntry {
  return { kind: 'source', url: WORKER_URL, execArgv: sourceWorkerExecArgv() };
}

/**
 * The prebuilt entry in `bundleDirUrl` if its manifest matches the sources
 * under `repoRootUrl`, else null. It runs with no loader hooks: the bundle
 * is plain JavaScript and imports only Node built-ins.
 */
export async function prebuiltImportWorkerEntry(
  bundleDirUrl: URL = PREBUILT_WORKER_DIR_URL,
  repoRootUrl: URL = REPO_ROOT_URL,
): Promise<ImportWorkerEntry | null> {
  const check = await verifyImportWorkerBundle(bundleDirUrl, repoRootUrl);
  return check.ok ? { kind: 'prebuilt', url: check.bundleUrl, execArgv: [] } : null;
}

type EntryChoiceSettings = {
  bundleDirUrl: URL;
  repoRootUrl: URL;
  verify: typeof verifyImportWorkerBundle;
};
const DEFAULT_CHOICE_SETTINGS: EntryChoiceSettings = {
  bundleDirUrl: PREBUILT_WORKER_DIR_URL,
  repoRootUrl: REPO_ROOT_URL,
  verify: verifyImportWorkerBundle,
};
let choiceSettings = DEFAULT_CHOICE_SETTINGS;
let resolvedEntry: ImportWorkerEntry | null = null;
let resolvingEntry: Promise<ImportWorkerEntry> | null = null;

// Each path below logs exactly one fixed-string line naming the entry every
// import of this process will use (the API logs no dynamic console arguments).
async function chooseImportWorkerEntry(settings: EntryChoiceSettings): Promise<ImportWorkerEntry> {
  const requested = process.env.DEFT_IMPORT_WORKER_ENTRY;
  // Escape hatch: run every import from the source entry, as before the bundle.
  if (requested === 'source') {
    console.warn('[document-import] import worker entry: source (DEFT_IMPORT_WORKER_ENTRY=source)');
    return sourceImportWorkerEntry();
  }
  // Development and tests load the worker from source, so an edit to it takes
  // effect on the next import, as it always has.
  if (requested !== 'prebuilt' && process.env.NODE_ENV !== 'production') {
    console.info('[document-import] import worker entry: source (not production; set DEFT_IMPORT_WORKER_ENTRY=prebuilt to use the bundle)');
    return sourceImportWorkerEntry();
  }
  const check = await settings.verify(settings.bundleDirUrl, settings.repoRootUrl).catch(() => ({
    ok: false as const,
    reason: 'invalid' as const,
    detail: 'check failed',
  }));
  if (check.ok) {
    console.info('[document-import] import worker entry: prebuilt (manifest verified against its sources)');
    return { kind: 'prebuilt', url: check.bundleUrl, execArgv: [] };
  }
  // Imports keep working, with the same isolation, from the source entry:
  // say so loudly, once per process.
  if (check.reason === 'missing') {
    console.error('[document-import] import worker entry: source, because the prebuilt entry is missing from this build; imports are slower. Rebuild with src/scripts/build-import-worker.ts.');
  } else if (check.reason === 'stale') {
    console.error('[document-import] import worker entry: source, because the prebuilt entry is stale (its inputs changed after the build); imports are slower. Rebuild with src/scripts/build-import-worker.ts.');
  } else {
    console.error('[document-import] import worker entry: source, because the prebuilt entry manifest is invalid; imports are slower. Rebuild with src/scripts/build-import-worker.ts.');
  }
  return sourceImportWorkerEntry();
}

/** Chosen once per process: in production the verified prebuilt entry, else the source entry. */
export function resolveImportWorkerEntry(): Promise<ImportWorkerEntry> {
  if (resolvedEntry) return Promise.resolve(resolvedEntry);
  resolvingEntry ??= chooseImportWorkerEntry(choiceSettings).then((entry) => {
    resolvedEntry = entry;
    return entry;
  });
  return resolvingEntry;
}

/** Starts the entry choice without waiting for it. The API server calls this when it starts. */
export function startImportWorkerEntryCheck(): void {
  void resolveImportWorkerEntry();
}

/** The entry this process uses, or null while it is still being chosen. */
export function activeImportWorkerEntry(): ImportWorkerEntry | null {
  return resolvedEntry;
}

/** Tests only: forget the chosen entry, and optionally check another bundle directory or with another check. */
export function resetImportWorkerEntryForTests(settings: Partial<EntryChoiceSettings> = {}): void {
  choiceSettings = { ...DEFAULT_CHOICE_SETTINGS, ...settings };
  resolvedEntry = null;
  resolvingEntry = null;
}

const abortedError = () => new ImportWorkerError(408, 'IMPORT_ABORTED', 'The import was cancelled');

/** The chosen entry; while it is still being chosen, a cancel ends the wait at once. */
function entryForImport(signal: AbortSignal | undefined): Promise<ImportWorkerEntry> {
  if (resolvedEntry) return Promise.resolve(resolvedEntry);
  const pending = resolveImportWorkerEntry();
  if (!signal) return pending;
  return new Promise<ImportWorkerEntry>((resolve, reject) => {
    const onAbort = () => reject(abortedError());
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then(
      (entry) => {
        signal.removeEventListener('abort', onAbort);
        resolve(entry);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

const isZip = (req: WorkerImportRequest) => req.formatHint === 'notion_zip' || req.filename.toLowerCase().endsWith('.zip');

/**
 * runImportWorker, where one file of a zip that needs too much memory or time
 * is left out (named in the report) and the others are read again without it,
 * all within the one deadline.
 */
export async function runImportWorkerLeavingOutStuckFiles(
  req: WorkerImportRequest,
  opts: { timeoutMs?: number; entryTimeoutMs?: number; signal?: AbortSignal; entry?: ImportWorkerEntry } = {},
): Promise<WorkerImportPlan> {
  const deadline = Date.now() + (opts.timeoutMs ?? defaultTimeoutMs(req));
  const skipEntries = [...(req.skipEntries ?? [])];
  for (;;) {
    try {
      return await runImportWorker({ ...req, skipEntries }, { ...opts, timeoutMs: Math.max(1, deadline - Date.now()) });
    } catch (err) {
      if (!(err instanceof ImportWorkerError) || !err.stoppedOn || skipEntries.length >= MAX_ZIP_RETRIES) throw err;
      skipEntries.push(err.stoppedOn);
      await rm(join(req.tempDir, 'out'), { recursive: true, force: true });
      await rm(join(req.tempDir, 'nested-archive.zip'), { force: true });
    }
  }
}

// 200 long Word files take about 25 s on a fast processor.
const defaultTimeoutMs = (req: WorkerImportRequest) => (isZip(req) ? 180_000 : 30_000);

export async function runImportWorker(
  req: WorkerImportRequest,
  opts: { timeoutMs?: number; entryTimeoutMs?: number; signal?: AbortSignal; /** Tests only: force an entry. */ entry?: ImportWorkerEntry } = {},
): Promise<WorkerImportPlan> {
  const timeoutMs = opts.timeoutMs ?? defaultTimeoutMs(req);
  if (opts.signal?.aborted) {
    throw abortedError();
  }
  const entry = opts.entry ?? await entryForImport(opts.signal);
  // A cancel that landed just as the entry was chosen.
  if (opts.signal?.aborted) {
    throw abortedError();
  }

  return new Promise<WorkerImportPlan>((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(entry.url, {
        workerData: req,
        execArgv: entry.execArgv,
        resourceLimits: isZip(req) ? { ...WORKER_RESOURCE_LIMITS, maxYoungGenerationSizeMb: ZIP_YOUNG_GENERATION_MB } : WORKER_RESOURCE_LIMITS,
      });
    } catch {
      reject(new ImportWorkerError(500, 'IMPORT_WORKER_FAILED', 'Could not start document import worker'));
      return;
    }

    let settled = false;
    let reading: string | null = null;
    let entryTimer: ReturnType<typeof setTimeout> | undefined;
    const stoppedOn = (reason: ImportSkipReason) => (reading === null ? null : { key: reading, reason });
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(entryTimer);
      opts.signal?.removeEventListener('abort', onAbort);
    };
    const finishResolve = (plan: WorkerImportPlan) => {
      if (settled) return;
      settled = true;
      cleanup();
      // Its memory is given back before the caller starts saving what it read.
      void worker.terminate().catch(() => undefined).then(() => resolve(plan));
    };
    const finishReject = (err: ImportWorkerError) => {
      if (settled) return;
      settled = true;
      cleanup();
      // The next attempt, or the next import, starts and this one's folder is removed only when the worker is gone.
      void worker.terminate().catch(() => undefined).then(() => reject(err));
    };

    const onAbort = () => {
      finishReject(new ImportWorkerError(408, 'IMPORT_ABORTED', 'The import was cancelled'));
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      finishReject(new ImportWorkerError(408, 'IMPORT_TIMEOUT', 'The import timed out; try splitting the file into smaller parts'));
    }, timeoutMs);

    worker.on('message', (msg: WorkerResponse | WorkerProgress) => {
      if (settled) return;
      if (msg && 'readingEntry' in msg) {
        reading = msg.readingEntry;
        clearTimeout(entryTimer);
        if (reading !== null) {
          entryTimer = setTimeout(() => {
            finishReject(new ImportWorkerError(408, 'IMPORT_TIMEOUT', 'The import timed out; try splitting the file into smaller parts', stoppedOn('too_slow')));
          }, opts.entryTimeoutMs ?? ZIP_ENTRY_TIMEOUT_MS);
        }
        return;
      }
      if (msg && msg.ok) {
        finishResolve(msg.plan);
      } else if (msg && !msg.ok) {
        finishReject(new ImportWorkerError(msg.status, msg.code, msg.message));
      } else {
        finishReject(new ImportWorkerError(500, 'IMPORT_WORKER_FAILED', 'Import worker returned an invalid response'));
      }
    });

    worker.once('error', (err: Error & { code?: string }) => {
      if (err?.code === 'ERR_WORKER_OUT_OF_MEMORY') {
        finishReject(new ImportWorkerError(413, 'TOO_LARGE', 'The uploaded file required too much memory to import', stoppedOn('too_big')));
        return;
      }
      finishReject(new ImportWorkerError(500, 'IMPORT_WORKER_FAILED', 'Document import failed unexpectedly'));
    });

    worker.once('exit', (code) => {
      if (!settled) {
        if (code !== 0) {
          finishReject(new ImportWorkerError(413, 'TOO_LARGE', 'The uploaded file could not be processed within resource limits', stoppedOn('too_big')));
        } else {
          finishReject(new ImportWorkerError(500, 'IMPORT_WORKER_FAILED', 'Import worker exited without a result'));
        }
      }
    });
  });
}

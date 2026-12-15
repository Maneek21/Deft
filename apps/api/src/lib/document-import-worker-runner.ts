// Main-thread launcher for the isolated document-import Worker thread.
//
// Enforces V8 `resourceLimits` (maxOldGenerationSizeMb: 200) and a hard
// wall-clock `terminate()` timeout so hostile or huge inputs can never OOM-kill
// or stall the main API + Hocuspocus event loop (Opus B1, Sol #1).
//
// Every import gets a fresh Worker. Its entry is the prebuilt plain-JS bundle
// (`dist/import-worker/`, made at image build by
// `src/scripts/build-import-worker.ts`) when that bundle's manifest matches
// the sources on disk; the bundle loads with no loader hooks, which removes
// most of the fixed CPU cost of an import. Otherwise the entry is the `.ts`
// source run under the parent's loader flags (tsx), as before.
import { Worker } from 'node:worker_threads';
import type { WorkerImportPlan, WorkerImportRequest, WorkerResponse } from './document-import-worker.js';
import { verifyImportWorkerBundle } from './import-worker-bundle.js';

export class ImportWorkerError extends Error {
  constructor(
    readonly status: 400 | 408 | 413 | 500,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ImportWorkerError';
  }
}

const WORKER_URL = new URL('./document-import-worker.ts', import.meta.url);
const PREBUILT_WORKER_DIR_URL = new URL('../../dist/import-worker/', import.meta.url);
const REPO_ROOT_URL = new URL('../../../../', import.meta.url);
const WORKER_RESOURCE_LIMITS = {
  maxOldGenerationSizeMb: 200,
  maxYoungGenerationSizeMb: 32,
};

/** Keeps only module-loader flags (`--import`, `--loader`, `--require`) from parent `execArgv` so `--test` flags never leak into the worker. */
function workerExecArgv(): string[] {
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

export function sourceImportWorkerEntry(): ImportWorkerEntry {
  return { kind: 'source', url: WORKER_URL, execArgv: workerExecArgv() };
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

let resolvedEntry: ImportWorkerEntry | null = null;
let resolvingEntry: Promise<ImportWorkerEntry> | null = null;

async function chooseImportWorkerEntry(): Promise<ImportWorkerEntry> {
  // Escape hatch: run every import from the source entry, as before the bundle.
  if (process.env.DEFT_IMPORT_WORKER_ENTRY === 'source') {
    console.warn('[document-import] DEFT_IMPORT_WORKER_ENTRY=source: imports use the slower source worker entry');
    return sourceImportWorkerEntry();
  }
  const check = await verifyImportWorkerBundle(PREBUILT_WORKER_DIR_URL, REPO_ROOT_URL).catch(() => ({
    ok: false as const,
    reason: 'invalid' as const,
    detail: 'check failed',
  }));
  if (check.ok) {
    if (process.env.NODE_ENV === 'production') {
      console.info('[document-import] using the prebuilt import worker entry (manifest verified against its sources)');
    }
    return { kind: 'prebuilt', url: check.bundleUrl, execArgv: [] };
  }
  // A missing bundle is normal in development and tests. In production it
  // means the image was built without it; a stale bundle means sources
  // changed after the build. Either way imports keep working, with the same
  // isolation, from the source entry: say so loudly, once per process.
  if (check.reason === 'stale') {
    console.error('[document-import] prebuilt import worker entry is stale (its sources changed after the build); every import falls back to the slower source entry. Rebuild with src/scripts/build-import-worker.ts.');
  } else if (check.reason === 'invalid') {
    console.error('[document-import] prebuilt import worker manifest is invalid; every import falls back to the slower source entry. Rebuild with src/scripts/build-import-worker.ts.');
  } else if (process.env.NODE_ENV === 'production') {
    console.error('[document-import] prebuilt import worker entry is missing from this build; every import falls back to the slower source entry. Rebuild with src/scripts/build-import-worker.ts.');
  }
  return sourceImportWorkerEntry();
}

/** Chosen once per process: the verified prebuilt entry, else the source entry. */
export function resolveImportWorkerEntry(): Promise<ImportWorkerEntry> {
  if (resolvedEntry) return Promise.resolve(resolvedEntry);
  resolvingEntry ??= chooseImportWorkerEntry().then((entry) => {
    resolvedEntry = entry;
    return entry;
  });
  return resolvingEntry;
}

export async function runImportWorker(
  req: WorkerImportRequest,
  opts: { timeoutMs?: number; signal?: AbortSignal; /** Tests only: force an entry. */ entry?: ImportWorkerEntry } = {},
): Promise<WorkerImportPlan> {
  const timeoutMs = opts.timeoutMs ?? (req.formatHint === 'notion_zip' || req.filename.toLowerCase().endsWith('.zip') ? 60_000 : 30_000);
  if (opts.signal?.aborted) {
    throw new ImportWorkerError(408, 'IMPORT_ABORTED', 'The import was cancelled');
  }
  const entry = opts.entry ?? resolvedEntry ?? await resolveImportWorkerEntry();
  // The first import of a process may have waited for the entry check above.
  if (opts.signal?.aborted) {
    throw new ImportWorkerError(408, 'IMPORT_ABORTED', 'The import was cancelled');
  }

  return new Promise<WorkerImportPlan>((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(entry.url, {
        workerData: req,
        execArgv: entry.execArgv,
        resourceLimits: WORKER_RESOURCE_LIMITS,
      });
    } catch {
      reject(new ImportWorkerError(500, 'IMPORT_WORKER_FAILED', 'Could not start document import worker'));
      return;
    }

    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    };
    const finishResolve = (plan: WorkerImportPlan) => {
      if (settled) return;
      settled = true;
      cleanup();
      void worker.terminate().catch(() => undefined);
      resolve(plan);
    };
    const finishReject = (err: ImportWorkerError) => {
      if (settled) return;
      settled = true;
      cleanup();
      void worker.terminate().catch(() => undefined);
      reject(err);
    };

    const onAbort = () => {
      finishReject(new ImportWorkerError(408, 'IMPORT_ABORTED', 'The import was cancelled'));
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      finishReject(new ImportWorkerError(408, 'IMPORT_TIMEOUT', 'The import timed out; try splitting the file into smaller parts'));
    }, timeoutMs);

    worker.once('message', (msg: WorkerResponse) => {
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
        finishReject(new ImportWorkerError(413, 'TOO_LARGE', 'The uploaded file required too much memory to import'));
        return;
      }
      finishReject(new ImportWorkerError(500, 'IMPORT_WORKER_FAILED', 'Document import failed unexpectedly'));
    });

    worker.once('exit', (code) => {
      if (!settled) {
        if (code !== 0) {
          finishReject(new ImportWorkerError(413, 'TOO_LARGE', 'The uploaded file could not be processed within resource limits'));
        } else {
          finishReject(new ImportWorkerError(500, 'IMPORT_WORKER_FAILED', 'Import worker exited without a result'));
        }
      }
    });
  });
}

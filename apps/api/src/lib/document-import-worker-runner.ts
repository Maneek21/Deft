// Main-thread launcher for the isolated document-import Worker thread.
//
// Enforces V8 `resourceLimits` (maxOldGenerationSizeMb: 200) and a hard
// wall-clock `terminate()` timeout so hostile or huge inputs can never OOM-kill
// or stall the main API + Hocuspocus event loop (Opus B1, Sol #1).
import { Worker } from 'node:worker_threads';
import type { WorkerImportPlan, WorkerImportRequest, WorkerResponse } from './document-import-worker.js';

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

export function runImportWorker(
  req: WorkerImportRequest,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<WorkerImportPlan> {
  const timeoutMs = opts.timeoutMs ?? (req.formatHint === 'notion_zip' || req.filename.toLowerCase().endsWith('.zip') ? 60_000 : 30_000);
  if (opts.signal?.aborted) {
    return Promise.reject(new ImportWorkerError(408, 'IMPORT_ABORTED', 'The import was cancelled'));
  }

  return new Promise<WorkerImportPlan>((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(WORKER_URL, {
        workerData: req,
        execArgv: workerExecArgv(),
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

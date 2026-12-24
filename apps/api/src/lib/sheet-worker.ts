// The worker thread for heavy work on a large sheet: runs one job of
// sheet-jobs.ts and answers once. Started by sheet-worker-runner.ts.
import { parentPort, workerData } from 'node:worker_threads';
import { executeSheetJob, SheetJobRefusal, SheetUnreadable, WORKER_LIMITS, type SheetJob, type SheetJobResults } from './sheet-jobs.js';

export type SheetWorkerResponse =
  | { ok: true; result: SheetJobResults[SheetJob['kind']] }
  | { ok: false; refusal: { status: 400 | 409 | 413; code: string; message: string } | null };

if (parentPort) {
  const port = parentPort;
  executeSheetJob(workerData as SheetJob, WORKER_LIMITS).then(
    (result) => port.postMessage({ ok: true, result } satisfies SheetWorkerResponse),
    (error: unknown) => {
      if (error instanceof SheetUnreadable) port.postMessage({ ok: false, refusal: null } satisfies SheetWorkerResponse);
      else if (error instanceof SheetJobRefusal) {
        port.postMessage({ ok: false, refusal: { status: error.status, code: error.code, message: error.message } } satisfies SheetWorkerResponse);
      } else throw error;
    },
  );
}

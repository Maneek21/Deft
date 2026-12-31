// The worker thread for heavy work on a large sheet: runs jobs of
// sheet-jobs.ts over a reusable message loop (with zero-copy ArrayBuffer
// transfers on results), or once when started with `workerData`. Started by
// sheet-worker-runner.ts.
import { parentPort, workerData } from 'node:worker_threads';
import { executeSheetJob, SheetJobRefusal, SheetUnreadable, WORKER_LIMITS, type SheetJob, type SheetJobResults } from './sheet-jobs.js';

export type SheetWorkerResponse =
  | { id?: number; ok: true; result: SheetJobResults[SheetJob['kind']] }
  | { id?: number; ok: false; refusal: { status: 400 | 409 | 413; code: string; message: string } | null };

function collectTransferables(val: unknown, seen = new Set<ArrayBuffer>(), out: ArrayBuffer[] = []): ArrayBuffer[] {
  if (!val || typeof val !== 'object') return out;
  if (ArrayBuffer.isView(val)) {
    const buf = val.buffer;
    if (
      buf instanceof ArrayBuffer
      && !seen.has(buf)
      && val.byteOffset === 0
      && val.byteLength === buf.byteLength
    ) {
      seen.add(buf);
      out.push(buf);
    }
    return out;
  }
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i += 1) collectTransferables(val[i], seen, out);
    return out;
  }
  for (const key of Object.keys(val as Record<string, unknown>)) {
    collectTransferables((val as Record<string, unknown>)[key], seen, out);
  }
  return out;
}

function runOne(port: NonNullable<typeof parentPort>, job: SheetJob, id?: number): void {
  const envelope = id === undefined ? {} : { id };
  executeSheetJob(job, WORKER_LIMITS).then(
    (result) => {
      const response: SheetWorkerResponse = { ...envelope, ok: true, result };
      port.postMessage(response, collectTransferables(result));
    },
    (error: unknown) => {
      if (error instanceof SheetUnreadable) {
        port.postMessage({ ...envelope, ok: false, refusal: null } satisfies SheetWorkerResponse);
      } else if (error instanceof SheetJobRefusal) {
        port.postMessage({
          ...envelope,
          ok: false,
          refusal: { status: error.status, code: error.code, message: error.message },
        } satisfies SheetWorkerResponse);
      } else {
        throw error;
      }
    },
  );
}

if (parentPort) {
  const port = parentPort;
  if (workerData !== null && workerData !== undefined) {
    runOne(port, workerData as SheetJob);
  } else {
    port.on('message', (msg: { id: number; job: SheetJob }) => {
      runOne(port, msg.job, msg.id);
    });
  }
}

// Shared admission and concurrency gate for document import and export
// (Lane IMPEX; council B1/H4/Sol #1/#6).
//
// A hosted cell runs in 1 GB RAM (~500 MB headroom, with ~100 MB reserved for
// live collaboration). To prevent stacked memory spikes, heavy import and
// export operations share one weighted processing budget, separate from the
// upload streaming gate so slow uploaders cannot starve active conversions.

/** Error thrown when the IMPEX admission budget is full (answers 503 BUSY). */
export class ImpexBusyError extends Error {
  readonly code = 'BUSY' as const;
  readonly status = 503 as const;
  readonly retryAfterSeconds: number;

  constructor(message = 'Another document import or export is already running; try again shortly', retryAfterSeconds = 5) {
    super(message);
    this.name = 'ImpexBusyError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export type ImpexWorkWeight = 1 | 2;

const MAX_PROCESSING_WEIGHT = 2;
const MAX_CONCURRENT_UPLOADS = 2;
const MAX_UPLOADS_PER_USER = 1;

/** How long a sheet job waits for its turn, and how many wait at once, before the answer is BUSY. */
const waiting = { maxMs: 20_000, max: 8 };

let activeProcessingWeight = 0;
const waiters: Array<{ weight: ImpexWorkWeight; start: (release: () => void) => void }> = [];
let activeUploads = 0;
const activeUploadsByUser = new Map<string, number>();

/** Acquire processing weight (`2` for `.docx`/`.zip`/`.xlsx` import or `.docx`/`.xlsx` export, `1` for `.md`/`.html` import and for a large sheet's sort or CSV). */
export function acquireImpexProcessingSlot(weight: ImpexWorkWeight): () => void {
  if (activeProcessingWeight + weight > MAX_PROCESSING_WEIGHT) {
    throw new ImpexBusyError();
  }
  activeProcessingWeight += weight;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeProcessingWeight = Math.max(0, activeProcessingWeight - weight);
    startWaiting();
  };
}

/** Gives the free weight to those waiting, first come first served. */
function startWaiting(): void {
  while (waiters[0] && activeProcessingWeight + waiters[0].weight <= MAX_PROCESSING_WEIGHT) {
    const next = waiters.shift()!;
    next.start(acquireImpexProcessingSlot(next.weight));
  }
}

/** acquireImpexProcessingSlot, but waits for a free slot: BUSY only after a long wait or when many already wait. */
export function waitForImpexProcessingSlot(weight: ImpexWorkWeight, signal?: AbortSignal): Promise<() => void> {
  if (waiters.length === 0 && activeProcessingWeight + weight <= MAX_PROCESSING_WEIGHT) return Promise.resolve(acquireImpexProcessingSlot(weight));
  if (signal?.aborted || waiters.length >= waiting.max) return Promise.reject(new ImpexBusyError());
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', giveUp);
    };
    const waiter = { weight, start: (release: () => void) => { done(); resolve(release); } };
    const giveUp = () => {
      done();
      const at = waiters.indexOf(waiter);
      if (at >= 0) waiters.splice(at, 1);
      startWaiting();
      reject(new ImpexBusyError());
    };
    const timer = setTimeout(giveUp, waiting.maxMs);
    signal?.addEventListener('abort', giveUp, { once: true });
    waiters.push(waiter);
  });
}

/** `fn` inside a processing slot it waits for, always releasing on exit. */
export async function withAwaitedImpexSlot<T>(weight: ImpexWorkWeight, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  const release = await waitForImpexProcessingSlot(weight, signal);
  try {
    return await fn();
  } finally {
    release();
  }
}

/** Run `fn` inside a shared processing slot, always releasing on exit. */
export async function withImpexProcessingSlot<T>(weight: ImpexWorkWeight, fn: () => Promise<T>): Promise<T> {
  const release = acquireImpexProcessingSlot(weight);
  try {
    return await fn();
  } finally {
    release();
  }
}

/** Acquire a streaming upload slot (bounded globally and per user so slow uploaders cannot starve conversions). */
export function acquireImpexUploadSlot(userId: string): () => void {
  const userCount = activeUploadsByUser.get(userId) ?? 0;
  if (activeUploads >= MAX_CONCURRENT_UPLOADS || userCount >= MAX_UPLOADS_PER_USER) {
    throw new ImpexBusyError('An upload is already in progress; try again shortly');
  }
  activeUploads += 1;
  activeUploadsByUser.set(userId, userCount + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeUploads = Math.max(0, activeUploads - 1);
    const next = (activeUploadsByUser.get(userId) ?? 1) - 1;
    if (next <= 0) activeUploadsByUser.delete(userId);
    else activeUploadsByUser.set(userId, next);
  };
}

/** Diagnostic snapshot and reset helper for tests. */
export function _getImpexAdmissionStatsForTest() {
  return {
    activeProcessingWeight,
    activeUploads,
    activeUploadUsers: activeUploadsByUser.size,
  };
}

/** Shortens the wait for a slot. Returns the restore. */
export function _setImpexWaitForTest(maxMs: number): () => void {
  const previous = waiting.maxMs;
  waiting.maxMs = maxMs;
  return () => { waiting.maxMs = previous; };
}

export function _resetImpexAdmissionForTest(): void {
  activeProcessingWeight = 0;
  activeUploads = 0;
  activeUploadsByUser.clear();
}

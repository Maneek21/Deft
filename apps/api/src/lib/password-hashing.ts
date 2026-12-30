// bcrypt in a small lazy worker pool, so concurrent sign-ins do not hold up
// each other or every other request of the process. Threads start on demand,
// end after a while without work, and any lost thread is replaced.
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import bcrypt from 'bcryptjs';

/** Read from src/ whether this module runs from src/ or dist/. */
const WORKER_URL = new URL('../../src/lib/password-hashing-worker.mjs', import.meta.url);
/** Passwords that may wait; one more is refused. */
export const MAX_WAITING_PASSWORDS = 64;
/** With this much waiting, an agent or API key is worked out on the main thread: a key is never refused. */
export const MAX_WAITING_BEFORE_KEYS = 4;
const IDLE_MS = 120_000;

function maxPoolSize(): number {
  const raw = process.env.DEFT_PASSWORD_HASH_WORKERS;
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 1) return Math.min(8, parsed);
  }
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : 2;
  return Math.min(4, Math.max(1, cpus - 1));
}

/** Too many passwords are waiting. Answer PASSWORDS_BUSY with status 429. */
export class PasswordsBusyError extends Error {
  constructor() {
    super('Too many passwords are waiting to be checked');
    this.name = 'PasswordsBusyError';
  }
}
export const PASSWORDS_BUSY = { error: 'Too many requests. Try again in a minute.', code: 'RATE_LIMITED' } as const;

/** With `hash` a comparison, otherwise a new hash. */
type Request = { value: string; hash: string } | { value: string; rounds: number };
type Job = { request: Request; resolve: (result: string | boolean) => void; reject: (error: Error) => void };
type Answer = { ok: true; result: string | boolean } | { ok: false };
type WorkerSlot = { worker: Worker; running: Job | null; idle: ReturnType<typeof setTimeout> | undefined };

let workerUrl = WORKER_URL;
const slots: WorkerSlot[] = [];
let waiting: Job[] = [];

const onMainThread = (request: Request): Promise<string | boolean> =>
  'hash' in request ? bcrypt.compare(request.value, request.hash) : bcrypt.hash(request.value, request.rounds);

function runningCount(): number {
  let count = 0;
  for (const slot of slots) if (slot.running) count += 1;
  return count;
}

function removeSlot(slot: WorkerSlot): void {
  clearTimeout(slot.idle);
  slot.idle = undefined;
  const idx = slots.indexOf(slot);
  if (idx >= 0) slots.splice(idx, 1);
}

function startSlot(): WorkerSlot {
  // No loader flags and no environment: the file needs neither.
  const started = new Worker(workerUrl, {
    execArgv: [], env: {}, resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 4 },
  });
  const slot: WorkerSlot = { worker: started, running: null, idle: undefined };
  started.on('message', (answer: Answer) => {
    if (!slot.running || !slots.includes(slot)) return;
    const job = slot.running;
    slot.running = null;
    if (answer.ok) job.resolve(answer.result);
    else job.reject(new Error('Password hashing failed'));
    dispatch();
  });
  // Every error ends the thread: 'exit' follows.
  started.on('error', () => undefined);
  started.on('exit', () => { if (slots.includes(slot)) slotLost(slot); });
  slots.push(slot);
  return slot;
}

/** The piece it was doing is done here instead; the next one starts a new thread. */
function slotLost(slot: WorkerSlot): void {
  removeSlot(slot);
  const job = slot.running;
  slot.running = null;
  console.warn('[password-hashing] the worker thread ended unexpectedly');
  if (job) onMainThread(job.request).then(job.resolve, () => job.reject(new Error('Password hashing failed')));
  dispatch();
}

function endSlot(slot: WorkerSlot): Promise<unknown> {
  removeSlot(slot);
  return slot.worker.terminate();
}

function scheduleIdle(slot: WorkerSlot): void {
  slot.worker.unref();
  clearTimeout(slot.idle);
  slot.idle = setTimeout(() => {
    if (!slot.running && slots.includes(slot)) void endSlot(slot);
  }, IDLE_MS);
  slot.idle.unref();
}

function dispatch(): void {
  while (waiting.length > 0) {
    let slot = slots.find((candidate) => candidate.running === null);
    if (!slot) {
      if (slots.length >= maxPoolSize()) return;
      try {
        slot = startSlot();
      } catch {
        const job = waiting.shift()!;
        console.warn('[password-hashing] failed to start a worker thread');
        onMainThread(job.request).then(job.resolve, () => job.reject(new Error('Password hashing failed')));
        continue;
      }
    }
    const job = waiting.shift()!;
    clearTimeout(slot.idle);
    slot.idle = undefined;
    slot.running = job;
    try {
      slot.worker.ref();
      slot.worker.postMessage(job.request);
    } catch {
      slotLost(slot);
    }
  }
  for (const slot of slots) {
    if (slot.running === null && !slot.idle) scheduleIdle(slot);
  }
}

function run(request: Request): Promise<string | boolean> {
  return new Promise((resolve, reject) => {
    waiting.push({ request, resolve, reject });
    dispatch();
  });
}

/** Whether one more password would be refused now. */
export const passwordLineFull = () => runningCount() + waiting.length >= MAX_WAITING_PASSWORDS + 1;

function runPassword(request: Request) {
  if (passwordLineFull()) return Promise.reject(new PasswordsBusyError());
  return run(request);
}

const runKey = (request: Request) => {
  const busy = waiting.length >= MAX_WAITING_BEFORE_KEYS
    || (runningCount() + waiting.length >= MAX_WAITING_BEFORE_KEYS + maxPoolSize());
  return busy ? onMainThread(request) : run(request);
};

/** The hash to store for a password. Rejects with PasswordsBusyError when too many wait. */
export const hashPassword = (password: string) => runPassword({ value: password, rounds: 12 }) as Promise<string>;
/** Whether a password is the stored one. Rejects with PasswordsBusyError when too many wait. */
export const comparePassword = (password: string, hash: string) => runPassword({ value: password, hash }) as Promise<boolean>;
/** For agent and API keys, and a password checked inside a transaction: never refused. */
export const keyHashing = {
  /** The hash to store. */
  hash: (key: string, rounds: number) => runKey({ value: key, rounds }) as Promise<string>,
  /** Whether it is the stored one. */
  compare: (key: string, hash: string) => runKey({ value: key, hash }) as Promise<boolean>,
};

/** Ends all worker threads; what still runs or waits is refused. */
export async function stopPasswordHashing(): Promise<void> {
  const left: Job[] = [];
  for (const slot of slots) {
    if (slot.running) {
      left.push(slot.running);
      slot.running = null;
    }
  }
  left.push(...waiting);
  waiting = [];
  const endings = [...slots].map((slot) => endSlot(slot));
  for (const job of left) job.reject(new PasswordsBusyError());
  await Promise.all(endings);
}

/** Tests only: another worker file, or without one the real file again. */
export function _setPasswordWorkerForTest(url: URL = WORKER_URL): void {
  workerUrl = url;
}

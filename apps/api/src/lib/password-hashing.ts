// bcrypt in one worker thread, so a sign-in does not hold up every other
// request of the process while its password is checked. The work is done one
// piece at a time, in the order asked. The thread starts with the first piece,
// ends after a while without any, and a lost one is replaced.
import { Worker } from 'node:worker_threads';
import bcrypt from 'bcryptjs';

/** Read from src/ whether this module runs from src/ or dist/. */
const WORKER_URL = new URL('../../src/lib/password-hashing-worker.mjs', import.meta.url);
/** Passwords that may wait; one more is refused. */
export const MAX_WAITING_PASSWORDS = 64;
/** With this much waiting, an agent or API key is worked out on the main thread: a key is never refused. */
export const MAX_WAITING_BEFORE_KEYS = 4;
const IDLE_MS = 120_000;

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

let workerUrl = WORKER_URL;
let worker: Worker | null = null;
let running: Job | null = null;
let waiting: Job[] = [];
let idle: ReturnType<typeof setTimeout> | undefined;

const onMainThread = (request: Request): Promise<string | boolean> =>
  'hash' in request ? bcrypt.compare(request.value, request.hash) : bcrypt.hash(request.value, request.rounds);

function startWorker(): Worker {
  // No loader flags and no environment: the file needs neither.
  const started = new Worker(workerUrl, {
    execArgv: [], env: {}, resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 4 },
  });
  started.on('message', (answer: Answer) => {
    if (started !== worker || !running) return;
    const job = running;
    running = null;
    if (answer.ok) job.resolve(answer.result);
    else job.reject(new Error('Password hashing failed'));
    next();
  });
  // Every error ends the thread: 'exit' follows.
  started.on('error', () => undefined);
  started.on('exit', () => { if (started === worker) workerLost(); });
  return started;
}

/** The piece it was doing is done here instead; the next one starts a new thread. */
function workerLost(): void {
  worker = null;
  const job = running;
  running = null;
  console.warn('[password-hashing] the worker thread ended unexpectedly');
  if (job) onMainThread(job.request).then(job.resolve, () => job.reject(new Error('Password hashing failed')));
  next();
}

function next(): void {
  if (running) return;
  const job = waiting.shift();
  if (!job) {
    // An idle thread keeps neither the process nor, for long, its memory.
    worker?.unref();
    clearTimeout(idle);
    if (worker) idle = setTimeout(endWorker, IDLE_MS).unref();
    return;
  }
  clearTimeout(idle);
  running = job;
  try {
    worker ??= startWorker();
    worker.ref();
    worker.postMessage(job.request);
  } catch {
    workerLost();
  }
}

function endWorker(): Promise<unknown> {
  clearTimeout(idle);
  const ending = worker;
  worker = null;
  return ending ? ending.terminate() : Promise.resolve();
}

function run(request: Request): Promise<string | boolean> {
  return new Promise((resolve, reject) => {
    waiting.push({ request, resolve, reject });
    next();
  });
}

/** Whether one more password would be refused now. */
export const passwordLineFull = () => waiting.length >= MAX_WAITING_PASSWORDS;

function runPassword(request: Request) {
  if (passwordLineFull()) return Promise.reject(new PasswordsBusyError());
  return run(request);
}

const runKey = (request: Request) => (waiting.length >= MAX_WAITING_BEFORE_KEYS ? onMainThread(request) : run(request));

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

/** Ends the thread; what still waits is refused. */
export async function stopPasswordHashing(): Promise<void> {
  const left = running ? [running, ...waiting] : waiting;
  running = null;
  waiting = [];
  const ended = endWorker();
  for (const job of left) job.reject(new PasswordsBusyError());
  await ended;
}

/** Tests only: another worker file, or without one the real file again. */
export function _setPasswordWorkerForTest(url: URL = WORKER_URL): void {
  workerUrl = url;
}

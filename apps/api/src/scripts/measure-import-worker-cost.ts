// Measures the CPU and wall time of document-import worker runs and prints them.
//
//   cd apps/api && node --import tsx src/scripts/measure-import-worker-cost.ts [--runs 10]
//
// Start it with `--import tsx`, as the API server is started, so the source
// worker entry inherits the same loader flags it gets in production.
//
// CPU is user+system from `process.cpuUsage()` in this process, which on Linux
// and Windows covers every thread of the process (the check below shows it).
// Parts:
//   a  a bare Worker on an empty plain-JS file, no execArgv: the thread's own cost
//   b  the same with `--import tsx`: tsx hook setup
//   c  a Worker that only loads the import module graph, no import
//   d  a full import of each sample through runImportWorker
//   check  the prebuilt bundle's manifest check on its own (once per process
//          in the API, at server start), and check + one small import
// Parts c and d run once per worker entry: the `.ts` source under tsx, and the
// prebuilt bundle (if `dist/import-worker/` holds a fresh one) with no hooks.
// The import work itself is (d) - (c). Each part also gives the main thread's
// own CPU (`process.threadCpuUsage()`, when this Node has it); the rest is the
// worker side (the Worker and any loader-hook thread), which is what the
// runner's terminate timeout has to cover. `x16` projects CPU onto a process
// that gets 6.25% of one core: a worker-runner estimate that leaves out the
// upload and saving the result. The "first run" column is the coldest run in
// this process; `import-worker-smoke.ts` gives the cold total of a fresh
// process. This prints numbers only and never fails on them: timing varies
// with the machine.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  prebuiltImportWorkerEntry,
  runImportWorker,
  sourceImportWorkerEntry,
  type ImportWorkerEntry,
} from '../lib/document-import-worker-runner.js';
import { verifyImportWorkerBundle } from '../lib/import-worker-bundle.js';
import { importWorkerSamples } from './import-worker-samples.js';

const TAG = '[import-worker-cost]';
const SETTLE_MS = 250;
const RESOURCE_LIMITS = { maxOldGenerationSizeMb: 200, maxYoungGenerationSizeMb: 32 };
// The runner's own defaults (document-import-worker-runner.ts).
const BUNDLE_DIR_URL = new URL('../../dist/import-worker/', import.meta.url);
const REPO_ROOT_URL = new URL('../../../../', import.meta.url);

type Sample = { cpuMs: number; mainCpuMs: number | null; wallMs: number };
type CpuUsage = { user: number; system: number };
const threadCpuUsage = (process as unknown as { threadCpuUsage?: (previous?: CpuUsage) => CpuUsage }).threadCpuUsage?.bind(process);

function argNumber(name: string, fallback: number): number {
  const i = process.argv.indexOf(name);
  const value = i >= 0 ? Number(process.argv[i + 1]) : NaN;
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function measure(fn: () => Promise<unknown>): Promise<Sample> {
  await sleep(SETTLE_MS);
  const cpu0 = process.cpuUsage();
  const main0 = threadCpuUsage?.();
  const t0 = performance.now();
  await fn();
  const wallMs = performance.now() - t0;
  // Let the worker thread finish tearing down so its exit cost lands in this run.
  await sleep(SETTLE_MS);
  const cpu = process.cpuUsage(cpu0);
  const main = main0 && threadCpuUsage ? threadCpuUsage(main0) : null;
  return { cpuMs: (cpu.user + cpu.system) / 1000, mainCpuMs: main ? (main.user + main.system) / 1000 : null, wallMs };
}

function workerUntilExit(url: URL, execArgv: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(url, { execArgv, resourceLimits: RESOURCE_LIMITS });
    worker.once('error', reject);
    worker.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`worker exited with ${code}`))));
  });
}

function stats(values: number[]): { median: number; min: number; max: number } {
  const sorted = [...values].sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return { median, min: sorted[0]!, max: sorted[sorted.length - 1]! };
}

const rows: string[] = [];
async function part(label: string, runs: number, fn: () => Promise<unknown>): Promise<void> {
  const first = await measure(fn); // warm-up: disk and transform caches
  const samples: Sample[] = [];
  for (let i = 0; i < runs; i += 1) samples.push(await measure(fn));
  const cpu = stats(samples.map((s) => s.cpuMs));
  const wall = stats(samples.map((s) => s.wallMs));
  const hasMain = samples.every((s) => s.mainCpuMs !== null);
  const main = hasMain ? stats(samples.map((s) => s.mainCpuMs!)) : null;
  const workerSide = hasMain ? stats(samples.map((s) => s.cpuMs - s.mainCpuMs!)) : null;
  const f = (n: number) => n.toFixed(0);
  const x16 = (ms: number) => ((ms * 16) / 1000).toFixed(1);
  const split = main && workerSide
    ? ` main_cpu_ms median=${f(main.median)} min=${f(main.min)} max=${f(main.max)} worker_side_cpu_ms median=${f(workerSide.median)} min=${f(workerSide.min)} max=${f(workerSide.max)}`
    : ' main_cpu_ms=unavailable';
  console.log(`${TAG} part=${label} runs=${runs} cpu_ms median=${f(cpu.median)} min=${f(cpu.min)} max=${f(cpu.max)} wall_ms median=${f(wall.median)} min=${f(wall.min)} max=${f(wall.max)} first_cpu_ms=${f(first.cpuMs)} first_wall_ms=${f(first.wallMs)}${split} x16_s=${x16(cpu.median)}${workerSide ? ` worker_side_x16_s=${x16(workerSide.median)}` : ''}`);
  rows.push(`| ${label} | ${f(cpu.median)} | ${f(cpu.min)}–${f(cpu.max)} | ${f(wall.median)} | ${f(wall.min)}–${f(wall.max)} | ${f(first.cpuMs)} | ${main ? f(main.median) : 'n/a'} | ${workerSide ? `${f(workerSide.median)} (${f(workerSide.min)}–${f(workerSide.max)})` : 'n/a'} | ${x16(cpu.median)} | ${workerSide ? x16(workerSide.median) : 'n/a'} |`);
}

async function main(): Promise<void> {
  const runs = argNumber('--runs', 10);
  const dir = await mkdtemp(join(tmpdir(), 'deft-import-cost-'));
  try {
    console.log(`${TAG} node=${process.version} platform=${process.platform} arch=${process.arch} parent_execArgv=${JSON.stringify(process.execArgv)} runs=${runs}`);

    // Does process.cpuUsage() count a worker thread's CPU? Spin 300 ms in one.
    const spin = await measure(() => new Promise<void>((resolve, reject) => {
      const w = new Worker('const end = Date.now() + 300; while (Date.now() < end) {}', { eval: true, execArgv: [] });
      w.once('error', reject);
      w.once('exit', () => resolve());
    }));
    console.log(`${TAG} check=cpuUsage-counts-worker-threads worker_spin_ms=300 parent_cpu_delta_ms=${spin.cpuMs.toFixed(0)}`);

    const emptyUrl = pathToFileURL(join(dir, 'empty.mjs'));
    await writeFile(emptyUrl, '');

    await part('idle (settle only)', runs, async () => undefined);
    await part('a bare worker', runs, () => workerUntilExit(emptyUrl, []));
    await part('b bare worker + tsx', runs, () => workerUntilExit(emptyUrl, ['--import', 'tsx']));
    const entries: ImportWorkerEntry[] = [sourceImportWorkerEntry()];
    const prebuilt = await prebuiltImportWorkerEntry();
    if (prebuilt) entries.push(prebuilt);
    else console.log(`${TAG} prebuilt entry not available (no fresh dist/import-worker/); measuring the source entry only`);
    const label = (entry: ImportWorkerEntry) => (entry.kind === 'source' ? 'source .ts via tsx' : 'prebuilt .mjs, no hooks');

    for (const entry of entries) {
      console.log(`${TAG} entry=${entry.kind} execArgv=${JSON.stringify(entry.execArgv)}`);
      await part(`c load graph (${label(entry)})`, runs, () => workerUntilExit(entry.url, entry.execArgv));
    }

    const importOnce = async (sample: ReturnType<typeof importWorkerSamples>[number], inputPath: string, entry: ImportWorkerEntry) => {
      const runTemp = await mkdtemp(join(dir, 'run-'));
      try {
        await runImportWorker({
          tempDir: runTemp,
          inputPath,
          filename: sample.filename,
          formatHint: sample.formatHint,
          compressedBytes: sample.bytes.length,
        }, { entry });
      } finally {
        await rm(runTemp, { recursive: true, force: true });
      }
    };

    for (const sample of importWorkerSamples()) {
      const inputPath = join(dir, sample.filename);
      await writeFile(inputPath, sample.bytes);
      for (const entry of entries) {
        await part(`d import ${sample.name} (${sample.bytes.length} B, ${label(entry)})`, runs, () => importOnce(sample, inputPath, entry));
      }
    }

    if (prebuilt) {
      const checkOnce = async () => {
        const check = await verifyImportWorkerBundle(BUNDLE_DIR_URL, REPO_ROOT_URL);
        if (!check.ok) throw new Error('the prebuilt entry stopped verifying');
        return check;
      };
      const first = await checkOnce();
      console.log(`${TAG} manifest inputs=${first.inputCount}`);
      await part('check manifest (prebuilt entry, once per process)', runs, checkOnce);
      const small = importWorkerSamples().find((s) => s.name === 'small-md')!;
      await part('check + import small-md (prebuilt)', runs, async () => {
        await checkOnce();
        await importOnce(small, join(dir, small.filename), prebuilt);
      });
    }

    console.log(`${TAG} table`);
    console.log('| Part | CPU ms median | CPU ms range | Wall ms median | Wall ms range | First run CPU ms | Main-thread CPU ms | Worker-side CPU ms (range) | x16 s (all; worker-runner estimate, no upload or saving) | x16 s (worker side) |');
    console.log('|---|---|---|---|---|---|---|---|---|---|');
    for (const row of rows) console.log(row);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

await main();

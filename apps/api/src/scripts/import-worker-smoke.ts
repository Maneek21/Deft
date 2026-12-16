// One real document import inside the production image, through the worker
// entry the API itself would choose. Fails unless that entry, chosen without
// forcing it, is the prebuilt bundle, and one import through runImportWorker
// on that entry produces the expected document.
//
//   cd /app/apps/api && node --import tsx src/scripts/import-worker-smoke.ts
//
// It times the entry choice (the manifest check) on its own, then the first
// import, and prints both and their sum: the cold cost a fresh API process
// pays once. Worker-runner numbers only: upload and saving are not included.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { activeImportWorkerEntry, resolveImportWorkerEntry, runImportWorker } from '../lib/document-import-worker-runner.js';
import { IMPORT_WORKER_MANIFEST_FILE, sha256Hex, verifyImportWorkerBundle } from '../lib/import-worker-bundle.js';
import { importWorkerSamples } from './import-worker-samples.js';

const ms = (cpu: NodeJS.CpuUsage) => (cpu.user + cpu.system) / 1000;
const BUNDLE_DIR_URL = new URL('../../dist/import-worker/', import.meta.url);
const REPO_ROOT_URL = new URL('../../../../', import.meta.url);

/** When the prebuilt entry was not chosen: why, and the first manifest input that fails (this script may print paths; the API never does). */
async function explainRejectedBundle(): Promise<void> {
  const check = await verifyImportWorkerBundle(BUNDLE_DIR_URL, REPO_ROOT_URL);
  console.log(`[import-worker-smoke] bundle check: ${JSON.stringify(check.ok ? { ok: true, inputs: check.inputCount } : check)}`);
  let inputs: Record<string, string>;
  try {
    inputs = (JSON.parse(await readFile(new URL(IMPORT_WORKER_MANIFEST_FILE, BUNDLE_DIR_URL), 'utf8')) as { inputs: Record<string, string> }).inputs;
  } catch (err) {
    console.log(`[import-worker-smoke] manifest unreadable: ${(err as Error).message}`);
    return;
  }
  const root = fileURLToPath(REPO_ROOT_URL);
  for (const [path, hash] of Object.entries(inputs)) {
    try {
      const real = await realpath(join(root, path));
      if (sha256Hex(await readFile(real)) !== hash) {
        console.log(`[import-worker-smoke] first failing input: ${path} (content differs from the build)`);
        return;
      }
    } catch (err) {
      console.log(`[import-worker-smoke] first failing input: ${path} (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`);
      return;
    }
  }
  console.log('[import-worker-smoke] every manifest input reads back with its hash');
}

console.log(`[import-worker-smoke] NODE_ENV=${process.env.NODE_ENV ?? '(unset)'} DEFT_IMPORT_WORKER_ENTRY=${process.env.DEFT_IMPORT_WORKER_ENTRY ?? '(unset)'}`);
assert.equal(process.env.NODE_ENV, 'production', 'the image runs with NODE_ENV=production');
assert.equal(process.env.DEFT_IMPORT_WORKER_ENTRY, undefined, 'the entry must be chosen without forcing it');

const checkCpu0 = process.cpuUsage();
const checkT0 = performance.now();
const entry = await resolveImportWorkerEntry();
const checkWallMs = performance.now() - checkT0;
const checkCpuMs = ms(process.cpuUsage(checkCpu0));
console.log(`[import-worker-smoke] entry=${entry.kind} url=${entry.url.pathname} execArgv=${JSON.stringify(entry.execArgv)}`);
if (entry.kind !== 'prebuilt') await explainRejectedBundle();
assert.equal(entry.kind, 'prebuilt', 'the image must use the prebuilt import worker entry');
assert.deepEqual(entry.execArgv, []);

const sample = importWorkerSamples().find((s) => s.name === 'small-md')!;
const dir = await mkdtemp(join(tmpdir(), 'deft-import-smoke-'));
try {
  const inputPath = join(dir, sample.filename);
  await writeFile(inputPath, sample.bytes);
  const importCpu0 = process.cpuUsage();
  const importT0 = performance.now();
  // No `entry` option: runImportWorker uses the entry chosen above.
  const plan = await runImportWorker({
    tempDir: dir,
    inputPath,
    filename: sample.filename,
    formatHint: sample.formatHint,
    compressedBytes: sample.bytes.length,
  });
  const importWallMs = performance.now() - importT0;
  const importCpuMs = ms(process.cpuUsage(importCpu0));
  assert.equal(activeImportWorkerEntry(), entry, 'the import ran on the chosen prebuilt entry');
  assert.equal(plan.format, 'markdown');
  assert.equal(plan.documents.length, 1);
  assert.equal(plan.documents[0]!.title, 'The Beacon release checkpoint');
  const json = await readFile(plan.documents[0]!.jsonPath, 'utf8');
  assert.match(json, /The Beacon 2\.0 canary is limited to 36 teams\./);
  console.log(`[import-worker-smoke] imported ${sample.filename} (${sample.bytes.length} B) through runImportWorker on the ${entry.kind} entry: 1 document, ${json.length} B of JSON`);
  console.log(`[import-worker-smoke] check_cpu_ms=${checkCpuMs.toFixed(0)} check_wall_ms=${checkWallMs.toFixed(0)} first_import_cpu_ms=${importCpuMs.toFixed(0)} first_import_wall_ms=${importWallMs.toFixed(0)} cold_total_cpu_ms=${(checkCpuMs + importCpuMs).toFixed(0)} cold_total_wall_ms=${(checkWallMs + importWallMs).toFixed(0)} cold_total_x16_s=${((checkCpuMs + importCpuMs) * 16 / 1000).toFixed(1)} (worker-runner estimate at 6.25% of a core; upload and saving not included)`);
} finally {
  await rm(dir, { recursive: true, force: true });
}

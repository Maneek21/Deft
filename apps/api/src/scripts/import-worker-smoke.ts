// One real document import inside the production image, through the worker
// entry the API itself would choose. Fails unless that entry, chosen without
// forcing it, is the prebuilt bundle, and one import through runImportWorker
// on that entry produces the expected document.
// The worker for heavy sheet work is checked the same way, with one CSV file.
//
//   cd /app/apps/api && node --import tsx src/scripts/import-worker-smoke.ts
//
// It times the entry choice (the manifest check) on its own, then the first
// import, and prints both and their sum: the cold cost a fresh API process
// pays once. Worker-runner numbers only: upload and saving are not included.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activeImportWorkerEntry, resolveImportWorkerEntry, runImportWorker } from '../lib/document-import-worker-runner.js';
import { SHEET_WORKER_SPEC, verifyImportWorkerBundle } from '../lib/import-worker-bundle.js';
import { runSheetWorker } from '../lib/sheet-worker-runner.js';
import { importWorkerSamples } from './import-worker-samples.js';

const ms = (cpu: NodeJS.CpuUsage) => (cpu.user + cpu.system) / 1000;
const BUNDLE_DIR_URL = new URL('../../dist/import-worker/', import.meta.url);
const SHEET_BUNDLE_DIR_URL = new URL('../../dist/sheet-worker/', import.meta.url);
const REPO_ROOT_URL = new URL('../../../../', import.meta.url);

/**
 * When the prebuilt entry was not chosen: the guarded check's own result, whose
 * `detail` names the failing input (this script may print paths; the API never does).
 */
async function explainRejectedBundle(): Promise<void> {
  const check = await verifyImportWorkerBundle(BUNDLE_DIR_URL, REPO_ROOT_URL);
  console.log(`[import-worker-smoke] bundle check: ${JSON.stringify(check.ok ? { ok: true, inputs: check.inputCount } : check)}`);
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

const sheetCheck = await verifyImportWorkerBundle(SHEET_BUNDLE_DIR_URL, REPO_ROOT_URL, SHEET_WORKER_SPEC);
assert.equal(sheetCheck.ok, true, 'the image must hold the prebuilt sheet worker');
const sheetT0 = performance.now();
const sheet = await runSheetWorker<'create'>({ kind: 'create', file: { type: 'csv', csv: 'Name,Cost\r\nPear,3\r\n', hasHeader: true, importFormulas: false } });
assert.equal(sheet.text, 'Name Cost Pear 3');
console.log(`[import-worker-smoke] read a CSV file in the sheet worker: wall_ms=${(performance.now() - sheetT0).toFixed(0)}`);

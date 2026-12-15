// One real document import inside the production image, through the worker
// entry the API itself would choose. Fails unless that entry is the prebuilt
// bundle and the import produces the expected document.
//
//   cd /app/apps/api && node --import tsx src/scripts/import-worker-smoke.ts
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveImportWorkerEntry, runImportWorker } from '../lib/document-import-worker-runner.js';
import { importWorkerSamples } from './import-worker-samples.js';

const entry = await resolveImportWorkerEntry();
console.log(`[import-worker-smoke] entry=${entry.kind} url=${entry.url.pathname} execArgv=${JSON.stringify(entry.execArgv)}`);
assert.equal(entry.kind, 'prebuilt', 'the image must use the prebuilt import worker entry');
assert.deepEqual(entry.execArgv, []);

const sample = importWorkerSamples().find((s) => s.name === 'small-md')!;
const dir = await mkdtemp(join(tmpdir(), 'deft-import-smoke-'));
try {
  const inputPath = join(dir, sample.filename);
  await writeFile(inputPath, sample.bytes);
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  const plan = await runImportWorker({
    tempDir: dir,
    inputPath,
    filename: sample.filename,
    formatHint: sample.formatHint,
    compressedBytes: sample.bytes.length,
  });
  const wallMs = performance.now() - t0;
  const cpu = process.cpuUsage(cpu0);
  assert.equal(plan.format, 'markdown');
  assert.equal(plan.documents.length, 1);
  assert.equal(plan.documents[0]!.title, 'The Beacon release checkpoint');
  const json = await readFile(plan.documents[0]!.jsonPath, 'utf8');
  assert.match(json, /The Beacon 2\.0 canary is limited to 36 teams\./);
  console.log(`[import-worker-smoke] imported ${sample.filename} (${sample.bytes.length} B): 1 document, ${json.length} B of JSON, cpu_ms=${((cpu.user + cpu.system) / 1000).toFixed(0)} wall_ms=${wallMs.toFixed(0)} (first import of this process, includes the one-time bundle check)`);
} finally {
  await rm(dir, { recursive: true, force: true });
}

/**
 * Heavy sheet jobs (src/lib/sheet-jobs.ts): the same results in the caller's
 * thread, in a worker started from source and in one started from the prebuilt
 * bundle; the worker's limits and how it stops; and waiting for a free slot.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import test, { after, before } from 'node:test';
import { pathToFileURL } from 'node:url';
import * as Y from 'yjs';
import { cellKey, createEmptySnapshot, evaluateSheet, sheetToYDoc, yDocToSnapshot, type SheetComputedV1, type SheetSnapshotV1 } from '@deft/sheet-schema';
import { _getImpexAdmissionStatsForTest, _setImpexWaitForTest, acquireImpexProcessingSlot, ImpexBusyError, waitForImpexProcessingSlot } from '../src/lib/impex-admission.js';
import { SHEET_WORKER_SPEC, verifyImportWorkerBundle } from '../src/lib/import-worker-bundle.js';
import { executeSheetJob, SheetJobRefusal, SheetUnreadable, WORKER_LIMITS, type SheetJob, type SheetJobResults } from '../src/lib/sheet-jobs.js';
import { runSheetJob, runSheetWorker, type SheetWorkerEntry } from '../src/lib/sheet-worker-runner.js';
import { sheetToXlsx } from '../src/lib/sheet-xlsx-export.js';
import { buildSheetWorkerBundle } from '../src/scripts/build-import-worker.js';

let dir: string;
let prebuilt: SheetWorkerEntry;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'deft-sheet-worker-'));
  await buildSheetWorkerBundle(dir);
  const check = await verifyImportWorkerBundle(pathToFileURL(dir + sep), new URL('../../../', import.meta.url), SHEET_WORKER_SPEC);
  assert.ok(check.ok, 'the freshly built bundle passes its manifest check');
  prebuilt = { url: check.bundleUrl, execArgv: [] };
});
after(() => rm(dir, { recursive: true, force: true }));

/** A header, then `rows` rows: a number, and a formula that gives the row's place in the opposite order. */
function sheet(rows: number): SheetSnapshotV1 {
  const s = createEmptySnapshot(rows + 1, 3);
  const [a, b, c] = s.cols as [string, string, string];
  s.colMeta[a]!.name = 'Item';
  for (let r = 1; r <= rows; r += 1) {
    const id = s.rows[r]!;
    s.cells[cellKey(id, a)] = r % 7 === 0 ? `'=text ${r}` : `Item ${r}`;
    s.cells[cellKey(id, b)] = r;
    s.cells[cellKey(id, c)] = `=IF(#{${id}:${b}}>0,${rows}-#{${id}:${b}},0)`;
  }
  return s;
}
const stateOf = (s: SheetSnapshotV1) => {
  const doc = sheetToYDoc(s);
  const state = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return state;
};
const withoutTime = (json: string) => ({ ...(JSON.parse(json) as SheetComputedV1), computedAt: '' });
/** A sheet as it reads: rows and columns by place, without the ids an import makes up. */
const asCsv = async (snapshotJson: string) => (await executeSheetJob<'export'>({ kind: 'export', source: { snapshotJson }, format: 'CSV', title: '' }, WORKER_LIMITS)).body;

test('every job gives the same result here, in a worker from source and in one from the bundle', async () => {
  const s = sheet(60);
  const source = { state: stateOf(s) };
  const csv = 'Name,Cost\r\nPear,3\r\nFig,=A2\r\n';
  const xlsx = sheetToXlsx('Budget', s, evaluateSheet(s));
  const everywhere = async <K extends SheetJob['kind']>(job: Extract<SheetJob, { kind: K }>): Promise<SheetJobResults[K][]> => [
    await executeSheetJob<K>(job, WORKER_LIMITS),
    await runSheetWorker<K>(job),
    await runSheetWorker<K>(job, { entry: prebuilt }),
  ];

  const sorted = await everywhere<'sort'>({ kind: 'sort', source, colId: s.cols[2]!, direction: 'asc', preserveHeaderRow: true });
  const want = [s.rows[0], ...s.rows.slice(1).reverse()];
  for (const { change, rowCount } of sorted) {
    assert.equal(rowCount, 61);
    assert.deepEqual((JSON.parse(change.snapshotJson) as SheetSnapshotV1).rows, want);
    assert.deepEqual(JSON.parse(change.beforeJson), s);
    assert.equal(change.snapshotJson, sorted[0]!.change.snapshotJson);
    assert.deepEqual(withoutTime(change.computedJson), withoutTime(sorted[0]!.change.computedJson));
    assert.equal(change.text, sorted[0]!.change.text);
    // The change brings a copy of the sheet to the state that comes with it.
    const copy = new Y.Doc();
    Y.applyUpdate(copy, source.state);
    assert.ok(Y.equalSnapshots(Y.snapshot(copy), Y.decodeSnapshot(change.base)));
    Y.applyUpdate(copy, change.delta);
    assert.deepEqual(yDocToSnapshot(copy), JSON.parse(change.snapshotJson));
    const stored = new Y.Doc();
    Y.applyUpdate(stored, change.state);
    assert.ok(Y.equalSnapshots(Y.snapshot(copy), Y.snapshot(stored)));
  }

  for (const file of [
    { type: 'csv' as const, csv, hasHeader: true, importFormulas: true },
    { type: 'xlsx' as const, bytes: xlsx, hasHeader: true },
  ]) {
    for (const mode of ['replace', 'append'] as const) {
      const imported = await everywhere<'import'>({ kind: 'import', source, file, mode });
      const texts = await Promise.all(imported.map((r) => asCsv(r.change!.snapshotJson)));
      assert.deepEqual(texts, [texts[0], texts[0], texts[0]], `${file.type} ${mode}`);
      assert.deepEqual(imported.map((r) => r.size), [imported[0]!.size, imported[0]!.size, imported[0]!.size]);
    }
  }
  const created = await everywhere<'create'>({ kind: 'create', file: { type: 'csv', csv, hasHeader: true, importFormulas: false } });
  assert.deepEqual(created.map((r) => [r.text, r.rowCount, r.colCount, r.populatedCellCount]), Array(3).fill([created[0]!.text, 2, 2, 4]));

  for (const format of ['CSV', 'Excel'] as const) {
    const [here, ...there] = await everywhere<'export'>({ kind: 'export', source, format, title: 'Budget' });
    for (const other of there) {
      // An Excel file holds the time it was made.
      if (format === 'CSV') assert.equal(other.body, here!.body);
      else assert.equal(other.body.length, here!.body.length);
    }
  }
  const previews = await everywhere<'preview'>({ kind: 'preview', bytes: xlsx });
  assert.deepEqual(previews, [previews[0], previews[0], previews[0]]);
});

test('a refusal, an unreadable sheet, a cancel and a time limit each end the worker with their own answer', async () => {
  const s = sheet(5);
  const source = { state: stateOf(s) };
  const refusal = (code: string) => (error: unknown) => error instanceof SheetJobRefusal && error.code === code;
  await assert.rejects(runSheetWorker<'sort'>({ kind: 'sort', source, colId: 'cnone', direction: 'asc' }), refusal('COLUMN_NOT_FOUND'));
  await assert.rejects(runSheetWorker<'sort'>({ kind: 'sort', source, colId: s.cols[0]!, direction: 'asc', expectedState: 'AAAA' }), refusal('REVISION_CHANGED'));
  await assert.rejects(runSheetWorker<'preview'>({ kind: 'preview', bytes: new Uint8Array([1, 2, 3]) }), refusal('NOT_AN_EXCEL_FILE'));
  await assert.rejects(runSheetWorker<'export'>({ kind: 'export', source: { state: new Uint8Array([9, 9, 9]) }, format: 'CSV', title: '' }), SheetUnreadable);
  const heavy = createEmptySnapshot(300, 2);
  const [ha, hb] = heavy.cols as [string, string];
  heavy.rows.forEach((id, index) => {
    heavy.cells[cellKey(id, ha)] = index;
    heavy.cells[cellKey(id, hb)] = `=SUM(#{${heavy.rows[0]}:${ha}}:#{${heavy.rows[299]}:${ha}})+#{${id}:${ha}}`;
  });
  const heavyJob = { kind: 'export' as const, source: { state: stateOf(heavy) }, format: 'CSV' as const, title: '' };
  await assert.rejects(runSheetWorker<'export'>(heavyJob, { timeoutMs: 1 }), refusal('SHEET_TIMEOUT'));
  const stop = new AbortController();
  const running = runSheetWorker<'export'>(heavyJob, { signal: stop.signal });
  setTimeout(() => stop.abort(), 1);
  await assert.rejects(running, refusal('CANCELLED'));
  await assert.rejects(runSheetWorker<'export'>(heavyJob, { signal: AbortSignal.abort() }), refusal('CANCELLED'));
});

test('a small sheet with many steps is finished in a worker; an unfinished one is never exported', async () => {
  // 300 rows that each add up all of them: too much for the caller's thread, within one calculation's limit.
  const s = createEmptySnapshot(300, 2);
  const [a, b] = s.cols as [string, string];
  s.rows.forEach((id, index) => {
    s.cells[cellKey(id, a)] = index;
    s.cells[cellKey(id, b)] = `=SUM(#{${s.rows[0]}:${a}}:#{${s.rows[299]}:${a}})+#{${id}:${a}}`;
  });
  const source = { state: stateOf(s) };
  let read = 0;
  const { result } = await runSheetJob<'export'>(1, () => { read += 1; return { kind: 'export', source, format: 'CSV', title: '' }; });
  assert.equal(read, 2, 'the sheet is read again for the worker');
  assert.equal((result.body as string).split('\r\n')[299], `299,${(299 * 300) / 2 + 299}`);
  assert.equal(_getImpexAdmissionStatsForTest().activeProcessingWeight, 0);

  // Values stored by a cut-off calculation, marked or not, are worked out again; finished ones are used as they are.
  const cut = evaluateSheet(s, { maxSteps: 500 });
  const { incomplete, ...unmarked } = cut;
  assert.equal(incomplete, 'steps');
  const snapshotJson = JSON.stringify(s);
  for (const computed of [cut, unmarked]) {
    const again = await executeSheetJob<'export'>({ kind: 'export', source: { snapshotJson, computedJson: JSON.stringify(computed) }, format: 'CSV', title: '' }, WORKER_LIMITS);
    assert.equal(again.body, result.body);
  }
  const stored = evaluateSheet(s);
  stored.values[cellKey(s.rows[0]!, a)] = { t: 'string', v: 'as stored', d: 'as stored' };
  const used = await executeSheetJob<'export'>({ kind: 'export', source: { snapshotJson, computedJson: JSON.stringify(stored) }, format: 'CSV', title: '' }, WORKER_LIMITS);
  assert.match(used.body as string, /^as stored,/);

  await assert.rejects(
    executeSheetJob<'export'>({ kind: 'export', source, format: 'Excel', title: '' }, { maxSteps: 500, inline: false }),
    (error: unknown) => error instanceof SheetJobRefusal && error.code === 'CALCULATION_INCOMPLETE' && /not exported/.test(error.message),
  );
});

test('two jobs run at once, a third waits its turn, and a wait that is too long or cancelled ends', async () => {
  const first = await waitForImpexProcessingSlot(1);
  const second = await waitForImpexProcessingSlot(1);
  const order: string[] = [];
  const whole = waitForImpexProcessingSlot(2).then((release) => { order.push('whole'); return release; });
  const light = waitForImpexProcessingSlot(1).then((release) => { order.push('light'); return release; });
  first();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, [], 'the first in line needs both slots');
  second();
  (await whole)();
  (await light)();
  assert.deepEqual(order, ['whole', 'light']);

  const restore = _setImpexWaitForTest(20);
  const held = acquireImpexProcessingSlot(2);
  try {
    await assert.rejects(waitForImpexProcessingSlot(1), ImpexBusyError);
    const stop = new AbortController();
    const cancelled = waitForImpexProcessingSlot(1, stop.signal);
    stop.abort();
    await assert.rejects(cancelled, ImpexBusyError);
  } finally {
    held();
    restore();
  }
  assert.equal(_getImpexAdmissionStatsForTest().activeProcessingWeight, 0);
});

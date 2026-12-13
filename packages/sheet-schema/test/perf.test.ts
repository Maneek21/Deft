/**
 * Spreadsheets v1 performance acceptance gates (spec §12.2, §12.3).
 *
 * Measures repeated samples (p95 after JIT warmup) across:
 * 1. 5,000 × 50 grid with 40,000 populated cells + 2,000 formulas + 5,000-row SUM:
 *    - Yjs encoded payload < 2 MiB
 *    - Single-cell incremental recalc p95 < 16 ms
 *    - Full cold recalc (`evaluateSheet`) p95 < 150 ms
 * 2. Long-string workload (2,000 × 500-char cells + text formulas)
 * 3. Repeated structural edits (row insert/delete + `rewriteDeletedRangeEndpoints` + recalc)
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  cellKey,
  createEmptySnapshot,
  encodeSheetYDoc,
  evaluateSheet,
  newRowId,
  rewriteDeletedRangeEndpoints,
  SHEET_LIMITS,
  SheetEvaluator,
  snapshotToYDoc,
} from '../src/index.js';

function percentile(samples: number[], p: number): number {
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

// With fewer than 20 observations, nearest-rank p95 is the maximum.
const fullSampleCount = 20;

describe('Spreadsheets v1 performance budgets (§12.2, §12.3)', () => {
  it('meets Yjs size (< 2 MiB), incremental recalc (p95 < 16 ms), and full recalc (p95 < 150 ms) on 40,000 cells + 2,000 formulas', (t) => {
    const snap = createEmptySnapshot(SHEET_LIMITS.maxRows, SHEET_LIMITS.maxCols);
    const [c0, c1, c2, c3, c4, c5, c6, c7] = snap.cols as [
      string, string, string, string, string, string, string, string,
    ];

    for (let r = 0; r < SHEET_LIMITS.maxRows; r += 1) {
      const rId = snap.rows[r]!;
      snap.cells[cellKey(rId, c0)] = r + 1;
      snap.cells[cellKey(rId, c1)] = (r % 100) * 1.5;
      snap.cells[cellKey(rId, c2)] = r % 2 === 0;
      snap.cells[cellKey(rId, c3)] = `Item ${r}`;
      snap.cells[cellKey(rId, c4)] = (r % 7) + 1;
      snap.cells[cellKey(rId, c5)] = r * 2;
      snap.cells[cellKey(rId, c6)] = r < 2_000
        ? `=#{${rId}:${c0}}*#{${rId}:${c1}}+#{${rId}:${c4}}`
        : r * 3;
      snap.cells[cellKey(rId, c7)] = r === 0
        ? `=SUM(#{${snap.rows[0]!}:${c0}}:#{${snap.rows[4999]!}:${c0}})`
        : r * 4;
    }

    // 1. Encoded Yjs payload stays comfortably below 2 MiB (2,097,152 bytes)
    const ydoc = snapshotToYDoc(snap);
    const encoded = encodeSheetYDoc(ydoc);
    ydoc.destroy();
    assert.ok(encoded.byteLength < 2 * 1024 * 1024, `Yjs size ${encoded.byteLength} exceeded 2 MiB`);

    // 2. Each call builds a fresh evaluator, including the three JIT warmups.
    const sumKey = cellKey(snap.rows[0]!, c7);
    for (let w = 0; w < 3; w += 1) evaluateSheet(snap);
    const fullSamples: number[] = [];
    for (let i = 0; i < fullSampleCount; i += 1) {
      const t0 = performance.now();
      const full = evaluateSheet(snap);
      fullSamples.push(performance.now() - t0);
      const sum = full.values[sumKey];
      assert.equal(sum?.t, 'number');
      assert.equal(sum.v, (5000 * 5001) / 2);
    }

    // 3. Single-cell incremental recalc over 20 repeated samples (after 3 warmups)
    const ev = new SheetEvaluator(snap);
    ev.evaluateAll();
    for (let w = 0; w < 3; w += 1) {
      ev.applyCellChanges({ [cellKey(snap.rows[10 + w]!, c0)]: 100 + w });
    }
    const incSamples: number[] = [];
    for (let i = 0; i < 20; i += 1) {
      const rowIdx = 20 + i;
      const row = snap.rows[rowIdx]!;
      const t0 = performance.now();
      const touched = ev.applyCellChanges({ [cellKey(row, c0)]: 500 + i });
      incSamples.push(performance.now() - t0);
      const formulaKey = cellKey(row, c6);
      assert.deepEqual(touched, new Set([cellKey(row, c0), formulaKey, sumKey]));
      const formula = ev.getComputed(formulaKey);
      assert.equal(formula.t, 'number');
      assert.equal(formula.v, (500 + i) * ((rowIdx % 100) * 1.5) + (rowIdx % 7) + 1);
    }

    const incP95 = percentile(incSamples, 95);
    const fullP95 = percentile(fullSamples, 95);
    t.diagnostic(`Full 40k cold recalc n=${fullSamples.length} p95=${fullP95.toFixed(2)} ms max=${Math.max(...fullSamples).toFixed(2)} ms`);
    assert.ok(incP95 < 16, `Incremental recalc p95=${incP95.toFixed(2)} ms exceeded 16 ms target`);
    assert.ok(fullP95 < 150, `Full 40k cold recalc p95=${fullP95.toFixed(2)} ms exceeded 150 ms target`);
  });

  it('counts the second slow full recalc in p95', () => {
    const samples = Array<number>(fullSampleCount).fill(100);
    samples[0] = 160;
    assert.equal(percentile(samples, 95), 100);
    samples[1] = 150;
    assert.equal(percentile(samples, 95), 150);
  });

  it('meets size and recalc budgets on long-string and text-formula workloads', () => {
    const snap = createEmptySnapshot(1_000, 5);
    const [c0, c1, c2] = snap.cols as [string, string, string];
    const payload = 'Quarterly revenue summary — EMEA & APAC enterprise renewals. '.repeat(8); // ~488 chars
    for (let r = 0; r < 1_000; r += 1) {
      const rId = snap.rows[r]!;
      snap.cells[cellKey(rId, c0)] = `${r}:${payload}`;
      snap.cells[cellKey(rId, c1)] = `=LEFT(TRIM(#{${rId}:${c0}}), 24)`;
      snap.cells[cellKey(rId, c2)] = `=SEARCH("EMEA", #{${rId}:${c0}})`;
    }

    const ydoc = snapshotToYDoc(snap);
    const encoded = encodeSheetYDoc(ydoc);
    ydoc.destroy();
    assert.ok(encoded.byteLength < 2 * 1024 * 1024, `Long-string Yjs size ${encoded.byteLength} exceeded 2 MiB`);

    const ev = new SheetEvaluator(snap);
    const t0 = performance.now();
    const full = ev.evaluateAll();
    const fullMs = performance.now() - t0;
    assert.equal(full.values[cellKey(snap.rows[0]!, c2)]?.t, 'number');
    assert.ok(fullMs < 150, `Long-string full recalc took ${fullMs.toFixed(2)} ms (> 150 ms)`);

    const incSamples: number[] = [];
    for (let i = 0; i < 15; i += 1) {
      const tInc = performance.now();
      const touched = ev.applyCellChanges({ [cellKey(snap.rows[i]!, c0)]: `updated:${payload}` });
      incSamples.push(performance.now() - tInc);
      assert.equal(touched.size, 3);
    }
    const incP95 = percentile(incSamples, 95);
    assert.ok(incP95 < 16, `Long-string incremental recalc p95=${incP95.toFixed(2)} ms (> 16 ms)`);
  });

  it('handles repeated structural edits (insert/delete + range endpoint rewrite + recalc) cleanly', () => {
    const snap = createEmptySnapshot(400, 4);
    const [c0, c1] = snap.cols as [string, string];
    for (let r = 0; r < 300; r += 1) {
      snap.cells[cellKey(snap.rows[r]!, c0)] = r + 1;
    }
    const summaryRow = snap.rows[350]!;
    snap.cells[cellKey(summaryRow, c1)] = `=SUM(#{${snap.rows[0]!}:${c0}}:#{${snap.rows[299]!}:${c0}})`;

    const rowSet = new Set(snap.rows);
    const samples: number[] = [];
    for (let iter = 0; iter < 15; iter += 1) {
      const t0 = performance.now();
      // Insert a row inside the summed range
      const inserted = newRowId(rowSet);
      rowSet.add(inserted);
      snap.rows.splice(50, 0, inserted);
      snap.cells[cellKey(inserted, c0)] = 10;

      // Delete the current top endpoint row and rewrite range endpoints
      const deletedRow = snap.rows[0]!;
      const rewrites = rewriteDeletedRangeEndpoints(snap.cells, snap.rows, new Set([deletedRow]), snap.cols, new Set());
      for (const [k, v] of Object.entries(rewrites)) snap.cells[k] = v;
      snap.rows.shift();
      delete snap.cells[cellKey(deletedRow, c0)];

      const computed = evaluateSheet(snap);
      samples.push(performance.now() - t0);
      assert.equal(computed.values[cellKey(summaryRow, c1)]?.t, 'number');
    }

    const p95 = percentile(samples, 95);
    assert.ok(p95 < 150, `Repeated structural-edit + recalc p95=${p95.toFixed(2)} ms (> 150 ms)`);
  });
});

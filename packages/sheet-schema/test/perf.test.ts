import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  cellKey,
  createEmptySnapshot,
  encodeSheetYDoc,
  SHEET_LIMITS,
  SheetEvaluator,
  snapshotToYDoc,
} from '../src/index.js';

describe('Spreadsheets v1 performance budgets (§12.2)', () => {
  it('meets size and incremental recalculation budgets on 5,000 × 50 with 40,000 populated cells', () => {
    const snap = createEmptySnapshot(SHEET_LIMITS.maxRows, SHEET_LIMITS.maxCols);
    // Populate 40,000 cells: 8 columns across all 5,000 rows, with 2,000 formulas
    const c0 = snap.cols[0]!;
    const c1 = snap.cols[1]!;
    const c2 = snap.cols[2]!;
    const c3 = snap.cols[3]!;
    const c4 = snap.cols[4]!;
    const c5 = snap.cols[5]!;
    const c6 = snap.cols[6]!;
    const c7 = snap.cols[7]!;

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
    assert.ok(encoded.byteLength < 2 * 1024 * 1024, `Yjs size ${encoded.byteLength} exceeded 2 MiB`);

    // 2. Full evaluation of 40,000 cells + 2,000 formulas + 5,000-row SUM
    const tFull0 = Date.now();
    const ev = new SheetEvaluator(snap);
    const full = ev.evaluateAll();
    const fullMs = Date.now() - tFull0;
    const sumVal = full.values[cellKey(snap.rows[0]!, c7)];
    assert.equal(sumVal?.t, 'number');
    assert.equal((sumVal as { v: number }).v, (5000 * 5001) / 2);

    // 3. Incremental single-cell edit recalc (row 10, col 0 -> affects row 10 formula + total SUM)
    const tInc0 = Date.now();
    const touched = ev.applyCellChanges({ [cellKey(snap.rows[10]!, c0)]: 100 });
    const incMs = Date.now() - tInc0;
    assert.equal(touched.size, 3); // c0, c6 formula on row 10, c7 SUM on row 0
    assert.ok(incMs < 200, `Incremental recalc took ${incMs} ms (budget < 200 ms even on slow CI)`);
    assert.ok(fullMs < 2_000, `Full 40k recalc took ${fullMs} ms`);
  });
});

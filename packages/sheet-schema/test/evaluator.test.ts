import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  a1ToCanonical,
  cellKey,
  createEmptySnapshot,
  evaluateSheet,
  SHEET_LIMITS,
  SheetEvaluator,
  type SheetSnapshotV1,
} from '../src/index.js';

function makeSmallSheet(): SheetSnapshotV1 {
  const snap = createEmptySnapshot(6, 4);
  const k = (r: number, c: number) => cellKey(snap.rows[r]!, snap.cols[c]!);
  snap.cells[k(0, 0)] = 10;
  snap.cells[k(1, 0)] = 20;
  snap.cells[k(2, 0)] = 30;
  snap.cells[k(3, 0)] = a1ToCanonical('=SUM(A1:A3)', snap.rows, snap.cols);
  snap.cells[k(3, 1)] = a1ToCanonical('=A4 * 2', snap.rows, snap.cols);
  snap.cells[k(0, 2)] = 999; // unrelated cell
  return snap;
}

describe('SheetEvaluator DAG & incremental recalculation', () => {
  it('evaluates dependencies and updates only affected cells on incremental edits', () => {
    const snap = makeSmallSheet();
    const k = (r: number, c: number) => cellKey(snap.rows[r]!, snap.cols[c]!);
    const ev = new SheetEvaluator(snap);
    const all = ev.evaluateAll();
    assert.equal(all.values[k(3, 0)]?.t, 'number');
    assert.equal((all.values[k(3, 0)] as { v: number }).v, 60);
    assert.equal((all.values[k(3, 1)] as { v: number }).v, 120);

    // Edit A2 -> affects A2, A4, B4 only (not C1)
    const changed = ev.applyCellChanges({ [k(1, 0)]: 50 });
    assert.ok(changed.has(k(1, 0)));
    assert.ok(changed.has(k(3, 0)));
    assert.ok(changed.has(k(3, 1)));
    assert.ok(!changed.has(k(0, 2)));
    assert.equal((ev.getComputed(k(3, 0)) as { v: number }).v, 90);
    assert.equal((ev.getComputed(k(3, 1)) as { v: number }).v, 180);
  });

  it('detects direct and indirect cycles (#CYCLE!) and recovers when broken', () => {
    const snap = createEmptySnapshot(3, 3);
    const k = (r: number, c: number) => cellKey(snap.rows[r]!, snap.cols[c]!);
    snap.cells[k(0, 0)] = a1ToCanonical('=B1 + 1', snap.rows, snap.cols);
    snap.cells[k(0, 1)] = a1ToCanonical('=A1 + 1', snap.rows, snap.cols);
    snap.cells[k(1, 0)] = a1ToCanonical('=A2', snap.rows, snap.cols); // self-cycle

    const ev = new SheetEvaluator(snap);
    ev.evaluateAll();
    assert.deepEqual(ev.getComputed(k(0, 0)), { t: 'error', e: '#CYCLE!', d: '#CYCLE!' });
    assert.deepEqual(ev.getComputed(k(0, 1)), { t: 'error', e: '#CYCLE!', d: '#CYCLE!' });
    assert.deepEqual(ev.getComputed(k(1, 0)), { t: 'error', e: '#CYCLE!', d: '#CYCLE!' });

    // Break cycle by setting A1 = 10
    ev.applyCellChanges({ [k(0, 0)]: 10 });
    assert.equal((ev.getComputed(k(0, 0)) as { v: number }).v, 10);
    assert.equal((ev.getComputed(k(0, 1)) as { v: number }).v, 11);
  });

  it('evaluates a 5,000-row formula chain without overflowing the JS call stack', () => {
    const snap = createEmptySnapshot(SHEET_LIMITS.maxRows, 1);
    const col = snap.cols[0]!;
    snap.cells[cellKey(snap.rows[0]!, col)] = 1;
    for (let r = 1; r < SHEET_LIMITS.maxRows; r += 1) {
      snap.cells[cellKey(snap.rows[r]!, col)] = `=#{${snap.rows[r - 1]!}:${col}}+1`;
    }
    const computed = evaluateSheet(snap);
    const last = computed.values[cellKey(snap.rows[SHEET_LIMITS.maxRows - 1]!, col)];
    assert.equal(last?.t, 'number');
    assert.equal((last as { v: number }).v, SHEET_LIMITS.maxRows);
  });

  it('enforces maxRangeExpandCells, maxEvalSteps, and string-doubling DoS bounds with #LIMIT!', () => {
    // 1. Oversized range expansion (5,000 * 50 = 250,000 > 50,000)
    const big = createEmptySnapshot(5_000, 50);
    const kBig = cellKey(big.rows[0]!, big.cols[0]!);
    big.cells[kBig] = `=SUM(#{${big.rows[0]!}:${big.cols[1]!}}:#{${big.rows[4999]!}:${big.cols[49]!}})`;
    const bigRes = evaluateSheet(big);
    assert.equal(bigRes.values[kBig]?.t, 'error');
    assert.equal((bigRes.values[kBig] as { e: string }).e, '#LIMIT!');

    // 2. Exponential string doubling bomb
    const bomb = createEmptySnapshot(30, 1);
    const c0 = bomb.cols[0]!;
    bomb.cells[cellKey(bomb.rows[0]!, c0)] = 'xxxxxxxxxx';
    for (let r = 1; r < 25; r += 1) {
      const prev = `#{${bomb.rows[r - 1]!}:${c0}}`;
      bomb.cells[cellKey(bomb.rows[r]!, c0)] = `=${prev}&${prev}`;
    }
    const bombRes = evaluateSheet(bomb);
    assert.equal(bombRes.values[cellKey(bomb.rows[20]!, c0)]?.t, 'error');
    assert.equal((bombRes.values[cellKey(bomb.rows[20]!, c0)] as { e: string }).e, '#LIMIT!');

    // 3. Explicit step cap
    const stepRes = evaluateSheet(makeSmallSheet(), { maxSteps: 2 });
    const hasLimit = Object.values(stepRes.values).some((v) => v.t === 'error' && v.e === '#LIMIT!');
    assert.equal(hasLimit, true);
  });

  it('reformats cached cells when column metadata changes', () => {
    const snap = makeSmallSheet();
    const ev = new SheetEvaluator(snap);
    ev.evaluateAll();
    const colId = snap.cols[0]!;
    const updated = ev.updateColumnMeta(colId, {
      name: 'Amount',
      type: 'currency',
      width: 120,
      format: { currency: 'USD', decimals: 2 },
    });
    assert.ok(updated.has(cellKey(snap.rows[3]!, colId)));
    assert.equal(ev.getComputed(cellKey(snap.rows[3]!, colId)).d, '$60.00');
  });
});

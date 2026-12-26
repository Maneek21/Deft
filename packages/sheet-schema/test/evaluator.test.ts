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

  it('prevents IFERROR from swallowing self-cycles and avoids false #CYCLE! on deep acyclic range chains', () => {
    // 1. Self-cycle wrapped in IFERROR must still evaluate to #CYCLE! (never 7)
    const cyc = createEmptySnapshot(3, 2);
    const ck = (r: number, c: number) => cellKey(cyc.rows[r]!, cyc.cols[c]!);
    cyc.cells[ck(0, 0)] = a1ToCanonical('=IFERROR(A1, 7)', cyc.rows, cyc.cols);
    cyc.cells[ck(1, 0)] = a1ToCanonical('=IFERROR(B2, 9)', cyc.rows, cyc.cols);
    cyc.cells[ck(1, 1)] = a1ToCanonical('=A2 + 1', cyc.rows, cyc.cols);
    // Non-cyclic observer catching an upstream cycle's error via IFERROR succeeds
    cyc.cells[ck(2, 0)] = a1ToCanonical('=IFERROR(A1, 99)', cyc.rows, cyc.cols);
    const cycRes = evaluateSheet(cyc);
    assert.deepEqual(cycRes.values[ck(0, 0)], { t: 'error', e: '#CYCLE!', d: '#CYCLE!' });
    assert.deepEqual(cycRes.values[ck(1, 0)], { t: 'error', e: '#CYCLE!', d: '#CYCLE!' });
    assert.deepEqual(cycRes.values[ck(1, 1)], { t: 'error', e: '#CYCLE!', d: '#CYCLE!' });
    assert.deepEqual(cycRes.values[ck(2, 0)], { t: 'number', v: 99, d: '99' });

    // 2. 320-row acyclic chain through 9-cell ranges (> 8 cells, stored in rangeDeps)
    // must NOT trip recursion cap or emit false #CYCLE!
    const deep = createEmptySnapshot(330, 1);
    const col = deep.cols[0]!;
    for (let r = 0; r < 9; r += 1) {
      deep.cells[cellKey(deep.rows[r]!, col)] = 1;
    }
    for (let r = 9; r < 329; r += 1) {
      // Each cell sums a 9-cell window (>8 -> rangeDeps), scaled down to stay finite
      deep.cells[cellKey(deep.rows[r]!, col)] = `=AVERAGE(#{${deep.rows[r - 9]!}:${col}}:#{${deep.rows[r - 1]!}:${col}})+1`;
    }
    const deepRes = evaluateSheet(deep);
    const tip = deepRes.values[cellKey(deep.rows[328]!, col)];
    assert.equal(tip?.t, 'number');
    assert.ok((tip as { v: number }).v > 1);
  });

  it('invalidates transitive dependents of volatile cells when recalcVolatile is true', () => {
    const snap = createEmptySnapshot(3, 3);
    const k = (r: number, c: number) => cellKey(snap.rows[r]!, snap.cols[c]!);
    snap.cells[k(0, 0)] = '=NOW()';
    snap.cells[k(0, 1)] = a1ToCanonical('=A1 + 1', snap.rows, snap.cols);
    snap.cells[k(0, 2)] = a1ToCanonical('=B1 * 2', snap.rows, snap.cols);

    const t1 = new Date('2026-12-07T00:00:00.000Z');
    const t2 = new Date('2026-12-08T12:00:00.000Z');
    const ev = new SheetEvaluator(snap);
    ev.evaluateAll({ now: t1 });
    const a1First = (ev.getComputed(k(0, 0)) as { v: number }).v;
    const b1First = (ev.getComputed(k(0, 1)) as { v: number }).v;
    const c1First = (ev.getComputed(k(0, 2)) as { v: number }).v;
    assert.equal(b1First, a1First + 1);
    assert.equal(c1First, b1First * 2);

    const touched = ev.applyCellChanges({}, { now: t2, recalcVolatile: true });
    assert.ok(touched.has(k(0, 0)));
    assert.ok(touched.has(k(0, 1)));
    assert.ok(touched.has(k(0, 2)));
    const a1Next = (ev.getComputed(k(0, 0)) as { v: number }).v;
    const b1Next = (ev.getComputed(k(0, 1)) as { v: number }).v;
    const c1Next = (ev.getComputed(k(0, 2)) as { v: number }).v;
    assert.ok(Math.abs(a1Next - a1First - 1.5) < 1e-9);
    assert.ok(Math.abs(b1Next - (a1Next + 1)) < 1e-9);
    assert.ok(Math.abs(c1Next - b1Next * 2) < 1e-9);
  });

  it('enforces a single wall-clock deadline across preparation, dependency closure, Tarjan graph traversal, and evaluation', () => {
    const snap = makeSmallSheet();
    // 1. Already-expired deadline must mark all cells #LIMIT! immediately
    const res = evaluateSheet(snap, { deadlineMs: Date.now() - 1 });
    const k = (r: number, c: number) => cellKey(snap.rows[r]!, snap.cols[c]!);
    assert.deepEqual(res.values[k(3, 0)], { t: 'error', e: '#LIMIT!', d: '#LIMIT!' });

    // 2. Previously evaluated 600-cell chain: changing root with an expired deadline must
    // invalidate the entire cache so downstream cells never retain stale numeric values.
    const chain = createEmptySnapshot(600, 1);
    const col = chain.cols[0]!;
    chain.cells[cellKey(chain.rows[0]!, col)] = 1;
    for (let r = 1; r < 600; r += 1) {
      chain.cells[cellKey(chain.rows[r]!, col)] = `=#{${chain.rows[r - 1]!}:${col}}+1`;
    }
    const ev = new SheetEvaluator(chain);
    ev.evaluateAll();
    assert.equal((ev.getComputed(cellKey(chain.rows[599]!, col)) as { v: number }).v, 600);
    ev.applyCellChanges({ [cellKey(chain.rows[0]!, col)]: 10 }, { deadlineMs: Date.now() - 1 });
    assert.deepEqual(ev.getComputed(cellKey(chain.rows[599]!, col)), { t: 'error', e: '#LIMIT!', d: '#LIMIT!' });

    // 3. Dense cyclic graph must charge direct-edge traversal against maxSteps -> #LIMIT!
    const dense = createEmptySnapshot(40, 1);
    const dc = dense.cols[0]!;
    const refs = dense.rows.slice(0, 20).map((rId) => `#{${rId}:${dc}}`).join('+');
    for (let r = 0; r < 20; r += 1) {
      dense.cells[cellKey(dense.rows[r]!, dc)] = `=${refs}`;
    }
    const denseRes = evaluateSheet(dense, { maxSteps: 100 });
    assert.deepEqual(denseRes.values[cellKey(dense.rows[0]!, dc)], { t: 'error', e: '#LIMIT!', d: '#LIMIT!' });
  });

  it('says when a calculation stopped at a limit, and not when a formula itself gives #LIMIT!', () => {
    const cut = evaluateSheet(makeSmallSheet(), { deadlineMs: Date.now() - 1 });
    assert.equal(cut.incomplete, 'time');
    assert.equal(evaluateSheet(makeSmallSheet(), { maxSteps: 2 }).incomplete, 'steps');
    assert.ok(!('incomplete' in evaluateSheet(makeSmallSheet())), 'a finished calculation has no mark');

    // The range is too large for one formula; everything else is calculated.
    const own = createEmptySnapshot(5_000, 12);
    const big = cellKey(own.rows[0]!, own.cols[0]!);
    const next = cellKey(own.rows[1]!, own.cols[0]!);
    own.cells[big] = `=SUM(#{${own.rows[0]!}:${own.cols[1]!}}:#{${own.rows[4999]!}:${own.cols[11]!}})`;
    own.cells[next] = '=1+2';
    const res = evaluateSheet(own, { maxDurationMs: 60_000 });
    assert.deepEqual(res.values[big], { t: 'error', e: '#LIMIT!', d: '#LIMIT!' });
    assert.equal(res.values[next]?.d, '3');
    assert.equal(res.incomplete, undefined);

    // A change to one cell leaves the cells that were not reached as they are; a full calculation clears the mark.
    const snap = makeSmallSheet();
    const ev = new SheetEvaluator(snap);
    assert.equal(ev.evaluateAll({ deadlineMs: Date.now() - 1 }).incomplete, 'time');
    ev.applyCellChanges({ [cellKey(snap.rows[5]!, snap.cols[3]!)]: 1 });
    assert.equal(ev.toSheetComputed().incomplete, 'time');
    assert.equal(ev.evaluateAll().incomplete, undefined);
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

  it('says that incremental values match a full evaluation only while the step limit cannot be reached', () => {
    const snap = createEmptySnapshot(30, 4);
    const at = (r: number, c: number) => cellKey(snap.rows[r % 30]!, snap.cols[c % 4]!);
    for (let r = 0; r < 30; r += 1) snap.cells[at(r, 0)] = r;
    const ev = new SheetEvaluator(snap);
    assert.equal(ev.matchesFullEvaluation(), false);
    ev.evaluateAll();
    assert.equal(ev.matchesFullEvaluation(), true);
    const limited = (maxSteps: number) => Object.values(evaluateSheet(snap, { maxSteps }).values).some((v) => v.d === '#LIMIT!');
    let seed = 7;
    const pick = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
    for (let i = 0; i < 150; i += 1) {
      const range = `#{${at(pick(30), pick(4))}}:#{${at(pick(30), pick(4))}}`;
      const key = at(pick(30), pick(4));
      const value = [`=SUM(${range})`, `=IF(#{${at(pick(30), 0)}}>9, MAX(${range}), COUNT(${range}))`, `=#{${at(pick(30), pick(4))}}+1`, pick(20), null][pick(5)]!;
      if (value === null) delete snap.cells[key];
      else snap.cells[key] = value;
      ev.applyCellChanges({ [key]: value });
      // The fewest steps a full evaluation gets by with.
      let [low, high] = [0, SHEET_LIMITS.maxEvalSteps];
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (limited(middle)) low = middle + 1;
        else high = middle;
      }
      assert.equal(ev.matchesFullEvaluation(low - 1), false, `step ${i}`);
    }
    ev.applyCellChanges({ [at(0, 0)]: 5 }, { maxSteps: 1 });
    ev.applyCellChanges({ [at(29, 0)]: `=#{${at(0, 0)}}+1` }, { maxSteps: 1 });
    assert.equal(ev.matchesFullEvaluation(), false);
    ev.evaluateAll();
    assert.equal(ev.matchesFullEvaluation(), true);
  });
});

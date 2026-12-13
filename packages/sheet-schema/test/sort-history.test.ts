import assert from 'node:assert/strict';
import test from 'node:test';
import { diffSheetSnapshots, sameSheetSnapshots } from '../src/diff.js';
import { evaluateSheet } from '../src/formula/evaluator.js';
import { a1ToCanonical } from '../src/formula/refs.js';
import { planRowSort } from '../src/sort.js';
import type { SheetSnapshotV1 } from '../src/types.js';

test('sort history skips unchanged totals but keeps changed results and moved formulas', () => {
  const before: SheetSnapshotV1 = {
    meta: { formatVersion: 1, frozenRows: 1, frozenCols: 0 },
    rows: ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9'],
    cols: ['c1', 'c2', 'c3'],
    colMeta: {},
    cells: { 'r2:c1': 2, 'r3:c1': 1, 'r2:c2': 100, 'r3:c2': 50 },
  };
  const formula = (text: string) => a1ToCanonical(text, before.rows, before.cols);
  before.cells['r9:c2'] = formula('=SUM(B2:B3)');
  before.cells['r9:c1'] = formula('=B2');
  before.cells['r2:c3'] = formula('=SUM(B$2:B$3)');
  const plan = planRowSort({
    snapshot: before, values: evaluateSheet(before).values, colId: 'c1', direction: 'asc', pinnedCount: 1,
  });
  const after = { ...before, rows: plan.rows, cells: { ...before.cells, ...plan.formulaUpdates } };
  assert.equal(sameSheetSnapshots(before, after), false);
  assert.notEqual(before.cells['r9:c2'], after.cells['r9:c2']);
  const diff = diffSheetSnapshots(before, after);
  assert.deepEqual(diff.cellChanges.map(c => [c.cellRef, c.beforeDisplay, c.afterDisplay]), [
    ['A9', '100', '50'],
    ['C3', '150', '150'],
  ]);
  assert.equal(diff.totalCellChanges, 2);
});

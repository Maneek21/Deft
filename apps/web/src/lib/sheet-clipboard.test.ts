import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { a1ToCanonical, cellKey, createEmptySnapshot, evaluateSheet } from '@deft/sheet-schema';
import {
  buildPastePlan,
  parseTsvMatrix,
  serializeSelectionForClipboard,
} from './sheet-clipboard';

describe('sheet-clipboard', () => {
  it('parses TSV including quoted multiline and doubled quotes', () => {
    const matrix = parseTsvMatrix('A\t"line 1\nline 2"\n"say ""hi"""\t42\n');
    assert.deepEqual(matrix, [
      ['A', 'line 1\nline 2'],
      ['say "hi"', '42'],
    ]);
  });

  it('serializes TSV display values and shifts relative formulas on internal paste', () => {
    const snap = createEmptySnapshot(6, 4);
    const k = (r: number, c: number) => cellKey(snap.rows[r]!, snap.cols[c]!);
    snap.cells[k(0, 0)] = 10;
    snap.cells[k(0, 1)] = a1ToCanonical('=A1 + $A$1', snap.rows, snap.cols);
    snap.cells[k(1, 0)] = 25;
    const computed = evaluateSheet(snap);
    const visible = [0, 1, 2, 3, 4, 5];

    const copied = serializeSelectionForClipboard(
      snap,
      computed,
      { anchorRow: 0, anchorCol: 1, focusRow: 0, focusCol: 1 },
      visible,
    );
    assert.equal(copied.tsv, '20');
    assert.equal(copied.internal.matrix[0]![0], '=A1 + $A$1');

    // Paste into B2 -> A1 shifts to A2 while $A$1 stays pinned!
    const plan = buildPastePlan({
      snapshot: snap,
      visibleRowIndices: visible,
      targetVisibleRow: 1,
      targetCol: 1,
      text: copied.tsv,
      internal: copied.internal,
    });
    assert.equal(plan.ok, true);
    if (plan.ok) {
      assert.equal(plan.updates[k(1, 1)], `=#{${snap.rows[1]!}:${snap.cols[0]!}} + #{!${snap.rows[0]!}:!${snap.cols[0]!}}`);
    }
  });

  it('parses external numeric TSV paste into typed raw numbers', () => {
    const snap = createEmptySnapshot(4, 3);
    const visible = [0, 1, 2, 3];
    const plan = buildPastePlan({
      snapshot: snap,
      visibleRowIndices: visible,
      targetVisibleRow: 0,
      targetCol: 0,
      text: '$1,200.50\t25%\nhello\tTRUE',
    });
    assert.equal(plan.ok, true);
    if (plan.ok) {
      assert.equal(plan.updates[cellKey(snap.rows[0]!, snap.cols[0]!)], 1200.5);
      assert.equal(plan.updates[cellKey(snap.rows[0]!, snap.cols[1]!)], 0.25);
      assert.equal(plan.updates[cellKey(snap.rows[1]!, snap.cols[0]!)], 'hello');
      assert.equal(plan.updates[cellKey(snap.rows[1]!, snap.cols[1]!)], true);
    }
  });

  it('shifts internal formulas using actual per-row source indices under sorted/filtered views', () => {
    const snap = createEmptySnapshot(6, 3);
    const k = (r: number, c: number) => cellKey(snap.rows[r]!, snap.cols[c]!);
    snap.cells[k(0, 0)] = 10;
    snap.cells[k(0, 1)] = a1ToCanonical('=A1*2', snap.rows, snap.cols);
    snap.cells[k(4, 0)] = 50;
    snap.cells[k(4, 1)] = a1ToCanonical('=A5*2', snap.rows, snap.cols);
    const computed = evaluateSheet(snap);
    // Filtered view exposes non-contiguous source rows [0, 4, 2, 3]
    const visible = [0, 4, 2, 3];

    const copied = serializeSelectionForClipboard(
      snap,
      computed,
      { anchorRow: 0, anchorCol: 1, focusRow: 1, focusCol: 1 },
      visible,
    );
    assert.deepEqual(copied.internal.sourceRowIndices, [0, 4]);

    // Paste into visible rows 2..3 (source rows 2 and 3):
    // Row 0 (=A1*2) shifted by (2 - 0 = +2) -> =A3*2;
    // Row 4 (=A5*2) shifted by (3 - 4 = -1) -> =A4*2!
    const plan = buildPastePlan({
      snapshot: snap,
      visibleRowIndices: visible,
      targetVisibleRow: 2,
      targetCol: 2,
      text: copied.tsv,
      internal: copied.internal,
    });
    assert.equal(plan.ok, true);
    if (plan.ok) {
      assert.equal(plan.updates[k(2, 2)], `=#{${snap.rows[2]!}:${snap.cols[1]!}}*2`);
      assert.equal(plan.updates[k(3, 2)], `=#{${snap.rows[3]!}:${snap.cols[1]!}}*2`);
    }
  });

  it('refuses overlong cell text and overlong formulas without silent truncation, and preserves escaped literals', () => {
    const snap = createEmptySnapshot(4, 3);
    const visible = [0, 1, 2, 3];

    // Cell text > 4,096 chars rejected fail-closed
    const overCell = buildPastePlan({
      snapshot: snap,
      visibleRowIndices: visible,
      targetVisibleRow: 0,
      targetCol: 0,
      text: 'x'.repeat(4100),
    });
    assert.equal(overCell.ok, false);
    if (!overCell.ok) assert.equal(overCell.reason, 'CELL_TOO_LONG');

    // Formula > 2,048 chars rejected fail-closed
    const overFormula = buildPastePlan({
      snapshot: snap,
      visibleRowIndices: visible,
      targetVisibleRow: 0,
      targetCol: 0,
      text: `="${'a'.repeat(2050)}"`,
    });
    assert.equal(overFormula.ok, false);
    if (!overFormula.ok) assert.equal(overFormula.reason, 'FORMULA_TOO_LONG');

    // Internal escaped literal & leading-zero string preserved verbatim on internal paste
    snap.cells[cellKey(snap.rows[0]!, snap.cols[0]!)] = "'=SUM(A1)";
    snap.cells[cellKey(snap.rows[0]!, snap.cols[1]!)] = '00123';
    const copied = serializeSelectionForClipboard(
      snap,
      evaluateSheet(snap),
      { anchorRow: 0, anchorCol: 0, focusRow: 0, focusCol: 1 },
      visible,
    );
    const pasted = buildPastePlan({
      snapshot: snap,
      visibleRowIndices: visible,
      targetVisibleRow: 1,
      targetCol: 0,
      text: copied.tsv,
      internal: copied.internal,
    });
    assert.equal(pasted.ok, true);
    if (pasted.ok) {
      assert.equal(pasted.updates[cellKey(snap.rows[1]!, snap.cols[0]!)], "'=SUM(A1)");
      assert.equal(pasted.updates[cellKey(snap.rows[1]!, snap.cols[1]!)], '00123');
    }
  });
});

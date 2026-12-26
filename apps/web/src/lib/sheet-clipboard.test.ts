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

  const plan = (rows: number, cols: number, targetVisibleRow: number, targetCol: number, text: string, more = {}) => {
    const snapshot = createEmptySnapshot(rows, cols);
    return { snapshot, plan: buildPastePlan({ snapshot, visibleRowIndices: snapshot.rows.map((_, i) => i), targetVisibleRow, targetCol, text, ...more }) };
  };

  it('adds the rows and columns a paste needs past the last ones, and writes every cell', () => {
    const { snapshot, plan: result } = plan(3, 2, 2, 1, 'a\tb\tc\nd\te\t=A4');
    assert.ok(result.ok);
    assert.deepEqual([result.grow.rows.length, result.grow.cols.length], [1, 2]);
    assert.ok(result.grow.rows.every((id) => !snapshot.rows.includes(id)));
    const rows = [...snapshot.rows, ...result.grow.rows];
    const cols = [...snapshot.cols, ...result.grow.cols];
    assert.deepEqual(result.updates, {
      [cellKey(rows[2]!, cols[1]!)]: 'a', [cellKey(rows[2]!, cols[2]!)]: 'b', [cellKey(rows[2]!, cols[3]!)]: 'c',
      [cellKey(rows[3]!, cols[1]!)]: 'd', [cellKey(rows[3]!, cols[2]!)]: 'e',
      [cellKey(rows[3]!, cols[3]!)]: a1ToCanonical('=A4', rows, cols),
    });
    assert.deepEqual([result.endVisibleRow, result.endCol], [3, 3]);
  });

  it('adds nothing for blank cells past the last row or column', () => {
    const { plan: result } = plan(3, 2, 2, 1, 'a\t\t\n\t\t\n');
    assert.ok(result.ok);
    assert.deepEqual(result.grow, { rows: [], cols: [] });
    assert.equal(Object.keys(result.updates).length, 1);
  });

  it('grows up to the size limits, and past them says how much does not fit', () => {
    const column = (count: number) => Array.from({ length: count }, () => 'x').join('\n');
    const full = plan(4998, 1, 4997, 0, column(3)).plan;
    assert.ok(full.ok);
    assert.equal(full.grow.rows.length, 2);

    const rows = plan(4998, 1, 4997, 0, column(4)).plan;
    assert.ok(!rows.ok);
    assert.equal(rows.message, 'Nothing was pasted: 1 row does not fit. A sheet has at most 5,000 rows. Copy fewer cells, or paste higher up.');

    const both = plan(4998, 49, 4999 - 2, 48, `a\tb\tc\n${column(5)}`).plan;
    assert.ok(!both.ok);
    assert.equal(both.message, 'Nothing was pasted: 3 rows and 1 column do not fit. A sheet has at most 5,000 rows and 50 columns. Copy fewer cells, or paste higher up or further left.');
  });

  it('adds no rows below a filtered or sorted view, but does add columns', () => {
    const rows = plan(5, 2, 1, 0, 'a\nb\nc', { visibleRowIndices: [0, 3, 4], filteredOrSorted: true }).plan;
    assert.ok(!rows.ok);
    assert.equal(rows.message, 'Nothing was pasted: 1 row does not fit below the rows shown. Reset the view to see every row in its own order, then paste again.');
    const cols = plan(5, 2, 1, 1, 'a\tb', { visibleRowIndices: [0, 3, 4], filteredOrSorted: true }).plan;
    assert.ok(cols.ok);
    assert.deepEqual([cols.grow.rows.length, cols.grow.cols.length], [0, 1]);
    const both = plan(5, 50, 1, 49, 'a\tb\nc\nd', { visibleRowIndices: [0, 3], filteredOrSorted: true }).plan;
    assert.ok(!both.ok);
    assert.equal(both.message, 'Nothing was pasted: 2 rows do not fit below the rows shown, and 1 column does not fit. Reset the view to see every row in its own order, then paste again. A sheet has at most 50 columns. Copy fewer cells, or paste further left.');
  });

  it('pastes text and copied cells without U+0000', () => {
    const snap = createEmptySnapshot(3, 3);
    const paste = (text: string, internal: Parameters<typeof buildPastePlan>[0]['internal'] = null) => {
      const plan = buildPastePlan({ snapshot: snap, visibleRowIndices: [0, 1, 2], targetVisibleRow: 0, targetCol: 0, text, internal });
      assert.ok(plan.ok);
      return Object.values(plan.updates);
    };
    assert.deepEqual(paste('North\0wind\t4\x002\t\0'), ['Northwind', 42, null]);
    assert.deepEqual(paste('', { v: 1, originRow: 0, originCol: 0, sourceRowIndices: [0], matrix: [['a\0b', 7]] }), ['ab', 7]);
  });
});

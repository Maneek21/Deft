import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  cellKey,
  createEmptySnapshot,
  createSheetCommentAnchor,
  csvToSheetSnapshot,
  diffSheetSnapshots,
  evaluateSheet,
  neutralizeCsvCell,
  resolveSheetCommentAnchor,
  sheetToCsv,
  sheetToSearchText,
} from '../src/index.js';

describe('SheetCommentAnchor resolution', () => {
  const rows = ['r1', 'r2', 'r3', 'r4', 'r5'];
  const cols = ['c1', 'c2', 'c3'];

  it('tracks inserts, partial deletes (shrink), total delete (orphan), and restore (re-anchor)', () => {
    const anchor = createSheetCommentAnchor(rows, cols, { startRow: 1, endRow: 3, startCol: 1, endCol: 2 });
    assert.ok(anchor);
    assert.equal(anchor.label, 'B2:C4');

    // Insert row above -> shifts to B3:C5
    const afterInsertAbove = resolveSheetCommentAnchor(anchor, ['r0', ...rows], cols);
    assert.equal(afterInsertAbove.orphaned, false);
    if (!afterInsertAbove.orphaned) assert.equal(afterInsertAbove.label, 'B3:C5');

    // Delete row 2 (r2) from range -> shrinks to surviving r3..r4 -> B2:C3
    const afterDeleteOne = resolveSheetCommentAnchor(anchor, ['r1', 'r3', 'r4', 'r5'], cols);
    assert.equal(afterDeleteOne.orphaned, false);
    if (!afterDeleteOne.orphaned) {
      assert.deepEqual(afterDeleteOne.survivingRowIds, ['r3', 'r4']);
      assert.equal(afterDeleteOne.label, 'B2:C3');
    }

    // Delete all rows of range -> orphaned
    const afterDeleteAll = resolveSheetCommentAnchor(anchor, ['r1', 'r5'], cols);
    assert.equal(afterDeleteAll.orphaned, true);
    assert.equal(afterDeleteAll.label, 'B2:C4');

    // Restore rows -> re-anchors cleanly
    const afterRestore = resolveSheetCommentAnchor(anchor, rows, cols);
    assert.equal(afterRestore.orphaned, false);
    if (!afterRestore.orphaned) assert.equal(afterRestore.label, 'B2:C4');
  });
});

describe('diffSheetSnapshots & sheetToSearchText', () => {
  it('computes structured row, column, and cell diffs with truncation cap', () => {
    const a = createEmptySnapshot(3, 2);
    const b = structuredClone(a);
    const k00 = cellKey(a.rows[0]!, a.cols[0]!);
    const k10 = cellKey(a.rows[1]!, a.cols[0]!);
    a.cells[k00] = 10;
    b.cells[k00] = 20;
    b.cells[k10] = 'Added';
    b.colMeta[b.cols[0]!] = { ...b.colMeta[b.cols[0]!]!, name: 'Amount' };

    const diff = diffSheetSnapshots(a, b);
    assert.equal(diff.columnChanges.length, 1);
    assert.equal(diff.totalCellChanges, 2);
    assert.equal(diff.truncated, false);
    const changed = diff.cellChanges.find((c) => c.cellKey === k00);
    assert.equal(changed?.beforeRaw, 10);
    assert.equal(changed?.afterRaw, 20);
  });

  it('indexes headers and evaluated display values while omitting errors, formula syntax, and booleans', () => {
    const snap = createEmptySnapshot(3, 2);
    snap.colMeta[snap.cols[0]!] = { name: 'Budget', type: 'number', width: 120 };
    snap.colMeta[snap.cols[1]!] = { name: 'Approved', type: 'checkbox', width: 80 };
    snap.cells[cellKey(snap.rows[0]!, snap.cols[0]!)] = 100;
    snap.cells[cellKey(snap.rows[1]!, snap.cols[0]!)] = `=#{${snap.rows[0]!}:${snap.cols[0]!}}*5`;
    snap.cells[cellKey(snap.rows[2]!, snap.cols[0]!)] = '=1/0';
    snap.cells[cellKey(snap.rows[0]!, snap.cols[1]!)] = true;
    const comp = evaluateSheet(snap);
    const text = sheetToSearchText(snap, comp);
    assert.ok(text.includes('Budget'));
    assert.ok(text.includes('500'));
    assert.ok(!text.includes('#DIV/0!'));
    assert.ok(!text.includes('=#{'));
    assert.ok(!text.includes('TRUE'));
  });
});

describe('CSV import/export & CWE-1236 formula-injection protection', () => {
  it('neutralizes all CWE-1236 payloads on export while keeping clean negative numbers', () => {
    assert.equal(neutralizeCsvCell('=HYPERLINK("http://evil")'), '\'=HYPERLINK("http://evil")');
    assert.equal(neutralizeCsvCell('+cmd|/C calc!A0'), '\'+cmd|/C calc!A0');
    assert.equal(neutralizeCsvCell('-2+3+cmd|/C calc!A0'), '\'-2+3+cmd|/C calc!A0');
    assert.equal(neutralizeCsvCell('@SUM(1+1)'), '\'@SUM(1+1)');
    assert.equal(neutralizeCsvCell('  =1+1'), '\'  =1+1');
    assert.equal(neutralizeCsvCell('\t=1+1'), '\'\t=1+1');
    assert.equal(neutralizeCsvCell('Normal text'), 'Normal text');

    const snap = csvToSheetSnapshot('Item,Amount,Formula\r\nWidget,-42.50,=HYPERLINK("http://x")\r\n', {
      hasHeader: true,
      importFormulas: false,
    });
    const comp = evaluateSheet(snap);
    const csv = sheetToCsv(snap, comp);
    assert.ok(csv.includes('-42.5'));
    // Untrusted formula imported as literal string and still safely neutralized on export
    assert.ok(csv.includes("'=HYPERLINK"));
  });
});

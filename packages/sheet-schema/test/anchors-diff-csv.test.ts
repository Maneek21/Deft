import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildSheetCommentAnchorFromCorners,
  cellKey,
  createEmptySnapshot,
  createSheetCommentAnchor,
  CsvLimitError,
  csvToSheetSnapshot,
  diffSheetSnapshots,
  evaluateSheet,
  MAX_ANCHOR_ROW_IDS,
  neutralizeCsvCell,
  parseCsvMatrix,
  resolveSheetCommentAnchor,
  sameSheetSnapshots,
  SHEET_LIMITS,
  sheetToCsv,
  sheetToSearchText,
  snapshotToYDoc,
  validateSheetYDoc,
  yDocToSnapshot,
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

    // Pure member-set semantics: inserting a row INSIDE the range does NOT add it to survivingRowIds
    const afterInsertInside = resolveSheetCommentAnchor(anchor, ['r1', 'r2', 'rNEW', 'r3', 'r4', 'r5'], cols);
    assert.equal(afterInsertInside.orphaned, false);
    if (!afterInsertInside.orphaned) {
      assert.deepEqual(afterInsertInside.survivingRowIds, ['r2', 'r3', 'r4']);
      assert.equal(afterInsertInside.survivingRowIds.includes('rNEW'), false);
      assert.equal(afterInsertInside.badgeRow, 1);
      assert.equal(afterInsertInside.badgeCol, 1);
    }

    // Permanent sort keeps comment pinned to its exact member rows
    const afterSort = resolveSheetCommentAnchor(anchor, ['r5', 'r3', 'r1', 'r2', 'r4'], cols);
    assert.equal(afterSort.orphaned, false);
    if (!afterSort.orphaned) {
      assert.deepEqual(afterSort.survivingRowIds, ['r3', 'r2', 'r4']);
      assert.deepEqual(afterSort.survivingRowIndices, [1, 3, 4]);
      assert.equal(afterSort.badgeRow, 1);
    }
  });

  it('derives server-side member sets from corners and refuses >500 rows with COMMENT_RANGE_TOO_LARGE', () => {
    const bigRows = Array.from({ length: MAX_ANCHOR_ROW_IDS + 2 }, (_, i) => `r${i + 1}`);
    const bigCols = ['c1', 'c2'];

    const missing = buildSheetCommentAnchorFromCorners(bigRows, bigCols, {
      startRowId: 'rNOPE', endRowId: 'r2', startColId: 'c1', endColId: 'c1',
    });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.code, 'CELL_NOT_FOUND');

    const atCap = buildSheetCommentAnchorFromCorners(bigRows, bigCols, {
      startRowId: bigRows[0]!, endRowId: bigRows[MAX_ANCHOR_ROW_IDS - 1]!, startColId: 'c1', endColId: 'c2',
    });
    assert.equal(atCap.ok, true);
    if (atCap.ok) {
      assert.equal(atCap.anchor.rowIds.length, MAX_ANCHOR_ROW_IDS);
      assert.equal(atCap.blockId, 'r1:c1');
    }

    const overCap = buildSheetCommentAnchorFromCorners(bigRows, bigCols, {
      startRowId: bigRows[0]!, endRowId: bigRows[MAX_ANCHOR_ROW_IDS]!, startColId: 'c1', endColId: 'c2',
    });
    assert.equal(overCap.ok, false);
    if (!overCap.ok) assert.equal(overCap.code, 'COMMENT_RANGE_TOO_LARGE');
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

    // filterCellKey applies BEFORE maxChanges cap (needed for agents_only=1)
    const filtered = diffSheetSnapshots(a, b, { maxChanges: 1, filterCellKey: (k) => k === k10 });
    assert.equal(filtered.totalCellChanges, 1);
    assert.equal(filtered.truncated, false);
    assert.equal(filtered.cellChanges[0]?.cellKey, k10);
  });

  it('sameSheetSnapshots detects row reorders, column reorders, and sheet-meta changes', () => {
    const base = createEmptySnapshot(3, 2);
    assert.equal(sameSheetSnapshots(base, structuredClone(base)), true);

    const reorderedRows = structuredClone(base);
    reorderedRows.rows = [base.rows[1]!, base.rows[0]!, base.rows[2]!];
    assert.equal(sameSheetSnapshots(base, reorderedRows), false);

    const reorderedCols = structuredClone(base);
    reorderedCols.cols = [base.cols[1]!, base.cols[0]!];
    assert.equal(sameSheetSnapshots(base, reorderedCols), false);

    const changedMeta = structuredClone(base);
    changedMeta.meta.frozenRows = base.meta.frozenRows === 1 ? 0 : 1;
    assert.equal(sameSheetSnapshots(base, changedMeta), false);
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
  it('round-trips headerless data without generated letters or trailing empty columns', () => {
    const data = 'Tea,,2\r\nCoffee,,0\r\n';
    const snap = csvToSheetSnapshot('Tea,,2,,\r\nCoffee,,0,,\r\n', { hasHeader: false });
    const computed = evaluateSheet(snap);
    assert.equal(sheetToCsv(snap, computed), data);
    assert.equal(sheetToCsv(snap, computed, { includeHeaders: true }), 'A,B,C\r\n' + data);
    const blank = createEmptySnapshot(2, 3);
    assert.equal(sheetToCsv(blank, evaluateSheet(blank)), '');
  });

  it('keeps named empty columns and real letter headers through sheet storage', () => {
    for (const csv of ['Item,Notes\r\nTea,\r\n', 'A,B\r\nTea,\r\n']) {
      const doc = snapshotToYDoc(csvToSheetSnapshot(csv));
      validateSheetYDoc(doc);
      const snap = yDocToSnapshot(doc);
      doc.destroy();
      const computed = evaluateSheet(snap);
      assert.equal(sheetToCsv(snap, computed), csv);
      assert.equal(sheetToCsv(snap, computed, { includeHeaders: false }), 'Tea,\r\n');
    }
  });

  it('neutralizes all CWE-1236 payloads on export while keeping clean negative numbers', () => {
    assert.equal(neutralizeCsvCell('=HYPERLINK("http://evil")'), '\'=HYPERLINK("http://evil")');
    assert.equal(neutralizeCsvCell('+cmd|/C calc!A0'), '\'+cmd|/C calc!A0');
    assert.equal(neutralizeCsvCell('-2+3+cmd|/C calc!A0'), '\'-2+3+cmd|/C calc!A0');
    assert.equal(neutralizeCsvCell('@SUM(1+1)'), '\'@SUM(1+1)');
    assert.equal(neutralizeCsvCell('  =1+1'), '\'  =1+1');
    assert.equal(neutralizeCsvCell('\t=1+1'), '\'\t=1+1');
    assert.equal(neutralizeCsvCell('Normal text'), 'Normal text');

    const snap = csvToSheetSnapshot('Item,Amount,Formula\r\nWidget,-42.50,"=HYPERLINK(""http://x"")"\r\n', {
      hasHeader: true,
      importFormulas: false,
    });
    const comp = evaluateSheet(snap);
    const csv = sheetToCsv(snap, comp);
    assert.ok(csv.includes('-42.5'));
    // Untrusted formula imported as literal string and still safely neutralized on export
    assert.ok(csv.includes("'=HYPERLINK"));

    // Leading apostrophe literal preserves its apostrophe when imported & evaluated
    const literalSnap = csvToSheetSnapshot("Note\r\n'leading\r\n", { hasHeader: true, importFormulas: false });
    const k0 = cellKey(literalSnap.rows[0]!, literalSnap.cols[0]!);
    assert.equal(literalSnap.cells[k0], "''leading");
    assert.equal(evaluateSheet(literalSnap).values[k0]?.d, "'leading");

    // Negative INR currency formats safely as canonical finite number (-500) on export
    const inrSnap = createEmptySnapshot(1, 1);
    inrSnap.colMeta[inrSnap.cols[0]!] = { name: 'INR', type: 'currency', width: 120, format: { currency: 'INR', decimals: 2 } };
    inrSnap.cells[cellKey(inrSnap.rows[0]!, inrSnap.cols[0]!)] = -500;
    const inrCsv = sheetToCsv(inrSnap, evaluateSheet(inrSnap));
    assert.ok(inrCsv.includes('-500'));
    assert.ok(!inrCsv.includes('-₹'));

    // Oversized CSV header fails closed with SHEET_LIMIT_EXCEEDED (no silent truncation)
    const longHdr = 'H'.repeat(SHEET_LIMITS.maxLabelChars + 1);
    assert.throws(
      () => csvToSheetSnapshot(`${longHdr}\r\n1\r\n`, { hasHeader: true }),
      (err: unknown) => err instanceof CsvLimitError && err.code === 'SHEET_LIMIT_EXCEEDED',
    );

    // Valid empty quoted final record is preserved; malformed quotes are rejected fail-closed
    assert.deepEqual(parseCsvMatrix('a\r\n""'), [['a'], ['']]);
    assert.deepEqual(parseCsvMatrix('""'), [['']]);
    assert.throws(
      () => parseCsvMatrix('"unterminated'),
      (err: unknown) => err instanceof CsvLimitError && err.code === 'INVALID_CSV',
    );
    assert.throws(
      () => parseCsvMatrix('"abc"trailing'),
      (err: unknown) => err instanceof CsvLimitError && err.code === 'INVALID_CSV',
    );
    assert.throws(
      () => parseCsvMatrix('a"b'),
      (err: unknown) => err instanceof CsvLimitError && err.code === 'INVALID_CSV',
    );
  });
});

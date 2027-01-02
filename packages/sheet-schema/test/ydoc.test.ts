import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as Y from 'yjs';
import {
  applySheetSnapshotToYDoc,
  cellKey,
  colIndexToLetter,
  countPopulatedCellsInYDoc,
  createEmptySheetSnapshot,
  escapeLiteralCell,
  formatA1Range,
  formatA1Ref,
  isEscapedLiteralRaw,
  isFormulaRaw,
  letterToColIndex,
  newColId,
  newRowId,
  parseA1Range,
  parseA1Ref,
  parseCellKey,
  readValidatedSheet,
  removeNullCharacters,
  SHEET_CELLS_KEY,
  SHEET_DELETED_ROWS_KEY,
  SHEET_LIMITS,
  SHEET_ROWS_KEY,
  sheetToYDoc,
  SheetValidationError,
  SPREADSHEET_SHELL_CONTENT,
  unescapeLiteralCell,
  validateSheetSnapshot,
  validateSheetYDoc,
  yDocToSheet,
} from '../src/index.js';

test('A1 column letters and cell/range conversions cover boundaries accurately', () => {
  assert.equal(colIndexToLetter(0), 'A');
  assert.equal(colIndexToLetter(25), 'Z');
  assert.equal(colIndexToLetter(26), 'AA');
  assert.equal(colIndexToLetter(49), 'AX');
  assert.equal(letterToColIndex('A'), 0);
  assert.equal(letterToColIndex('z'), 25);
  assert.equal(letterToColIndex('AA'), 26);
  assert.equal(letterToColIndex('AX'), 49);
  assert.equal(letterToColIndex(''), -1);
  assert.equal(letterToColIndex('1A'), -1);

  assert.deepEqual(parseA1Ref('B5'), { rowIndex: 4, colIndex: 1, absRow: false, absCol: false });
  assert.deepEqual(parseA1Ref('$AX$5000'), { rowIndex: 4999, colIndex: 49, absRow: true, absCol: true });
  assert.equal(parseA1Ref('AY1'), null); // col 51 > 50
  assert.equal(parseA1Ref('A5001'), null); // row 5001 > 5000
  assert.equal(parseA1Ref('A0'), null);

  assert.equal(formatA1Ref(0, 0), 'A1');
  assert.equal(formatA1Ref(4, 1, true, false), 'B$5');
  assert.deepEqual(parseA1Range('D10:B5'), { startRow: 4, startCol: 1, endRow: 9, endCol: 3 });
  assert.equal(formatA1Range(4, 1, 9, 3), 'B5:D10');
  assert.equal(formatA1Range(4, 1, 4, 1), 'B5');
});

test('stable row/col IDs and cell keys validate cleanly', () => {
  const seen = new Set<string>();
  const r = newRowId(seen);
  const c = newColId(seen);
  assert.match(r, /^r[0-9A-Za-z]{7}$/);
  assert.match(c, /^c[0-9A-Za-z]{7}$/);
  const k = cellKey(r, c);
  assert.deepEqual(parseCellKey(k), { rowId: r, colId: c });
  assert.equal(parseCellKey('bad'), null);
});

test('SheetSnapshotV1 round-trips through Y.Doc preserving sparse primitives and column formats', () => {
  const snap = createEmptySheetSnapshot(5, 3);
  const r0 = snap.rows[0]!;
  const r1 = snap.rows[1]!;
  const c0 = snap.cols[0]!;
  const c1 = snap.cols[1]!;
  const c2 = snap.cols[2]!;

  snap.colMeta[c0] = { name: 'Item', type: 'text', width: 180 };
  snap.colMeta[c1] = { name: 'Amount', type: 'currency', width: 140, format: { currency: 'USD', decimals: 2, thousands: true } };
  snap.colMeta[c2] = { name: 'Status', type: 'select', width: 130, options: [{ id: 'ok', label: 'Approved', color: '#059669' }] };

  snap.cells[cellKey(r0, c0)] = 'Widget';
  snap.cells[cellKey(r0, c1)] = 42.5;
  snap.cells[cellKey(r0, c2)] = 'ok';
  snap.cells[cellKey(r1, c1)] = true;

  const doc = sheetToYDoc(snap);
  try {
    assert.equal(countPopulatedCellsInYDoc(doc), 4);
    const roundTripped = yDocToSheet(doc);
    assert.deepEqual(roundTripped, snap);

    // Deleting a cell removes it sparsely
    doc.getMap(SHEET_CELLS_KEY).set(cellKey(r1, c1), '');
    assert.equal(countPopulatedCellsInYDoc(doc), 3);
    const afterEmpty = yDocToSheet(doc);
    assert.equal(Object.hasOwn(afterEmpty.cells, cellKey(r1, c1)), false);

    // Atomic replacement (version restore) overwrites prior cells cleanly
    const replacement = createEmptySheetSnapshot(2, 2);
    replacement.cells[cellKey(replacement.rows[0]!, replacement.cols[0]!)] = 'Restored';
    applySheetSnapshotToYDoc(doc, replacement);
    assert.deepEqual(yDocToSheet(doc), replacement);
  } finally {
    doc.destroy();
  }
});

test('validateSheetSnapshot enforces v1 row, column, cell count, and length caps', () => {
  assert.throws(() => createEmptySheetSnapshot(SHEET_LIMITS.maxRows + 1, 1), (err: unknown) => {
    return err instanceof SheetValidationError && err.code === 'ROW_LIMIT_EXCEEDED';
  });
  assert.throws(() => createEmptySheetSnapshot(1, SHEET_LIMITS.maxCols + 1), (err: unknown) => {
    return err instanceof SheetValidationError && err.code === 'COL_LIMIT_EXCEEDED';
  });

  const small = createEmptySheetSnapshot(2, 2);
  const k = cellKey(small.rows[0]!, small.cols[0]!);
  small.cells[k] = 'x'.repeat(SHEET_LIMITS.maxCellChars + 1);
  assert.throws(() => validateSheetSnapshot(small), (err: unknown) => {
    return err instanceof SheetValidationError && err.code === 'CELL_TOO_LONG';
  });

  small.cells[k] = '=' + '1+'.repeat(SHEET_LIMITS.maxFormulaChars);
  assert.throws(() => validateSheetSnapshot(small), (err: unknown) => {
    return err instanceof SheetValidationError && err.code === 'FORMULA_TOO_LONG';
  });

  // Populated cell cap (40,001 cells refused)
  const big = createEmptySheetSnapshot(1000, 50);
  let count = 0;
  for (const r of big.rows) {
    for (const c of big.cols) {
      if (count > SHEET_LIMITS.maxPopulatedCells) break;
      big.cells[cellKey(r, c)] = count;
      count += 1;
    }
    if (count > SHEET_LIMITS.maxPopulatedCells) break;
  }
  assert.throws(() => validateSheetSnapshot(big), (err: unknown) => {
    return err instanceof SheetValidationError && err.code === 'CELL_LIMIT_EXCEEDED';
  });
});

test('SPREADSHEET_SHELL_CONTENT sentinel is frozen and distinct from TipTap doc', () => {
  assert.equal(Object.isFrozen(SPREADSHEET_SHELL_CONTENT), true);
  assert.equal(SPREADSHEET_SHELL_CONTENT.type, 'spreadsheet_shell');
  assert.notEqual((SPREADSHEET_SHELL_CONTENT as { type: string }).type, 'doc');
});

test('validateSheetYDoc rejects disallowed root keys and honors deletion tombstones across concurrent sort & restore', () => {
  const snap = createEmptySheetSnapshot(3, 2);
  const doc = sheetToYDoc(snap);
  try {
    assert.deepEqual(validateSheetYDoc(doc), { populatedCells: 0 });

    // Tombstoning row 1 excludes it even if a concurrent sort re-inserts it in sheet_rows
    const r1 = snap.rows[1]!;
    doc.transact(() => {
      doc.getMap<boolean>(SHEET_DELETED_ROWS_KEY).set(r1, true);
      doc.getArray<string>(SHEET_ROWS_KEY).push([r1]);
    });
    const afterTombstone = yDocToSheet(doc);
    assert.equal(afterTombstone.rows.includes(r1), false);
    assert.equal(afterTombstone.rows.length, 2);

    // Version restore clears the tombstone and brings r1 back
    applySheetSnapshotToYDoc(doc, snap);
    const afterRestore = yDocToSheet(doc);
    assert.equal(afterRestore.rows.includes(r1), true);
    assert.equal(afterRestore.rows.length, 3);

    // Rogue root shared type is refused pre-apply
    doc.getMap('rogue_root').set('x', 1);
    assert.throws(() => validateSheetYDoc(doc), (err: unknown) => {
      return err instanceof SheetValidationError && err.code === 'INVALID_SHEET';
    });
  } finally {
    doc.destroy();
  }
});

test('reversible leading-apostrophe literal escaping distinguishes formulas from literal strings', () => {
  assert.equal(isFormulaRaw('=SUM(A1:A5)'), true);
  assert.equal(isFormulaRaw("'=SUM(A1:A5)"), false);
  assert.equal(isEscapedLiteralRaw("'=SUM(A1:A5)"), true);
  assert.equal(escapeLiteralCell('=SUM(A1:A5)'), "'=SUM(A1:A5)");
  assert.equal(unescapeLiteralCell(escapeLiteralCell('=SUM(A1:A5)')), '=SUM(A1:A5)');
  assert.equal(escapeLiteralCell("'hello"), "''hello");
  assert.equal(unescapeLiteralCell(escapeLiteralCell("'hello")), "'hello");
  assert.equal(escapeLiteralCell('plain'), 'plain');
  assert.equal(unescapeLiteralCell('plain'), 'plain');
});

test('a validated read reflects each edit and checks values even on deleted rows', () => {
  const sheet = createEmptySheetSnapshot(2, 2);
  const row = sheet.rows[0]!;
  const key = cellKey(row, sheet.cols[0]!);
  const doc = sheetToYDoc(sheet);
  try {
    const cells = doc.getMap(SHEET_CELLS_KEY);
    cells.set(key, 7);
    const first = readValidatedSheet(doc);
    assert.deepEqual(first, yDocToSheet(doc));
    cells.set(key, 8);
    assert.equal(readValidatedSheet(doc).cells[key], 8);
    assert.equal(first.cells[key], 7);
    doc.getMap(SHEET_DELETED_ROWS_KEY).set(row, true);
    assert.equal(readValidatedSheet(doc).cells[key], undefined);
    assert.deepEqual(validateSheetYDoc(doc), { populatedCells: 0 });
    cells.set(key, { invalid: true });
    assert.throws(() => readValidatedSheet(doc), SheetValidationError);
  } finally {
    doc.destroy();
  }
});

test('validateSheetYDoc strictly rejects invalid meta bounds, formatVersion, malformed ColumnMeta, and orphan junk', () => {
  const withDoc = (mutate: (doc: ReturnType<typeof sheetToYDoc>, snap: ReturnType<typeof createEmptySheetSnapshot>) => void) => {
    const snap = createEmptySheetSnapshot(3, 2);
    const doc = sheetToYDoc(snap);
    try {
      mutate(doc, snap);
      assert.throws(() => readValidatedSheet(doc), SheetValidationError);
      assert.throws(() => validateSheetYDoc(doc), (err: unknown) => {
        return err instanceof SheetValidationError && err.code === 'INVALID_SHEET';
      });
    } finally {
      doc.destroy();
    }
  };

  // Unsupported formatVersion
  withDoc((doc) => { doc.getMap('sheet_meta').set('formatVersion', 2); });
  // Missing formatVersion
  withDoc((doc) => { doc.getMap('sheet_meta').delete('formatVersion'); });
  // Out-of-bounds frozenRows / frozenCols
  withDoc((doc) => { doc.getMap('sheet_meta').set('frozenRows', -1); });
  withDoc((doc) => { doc.getMap('sheet_meta').set('frozenRows', 21); });
  withDoc((doc) => { doc.getMap('sheet_meta').set('frozenCols', 11); });
  // Malformed ColumnMeta on live column (width out of range, unknown type, extra keys, options on non-select)
  withDoc((doc, snap) => {
    doc.getMap('sheet_col_meta').set(snap.cols[0]!, { name: 'A', type: 'auto', width: 9999 });
  });
  withDoc((doc, snap) => {
    doc.getMap('sheet_col_meta').set(snap.cols[0]!, { name: 'A', type: 'bogus', width: 120 });
  });
  withDoc((doc, snap) => {
    doc.getMap('sheet_col_meta').set(snap.cols[0]!, { name: 'A', type: 'auto', width: 120, extra: true });
  });
  withDoc((doc, snap) => {
    doc.getMap('sheet_col_meta').set(snap.cols[0]!, { name: 'A', type: 'text', width: 120, options: [{ id: '1', label: 'X' }] });
  });
  // Orphan malformed ColumnMeta on a non-existent valid column ID
  withDoc((doc) => {
    doc.getMap('sheet_col_meta').set('c_orphan12', { name: '', type: 'auto', width: 120 });
  });
  // Orphan non-primitive cell value under a tombstoned/missing row
  withDoc((doc, snap) => {
    doc.getMap('sheet_cells').set(`r_orphan12:${snap.cols[0]!}`, { nested: true });
  });
});

test('column settings, their format and their options are plain objects', () => {
  const settings = (type: string, extra: object = {}) => ({ name: 'A', type, width: 120, ...extra });
  const derived = (own: object) => Object.assign(Object.create({}), own) as object;
  const option = { id: 'a', label: 'A' };
  const isAccepted = (value: unknown): boolean => {
    const snap = createEmptySheetSnapshot(2, 1);
    const doc = sheetToYDoc(snap);
    try {
      doc.getMap('sheet_col_meta').set(snap.cols[0]!, value);
      validateSheetYDoc(doc);
      return true;
    } catch (error) {
      assert.ok(error instanceof SheetValidationError && error.code === 'INVALID_SHEET');
      return false;
    } finally {
      doc.destroy();
    }
  };

  assert.equal(isAccepted(settings('number', { format: { decimals: 2 } })), true);
  assert.equal(isAccepted(settings('select', { options: [option] })), true);
  assert.equal(isAccepted(settings('number', { format: Object.assign(Object.create(null), { decimals: 2 }) })), true);
  assert.equal(isAccepted(derived(settings('number'))), false);
  assert.equal(isAccepted(settings('number', { format: derived({ decimals: 2 }) })), false);
  assert.equal(isAccepted(settings('select', { options: [derived(option)] })), false);

  // A snapshot keeps nothing of settings that aren't plain.
  const snap = createEmptySheetSnapshot(2, 1);
  const col = snap.cols[0]!;
  const kept = (value: unknown) => validateSheetSnapshot({ ...snap, colMeta: { [col]: value } }).colMeta[col];
  assert.deepEqual(kept(derived(settings('number', { name: 'Mine' }))), { name: 'A', type: 'auto', width: SHEET_LIMITS.defaultColWidth });
  assert.deepEqual(kept(settings('number', { format: derived({ decimals: 2 }) })), settings('number'));
  assert.deepEqual(kept(settings('select', { options: [derived(option)] })), settings('select', { options: [] }));
});

test('a sheet refuses U+0000, and a document stored with it is cleaned itself', () => {
  const snapshot = createEmptySheetSnapshot(3, 2);
  const key = cellKey(snapshot.rows[0]!, snapshot.cols[0]!);
  assert.throws(() => validateSheetSnapshot({ ...snapshot, cells: { [key]: 'a\0b' } }), SheetValidationError);
  assert.throws(() => validateSheetSnapshot({ ...snapshot, colMeta: { ...snapshot.colMeta, [snapshot.cols[0]!]: { name: 'a\0b', type: 'auto', width: 120 } } }), SheetValidationError);

  const doc = sheetToYDoc(snapshot);
  const cells = doc.getMap(SHEET_CELLS_KEY);
  cells.set(key, 'a\0b');
  assert.throws(() => validateSheetYDoc(doc), SheetValidationError);
  removeNullCharacters(doc);
  assert.equal(cells.get(key), 'ab');
  assert.equal(yDocToSheet(doc).cells[key], 'ab');
  // Text that only spells the character is left alone, and a clean sheet is not touched.
  cells.set(key, 'a\\u0000b');
  let updates = 0;
  doc.on('update', () => { updates += 1; });
  removeNullCharacters(doc);
  assert.equal(updates, 0);
});

test('a column whose name was only U+0000 gets the letter of its own place', () => {
  const snapshot = createEmptySheetSnapshot(1, 4);
  const doc = sheetToYDoc(snapshot);
  const columns = doc.getMap<{ name: string }>('sheet_col_meta');
  for (const place of [1, 3]) columns.set(snapshot.cols[place]!, { ...snapshot.colMeta[snapshot.cols[place]!]!, name: '\0' });
  removeNullCharacters(doc);
  assert.deepEqual(snapshot.cols.map((id) => columns.get(id)!.name), ['A', 'B', 'C', 'D']);
});

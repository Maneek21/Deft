import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CsvLimitError, csvToSheetSnapshot, parseCsvMatrix } from '../src/index.js';

describe('parseCsvMatrix lines and limits', () => {
  it('says which line each row starts on, over quoted line breaks, blank lines and every line ending', () => {
    const lines: number[] = [];
    const rows = parseCsvMatrix('a,b\r\n"one\r\ntwo\nthree",x\r\n\r\nlast,y\rend,"z"', { lines });
    assert.deepEqual(rows, [['a', 'b'], ['one\r\ntwo\nthree', 'x'], [''], ['last', 'y'], ['end', 'z']]);
    assert.deepEqual(lines, [1, 2, 5, 6, 7]);
  });

  it('keeps the spreadsheet limits unless others are given', () => {
    const long = 'x'.repeat(5_000);
    assert.throws(() => parseCsvMatrix(long), CsvLimitError);
    const limits = { maxBytes: 6_000, maxRows: 2, maxCols: 3, maxCellChars: 5_500 };
    assert.deepEqual(parseCsvMatrix(long, { limits }), [[long]]);
    assert.throws(() => parseCsvMatrix('x'.repeat(6_001), { limits }), (error: CsvLimitError) => error.code === 'PAYLOAD_TOO_LARGE');
    assert.throws(() => parseCsvMatrix('1,2,3,4', { limits }), /3 columns/);
    assert.throws(() => parseCsvMatrix('1\n2\n3\n4', { limits }), /2 rows/);
  });

  it('reads a file with U+0000 in it as a sheet without the character', () => {
    const sheet = csvToSheetSnapshot('Na\0me,Total\nNorth\0wind,4\x002\n');
    assert.deepEqual(sheet.cols.map((id) => sheet.colMeta[id]!.name), ['Name', 'Total']);
    assert.deepEqual(Object.values(sheet.cells), ['Northwind', 42]);
  });

  it('fixes row 1 only when the first line stays in the sheet', () => {
    const csv = 'Service\nBeacon\nUptimeKite\n';
    assert.equal(csvToSheetSnapshot(csv).meta.frozenRows, 0);
    assert.equal(csvToSheetSnapshot(csv, { hasHeader: false }).meta.frozenRows, 1);
  });
});

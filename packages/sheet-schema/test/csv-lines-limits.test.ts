import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CsvLimitError, csvToSheetSnapshot, detectCsvDelimiter, parseCsvMatrix } from '../src/index.js';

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

  it('finds the separator in the first lines', () => {
    for (const [text, separator] of [
      ['Name;City\nAnna;Köln\n', ';'],
      ['Name\tCity\nAnna\tKöln, Süd\n', '\t'],
      ['Name,Notes\nAnna,red;blue\nBen,none\n', ','],
      // Decimal commas, with and without a heading.
      ['Item;Price\nCoffee;2,50\nTea;3,00\n', ';'],
      ['Coffee;2,50\nTea;3,00\n', ';'],
      ['1,2\n3,4\n', ','],
      // Quoted text does not count, over lines too.
      ['"Smith; John; Jr",1\n"a\n;b",2\n', ','],
      ['"Smith, John";1\r\n"Doe, Jane";2\r\n', ';'],
      // Lines of different lengths: the first line decides.
      ['a;b;c\n1;2\n3;4;5;6\n', ';'],
      ['\uFEFFName;City\n', ';'],
      ['one column\nonly\n', ','],
      ['', ','],
    ] as const) assert.equal(detectCsvDelimiter(text), separator, JSON.stringify(text));
  });

  it('reads a file with semicolons into its columns, with its decimal commas', () => {
    const values = (csv: string, delimiter?: ',' | ';') => {
      const sheet = csvToSheetSnapshot(csv, { delimiter });
      return sheet.rows.map((r) => sheet.cols.map((c) => sheet.cells[`${r}:${c}`] ?? null));
    };
    assert.deepEqual(values('Item;Price;Year\nCoffee;2,50;2026\nMachine;-1.250,00;2025\nTea, green;€3,5;\n'), [
      ['Coffee', 2.5, 2026], ['Machine', -1250, 2025], ['Tea, green', 3.5, null],
    ]);
    assert.deepEqual(values('Item;Price\nCar;1,234,567\nBike;1,234\n'), [['Car', 1234567], ['Bike', 1234]]);
    assert.deepEqual(values('Item;Price\nTea;1.5\n'), [['Tea', 1.5]]);
    assert.deepEqual(values('Item,Price\nCar,"1,234"\n'), [['Car', 1234]]);
    // A separator that was asked for is the one used.
    assert.deepEqual(values('a;b\n1;2\n', ','), [['1;2']]);
  });
});

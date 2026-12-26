import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CsvLimitError, csvToSheetSnapshot, detectCsvDelimiter, parseCsvMatrix, SHEET_LIMITS } from '../src/index.js';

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

  it('fixes no row, whether or not the first line stays in the sheet', () => {
    const csv = 'Service\nBeacon\nHarbor\n';
    assert.equal(csvToSheetSnapshot(csv).meta.frozenRows, 0);
    assert.equal(csvToSheetSnapshot(csv, { hasHeader: false }).meta.frozenRows, 0);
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
      ['10,00;2,50\n20,00;5,00', ';'],
      ['10,00;2,50;1,5\n20,00;5,00;7\n', ';'],
      ['10,00\t2,50\n20,00\t5,00\n', '\t'],
      ['Prices\n10,00;2,50\n', ';'],
      ['1,2,3;4\n5,6,7;8\n', ','],
      // A semicolon in one line only separates nothing.
      ['2026-01-01,10\n2026-01-02,20;note', ','],
      ['1,2\n3,4\n5,6;note', ','],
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
    assert.deepEqual(values('Item;Share;Balance\nTea;12,5%;-€3,50\nMilk;-7,25%;€1.200,00\nOil;5%;CA$2,50\n'), [
      ['Tea', 0.125, -3.5], ['Milk', -0.0725, 1200], ['Oil', 0.05, 2.5],
    ]);
    // A separator that was asked for is the one used.
    assert.deepEqual(values('a;b\n1;2\n', ','), [['1;2']]);
  });

  /** The cells below the first line, row by row. */
  const body = (csv: string) => {
    const sheet = csvToSheetSnapshot(csv);
    return sheet.rows.map((r) => sheet.cols.map((c) => sheet.cells[`${r}:${c}`] ?? null));
  };

  it('keeps codes and phone numbers with dots and a leading zero as they are written', () => {
    assert.deepEqual(body('Code;Phone;Price\n001.234;012.345.678;2,50\n000.111;030.123.456;1.250,00\n'), [
      ['001.234', '012.345.678', 2.5], ['000.111', '030.123.456', 1250],
    ]);
    assert.deepEqual(body('Mixed;Unit\n001.234;kg\n2,50;kg\n0,75;kg\n').map((row) => row[0]), ['001.234', 2.5, 0.75]);
    assert.deepEqual(body('Length;Code\n0.125;001.234,50\n'), [[0.125, '001.234,50']]);
    const sheet = csvToSheetSnapshot('Code;Price\n001.234;2,50\n');
    assert.equal(sheet.colMeta[sheet.cols[0]!]!.type, 'auto');
  });

  it('reads the marks of a number for each column by itself', () => {
    // 1.234 is more than a thousand next to a decimal comma in its own column, and as written without one.
    assert.deepEqual(body('Total;Weight\n1.234;1.234\n2,50;2.5\n'), [[1234, 1.234], [2.5, 2.5]]);
    // A column that groups thousands with commas leaves the decimal commas of another one alone.
    assert.deepEqual(body('Units;Price\n1,234,567;2,50\n1,234;3,75\n'), [[1234567, 2.5], [1234, 3.75]]);
    // Only 1,234 in a column: the rest of the file says what its comma is.
    assert.deepEqual(body('Units;Stock\n1,234,567;1,234\n'), [[1234567, 1234]]);
    assert.deepEqual(body('Price;Length\n2,50;1,234\n'), [[2.5, 1.234]]);
  });

  it('measures the file as it was sent, before anything in it is read', () => {
    const over = (error: CsvLimitError) => error.code === 'PAYLOAD_TOO_LARGE';
    assert.throws(() => csvToSheetSnapshot('\0'.repeat(SHEET_LIMITS.maxCsvImportBytes + 1)), over);
    assert.throws(() => csvToSheetSnapshot('é'.repeat(SHEET_LIMITS.maxCsvImportBytes / 2 + 1)), over);
  });
});

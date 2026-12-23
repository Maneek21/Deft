/** Writing a sheet as an Excel file: real numbers and dates, text that stays text, and a file that reads back the same. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import { cellKey, evaluateSheet, type CellRawValue, type ColumnMeta, type SheetSnapshotV1 } from '@deft/sheet-schema';
import { sheetToXlsx, xlsxTabName } from '../src/lib/sheet-xlsx-export.js';
import { tabToSnapshot } from '../src/lib/sheet-xlsx-import.js';
import { readXlsxTab } from '../src/lib/xlsx-reader.js';

function sheet(columns: Array<Partial<ColumnMeta>>, rows: Array<Array<CellRawValue | null>>): SheetSnapshotV1 {
  const cols = columns.map((_, c) => `c${c}`);
  const ids = rows.map((_, r) => `r${r}`);
  const cells: SheetSnapshotV1['cells'] = {};
  rows.forEach((row, r) => row.forEach((v, c) => { if (v !== null) cells[cellKey(ids[r]!, cols[c]!)] = v; }));
  return {
    meta: { formatVersion: 1, frozenRows: 1, frozenCols: 0 }, rows: ids, cols, cells,
    colMeta: Object.fromEntries(columns.map((m, c) => [cols[c]!, { name: String.fromCharCode(65 + c), type: 'auto', width: 120, ...m }])),
  };
}
const write = (s: SheetSnapshotV1, title = 'Plan') => sheetToXlsx(title, s, evaluateSheet(s));
const partOf = (bytes: Uint8Array, name: string) => strFromU8(unzipSync(bytes)[name]!);
const cellXml = (bytes: Uint8Array, ref: string) =>
  new RegExp(`<c r="${ref}"[^>]*?(?:/>|>.*?</c>)`, 's').exec(partOf(bytes, 'xl/worksheets/sheet1.xml'))?.[0] ?? '';
/** The number format a cell is written with. */
function formatOf(bytes: Uint8Array, ref: string): string {
  const styles = partOf(bytes, 'xl/styles.xml');
  const xf = [.../<cellXfs[^>]*>(.*?)<\/cellXfs>/.exec(styles)![1]!.matchAll(/<xf [^>]*>/g)][Number(/ s="(\d+)"/.exec(cellXml(bytes, ref))?.[1] ?? 0)]![0];
  const id = /numFmtId="(\d+)"/.exec(xf)![1];
  return new RegExp(`numFmtId="${id}" formatCode="([^"]*)"`).exec(styles)?.[1] ?? id!;
}

test('numbers, money, dates and yes/no are written as what they are, and formulas as their results', () => {
  const bytes = write(sheet(
    [{ name: 'Item' }, { name: 'Cost', type: 'currency', format: { currency: 'EUR', decimals: 2 } }, { name: 'Due', type: 'date' }, { name: 'Done', type: 'checkbox' }, { name: 'Hours', type: 'number', format: { decimals: 1 } }, { name: 'Sum' }],
    [['Tea', 1234.5, '2026-02-28', true, -2, '=#{r0:c1}*2'], ['Old', 1, '1900-01-05', 'no', 0, '=1/0']],
  ));
  assert.match(cellXml(bytes, 'A1'), /t="inlineStr"><is><t[^>]*>Item</);
  assert.match(cellXml(bytes, 'B2'), /<v>1234\.5<\/v>/);
  assert.equal(formatOf(bytes, 'B2'), '[$€-1]#,##0.00');
  assert.match(cellXml(bytes, 'C2'), /<v>46081<\/v>/);
  assert.equal(formatOf(bytes, 'C2'), 'yyyy-mm-dd');
  assert.match(cellXml(bytes, 'C3'), /inlineStr.*1900-01-05/, 'Excel counts days before March 1900 differently');
  assert.match(cellXml(bytes, 'D2'), /t="b"><v>1</);
  assert.match(cellXml(bytes, 'D3'), /t="b"><v>0</);
  assert.equal(formatOf(bytes, 'E2'), '#,##0.0');
  assert.match(cellXml(bytes, 'F2'), /<v>2469<\/v>/);
  assert.match(cellXml(bytes, 'F3'), /t="e"><v>#DIV\/0!</);
  assert.doesNotMatch(partOf(bytes, 'xl/worksheets/sheet1.xml'), /<f[ >]/);
});

test('text that starts with = + - @ stays text, and markup or control characters break nothing', () => {
  const texts = ["'=1+1", '+1', '-2', '@SUM(A1)', '<b>&"', 'a\nb', '_x0041_', '\u0007bell', '007'];
  const bytes = write(sheet([{ type: 'text' }], texts.map((t) => [t])));
  texts.forEach((_, n) => assert.match(cellXml(bytes, `A${n + 1}`), /t="inlineStr"/));
  assert.match(cellXml(bytes, 'A1'), />=1\+1</);
  assert.match(partOf(bytes, 'xl/styles.xml'), /quotePrefix="1"/);
  assert.match(cellXml(bytes, 'A7'), /_x005F_x0041_/);
});

test('text that starts with white space and then = + - @ is marked as text, as in the CSV export', () => {
  const texts = [' =1+1', '\n+1', '\u00a0-2', '\t@SUM(A1)', 'a =1', '1-2'];
  const bytes = write(sheet([{ type: 'text', name: ' =B1' }], texts.map((t) => [t])));
  const marked = (ref: string) => {
    const xfs = [.../<cellXfs[^>]*>(.*?)<\/cellXfs>/.exec(partOf(bytes, 'xl/styles.xml'))![1]!.matchAll(/<xf [^>]*>/g)];
    return xfs[Number(/ s="(\d+)"/.exec(cellXml(bytes, ref))![1])]![0].includes('quotePrefix="1"');
  };
  assert.deepEqual(['A1', ...texts.map((_, n) => `A${n + 2}`)].map(marked), [true, true, true, true, true, false, false]);
});

test('a column of choices is written with the labels it shows', () => {
  const options = [{ id: '1', label: 'High', color: 'red' }, { id: '2', label: 'Low', color: 'gray' }] as unknown as ColumnMeta['options'];
  const bytes = write(sheet([{ name: 'Priority', type: 'select', options }], [[1], ['2'], [7]]));
  assert.match(cellXml(bytes, 'A2'), /inlineStr.*>High</);
  assert.match(cellXml(bytes, 'A3'), /inlineStr.*>Low</);
  assert.match(cellXml(bytes, 'A4'), /inlineStr.*>7</);
});

test('columns are as wide as their text, within bounds, and unused ones are left out', () => {
  const xml = partOf(write(sheet([{}, { name: 'Note' }, {}], [['x', 'n'.repeat(300), null], [null, null, null]])), 'xl/worksheets/sheet1.xml');
  assert.deepEqual([...xml.matchAll(/<col [^>]*width="([\d.]+)"/g)].map((m) => Number(m[1])), [10, 60]);
  assert.equal([...xml.matchAll(/<row /g)].length, 2);
});

test('a sheet without named columns has no header row, and an empty sheet is still a file', async () => {
  assert.match(cellXml(write(sheet([{}], [['x']])), 'A1'), />x</);
  assert.match(partOf(write(sheet([{}], [[null]])), 'xl/worksheets/sheet1.xml'), /<sheetData\/>|<sheetData><\/sheetData>/);
});

test('the tab takes the name of the sheet, as far as Excel allows it', () => {
  assert.equal(xlsxTabName('Budget 2026'), 'Budget 2026');
  assert.equal(xlsxTabName("'Q1/Q2: [plan]*?\\'"), 'Q1 Q2 plan');
  assert.equal(xlsxTabName('😀'.repeat(20)).length, 30);
  assert.equal(xlsxTabName('History'), 'History sheet');
  assert.equal(xlsxTabName(' / '), 'Sheet1');
  assert.match(partOf(write(sheet([{}], [['x']]), 'A & "B"'), 'xl/workbook.xml'), /name="A &amp; &quot;B&quot;"/);
});

test('a sheet that is exported and imported again is the same sheet', async () => {
  const before = sheet(
    [{ name: 'Item' }, { name: 'Cost', type: 'currency', format: { currency: 'CAD', decimals: 2, thousands: true } }, { name: 'Due', type: 'date', format: { dateFormat: 'MMM D, YYYY' } }, { name: 'Done', type: 'checkbox' }, { name: 'Code', type: 'text' }, { name: 'Year', type: 'number', format: { thousands: false } }],
    [["'=1+1", 1234.5, '2026-02-28', true, '007', 2026], ["''quoted\nline _x0041_", -3, '2026-03-01', false, '042', 2025]],
  );
  const after = tabToSnapshot(await readXlsxTab(write(before)), true);
  const rows = (s: SheetSnapshotV1) => s.rows.map((r) => s.cols.map((c) => s.cells[cellKey(r, c)] ?? null));
  assert.deepEqual(rows(after), rows(before));
  assert.deepEqual(after.cols.map((c) => after.colMeta[c]), before.cols.map((c) => before.colMeta[c]));
});

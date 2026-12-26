/**
 * Reading an Excel file into a sheet: values and their types, what is left
 * out, the limits, and files that are damaged or built to cause harm.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateSheet, SHEET_LIMITS, type SheetSnapshotV1 } from '@deft/sheet-schema';
import { previewXlsx, tabToSnapshot } from '../src/lib/sheet-xlsx-import.js';
import { readXlsxTab, XLSX_IMPORT_LIMITS, XlsxError } from '../src/lib/xlsx-reader.js';
import { compoundFile, inline, num, xlsxFile, xlsxParts, xlsxRow } from './fixtures/xlsx-file.js';
import { zipSync } from 'fflate';

type File = Parameters<typeof xlsxFile>[0];

const oneTab = (data: string, more: Partial<File> = {}, after = '', before = ''): Uint8Array =>
  xlsxFile({ tabs: [{ name: 'Budget', data, after, before }], ...more });

/** The raw cells of a snapshot, row by row, '' where there is none. */
const grid = (s: SheetSnapshotV1) => s.rows.map((r) => s.cols.map((c) => s.cells[`${r}:${c}`] ?? ''));
const shown = (s: SheetSnapshotV1) => {
  const { values } = evaluateSheet(s);
  return s.rows.map((r) => s.cols.map((c) => values[`${r}:${c}`]?.d ?? ''));
};
const metas = (s: SheetSnapshotV1) => s.cols.map((c) => s.colMeta[c]!);
const load = async (bytes: Uint8Array, hasHeader = true) => tabToSnapshot(await readXlsxTab(bytes), hasHeader);

async function refused(bytes: Uint8Array, code: string, message?: RegExp) {
  await assert.rejects(previewXlsx(bytes), (error: unknown) => {
    assert.ok(error instanceof XlsxError, String(error));
    assert.equal(error.code, code);
    if (message) assert.match(error.message, message);
    return true;
  });
}

test('values keep their type: text, numbers, dates, percent, money and yes/no', async () => {
  const s = await load(oneTab(
    xlsxRow(1, '<c r="A1" t="s"><v>0</v></c>', inline('B1', 'Hours'), inline('C1', 'Due'), inline('D1', 'Share'), inline('E1', 'Cost'), inline('F1', 'Done'), inline('G1', 'Year'))
    + xlsxRow(2, '<c r="A2" t="s"><v>1</v></c>', num('B2', 1234.5, 1), num('C2', 46081, 2), num('D2', 0.25, 3), num('E2', 99.5, 4), '<c r="F2" t="b"><v>1</v></c>', num('G2', 2026))
    + xlsxRow(3, '<c r="A3" t="s"><v>2</v></c>', num('B3', 2, 1), num('C3', 46082, 2), num('D3', 1, 3), num('E3', -3, 4), '<c r="F3" t="b"><v>0</v></c>', num('G3', 2025)),
    { strings: ['Name', 'Ann & Bo', '<r><t>Rich </t></r><r><t>text</t></r><rPh><t>skip</t></rPh>'], styles: ['#,##0.00', 14, 9, '[$€-407] #,##0.00'] },
  ));
  assert.deepEqual(metas(s).map((m) => [m.name, m.type]), [
    ['Name', 'auto'], ['Hours', 'number'], ['Due', 'date'], ['Share', 'number'], ['Cost', 'currency'], ['Done', 'checkbox'], ['Year', 'number'],
  ]);
  assert.deepEqual(grid(s), [
    ['Ann & Bo', 1234.5, '2026-02-28', 0.25, 99.5, true, 2026],
    ['Rich text', 2, '2026-03-01', 1, -3, false, 2025],
  ]);
  assert.deepEqual(shown(s)[0], ['Ann & Bo', '1,234.50', '2026-02-28', '0.25', '€99.50', 'TRUE', '2026']);
});

test('dates: the 1904 calendar, times, durations, ISO dates and days before March 1900', async () => {
  const styles = [14, 22, 20, '[h]:mm', 'mmm d, yyyy', '"day" 0'];
  const s = await load(oneTab(xlsxRow(1,
    num('A1', 46081.5, 2), num('B1', 0.75, 3), num('C1', 1.25, 4), '<c r="D1" t="d" s="1"><v>2026-02-28T00:00:00Z</v></c>',
    num('E1', 5, 1), num('F1', 60, 1), num('G1', 46081, 5), num('H1', 7, 6), num('I1', -4, 1)), { styles }), false);
  assert.deepEqual(grid(s)[0], ['2026-02-28 12:00', '18:00', '30:00', '2026-02-28', '1900-01-05', '1900-02-29', '2026-02-28', 7, -4]);
  assert.equal(metas(s)[6]!.format?.dateFormat, 'MMM D, YYYY');
  const old = await load(oneTab(xlsxRow(1, num('A1', 0, 1), num('B1', 44619, 1)), { styles: [14], date1904: true }), false);
  assert.deepEqual(grid(old)[0], ['1904-01-01', '2026-02-28']);
  const last = await load(oneTab(xlsxRow(1, num('A1', 2957003, 1), num('B1', 2957004, 1)), { styles: [14], date1904: true }), false);
  assert.deepEqual(grid(last)[0], ['9999-12-31', 2957004]);
});

test('no row is fixed unless the file fixes rows itself', async () => {
  const file = oneTab(xlsxRow(1, num('A1', 1)) + xlsxRow(2, num('A2', 2)));
  assert.equal((await load(file)).meta.frozenRows, 0);
  assert.equal((await load(file, false)).meta.frozenRows, 0);
  const fixed = (pane: string) => oneTab(xlsxRow(1, num('A1', 1)) + xlsxRow(2, num('A2', 2)) + xlsxRow(3, num('A3', 3)), {}, '', `<sheetViews><sheetView workbookViewId="0">${pane}</sheetView></sheetViews>`);
  const rows = async (pane: string) => [(await load(fixed(pane), false)).meta.frozenRows, (await load(fixed(pane))).meta.frozenRows];
  assert.deepEqual(await rows('<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>'), [1, 0], 'the column names are always in view');
  assert.deepEqual(await rows('<pane xSplit="1" ySplit="2" topLeftCell="B3" activePane="bottomRight" state="frozen"/>'), [2, 1]);
  assert.deepEqual(await rows('<pane ySplit="500" state="frozen"/>'), [3, 2], 'no more than there are');
  assert.deepEqual(await rows('<pane xSplit="1" state="frozen"/>'), [0, 0]);
  assert.deepEqual(await rows('<pane ySplit="2400" state="split"/>'), [0, 0], 'divided, not fixed');
  assert.deepEqual(await rows('<pane ySplit="-3" state="frozen"/>'), [0, 0]);
});

test('money and units written with letters are amounts, not dates', async () => {
  const s = await load(oneTab(xlsxRow(1, num('A1', 1500, 1), num('B1', 1500, 2), num('C1', 1500, 3)), { styles: ['USD #,##0.00', 'SEK 0', '#,##0 days'] }), false);
  assert.deepEqual(grid(s)[0], [1500, 1500, 1500]);
  assert.deepEqual(shown(s)[0], ['$1,500.00', '1500', '1,500']);
});

test('money keeps a currency a sheet has, and is a plain number otherwise', async () => {
  const styles = ['"$"#,##0.00', '[$¥-804]#,##0', '[$¥-411]#,##0', '[$CHF] #,##0.00', '[$₹-4009] #,##0', '[$$-409]#,##0.00_);[Red]([$$-409]#,##0.00)', '[$$-1009]#,##0.00', '0.00E+00', '#,##0.0,,'];
  const s = await load(oneTab(xlsxRow(1, ...styles.map((_, n) => num(`${'ABCDEFGHI'[n]}1`, 1500000, n + 1))), { styles }), false);
  assert.deepEqual(metas(s).map((m) => (m.type === 'currency' ? m.format?.currency : m.type)),
    ['USD', 'number', 'JPY', 'number', 'INR', 'USD', 'CAD', 'number', 'number']);
  assert.deepEqual(shown(s)[0]!.slice(7), ['1500000', '1500000']);
});

test('leading zeros, long numbers, error values and text like a formula stay text', async () => {
  const s = await load(oneTab(
    xlsxRow(1, inline('A1', '007'), num('B1', '4006381333931'), num('C1', 1234, 1), '<c r="D1" t="e"><v>#N/A</v></c>', inline('E1', '=1+1'), inline('F1', "'quoted"), num('G1', '12345678901234567890'), num('H1', '1.23E+15'))
    + xlsxRow(2, inline('A2', '042')), { styles: ['00000'] }), false);
  assert.deepEqual(shown(s)[0], ['007', '4006381333931', '01234', '#N/A', '=1+1', "'quoted", '12345678901234567890', '1230000000000000']);
  assert.equal(grid(s)[0]![4], "'=1+1");
  assert.equal(metas(s)[0]!.type, 'text', 'a column of digits kept as text stays text when a cell is edited');
});

test('a formula gives its stored result, and one without a result is empty and counted', async () => {
  const p = await previewXlsx(oneTab(
    xlsxRow(1, inline('A1', 'Sum'), inline('B1', 'Word'), inline('C1', 'None'))
    + xlsxRow(2, '<c r="A2"><f>1+2</f><v>3</v></c>', '<c r="B2" t="str"><f>"a"</f><v>a</v></c>', '<c r="C2"><f>[1]Other!A1</f></c>')
    + xlsxRow(3, '<c r="A3" t="e"><f>1/0</f><v>#DIV/0!</v></c>', '<c r="B3" t="str"><f>""</f><v></v></c>', '<c r="C3"><f>NOW()</f><v/></c>')));
  assert.equal(p.left_out.formulas, 6);
  assert.equal(p.left_out.formulas_without_result, 2);
  const s = p.with_header;
  assert.ok('rows' in s);
  assert.deepEqual(s.rows, [['3', 'a', ''], ['#DIV/0!', '', '']]);
  const word = await previewXlsx(oneTab(xlsxRow(1, inline('A1', 'Word'), '<c r="B1" t="str"><f>A1</f></c>')));
  assert.deepEqual([word.left_out.formulas, word.left_out.formulas_without_result], [1, 1], 'a text formula that was never calculated');
});

test('merged cells are one value in the first cell', async () => {
  const bytes = oneTab(
    xlsxRow(1, inline('A1', 'Top'), inline('B1', 'hidden'), inline('C1', 'Side')) + xlsxRow(2, inline('A2', 'hidden'), inline('C2', 'x')),
    {}, '<mergeCells count="1"><mergeCell ref="A1:B2"/></mergeCells>');
  assert.deepEqual(grid(await load(bytes, false)), [['Top', '', 'Side'], ['', '', 'x']]);
  assert.equal((await previewXlsx(bytes)).left_out.merged, 1);
});

test('the first visible tab is read, and the preview says what is left out', async () => {
  const p = await previewXlsx(xlsxFile({
    tabs: [
      { name: 'Secret', state: 'hidden', data: xlsxRow(1, inline('A1', 'no')) },
      { name: 'Chart', chartsheet: true },
      { name: 'R&D > "Budget"', data: xlsxRow(1, inline('A1', 'Item'), inline('B1', 'Cost')) + `<row r="2" hidden="1">${inline('A2', 'Tea')}${num('B2', 3)}</row>` },
      { name: 'Later' },
    ],
  }, {
    'xl/charts/chart1.xml': '<x/>', 'xl/charts/chart2.xml': '<x/>', 'xl/charts/style1.xml': '<x/>', 'xl/charts/_rels/chart1.xml.rels': '<x/>',
    'xl/media/image1.png': 'png', 'xl/externalLinks/externalLink1.xml': '<x/>',
  }));
  assert.equal(p.tab, 'R&D > "Budget"');
  assert.deepEqual(p.left_out, { tabs: 3, formulas: 0, formulas_without_result: 0, charts: 2, pictures: 1, merged: 0 });
  assert.equal(p.hidden_included, true);
  assert.deepEqual(p.with_header, { columns: ['Item', 'Cost'], rows: [['Tea', '3']], row_count: 1, col_count: 2, cell_count: 2 });
  assert.deepEqual(p.without_header, { columns: ['A', 'B'], rows: [['Item', 'Cost'], ['Tea', '3']], row_count: 2, col_count: 2, cell_count: 4 });
});

test('empty rows cost nothing, and a tab bigger than a sheet is refused with its numbers', async () => {
  const empty = Array.from({ length: 200_000 }, (_, n) => `<row r="${n + 10}" s="1" customFormat="1"><c r="A${n + 10}" s="1"/></row>`).join('');
  assert.equal((await load(oneTab(xlsxRow(1, inline('A1', 'x')) + empty), false)).rows.length, 1);

  const rows = (count: number) => Array.from({ length: count }, (_, n) => xlsxRow(n + 1, num(`A${n + 1}`, n))).join('');
  const full = await previewXlsx(oneTab(rows(SHEET_LIMITS.maxRows + 1)));
  assert.ok('rows' in full.with_header, 'the first row becomes the column names');
  assert.ok('error' in full.without_header);
  assert.match(full.without_header.error, /5,001 rows, 1 column and 5,001 filled cells.*up to 5,000 rows, 50 columns and 40,000 filled cells/);
  await refused(oneTab(rows(6_000)), 'SHEET_LIMIT_EXCEEDED', /^The tab Budget has 6,000 rows/);
  await refused(oneTab(xlsxRow(1, num('AY1', 1))), 'SHEET_LIMIT_EXCEEDED', /51 columns/);
  const wide = Array.from({ length: 1_000 }, (_, r) => xlsxRow(r + 1, ...Array.from({ length: 41 }, (_, c) => num(`${c > 25 ? 'A' : ''}${String.fromCharCode(65 + (c % 26))}${r + 1}`, 1)))).join('');
  await refused(oneTab(wide), 'SHEET_LIMIT_EXCEEDED', /filled cells/);
});

const letters = (c: number) => `${c > 25 ? 'A' : ''}${String.fromCharCode(65 + (c % 26))}`;
const block = (rows: number, cols: number, cell: (ref: string, r: number, c: number) => string) =>
  Array.from({ length: rows }, (_, r) => xlsxRow(r + 1, ...Array.from({ length: cols }, (_, c) => cell(`${letters(c)}${r + 1}`, r, c)))).join('');

test('a tab with too many filled cells is only counted, and refused with its exact numbers', async () => {
  const most = oneTab(block(5_000, 50, (ref) => num(ref, 1)));
  const tab = await readXlsxTab(most);
  assert.equal(tab.cells.length, 0, 'none of its cells is kept');
  assert.deepEqual([tab.rowCount, tab.colCount, tab.cellCount], [5_000, 50, 250_000]);
  await refused(most, 'SHEET_LIMIT_EXCEEDED', /^The tab Budget has 5,000 rows, 50 columns and 250,000 filled cells\./);
  assert.throws(() => tabToSnapshot(tab, true), /4,999 rows, 50 columns and 249,950 filled cells/);
  await refused(oneTab(block(1_001, 41, (ref) => num(ref, 1)), {}, '<mergeCells><mergeCell ref="A1:B2"/></mergeCells>'),
    'SHEET_LIMIT_EXCEEDED', /1,001 rows, 41 columns and 41,038 filled cells/);
});

test('cells written twice, covered by a merge or without text do not count towards the limit', async () => {
  const fits = async (bytes: Uint8Array, cells: number) => {
    const tab = await readXlsxTab(bytes);
    assert.equal(tab.cellCount, cells);
    assert.equal(tab.cells.length, cells);
    return tab;
  };
  // 801 rows of 50: the column names and exactly the 40,000 filled cells a sheet holds.
  const twice = await fits(oneTab(block(801, 50, (ref, r) => num(ref, 1) + num(ref, r))), 40_050);
  assert.deepEqual(twice.cells.at(-1), { row: 800, col: 49, value: { t: 'number', v: 800, format: {} } });
  tabToSnapshot(twice, true);
  assert.throws(() => tabToSnapshot(twice, false), /801 rows, 50 columns and 40,050 filled cells/);

  const merges = Array.from({ length: 1_000 }, (_, r) => `<mergeCell ref="A${r + 1}:L${r + 1}"/>`).join('');
  const formulas = await fits(oneTab(block(1_000, 50, (ref, r) => (r === 0 ? `<c r="${ref}"><f>1</f><v>1</v></c>` : num(ref, 1))), {}, `<mergeCells>${merges}</mergeCells>`), 39_000);
  assert.deepEqual([formulas.formulas, formulas.merged], [50, 1_000], 'nothing is counted twice');

  const blank = await fits(oneTab(block(1_000, 50, (ref, _r, c) => `<c r="${ref}" t="s"><v>${c < 30 ? 1 : 0}</v></c>`), { strings: ['', 'x'] }), 30_000);
  assert.equal(blank.colCount, 30);
});

test('text that is too long is refused with its cell, and a long first row can still be data', async () => {
  await refused(oneTab(xlsxRow(3, inline('C3', 'x'.repeat(4_097)))), 'SHEET_LIMIT_EXCEEDED', /Cell C3 has 4,097 characters.*4,096/);
  const p = await previewXlsx(oneTab(xlsxRow(1, inline('A1', 'y'.repeat(81))) + xlsxRow(2, inline('A2', 'z'))));
  assert.ok('error' in p.with_header);
  assert.match(p.with_header.error, /A1 has 81 characters.*80/);
  assert.ok('rows' in p.without_header);
  const strings = ['q'.repeat(4_000)];
  const many = Array.from({ length: 700 }, (_, n) => xlsxRow(n + 1, `<c r="A${n + 1}" t="s"><v>0</v></c>`)).join('');
  await refused(oneTab(many, { strings }), 'SHEET_LIMIT_EXCEEDED', /too much text/);
});

test('characters a database cannot hold are dropped, and written escapes are read', async () => {
  const s = await load(oneTab(xlsxRow(1, inline('A1', 'a_x000D_&#10;b&#0;&#xD800;c_x0007_&#x1F600;<![CDATA[<d>]]><!-- > -->'))), false);
  assert.equal(grid(s)[0]![0], 'a\nbc😀<d>');
  assert.equal(grid(await load(oneTab(xlsxRow(1, inline('A1', 'a_x000D_b&#13;c&#13;&#10;d'))), false))[0]![0], 'a\nb\nc\nd', 'a return on its own is a new line too');
});

test('old, password protected, damaged and other files each get a clear message', async () => {
  await refused(compoundFile('Workbook'), 'OLD_EXCEL_FILE', /\.xls/);
  await refused(compoundFile('EncryptedPackage'), 'PASSWORD_PROTECTED', /password/);
  await refused(new TextEncoder().encode('a,b\n1,2'), 'NOT_AN_EXCEL_FILE');
  await refused(new Uint8Array(0), 'NOT_AN_EXCEL_FILE');
  await refused(zipSync({ 'word/document.xml': new Uint8Array(4) }), 'NOT_AN_EXCEL_FILE');
  await refused(zipSync({ 'xl/workbook.bin': new Uint8Array(4) }), 'NOT_AN_EXCEL_FILE', /\.xlsb/);
  const good = oneTab(xlsxRow(1, inline('A1', 'x')));
  await refused(good.slice(0, good.length - 40), 'DAMAGED_FILE');
  const broken = Buffer.from(good);
  broken.fill(0xff, 60, 400);
  await refused(new Uint8Array(broken), 'DAMAGED_FILE');
  await refused(oneTab('<row r="1"><c r="A1"><v>1</v>'), 'DAMAGED_FILE');
  await refused(oneTab(''), 'EMPTY_TAB', /The first tab, Budget, is empty/);
  const { ['xl/worksheets/sheet1.xml']: _gone, ...rest } = xlsxParts({ tabs: [{ name: 'Budget' }] });
  await refused(zipSync(rest), 'DAMAGED_FILE');
});

test('hostile files are refused: size, unpacked size, parts, entities, endless tags and merges', async () => {
  await refused(new Uint8Array(XLSX_IMPORT_LIMITS.maxFileBytes + 1), 'PAYLOAD_TOO_LARGE', /10 MB/);
  const bomb = `<row r="1">${' '.repeat(XLSX_IMPORT_LIMITS.maxUnpackedBytes)}</row>`;
  await refused(oneTab(bomb), 'FILE_TOO_COMPLEX');
  const parts = Object.fromEntries(Array.from({ length: XLSX_IMPORT_LIMITS.maxParts }, (_, n) => [`xl/x/${n}.xml`, 'x']));
  await refused(xlsxFile({ tabs: [{ name: 'A' }] }, parts), 'FILE_TOO_COMPLEX');
  await refused(xlsxFile({ tabs: [{ name: 'A' }] }, {
    'xl/worksheets/sheet1.xml': '<!DOCTYPE x [<!ENTITY a "b">]><worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>&a;</t></is></c></row></sheetData></worksheet>',
  }), 'DAMAGED_FILE');
  await refused(oneTab(`<row ${'a'.repeat(2_000_000)}`), 'DAMAGED_FILE');
  await refused(oneTab(xlsxRow(1, num('A99999999', 1))), 'DAMAGED_FILE');
  await refused(oneTab(xlsxRow(1, num('A1', 1)), {}, `<mergeCells>${'<mergeCell ref="A1:XFD1048576"/>'.repeat(50_000)}</mergeCells>`), 'DAMAGED_FILE');
});

test('a tab that points outside the file is never followed', async () => {
  const files = xlsxParts({ tabs: [{ name: 'Budget' }] });
  files['xl/_rels/workbook.xml.rels'] = new TextEncoder().encode('<Relationships><Relationship Id="rId1" Type="http://x/worksheet" TargetMode="External" Target="http://127.0.0.1:9/a.xml"/></Relationships>');
  await refused(zipSync(files), 'DAMAGED_FILE');
});

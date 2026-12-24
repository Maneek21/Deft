import { readFileSync } from 'node:fs';
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

export const title = 'Import and export Excel files in a spreadsheet';
export const hosted = false;
// The two files the app refuses, as the last photos show.
export const expected = [/^400 POST \/api\/documents\/:id\/sheet\/import-xlsx\/preview$/, /^console: .*status of 400.*\/sheet\/import-xlsx\/preview$/];

// ---------------------------------------------------------------- Excel files, made here

/** Puts parts into one .xlsx file, which is a zip. */
function zip(parts) {
  const [files, list] = [[], []];
  let at = 0;
  for (const [name, text] of Object.entries(parts)) {
    const [path, plain] = [Buffer.from(name), Buffer.from(text)];
    const packed = deflateRawSync(plain);
    const head = Buffer.alloc(26);
    head.writeUInt16LE(20, 0); head.writeUInt16LE(8, 4); head.writeUInt16LE(0x5a21, 8);
    head.writeUInt32LE(crc32(plain), 10); head.writeUInt32LE(packed.length, 14); head.writeUInt32LE(plain.length, 18); head.writeUInt16LE(path.length, 22);
    const rest = Buffer.alloc(14);
    rest.writeUInt32LE(at, 10);
    files.push(Buffer.from('PK\x03\x04'), head, path, packed);
    list.push(Buffer.from('PK\x01\x02\x14\x00', 'latin1'), head, rest, path);
    at += 30 + path.length + packed.length;
  }
  const names = Buffer.concat(list);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt16LE(Object.keys(parts).length, 8); end.writeUInt16LE(Object.keys(parts).length, 10); end.writeUInt32LE(names.length, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...files, names, end]);
}

/** One part of an .xlsx file as text. */
function unzip(file, wanted) {
  let at = file.readUInt32LE(file.lastIndexOf('PK\x05\x06', undefined, 'latin1') + 16);
  while (file.readUInt32LE(at) === 0x02014b50) {
    const [length, extra, note] = [28, 30, 32].map((n) => file.readUInt16LE(at + n));
    if (file.toString('utf8', at + 46, at + 46 + length) === wanted) {
      const from = file.readUInt32LE(at + 42);
      const start = from + 30 + file.readUInt16LE(from + 26) + file.readUInt16LE(from + 28);
      const bytes = file.subarray(start, start + file.readUInt32LE(at + 20));
      return (file.readUInt16LE(at + 10) ? inflateRawSync(bytes) : bytes).toString('utf8');
    }
    at += 46 + length + extra + note;
  }
  throw new Error(`The file has no ${wanted}`);
}

const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const OOXML = 'http://schemas.openxmlformats.org';
const REL = `${OOXML}/officeDocument/2006/relationships`;
const MAIN = `xmlns="${OOXML}/spreadsheetml/2006/main" xmlns:r="${REL}"`;
const xml = (text) => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
const rels = (list) => `${HEAD}<Relationships xmlns="${OOXML}/package/2006/relationships">${list.map(([type, target], n) => `<Relationship Id="rId${n + 1}" Type="${REL}/${type}" Target="${target}"/>`).join('')}</Relationships>`;
/** The number formats of the cells, by name. */
const STYLES = { plain: 'General', money: '[$$-0409]#,##0.00', date: 'd mmm yyyy', percent: '0%' };

/** `tabs`: rows of cells by the name of the tab. A cell is a text, a number, or { v, style, f }. The first tab can have a chart. */
function excelFile(tabs, chart = false) {
  const cell = (value, r, c) => {
    const place = `${String.fromCharCode(65 + c)}${r + 1}`;
    if (typeof value === 'string') return `<c r="${place}" t="inlineStr"><is><t>${xml(value)}</t></is></c>`;
    const { v, style = 'plain', f } = typeof value === 'number' ? { v: value } : value;
    return `<c r="${place}" s="${Object.keys(STYLES).indexOf(style)}">${f ? `<f>${xml(f)}</f>` : ''}<v>${v}</v></c>`;
  };
  const type = `application/vnd.openxmlformats-officedocument`;
  const parts = {
    '[Content_Types].xml': `${HEAD}<Types xmlns="${OOXML}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>`
      + `<Override PartName="/xl/workbook.xml" ContentType="${type}.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${type}.spreadsheetml.styles+xml"/>`
      + Object.keys(tabs).map((_, n) => `<Override PartName="/xl/worksheets/sheet${n + 1}.xml" ContentType="${type}.spreadsheetml.worksheet+xml"/>`).join('')
      + `${chart ? `<Override PartName="/xl/drawings/drawing1.xml" ContentType="${type}.drawing+xml"/><Override PartName="/xl/charts/chart1.xml" ContentType="${type}.drawingml.chart+xml"/>` : ''}</Types>`,
    '_rels/.rels': rels([['officeDocument', 'xl/workbook.xml']]),
    'xl/workbook.xml': `${HEAD}<workbook ${MAIN}><sheets>${Object.keys(tabs).map((name, n) => `<sheet name="${xml(name)}" sheetId="${n + 1}" r:id="rId${n + 1}"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': rels([...Object.keys(tabs).map((_, n) => ['worksheet', `worksheets/sheet${n + 1}.xml`]), ['styles', 'styles.xml']]),
    'xl/styles.xml': `${HEAD}<styleSheet ${MAIN}><numFmts count="3">${Object.values(STYLES).slice(1).map((code, n) => `<numFmt numFmtId="${165 + n}" formatCode="${xml(code)}"/>`).join('')}</numFmts>`
      + '<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders>'
      + `<cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="4">${Object.values(STYLES).map((_, n) => `<xf numFmtId="${n && 164 + n}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`).join('')}</cellXfs></styleSheet>`,
  };
  Object.values(tabs).forEach((rows, n) => {
    parts[`xl/worksheets/sheet${n + 1}.xml`] = `${HEAD}<worksheet ${MAIN}><sheetData>${rows.map((row, r) => `<row r="${r + 1}">${row.map((value, c) => cell(value, r, c)).join('')}</row>`).join('')}</sheetData>${chart && n === 0 ? '<drawing r:id="rId1"/>' : ''}</worksheet>`;
  });
  if (chart) {
    const [name, rows] = Object.entries(tabs)[0];
    const A = `${OOXML}/drawingml/2006`;
    parts['xl/worksheets/_rels/sheet1.xml.rels'] = rels([['drawing', '../drawings/drawing1.xml']]);
    parts['xl/drawings/_rels/drawing1.xml.rels'] = rels([['chart', '../charts/chart1.xml']]);
    parts['xl/drawings/drawing1.xml'] = `${HEAD}<xdr:wsDr xmlns:xdr="${A}/spreadsheetDrawing" xmlns:a="${A}/main"><xdr:twoCellAnchor><xdr:from><xdr:col>8</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:to><xdr:col>15</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>16</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>`
      + `<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="2" name="Chart 1"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="${A}/chart"><c:chart xmlns:c="${A}/chart" xmlns:r="${REL}" r:id="rId1"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor></xdr:wsDr>`;
    parts['xl/charts/chart1.xml'] = `${HEAD}<c:chartSpace xmlns:c="${A}/chart" xmlns:a="${A}/main"><c:chart><c:plotArea><c:layout/><c:barChart><c:barDir val="bar"/><c:grouping val="clustered"/><c:ser><c:idx val="0"/><c:order val="0"/>`
      + `<c:cat><c:strRef><c:f>${name}!$A$2:$A$${rows.length}</c:f></c:strRef></c:cat><c:val><c:numRef><c:f>${name}!$D$2:$D$${rows.length}</c:f></c:numRef></c:val></c:ser><c:axId val="1"/><c:axId val="2"/></c:barChart>`
      + '<c:catAx><c:axId val="1"/><c:scaling/><c:delete val="0"/><c:axPos val="l"/><c:crossAx val="2"/></c:catAx><c:valAx><c:axId val="2"/><c:scaling/><c:delete val="0"/><c:axPos val="b"/><c:crossAx val="1"/></c:valAx></c:plotArea></c:chart></c:chartSpace>';
  }
  return zip(parts);
}

const day = (month, date) => Math.round((Date.UTC(2026, month - 1, date) - Date.UTC(1899, 11, 30)) / 86_400_000);
const ITEMS = [
  ['Lights', 12, 45.5, day(9, 1), 'Two days'], ['Stage floor', 1, 1280, day(9, 3), 'With delivery'], ['Posters', 300, 0.85, day(8, 14), 'Both sides'],
  ['Name badges', 150, 0.4, day(8, 20), '= see guest list'], ['Tables', 40, 9, day(9, 2), 'Back on Sunday'], ['Drinks', 220, 2.25, day(9, 5), 'Half no sugar'],
  ['Banner', 2, 160, day(8, 18), 'The green one'], ['Photographer', 1, 650, day(9, 5), 'From ten to six'],
];
const total = ITEMS.reduce((sum, [, count, price]) => sum + count * price, 0);
const budget = excelFile({
  Budget: [
    ['Item', 'Count', 'Price', 'Total', 'Needed on', 'Share', 'Note'],
    ...ITEMS.map(([item, count, price, date, note], n) => [
      item, count, { v: price, style: 'money' }, { v: count * price, style: 'money', f: `B${n + 2}*C${n + 2}` }, { v: date, style: 'date' }, { v: Math.round(100 * count * price / total) / 100, style: 'percent', f: `ROUND(D${n + 2}/SUM(D$2:D$9),2)` }, note,
    ]),
  ],
  Suppliers: [['Name', 'City'], ['Bright & Sons', 'Lyon']],
  Notes: [['Ask for the invoice before Friday']],
}, true);
const tooBig = excelFile({ Visitors: [['Number', 'Day', 'Gate'], ...Array.from({ length: 7_200 }, (_, n) => [n + 1, { v: day(9, 5), style: 'date' }, `Gate ${1 + (n % 4)}`])] });
/** How a file with a password starts: Excel puts the whole file into another container. */
const locked = Buffer.alloc(4_096);
Buffer.from('d0cf11e0a1b11ae1', 'hex').copy(locked);
Buffer.from('EncryptedPackage', 'utf16le').copy(locked, 1_024);

const upload = (name, buffer) => ({ name, mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer });
const BUDGET = upload('Autumn fair budget.xlsx', budget);

// ---------------------------------------------------------------- the story

const sheets = {};

export async function setup({ api, company }) {
  const { drives } = await api('member', 'GET', '/api/drives');
  const drive = drives.find((one) => one.kind === 'workspace') ?? drives[0];
  for (const [key, name] of [['first', 'Autumn fair budget'], ['second', 'Budget, second copy'], ['photos', 'Fair budget'], ['refused', 'Visitors']]) {
    sheets[key] = (await api('member', 'POST', '/api/documents', { drive_id: drive.id, kind: 'spreadsheet', title: name })).document.id;
  }
  await api('member', 'POST', `/api/documents/${sheets.photos}/shares`, { principal_type: 'user', principal_id: company.people.guest.id, role: 'view' });
}

export async function run({ open, photo, video, step, check, seen, api, until, fileName }) {
  const dialog = (page) => page.getByRole('dialog');
  const button = (page, name) => page.getByRole('button', { name, exact: true });
  const opened = async (page, key) => { await page.goto(`/d/${sheets[key]}`); await button(page, 'Export Excel').waitFor(); };
  const choose = async (page, file) => {
    const chooser = page.waitForEvent('filechooser');
    await button(page, 'Import Excel').click();
    await (await chooser).setFiles(file);
  };
  /** What the server has in a sheet, by the names of its columns. */
  const saved = async (key) => {
    const { sheet: { snapshot } } = await api('member', 'GET', `/api/documents/${sheets[key]}/sheet`);
    return snapshot.rows.map((r) => Object.fromEntries(snapshot.cols.map((c) => [snapshot.colMeta[c].name, snapshot.cells[`${r}:${c}`]])));
  };

  await video('An Excel file becomes a spreadsheet', ['member'], async (priya) => {
    await opened(priya, 'first');

    await step(priya, 'Priya has the budget of the fair in Excel and an empty spreadsheet in Deft');
    await button(priya, 'Import Excel').hover();
    await check('The spreadsheet has a button for it', () => button(priya, 'Import Excel').waitFor());

    await step(priya, 'She clicks Import Excel and picks the file. It has three tabs, formulas and a chart');
    await choose(priya, BUDGET);
    await check('The first rows of the file show', () => dialog(priya).getByRole('cell', { name: 'Stage floor' }).waitFor());

    await step(priya, 'Nothing has changed yet. Deft says what stays behind: two tabs, the formulas and the chart');
    await dialog(priya).getByText('2 other tabs').hover();
    await check('The window says what is left out', () => seen(priya, 'Only the first tab, Budget, is imported. 2 other tabs, 16 formulas (their last results are kept) and 1 chart are not.'));
    await check('The spreadsheet is still empty', async () => (await saved('first')).every((row) => Object.values(row).every((value) => value === undefined)));

    await step(priya, 'Dates and money are read as such. A percentage becomes a plain number, and the window says so');
    await dialog(priya).getByRole('cell', { name: '$1,280.00' }).first().hover();
    await check('Money shows as money and a date as a date', async () => { await dialog(priya).getByRole('cell', { name: '2026-09-03' }).waitFor(); await seen(priya, 'Percentages become plain numbers: 25% is 0.25.'); });

    await step(priya, 'The first row holds the names of the columns, so she leaves that on');
    await dialog(priya).getByLabel('Use the first row as column names').hover();
    await check('The first row is used for the names', async () => dialog(priya).getByLabel('Use the first row as column names').isChecked());

    await step(priya, 'Priya clicks Import');
    await dialog(priya).getByRole('button', { name: 'Import', exact: true }).click();
    await check('The window closes and the values are in the spreadsheet', async () => { await dialog(priya).waitFor({ state: 'hidden' }); await seen(priya, 'Stage floor'); await seen(priya, '$1,280.00'); });

    await step(priya, 'The budget is in Deft: the amounts, the results of the formulas and the dates');
    await priya.getByText('2026-09-03').filter({ visible: true }).first().click();
    await check('The server has a number, a date and a text', () => until(async () => {
      const floor = (await saved('first')).find((row) => row.Item === 'Stage floor');
      return floor?.Total === 1280 && floor['Needed on'] === '2026-09-03' && floor.Note === 'With delivery';
    }, 'the row is saved'));

    await step(priya, 'History keeps the spreadsheet from before the import, in case she wants it back');
    await priya.getByRole('button', { name: 'History' }).first().click();
    await check('The version from before the import is in the list', () => seen(priya, 'Before Excel import'));
  });

  let exported;
  await video('A spreadsheet goes out as an Excel file and comes back the same', ['member'], async (priya) => {
    await opened(priya, 'first');
    await seen(priya, 'Stage floor');

    await step(priya, 'Priya wants to send the budget to someone who works in Excel. She clicks Export Excel');
    await button(priya, 'Export Excel').click();
    await check('The window says that the file holds results, not formulas', () => seen(priya, /results in this sheet, not the formulas/));

    await step(priya, 'She clicks Export, and the file is saved on her computer');
    const download = priya.waitForEvent('download');
    await dialog(priya).getByRole('button', { name: 'Export', exact: true }).click();
    const file = await download;
    exported = readFileSync(await file.path());
    await check('The file has the name of the spreadsheet', async () => await fileName(file) === 'Autumn fair budget.xlsx');
    const page = unzip(exported, 'xl/worksheets/sheet1.xml');
    const styles = unzip(exported, 'xl/styles.xml');
    const cell = (place) => new RegExp(`<c r="${place}"[^>]*>.*?</c>`).exec(page)[0];
    const style = (place) => [.../<cellXfs[^>]*>(.*?)<\/cellXfs>/.exec(styles)[1].matchAll(/<xf [^>]*>/g)][Number(/ s="(\d+)"/.exec(cell(place))[1])][0];
    const format = (place) => new RegExp(`numFmtId="${/numFmtId="(\d+)"/.exec(style(place))[1]}" formatCode="([^"]*)"`).exec(styles)?.[1];
    await check('In the file, numbers are numbers and money is money', () => /<v>12<\/v>/.test(cell('B2')) && /<v>1280<\/v>/.test(cell('D3')) && format('D3').includes('$') && format('D3').endsWith('#,##0.00'));
    await check('In the file, a date is a real Excel date', () => cell('E3').includes(`<v>${day(9, 3)}</v>`) && format('E3') === 'yyyy-mm-dd');
    await check('In the file, text that starts with = is text and no formula', () => cell('G5').includes('t="inlineStr"') && cell('G5').includes('>= see guest list<') && style('G5').includes('quotePrefix="1"') && !/<f[ >]/.test(page));

    await step(priya, 'To see what is in that file, she opens another, empty spreadsheet');
    await opened(priya, 'second');
    await check('It is empty', async () => await priya.getByText('Stage floor').count() === 0);

    await step(priya, 'She imports the file she has just saved');
    await choose(priya, upload('Autumn fair budget.xlsx', exported));
    await check('The preview shows her budget, and no formula is left out', async () => { await dialog(priya).getByRole('cell', { name: 'Stage floor' }).waitFor(); await seen(priya, /The tab Autumn fair budget is imported/); });

    await step(priya, 'The first rows show her budget again, and this time no tab or formula stays behind');
    await dialog(priya).getByRole('cell', { name: 'Stage floor' }).hover();
    await check('The window names no formula, tab or chart that is left out', async () => await dialog(priya).getByText(/other tab|formula|chart/).count() === 0);

    await step(priya, 'She clicks Import');
    await dialog(priya).getByRole('button', { name: 'Import', exact: true }).click();
    await check('The same budget shows', async () => { await dialog(priya).waitFor({ state: 'hidden' }); await seen(priya, 'Stage floor'); });

    await step(priya, 'Dates came back as dates, and money as money');
    await priya.getByText('2026-09-03').filter({ visible: true }).first().click();
    await check('The date and the amount show as before', async () => { await seen(priya, '2026-09-03'); await seen(priya, '$1,280.00'); });

    await step(priya, 'The note that starts with = came through as text, and nothing was calculated from it');
    await priya.getByText('= see guest list').filter({ visible: true }).first().click();
    await check('Both spreadsheets hold the same values', () => until(async () => JSON.stringify(await saved('second')) === JSON.stringify(await saved('first')), 'both are the same'));
  });

  for (const screen of [{}, { theme: 'dark' }, { phone: true }]) {
    const page = await open('member', screen);
    await opened(page, 'photos');
    await choose(page, BUDGET);
    await dialog(page).getByRole('cell', { name: 'Stage floor' }).waitFor();
    await photo(page, 'What the import would give, before anything changes');
    if (screen.phone) {
      await check('On a phone the page is not wider than the screen', () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await dialog(page).getByRole('region', { name: 'First rows of the file' }).evaluate((node) => { node.scrollLeft = node.scrollWidth; });
      await photo(page, 'The same on a phone, with the table moved to its last columns');
    }
    await dialog(page).getByRole('button', { name: 'Import', exact: true }).click();
    await dialog(page).waitFor({ state: 'hidden' });
    await seen(page, 'Stage floor');
    await photo(page, 'The spreadsheet after the import');
  }

  const page = await open('member');
  await opened(page, 'refused');
  await choose(page, upload('All visitors.xlsx', tooBig));
  await check('A file that is too big is refused with its numbers', () => seen(page, /The tab Visitors has 7,201 rows, 3 columns and 21,603 filled cells\. A sheet holds up to 5,000 rows/));
  await check('There is nothing to import then', async () => await dialog(page).getByRole('button', { name: 'Import', exact: true }).count() === 0);
  await photo(page, 'A file with more rows than a spreadsheet holds');
  await dialog(page).getByRole('button', { name: 'Close', exact: true }).last().click();
  await choose(page, upload('Salaries.xlsx', locked));
  await check('A file with a password is refused with what to do', () => seen(page, 'This file has a password. Remove the password in Excel, save the file and try again.'));
  await photo(page, 'A file with a password');
  await check('Both files changed nothing', async () => (await saved('refused')).every((row) => Object.values(row).every((value) => value === undefined)));

  // Another file at once, while the first is still being read. Its million empty rows take a few seconds.
  await dialog(page).getByRole('button', { name: 'Close', exact: true }).last().click();
  await choose(page, upload('Long.xlsx', excelFile({ Long: [['Name'], ...Array.from({ length: 1_000_000 }, () => [])] })));
  await seen(page, 'Reading');
  await page.waitForTimeout(300);
  await check('A long file is still being read', () => dialog(page).getByText('Reading').isVisible());
  await dialog(page).getByRole('button', { name: 'Cancel', exact: true }).click();
  await choose(page, BUDGET);
  await check('After Cancel another file can be chosen at once', () => dialog(page).getByRole('cell', { name: 'Stage floor' }).waitFor());
  await dialog(page).getByRole('button', { name: 'Cancel', exact: true }).click();

  // Two quick clicks on Export.
  let downloads = 0;
  page.on('download', () => { downloads += 1; });
  await button(page, 'Export Excel').click();
  await photo(page, 'The window before an export');
  await dialog(page).getByRole('button', { name: 'Export', exact: true }).dblclick();
  await dialog(page).waitFor({ state: 'hidden' });
  await page.waitForTimeout(1_000);
  await check('Two quick clicks on Export save one file', () => downloads === 1);

  // Who may do what. Hana, a guest, can only read one of these spreadsheets. Ruben is in another workspace.
  const refusal = (person, method, address, status) => api(person, method, address).then(() => false, (error) => error.status === status);
  const at = (key) => `/api/documents/${sheets[key]}/sheet`;
  await check('A guest who can only read a spreadsheet cannot import into it', async () => await refusal('guest', 'POST', `${at('photos')}/import-xlsx/preview`, 403) && await refusal('guest', 'POST', `${at('photos')}/import-xlsx`, 403));
  await check('A guest cannot export or import a spreadsheet that is not shared with them', async () => await refusal('guest', 'GET', `${at('first')}/export.xlsx`, 404) && await refusal('guest', 'POST', `${at('first')}/import-xlsx`, 404));
  for (const [method, path] of [['GET', 'export.xlsx'], ['POST', 'import-xlsx/preview'], ['POST', 'import-xlsx']]) {
    await check(`Someone in another workspace is told that the spreadsheet does not exist: ${path}`, () => refusal('outsider', method, `${at('first')}/${path}`, 404));
  }
  const hana = await open('guest');
  await opened(hana, 'photos');
  await seen(hana, 'Stage floor');
  await check('Someone who can only read has Export Excel and no Import Excel', async () => await button(hana, 'Import Excel').count() === 0);
  await photo(hana, 'Someone who can only read may export, not import');
}

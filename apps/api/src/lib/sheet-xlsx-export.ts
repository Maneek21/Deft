// Writes a sheet as an Excel file (.xlsx) with one tab: values only, never a formula.
import { strToU8, zipSync } from 'fflate';
import {
  columnIndexToLetter,
  neutralizeCsvCell,
  parseIsoDateToSerial,
  MIN_EXCEL_SERIAL,
  type ColumnMeta,
  type ComputedCellValue,
  type CurrencyCode,
  type SheetComputedV1,
  type SheetSnapshotV1,
} from '@deft/sheet-schema';
import { wellFormed } from './xlsx-reader.js';

const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml';

/** The currency sign, with the place it is written for where one sign serves several. */
const CURRENCY_FORMAT: Record<CurrencyCode, string> = {
  USD: '[$$-409]', EUR: '[$€-1]', GBP: '[$£-809]', INR: '[$₹-4009]', JPY: '[$¥-411]', CAD: '[$$-1009]', AUD: '[$$-C09]',
};
const DATE_FORMAT = { 'YYYY-MM-DD': 'yyyy-mm-dd', 'MMM D, YYYY': 'mmm d, yyyy', 'MM/DD/YYYY': 'mm/dd/yyyy' } as const;
/** The errors Excel knows. Any other is written as text. */
const EXCEL_ERRORS = new Set<string>(['#DIV/0!', '#VALUE!', '#REF!', '#NAME?', '#N/A', '#NUM!']);

const MIN_WIDTH = 10;
const MAX_WIDTH = 60;

const escapeXml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Text for a cell. Characters XML can't hold are written the way Excel writes them. */
function cellText(text: string): string {
  return escapeXml(wellFormed(text)
    .replace(/_(?=x[0-9a-fA-F]{4}_)/g, '_x005F_')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\ufffe\uffff]/g, (c) => `_x${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}_`));
}

/** A name Excel accepts for a tab: at most 31 characters, without []:*?/\ and not "History", which Excel keeps for itself. */
export function xlsxTabName(title: string): string {
  // eslint-disable-next-line no-control-regex
  let name = wellFormed(title).replace(/[[\]:*?/\\\u0000-\u001f\ufffe\uffff]/g, ' ').replace(/\s+/g, ' ').replace(/^[' ]+/, '')
    .slice(0, 31);
  if (/[\ud800-\udbff]$/.test(name)) name = name.slice(0, -1);
  name = name.replace(/[' ]+$/, '');
  return /^history$/i.test(name) ? `${name} sheet` : name || 'Sheet1';
}

/** The cell styles used, each written once. */
class Styles {
  private readonly formats: string[] = [];
  private readonly formatIds = new Map<string, number>();
  private readonly list = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'];
  private readonly known = new Map<string, number>();

  get(format: string, opts: { bold?: boolean; quoted?: boolean; wrap?: boolean } = {}): number {
    const key = `${format}|${opts.bold ? 1 : 0}${opts.quoted ? 1 : 0}${opts.wrap ? 1 : 0}`;
    const found = this.known.get(key);
    if (found !== undefined) return found;
    let id = 0;
    if (format === '@') id = 49;
    else if (format) {
      const existing = this.formatIds.get(format);
      if (existing !== undefined) id = existing;
      else {
        id = 164 + this.formats.length;
        this.formats.push(format);
        this.formatIds.set(format, id);
      }
    }
    const index = this.list.length;
    this.list.push(`<xf numFmtId="${id}" fontId="${opts.bold ? 1 : 0}" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"${opts.bold ? ' applyFont="1"' : ''}`
      + `${opts.quoted ? ' quotePrefix="1"' : ''}${opts.wrap ? ' applyAlignment="1"><alignment wrapText="1" vertical="top"/></xf>' : '/>'}`);
    this.known.set(key, index);
    return index;
  }

  xml(): string {
    const font = (bold: string) => `<font>${bold}<sz val="11"/><name val="Calibri"/><family val="2"/></font>`;
    return `${HEAD}<styleSheet xmlns="${MAIN}">`
      + (this.formats.length ? `<numFmts count="${this.formats.length}">${this.formats.map((f, n) => `<numFmt numFmtId="${164 + n}" formatCode="${escapeXml(f)}"/>`).join('')}</numFmts>` : '')
      + `<fonts count="2">${font('')}${font('<b/>')}</fonts>`
      + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
      + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
      + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
      + `<cellXfs count="${this.list.length}">${this.list.join('')}</cellXfs>`
      + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';
  }
}

/** The Excel number format of a column's numbers, or '' for a plain number. */
function formatFor(meta: ColumnMeta | undefined): string {
  if (meta?.type === 'date') return DATE_FORMAT[meta.format?.dateFormat ?? 'YYYY-MM-DD'];
  if (meta?.type !== 'number' && meta?.type !== 'currency') return '';
  const currency = meta.type === 'currency' ? meta.format?.currency ?? 'USD' : null;
  const decimals = meta.format?.decimals ?? (currency ? (currency === 'JPY' ? 0 : 2) : undefined);
  const whole = meta.format?.thousands === false ? '0' : '#,##0';
  // Without fixed decimals Excel's own plain format shows all of them; "#,##0.##" would leave a bare point after a whole number.
  if (decimals === undefined) return '';
  return `${currency ? CURRENCY_FORMAT[currency] : ''}${whole}${decimals > 0 ? `.${'0'.repeat(decimals)}` : ''}`;
}

export function sheetToXlsx(title: string, snapshot: SheetSnapshotV1, computed: SheetComputedV1): Uint8Array {
  const styles = new Styles();

  // The columns up to the last one with a name or a value, and the rows up to the last one with a value, as in the CSV export.
  const names = snapshot.cols.map((id, n) => {
    const meta = snapshot.colMeta[id];
    return meta && (meta.csvHeader || meta.name !== columnIndexToLetter(n)) ? meta.name : '';
  });
  const rowIndex = new Map<string, number>();
  for (let y = 0; y < snapshot.rows.length; y += 1) rowIndex.set(snapshot.rows[y]!, y);
  const colIndex = new Map<string, number>();
  for (let x = 0; x < snapshot.cols.length; x += 1) colIndex.set(snapshot.cols[x]!, x);

  let width = 0;
  let height = 0;
  names.forEach((name, n) => { if (name) width = n + 1; });
  const rowsData = new Map<number, Array<{ x: number; value: ComputedCellValue }>>();
  for (const key in computed.values) {
    if (!Object.hasOwn(computed.values, key)) continue;
    const value = computed.values[key];
    if (!value || value.t === 'empty') continue;
    const colon = key.indexOf(':');
    if (colon < 0) continue;
    const y = rowIndex.get(key.slice(0, colon));
    if (y === undefined) continue;
    const x = colIndex.get(key.slice(colon + 1));
    if (x === undefined) continue;
    if (x + 1 > width) width = x + 1;
    if (y + 1 > height) height = y + 1;
    let list = rowsData.get(y);
    if (!list) { list = []; rowsData.set(y, list); }
    list.push({ x, value });
  }
  const cols = snapshot.cols.slice(0, width);
  const colLetters = cols.map((_, x) => columnIndexToLetter(x));
  const widths = cols.map(() => 0);

  const text = (ref: string, col: number, value: string, format: string, bold = false) => {
    const longest = value.split('\n').reduce((most, line) => Math.max(most, line.length), 0);
    widths[col] = Math.max(widths[col]!, longest + (bold ? 1 : 0));
    // Excel would read text like =A1 as a formula once someone edits the cell; the prefix keeps it text.
    // Which text needs it is the rule of the CSV export.
    const style = styles.get(format, { bold, quoted: neutralizeCsvCell(value) !== value, wrap: value.includes('\n') });
    return `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${cellText(value)}</t></is></c>`;
  };
  const cell = (ref: string, col: number, value: ComputedCellValue, meta: ColumnMeta | undefined, format: string): string => {
    widths[col] = Math.max(widths[col]!, value.d.length <= MAX_WIDTH ? value.d.length : 0);
    if (value.t === 'boolean') return `<c r="${ref}" t="b"><v>${value.v ? 1 : 0}</v></c>`;
    if (value.t === 'error' && EXCEL_ERRORS.has(value.e)) return `<c r="${ref}" t="e"><v>${value.e}</v></c>`;
    // A checkbox column shows "yes" and 1 as checked, so they are written as the yes/no they stand for.
    if (meta?.type === 'checkbox' && (value.d === 'TRUE' || value.d === 'FALSE')) return `<c r="${ref}" t="b"><v>${value.d === 'TRUE' ? 1 : 0}</v></c>`;
    // A column of choices shows its labels, also for a choice stored as a number.
    if (meta?.type === 'select') return text(ref, col, value.d, '');
    const number = value.t === 'number' ? value.v : value.t === 'string' && meta?.type === 'date' ? parseIsoDateToSerial(value.v) : null;
    // Excel counts the days before March 1900 differently, so those dates are written as text.
    if (number !== null && Number.isFinite(number) && (meta?.type !== 'date' || number >= MIN_EXCEL_SERIAL)) {
      return `<c r="${ref}" s="${styles.get(format)}"><v>${Object.is(number, -0) ? 0 : number}</v></c>`;
    }
    return text(ref, col, value.d, meta?.type === 'text' ? '@' : '');
  };

  const rows: string[] = [];
  if (names.some(Boolean)) {
    rows.push(`<row r="1">${cols.map((_, x) => (names[x] ? text(`${colLetters[x]}1`, x, names[x], '', true) : '')).join('')}</row>`);
  }
  const offset = rows.length + 1;
  const formats = cols.map((c) => formatFor(snapshot.colMeta[c]));
  const metas = cols.map((c) => snapshot.colMeta[c]);
  for (let y = 0; y < height; y += 1) {
    const entries = rowsData.get(y);
    if (!entries || entries.length === 0) continue;
    entries.sort((a, b) => a.x - b.x);
    const rowNum = y + offset;
    const parts = new Array<string>(entries.length);
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!;
      parts[i] = cell(`${colLetters[entry.x]}${rowNum}`, entry.x, entry.value, metas[entry.x], formats[entry.x]!);
    }
    rows.push(`<row r="${rowNum}">${parts.join('')}</row>`);
  }

  const colXml = widths.map((w, x) => `<col min="${x + 1}" max="${x + 1}" width="${Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, w + 2))}" customWidth="1"/>`).join('');
  const sheetXml = `${HEAD}<worksheet xmlns="${MAIN}">${colXml ? `<cols>${colXml}</cols>` : ''}<sheetData>${rows.join('')}</sheetData></worksheet>`;
  const relationship = (id: number, type: string, target: string) => `<Relationship Id="rId${id}" Type="${REL}/${type}" Target="${target}"/>`;
  const relationships = (...list: string[]) => `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list.join('')}</Relationships>`;
  const parts: Record<string, string> = {
    '[Content_Types].xml': `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'
      + `<Override PartName="/xl/workbook.xml" ContentType="${TYPE}.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${TYPE}.worksheet+xml"/>`
      + `<Override PartName="/xl/styles.xml" ContentType="${TYPE}.styles+xml"/></Types>`,
    '_rels/.rels': relationships(relationship(1, 'officeDocument', 'xl/workbook.xml')),
    'xl/workbook.xml': `${HEAD}<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets><sheet name="${escapeXml(xlsxTabName(title))}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': relationships(relationship(1, 'worksheet', 'worksheets/sheet1.xml'), relationship(2, 'styles', 'styles.xml')),
    'xl/styles.xml': styles.xml(),
    'xl/worksheets/sheet1.xml': sheetXml,
  };
  return zipSync(Object.fromEntries(Object.entries(parts).map(([name, xml]) => [name, strToU8(xml)])));
}

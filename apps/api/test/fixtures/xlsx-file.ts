/** Builds small .xlsx files for tests: each part is written as given, so a test controls the exact XML. */
import { strToU8, zipSync } from 'fflate';

const MAIN = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

export type XlsxFileTab = {
  name: string;
  state?: 'hidden' | 'veryHidden';
  /** What is inside <sheetData>. */
  data?: string;
  /** What comes before and after <sheetData>. */
  before?: string;
  after?: string;
  chartsheet?: boolean;
};

export function xlsxParts(i: {
  tabs: XlsxFileTab[];
  strings?: string[];
  /** Number formats of the cell styles, in order: a built-in id or a format code. Style 0 is General. */
  styles?: Array<number | string>;
  date1904?: boolean;
}): Record<string, Uint8Array> {
  const codes = (i.styles ?? []).filter((s): s is string => typeof s === 'string');
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const xf = (s: number | string) => `<xf numFmtId="${typeof s === 'number' ? s : 164 + codes.indexOf(s)}" applyNumberFormat="1"/>`;
  const parts: Record<string, string> = {
    '[Content_Types].xml': `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`,
    '_rels/.rels': `${HEAD}<Relationships><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `${HEAD}<workbook ${MAIN}><workbookPr${i.date1904 ? ' date1904="1"' : ''}/><sheets>${i.tabs.map((t, n) =>
      `<sheet name="${esc(t.name)}" sheetId="${n + 1}"${t.state ? ` state="${t.state}"` : ''} r:id="rId${n + 1}"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `${HEAD}<Relationships>${i.tabs.map((t, n) =>
      `<Relationship Id="rId${n + 1}" Type="${REL}/${t.chartsheet ? 'chartsheet' : 'worksheet'}" Target="worksheets/sheet${n + 1}.xml"/>`).join('')}`
      + `<Relationship Id="rIdS" Type="${REL}/styles" Target="styles.xml"/><Relationship Id="rIdT" Type="${REL}/sharedStrings" Target="/xl/sharedStrings.xml"/></Relationships>`,
    'xl/styles.xml': `${HEAD}<styleSheet ${MAIN}><numFmts>${codes.map((c, n) => `<numFmt numFmtId="${164 + n}" formatCode="${esc(c)}"/>`).join('')}</numFmts>`
      + `<cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs><xf numFmtId="0"/>${(i.styles ?? []).map(xf).join('')}</cellXfs></styleSheet>`,
    'xl/sharedStrings.xml': `${HEAD}<sst ${MAIN}>${(i.strings ?? []).map((s) => (s.startsWith('<') ? `<si>${s}</si>` : `<si><t xml:space="preserve">${esc(s)}</t></si>`)).join('')}</sst>`,
  };
  i.tabs.forEach((t, n) => {
    parts[`xl/worksheets/sheet${n + 1}.xml`] = `${HEAD}<worksheet ${MAIN}>${t.before ?? ''}<sheetData>${t.data ?? ''}</sheetData>${t.after ?? ''}</worksheet>`;
  });
  return Object.fromEntries(Object.entries(parts).map(([name, xml]) => [name, strToU8(xml)]));
}

export function xlsxFile(i: Parameters<typeof xlsxParts>[0], extra: Record<string, Uint8Array | string> = {}): Uint8Array {
  const more = Object.fromEntries(Object.entries(extra).map(([name, v]) => [name, typeof v === 'string' ? strToU8(v) : v]));
  return zipSync({ ...xlsxParts(i), ...more });
}

/** One row of cells, each written as given. */
export const xlsxRow = (r: number, ...cells: string[]) => `<row r="${r}">${cells.join('')}</row>`;
export const inline = (ref: string, text: string) => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`;
export const num = (ref: string, v: string | number, s = 0) => `<c r="${ref}" s="${s}"><v>${v}</v></c>`;

/** A file as Excel writes it when it has a password, or as old Excel writes .xls: a compound file. */
export function compoundFile(streamName: string): Uint8Array {
  const out = Buffer.alloc(2048);
  Buffer.from('d0cf11e0a1b11ae1', 'hex').copy(out);
  Buffer.from(streamName, 'utf16le').copy(out, 1024);
  return new Uint8Array(out);
}

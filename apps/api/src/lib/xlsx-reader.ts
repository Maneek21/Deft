// Reads the first visible tab of an Excel file (.xlsx) as plain values.
//
// The parts of the file are read as a stream and only what a sheet can hold is
// kept, so memory follows the size of a sheet, not the unpacked size of the
// file. Only parts inside the file are read; a link to anything outside it is
// never followed. Entities other than XML's own five are not expanded, and a
// part that declares any is refused. Nothing is evaluated: a formula gives the
// result stored beside it.
import yauzl, { type Entry, type ZipFile } from 'yauzl';
import { excelSerialToUtcDate, letterToColIndex, SHEET_LIMITS } from '@deft/sheet-schema';
import { streamValidatedEntry, ZipSecurityError } from './impex-zip.js';
import { numberFormat, type NumberFormat } from './xlsx-number-format.js';

export const XLSX_IMPORT_LIMITS = {
  maxFileBytes: 10 * 1024 * 1024,
  /** Unpacked bytes of the parts that are read: the workbook, one tab, its styles and its text. */
  maxUnpackedBytes: 100 * 1024 * 1024,
  maxParts: 5_000,
} as const;

/** The longest run of XML without a "<" or ">". Excel's longest cell text, fully escaped, is shorter. */
const MAX_TOKEN_CHARS = 256 * 1024;
const MAX_DEPTH = 64;
const EXCEL_MAX_ROWS = 1_048_576;
const EXCEL_MAX_COLS = 16_384;
const EXCEL_MAX_STYLES = 65_536;
/** Text kept while reading. A sheet holds far less, so a tab over this is refused before all of it is in memory. */
const MAX_KEPT_CHARS = 8 * 1024 * 1024;
/** One row more than a sheet holds: the first may become the column names. */
const GRID_ROWS = SHEET_LIMITS.maxRows + 1;
const GRID_COLS = SHEET_LIMITS.maxCols;

export type XlsxErrorCode =
  | 'PAYLOAD_TOO_LARGE' | 'FILE_TOO_COMPLEX' | 'OLD_EXCEL_FILE' | 'PASSWORD_PROTECTED'
  | 'NOT_AN_EXCEL_FILE' | 'DAMAGED_FILE' | 'EMPTY_TAB' | 'SHEET_LIMIT_EXCEEDED';

export class XlsxError extends Error {
  readonly status: 400 | 413;
  constructor(readonly code: XlsxErrorCode, message: string) {
    super(message);
    this.name = 'XlsxError';
    this.status = code === 'PAYLOAD_TOO_LARGE' || code === 'FILE_TOO_COMPLEX' ? 413 : 400;
  }
}

export const xlsxFileTooLarge = () =>
  new XlsxError('PAYLOAD_TOO_LARGE', `This file is larger than ${XLSX_IMPORT_LIMITS.maxFileBytes / 1024 / 1024} MB.`);
const tooComplex = () => new XlsxError('FILE_TOO_COMPLEX', 'This file is too large once unpacked. Copy the tab you need into a new file and import that.');
const damaged = () => new XlsxError('DAMAGED_FILE', 'This file is damaged and cannot be read. Open it in Excel, save it again and retry.');
export const tooMuchText = (tab: string) =>
  new XlsxError('SHEET_LIMIT_EXCEEDED', `The tab ${tab} has too much text for one sheet. Split it into smaller tabs and import them one by one.`);
const notExcel = () => new XlsxError('NOT_AN_EXCEL_FILE', 'This is not an Excel file (.xlsx).');

export type XlsxValue =
  | { t: 'text'; v: string; length?: number }
  /** A day, as YYYY-MM-DD. */
  | { t: 'date'; v: string; format: NumberFormat | null }
  | { t: 'number'; v: number; format: NumberFormat }
  | { t: 'boolean'; v: boolean };

export type XlsxTab = {
  name: string;
  /** Filled cells inside what a sheet can hold, counted from 0. */
  cells: Array<{ row: number; col: number; value: XlsxValue }>;
  /** The size of the tab as it is in the file, also when that is more than a sheet holds. */
  rowCount: number;
  colCount: number;
  cellCount: number;
  otherTabs: number;
  formulas: number;
  formulasWithoutResult: number;
  charts: number;
  pictures: number;
  merged: number;
  /** Rows or columns with values that Excel hides. */
  hasHidden: boolean;
};

// ---------------------------------------------------------------- XML

type XmlHandler = {
  open?: (name: string, tag: string) => void;
  close?: (name: string) => void;
  text?: (text: string) => void;
};

const isSpace = (code: number) => code === 32 || code === 9 || code === 10 || code === 13;
const localName = (name: string) => name.slice(name.indexOf(':') + 1);

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(?:#x([0-9a-f]{1,6})|#([0-9]{1,7})|([a-z]{2,4}));/gi, (whole, hex?: string, dec?: string, name?: string) => {
    if (name) return NAMED[name] ?? whole;
    const code = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec!, 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

/** The attributes of a start tag by local name. One pass over the tag, whatever is in it. */
function attributes(tag: string): Map<string, string> {
  const out = new Map<string, string>();
  let i = 0;
  while (i < tag.length && !isSpace(tag.charCodeAt(i))) i += 1;
  while (i < tag.length) {
    while (i < tag.length && isSpace(tag.charCodeAt(i))) i += 1;
    const start = i;
    while (i < tag.length && tag[i] !== '=') i += 1;
    if (i >= tag.length) break;
    const name = tag.slice(start, i).trimEnd();
    i += 1;
    while (i < tag.length && isSpace(tag.charCodeAt(i))) i += 1;
    const quote = tag[i];
    if (quote !== '"' && quote !== "'") throw damaged();
    const end = tag.indexOf(quote, i + 1);
    if (end < 0) throw damaged();
    out.set(localName(name), decodeEntities(tag.slice(i + 1, end)));
    i = end + 1;
  }
  return out;
}

/** The end of the markup that starts at `start`, or -1 when more input is needed. A quoted ">" doesn't end a tag. */
function tagEnd(text: string, start: number): number {
  let quote = 0;
  for (let i = start; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (quote) {
      if (code === quote) quote = 0;
    } else if (code === 34 || code === 39) quote = code;
    else if (code === 62) return i;
  }
  return -1;
}

/** Reads well-formed XML in pieces, without a document tree. */
class XmlReader {
  private rest = '';
  private readonly open: string[] = [];
  private seenRoot = false;

  constructor(private readonly handler: XmlHandler) {}

  write(chunk: string): void {
    const text = this.rest + chunk;
    let at = 0;
    while (at < text.length) {
      if (text.charCodeAt(at) !== 60) {
        const next = text.indexOf('<', at);
        if (next < 0) break;
        if (this.open.length > 0) this.handler.text?.(decodeEntities(text.slice(at, next)));
        else if (text.slice(at, next).trim()) throw damaged();
        at = next;
        continue;
      }
      const next = this.markup(text, at);
      if (next < 0) break;
      at = next;
    }
    this.rest = text.slice(at);
    if (this.rest.length > MAX_TOKEN_CHARS) throw damaged();
  }

  /** Handles the markup at `at` and returns where it ends, or -1 when it isn't complete yet. */
  private markup(text: string, at: number): number {
    const until = (end: string, from: number) => {
      const found = text.indexOf(end, from);
      return found < 0 ? -1 : found + end.length;
    };
    const kind = text[at + 1];
    if (kind === '?') return until('?>', at + 2);
    if (kind === '!') {
      const head = text.slice(at, at + 9);
      if (head.startsWith('<!--')) return until('-->', at + 4);
      if (head === '<![CDATA[') {
        const end = until(']]>', at + 9);
        if (end > 0) this.handler.text?.(text.slice(at + 9, end - 3));
        return end;
      }
      if (head.length < 9) return -1;
      throw damaged();
    }
    const end = tagEnd(text, at + 1);
    if (end < 0) return -1;
    if (kind === '/') {
      const name = localName(text.slice(at + 2, end).trimEnd());
      if (this.open.pop() !== name) throw damaged();
      this.handler.close?.(name);
      return end + 1;
    }
    const empty = text.charCodeAt(end - 1) === 47;
    const tag = text.slice(at + 1, empty ? end - 1 : end);
    let nameEnd = 0;
    while (nameEnd < tag.length && !isSpace(tag.charCodeAt(nameEnd))) nameEnd += 1;
    const name = localName(tag.slice(0, nameEnd));
    if (!name || (this.open.length === 0 && this.seenRoot) || this.open.length >= MAX_DEPTH) throw damaged();
    this.seenRoot = true;
    this.handler.open?.(name, tag);
    if (empty) this.handler.close?.(name);
    else this.open.push(name);
    return end + 1;
  }

  end(): void {
    if (!this.seenRoot || this.open.length > 0 || this.rest.trim()) throw damaged();
  }
}

// ---------------------------------------------------------------- the parts of the file

class Package {
  private unpacked = 0;
  private constructor(private readonly zip: ZipFile, private readonly entries: ReadonlyMap<string, Entry>) {}

  static async open(bytes: Uint8Array): Promise<Package> {
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const zip = await new Promise<ZipFile>((resolve, reject) => {
      yauzl.fromBuffer(buffer, { lazyEntries: true, validateEntrySizes: true }, (error, file) => (error || !file ? reject(damaged()) : resolve(file)));
    });
    if (zip.entryCount > XLSX_IMPORT_LIMITS.maxParts) throw tooComplex();
    const entries = new Map<string, Entry>();
    await new Promise<void>((resolve, reject) => {
      zip.on('error', () => reject(damaged()));
      zip.on('end', () => resolve());
      zip.on('entry', (entry: Entry) => {
        const name = entry.fileName.toLowerCase();
        // Two parts of one name: which one is read would depend on the reader.
        if (entries.has(name)) { reject(damaged()); return; }
        entries.set(name, entry);
        zip.readEntry();
      });
      zip.readEntry();
    });
    return new Package(zip, entries);
  }

  names(): string[] { return [...this.entries.keys()]; }
  has(path: string): boolean { return this.entries.has(path.toLowerCase()); }

  async read(path: string, handler: XmlHandler): Promise<void> {
    const entry = this.entries.get(path.toLowerCase());
    if (!entry) throw damaged();
    const reader = new XmlReader(handler);
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let failure: unknown = null;
    const step = (fn: () => void) => {
      try { fn(); } catch (error) { failure = error instanceof XlsxError ? error : damaged(); throw failure; }
    };
    const left = XLSX_IMPORT_LIMITS.maxUnpackedBytes - this.unpacked;
    try {
      const { actualBytes } = await streamValidatedEntry(this.zip, entry, {
        entryMaxBytes: left,
        remainingTotalBytes: left,
        // A tab full of empty rows packs very well, so the unpacked bytes are the limit, not the ratio.
        maxCompressionRatio: Number.POSITIVE_INFINITY,
        totalUncompressedSoFar: this.unpacked,
        checkXmlSafety: true,
        onChunk: (chunk) => step(() => reader.write(decoder.decode(chunk, { stream: true }))),
      });
      this.unpacked += actualBytes;
      step(() => { reader.write(decoder.decode()); reader.end(); });
    } catch (error) {
      if (failure) throw failure;
      if (error instanceof ZipSecurityError) throw error.status === 413 ? tooComplex() : damaged();
      throw error;
    }
  }
}

type Relationship = { type: string; path: string };

/** The parts a part refers to, by id. One outside the file is left out. */
async function relationships(pack: Package, part: string): Promise<Map<string, Relationship>> {
  const slash = part.lastIndexOf('/') + 1;
  const base = part.slice(0, slash);
  const out = new Map<string, Relationship>();
  await pack.read(`${base}_rels/${part.slice(slash)}.rels`, {
    open: (name, tag) => {
      if (name !== 'Relationship') return;
      const at = attributes(tag);
      const target = at.get('Target');
      const id = at.get('Id');
      if (!target || !id || at.get('TargetMode') === 'External') return;
      const segments: string[] = [];
      for (const segment of (target.startsWith('/') ? target : base + target).split('/')) {
        if (segment === '..') segments.pop();
        else if (segment && segment !== '.') segments.push(segment);
      }
      if (out.size >= XLSX_IMPORT_LIMITS.maxParts) throw tooComplex();
      out.set(id, { type: (at.get('Type') ?? '').split('/').pop()!, path: segments.join('/') });
    },
  });
  return out;
}

const partOfType = (rels: Map<string, Relationship>, type: string) => [...rels.values()].find((rel) => rel.type === type)?.path;

// ---------------------------------------------------------------- values

/** The text without half characters, which neither XML nor the database can hold. */
export const wellFormed = (text: string) => text.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '');

/** Excel writes characters XML can't hold as _xHHHH_. A control character or half a character is dropped. */
export function cleanText(text: string): string {
  const read = text.includes('_x') ? text.replace(/_x([0-9a-fA-F]{4})_/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))) : text;
  // eslint-disable-next-line no-control-regex
  return wellFormed(read.replace(/\r\n?/g, (end) => (end === '\r\n' ? '\n' : '')).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, ''));
}

/** A copy that doesn't keep the piece of the file it was cut from in memory. */
const detached = (text: string) => (text.length < 13 ? text : Buffer.from(text, 'utf16le').toString('utf16le'));

function textValue(raw: string): XlsxValue {
  const text = cleanText(raw);
  if (text.length <= SHEET_LIMITS.maxCellChars) return { t: 'text', v: detached(text) };
  return { t: 'text', v: detached(text.slice(0, SHEET_LIMITS.maxLabelChars)), length: text.length };
}

const two = (n: number) => String(n).padStart(2, '0');

function clock(seconds: number, hours = Math.floor(seconds / 3600)): string {
  const rest = seconds % 60;
  return `${two(hours)}:${two(Math.floor(seconds / 60) % 60)}${rest ? `:${two(rest)}` : ''}`;
}

/** A date or time as Excel shows it, or null when the number isn't one. A sheet has no times, so a value with one is text. */
function dateValue(serial: number, format: NumberFormat, date1904: boolean): XlsxValue | null {
  const kind = format.date;
  if (!kind || serial < 0 || serial >= 2_958_466) return null;
  let days = Math.floor(serial);
  let seconds = Math.round((serial - days) * 86_400);
  if (seconds === 86_400) { days += 1; seconds = 0; }
  if (kind === 'duration') return { t: 'text', v: clock(seconds, days * 24 + Math.floor(seconds / 3600)) };
  if (kind === 'time') return { t: 'text', v: clock(seconds) };
  if (date1904) days += 1_462;
  if (days === 0) return kind === 'datetime' ? { t: 'text', v: clock(seconds) } : null;
  // Excel counts a 29 February 1900 that never was, so the days before it are one off.
  const day = days === 60 ? '1900-02-29' : excelSerialToUtcDate(days < 60 ? days + 1 : days).toISOString().slice(0, 10);
  if (kind === 'datetime' && seconds) return { t: 'text', v: `${day} ${clock(seconds)}` };
  return days === 60 ? { t: 'text', v: day } : { t: 'date', v: day, format };
}

function numberValue(raw: string, format: NumberFormat, date1904: boolean): XlsxValue {
  const n = raw === '' ? Number.NaN : Number(raw);
  if (!Number.isFinite(n)) return textValue(raw);
  const date = dateValue(n, format, date1904);
  if (date) return date;
  if (format.zeros && Number.isInteger(n) && n >= 0) return { t: 'text', v: String(n).padStart(format.zeros, '0') };
  // More digits than a number keeps, or than a sheet shows: a code, not an amount.
  if (/^-?[1-9]\d{15,}$/.test(raw)) return textValue(raw);
  if (Number.isInteger(n) && Math.abs(n) >= 1e12 && Math.abs(n) < 1e21 && !format.currency && !format.thousands) return { t: 'text', v: String(n) };
  return { t: 'number', v: n, format };
}

function isoDateValue(raw: string): XlsxValue {
  const m = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2})(?::(\d{2}))?|$)/.exec(raw);
  if (!m) return textValue(raw);
  const time = m[2] ? m[2] + (m[3] && m[3] !== '00' ? `:${m[3]}` : '') : '00:00';
  return time === '00:00' ? { t: 'date', v: m[1]!, format: null } : { t: 'text', v: `${m[1]} ${time}` };
}

function cellAt(ref: string): { row: number; col: number } {
  const m = /^([A-Z]{1,3})([1-9][0-9]{0,6})$/.exec(ref);
  const at = m ? { row: Number(m[2]) - 1, col: letterToColIndex(m[1]!) } : null;
  if (!at || at.row >= EXCEL_MAX_ROWS || at.col >= EXCEL_MAX_COLS) throw damaged();
  return at;
}

function rangeAt(ref: string) {
  const [a, b] = ref.split(':', 2) as [string, string | undefined];
  const from = cellAt(a);
  const to = b ? cellAt(b) : from;
  if (to.row < from.row || to.col < from.col) throw damaged();
  return { from, to };
}

// ---------------------------------------------------------------- the file

type RawCell = { row: number; col: number; type: string; style: number; raw: string };

/** Whether these bytes are an Excel file at all, by how they start. */
function checkKind(bytes: Uint8Array): void {
  if (bytes.byteLength > XLSX_IMPORT_LIMITS.maxFileBytes) throw xlsxFileTooLarge();
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.subarray(0, 8).toString('hex') === 'd0cf11e0a1b11ae1') {
    if (buffer.includes(Buffer.from('EncryptedPackage', 'utf16le'))) {
      throw new XlsxError('PASSWORD_PROTECTED', 'This file has a password. Remove the password in Excel, save the file and try again.');
    }
    throw new XlsxError('OLD_EXCEL_FILE', 'This is an old Excel file (.xls). Open it in Excel, save it as .xlsx and try again.');
  }
  if (buffer.subarray(0, 4).toString('latin1') !== 'PK\u0003\u0004') throw notExcel();
}

export async function readXlsxTab(bytes: Uint8Array): Promise<XlsxTab> {
  checkKind(bytes);
  const pack = await Package.open(bytes);
  if (pack.has('xl/workbook.bin')) {
    throw new XlsxError('NOT_AN_EXCEL_FILE', 'This is a binary Excel file (.xlsb). Open it in Excel, save it as .xlsx and try again.');
  }
  if (!pack.names().some((name) => name.startsWith('xl/'))) throw notExcel();

  const workbookPath = (pack.has('_rels/.rels') ? partOfType(await relationships(pack, ''), 'officeDocument') : null) ?? 'xl/workbook.xml';
  const tabs: Array<{ name: string; id: string; hidden: boolean }> = [];
  let date1904 = false;
  await pack.read(workbookPath, {
    open: (name, tag) => {
      if (name === 'workbookPr') date1904 = /^(?:1|true)$/.test(attributes(tag).get('date1904') ?? '');
      if (name !== 'sheet') return;
      if (tabs.length >= XLSX_IMPORT_LIMITS.maxParts) throw tooComplex();
      const at = attributes(tag);
      tabs.push({ name: cleanText(at.get('name') ?? '').slice(0, 100), id: at.get('id') ?? '', hidden: (at.get('state') ?? 'visible') !== 'visible' });
    },
  });
  const rels = await relationships(pack, workbookPath);
  const tab = tabs.find((t) => !t.hidden && rels.get(t.id)?.type === 'worksheet');
  if (!tab) throw damaged();

  // The tab: every filled cell is counted, and those a sheet can hold are kept.
  const kept: RawCell[] = [];
  let keptChars = 0;
  const needed = new Set<number>();
  const hiddenCols: Array<[number, number]> = [];
  const covered = new Uint8Array(GRID_ROWS * GRID_COLS);
  let coveredCells = 0;
  let rowCount = 0;
  let colCount = 0;
  let cellCount = 0;
  let outside = false;
  let formulas = 0;
  let formulasWithoutResult = 0;
  let merged = 0;
  let hasHidden = false;

  let row = -1;
  let col = -1;
  let rowHidden = false;
  let cell: RawCell | null = null;
  let formula = false;
  let reading = false;
  let phonetic = 0;

  const finishCell = (done: RawCell) => {
    if (formula) {
      formulas += 1;
      if (done.raw === '' && done.type !== 'str') formulasWithoutResult += 1;
    }
    if (done.raw === '') return;
    cellCount += 1;
    rowCount = Math.max(rowCount, done.row + 1);
    colCount = Math.max(colCount, done.col + 1);
    if (rowHidden || hiddenCols.some(([from, to]) => done.col >= from && done.col <= to)) hasHidden = true;
    if (done.row >= GRID_ROWS || done.col >= GRID_COLS || kept.length >= GRID_ROWS * GRID_COLS) {
      outside = true;
      kept.length = 0;
      needed.clear();
    }
    if (outside) return;
    if (done.type === 's') {
      const index = Number(done.raw);
      if (!Number.isSafeInteger(index) || index < 0) throw damaged();
      needed.add(index);
    }
    if ((keptChars += done.raw.length) > MAX_KEPT_CHARS) throw tooMuchText(tab.name);
    done.raw = detached(done.raw);
    kept.push(done);
  };

  await pack.read(rels.get(tab.id)!.path, {
    open: (name, tag) => {
      switch (name) {
        case 'row': {
          const at = attributes(tag);
          row = at.has('r') ? Number(at.get('r')) - 1 : row + 1;
          if (!Number.isInteger(row) || row < 0 || row >= EXCEL_MAX_ROWS) throw damaged();
          col = -1;
          rowHidden = /^(?:1|true)$/.test(at.get('hidden') ?? '');
          break;
        }
        case 'c': {
          const at = attributes(tag);
          const ref = at.get('r');
          const place = ref ? cellAt(ref) : { row, col: col + 1 };
          if (place.row < 0 || place.col >= EXCEL_MAX_COLS) throw damaged();
          col = place.col;
          cell = { ...place, type: at.get('t') ?? 'n', style: Number(at.get('s') ?? 0), raw: '' };
          formula = false;
          break;
        }
        case 'f': if (cell) formula = true; break;
        case 'rPh': phonetic += 1; break;
        case 'v': reading = cell !== null && cell.type !== 'inlineStr'; break;
        case 't': reading = cell?.type === 'inlineStr' && phonetic === 0; break;
        case 'col': {
          const at = attributes(tag);
          if (/^(?:1|true)$/.test(at.get('hidden') ?? '') && hiddenCols.length < 100) hiddenCols.push([Number(at.get('min')) - 1, Number(at.get('max')) - 1]);
          break;
        }
        case 'mergeCell': {
          const { from, to } = rangeAt(attributes(tag).get('ref') ?? '');
          merged += 1;
          for (let r = from.row; r <= Math.min(to.row, GRID_ROWS - 1); r += 1) {
            for (let c = from.col; c <= Math.min(to.col, GRID_COLS - 1); c += 1) {
              // Merged areas never overlap, so together they cover no more than the grid.
              if ((coveredCells += 1) > covered.length) throw damaged();
              if (r !== from.row || c !== from.col) covered[r * GRID_COLS + c] = 1;
            }
          }
          break;
        }
        default:
      }
    },
    text: (text) => {
      if (!reading || !cell) return;
      cell.raw += text;
      if (cell.raw.length > MAX_KEPT_CHARS) throw tooMuchText(tab.name);
    },
    close: (name) => {
      if (name === 'v' || name === 't') reading = false;
      else if (name === 'rPh') phonetic -= 1;
      else if (name === 'c' && cell) { finishCell(cell); cell = null; }
    },
  });

  // The number formats, by cell style.
  const styles: NumberFormat[] = [];
  const stylesPath = partOfType(rels, 'styles');
  if (stylesPath && pack.has(stylesPath)) {
    const codes = new Map<number, string>();
    const ids: number[] = [];
    let inCellXfs = false;
    await pack.read(stylesPath, {
      open: (name, tag) => {
        if (name === 'cellXfs') inCellXfs = true;
        else if (name === 'numFmt' && codes.size < EXCEL_MAX_STYLES) {
          const at = attributes(tag);
          codes.set(Number(at.get('numFmtId')), (at.get('formatCode') ?? '').slice(0, 255));
        } else if (name === 'xf' && inCellXfs && ids.length < EXCEL_MAX_STYLES) ids.push(Number(attributes(tag).get('numFmtId') ?? 0));
      },
      close: (name) => { if (name === 'cellXfs') inCellXfs = false; },
    });
    const byId = new Map<number, NumberFormat>();
    for (const id of ids) {
      if (!byId.has(id)) byId.set(id, numberFormat(id, codes.get(id)));
      styles.push(byId.get(id)!);
    }
  }

  // The shared texts these cells use.
  const strings = new Map<number, XlsxValue>();
  if (needed.size > 0) {
    const path = partOfType(rels, 'sharedStrings');
    if (!path) throw damaged();
    let index = -1;
    let text = '';
    let wanted = false;
    let inText = false;
    let sounds = 0;
    await pack.read(path, {
      open: (name) => {
        if (name === 'si') { index += 1; text = ''; wanted = needed.has(index); }
        else if (name === 'rPh') sounds += 1;
        else if (name === 't') inText = wanted && sounds === 0;
      },
      text: (part) => {
        if (!inText) return;
        text += part;
        if ((keptChars += part.length) > MAX_KEPT_CHARS) throw tooMuchText(tab.name);
      },
      close: (name) => {
        if (name === 't') inText = false;
        else if (name === 'rPh') sounds -= 1;
        else if (name === 'si' && wanted) strings.set(index, textValue(text));
      },
    });
  }

  const general = numberFormat(0);
  const valueOf = (c: RawCell): XlsxValue => {
    switch (c.type) {
      case 's': {
        const text = strings.get(Number(c.raw));
        if (!text) throw damaged();
        return text;
      }
      case 'b': return { t: 'boolean', v: c.raw.trim() === '1' || c.raw.trim() === 'true' };
      case 'd': return isoDateValue(c.raw.trim());
      case 'n': return numberValue(c.raw.trim(), styles[c.style] ?? general, date1904);
      default: return textValue(c.raw);
    }
  };
  // By place, so a cell written twice counts once.
  const byPlace = new Map<number, XlsxTab['cells'][number]>();
  for (const c of kept) {
    const place = c.row * GRID_COLS + c.col;
    if (covered[place]) continue;
    const value = valueOf(c);
    if (value.t === 'text' && value.v === '') byPlace.delete(place);
    else byPlace.set(place, { row: c.row, col: c.col, value });
  }
  const cells = [...byPlace.values()];
  if (!outside) {
    rowCount = cells.reduce((most, c) => Math.max(most, c.row + 1), 0);
    colCount = cells.reduce((most, c) => Math.max(most, c.col + 1), 0);
    cellCount = cells.length;
  }
  if (cellCount === 0) throw new XlsxError('EMPTY_TAB', `The first tab, ${tab.name}, is empty.`);

  const count = (pattern: RegExp) => pack.names().filter((name) => pattern.test(name)).length;
  return {
    name: tab.name, cells, rowCount, colCount, cellCount,
    otherTabs: tabs.length - 1,
    formulas, formulasWithoutResult, merged, hasHidden,
    charts: count(/^xl\/charts\/chart(?:ex)?\d*\.xml$/),
    pictures: count(/^xl\/media\/[^/]+$/),
  };
}

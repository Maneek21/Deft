// RFC 4180 CSV parser & serializer with mandatory CWE-1236 formula-injection
// neutralization for Spreadsheets v1 (spec §9).
import { formatComputedValue, parseIsoDateToSerial, parseUserInputToRaw } from './format.js';
import { a1ToCanonicalBelowHeader } from './formula/refs.js';
import { cellKey, columnIndexToLetter, generateColId, generateRowId } from './ids.js';
import { SHEET_LIMITS } from './limits.js';
import { withoutNullCharacters } from './ydoc.js';
import type {
  CellRawValue,
  ColumnMeta,
  ColumnType,
  CurrencyCode,
  SheetComputedV1,
  SheetSnapshotV1,
} from './types.js';

export class CsvLimitError extends Error {
  constructor(readonly code: 'PAYLOAD_TOO_LARGE' | 'SHEET_LIMIT_EXCEEDED' | 'INVALID_CSV', message: string) {
    super(message);
    this.name = 'CsvLimitError';
  }
}

export type CsvImportOptions = {
  /** Read from the first lines when left out. */
  delimiter?: ',' | ';' | '\t';
  hasHeader?: boolean;
  /** Default false: strings starting with =, @, or non-numeric +/- stay literal text. */
  importFormulas?: boolean;
};

/** How large a CSV may be. The defaults are what a spreadsheet can hold. */
export type CsvMatrixLimits = { maxBytes: number; maxRows: number; maxCols: number; maxCellChars: number };

const SPREADSHEET_CSV_LIMITS: CsvMatrixLimits = {
  maxBytes: SHEET_LIMITS.maxCsvImportBytes,
  maxRows: SHEET_LIMITS.maxRows,
  maxCols: SHEET_LIMITS.maxCols,
  maxCellChars: SHEET_LIMITS.maxCellChars,
};

function requireCsvSize(rawInput: string, maxBytes: number): void {
  // A character is one byte at least, so a far too long text is not encoded first.
  if (rawInput.length > maxBytes || new TextEncoder().encode(rawInput).byteLength > maxBytes) {
    throw new CsvLimitError('PAYLOAD_TOO_LARGE', `CSV exceeds ${maxBytes} bytes`);
  }
}

/**
 * Parses RFC 4180 CSV text into a 2D string matrix, enforcing byte/row/col/cell limits.
 * `lines`, when given, receives the line of the file each row starts on, counted from 1.
 */
export function parseCsvMatrix(rawInput: string, opts: { delimiter?: ',' | ';' | '\t'; limits?: CsvMatrixLimits; lines?: number[] } = {}): string[][] {
  const limits = opts.limits ?? SPREADSHEET_CSV_LIMITS;
  requireCsvSize(rawInput, limits.maxBytes);
  const delimiter = opts.delimiter ?? ',';
  // Strip optional UTF-8 BOM
  const text = rawInput.startsWith('\uFEFF') ? rawInput.slice(1) : rawInput;
  if (text.length === 0) return [];

  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let fieldStarted = false;
  let inQuotes = false;
  let afterClosingQuote = false;
  let line = 1;
  let rowLine = 1;

  const pushField = () => {
    if (field.length > limits.maxCellChars) {
      throw new CsvLimitError('SHEET_LIMIT_EXCEEDED', `CSV cell exceeds ${limits.maxCellChars} characters`);
    }
    row.push(field);
    field = '';
    fieldStarted = false;
    afterClosingQuote = false;
  };

  const pushRow = () => {
    if (row.length > limits.maxCols) {
      throw new CsvLimitError('SHEET_LIMIT_EXCEEDED', `CSV exceeds ${limits.maxCols} columns`);
    }
    rows.push(row);
    opts.lines?.push(rowLine);
    if (rows.length > limits.maxRows + 1) {
      throw new CsvLimitError('SHEET_LIMIT_EXCEEDED', `CSV exceeds ${limits.maxRows} rows`);
    }
    row = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (row.length === 0 && !fieldStarted) rowLine = line;
    if (ch === '\n' || (ch === '\r' && text[i + 1] !== '\n')) line += 1;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
          afterClosingQuote = true;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (afterClosingQuote) {
      if (ch === delimiter) {
        pushField();
        continue;
      }
      if (ch === '\r') {
        if (text[i + 1] === '\n') { i += 1; line += 1; }
        pushField();
        pushRow();
        continue;
      }
      if (ch === '\n') {
        pushField();
        pushRow();
        continue;
      }
      throw new CsvLimitError('INVALID_CSV', 'Malformed CSV: unexpected character after closing quote');
    }

    if (ch === '"') {
      if (!fieldStarted) {
        inQuotes = true;
        fieldStarted = true;
      } else {
        throw new CsvLimitError('INVALID_CSV', 'Malformed CSV: unescaped quote inside unquoted field');
      }
    } else if (ch === delimiter) {
      pushField();
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') { i += 1; line += 1; }
      pushField();
      pushRow();
    } else if (ch === '\n') {
      pushField();
      pushRow();
    } else {
      fieldStarted = true;
      field += ch;
    }
  }

  if (inQuotes) {
    throw new CsvLimitError('INVALID_CSV', 'Malformed CSV: unterminated quoted field');
  }

  if (fieldStarted || row.length > 0) {
    pushField();
    pushRow();
  }

  return rows;
}

const CURRENCY_PREFIX_TO_CODE: Record<string, CurrencyCode> = {
  '$': 'USD',
  '€': 'EUR',
  '£': 'GBP',
  '₹': 'INR',
  '¥': 'JPY',
};

function inferColumnMeta(name: string, samples: readonly string[], isCode: (value: string) => boolean): ColumnMeta {
  const nonEmpty = samples.map((s) => s.trim()).filter((s) => s !== '');
  if (nonEmpty.length === 0) {
    return { name, type: 'auto', width: SHEET_LIMITS.defaultColWidth };
  }

  let allBool = true;
  let allDate = true;
  let allNumber = true;
  let detectedCurrency: CurrencyCode | undefined;

  for (const s of nonEmpty) {
    const lower = s.toLowerCase();
    if (lower !== 'true' && lower !== 'false') allBool = false;
    if (parseIsoDateToSerial(s) === null) allDate = false;

    const curMatch = /^[+-]?([$€£₹¥])/.exec(s);
    if (curMatch) {
      const code = CURRENCY_PREFIX_TO_CODE[curMatch[1]!];
      if (!detectedCurrency) detectedCurrency = code;
      else if (detectedCurrency !== code) allNumber = false;
    }
    const cleaned = s.replace(/^([+-]?)[$€£₹¥]/, '$1').replace(/,/g, '');
    if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(cleaned) || isCode(s)) allNumber = false;
  }

  let type: ColumnType = 'auto';
  const format: ColumnMeta['format'] = {};
  if (allBool) type = 'checkbox';
  else if (allDate) { type = 'date'; format.dateFormat = 'YYYY-MM-DD'; }
  else if (allNumber && detectedCurrency) { type = 'currency'; format.currency = detectedCurrency; format.decimals = detectedCurrency === 'JPY' ? 0 : 2; }
  else if (allNumber) { type = 'number'; }

  return {
    name: name.slice(0, SHEET_LIMITS.maxLabelChars) || 'Column',
    type,
    width: SHEET_LIMITS.defaultColWidth,
    ...(Object.keys(format).length > 0 ? { format } : {}),
  };
}

type CsvDelimiter = NonNullable<CsvImportOptions['delimiter']>;
const DELIMITER_SAMPLE_LINES = 10;

/**
 * What separates the values of a CSV: the comma, semicolon or tab that comes equally often, and most often, in each of
 * the first lines. When no one does, the one most common in the first line. A comma when there is none. Where every comma
 * may mark the decimals of a number, it gives way to another one that is as steady, or when it is not steady itself.
 */
export function detectCsvDelimiter(text: string): CsvDelimiter {
  const lines: Array<Record<CsvDelimiter, number>> = [];
  let line = { ',': 0, ';': 0, '\t': 0 };
  let onlyDecimalCommas = true;
  /** Whether the value being read holds a comma already. */
  let hasComma = false;
  let filled = false;
  let inQuotes = false;
  for (let i = 0; i <= text.length && lines.length < DELIMITER_SAMPLE_LINES; i += 1) {
    const ch = text[i];
    if (ch === '"') inQuotes = !inQuotes;
    if (ch === undefined || (!inQuotes && (ch === '\n' || ch === '\r'))) {
      if (filled) lines.push(line);
      line = { ',': 0, ';': 0, '\t': 0 };
      filled = false;
      hasComma = false;
      continue;
    }
    filled = true;
    if (inQuotes || (ch !== ',' && ch !== ';' && ch !== '\t')) continue;
    line[ch] += 1;
    if (ch === ',' && (hasComma || !/^\d,\d$/.test(text.slice(Math.max(0, i - 1), i + 2)))) onlyDecimalCommas = false;
    hasComma = ch === ',';
  }
  const first = lines[0];
  if (!first) return ',';
  const isSteady = (d: CsvDelimiter) => first[d] > 0 && lines.every((each) => each[d] === first[d]);
  const others = (['\t', ';'] as const).filter((d) => lines.some((each) => each[d] > 0));
  const usable: readonly CsvDelimiter[] = onlyDecimalCommas && others.length > 0 && (others.some(isSteady) || !isSteady(','))
    ? others
    : ['\t', ';', ','];
  const steady = usable.filter(isSteady);
  // On a tie the later one separates: a comma before a semicolon, that before a tab.
  return (steady.length > 0 ? steady : usable).reduce((best, d) => (first[d] >= first[best] ? d : best));
}

const CURRENCY = '(?:CA\\$|A\\$|[$€£₹¥])';
const SIGNS = `(?:[+-]?${CURRENCY}|${CURRENCY}[+-]|[+-])?`;
/** A number with a decimal comma, points between its groups of thousands, or neither. A group of thousands never starts with 0. */
const COMMA_DECIMAL_RE = new RegExp(`^(${SIGNS})([1-9]\\d{0,2}(?:\\.\\d{3})+|\\d+)(?:,(\\d+))?(%?)$`);
/** A number whose commas can only stand between groups of thousands. */
const COMMA_GROUPS_RE = new RegExp(`^${SIGNS}\\d{1,3}(?:,\\d{3})+(?:,\\d{3}|\\.\\d+)%?$`);
/** 1,234 may be either. */
const EITHER_RE = new RegExp(`^${SIGNS}[1-9]\\d{0,2},\\d{3}%?$`);
/** A code or a phone number, where points stand between thousands: 001.234 is no amount. */
const DOTTED_CODE_RE = /^0\d{1,2}(?:\.\d{3})+(?:,\d+)?$/;

/**
 * A file with semicolons comes from where a comma marks the decimals: "2,50" is two and a half there, and "1.250,00" more
 * than a thousand. Writes such numbers with a point, in each column that has a decimal comma. In a column that groups
 * thousands with commas nothing changes, and where every comma may be either, the other columns decide.
 */
function withDecimalPoints(rows: string[][]): string[][] {
  const columns: Array<{ decimals: boolean; groups: boolean; either: boolean }> = [];
  for (const row of rows) {
    row.forEach((text, c) => {
      const column = (columns[c] ??= { decimals: false, groups: false, either: false });
      if (!text.includes(',')) return;
      const value = text.trim();
      if (COMMA_GROUPS_RE.test(value)) column.groups = true;
      else if (EITHER_RE.test(value)) column.either = true;
      else if (COMMA_DECIMAL_RE.test(value)) column.decimals = true;
    });
  }
  const fileGroups = columns.some((column) => column.groups);
  const converts = columns.map(({ decimals, groups, either }) => !groups && (decimals || (either && !fileGroups)));
  if (!converts.includes(true)) return rows;
  return rows.map((row) => row.map((text, c) => {
    const match = converts[c] && /[.,]/.test(text) ? COMMA_DECIMAL_RE.exec(text.trim()) : null;
    return match ? `${match[1]}${match[2]!.replaceAll('.', '')}${match[3] ? `.${match[3]}` : ''}${match[4]}` : text;
  }));
}

/** Builds a validated `SheetSnapshotV1` from CSV text (never evaluates untrusted formulas unless `importFormulas: true`). */
export function csvToSheetSnapshot(rawCsv: string, opts: CsvImportOptions = {}): SheetSnapshotV1 {
  requireCsvSize(rawCsv, SPREADSHEET_CSV_LIMITS.maxBytes);
  const text = withoutNullCharacters(rawCsv);
  const delimiter = opts.delimiter ?? detectCsvDelimiter(text);
  const matrix = parseCsvMatrix(text, { delimiter });
  const hasHeader = opts.hasHeader ?? true;
  const importFormulas = opts.importFormulas ?? false;

  const colCount = Math.max(1, Math.min(SHEET_LIMITS.maxCols, matrix.reduce((m, r) => Math.max(m, r.length), 0)));
  const headerRow = hasHeader && matrix.length > 0 ? matrix[0]! : null;
  const body = hasHeader ? matrix.slice(1) : matrix;
  const dataRows = delimiter === ';' ? withDecimalPoints(body) : body;
  const isCode = (value: string) => delimiter === ';' && DOTTED_CODE_RE.test(value.trim());

  if (dataRows.length > SHEET_LIMITS.maxRows) {
    throw new CsvLimitError('SHEET_LIMIT_EXCEEDED', `CSV exceeds ${SHEET_LIMITS.maxRows} data rows`);
  }

  const rowTotal = Math.max(1, dataRows.length);
  const rowSet = new Set<string>();
  const rows: string[] = [];
  for (let r = 0; r < rowTotal; r += 1) {
    const id = generateRowId(rowSet);
    rowSet.add(id);
    rows.push(id);
  }

  const colSet = new Set<string>();
  const cols: string[] = [];
  const colMeta: Record<string, ColumnMeta> = {};
  for (let c = 0; c < colCount; c += 1) {
    const id = generateColId(colSet);
    colSet.add(id);
    cols.push(id);
    const rawColName = headerRow?.[c]?.trim() || columnIndexToLetter(c);
    if (rawColName.length > SHEET_LIMITS.maxLabelChars) {
      throw new CsvLimitError(
        'SHEET_LIMIT_EXCEEDED',
        `CSV header exceeds ${SHEET_LIMITS.maxLabelChars} characters`,
      );
    }
    const colName = rawColName;
    const colSamples: string[] = [];
    for (let r = 0; r < Math.min(dataRows.length, 200); r += 1) {
      const v = dataRows[r]?.[c];
      if (v !== undefined) colSamples.push(v);
    }
    const meta = inferColumnMeta(colName, colSamples, isCode);
    if (headerRow?.[c]?.trim() === columnIndexToLetter(c)) meta.csvHeader = true;
    colMeta[id] = meta;
  }

  const cells: Record<string, CellRawValue> = {};
  let populated = 0;

  for (let r = 0; r < dataRows.length; r += 1) {
    const rowId = rows[r]!;
    const srcRow = dataRows[r]!;
    for (let c = 0; c < Math.min(srcRow.length, colCount); c += 1) {
      const rawStr = srcRow[c]!;
      if (rawStr === '') continue;
      const colId = cols[c]!;
      const meta = colMeta[colId]!;

      let parsed: CellRawValue | null;
      if (rawStr.startsWith('=')) {
        if (importFormulas) {
          // The file counts the header line as row 1; the sheet starts at the first data row.
          parsed = a1ToCanonicalBelowHeader(rawStr, rows, cols, headerRow ? 1 : 0);
          if (parsed.length > SHEET_LIMITS.maxFormulaChars) {
            throw new CsvLimitError('SHEET_LIMIT_EXCEEDED', `CSV formula exceeds ${SHEET_LIMITS.maxFormulaChars} characters`);
          }
        } else {
          // Neutralize leading '=' as an escaped literal ('=...) so SheetEvaluator never evaluates it.
          parsed = `'${rawStr}`;
        }
      } else if (rawStr.startsWith("'")) {
        // Escape existing leading apostrophe as ''... so display preserves the literal apostrophe.
        parsed = `'${rawStr}`;
      } else {
        parsed = isCode(rawStr) ? rawStr : parseUserInputToRaw(rawStr, meta);
      }

      if (parsed === null) continue;
      if (typeof parsed === 'string' && parsed.length > SHEET_LIMITS.maxCellChars) {
        throw new CsvLimitError('SHEET_LIMIT_EXCEEDED', `CSV cell exceeds ${SHEET_LIMITS.maxCellChars} characters`);
      }
      populated += 1;
      if (populated > SHEET_LIMITS.maxPopulatedCells) {
        throw new CsvLimitError('SHEET_LIMIT_EXCEEDED', `CSV exceeds ${SHEET_LIMITS.maxPopulatedCells} populated cells`);
      }
      cells[cellKey(rowId, colId)] = parsed;
    }
  }

  return {
    // Row 1 is a row like any other: the first line has become the column names, or is no heading.
    meta: { formatVersion: 1, frozenRows: 0, frozenCols: 0 },
    rows,
    cols,
    colMeta,
    cells,
  };
}

const CWE_1236_DANGEROUS_START = /^[\s]*[=+\-@\t\r]/;
const PLAIN_FINITE_NUMBER_RE = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/** Neutralizes spreadsheet formula injection (CWE-1236) on a string cell for CSV export. */
export function neutralizeCsvCell(value: string): string {
  if (CWE_1236_DANGEROUS_START.test(value)) {
    return `'${value}`;
  }
  return value;
}

/** Quotes a CSV field where RFC 4180 asks for it. */
export function escapeCsvField(field: string): string {
  if (/[",\r\n]/.test(field)) {
    return `"${field.replace(/"/g, '""')}"`;
  }
  return field;
}

/**
 * Serializes a spreadsheet's column headers and evaluated display values into
 * RFC 4180 CSV with mandatory CWE-1236 formula-injection neutralization.
 *
 * Finite numeric cells (e.g. `-42.5`) emit their canonical numeric string unless
 * `strictNeutralize: true` is passed. All string cells starting with optional
 * whitespace followed by `=`, `+`, `-`, `@`, `\t`, or `\r` are prefixed with `'`.
 */
export function sheetToCsv(
  snapshot: SheetSnapshotV1,
  computed: SheetComputedV1,
  opts: { strictNeutralize?: boolean; includeHeaders?: boolean } = {},
): string {
  const strict = opts.strictNeutralize ?? false;
  const lines: string[] = [];

  // Keep named columns even without data. Only trim unused columns at the right edge.
  const headers = snapshot.cols.map((colId, index) => {
    const meta = snapshot.colMeta[colId];
    return meta && (meta.csvHeader || meta.name !== columnIndexToLetter(index)) ? meta.name : '';
  });
  const rowIndex = new Map<string, number>();
  for (let r = 0; r < snapshot.rows.length; r += 1) rowIndex.set(snapshot.rows[r]!, r);
  const colIndex = new Map<string, number>();
  for (let c = 0; c < snapshot.cols.length; c += 1) colIndex.set(snapshot.cols[c]!, c);

  let width = 0;
  for (let c = headers.length - 1; c >= 0; c -= 1) {
    if (headers[c]) { width = c + 1; break; }
  }
  let lastPopulatedRow = -1;
  const rowsData = new Map<number, Map<number, SheetComputedV1['values'][string]>>();
  for (const key in computed.values) {
    if (!Object.hasOwn(computed.values, key)) continue;
    const val = computed.values[key];
    if (!val || val.t === 'empty') continue;
    const colon = key.indexOf(':');
    if (colon < 0) continue;
    const rIdx = rowIndex.get(key.slice(0, colon));
    if (rIdx === undefined) continue;
    const cIdx = colIndex.get(key.slice(colon + 1));
    if (cIdx === undefined) continue;
    if (cIdx + 1 > width) width = cIdx + 1;
    if (rIdx > lastPopulatedRow) lastPopulatedRow = rIdx;
    let rowMap = rowsData.get(rIdx);
    if (!rowMap) { rowMap = new Map(); rowsData.set(rIdx, rowMap); }
    rowMap.set(cIdx, val);
  }

  const cols = snapshot.cols.slice(0, width);
  if (width > 0 && (opts.includeHeaders ?? headers.some(Boolean))) {
    const headerFields = cols.map((_, idx) => {
      const name = headers[idx] || (opts.includeHeaders ? columnIndexToLetter(idx) : '');
      return escapeCsvField(neutralizeCsvCell(name));
    });
    lines.push(headerFields.join(','));
  }

  const emptyRowLine = width > 0 ? ','.repeat(width - 1) : '';
  for (let r = 0; r <= lastPopulatedRow; r += 1) {
    const rowMap = rowsData.get(r);
    if (!rowMap) {
      lines.push(emptyRowLine);
      continue;
    }
    const fields = new Array<string>(width);
    for (let c = 0; c < width; c += 1) {
      const val = rowMap.get(c);
      if (!val) { fields[c] = ''; continue; }
      const colId = cols[c]!;
      if (val.t === 'number' && !strict) {
        // Emit formatted number when safe; if it starts with a CWE-1236 trigger (e.g. -$50, -₹50, -12%)
        // emit the canonical finite numeric string (-50, -0.12) which Excel/Calc parse as a number, not a formula.
        const formatted = formatComputedValue(val, snapshot.colMeta[colId]);
        const safeNum = CWE_1236_DANGEROUS_START.test(formatted) && !PLAIN_FINITE_NUMBER_RE.test(formatted)
          ? String(Object.is(val.v, -0) ? 0 : val.v)
          : formatted;
        fields[c] = escapeCsvField(safeNum);
      } else {
        fields[c] = escapeCsvField(neutralizeCsvCell(val.d));
      }
    }
    lines.push(fields.join(','));
  }

  return lines.join('\r\n') + (lines.length > 0 ? '\r\n' : '');
}

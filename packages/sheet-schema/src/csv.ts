// RFC 4180 CSV parser & serializer with mandatory CWE-1236 formula-injection
// neutralization for Spreadsheets v1 (spec §9).
import { formatComputedValue, parseIsoDateToSerial, parseUserInputToRaw } from './format.js';
import { a1ToCanonical } from './formula/refs.js';
import { cellKey, columnIndexToLetter, generateColId, generateRowId } from './ids.js';
import { SHEET_LIMITS } from './limits.js';
import type {
  CellRawValue,
  ColumnMeta,
  ColumnType,
  CurrencyCode,
  SheetComputedV1,
  SheetSnapshotV1,
} from './types.js';

export class CsvLimitError extends Error {
  constructor(readonly code: 'PAYLOAD_TOO_LARGE' | 'SHEET_LIMIT_EXCEEDED', message: string) {
    super(message);
    this.name = 'CsvLimitError';
  }
}

export type CsvImportOptions = {
  delimiter?: ',' | ';' | '\t';
  hasHeader?: boolean;
  /** Default false: strings starting with =, @, or non-numeric +/- stay literal text. */
  importFormulas?: boolean;
};

/** Parses RFC 4180 CSV text into a 2D string matrix, enforcing byte/row/col/cell limits. */
export function parseCsvMatrix(rawInput: string, opts: { delimiter?: ',' | ';' | '\t' } = {}): string[][] {
  if (Buffer.byteLength(rawInput, 'utf8') > SHEET_LIMITS.maxCsvImportBytes) {
    throw new CsvLimitError('PAYLOAD_TOO_LARGE', `CSV exceeds ${SHEET_LIMITS.maxCsvImportBytes} bytes`);
  }
  const delimiter = opts.delimiter ?? ',';
  // Strip optional UTF-8 BOM
  const text = rawInput.startsWith('\uFEFF') ? rawInput.slice(1) : rawInput;
  if (text.length === 0) return [];

  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  const pushRow = () => {
    if (row.length > SHEET_LIMITS.maxCols) {
      throw new CsvLimitError('SHEET_LIMIT_EXCEEDED', `CSV exceeds ${SHEET_LIMITS.maxCols} columns`);
    }
    rows.push(row);
    if (rows.length > SHEET_LIMITS.maxRows + 1) {
      throw new CsvLimitError('SHEET_LIMIT_EXCEEDED', `CSV exceeds ${SHEET_LIMITS.maxRows} rows`);
    }
    row = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field === '') {
      inQuotes = true;
    } else if (ch === delimiter) {
      if (field.length > SHEET_LIMITS.maxCellChars) {
        throw new CsvLimitError('SHEET_LIMIT_EXCEEDED', `CSV cell exceeds ${SHEET_LIMITS.maxCellChars} characters`);
      }
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      if (field.length > SHEET_LIMITS.maxCellChars) {
        throw new CsvLimitError('SHEET_LIMIT_EXCEEDED', `CSV cell exceeds ${SHEET_LIMITS.maxCellChars} characters`);
      }
      row.push(field);
      field = '';
      pushRow();
    } else if (ch === '\n') {
      if (field.length > SHEET_LIMITS.maxCellChars) {
        throw new CsvLimitError('SHEET_LIMIT_EXCEEDED', `CSV cell exceeds ${SHEET_LIMITS.maxCellChars} characters`);
      }
      row.push(field);
      field = '';
      pushRow();
    } else {
      field += ch;
    }
  }

  if (field !== '' || row.length > 0) {
    if (field.length > SHEET_LIMITS.maxCellChars) {
      throw new CsvLimitError('SHEET_LIMIT_EXCEEDED', `CSV cell exceeds ${SHEET_LIMITS.maxCellChars} characters`);
    }
    row.push(field);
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

function inferColumnMeta(name: string, samples: readonly string[]): ColumnMeta {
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

    const curMatch = /^([$€£₹¥])/.exec(s);
    if (curMatch) {
      const code = CURRENCY_PREFIX_TO_CODE[curMatch[1]!];
      if (!detectedCurrency) detectedCurrency = code;
      else if (detectedCurrency !== code) allNumber = false;
    }
    const cleaned = s.replace(/^[$€£₹¥]/, '').replace(/,/g, '');
    if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(cleaned)) allNumber = false;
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

/** Builds a validated `SheetSnapshotV1` from CSV text (never evaluates untrusted formulas unless `importFormulas: true`). */
export function csvToSheetSnapshot(rawCsv: string, opts: CsvImportOptions = {}): SheetSnapshotV1 {
  const matrix = parseCsvMatrix(rawCsv, { delimiter: opts.delimiter });
  const hasHeader = opts.hasHeader ?? true;
  const importFormulas = opts.importFormulas ?? false;

  const colCount = Math.max(1, Math.min(SHEET_LIMITS.maxCols, matrix.reduce((m, r) => Math.max(m, r.length), 0)));
  const headerRow = hasHeader && matrix.length > 0 ? matrix[0]! : null;
  const dataRows = hasHeader ? matrix.slice(1) : matrix;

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
    const colName = headerRow?.[c]?.trim() || columnIndexToLetter(c);
    const colSamples: string[] = [];
    for (let r = 0; r < Math.min(dataRows.length, 200); r += 1) {
      const v = dataRows[r]?.[c];
      if (v !== undefined) colSamples.push(v);
    }
    colMeta[id] = inferColumnMeta(colName, colSamples);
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
          parsed = a1ToCanonical(rawStr, rows, cols);
        } else {
          // Safe literal text when importFormulas is false: prefix with space/keep non-formula?
          // Keep as string without evaluating? Wait: any string starting with '=' in cells
          // is evaluated as a formula by SheetEvaluator, so neutralize leading '=' with "'"!
          parsed = `'${rawStr}`;
        }
      } else {
        parsed = parseUserInputToRaw(rawStr, meta);
      }

      if (parsed === null) continue;
      populated += 1;
      if (populated > SHEET_LIMITS.maxPopulatedCells) {
        throw new CsvLimitError('SHEET_LIMIT_EXCEEDED', `CSV exceeds ${SHEET_LIMITS.maxPopulatedCells} populated cells`);
      }
      cells[cellKey(rowId, colId)] = parsed;
    }
  }

  return {
    meta: { formatVersion: 1, frozenRows: 1, frozenCols: 0 },
    rows,
    cols,
    colMeta,
    cells,
  };
}

const CWE_1236_DANGEROUS_START = /^[\s]*[=+\-@\t\r]/;

/** Neutralizes spreadsheet formula injection (CWE-1236) on a string cell for CSV export. */
export function neutralizeCsvCell(value: string): string {
  if (CWE_1236_DANGEROUS_START.test(value)) {
    return `'${value}`;
  }
  return value;
}

function escapeCsvField(field: string): string {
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
  const includeHeaders = opts.includeHeaders ?? true;
  const lines: string[] = [];

  if (includeHeaders) {
    const headerFields = snapshot.cols.map((colId, idx) => {
      const name = snapshot.colMeta[colId]?.name || columnIndexToLetter(idx);
      return escapeCsvField(neutralizeCsvCell(name));
    });
    lines.push(headerFields.join(','));
  }

  // Determine last non-empty row so trailing empty scaffold rows aren't dumped unnecessarily
  let lastPopulatedRow = -1;
  for (let r = snapshot.rows.length - 1; r >= 0; r -= 1) {
    const rowId = snapshot.rows[r]!;
    for (const colId of snapshot.cols) {
      const val = computed.values[cellKey(rowId, colId)];
      if (val && val.t !== 'empty') {
        lastPopulatedRow = r;
        break;
      }
    }
    if (lastPopulatedRow >= 0) break;
  }

  for (let r = 0; r <= lastPopulatedRow; r += 1) {
    const rowId = snapshot.rows[r]!;
    const fields = snapshot.cols.map((colId) => {
      const val = computed.values[cellKey(rowId, colId)];
      if (!val || val.t === 'empty') return '';
      if (val.t === 'number' && !strict) {
        // Emit clean finite number (safe from CWE-1236 even when negative, e.g. -42.5)
        const formatted = formatComputedValue(val, snapshot.colMeta[colId]);
        return escapeCsvField(CWE_1236_DANGEROUS_START.test(formatted) && snapshot.colMeta[colId]?.type !== 'currency'
          ? String(Object.is(val.v, -0) ? 0 : val.v)
          : formatted.startsWith('-$') || formatted.startsWith('-€') || formatted.startsWith('-£')
            ? String(Object.is(val.v, -0) ? 0 : val.v)
            : formatted);
      }
      return escapeCsvField(neutralizeCsvCell(val.d));
    });
    lines.push(fields.join(','));
  }

  return lines.join('\r\n') + (lines.length > 0 ? '\r\n' : '');
}

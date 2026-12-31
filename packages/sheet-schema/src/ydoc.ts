// Yjs serialization, validation, and atomic snapshot replacement for Spreadsheets v1.
import * as Y from 'yjs';
import { colIndexToLetter, isValidColId, isValidRowId, newColId, newRowId, parseCellKey } from './ids.js';
import { SHEET_LIMITS } from './limits.js';
import {
  COLUMN_TYPES,
  CURRENCY_CODES,
  DATE_FORMATS,
  type CellRawValue,
  type ColumnFormat,
  type ColumnMeta,
  type ColumnType,
  type CurrencyCode,
  type DateFormat,
  type PickListOption,
  type SheetComputedV1,
  type SheetMeta,
  type SheetSnapshotV1,
} from './types.js';

export const SHEET_META_KEY = 'sheet_meta';
export const SHEET_ROWS_KEY = 'sheet_rows';
export const SHEET_COLS_KEY = 'sheet_cols';
export const SHEET_DELETED_ROWS_KEY = 'sheet_deleted_rows';
export const SHEET_DELETED_COLS_KEY = 'sheet_deleted_cols';
export const SHEET_COL_META_KEY = 'sheet_col_meta';
export const SHEET_CELLS_KEY = 'sheet_cells';

export const SHEET_YDOC_KEYS = Object.freeze({
  meta: SHEET_META_KEY,
  rows: SHEET_ROWS_KEY,
  cols: SHEET_COLS_KEY,
  deletedRows: SHEET_DELETED_ROWS_KEY,
  deletedCols: SHEET_DELETED_COLS_KEY,
  colMeta: SHEET_COL_META_KEY,
  cells: SHEET_CELLS_KEY,
});

const ALLOWED_SHEET_ROOT_KEYS = new Set<string>([
  SHEET_META_KEY,
  SHEET_ROWS_KEY,
  SHEET_COLS_KEY,
  SHEET_DELETED_ROWS_KEY,
  SHEET_DELETED_COLS_KEY,
  SHEET_COL_META_KEY,
  SHEET_CELLS_KEY,
  'deft_meta',
]);

const COLUMN_TYPE_SET = new Set<string>(COLUMN_TYPES);
const CURRENCY_SET = new Set<string>(CURRENCY_CODES);
const DATE_FORMAT_SET = new Set<string>(DATE_FORMATS);

export type SheetValidationCode =
  | 'INVALID_SHEET'
  | 'ROW_LIMIT_EXCEEDED'
  | 'COL_LIMIT_EXCEEDED'
  | 'CELL_LIMIT_EXCEEDED'
  | 'CELL_TOO_LONG'
  | 'FORMULA_TOO_LONG';

export class SheetValidationError extends Error {
  constructor(readonly code: SheetValidationCode, message: string) {
    super(message);
    this.name = 'SheetValidationError';
  }
}

/** The character U+0000. The database stores no text that holds it, so a sheet takes none. */
const NULL_CHARACTER = '\u0000';
export const withoutNullCharacters = (text: string): string => text.replaceAll(NULL_CHARACTER, '');
/** Whether any text in `value`, however deep, holds U+0000. */
export function holdsNullCharacter(value: unknown): boolean {
  if (typeof value === 'string') return value.includes(NULL_CHARACTER);
  return typeof value === 'object' && value !== null && Object.values(value).some(holdsNullCharacter);
}
function refuseNullCharacter(text: string): void {
  if (holdsNullCharacter(text)) throw new SheetValidationError('INVALID_SHEET', 'Text in a spreadsheet can\'t hold the character U+0000');
}

/** True for a plain object: only its own keys are stored, so a value may not take any from a prototype. */
const isRecord = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const prototype: unknown = Object.getPrototypeOf(v);
  return prototype === Object.prototype || prototype === null;
};

/** Default column metadata for a column at 0-based `index`. */
export function defaultColumnMeta(index: number): ColumnMeta {
  return {
    name: colIndexToLetter(index),
    type: 'auto',
    width: SHEET_LIMITS.defaultColWidth,
  };
}

/** Creates a blank v1 spreadsheet snapshot (default 100 rows × 10 columns). */
export function createEmptySheetSnapshot(
  rowCount: number = SHEET_LIMITS.defaultRows,
  colCount: number = SHEET_LIMITS.defaultCols,
): SheetSnapshotV1 {
  if (!Number.isInteger(rowCount) || rowCount < 1 || rowCount > SHEET_LIMITS.maxRows) {
    throw new SheetValidationError('ROW_LIMIT_EXCEEDED', `Row count must be between 1 and ${SHEET_LIMITS.maxRows}`);
  }
  if (!Number.isInteger(colCount) || colCount < 1 || colCount > SHEET_LIMITS.maxCols) {
    throw new SheetValidationError('COL_LIMIT_EXCEEDED', `Column count must be between 1 and ${SHEET_LIMITS.maxCols}`);
  }
  const rowSet = new Set<string>();
  const rows: string[] = [];
  for (let r = 0; r < rowCount; r += 1) {
    const id = newRowId(rowSet);
    rowSet.add(id);
    rows.push(id);
  }
  const colSet = new Set<string>();
  const cols: string[] = [];
  const colMeta: Record<string, ColumnMeta> = Object.create(null);
  for (let c = 0; c < colCount; c += 1) {
    const id = newColId(colSet);
    colSet.add(id);
    cols.push(id);
    colMeta[id] = defaultColumnMeta(c);
  }
  return {
    meta: { formatVersion: 1, frozenRows: 1, frozenCols: 0 },
    rows,
    cols,
    colMeta: { ...colMeta },
    cells: {},
  };
}

export function createEmptySheetComputed(now: Date = new Date()): SheetComputedV1 {
  return {
    formatVersion: 1,
    computedAt: now.toISOString(),
    hasVolatile: false,
    values: {},
  };
}

function normalizeColumnFormat(raw: unknown): ColumnFormat | undefined {
  if (!isRecord(raw)) return undefined;
  const out: ColumnFormat = {};
  if (typeof raw.decimals === 'number' && Number.isInteger(raw.decimals) && raw.decimals >= 0 && raw.decimals <= 8) {
    out.decimals = raw.decimals;
  }
  if (typeof raw.currency === 'string' && CURRENCY_SET.has(raw.currency)) {
    out.currency = raw.currency as CurrencyCode;
  }
  if (typeof raw.thousands === 'boolean') {
    out.thousands = raw.thousands;
  }
  if (typeof raw.dateFormat === 'string' && DATE_FORMAT_SET.has(raw.dateFormat)) {
    out.dateFormat = raw.dateFormat as DateFormat;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeOptions(raw: unknown): PickListOption[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  if (raw.length > SHEET_LIMITS.maxSelectOptions) {
    throw new SheetValidationError('INVALID_SHEET', `A pick-list column may have at most ${SHEET_LIMITS.maxSelectOptions} options`);
  }
  const seen = new Set<string>();
  const out: PickListOption[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.label !== 'string') continue;
    refuseNullCharacter(item.id + item.label);
    const id = item.id.trim().slice(0, 64);
    const label = item.label.trim().slice(0, SHEET_LIMITS.maxLabelChars);
    if (!id || !label || seen.has(id)) continue;
    seen.add(id);
    const opt: PickListOption = { id, label };
    if (typeof item.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(item.color)) opt.color = item.color;
    out.push(opt);
  }
  return out;
}

export function normalizeColumnMeta(raw: unknown, fallbackIndex: number): ColumnMeta {
  if (!isRecord(raw)) return defaultColumnMeta(fallbackIndex);
  if (typeof raw.name === 'string') refuseNullCharacter(raw.name);
  const name = typeof raw.name === 'string' && raw.name.trim().length > 0
    ? raw.name.trim().slice(0, SHEET_LIMITS.maxLabelChars)
    : colIndexToLetter(fallbackIndex);
  const type: ColumnType = typeof raw.type === 'string' && COLUMN_TYPE_SET.has(raw.type)
    ? (raw.type as ColumnType)
    : 'auto';
  const rawWidth = typeof raw.width === 'number' && Number.isFinite(raw.width)
    ? Math.round(raw.width)
    : SHEET_LIMITS.defaultColWidth;
  const width = Math.min(SHEET_LIMITS.maxColWidth, Math.max(SHEET_LIMITS.minColWidth, rawWidth));
  const format = normalizeColumnFormat(raw.format);
  const options = type === 'select' ? (normalizeOptions(raw.options) ?? []) : undefined;
  return {
    name,
    type,
    width,
    ...(raw.csvHeader === true ? { csvHeader: true } : {}),
    ...(format ? { format } : {}),
    ...(options !== undefined ? { options } : {}),
  };
}

/** Validates a raw cell primitive; returns null for empty values (`""`, `null`, `undefined`). */
export function normalizeCellRawValue(value: unknown): CellRawValue | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new SheetValidationError('INVALID_SHEET', 'Cell numbers must be finite');
    return value;
  }
  if (typeof value === 'string') {
    if (value.length === 0) return null;
    refuseNullCharacter(value);
    if (value.startsWith('=')) {
      if (value.length > SHEET_LIMITS.maxFormulaChars) {
        throw new SheetValidationError('FORMULA_TOO_LONG', `Formula exceeds ${SHEET_LIMITS.maxFormulaChars} characters`);
      }
    } else if (value.length > SHEET_LIMITS.maxCellChars) {
      throw new SheetValidationError('CELL_TOO_LONG', `Cell text exceeds ${SHEET_LIMITS.maxCellChars} characters`);
    }
    return value;
  }
  throw new SheetValidationError('INVALID_SHEET', 'Cell value must be a string, finite number, or boolean');
}

/** Validates and normalizes an untrusted snapshot object against all v1 limits. */
export function validateSheetSnapshot(input: unknown, options: { allowOverCellCap?: boolean } = {}): SheetSnapshotV1 {
  if (!isRecord(input)) throw new SheetValidationError('INVALID_SHEET', 'Spreadsheet snapshot must be an object');
  if (!Array.isArray(input.rows) || !Array.isArray(input.cols)) {
    throw new SheetValidationError('INVALID_SHEET', 'Spreadsheet snapshot must include rows and cols arrays');
  }
  if (input.rows.length > SHEET_LIMITS.maxRows) {
    throw new SheetValidationError('ROW_LIMIT_EXCEEDED', `Spreadsheet cannot exceed ${SHEET_LIMITS.maxRows} rows`);
  }
  if (input.cols.length > SHEET_LIMITS.maxCols) {
    throw new SheetValidationError('COL_LIMIT_EXCEEDED', `Spreadsheet cannot exceed ${SHEET_LIMITS.maxCols} columns`);
  }

  const rowSet = new Set<string>();
  const rows: string[] = [];
  for (const r of input.rows) {
    if (!isValidRowId(r) || rowSet.has(r)) {
      throw new SheetValidationError('INVALID_SHEET', 'Invalid or duplicate row ID');
    }
    rowSet.add(r);
    rows.push(r);
  }

  const colSet = new Set<string>();
  const cols: string[] = [];
  for (const c of input.cols) {
    if (!isValidColId(c) || colSet.has(c)) {
      throw new SheetValidationError('INVALID_SHEET', 'Invalid or duplicate column ID');
    }
    colSet.add(c);
    cols.push(c);
  }

  const rawMeta = isRecord(input.meta) ? input.meta : {};
  const frozenRows = typeof rawMeta.frozenRows === 'number' && Number.isInteger(rawMeta.frozenRows)
    ? Math.max(0, Math.min(rows.length, Math.min(20, rawMeta.frozenRows)))
    : 1;
  const frozenCols = typeof rawMeta.frozenCols === 'number' && Number.isInteger(rawMeta.frozenCols)
    ? Math.max(0, Math.min(cols.length, Math.min(10, rawMeta.frozenCols)))
    : 0;
  const meta: SheetMeta = { formatVersion: 1, frozenRows, frozenCols };

  const rawColMeta = isRecord(input.colMeta) ? input.colMeta : {};
  const colMeta: Record<string, ColumnMeta> = {};
  for (let i = 0; i < cols.length; i += 1) {
    const colId = cols[i]!;
    colMeta[colId] = normalizeColumnMeta(Object.hasOwn(rawColMeta, colId) ? rawColMeta[colId] : undefined, i);
  }

  const rawCells = isRecord(input.cells) ? input.cells : {};
  const cells: Record<string, CellRawValue> = {};
  let populated = 0;
  for (const [key, raw] of Object.entries(rawCells)) {
    const parsed = parseCellKey(key);
    if (!parsed || !rowSet.has(parsed.rowId) || !colSet.has(parsed.colId)) continue;
    const normalized = normalizeCellRawValue(raw);
    if (normalized === null) continue;
    populated += 1;
    if (!options.allowOverCellCap && populated > SHEET_LIMITS.maxPopulatedCells) {
      throw new SheetValidationError(
        'CELL_LIMIT_EXCEEDED',
        `Spreadsheet cannot exceed ${SHEET_LIMITS.maxPopulatedCells} populated cells`,
      );
    }
    cells[key] = normalized;
  }

  return { meta, rows, cols, colMeta, cells };
}

/** Fast count of live (non-tombstoned) populated cells in a spreadsheet Y.Doc (for collab size gating). */
export function countPopulatedCellsInYDoc(doc: Y.Doc): number {
  const deletedRows = doc.getMap<unknown>(SHEET_DELETED_ROWS_KEY);
  const deletedCols = doc.getMap<unknown>(SHEET_DELETED_COLS_KEY);
  const rowSet = new Set<string>();
  for (const r of doc.getArray<string>(SHEET_ROWS_KEY).toArray()) {
    if (isValidRowId(r) && deletedRows.get(r) !== true) rowSet.add(r);
  }
  const colSet = new Set<string>();
  for (const c of doc.getArray<string>(SHEET_COLS_KEY).toArray()) {
    if (isValidColId(c) && deletedCols.get(c) !== true) colSet.add(c);
  }
  const yCells = doc.getMap<CellRawValue>(SHEET_CELLS_KEY);
  let count = 0;
  yCells.forEach((value, key) => {
    if (value === null || value === undefined || value === '') return;
    const parsed = parseCellKey(key);
    if (parsed && rowSet.has(parsed.rowId) && colSet.has(parsed.colId)) count += 1;
  });
  return count;
}

/**
 * Structural-only pre-apply validator for spreadsheet Y.Docs (spec §1.4).
 * Runs on every incoming collab update before apply/broadcast without running
 * formula evaluation. Rejects disallowed root keys, invalid IDs/tombstones,
 * non-primitive or over-length cells, oversized dimensions, and (unless
 * `allowOverCellCap` is set for shrink checks) > 40,000 populated cells.
 */
const ALLOWED_COL_META_KEYS = new Set(['name', 'type', 'width', 'format', 'options', 'csvHeader']);
const ALLOWED_COL_FORMAT_KEYS = new Set(['decimals', 'currency', 'thousands', 'dateFormat']);
const ALLOWED_OPTION_KEYS = new Set(['id', 'label', 'color']);

/** Throws unless `raw` is a column metadata object this schema stores as it is, under a valid column id. */
export function assertStrictColumnMeta(colId: string, raw: unknown): void {
  if (!isValidColId(colId)) {
    throw new SheetValidationError('INVALID_SHEET', 'Invalid column ID in sheet_col_meta');
  }
  if (!isRecord(raw)) {
    throw new SheetValidationError('INVALID_SHEET', `Column metadata for ${colId} must be an object`);
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_COL_META_KEYS.has(key)) {
      throw new SheetValidationError('INVALID_SHEET', `Disallowed column metadata key: ${key}`);
    }
  }
  if (raw.csvHeader !== undefined && raw.csvHeader !== true) {
    throw new SheetValidationError('INVALID_SHEET', `Invalid CSV header marker for ${colId}`);
  }
  if (typeof raw.name !== 'string' || raw.name.trim().length === 0 || raw.name.length > SHEET_LIMITS.maxLabelChars) {
    throw new SheetValidationError('INVALID_SHEET', `Invalid column name for ${colId}`);
  }
  refuseNullCharacter(raw.name);
  if (typeof raw.type !== 'string' || !COLUMN_TYPE_SET.has(raw.type)) {
    throw new SheetValidationError('INVALID_SHEET', `Invalid column type for ${colId}`);
  }
  if (
    typeof raw.width !== 'number'
    || !Number.isInteger(raw.width)
    || raw.width < SHEET_LIMITS.minColWidth
    || raw.width > SHEET_LIMITS.maxColWidth
  ) {
    throw new SheetValidationError('INVALID_SHEET', `Invalid column width for ${colId}`);
  }
  if (raw.format !== undefined) {
    if (!isRecord(raw.format)) {
      throw new SheetValidationError('INVALID_SHEET', `Invalid column format for ${colId}`);
    }
    for (const key of Object.keys(raw.format)) {
      if (!ALLOWED_COL_FORMAT_KEYS.has(key)) {
        throw new SheetValidationError('INVALID_SHEET', `Disallowed column format key: ${key}`);
      }
    }
    if (raw.format.decimals !== undefined) {
      if (typeof raw.format.decimals !== 'number' || !Number.isInteger(raw.format.decimals) || raw.format.decimals < 0 || raw.format.decimals > 8) {
        throw new SheetValidationError('INVALID_SHEET', `Invalid decimals format for ${colId}`);
      }
    }
    if (raw.format.currency !== undefined) {
      if (typeof raw.format.currency !== 'string' || !CURRENCY_SET.has(raw.format.currency)) {
        throw new SheetValidationError('INVALID_SHEET', `Invalid currency format for ${colId}`);
      }
    }
    if (raw.format.thousands !== undefined && typeof raw.format.thousands !== 'boolean') {
      throw new SheetValidationError('INVALID_SHEET', `Invalid thousands format for ${colId}`);
    }
    if (raw.format.dateFormat !== undefined) {
      if (typeof raw.format.dateFormat !== 'string' || !DATE_FORMAT_SET.has(raw.format.dateFormat)) {
        throw new SheetValidationError('INVALID_SHEET', `Invalid dateFormat for ${colId}`);
      }
    }
  }
  if (raw.options !== undefined) {
    if (raw.type !== 'select') {
      throw new SheetValidationError('INVALID_SHEET', `Column options are only allowed on select columns (${colId})`);
    }
    if (!Array.isArray(raw.options) || raw.options.length > SHEET_LIMITS.maxSelectOptions) {
      throw new SheetValidationError('INVALID_SHEET', `Invalid options array for ${colId}`);
    }
    const seen = new Set<string>();
    for (const item of raw.options) {
      if (!isRecord(item)) {
        throw new SheetValidationError('INVALID_SHEET', `Invalid pick-list option for ${colId}`);
      }
      for (const key of Object.keys(item)) {
        if (!ALLOWED_OPTION_KEYS.has(key)) {
          throw new SheetValidationError('INVALID_SHEET', `Disallowed pick-list option key: ${key}`);
        }
      }
      if (typeof item.id !== 'string' || item.id.trim().length === 0 || item.id.length > 64 || seen.has(item.id)) {
        throw new SheetValidationError('INVALID_SHEET', `Invalid or duplicate pick-list option id for ${colId}`);
      }
      seen.add(item.id);
      if (typeof item.label !== 'string' || item.label.trim().length === 0 || item.label.length > SHEET_LIMITS.maxLabelChars) {
        throw new SheetValidationError('INVALID_SHEET', `Invalid pick-list option label for ${colId}`);
      }
      refuseNullCharacter(item.id + item.label);
      if (item.color !== undefined && (typeof item.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(item.color))) {
        throw new SheetValidationError('INVALID_SHEET', `Invalid pick-list option color for ${colId}`);
      }
    }
  }
}

/**
 * Takes U+0000 out of a sheet that was stored with it, so that it can be read and changed. This changes the sheet itself:
 * a change compares what it read with what the sheet holds. Every reader of a stored state calls this first.
 */
export function removeNullCharacters(doc: Y.Doc, origin?: unknown): void {
  const yCells = doc.getMap<unknown>(SHEET_CELLS_KEY);
  const yColMeta = doc.getMap<unknown>(SHEET_COL_META_KEY);
  const cells: Array<[string, string]> = [];
  yCells.forEach((value, key) => {
    if (typeof value === 'string' && holdsNullCharacter(value)) cells.push([key, withoutNullCharacters(value)]);
  });
  const columns: Array<[string, unknown]> = [];
  const places = doc.getArray<string>(SHEET_COLS_KEY);
  yColMeta.forEach((value, key) => {
    if (!holdsNullCharacter(value)) return;
    const clean: unknown = JSON.parse(JSON.stringify(value), (_key, part: unknown) => (typeof part === 'string' ? withoutNullCharacters(part) : part));
    // A name with nothing left in it becomes the letter of the column's place.
    columns.push([key, normalizeColumnMeta(clean, Math.max(0, places.toArray().indexOf(key)))]);
  });
  if (cells.length === 0 && columns.length === 0) return;
  doc.transact(() => {
    for (const [key, value] of cells) {
      if (value === '') yCells.delete(key);
      else yCells.set(key, value);
    }
    for (const [key, value] of columns) yColMeta.set(key, value);
  }, origin);
}

function validateAndExtractSheetInternal<Extract extends boolean>(
  doc: Y.Doc,
  options: { allowOverCellCap?: boolean },
  extract: Extract,
): Extract extends true ? { snapshot: SheetSnapshotV1; populatedCells: number } : { populatedCells: number } {
  for (const [rootKey, sharedType] of doc.share.entries()) {
    if (ALLOWED_SHEET_ROOT_KEYS.has(rootKey)) continue;
    // Reject any non-allowlisted shared type that holds content (e.g. TipTap XmlFragment or rogue map).
    if (sharedType._length > 0 || sharedType._start !== null || sharedType._map.size > 0) {
      throw new SheetValidationError('INVALID_SHEET', `Disallowed Y.Doc root key: ${rootKey}`);
    }
  }

  const yMeta = doc.getMap<unknown>(SHEET_META_KEY);
  yMeta.forEach((val, key) => {
    if (key !== 'formatVersion' && key !== 'frozenRows' && key !== 'frozenCols') {
      throw new SheetValidationError('INVALID_SHEET', `Disallowed sheet_meta key: ${key}`);
    }
    if (typeof val !== 'number' || !Number.isInteger(val)) {
      throw new SheetValidationError('INVALID_SHEET', `Invalid sheet_meta value for ${key}`);
    }
  });
  const formatVersion = yMeta.get('formatVersion');
  if (formatVersion !== 1) {
    throw new SheetValidationError('INVALID_SHEET', 'sheet_meta.formatVersion must be 1');
  }
  const rawFrozenRows = yMeta.get('frozenRows');
  if (typeof rawFrozenRows !== 'number' || !Number.isInteger(rawFrozenRows) || rawFrozenRows < 0 || rawFrozenRows > 20) {
    throw new SheetValidationError('INVALID_SHEET', 'sheet_meta.frozenRows must be an integer between 0 and 20');
  }
  const rawFrozenCols = yMeta.get('frozenCols');
  if (typeof rawFrozenCols !== 'number' || !Number.isInteger(rawFrozenCols) || rawFrozenCols < 0 || rawFrozenCols > 10) {
    throw new SheetValidationError('INVALID_SHEET', 'sheet_meta.frozenCols must be an integer between 0 and 10');
  }

  const yDeletedRows = doc.getMap<unknown>(SHEET_DELETED_ROWS_KEY);
  yDeletedRows.forEach((val, key) => {
    if (!isValidRowId(key) || val !== true) {
      throw new SheetValidationError('INVALID_SHEET', 'Invalid deleted row tombstone');
    }
  });
  const yDeletedCols = doc.getMap<unknown>(SHEET_DELETED_COLS_KEY);
  yDeletedCols.forEach((val, key) => {
    if (!isValidColId(key) || val !== true) {
      throw new SheetValidationError('INVALID_SHEET', 'Invalid deleted column tombstone');
    }
  });

  // Strictly validate every stored column metadata entry (including orphaned/tombstoned columns)
  // before normalization so malformed objects cannot stay admitted in the Y.Doc.
  const yColMeta = doc.getMap<unknown>(SHEET_COL_META_KEY);
  yColMeta.forEach((val, key) => {
    assertStrictColumnMeta(key, val);
  });

  const { rows, cols } = yDocSheetAxes(doc);
  const rowSet = new Set(rows);
  const colSet = new Set(cols);

  const allowOverCellCap = options.allowOverCellCap === true;
  const cells: Record<string, CellRawValue> | null = extract ? {} : null;
  let populated = 0;

  // Validate every stored cell key & primitive even if its row/col is tombstoned or orphaned,
  // and extract live cells in the exact same single pass.
  const yCells = doc.getMap<unknown>(SHEET_CELLS_KEY);
  yCells.forEach((val, key) => {
    const parsed = parseCellKey(key);
    if (!parsed) {
      throw new SheetValidationError('INVALID_SHEET', 'Invalid cell key in sheet_cells');
    }
    const normalized = normalizeCellRawValue(val);
    if (normalized === null) return;
    if (!rowSet.has(parsed.rowId) || !colSet.has(parsed.colId)) return;
    populated += 1;
    if (!allowOverCellCap && populated > SHEET_LIMITS.maxPopulatedCells) {
      throw new SheetValidationError(
        'CELL_LIMIT_EXCEEDED',
        `Spreadsheet cannot exceed ${SHEET_LIMITS.maxPopulatedCells} populated cells`,
      );
    }
    if (cells) cells[key] = normalized;
  });

  if (!extract) {
    return { populatedCells: populated } as Extract extends true
      ? { snapshot: SheetSnapshotV1; populatedCells: number }
      : { populatedCells: number };
  }

  const colMeta: Record<string, ColumnMeta> = {};
  for (let i = 0; i < cols.length; i += 1) {
    const colId = cols[i]!;
    colMeta[colId] = normalizeColumnMeta(yColMeta.has(colId) ? yColMeta.get(colId) : undefined, i);
  }
  const meta: SheetMeta = {
    formatVersion: 1,
    frozenRows: Math.max(0, Math.min(rows.length, rawFrozenRows)),
    frozenCols: Math.max(0, Math.min(cols.length, rawFrozenCols)),
  };
  return {
    snapshot: { meta, rows, cols, colMeta, cells: cells! },
    populatedCells: populated,
  } as Extract extends true
    ? { snapshot: SheetSnapshotV1; populatedCells: number }
    : { populatedCells: number };
}

/** Validates a spreadsheet Y.Doc and extracts a normalized `SheetSnapshotV1` in a single pass. */
export function validateAndExtractSheet(
  doc: Y.Doc,
  options: { allowOverCellCap?: boolean } = {},
): { snapshot: SheetSnapshotV1; populatedCells: number } {
  return validateAndExtractSheetInternal(doc, options, true);
}

export function validateSheetYDoc(doc: Y.Doc, options: { allowOverCellCap?: boolean } = {}): { populatedCells: number } {
  return validateAndExtractSheetInternal(doc, options, false);
}

/** Builds a fresh Y.Doc from a validated `SheetSnapshotV1`. */
export function sheetToYDoc(snapshot: SheetSnapshotV1): Y.Doc {
  const valid = validateSheetSnapshot(snapshot);
  const doc = new Y.Doc();
  applyValidatedSnapshotToYDoc(doc, valid);
  return doc;
}

/**
 * The row and column ids of a spreadsheet `Y.Doc` in order, without the
 * deleted ones: `yDocToSheet`'s rows and cols, without reading a cell. Throws
 * where it would for them.
 */
export function yDocSheetAxes(doc: Y.Doc): { rows: string[]; cols: string[] } {
  const yRows = doc.getArray<string>(SHEET_ROWS_KEY);
  const yCols = doc.getArray<string>(SHEET_COLS_KEY);
  const yDeletedRows = doc.getMap<unknown>(SHEET_DELETED_ROWS_KEY);
  const yDeletedCols = doc.getMap<unknown>(SHEET_DELETED_COLS_KEY);

  // Exclude tombstoned IDs (so delayed socket deletes never resurrect across server sort)
  // and deduplicate defensively if concurrent Yjs merges ever produce duplicates.
  const rows: string[] = [];
  const rowSet = new Set<string>();
  for (const r of yRows.toArray()) {
    if (!isValidRowId(r)) {
      throw new SheetValidationError('INVALID_SHEET', 'Invalid row ID in sheet_rows');
    }
    if (yDeletedRows.get(r) === true) continue;
    if (!rowSet.has(r)) {
      rowSet.add(r);
      rows.push(r);
    }
  }
  const cols: string[] = [];
  const colSet = new Set<string>();
  for (const c of yCols.toArray()) {
    if (!isValidColId(c)) {
      throw new SheetValidationError('INVALID_SHEET', 'Invalid column ID in sheet_cols');
    }
    if (yDeletedCols.get(c) === true) continue;
    if (!colSet.has(c)) {
      colSet.add(c);
      cols.push(c);
    }
  }
  if (rows.length > SHEET_LIMITS.maxRows) {
    throw new SheetValidationError('ROW_LIMIT_EXCEEDED', `Spreadsheet cannot exceed ${SHEET_LIMITS.maxRows} rows`);
  }
  if (cols.length > SHEET_LIMITS.maxCols) {
    throw new SheetValidationError('COL_LIMIT_EXCEEDED', `Spreadsheet cannot exceed ${SHEET_LIMITS.maxCols} columns`);
  }
  return { rows, cols };
}

/** Extracts and validates a `SheetSnapshotV1` from a live `Y.Doc`, excluding tombstoned rows/cols. */
export function yDocToSheet(doc: Y.Doc, options: { allowOverCellCap?: boolean } = {}): SheetSnapshotV1 {
  const yMeta = doc.getMap<unknown>(SHEET_META_KEY);
  const yColMeta = doc.getMap<unknown>(SHEET_COL_META_KEY);
  const yCells = doc.getMap<unknown>(SHEET_CELLS_KEY);
  const { rows, cols } = yDocSheetAxes(doc);
  const rowSet = new Set(rows);
  const colSet = new Set(cols);

  const rawFrozenRows = yMeta.get('frozenRows');
  const rawFrozenCols = yMeta.get('frozenCols');
  const frozenRows = typeof rawFrozenRows === 'number' && Number.isInteger(rawFrozenRows)
    ? Math.max(0, Math.min(rows.length, Math.min(20, rawFrozenRows)))
    : 1;
  const frozenCols = typeof rawFrozenCols === 'number' && Number.isInteger(rawFrozenCols)
    ? Math.max(0, Math.min(cols.length, Math.min(10, rawFrozenCols)))
    : 0;
  const meta: SheetMeta = { formatVersion: 1, frozenRows, frozenCols };

  const colMeta: Record<string, ColumnMeta> = {};
  for (let i = 0; i < cols.length; i += 1) {
    const colId = cols[i]!;
    colMeta[colId] = normalizeColumnMeta(yColMeta.has(colId) ? yColMeta.get(colId) : undefined, i);
  }

  const allowOverCellCap = options.allowOverCellCap === true;
  const cells: Record<string, CellRawValue> = {};
  let populated = 0;
  yCells.forEach((val, key) => {
    const parsed = parseCellKey(key);
    if (!parsed) throw new SheetValidationError('INVALID_SHEET', 'Invalid cell key in sheet_cells');
    if (!rowSet.has(parsed.rowId) || !colSet.has(parsed.colId)) return;
    const normalized = normalizeCellRawValue(val);
    if (normalized === null) return;
    populated += 1;
    if (!allowOverCellCap && populated > SHEET_LIMITS.maxPopulatedCells) {
      throw new SheetValidationError(
        'CELL_LIMIT_EXCEEDED',
        `Spreadsheet cannot exceed ${SHEET_LIMITS.maxPopulatedCells} populated cells`,
      );
    }
    cells[key] = normalized;
  });

  return { meta, rows, cols, colMeta, cells };
}

function applyValidatedSnapshotToYDoc(doc: Y.Doc, valid: SheetSnapshotV1, origin?: unknown): void {
  doc.transact(() => {
    const yMeta = doc.getMap<unknown>(SHEET_META_KEY);
    yMeta.set('formatVersion', 1);
    yMeta.set('frozenRows', valid.meta.frozenRows);
    yMeta.set('frozenCols', valid.meta.frozenCols);

    const yDeletedRows = doc.getMap<boolean>(SHEET_DELETED_ROWS_KEY);
    for (const rowId of valid.rows) {
      if (yDeletedRows.has(rowId)) yDeletedRows.delete(rowId);
    }
    const yDeletedCols = doc.getMap<boolean>(SHEET_DELETED_COLS_KEY);
    for (const colId of valid.cols) {
      if (yDeletedCols.has(colId)) yDeletedCols.delete(colId);
    }

    const yRows = doc.getArray<string>(SHEET_ROWS_KEY);
    if (yRows.length > 0) yRows.delete(0, yRows.length);
    if (valid.rows.length > 0) yRows.push(valid.rows);

    const yCols = doc.getArray<string>(SHEET_COLS_KEY);
    if (yCols.length > 0) yCols.delete(0, yCols.length);
    if (valid.cols.length > 0) yCols.push(valid.cols);

    const yColMeta = doc.getMap<ColumnMeta>(SHEET_COL_META_KEY);
    const keepCols = new Set(valid.cols);
    for (const existingKey of Array.from(yColMeta.keys())) {
      if (!keepCols.has(existingKey)) yColMeta.delete(existingKey);
    }
    for (const colId of valid.cols) {
      yColMeta.set(colId, valid.colMeta[colId]!);
    }

    const yCells = doc.getMap<CellRawValue>(SHEET_CELLS_KEY);
    for (const existingKey of Array.from(yCells.keys())) {
      if (!Object.hasOwn(valid.cells, existingKey)) yCells.delete(existingKey);
    }
    for (const [key, val] of Object.entries(valid.cells)) {
      if (yCells.get(key) !== val) yCells.set(key, val);
    }
  }, origin);
}

/** Replaces the full contents of `doc` with `snapshot` in ONE atomic Yjs transaction,
 * clearing tombstones for any IDs restored by `snapshot`. */
export function applySheetSnapshotToYDoc(doc: Y.Doc, snapshot: SheetSnapshotV1, origin?: unknown): void {
  const valid = validateSheetSnapshot(snapshot);
  applyValidatedSnapshotToYDoc(doc, valid, origin);
}

/** Encodes a spreadsheet Y.Doc as a binary update. */
export function encodeSheetYDoc(doc: Y.Doc): Uint8Array {
  return Y.encodeStateAsUpdate(doc);
}

// Canonical aliases used across api/web packages.
export const createEmptySnapshot = createEmptySheetSnapshot;
export const snapshotToYDoc = sheetToYDoc;
export const yDocToSnapshot = yDocToSheet;
export const applySnapshotToYDoc = applySheetSnapshotToYDoc;

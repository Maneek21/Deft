// Canonical TypeScript types for Drive Spreadsheets v1 (spec §1.3, §2).

export const COLUMN_TYPES = ['auto', 'text', 'number', 'currency', 'date', 'checkbox', 'select'] as const;
export type ColumnType = (typeof COLUMN_TYPES)[number];

export const CURRENCY_CODES = ['USD', 'EUR', 'GBP', 'INR', 'JPY', 'CAD', 'AUD'] as const;
export type CurrencyCode = (typeof CURRENCY_CODES)[number];

export const DATE_FORMATS = ['YYYY-MM-DD', 'MMM D, YYYY', 'MM/DD/YYYY'] as const;
export type DateFormat = (typeof DATE_FORMATS)[number];

export type ColumnFormat = {
  decimals?: number;
  currency?: CurrencyCode;
  thousands?: boolean;
  dateFormat?: DateFormat;
};

export type PickListOption = {
  id: string;
  label: string;
  color?: string;
};

export type ColumnMeta = {
  /** A CSV header supplied the same name as the generated column letter. */
  csvHeader?: true;
  name: string;
  type: ColumnType;
  width: number;
  format?: ColumnFormat;
  options?: PickListOption[];
};

/** Raw input stored sparsely in Yjs `sheet_cells` and `snapshot_json`. Empty
 * cells are absent (deleted), never stored as "" or null. Formulas begin with "=". */
export type CellRawValue = string | number | boolean;

export type SheetMeta = {
  formatVersion: 1;
  frozenRows: number;
  frozenCols: number;
};

/** Canonical raw workbook snapshot stored in `document_spreadsheets.snapshot_json`
 * and inside `document_versions.content_json` under `{ format: 'sheet.v1', sheet }`. */
export type SheetSnapshotV1 = {
  meta: SheetMeta;
  rows: string[];
  cols: string[];
  colMeta: Record<string, ColumnMeta>;
  cells: Record<string, CellRawValue>;
};

export const SHEET_ERROR_CODES = [
  '#DIV/0!',
  '#VALUE!',
  '#REF!',
  '#NAME?',
  '#N/A',
  '#NUM!',
  '#CYCLE!',
  '#LIMIT!',
  '#PARSE!',
] as const;

export type SheetErrorCode = (typeof SHEET_ERROR_CODES)[number];

/** Evaluated value for a single cell (stored in `computed_json`, never in Yjs). */
export type ComputedCellValue =
  | { t: 'empty'; d: '' }
  | { t: 'number'; v: number; d: string }
  | { t: 'string'; v: string; d: string }
  | { t: 'boolean'; v: boolean; d: string }
  | { t: 'error'; e: SheetErrorCode; d: SheetErrorCode };

/** Derived evaluation cache stored in `document_spreadsheets.computed_json`. */
export type SheetComputedV1 = {
  formatVersion: 1;
  computedAt: string;
  hasVolatile: boolean;
  values: Record<string, ComputedCellValue>;
  /**
   * The calculation stopped before it reached every formula: at its time limit, or at its limit of steps. The formulas
   * it did not reach read '#LIMIT!'. Absent when it finished, also when a formula's own result is '#LIMIT!'.
   */
  incomplete?: 'time' | 'steps';
};

/** Envelope stored in `document_versions.content_json` for spreadsheet versions. */
export type SheetVersionEnvelopeV1 =
  | { format: 'sheet.v1'; sheet: SheetSnapshotV1; removed?: false }
  | { format: 'sheet.v1'; removed: true };

/** Stable anchor stored in `document_comments.anchor` for spreadsheet threads (server-derived member sets). */
export type SheetCommentAnchor = {
  kind: 'sheet_range';
  startRowId: string;
  endRowId: string;
  startColId: string;
  endColId: string;
  rowIds: string[];
  colIds: string[];
  label: string;
};

/** Reversible leading-apostrophe literal vs. formula helpers (spec §1.3, §9.1). */
export function isFormulaRaw(raw: CellRawValue | null | undefined): raw is string {
  return typeof raw === 'string' && raw.startsWith('=');
}

export function isEscapedLiteralRaw(raw: CellRawValue | null | undefined): raw is string {
  return typeof raw === 'string' && raw.startsWith("'");
}

/** Encodes a literal string so strings beginning with `=` or `'` are never parsed as formulas. */
export function escapeLiteralCell(text: string): string {
  return text.startsWith('=') || text.startsWith("'") ? `'${text}` : text;
}

/** Returns the display/evaluation string for a literal cell value (stripping a single leading `'`). */
export function unescapeLiteralCell(raw: string): string {
  return raw.startsWith("'") ? raw.slice(1) : raw;
}

// Stable 8-char base62 row/column IDs and A1 coordinate conversions.
import { SHEET_LIMITS } from './limits.js';

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const A1_CELL_RE = /^(\$?)([A-Za-z]{1,3})(\$?)([1-9][0-9]{0,5})$/;

function randomBase62(length: number): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += BASE62[bytes[i]! % 62]!;
  }
  return out;
}

/** Generates a unique 8-char stable row ID (`r` + 7 base62 chars). */
export function newRowId(existing?: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const candidate = `r${randomBase62(7)}`;
    if (!existing || !existing.has(candidate)) return candidate;
  }
  throw new Error('Could not generate unique row ID');
}
export const generateRowId = newRowId;

/** Generates a unique 8-char stable column ID (`c` + 7 base62 chars). */
export function newColId(existing?: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const candidate = `c${randomBase62(7)}`;
    if (!existing || !existing.has(candidate)) return candidate;
  }
  throw new Error('Could not generate unique column ID');
}
export const generateColId = newColId;

function isBase62Code(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

export function isValidRowId(id: unknown): id is string {
  if (typeof id !== 'string') return false;
  const len = id.length;
  if (len < 2 || len > 13 || id.charCodeAt(0) !== 114 /* 'r' */) return false;
  for (let i = 1; i < len; i += 1) {
    if (!isBase62Code(id.charCodeAt(i))) return false;
  }
  return true;
}

export function isValidColId(id: unknown): id is string {
  if (typeof id !== 'string') return false;
  const len = id.length;
  if (len < 2 || len > 13 || id.charCodeAt(0) !== 99 /* 'c' */) return false;
  for (let i = 1; i < len; i += 1) {
    if (!isBase62Code(id.charCodeAt(i))) return false;
  }
  return true;
}

export function cellKey(rowId: string, colId: string): string {
  return `${rowId}:${colId}`;
}

export function parseCellKey(key: string): { rowId: string; colId: string } | null {
  const colon = key.indexOf(':');
  if (colon < 2 || colon > 13) return null;
  const restLen = key.length - colon - 1;
  if (restLen < 2 || restLen > 13) return null;
  if (key.charCodeAt(0) !== 114 /* 'r' */ || key.charCodeAt(colon + 1) !== 99 /* 'c' */) return null;
  for (let i = 1; i < colon; i += 1) {
    if (!isBase62Code(key.charCodeAt(i))) return null;
  }
  for (let i = colon + 2; i < key.length; i += 1) {
    if (!isBase62Code(key.charCodeAt(i))) return null;
  }
  return { rowId: key.slice(0, colon), colId: key.slice(colon + 1) };
}

/** 0-based column index -> Excel column letters (`0 -> 'A'`, `25 -> 'Z'`, `26 -> 'AA'`, `49 -> 'AX'`). */
export function colIndexToLetter(index: number): string {
  if (!Number.isInteger(index) || index < 0) throw new RangeError(`Invalid column index: ${index}`);
  let n = index;
  let out = '';
  while (n >= 0) {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  }
  return out;
}
export const columnIndexToLetter = colIndexToLetter;

/** Excel column letters -> 0-based index (`'A' -> 0`, `'Z' -> 25`, `'AA' -> 26`, `'AX' -> 49`). Returns -1 on invalid input. */
export function letterToColIndex(letters: string): number {
  if (!/^[A-Za-z]{1,3}$/.test(letters)) return -1;
  const upper = letters.toUpperCase();
  let result = 0;
  for (let i = 0; i < upper.length; i += 1) {
    result = result * 26 + (upper.charCodeAt(i) - 64);
  }
  return result - 1;
}

export type ParsedA1Ref = {
  rowIndex: number;
  colIndex: number;
  absRow: boolean;
  absCol: boolean;
};

/** Parses a single A1 cell reference (`B5`, `$A$1`, `AX5000`) to 0-based indices, or null if invalid/out of v1 bounds. */
export function parseA1Ref(ref: string, maxRows: number = SHEET_LIMITS.maxRows, maxCols: number = SHEET_LIMITS.maxCols): ParsedA1Ref | null {
  const m = A1_CELL_RE.exec(ref.trim());
  if (!m) return null;
  const colIndex = letterToColIndex(m[2]!);
  const rowIndex = Number.parseInt(m[4]!, 10) - 1;
  if (colIndex < 0 || colIndex >= maxCols || rowIndex < 0 || rowIndex >= maxRows) return null;
  return {
    rowIndex,
    colIndex,
    absCol: m[1] === '$',
    absRow: m[3] === '$',
  };
}

/** Formats 0-based indices to an A1 reference string (`formatA1Ref(0, 0) === 'A1'`). */
export function formatA1Ref(rowIndex: number, colIndex: number, absRow = false, absCol = false): string {
  return `${absCol ? '$' : ''}${colIndexToLetter(colIndex)}${absRow ? '$' : ''}${rowIndex + 1}`;
}

export type ParsedA1Range = {
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
};

/** Parses an A1 cell or range (`B5` or `B5:D10`, normalizing reversed bounds) to 0-based inclusive indices. */
export function parseA1Range(range: string, maxRows: number = SHEET_LIMITS.maxRows, maxCols: number = SHEET_LIMITS.maxCols): ParsedA1Range | null {
  const parts = range.trim().split(':');
  if (parts.length === 1) {
    const single = parseA1Ref(parts[0]!, maxRows, maxCols);
    if (!single) return null;
    return { startRow: single.rowIndex, startCol: single.colIndex, endRow: single.rowIndex, endCol: single.colIndex };
  }
  if (parts.length === 2) {
    const a = parseA1Ref(parts[0]!, maxRows, maxCols);
    const b = parseA1Ref(parts[1]!, maxRows, maxCols);
    if (!a || !b) return null;
    return {
      startRow: Math.min(a.rowIndex, b.rowIndex),
      startCol: Math.min(a.colIndex, b.colIndex),
      endRow: Math.max(a.rowIndex, b.rowIndex),
      endCol: Math.max(a.colIndex, b.colIndex),
    };
  }
  return null;
}

export function formatA1Range(startRow: number, startCol: number, endRow: number, endCol: number): string {
  const from = formatA1Ref(startRow, startCol);
  if (startRow === endRow && startCol === endCol) return from;
  return `${from}:${formatA1Ref(endRow, endCol)}`;
}

// Lays the first tab of an Excel file out as a sheet, and previews it.
import * as Y from 'yjs';
import {
  cellKey,
  columnIndexToLetter,
  escapeLiteralCell,
  evaluateSheet,
  formatComputedValue,
  generateColId,
  generateRowId,
  parseUserInputToRaw,
  SHEET_LIMITS,
  snapshotToYDoc,
  unescapeLiteralCell,
  type CellRawValue,
  type ColumnMeta,
  type SheetSnapshotV1,
} from '@deft/sheet-schema';
import { COLLAB_LIMITS } from '../collab/limits.js';
import { readXlsxTab, tooMuchText, wellFormed, XlsxError, type XlsxTab, type XlsxValue } from './xlsx-reader.js';

const PREVIEW_ROWS = 8;
const PREVIEW_CELL_CHARS = 200;

const count = (n: number) => n.toLocaleString('en-US');
const counted = (n: number, one: string) => `${count(n)} ${one}${n === 1 ? '' : 's'}`;
const overLimit = (message: string) => new XlsxError('SHEET_LIMIT_EXCEEDED', message);

function plainText(value: XlsxValue): string {
  return value.t === 'boolean' ? String(value.v).toUpperCase() : String(value.v);
}

/** The type and format of a column, from what its cells are in the file. */
function columnMeta(name: string, values: readonly XlsxValue[]): ColumnMeta {
  const base = { name, width: SHEET_LIMITS.defaultColWidth };
  const typed = values.filter((v) => v.t !== 'text');
  if (typed.length === 0) {
    // Digits kept as text (007) would turn into a number when someone edits the cell.
    const wouldChange = values.some((v) => typeof v.v === 'string' && typeof parseUserInputToRaw(v.v) !== 'string');
    return { ...base, type: wouldChange ? 'text' : 'auto' };
  }
  // A few words in between ("n/a", "to be decided") leave the rest of the column what it is.
  if (typed.length * 2 < values.length) return { ...base, type: 'auto' };
  if (typed.every((v) => v.t === 'boolean')) return { ...base, type: 'checkbox' };
  if (typed.every((v) => v.t === 'date')) {
    const formats = new Set(typed.map((v) => v.t === 'date' ? v.format?.dateFormat ?? 'YYYY-MM-DD' : 'YYYY-MM-DD'));
    return { ...base, type: 'date', format: { dateFormat: formats.size === 1 ? [...formats][0]! : 'YYYY-MM-DD' } };
  }
  const formats = typed.map((v) => (v.t === 'number' ? v.format : null));
  if (formats.includes(null)) return { ...base, type: 'auto' };
  const places = formats.map((f) => f!.decimals);
  const decimals = places.includes(undefined) ? undefined : Math.max(...new Set(places as number[]));
  const thousands = formats.some((f) => f!.thousands);
  const currencies = new Set(formats.map((f) => f!.currency));
  const currency = currencies.size === 1 ? [...currencies][0] : undefined;
  return {
    ...base,
    type: currency ? 'currency' : 'number',
    format: { ...(currency ? { currency } : {}), ...(decimals === undefined ? {} : { decimals }), thousands },
  };
}

/** The tab as a sheet. Throws when a sheet can't hold it: nothing is ever cut off. */
export function tabToSnapshot(tab: XlsxTab, hasHeader: boolean): SheetSnapshotV1 {
  const first = hasHeader ? 1 : 0;
  const body = tab.cells.filter((c) => c.row >= first);
  const rowCount = tab.rowCount - first;
  const cellCount = tab.cellCount - (hasHeader ? tab.headerCount : 0);
  if (rowCount > SHEET_LIMITS.maxRows || tab.colCount > SHEET_LIMITS.maxCols || cellCount > SHEET_LIMITS.maxPopulatedCells) {
    throw overLimit(
      `The tab ${tab.name} has ${counted(rowCount, 'row')}, ${counted(tab.colCount, 'column')} and ${counted(cellCount, 'filled cell')}. `
      + `A sheet holds up to ${count(SHEET_LIMITS.maxRows)} rows, ${count(SHEET_LIMITS.maxCols)} columns and ${count(SHEET_LIMITS.maxPopulatedCells)} filled cells.`,
    );
  }

  let chars = 0;
  for (const c of tab.cells) {
    if (c.value.t !== 'text') continue;
    const length = c.value.length ?? c.value.v.length;
    const max = c.row < first ? SHEET_LIMITS.maxLabelChars : SHEET_LIMITS.maxCellChars;
    // A sheet marks text that starts with = or ' with one more character.
    if (length > max || (c.row >= first && escapeLiteralCell(c.value.v).length > max)) {
      throw overLimit(`Cell ${columnIndexToLetter(c.col)}${c.row + 1} has ${counted(length, 'character')}. `
        + (c.row < first ? `A column name holds up to ${max}.` : `A cell holds up to ${count(max)}.`));
    }
    chars += length;
  }
  if (chars > COLLAB_LIMITS.docMaxBytes) throw tooMuchText(tab.name);

  const names: string[] = new Array(tab.colCount).fill('');
  for (const c of tab.cells) if (c.row < first) names[c.col] = plainText(c.value).trim();
  const byCol: XlsxValue[][] = names.map(() => []);
  for (const c of body) byCol[c.col]!.push(c.value);

  const ids = <T extends string>(n: number, make: (taken: Set<string>) => T): T[] => {
    const taken = new Set<string>();
    return Array.from({ length: n }, () => { const id = make(taken); taken.add(id); return id; });
  };
  const rows = ids(Math.max(1, rowCount), generateRowId);
  const cols = ids(names.length, generateColId);
  const colMeta: Record<string, ColumnMeta> = {};
  cols.forEach((id, c) => {
    const letter = columnIndexToLetter(c);
    colMeta[id] = { ...columnMeta(names[c] || letter, byCol[c]!), ...(names[c] === letter ? { csvHeader: true as const } : {}) };
  });
  const cells: Record<string, CellRawValue> = {};
  for (const c of body) {
    cells[cellKey(rows[c.row - first]!, cols[c.col]!)] = c.value.t === 'text' ? escapeLiteralCell(c.value.v) : c.value.v;
  }
  // The rows the file fixes stay fixed, up to what a sheet can fix; the column names are in view anyway.
  const frozenRows = Math.max(0, Math.min(tab.frozenRows - first, rowCount, 20));
  return { meta: { formatVersion: 1, frozenRows, frozenCols: 0 }, rows, cols, colMeta, cells };
}

export type XlsxLayoutPreview =
  | { columns: string[]; rows: string[][]; row_count: number; col_count: number; cell_count: number }
  | { error: string };

export type XlsxPreview = {
  tab: string;
  left_out: { tabs: number; formulas: number; formulas_without_result: number; charts: number; pictures: number; merged: number };
  /** Hidden rows or columns hold values, which are imported too. */
  hidden_included: boolean;
  /** Percentages are imported as the numbers they stand for. */
  percent: boolean;
  /** The first rows as they would be in the sheet, with and without the first row as column names. */
  with_header: XlsxLayoutPreview;
  without_header: XlsxLayoutPreview;
};

function firstRows(snapshot: SheetSnapshotV1): XlsxLayoutPreview {
  const rows = snapshot.rows.slice(0, PREVIEW_ROWS);
  const short = (text: string) => (text.length > PREVIEW_CELL_CHARS ? `${wellFormed(text.slice(0, PREVIEW_CELL_CHARS))}…` : text);
  let hasFormula = false;
  for (const r of rows) {
    for (const c of snapshot.cols) {
      const raw = snapshot.cells[cellKey(r, c)];
      if (typeof raw === 'string' && raw.startsWith('=')) {
        hasFormula = true;
        break;
      }
    }
    if (hasFormula) break;
  }

  let formattedRows: string[][];
  if (!hasFormula) {
    formattedRows = rows.map((r) => snapshot.cols.map((c) => {
      const raw = snapshot.cells[cellKey(r, c)];
      if (raw === undefined) return '';
      const meta = snapshot.colMeta[c];
      if (typeof raw === 'number') {
        const type = meta?.type ?? 'auto';
        if (type === 'auto') {
          const n = Object.is(raw, -0) ? 0 : raw;
          return short(Number.isInteger(n) && Math.abs(n) < 1e12 ? String(n) : String(Number(n.toPrecision(12))));
        }
        return short(formatComputedValue({ t: 'number', v: raw, d: '' }, meta));
      }
      if (typeof raw === 'boolean') return raw ? 'TRUE' : 'FALSE';
      const unesc = unescapeLiteralCell(raw);
      const type = meta?.type ?? 'auto';
      if (type === 'auto' || type === 'text' || type === 'number' || type === 'currency') return short(unesc);
      return short(formatComputedValue({ t: 'string', v: unesc, d: '' }, meta));
    }));
  } else {
    const cells: SheetSnapshotV1['cells'] = {};
    for (const r of rows) {
      for (const c of snapshot.cols) {
        const key = cellKey(r, c);
        if (snapshot.cells[key] !== undefined) cells[key] = snapshot.cells[key]!;
      }
    }
    const { values } = evaluateSheet({ ...snapshot, rows, cells });
    formattedRows = rows.map((r) => snapshot.cols.map((c) => short(values[cellKey(r, c)]?.d ?? '')));
  }

  return {
    columns: snapshot.cols.map((c) => snapshot.colMeta[c]!.name),
    rows: formattedRows,
    row_count: snapshot.rows.length,
    col_count: snapshot.cols.length,
    cell_count: Object.keys(snapshot.cells).length,
  };
}

/** What importing the file would give. Writes nothing. */
export async function previewXlsx(bytes: Uint8Array, signal?: AbortSignal): Promise<XlsxPreview> {
  const tab = await readXlsxTab(bytes, signal);
  let failure: XlsxError | null = null;
  let measured = false;
  const layout = (hasHeader: boolean): XlsxLayoutPreview => {
    try {
      const snapshot = tabToSnapshot(tab, hasHeader);
      if (!measured) {
        const doc = snapshotToYDoc(snapshot);
        const size = Y.encodeStateAsUpdate(doc).byteLength;
        doc.destroy();
        if (size > COLLAB_LIMITS.docMaxBytes) throw tooMuchText(tab.name);
        measured = true;
      }
      return firstRows(snapshot);
    } catch (error) {
      if (!(error instanceof XlsxError)) throw error;
      failure = error;
      return { error: error.message };
    }
  };
  const with_header = layout(true);
  const without_header = layout(false);
  if ('error' in with_header && 'error' in without_header) throw failure!;
  return {
    tab: tab.name,
    left_out: {
      tabs: tab.otherTabs, formulas: tab.formulas, formulas_without_result: tab.formulasWithoutResult,
      charts: tab.charts, pictures: tab.pictures, merged: tab.merged,
    },
    hidden_included: tab.hasHidden,
    percent: tab.cells.some((c) => c.value.t === 'number' && c.value.format.percent === true),
    with_header,
    without_header,
  };
}

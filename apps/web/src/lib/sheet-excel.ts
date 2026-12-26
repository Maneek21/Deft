// Importing an Excel file into a sheet and exporting a sheet as one (api lib/sheet-xlsx-import.ts, sheet-xlsx-export.ts).
import { api } from './api';
import { parseExportFilename, saveBlob } from './document-export';
import { isSignedInStill } from './session-writer';

export const EXCEL_MAX_BYTES = 10 * 1024 * 1024;

export type ExcelLayout =
  | { columns: string[]; rows: string[][]; row_count: number; col_count: number; cell_count: number }
  | { error: string };

export type ExcelPreview = {
  tab: string;
  left_out: { tabs: number; formulas: number; formulas_without_result: number; charts: number; pictures: number; merged: number };
  hidden_included: boolean;
  percent: boolean;
  with_header: ExcelLayout;
  without_header: ExcelLayout;
};

type Result<T> = { ok: true; value: T } | { ok: false; message: string };

const UNREACHABLE = 'Could not reach the server. Check your connection and try again.';

async function refusal(res: Response, fallback: string): Promise<{ ok: false; message: string }> {
  const body = await res.json().catch(() => null) as { error?: unknown } | null;
  return { ok: false, message: typeof body?.error === 'string' && body.error.trim() ? body.error : fallback };
}

const counted = (n: number, one: string) => `${n.toLocaleString('en-US')} ${one}${n === 1 ? '' : 's'}`;

/** What the import leaves out or changes, one sentence each. */
export function excelImportNotes({ tab, left_out: left, hidden_included, percent }: ExcelPreview): string[] {
  const anyResult = left.formulas > left.formulas_without_result;
  const kept = left.formulas === 1 ? ' (its last result is kept)' : ' (their last results are kept)';
  const parts = [
    left.tabs > 0 && counted(left.tabs, 'other tab'),
    left.formulas > 0 && `${counted(left.formulas, 'formula')}${anyResult ? kept : ''}`,
    left.charts > 0 && counted(left.charts, 'chart'),
    left.pictures > 0 && counted(left.pictures, 'picture'),
  ].filter((part): part is string => part !== false);
  const total = left.tabs + left.formulas + left.charts + left.pictures;
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0];
  const empty = left.formulas_without_result;
  return [
    left.tabs > 0 ? `Only the first tab, ${tab}, is imported.` : `The tab ${tab} is imported.`,
    list && `${list} ${total === 1 ? 'is' : 'are'} not.`,
    empty > 0 && `${counted(empty, 'formula')} ${empty === 1 ? 'has no saved result, so its cell stays' : 'have no saved result, so their cells stay'} empty.`,
    left.merged > 0 && `${counted(left.merged, 'merged area')} ${left.merged === 1 ? 'keeps its' : 'keep their'} value in the first cell.`,
    percent && 'Percentages become plain numbers: 25% is 0.25.',
    hidden_included && 'Hidden rows and columns are imported too.',
    'Colors, comments and other formatting are not imported.',
  ].filter((note): note is string => Boolean(note));
}

const sheetPath = (documentId: string) => `/api/documents/${encodeURIComponent(documentId)}/sheet`;
const upload = (bytes: ArrayBuffer, signal?: AbortSignal): RequestInit & { once: boolean } =>
  ({ method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes, once: true, signal });

export async function previewExcelImport(documentId: string, bytes: ArrayBuffer, signal?: AbortSignal): Promise<Result<ExcelPreview>> {
  try {
    const res = await api.fetch(`${sheetPath(documentId)}/import-xlsx/preview`, upload(bytes, signal));
    if (!res.ok) return await refusal(res, 'Could not read this file right now.');
    return { ok: true, value: (await res.json() as { preview: ExcelPreview }).preview };
  } catch {
    return { ok: false, message: UNREACHABLE };
  }
}

/** Replaces the sheet with the previewed file. */
export async function importExcel(documentId: string, bytes: ArrayBuffer, hasHeader: boolean): Promise<Result<null>> {
  try {
    const res = await api.fetch(`${sheetPath(documentId)}/import-xlsx?mode=replace&has_header=${hasHeader ? 1 : 0}`, upload(bytes));
    return res.ok ? { ok: true, value: null } : await refusal(res, 'Could not import this file right now.');
  } catch {
    return { ok: false, message: 'The connection was lost. Look at the sheet before you try again: the import may have finished.' };
  }
}

export async function exportExcel(documentId: string, signal?: AbortSignal): Promise<Result<null>> {
  const session = api.getAccessToken();
  try {
    const res = await api.fetch(`${sheetPath(documentId)}/export.xlsx`, { signal });
    if (!res.ok) return await refusal(res, 'Could not export this sheet right now.');
    const file = await res.blob();
    // Not after Cancel, nor for the next person who signs in here.
    if (signal?.aborted || !isSignedInStill(session)) return { ok: true, value: null };
    saveBlob(file, parseExportFilename(res.headers.get('Content-Disposition'), 'Spreadsheet', 'xlsx'));
    return { ok: true, value: null };
  } catch {
    return { ok: false, message: UNREACHABLE };
  }
}

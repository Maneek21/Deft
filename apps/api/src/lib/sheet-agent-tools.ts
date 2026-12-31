// Agent and MCP spreadsheet helpers for Spreadsheets v1 (spec §8.1):
// - `readSheetRangeForAgent` (`read_sheet_range` / `sheet_read_range`) with
//   visibleDocumentCondition + M8 post-live-read access recheck + 2,000-cell cap.
// - `buildInitialSpreadsheetFromToolParams` for `create_document` / `document_create`
//   with `kind: 'spreadsheet'`, optional `columns`, and `initial_rows`.
// - `resolveSheetCommentA1Target` for `comment_on_document` / `document_comment`
//   accepting A1 `cell_ref` or `range` on spreadsheets.
// - `visibleDocumentSummaryForAgent` (kind-agnostic title/kind lookup for MCP
//   `document_create` and its replay without throwing `WrongDocumentKindError`).
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { documents, drives, type DocumentKind } from '@deft/db/documents';
import {
  a1ToCanonical,
  canonicalToA1,
  cellKey,
  colIndexToLetter,
  COLUMN_TYPES,
  createEmptySheetSnapshot,
  CURRENCY_CODES,
  DATE_FORMATS,
  evaluateSheet,
  formatA1Range,
  formatComputedValue,
  letterToColIndex,
  parseA1Range,
  SHEET_LIMITS,
  SheetValidationError,
  validateSheetSnapshot,
  type CellRawValue,
  type ColumnMeta,
  type ComputedCellValue,
  type SheetCommentAnchorInput,
  type SheetSnapshotV1,
} from '@deft/sheet-schema';
import { db } from './db.js';
import {
  canHoldDocumentAccess,
  documentRoleFor,
  visibleDocumentCondition,
  visibleDriveIdSql,
  type DocRole,
} from './document-access.js';
import { ASKER_INACTIVE_ERROR } from './agent-document-tools.js';
import { readCurrentSheet, readCurrentSheetAxes } from './sheets.js';
import { finishedValues } from './sheet-values.js';
import { sheetsEnabled, visibleDocumentKindCondition } from './sheets-flag.js';

export const READ_SHEET_RANGE_TOOL = 'read_sheet_range';
export const WRITE_SHEET_CELLS_TOOL = 'write_sheet_cells';
export const DEFAULT_SHEET_READ_RANGE = 'A1:Z50';

type ToolError = { error: string; code: string };
type Citation = { type: string; id: string; title: string; url?: string };

const toolError = (code: string, error: string): ToolError => ({ error, code });

export type AgentSheetCell = {
  raw: CellRawValue;
  value: string | number | boolean | null;
  display: string;
  error?: string;
};

export type AgentSheetRangeRead = {
  id: string;
  document_id: string;
  title: string;
  kind: 'spreadsheet';
  drive: { id: string; name: string } | null;
  role: DocRole;
  revision: number;
  row_count: number;
  col_count: number;
  columns: Array<{
    col_id: string;
    letter: string;
    name: string;
    type: ColumnMeta['type'];
    width: number;
    format?: ColumnMeta['format'];
    options?: ColumnMeta['options'];
  }>;
  range: string;
  rows: Array<{
    row_index: number;
    row_id: string;
    cells: Record<string, AgentSheetCell>;
  }>;
  truncated: boolean;
  /** Set when the calculation could not finish. */
  incomplete?: string;
  url: string;
};

function computedToAgentScalar(val: ComputedCellValue | undefined): { value: string | number | boolean | null; error?: string } {
  if (!val || val.t === 'empty') return { value: null };
  if (val.t === 'error') return { value: null, error: val.e };
  return { value: val.v };
}

/**
 * `read_sheet_range` (Defty) and `sheet_read_range` (MCP):
 * reads a bounded A1 slice of a spreadsheet with `askerId`'s access, evaluates
 * formulas deterministically, translates canonical formulas back to A1, and
 * rechecks access after the live Yjs read (M8 rule).
 */
export async function readSheetRangeForAgent(
  orgId: string,
  askerId: string,
  params: Record<string, unknown>,
): Promise<{ result: AgentSheetRangeRead | ToolError; citations: Citation[] }> {
  if (!(await canHoldDocumentAccess(askerId, orgId))) {
    return { result: ASKER_INACTIVE_ERROR, citations: [] };
  }
  const documentId = typeof params.document_id === 'string' ? params.document_id.trim() : '';
  if (!documentId) {
    return { result: toolError('DOCUMENT_REQUIRED', 'document_id is required'), citations: [] };
  }
  if (!(await documentRoleFor(askerId, orgId, documentId))) {
    return { result: toolError('DOCUMENT_NOT_FOUND', 'Spreadsheet not found, or you can\'t open it'), citations: [] };
  }
  const [row] = await db.select({
    id: documents.id,
    kind: documents.kind,
    title: documents.title,
    drive_id: documents.drive_id,
  }).from(documents)
    .where(and(
      eq(documents.id, documentId),
      eq(documents.org_id, orgId),
      eq(documents.is_deleted, false),
      visibleDocumentCondition(askerId, orgId),
    ))
    .limit(1);
  if (!row) {
    return { result: toolError('DOCUMENT_NOT_FOUND', 'Spreadsheet not found, or you can\'t open it'), citations: [] };
  }
  if (row.kind !== 'spreadsheet') {
    return {
      result: toolError('WRONG_DOCUMENT_KIND', 'This item is a document, not a spreadsheet. Use read_document (or document_get over MCP) instead.'),
      citations: [],
    };
  }
  if (!sheetsEnabled()) {
    return { result: toolError('DOCUMENT_NOT_FOUND', 'Spreadsheet not found, or you can\'t open it'), citations: [] };
  }

  let requestedRange = DEFAULT_SHEET_READ_RANGE;
  if (params.range !== undefined && params.range !== null && params.range !== '') {
    if (typeof params.range !== 'string' || !params.range.trim()) {
      return { result: toolError('VALIDATION_ERROR', 'range must be an A1 cell or range such as A1:Z50'), citations: [] };
    }
    requestedRange = params.range.trim();
  }
  const parsed = parseA1Range(requestedRange, SHEET_LIMITS.maxRows, SHEET_LIMITS.maxCols);
  if (!parsed) {
    return { result: toolError('VALIDATION_ERROR', 'Invalid A1 range. Use coordinates such as A1:Z50 or B2:D10.'), citations: [] };
  }

  const current = await readCurrentSheet(orgId, row.id);
  if (!current) {
    return { result: toolError('DOCUMENT_NOT_FOUND', 'Spreadsheet not found, or you can\'t open it'), citations: [] };
  }
  // Stored values are worked out again: an earlier version of Deft may have calculated them.
  const values = current.calculated ? current.computed
    : evaluateSheet(current.snapshot, { timeZone: current.timeZone, maxDurationMs: SHEET_LIMITS.maxServerEvalMs });
  const computed = await finishedValues(current.snapshot, values, current.timeZone).catch(() => values);
  // M8 post-live-read access recheck: access lost while loading reads as not found.
  const role = await documentRoleFor(askerId, orgId, row.id);
  if (!role) {
    return { result: toolError('DOCUMENT_NOT_FOUND', 'Spreadsheet not found, or you can\'t open it'), citations: [] };
  }

  const [drive] = await db.select({
    name: sql<string | null>`CASE WHEN ${visibleDriveIdSql(askerId, orgId, sql`${drives.id}`)} THEN ${drives.name} END`,
  }).from(drives).where(and(eq(drives.id, row.drive_id), eq(drives.org_id, orgId))).limit(1);
  const driveName = drive?.name ?? null;

  const { snapshot, revision } = current;
  const rowCount = snapshot.rows.length;
  const colCount = snapshot.cols.length;

  const rowIndexMap = new Map<string, number>();
  snapshot.rows.forEach((id, idx) => rowIndexMap.set(id, idx));
  const colIndexMap = new Map<string, number>();
  snapshot.cols.forEach((id, idx) => colIndexMap.set(id, idx));

  const columns = snapshot.cols.map((colId, idx) => {
    const meta = snapshot.colMeta[colId];
    return {
      col_id: colId,
      letter: colIndexToLetter(idx),
      name: meta?.name ?? colIndexToLetter(idx),
      type: meta?.type ?? 'auto',
      width: meta?.width ?? SHEET_LIMITS.defaultColWidth,
      ...(meta?.format ? { format: meta.format } : {}),
      ...(meta?.options ? { options: meta.options } : {}),
    };
  });

  const returnedRows: AgentSheetRangeRead['rows'] = [];
  let truncated = false;
  let actualRange = formatA1Range(parsed.startRow, parsed.startCol, parsed.endRow, parsed.endCol);

  if (parsed.startRow < rowCount && parsed.startCol < colCount) {
    const clampedEndRow = Math.min(parsed.endRow, rowCount - 1);
    const clampedEndCol = Math.min(parsed.endCol, colCount - 1);
    const sliceWidth = clampedEndCol - parsed.startCol + 1;
    const maxRowsInBudget = Math.max(1, Math.floor(SHEET_LIMITS.maxAgentReadCells / sliceWidth));
    const requestedRows = clampedEndRow - parsed.startRow + 1;
    truncated = requestedRows > maxRowsInBudget;
    const actualEndRow = truncated ? parsed.startRow + maxRowsInBudget - 1 : clampedEndRow;
    actualRange = formatA1Range(parsed.startRow, parsed.startCol, actualEndRow, clampedEndCol);

    for (let r = parsed.startRow; r <= actualEndRow; r += 1) {
      const rowId = snapshot.rows[r]!;
      const cells: Record<string, AgentSheetCell> = {};
      for (let c = parsed.startCol; c <= clampedEndCol; c += 1) {
        const colId = snapshot.cols[c]!;
        const key = cellKey(rowId, colId);
        const raw = snapshot.cells[key];
        const comp = computed.values[key];
        if (raw === undefined && (!comp || comp.t === 'empty')) continue;
        const a1Raw: CellRawValue = typeof raw === 'string' && raw.startsWith('=')
          ? canonicalToA1(raw, rowIndexMap, colIndexMap)
          : (raw ?? '');
        const { value, error } = computedToAgentScalar(comp);
        const display = comp ? (comp.d || formatComputedValue(comp, snapshot.colMeta[colId])) : '';
        cells[colIndexToLetter(c)] = {
          raw: a1Raw,
          value,
          display,
          ...(error ? { error } : {}),
        };
      }
      returnedRows.push({ row_index: r, row_id: rowId, cells });
    }
  }

  const title = row.title;
  const result: AgentSheetRangeRead = {
    id: row.id,
    document_id: row.id,
    title,
    kind: 'spreadsheet',
    drive: driveName === null ? null : { id: row.drive_id, name: driveName },
    role,
    revision,
    row_count: rowCount,
    col_count: colCount,
    columns,
    range: actualRange,
    rows: returnedRows,
    truncated,
    ...(computed.incomplete ? { incomplete: 'Deft could not finish calculating this sheet. A formula cell that shows #LIMIT! may have no result yet.' } : {}),
    url: `/d/${row.id}`,
  };
  return {
    result,
    citations: [{ type: 'document', id: row.id, title: (title || 'Untitled').slice(0, 80), url: `/d/${row.id}` }],
  };
}

/**
 * Kind-agnostic lookup for a document/spreadsheet title and kind that `askerId`
 * can open right now (used by MCP `document_create` and its replay).
 */
export async function visibleDocumentSummaryForAgent(
  orgId: string,
  askerId: string,
  documentId: string,
): Promise<{ id: string; title: string; kind: DocumentKind } | null> {
  if (!(await documentRoleFor(askerId, orgId, documentId))) return null;
  const [row] = await db.select({ id: documents.id, title: documents.title, kind: documents.kind })
    .from(documents)
    .where(and(
      eq(documents.id, documentId),
      eq(documents.org_id, orgId),
      eq(documents.is_deleted, false),
      visibleDocumentCondition(askerId, orgId),
      visibleDocumentKindCondition(),
    ))
    .limit(1);
  return row ?? null;
}

const initialColumnFormatSchema = z.object({
  decimals: z.number().int().min(0).max(8).optional(),
  currency: z.enum(CURRENCY_CODES).optional(),
  thousands: z.boolean().optional(),
  dateFormat: z.enum(DATE_FORMATS).optional(),
}).strict();

const initialPickListOptionSchema = z.object({
  id: z.string().trim().min(1).max(32),
  label: z.string().trim().min(1).max(SHEET_LIMITS.maxLabelChars),
  color: z.string().trim().min(1).max(32).optional(),
}).strict();

const initialColumnSpecSchema = z.object({
  name: z.string().max(SHEET_LIMITS.maxLabelChars).optional(),
  type: z.enum(COLUMN_TYPES).optional(),
  width: z.number().min(SHEET_LIMITS.minColWidth).max(SHEET_LIMITS.maxColWidth).optional(),
  format: initialColumnFormatSchema.optional(),
  options: z.array(initialPickListOptionSchema).max(SHEET_LIMITS.maxSelectOptions).optional(),
}).strict();

const cellInputSchema = z.union([z.string(), z.number().finite(), z.boolean(), z.null()]);

/**
 * Builds and validates an initial `SheetSnapshotV1` from `create_document` /
 * `document_create` tool params (`columns`, `initial_rows`).
 */
export function buildInitialSpreadsheetFromToolParams(params: Record<string, unknown>):
  | { ok: true; snapshot: SheetSnapshotV1 }
  | { ok: false; error: string; code: string } {
  if (!sheetsEnabled()) {
    return { ok: false, error: 'Spreadsheets are not enabled in this workspace', code: 'FEATURE_DISABLED' };
  }

  let parsedColumns: Array<z.infer<typeof initialColumnSpecSchema>> | undefined;
  if (params.columns !== undefined && params.columns !== null) {
    if (!Array.isArray(params.columns)) {
      return { ok: false, error: 'columns must be an array of column definitions', code: 'VALIDATION_ERROR' };
    }
    if (params.columns.length > SHEET_LIMITS.maxCols) {
      return { ok: false, error: `A spreadsheet can have at most ${SHEET_LIMITS.maxCols} columns`, code: 'SHEET_LIMIT_EXCEEDED' };
    }
    const parsed = z.array(initialColumnSpecSchema).safeParse(params.columns);
    if (!parsed.success) {
      return { ok: false, error: 'Invalid column definition in columns', code: 'VALIDATION_ERROR' };
    }
    parsedColumns = parsed.data;
  }

  let rawRows: unknown[] | undefined;
  if (params.initial_rows !== undefined && params.initial_rows !== null) {
    if (!Array.isArray(params.initial_rows)) {
      return { ok: false, error: 'initial_rows must be an array of rows', code: 'VALIDATION_ERROR' };
    }
    if (params.initial_rows.length > SHEET_LIMITS.maxRows) {
      return { ok: false, error: `A spreadsheet can have at most ${SHEET_LIMITS.maxRows} rows`, code: 'SHEET_LIMIT_EXCEEDED' };
    }
    rawRows = params.initial_rows;
  }

  let maxRowCols = 0;
  if (rawRows) {
    for (const row of rawRows) {
      if (Array.isArray(row)) {
        if (row.length > SHEET_LIMITS.maxCols) {
          return { ok: false, error: `A row can have at most ${SHEET_LIMITS.maxCols} columns`, code: 'SHEET_LIMIT_EXCEEDED' };
        }
        if (row.length > maxRowCols) maxRowCols = row.length;
      } else if (row && typeof row === 'object') {
        const keys = Object.keys(row as Record<string, unknown>);
        if (keys.length > SHEET_LIMITS.maxCols) {
          return { ok: false, error: `A row can have at most ${SHEET_LIMITS.maxCols} columns`, code: 'SHEET_LIMIT_EXCEEDED' };
        }
      } else {
        return { ok: false, error: 'Each entry in initial_rows must be an array or object of cell values', code: 'VALIDATION_ERROR' };
      }
    }
  }

  const colCount = Math.min(
    SHEET_LIMITS.maxCols,
    Math.max(
      parsedColumns?.length ?? 0,
      maxRowCols,
      parsedColumns && parsedColumns.length > 0 ? parsedColumns.length : SHEET_LIMITS.defaultCols,
    ),
  );
  const rowCount = Math.min(
    SHEET_LIMITS.maxRows,
    Math.max(rawRows?.length ?? 0, SHEET_LIMITS.defaultRows),
  );

  const snapshot = createEmptySheetSnapshot(rowCount, colCount);

  if (parsedColumns) {
    parsedColumns.forEach((spec, idx) => {
      const colId = snapshot.cols[idx]!;
      snapshot.colMeta[colId] = {
        name: spec.name !== undefined ? spec.name : colIndexToLetter(idx),
        type: spec.type ?? 'auto',
        width: spec.width ?? SHEET_LIMITS.defaultColWidth,
        ...(spec.format && Object.keys(spec.format).length > 0 ? { format: spec.format } : {}),
        ...(spec.options && spec.options.length > 0 ? { options: spec.options } : {}),
      };
    });
  }

  // Build name -> column index lookup for object-shaped rows.
  const colNameToIndex = new Map<string, number>();
  snapshot.cols.forEach((colId, idx) => {
    const name = snapshot.colMeta[colId]?.name;
    if (name && !colNameToIndex.has(name.toLowerCase())) {
      colNameToIndex.set(name.toLowerCase(), idx);
    }
  });

  if (rawRows) {
    for (let r = 0; r < rawRows.length; r += 1) {
      const row = rawRows[r];
      const rowId = snapshot.rows[r]!;
      if (Array.isArray(row)) {
        for (let c = 0; c < row.length; c += 1) {
          const val = row[c];
          if (val === undefined || val === null || val === '') continue;
          const parsedVal = cellInputSchema.safeParse(val);
          if (!parsedVal.success || parsedVal.data === null) {
            return { ok: false, error: `Invalid cell value at row ${r + 1}, col ${c + 1}`, code: 'VALIDATION_ERROR' };
          }
          const colId = snapshot.cols[c]!;
          const raw = typeof parsedVal.data === 'string' && parsedVal.data.startsWith('=')
            ? a1ToCanonical(parsedVal.data, snapshot.rows, snapshot.cols)
            : parsedVal.data;
          snapshot.cells[cellKey(rowId, colId)] = raw;
        }
      } else if (row && typeof row === 'object') {
        for (const [k, val] of Object.entries(row as Record<string, unknown>)) {
          if (val === undefined || val === null || val === '') continue;
          let colIdx = colNameToIndex.get(k.toLowerCase());
          if (colIdx === undefined && /^[A-Za-z]{1,3}$/.test(k)) {
            const byLetter = letterToColIndex(k);
            if (byLetter >= 0 && byLetter < snapshot.cols.length) colIdx = byLetter;
          }
          if (colIdx === undefined) {
            return { ok: false, error: `Unknown column "${k}" in initial_rows`, code: 'COLUMN_NOT_FOUND' };
          }
          const parsedVal = cellInputSchema.safeParse(val);
          if (!parsedVal.success || parsedVal.data === null) {
            return { ok: false, error: `Invalid cell value at row ${r + 1}, column "${k}"`, code: 'VALIDATION_ERROR' };
          }
          const colId = snapshot.cols[colIdx]!;
          const raw = typeof parsedVal.data === 'string' && parsedVal.data.startsWith('=')
            ? a1ToCanonical(parsedVal.data, snapshot.rows, snapshot.cols)
            : parsedVal.data;
          snapshot.cells[cellKey(rowId, colId)] = raw;
        }
      }
    }
  }

  try {
    validateSheetSnapshot(snapshot);
  } catch (error) {
    if (error instanceof SheetValidationError) {
      return { ok: false, error: error.message, code: error.code === 'INVALID_SHEET' ? 'VALIDATION_ERROR' : 'SHEET_LIMIT_EXCEEDED' };
    }
    throw error;
  }

  return { ok: true, snapshot };
}

/**
 * Resolves an A1 `cell_ref` or `range` (e.g. `"B5"` or `"B5:D8"`) against the
 * live spreadsheet into `{ blockId, anchor }` suitable for `createComment` /
 * `preparePendingComment`. Returns null if the target is out of bounds or invalid.
 */
export async function resolveSheetCommentA1Target(
  orgId: string,
  documentId: string,
  targetA1: string,
): Promise<{ blockId: string; anchor: SheetCommentAnchorInput } | null> {
  if (!sheetsEnabled()) return null;
  const current = await readCurrentSheetAxes(orgId, documentId);
  if (!current) return null;
  const { rows, cols } = current;
  const parsed = parseA1Range(targetA1.trim(), rows.length, cols.length);
  if (!parsed) return null;
  const startRowId = rows[parsed.startRow];
  const endRowId = rows[parsed.endRow];
  const startColId = cols[parsed.startCol];
  const endColId = cols[parsed.endCol];
  if (!startRowId || !endRowId || !startColId || !endColId) return null;
  return {
    blockId: cellKey(startRowId, startColId),
    anchor: {
      kind: 'sheet_range',
      startRowId,
      endRowId,
      startColId,
      endColId,
    },
  };
}

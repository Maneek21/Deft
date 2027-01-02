// Sheet agent edit engine for Spreadsheets v1 (spec §8.1 & §8.2):
// - Structured cell/row/column operations (`set_cells`, `insert_rows`, `delete_rows`,
//   `insert_cols`, `delete_cols`, `set_column`) validated fail-closed.
// - Pure snapshot application with deterministic seeded IDs from `actionId` so
//   Suggest previews and partial-apply commits use identical stable IDs.
// - Direct writes through `writeDocument` (`reason: 'agent_edit'`), recording
//   an `agent` version (`{ format: 'sheet.v1', sheet }`) with full `SheetEditDetailsV1`,
//   30-minute `deft_meta.agent_highlights`, and content-free audit log.
// - Reviewed-proposal application for Suggest mode (`reason: 'suggestion'`),
//   enforcing structural dependency closure (`cell` inside `row_add`/`col_add`).
// - One-click Undo (`undoSheetDocumentEdit`), verifying BOTH cell hashes and
//   `col_meta:${colId}` hashes so human cell or ColumnMeta edits are never lost.
import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import * as Y from 'yjs';
import { z } from 'zod';
import { documentVersions } from '@deft/db/documents';
import {
  a1ToCanonical,
  cellKey,
  COLUMN_TYPES,
  colIndexToLetter,
  letterToColIndex,
  evaluateSheet,
  formatA1Ref,
  holdsNullCharacter,
  parseA1Ref,
  parseCellKey,
  rewriteDeletedRangeEndpoints,
  SHEET_LIMITS,
  SHEET_YDOC_KEYS,
  validateSheetSnapshot,
  yDocToSnapshot,
  type CellRawValue,
  type ColumnFormat,
  type ColumnMeta,
  type ColumnType,
  type PickListOption,
  type SheetComputedV1,
  type SheetSnapshotV1,
  type SheetVersionEnvelopeV1,
} from '@deft/sheet-schema';
import type { JSONContent } from '../collab/persistence.js';
import { logAuditEvent } from './audit.js';
import { db } from './db.js';
import { AGENT_HIGHLIGHT_MS, agentEditVersionName } from './document-edit.js';
import { createVersionInTx, withAutomaticVersionsPaused } from './document-versions.js';
import { DocumentWriteRefused, writeDocument } from './document-writer.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = typeof db | Tx;

const HIGHLIGHT_MAP = 'deft_meta';
const HIGHLIGHT_KEY = 'agent_highlights';
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

export class SheetEditRefused extends Error {
  constructor(
    readonly code: 'INVALID_OPS' | 'CELL_NOT_FOUND' | 'COLUMN_NOT_FOUND' | 'ROW_NOT_FOUND' | 'SHEET_LIMIT_EXCEEDED' | 'NOTHING_TO_APPLY',
    message: string,
  ) {
    super(message);
    this.name = 'SheetEditRefused';
  }
}

/**
 * A string whose length is checked after the spaces around it are removed. The mark is for the schema served to
 * tool clients (sheetEditOpsJsonSchema): a plain `minLength`/`maxLength` would count those spaces, and so would
 * refuse a padded value the parser accepts and accept a blank one it refuses.
 */
const trimmedString = (min: number, max: number) => z.string().trim().min(min).max(max).meta({ trimmedLength: true });

const columnFormatSchema = z.object({
  decimals: z.number().int().min(0).max(8).optional(),
  currency: z.enum(['USD', 'EUR', 'GBP', 'INR', 'JPY', 'CAD', 'AUD']).optional(),
  thousands: z.boolean().optional(),
  dateFormat: z.enum(['YYYY-MM-DD', 'MMM D, YYYY', 'MM/DD/YYYY']).optional(),
}).strict();

const selectOptionSchema = z.object({
  id: trimmedString(1, 32),
  label: trimmedString(1, SHEET_LIMITS.maxLabelChars),
  color: trimmedString(1, 32).optional(),
}).strict();

const columnSpecSchema = z.object({
  name: z.string().max(SHEET_LIMITS.maxLabelChars).optional(),
  type: z.enum(COLUMN_TYPES).optional(),
  width: z.number().min(SHEET_LIMITS.minColWidth).max(SHEET_LIMITS.maxColWidth).optional(),
  format: columnFormatSchema.optional(),
  options: z.array(selectOptionSchema).max(SHEET_LIMITS.maxSelectOptions).optional(),
}).strict();

export const sheetEditOpSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('set_cells'),
    cells: z.array(z.object({
      cell: trimmedString(2, 16),
      raw: z.union([z.string(), z.number().finite(), z.boolean(), z.null()]),
    }).strict()).min(1).max(SHEET_LIMITS.maxAgentWriteCells),
  }).strict(),
  z.object({
    op: z.literal('insert_rows'),
    after_row_index: z.number().int().min(-1).max(SHEET_LIMITS.maxRows).optional(),
    count: z.number().int().min(1).max(200),
  }).strict(),
  z.object({
    op: z.literal('delete_rows'),
    row_indices: z.array(z.number().int().min(0).max(SHEET_LIMITS.maxRows - 1)).min(1).max(200),
  }).strict(),
  z.object({
    op: z.literal('insert_cols'),
    after_col: trimmedString(1, 16).optional(),
    columns: z.array(columnSpecSchema).min(1).max(20),
  }).strict(),
  z.object({
    op: z.literal('delete_cols'),
    cols: z.array(trimmedString(1, 16)).min(1).max(20),
  }).strict(),
  z.object({
    op: z.literal('set_column'),
    col: trimmedString(1, 16),
    name: z.string().max(SHEET_LIMITS.maxLabelChars).optional(),
    type: z.enum(COLUMN_TYPES).optional(),
    width: z.number().min(SHEET_LIMITS.minColWidth).max(SHEET_LIMITS.maxColWidth).optional(),
    format: columnFormatSchema.optional(),
    options: z.array(selectOptionSchema).max(SHEET_LIMITS.maxSelectOptions).optional(),
  }).strict(),
]);

export type SheetEditOp = z.infer<typeof sheetEditOpSchema>;

/** The `ops` of one call: 1 to 50 operations, applied in order. */
const sheetEditOpsSchema = z.array(sheetEditOpSchema).min(1).max(50);

/**
 * One worked example of `ops`, shown to outside assistants in the tool's schema and description. It is checked
 * against the parser in test/sheet-write-cells-schema.test.ts, so it can't show a shape the parser refuses.
 */
export const SHEET_EDIT_OPS_EXAMPLE: SheetEditOp[] = [
  { op: 'set_cells', cells: [{ cell: 'A2', raw: 'Venue' }, { cell: 'B2', raw: 1200 }, { cell: 'B8', raw: '=SUM(B2:B6)' }] },
  { op: 'insert_rows', after_row_index: 5, count: 1 },
];

/** How zod writes "any safe integer" when a number has no bound of its own: noise to a reader of the schema. */
const SAFE_INTEGER_BOUNDS = new Set([Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER]);

/** The generated schema, tidied for the clients that read it. */
function forToolClients(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(forToolClients);
  if (node === null || typeof node !== 'object') return node;
  // A trimmed string: its length as the parser measures it (code points, as a JSON Schema length counts), and
  // that spaces around it are ignored. No `pattern`: a tool-calling client may refuse the whole tool list over a
  // regular expression it can't compile (OpenAI's function check refuses lookarounds), and the parser trims and
  // enforces the bounds anyway (test/served-tool-schema-patterns.test.ts).
  if ((node as { trimmedLength?: unknown }).trimmedLength === true) {
    const { trimmedLength: _mark, minLength, maxLength, ...rest } = node as { trimmedLength: true; minLength: number; maxLength: number };
    return {
      ...rest,
      minLength,
      maxLength,
      description: `${minLength === maxLength ? minLength : `${minLength} to ${maxLength}`} characters; spaces around it are ignored`,
    };
  }
  // "One of these types" as a list of types is not read by every client; the same thing as alternatives is.
  const types = (node as { type?: unknown }).type;
  if (Array.isArray(types) && Object.keys(node).length === 1) return { anyOf: types.map((type) => ({ type })) };
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if ((key === 'minimum' || key === 'maximum') && typeof value === 'number' && SAFE_INTEGER_BOUNDS.has(value)) continue;
    // Each operation is told apart by its constant `op`, so "one of" and "any of" mean the same here; `anyOf` is
    // the form the widest set of tool-calling clients accepts.
    out[key === 'oneOf' ? 'anyOf' : key] = forToolClients(value);
  }
  return out;
}

/**
 * The JSON Schema of `ops` that a tool serves (MCP `sheet_write_cells`). It is generated from
 * `sheetEditOpsSchema`, the schema parseSheetEditOps checks a call against, so what a client is told and what
 * is accepted can't drift apart. A new object on every call: a caller may change its copy.
 */
export function sheetEditOpsJsonSchema(): Record<string, unknown> {
  const { $schema: _dialect, ...generated } = z.toJSONSchema(sheetEditOpsSchema);
  return {
    ...(forToolClients(generated) as Record<string, unknown>),
    description: 'Structured spreadsheet operations applied in order. Each operation is an object with an `op` and the fields of that operation, and no others. '
      + 'A cell is named as on the sheet ("B2") and a column by its letter ("C"). A row index counts from 0, so row 1 on the sheet is index 0; '
      + 'insert_rows adds its rows after `after_row_index`, or at the end when that is left out. A `raw` that starts with "=" is a formula. '
      + `At most ${SHEET_LIMITS.maxAgentWriteCells} cells per call. Example: ${JSON.stringify(SHEET_EDIT_OPS_EXAMPLE)}`,
    examples: [structuredClone(SHEET_EDIT_OPS_EXAMPLE)],
  };
}

/** What an operation of no known shape answers: it names no reason. */
export const INVALID_SHEET_OPS_COPY = 'One or more spreadsheet operations are invalid';

export function parseSheetEditOps(value: unknown): SheetEditOp[] {
  const parsed = sheetEditOpsSchema.safeParse(value);
  if (!parsed.success) {
    throw new SheetEditRefused('INVALID_OPS', INVALID_SHEET_OPS_COPY);
  }
  if (holdsNullCharacter(parsed.data)) {
    throw new SheetEditRefused('INVALID_OPS', 'Text in a spreadsheet can\'t hold the character U+0000');
  }
  let totalSetCells = 0;
  for (const op of parsed.data) {
    if (op.op === 'set_cells') totalSetCells += op.cells.length;
  }
  if (totalSetCells > SHEET_LIMITS.maxAgentWriteCells) {
    throw new SheetEditRefused('SHEET_LIMIT_EXCEEDED', `At most ${SHEET_LIMITS.maxAgentWriteCells} cells can be written per call`);
  }
  return parsed.data;
}

// ---------------------------------------------------------------------------
// Canonical hashing (used for conflict detection & undo verification)

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

export function cellHash(raw: CellRawValue | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  return createHash('sha256').update(stableStringify(raw)).digest('hex').slice(0, 24);
}

export function colMetaHash(meta: ColumnMeta | null | undefined): string | null {
  if (!meta) return null;
  return createHash('sha256').update(stableStringify(meta)).digest('hex').slice(0, 24);
}

export function rowCellsHash(rowId: string, snapshot: SheetSnapshotV1): string {
  const entries: Array<[string, CellRawValue]> = [];
  for (const colId of snapshot.cols) {
    const raw = snapshot.cells[cellKey(rowId, colId)];
    if (raw !== undefined) entries.push([colId, raw]);
  }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return createHash('sha256').update(stableStringify(entries)).digest('hex').slice(0, 24);
}

export function colStateHash(colId: string, snapshot: SheetSnapshotV1): string {
  const entries: Array<[string, CellRawValue]> = [];
  for (const rowId of snapshot.rows) {
    const raw = snapshot.cells[cellKey(rowId, colId)];
    if (raw !== undefined) entries.push([rowId, raw]);
  }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return createHash('sha256')
    .update(stableStringify({ meta: snapshot.colMeta[colId] ?? null, cells: entries }))
    .digest('hex')
    .slice(0, 24);
}

function seededSheetId(prefix: 'r' | 'c', seed: string, existing: ReadonlySet<string>): string {
  let attempt = 0;
  for (;;) {
    const digest = createHash('sha256').update(`${seed}:${prefix}:${attempt}`).digest();
    let suffix = '';
    for (let i = 0; i < 8; i += 1) {
      suffix += BASE62[digest[i]! % BASE62.length]!;
    }
    const candidate = `${prefix}${suffix}`;
    if (!existing.has(candidate)) return candidate;
    attempt += 1;
  }
}

function sanitizeColMeta(base: ColumnMeta | undefined, patch: {
  name?: string;
  type?: ColumnType;
  width?: number;
  format?: ColumnFormat;
  options?: PickListOption[];
}, fallbackIndex = 0): ColumnMeta {
  const nextType: ColumnType = patch.type ?? base?.type ?? 'auto';
  const nextWidth = Math.max(
    SHEET_LIMITS.minColWidth,
    Math.min(SHEET_LIMITS.maxColWidth, Math.round(patch.width ?? base?.width ?? SHEET_LIMITS.defaultColWidth)),
  );
  const rawName = (patch.name ?? base?.name ?? '').trim().slice(0, SHEET_LIMITS.maxLabelChars);
  const nextName = rawName.length > 0 ? rawName : colIndexToLetter(fallbackIndex);
  const nextFormat = patch.format !== undefined ? patch.format : base?.format;
  const nextOptions = nextType === 'select' ? (patch.options !== undefined ? patch.options : base?.options) : undefined;
  return {
    name: nextName,
    type: nextType,
    width: nextWidth,
    ...(nextFormat && Object.keys(nextFormat).length > 0 ? { format: nextFormat } : {}),
    ...(nextOptions && nextOptions.length > 0 ? { options: nextOptions } : {}),
  };
}

function resolveColIndex(token: string, cols: readonly string[]): number {
  const byId = cols.indexOf(token);
  if (byId >= 0) return byId;
  const trimmed = token.trim().toUpperCase();
  if (/^[A-Z]{1,3}$/.test(trimmed)) {
    const idx = letterToColIndex(trimmed);
    if (idx >= 0 && idx < cols.length) return idx;
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Types for Edit Details (Undo) & Suggestion Payloads

export type SheetEditDetailsV1 = {
  format: 'sheet.v1';
  action_id: string;
  agent_user_id: string;
  asker_user_id: string;
  summary: string;
  changed_keys: string[];
  before_cells: Record<string, CellRawValue | null>;
  after_hashes: Record<string, string | null>;
  added_rows: string[];
  deleted_rows: Array<{ rowId: string; previousSiblingId: string | null; cells: Record<string, CellRawValue> }>;
  added_cols: string[];
  deleted_cols: Array<{ colId: string; previousSiblingId: string | null; colMeta: ColumnMeta; cells: Record<string, CellRawValue> }>;
  before_col_meta: Record<string, ColumnMeta | null>;
  formula_rewrites: Array<{ cellKey: string; beforeRaw: string; afterHash: string }>;
};

export type SheetSuggestionEntryV1 =
  | {
      kind: 'cell';
      key: string;
      rowId: string;
      colId: string;
      cellRef: string;
      beforeRaw: CellRawValue | null;
      afterRaw: CellRawValue | null;
      beforeDisplay: string;
      afterDisplay: string;
      baseHash: string | null;
    }
  | {
      kind: 'row_add';
      key: string;
      rowId: string;
      afterRowId: string | null;
      label: string;
    }
  | {
      kind: 'row_del';
      key: string;
      rowId: string;
      label: string;
      baseRowHash: string;
    }
  | {
      kind: 'col_add';
      key: string;
      colId: string;
      afterColId: string | null;
      colMeta: ColumnMeta;
      label: string;
    }
  | {
      kind: 'col_del';
      key: string;
      colId: string;
      label: string;
      baseColHash: string;
    }
  | {
      kind: 'col_meta';
      key: string;
      colId: string;
      label: string;
      beforeMeta: ColumnMeta | null;
      afterMeta: ColumnMeta;
      baseHash: string | null;
    };

export type SheetSuggestionPayloadV1 = {
  format: 'sheet.v1';
  changedKeys: string[];
  entries: Record<string, SheetSuggestionEntryV1>;
};

export function isSheetSuggestionPayload(value: unknown): value is SheetSuggestionPayloadV1 {
  return typeof value === 'object' && value !== null && (value as { format?: unknown }).format === 'sheet.v1' && 'entries' in value;
}

export function isSheetEditDetails(value: unknown): value is SheetEditDetailsV1 {
  return typeof value === 'object' && value !== null && (value as { format?: unknown }).format === 'sheet.v1' && 'changed_keys' in value;
}

// ---------------------------------------------------------------------------
// Pure snapshot application (produces proposed snapshot, edit details & compact suggestion payload)

export type AppliedSheetOpsResult = {
  proposed: SheetSnapshotV1;
  changedKeys: string[];
  editDetails: Omit<SheetEditDetailsV1, 'action_id' | 'agent_user_id' | 'asker_user_id' | 'summary'>;
  suggestionPayload: SheetSuggestionPayloadV1;
  cellKeysTouched: string[];
};

/** What a cell shows; in a calculation that was cut off, a cell without a result says so. */
export function shownValue(computed: SheetComputedV1, key: string): string {
  const value = computed.values[key];
  return computed.incomplete && value?.d === '#LIMIT!' ? 'not calculated' : value?.d ?? '';
}

export function applySheetOpsToSnapshot(
  base: SheetSnapshotV1,
  ops: readonly SheetEditOp[],
  idSeed: string,
  timeZone?: string,
): AppliedSheetOpsResult {
  const entries: SheetSuggestionPayloadV1['entries'] = {};
  const applied = applySheetOps(base, ops, idSeed, { entries, timeZone });
  return {
    ...applied,
    suggestionPayload: { format: 'sheet.v1', changedKeys: applied.changedKeys, entries },
  };
}

/** Validation and direct writes need the same changes and undo data, without a suggestion to display. */
export function applySheetOpsForWrite(base: SheetSnapshotV1, ops: readonly SheetEditOp[], idSeed: string) {
  return applySheetOps(base, ops, idSeed);
}

function applySheetOps(
  base: SheetSnapshotV1,
  ops: readonly SheetEditOp[],
  idSeed: string,
  suggestion?: { entries: SheetSuggestionPayloadV1['entries']; timeZone: string | undefined },
): Omit<AppliedSheetOpsResult, 'suggestionPayload'> {
  const next: SheetSnapshotV1 = {
    meta: { ...base.meta },
    rows: [...base.rows],
    cols: [...base.cols],
    colMeta: Object.fromEntries(Object.entries(base.colMeta).map(([k, v]) => [k, structuredClone(v)])),
    cells: { ...base.cells },
  };

  const knownRowIds = new Set<string>(base.rows);
  const knownColIds = new Set<string>(base.cols);
  const addedRowAfter = new Map<string, string | null>();
  const addedColAfter = new Map<string, string | null>();
  const deletedRowIds = new Set<string>();
  const deletedColIds = new Set<string>();
  const deletedRowSiblings = new Map<string, string | null>();
  const deletedColSiblings = new Map<string, string | null>();
  const formulaRewriteBefore = new Map<string, string>();
  let seedCounter = 0;

  for (const op of ops) {
    if (op.op === 'insert_rows') {
      if (next.rows.length + op.count > SHEET_LIMITS.maxRows) {
        throw new SheetEditRefused('SHEET_LIMIT_EXCEEDED', `Inserting ${op.count} rows exceeds ${SHEET_LIMITS.maxRows} rows`);
      }
      const insertAt = op.after_row_index === undefined
        ? next.rows.length
        : Math.max(0, Math.min(next.rows.length, op.after_row_index + 1));
      let prevRowId: string | null = insertAt > 0 ? next.rows[insertAt - 1]! : null;
      const newIds: string[] = [];
      for (let i = 0; i < op.count; i += 1) {
        const rid = seededSheetId('r', `${idSeed}:row:${seedCounter++}`, knownRowIds);
        knownRowIds.add(rid);
        newIds.push(rid);
        addedRowAfter.set(rid, prevRowId);
        prevRowId = rid;
      }
      next.rows.splice(insertAt, 0, ...newIds);
    } else if (op.op === 'delete_rows') {
      const uniqueIndices = [...new Set(op.row_indices)].sort((a, b) => b - a);
      for (const idx of uniqueIndices) {
        if (idx < 0 || idx >= next.rows.length) {
          throw new SheetEditRefused('ROW_NOT_FOUND', `Row index ${idx} is out of bounds`);
        }
      }
      if (next.rows.length - uniqueIndices.length < 1) {
        throw new SheetEditRefused('SHEET_LIMIT_EXCEEDED', 'Spreadsheet must keep at least 1 row');
      }
      const rowsBefore = [...next.rows];
      const removedHere = new Set<string>();
      for (const idx of uniqueIndices) {
        const rid = next.rows[idx]!;
        const prevSib = idx > 0 ? next.rows[idx - 1]! : null;
        next.rows.splice(idx, 1);
        removedHere.add(rid);
        if (addedRowAfter.has(rid)) {
          addedRowAfter.delete(rid);
        } else {
          deletedRowIds.add(rid);
          deletedRowSiblings.set(rid, prevSib);
        }
        for (const colId of next.cols) delete next.cells[cellKey(rid, colId)];
      }
      // Rewrite surviving formulas whose range endpoints touched deleted rows.
      const rowRewrites = rewriteDeletedRangeEndpoints(next.cells, rowsBefore, removedHere, next.cols, new Set());
      for (const [k, rewritten] of Object.entries(rowRewrites)) {
        if (!formulaRewriteBefore.has(k) && typeof base.cells[k] === 'string') {
          formulaRewriteBefore.set(k, base.cells[k] as string);
        }
        next.cells[k] = rewritten;
      }
    } else if (op.op === 'insert_cols') {
      if (next.cols.length + op.columns.length > SHEET_LIMITS.maxCols) {
        throw new SheetEditRefused('SHEET_LIMIT_EXCEEDED', `Inserting ${op.columns.length} columns exceeds ${SHEET_LIMITS.maxCols} columns`);
      }
      let insertAt = next.cols.length;
      if (op.after_col !== undefined) {
        const idx = resolveColIndex(op.after_col, next.cols);
        if (idx < 0) throw new SheetEditRefused('COLUMN_NOT_FOUND', `Column "${op.after_col}" not found`);
        insertAt = idx + 1;
      }
      let prevColId: string | null = insertAt > 0 ? next.cols[insertAt - 1]! : null;
      const newIds: string[] = [];
      for (const spec of op.columns) {
        const cid = seededSheetId('c', `${idSeed}:col:${seedCounter++}`, knownColIds);
        knownColIds.add(cid);
        newIds.push(cid);
        addedColAfter.set(cid, prevColId);
        prevColId = cid;
        next.colMeta[cid] = sanitizeColMeta(undefined, spec, insertAt + newIds.length - 1);
      }
      next.cols.splice(insertAt, 0, ...newIds);
    } else if (op.op === 'delete_cols') {
      const targetIndices = new Set<number>();
      for (const token of op.cols) {
        const idx = resolveColIndex(token, next.cols);
        if (idx < 0) throw new SheetEditRefused('COLUMN_NOT_FOUND', `Column "${token}" not found`);
        targetIndices.add(idx);
      }
      const sortedDesc = [...targetIndices].sort((a, b) => b - a);
      if (next.cols.length - sortedDesc.length < 1) {
        throw new SheetEditRefused('SHEET_LIMIT_EXCEEDED', 'Spreadsheet must keep at least 1 column');
      }
      const colsBefore = [...next.cols];
      const removedHere = new Set<string>();
      for (const idx of sortedDesc) {
        const cid = next.cols[idx]!;
        const prevSib = idx > 0 ? next.cols[idx - 1]! : null;
        next.cols.splice(idx, 1);
        delete next.colMeta[cid];
        removedHere.add(cid);
        if (addedColAfter.has(cid)) {
          addedColAfter.delete(cid);
        } else {
          deletedColIds.add(cid);
          deletedColSiblings.set(cid, prevSib);
        }
        for (const rowId of next.rows) delete next.cells[cellKey(rowId, cid)];
      }
      const colRewrites = rewriteDeletedRangeEndpoints(next.cells, next.rows, new Set(), colsBefore, removedHere);
      for (const [k, rewritten] of Object.entries(colRewrites)) {
        if (!formulaRewriteBefore.has(k) && typeof base.cells[k] === 'string') {
          formulaRewriteBefore.set(k, base.cells[k] as string);
        }
        next.cells[k] = rewritten;
      }
    } else if (op.op === 'set_column') {
      const idx = resolveColIndex(op.col, next.cols);
      if (idx < 0) throw new SheetEditRefused('COLUMN_NOT_FOUND', `Column "${op.col}" not found`);
      const cid = next.cols[idx]!;
      next.colMeta[cid] = sanitizeColMeta(next.colMeta[cid], op, idx);
    } else if (op.op === 'set_cells') {
      for (const entry of op.cells) {
        const ref = parseA1Ref(entry.cell);
        if (!ref || ref.rowIndex < 0 || ref.rowIndex >= next.rows.length || ref.colIndex < 0 || ref.colIndex >= next.cols.length) {
          throw new SheetEditRefused('CELL_NOT_FOUND', `Cell "${entry.cell}" is outside the spreadsheet`);
        }
        const rowId = next.rows[ref.rowIndex]!;
        const colId = next.cols[ref.colIndex]!;
        const k = cellKey(rowId, colId);
        if (entry.raw === null || entry.raw === '') {
          delete next.cells[k];
          continue;
        }
        let stored: CellRawValue = entry.raw;
        if (typeof stored === 'string') {
          if (stored.startsWith('=')) {
            stored = a1ToCanonical(stored, next.rows, next.cols);
            if (stored.length > SHEET_LIMITS.maxFormulaChars) {
              throw new SheetEditRefused('SHEET_LIMIT_EXCEEDED', `Formula in ${entry.cell} exceeds ${SHEET_LIMITS.maxFormulaChars} characters`);
            }
          } else if (stored.length > SHEET_LIMITS.maxCellChars) {
            throw new SheetEditRefused('SHEET_LIMIT_EXCEEDED', `Value in ${entry.cell} exceeds ${SHEET_LIMITS.maxCellChars} characters`);
          }
        }
        next.cells[k] = stored;
      }
    }
  }

  try {
    validateSheetSnapshot(next);
  } catch (err) {
    throw new SheetEditRefused('SHEET_LIMIT_EXCEEDED', err instanceof Error ? err.message : 'Spreadsheet limits exceeded');
  }

  const display = suggestion && {
    entries: suggestion.entries,
    before: evaluateSheet(base, { timeZone: suggestion.timeZone, maxDurationMs: SHEET_LIMITS.maxServerEvalMs }),
    after: evaluateSheet(next, { timeZone: suggestion.timeZone, maxDurationMs: SHEET_LIMITS.maxServerEvalMs }),
  };

  const baseRowIdx = new Map(base.rows.map((id, i) => [id, i]));
  const baseColIdx = new Map(base.cols.map((id, i) => [id, i]));
  const nextRowIdx = new Map(next.rows.map((id, i) => [id, i]));
  const nextColIdx = new Map(next.cols.map((id, i) => [id, i]));

  const changedKeys: string[] = [];
  const before_cells: Record<string, CellRawValue | null> = {};
  const after_hashes: Record<string, string | null> = {};
  const before_col_meta: Record<string, ColumnMeta | null> = {};
  const cellKeysTouched: string[] = [];

  // 1. Added rows
  const added_rows: string[] = [];
  for (const rowId of next.rows) {
    if (!addedRowAfter.has(rowId)) continue;
    added_rows.push(rowId);
    const key = `row_add:${rowId}`;
    changedKeys.push(key);
    if (!display) continue;
    const idx = nextRowIdx.get(rowId) ?? 0;
    display.entries[key] = {
      kind: 'row_add',
      key,
      rowId,
      afterRowId: addedRowAfter.get(rowId) ?? null,
      label: `Row ${idx + 1}`,
    };
  }

  // 2. Deleted rows
  const deleted_rows: SheetEditDetailsV1['deleted_rows'] = [];
  for (const rowId of base.rows) {
    if (!deletedRowIds.has(rowId)) continue;
    const savedCells: Record<string, CellRawValue> = {};
    for (const colId of base.cols) {
      const k = cellKey(rowId, colId);
      const val = base.cells[k];
      if (val !== undefined) savedCells[colId] = val;
    }
    deleted_rows.push({
      rowId,
      previousSiblingId: deletedRowSiblings.get(rowId) ?? null,
      cells: savedCells,
    });
    const key = `row_del:${rowId}`;
    changedKeys.push(key);
    if (!display) continue;
    const idx = baseRowIdx.get(rowId) ?? 0;
    display.entries[key] = {
      kind: 'row_del',
      key,
      rowId,
      label: `Row ${idx + 1}`,
      baseRowHash: rowCellsHash(rowId, base),
    };
  }

  // 3. Added columns (record col_meta:${colId} hash in after_hashes per spec §8.2!)
  const added_cols: string[] = [];
  for (const colId of next.cols) {
    if (!addedColAfter.has(colId)) continue;
    added_cols.push(colId);
    const meta = next.colMeta[colId]!;
    after_hashes[`col_meta:${colId}`] = colMetaHash(meta);
    before_col_meta[colId] = null;
    const key = `col_add:${colId}`;
    changedKeys.push(key);
    if (!display) continue;
    const idx = nextColIdx.get(colId) ?? 0;
    display.entries[key] = {
      kind: 'col_add',
      key,
      colId,
      afterColId: addedColAfter.get(colId) ?? null,
      colMeta: meta,
      label: `Column ${colIndexToLetter(idx)}${meta.name ? ` (${meta.name})` : ''}`,
    };
  }

  // 4. Deleted columns
  const deleted_cols: SheetEditDetailsV1['deleted_cols'] = [];
  for (const colId of base.cols) {
    if (!deletedColIds.has(colId)) continue;
    const savedCells: Record<string, CellRawValue> = {};
    for (const rowId of base.rows) {
      const k = cellKey(rowId, colId);
      const val = base.cells[k];
      if (val !== undefined) savedCells[rowId] = val;
    }
    deleted_cols.push({
      colId,
      previousSiblingId: deletedColSiblings.get(colId) ?? null,
      colMeta: base.colMeta[colId] ?? { name: colIndexToLetter(baseColIdx.get(colId) ?? 0), type: 'auto', width: SHEET_LIMITS.defaultColWidth },
      cells: savedCells,
    });
    const key = `col_del:${colId}`;
    changedKeys.push(key);
    if (!display) continue;
    const idx = baseColIdx.get(colId) ?? 0;
    display.entries[key] = {
      kind: 'col_del',
      key,
      colId,
      label: `Column ${colIndexToLetter(idx)}${base.colMeta[colId]?.name ? ` (${base.colMeta[colId]!.name})` : ''}`,
      baseColHash: colStateHash(colId, base),
    };
  }

  // 5. Column metadata updates on surviving columns
  for (const colId of next.cols) {
    if (addedColAfter.has(colId)) continue;
    const beforeMeta = base.colMeta[colId] ?? null;
    const afterMeta = next.colMeta[colId]!;
    if (colMetaHash(beforeMeta) === colMetaHash(afterMeta)) continue;
    before_col_meta[colId] = beforeMeta;
    after_hashes[`col_meta:${colId}`] = colMetaHash(afterMeta);
    const key = `col_meta:${colId}`;
    changedKeys.push(key);
    if (!display) continue;
    const idx = nextColIdx.get(colId) ?? 0;
    display.entries[key] = {
      kind: 'col_meta',
      key,
      colId,
      label: `Column ${colIndexToLetter(idx)} settings`,
      beforeMeta,
      afterMeta,
      baseHash: colMetaHash(beforeMeta),
    };
  }

  // 6. Cell changes on surviving (non-deleted) rows & columns
  const allCellKeys = new Set<string>([...Object.keys(base.cells), ...Object.keys(next.cells)]);
  for (const ck of allCellKeys) {
    const parsed = parseCellKey(ck);
    if (!parsed) continue;
    if (deletedRowIds.has(parsed.rowId) || deletedColIds.has(parsed.colId)) continue;
    const beforeRaw = base.cells[ck];
    const afterRaw = next.cells[ck];
    if (beforeRaw === afterRaw) continue;
    before_cells[ck] = beforeRaw ?? null;
    after_hashes[ck] = cellHash(afterRaw ?? null);
    cellKeysTouched.push(ck);

    const key = `cell:${ck}`;
    changedKeys.push(key);
    if (!display) continue;
    const rIdx = nextRowIdx.get(parsed.rowId) ?? baseRowIdx.get(parsed.rowId) ?? 0;
    const cIdx = nextColIdx.get(parsed.colId) ?? baseColIdx.get(parsed.colId) ?? 0;
    display.entries[key] = {
      kind: 'cell',
      key,
      rowId: parsed.rowId,
      colId: parsed.colId,
      cellRef: formatA1Ref(rIdx, cIdx),
      beforeRaw: beforeRaw ?? null,
      afterRaw: afterRaw ?? null,
      beforeDisplay: shownValue(display.before, ck),
      afterDisplay: shownValue(display.after, ck),
      baseHash: cellHash(beforeRaw ?? null),
    };
  }

  const formula_rewrites: SheetEditDetailsV1['formula_rewrites'] = [];
  for (const [ck, beforeRaw] of formulaRewriteBefore.entries()) {
    const afterRaw = next.cells[ck];
    if (typeof afterRaw === 'string') {
      formula_rewrites.push({ cellKey: ck, beforeRaw, afterHash: cellHash(afterRaw)! });
    }
  }

  return {
    proposed: next,
    changedKeys,
    editDetails: {
      format: 'sheet.v1',
      changed_keys: changedKeys,
      before_cells,
      after_hashes,
      added_rows,
      deleted_rows,
      added_cols,
      deleted_cols,
      before_col_meta,
      formula_rewrites,
    },
    cellKeysTouched,
  };
}

/**
 * Structural dependency closure for partial suggestion apply (spec §8.2):
 * selecting `cell:<rowId>:<colId>` inside a proposed `row_add:<rowId>` or
 * `col_add:<colId>` automatically pulls in that `row_add`/`col_add`; selecting
 * `col_meta:<colId>` for a proposed `col_add:<colId>` pulls in `col_add:<colId>`.
 */
export function expandSheetSelectionClosure(
  payload: SheetSuggestionPayloadV1,
  selectedKeys: readonly string[],
): string[] {
  const chosen = new Set<string>(selectedKeys);
  for (const key of [...chosen]) {
    const entry = payload.entries[key];
    if (!entry) continue;
    if (entry.kind === 'cell') {
      const rowAddKey = `row_add:${entry.rowId}`;
      if (rowAddKey in payload.entries) chosen.add(rowAddKey);
      const colAddKey = `col_add:${entry.colId}`;
      if (colAddKey in payload.entries) chosen.add(colAddKey);
    } else if (entry.kind === 'col_meta') {
      const colAddKey = `col_add:${entry.colId}`;
      if (colAddKey in payload.entries) chosen.add(colAddKey);
    }
  }
  return payload.changedKeys.filter((k) => chosen.has(k));
}

// ---------------------------------------------------------------------------
// Live Y.Doc helpers (highlights, atomic apply, undo)

function appendSheetHighlights(doc: Y.Doc, keys: readonly string[], agentUserId: string, askerUserId: string, appName?: string | null): void {
  if (keys.length === 0) return;
  const now = Date.now();
  const meta = doc.getMap(HIGHLIGHT_MAP);
  const existing = meta.get(HIGHLIGHT_KEY);
  const kept = Array.isArray(existing)
    ? existing.filter((e): e is { blockIds: string[]; agentUserId: string; askerUserId: string; until: string } => {
        if (!e || typeof e !== 'object') return false;
        const until = (e as { until?: unknown }).until;
        return typeof until === 'string' && Date.parse(until) > now;
      })
    : [];
  kept.push({
    blockIds: [...keys],
    agentUserId,
    askerUserId,
    until: new Date(now + AGENT_HIGHLIGHT_MS).toISOString(),
    ...(appName ? { appName } : {}),
  });
  meta.set(HIGHLIGHT_KEY, kept);
}

function applySnapshotDiffToYDoc(
  doc: Y.Doc,
  target: SheetSnapshotV1,
  deletedRows: readonly string[],
  deletedCols: readonly string[],
): void {
  const yRows = doc.getArray<string>(SHEET_YDOC_KEYS.rows);
  const yCols = doc.getArray<string>(SHEET_YDOC_KEYS.cols);
  const yColMeta = doc.getMap(SHEET_YDOC_KEYS.colMeta);
  const yCells = doc.getMap(SHEET_YDOC_KEYS.cells);
  const yDelRows = doc.getMap(SHEET_YDOC_KEYS.deletedRows);
  const yDelCols = doc.getMap(SHEET_YDOC_KEYS.deletedCols);

  const curRows = yRows.toArray();
  if (curRows.length !== target.rows.length || curRows.some((id, i) => id !== target.rows[i])) {
    if (yRows.length > 0) yRows.delete(0, yRows.length);
    if (target.rows.length > 0) yRows.push(target.rows);
  }

  const curCols = yCols.toArray();
  if (curCols.length !== target.cols.length || curCols.some((id, i) => id !== target.cols[i])) {
    if (yCols.length > 0) yCols.delete(0, yCols.length);
    if (target.cols.length > 0) yCols.push(target.cols);
  }

  for (const rid of deletedRows) yDelRows.set(rid, true);
  for (const cid of deletedCols) yDelCols.set(cid, true);
  // Clear tombstones for any rows/cols that exist in target (e.g. restored).
  for (const rid of target.rows) {
    if (yDelRows.has(rid)) yDelRows.delete(rid);
  }
  for (const cid of target.cols) {
    if (yDelCols.has(cid)) yDelCols.delete(cid);
  }

  for (const k of [...yColMeta.keys()]) {
    if (!(k in target.colMeta)) yColMeta.delete(k);
  }
  for (const [k, meta] of Object.entries(target.colMeta)) {
    if (colMetaHash(yColMeta.get(k) as ColumnMeta | undefined) !== colMetaHash(meta)) {
      yColMeta.set(k, meta);
    }
  }

  for (const k of [...yCells.keys()]) {
    if (!(k in target.cells)) yCells.delete(k);
  }
  for (const [k, val] of Object.entries(target.cells)) {
    if (yCells.get(k) !== val) yCells.set(k, val);
  }
}

async function existingAgentVersion(x: Executor, orgId: string, documentId: string, actionId: string): Promise<{ id: string; editDetails: unknown } | null> {
  const [row] = await x.select({ id: documentVersions.id, editDetails: documentVersions.edit_details })
    .from(documentVersions)
    .where(and(
      eq(documentVersions.org_id, orgId),
      eq(documentVersions.document_id, documentId),
      eq(documentVersions.kind, 'agent'),
      eq(documentVersions.action_id, actionId),
    ))
    .limit(1);
  return row ?? null;
}

class SheetAlreadyApplied extends Error {
  constructor(readonly versionId: string, readonly changedKeys: string[]) { super('already applied'); }
}

/**
 * Applies `ops` directly to a live or cold spreadsheet through `writeDocument`
 * (spec §8.2), recording an `agent` version, 30-min highlights, and audit log.
 * Retry-safe on `actionId`.
 */
export async function applySheetEditDirect(i: {
  orgId: string;
  documentId: string;
  agentUserId: string;
  askerId: string;
  /** The app a person's own edit came through (person-app-name.ts). */
  appName?: string | null;
  actionId: string;
  ops: readonly SheetEditOp[];
  summary: string;
  expectedRevision?: number;
  beforeWrite?: (tx: Tx) => Promise<void>;
}): Promise<{ versionId: string; revision: number; changedKeys: string[] }> {
  const outcome: { versionId: string; changedKeys: string[] } = { versionId: '', changedKeys: [] };
  let capturedDetails: SheetEditDetailsV1 | null = null;

  try {
    const written = await withAutomaticVersionsPaused(i.orgId, i.documentId, () => writeDocument({
      orgId: i.orgId,
      documentId: i.documentId,
      actor: { kind: 'agent', userId: i.agentUserId, askerId: i.askerId, actionId: i.actionId },
      reason: 'agent_edit',
      expectedRevision: i.expectedRevision,
      beforeMutate: async (tx) => {
        const existing = await existingAgentVersion(tx, i.orgId, i.documentId, i.actionId);
        if (existing) {
          const det = isSheetEditDetails(existing.editDetails) ? existing.editDetails.changed_keys : [];
          throw new SheetAlreadyApplied(existing.id, det);
        }
        await i.beforeWrite?.(tx);
      },
      mutate: (ydoc) => {
        const base = yDocToSnapshot(ydoc);
        const applied = applySheetOpsForWrite(base, i.ops, i.actionId);
        if (applied.changedKeys.length === 0) {
          throw new SheetEditRefused('NOTHING_TO_APPLY', 'The requested operations made no changes to the spreadsheet');
        }
        ydoc.transact(() => {
          applySnapshotDiffToYDoc(
            ydoc,
            applied.proposed,
            applied.editDetails.deleted_rows.map((r) => r.rowId),
            applied.editDetails.deleted_cols.map((c) => c.colId),
          );
          appendSheetHighlights(ydoc, applied.cellKeysTouched, i.agentUserId, i.askerId, i.appName);
        });
        outcome.changedKeys = applied.changedKeys;
        capturedDetails = {
          ...applied.editDetails,
          action_id: i.actionId,
          agent_user_id: i.agentUserId,
          asker_user_id: i.askerId,
          ...(i.appName ? { app_name: i.appName } : {}),
          summary: i.summary,
        };
      },
      inTransaction: async (tx, { afterSheet }) => {
        const env: SheetVersionEnvelopeV1 = { format: 'sheet.v1', sheet: afterSheet! };
        const created = await createVersionInTx(tx, {
          orgId: i.orgId,
          documentId: i.documentId,
          kind: 'agent',
          name: agentEditVersionName(i.summary),
          createdBy: i.askerId,
          agentUserId: i.agentUserId,
          actionId: i.actionId,
          editDetails: capturedDetails,
          json: env as unknown as JSONContent,
        });
        outcome.versionId = created.id;
      },
    }));

    await logAuditEvent({
      orgId: i.orgId,
      actorType: 'agent',
      actorId: i.agentUserId,
      action: 'edit_document',
      entityType: 'document',
      entityId: i.documentId,
      metadata: { action_id: i.actionId, kind: 'spreadsheet' },
    });

    return { versionId: outcome.versionId, revision: written.revision, changedKeys: outcome.changedKeys };
  } catch (error) {
    if (error instanceof SheetAlreadyApplied) {
      return { versionId: error.versionId, revision: 0, changedKeys: error.changedKeys };
    }
    throw error;
  }
}

/**
 * Applies reviewed spreadsheet suggestion entries (NEVER replaying raw operations,
 * spec §8.2) with structural dependency closure and full undo details.
 */
export async function applySheetSuggestionProposal(i: {
  orgId: string;
  documentId: string;
  agentUserId: string;
  askerId: string;
  /** The app a person's own edit came through (person-app-name.ts). */
  appName?: string | null;
  actionId: string;
  summary: string;
  payload: SheetSuggestionPayloadV1;
  selectedKeys: readonly string[];
  expectedRevision: number;
  beforeWrite?: (tx: Tx) => Promise<void>;
  inTransaction?: (tx: Tx, applied: { changedKeys: string[]; versionId: string }) => Promise<void>;
}): Promise<{ versionId: string; revision: number; changedKeys: string[] }> {
  const closedKeys = expandSheetSelectionClosure(i.payload, i.selectedKeys);
  if (closedKeys.length === 0) {
    throw new SheetEditRefused('NOTHING_TO_APPLY', 'No spreadsheet changes were selected to apply');
  }

  const outcome: { versionId: string; changedKeys: string[] } = { versionId: '', changedKeys: [] };
  let capturedDetails: SheetEditDetailsV1 | null = null;

  try {
    const written = await withAutomaticVersionsPaused(i.orgId, i.documentId, () => writeDocument({
      orgId: i.orgId,
      documentId: i.documentId,
      actor: { kind: 'agent', userId: i.agentUserId, askerId: i.askerId, actionId: i.actionId },
      reason: 'suggestion',
      expectedRevision: i.expectedRevision,
      beforeMutate: async (tx) => {
        const existing = await existingAgentVersion(tx, i.orgId, i.documentId, i.actionId);
        if (existing) {
          const det = isSheetEditDetails(existing.editDetails) ? existing.editDetails.changed_keys : [];
          throw new SheetAlreadyApplied(existing.id, det);
        }
        await i.beforeWrite?.(tx);
      },
      mutate: (ydoc) => {
        const live = yDocToSnapshot(ydoc);
        const next: SheetSnapshotV1 = {
          meta: { ...live.meta },
          rows: [...live.rows],
          cols: [...live.cols],
          colMeta: Object.fromEntries(Object.entries(live.colMeta).map(([k, v]) => [k, structuredClone(v)])),
          cells: { ...live.cells },
        };

        const appliedKeys: string[] = [];
        const before_cells: Record<string, CellRawValue | null> = {};
        const after_hashes: Record<string, string | null> = {};
        const before_col_meta: Record<string, ColumnMeta | null> = {};
        const added_rows: string[] = [];
        const deleted_rows: SheetEditDetailsV1['deleted_rows'] = [];
        const added_cols: string[] = [];
        const deleted_cols: SheetEditDetailsV1['deleted_cols'] = [];
        const formula_rewrites: SheetEditDetailsV1['formula_rewrites'] = [];
        const cellKeysTouched: string[] = [];
        const deletedRowIds = new Set<string>();
        const deletedColIds = new Set<string>();

        // Phase 1: row_add & col_add (placed after saved neighbor or at end)
        for (const key of closedKeys) {
          const entry = i.payload.entries[key];
          if (!entry) continue;
          if (entry.kind === 'row_add') {
            if (!next.rows.includes(entry.rowId)) {
              if (next.rows.length >= SHEET_LIMITS.maxRows) {
                throw new SheetEditRefused('SHEET_LIMIT_EXCEEDED', `Exceeds ${SHEET_LIMITS.maxRows} rows`);
              }
              const at = entry.afterRowId === null
                ? 0
                : (() => {
                    const idx = next.rows.indexOf(entry.afterRowId);
                    return idx >= 0 ? idx + 1 : next.rows.length;
                  })();
              next.rows.splice(at, 0, entry.rowId);
              added_rows.push(entry.rowId);
              appliedKeys.push(key);
            }
          } else if (entry.kind === 'col_add') {
            if (!next.cols.includes(entry.colId)) {
              if (next.cols.length >= SHEET_LIMITS.maxCols) {
                throw new SheetEditRefused('SHEET_LIMIT_EXCEEDED', `Exceeds ${SHEET_LIMITS.maxCols} columns`);
              }
              const at = entry.afterColId === null
                ? 0
                : (() => {
                    const idx = next.cols.indexOf(entry.afterColId);
                    return idx >= 0 ? idx + 1 : next.cols.length;
                  })();
              next.cols.splice(at, 0, entry.colId);
              next.colMeta[entry.colId] = structuredClone(entry.colMeta);
              added_cols.push(entry.colId);
              before_col_meta[entry.colId] = null;
              after_hashes[`col_meta:${entry.colId}`] = colMetaHash(entry.colMeta);
              appliedKeys.push(key);
            }
          }
        }

        // Phase 2: col_meta updates
        for (const key of closedKeys) {
          const entry = i.payload.entries[key];
          if (!entry || entry.kind !== 'col_meta') continue;
          if (!next.cols.includes(entry.colId)) continue;
          const prevMeta = next.colMeta[entry.colId] ?? null;
          before_col_meta[entry.colId] = prevMeta;
          next.colMeta[entry.colId] = structuredClone(entry.afterMeta);
          after_hashes[`col_meta:${entry.colId}`] = colMetaHash(entry.afterMeta);
          appliedKeys.push(key);
        }

        // Phase 3: cell edits
        for (const key of closedKeys) {
          const entry = i.payload.entries[key];
          if (!entry || entry.kind !== 'cell') continue;
          if (!next.rows.includes(entry.rowId) || !next.cols.includes(entry.colId)) continue;
          const ck = cellKey(entry.rowId, entry.colId);
          before_cells[ck] = next.cells[ck] ?? null;
          if (entry.afterRaw === null) {
            delete next.cells[ck];
          } else {
            next.cells[ck] = entry.afterRaw;
          }
          after_hashes[ck] = cellHash(entry.afterRaw);
          cellKeysTouched.push(ck);
          appliedKeys.push(key);
        }

        // Phase 4: row_del & col_del + formula range-endpoint rewrites
        const rowsBeforeDel = [...next.rows];
        const colsBeforeDel = [...next.cols];
        for (const key of closedKeys) {
          const entry = i.payload.entries[key];
          if (!entry) continue;
          if (entry.kind === 'row_del') {
            const idx = next.rows.indexOf(entry.rowId);
            if (idx < 0) {
              appliedKeys.push(key);
              continue;
            }
            if (next.rows.length <= 1) {
              throw new SheetEditRefused('SHEET_LIMIT_EXCEEDED', 'Spreadsheet must keep at least 1 row');
            }
            const prevSib = idx > 0 ? next.rows[idx - 1]! : null;
            const savedCells: Record<string, CellRawValue> = {};
            for (const cid of next.cols) {
              const ck = cellKey(entry.rowId, cid);
              if (next.cells[ck] !== undefined) {
                savedCells[cid] = next.cells[ck]!;
                delete next.cells[ck];
              }
            }
            next.rows.splice(idx, 1);
            deletedRowIds.add(entry.rowId);
            deleted_rows.push({ rowId: entry.rowId, previousSiblingId: prevSib, cells: savedCells });
            appliedKeys.push(key);
          } else if (entry.kind === 'col_del') {
            const idx = next.cols.indexOf(entry.colId);
            if (idx < 0) {
              appliedKeys.push(key);
              continue;
            }
            if (next.cols.length <= 1) {
              throw new SheetEditRefused('SHEET_LIMIT_EXCEEDED', 'Spreadsheet must keep at least 1 column');
            }
            const prevSib = idx > 0 ? next.cols[idx - 1]! : null;
            const savedMeta = next.colMeta[entry.colId] ?? { name: colIndexToLetter(idx), type: 'auto', width: SHEET_LIMITS.defaultColWidth };
            const savedCells: Record<string, CellRawValue> = {};
            for (const rid of next.rows) {
              const ck = cellKey(rid, entry.colId);
              if (next.cells[ck] !== undefined) {
                savedCells[rid] = next.cells[ck]!;
                delete next.cells[ck];
              }
            }
            next.cols.splice(idx, 1);
            delete next.colMeta[entry.colId];
            deletedColIds.add(entry.colId);
            deleted_cols.push({ colId: entry.colId, previousSiblingId: prevSib, colMeta: savedMeta, cells: savedCells });
            appliedKeys.push(key);
          }
        }

        if (deletedRowIds.size > 0 || deletedColIds.size > 0) {
          const rewrites = rewriteDeletedRangeEndpoints(next.cells, rowsBeforeDel, deletedRowIds, colsBeforeDel, deletedColIds);
          for (const [ck, rewritten] of Object.entries(rewrites)) {
            const beforeVal = next.cells[ck];
            if (typeof beforeVal === 'string') {
              formula_rewrites.push({ cellKey: ck, beforeRaw: beforeVal, afterHash: cellHash(rewritten)! });
            }
            next.cells[ck] = rewritten;
          }
        }

        if (appliedKeys.length === 0) {
          throw new SheetEditRefused('NOTHING_TO_APPLY', 'No selected spreadsheet changes could be applied');
        }
        try {
          validateSheetSnapshot(next);
        } catch (err) {
          throw new SheetEditRefused('SHEET_LIMIT_EXCEEDED', err instanceof Error ? err.message : 'Spreadsheet limits exceeded');
        }

        ydoc.transact(() => {
          applySnapshotDiffToYDoc(ydoc, next, [...deletedRowIds], [...deletedColIds]);
          appendSheetHighlights(ydoc, cellKeysTouched, i.agentUserId, i.askerId, i.appName);
        });

        outcome.changedKeys = appliedKeys;
        capturedDetails = {
          format: 'sheet.v1',
          action_id: i.actionId,
          agent_user_id: i.agentUserId,
          asker_user_id: i.askerId,
          ...(i.appName ? { app_name: i.appName } : {}),
          summary: i.summary,
          changed_keys: appliedKeys,
          before_cells,
          after_hashes,
          added_rows,
          deleted_rows,
          added_cols,
          deleted_cols,
          before_col_meta,
          formula_rewrites,
        };
      },
      inTransaction: async (tx, { afterSheet }) => {
        const env: SheetVersionEnvelopeV1 = { format: 'sheet.v1', sheet: afterSheet! };
        const created = await createVersionInTx(tx, {
          orgId: i.orgId,
          documentId: i.documentId,
          kind: 'agent',
          name: agentEditVersionName(i.summary),
          createdBy: i.askerId,
          agentUserId: i.agentUserId,
          actionId: i.actionId,
          editDetails: capturedDetails,
          json: env as unknown as JSONContent,
        });
        outcome.versionId = created.id;
        await i.inTransaction?.(tx, { changedKeys: outcome.changedKeys, versionId: created.id });
      },
    }));

    await logAuditEvent({
      orgId: i.orgId,
      actorType: 'agent',
      actorId: i.agentUserId,
      action: 'edit_document',
      entityType: 'document',
      entityId: i.documentId,
      metadata: { action_id: i.actionId, kind: 'spreadsheet' },
    });

    return { versionId: outcome.versionId, revision: written.revision, changedKeys: outcome.changedKeys };
  } catch (error) {
    if (error instanceof SheetAlreadyApplied) {
      return { versionId: error.versionId, revision: 0, changedKeys: error.changedKeys };
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// One-click Undo for spreadsheet agent edits (spec §8.2)

class SheetUndoWritesNothing extends Error {
  constructor(readonly conflicted: string[]) { super('nothing to undo'); }
}

async function sheetUndoneAlready(x: Executor, orgId: string, documentId: string, actionId: string): Promise<boolean> {
  const [row] = await x.select({ id: documentVersions.id }).from(documentVersions).where(and(
    eq(documentVersions.org_id, orgId),
    eq(documentVersions.document_id, documentId),
    eq(documentVersions.kind, 'restore'),
    sql`${documentVersions.edit_details}->>'undo_of_action_id' = ${actionId}`,
  )).limit(1);
  return Boolean(row);
}

/**
 * Pure undo logic against a live spreadsheet Y.Doc (spec §8.2):
 * - Re-inserts deleted rows/cols with saved cells & colMeta.
 * - Restores unconflicted cell edits & formula endpoint rewrites.
 * - Removes agent-added rows ONLY if every cell in the row matches `after_hashes`.
 * - Removes agent-added columns ONLY if BOTH `colMetaHash(live) === after_hashes['col_meta:' + colId]`
 *   AND every cell in the column matches `after_hashes`.
 */
export function undoSheetInDoc(doc: Y.Doc, details: SheetEditDetailsV1): { restored: string[]; conflicted: string[] } {
  const live = yDocToSnapshot(doc);
  const next: SheetSnapshotV1 = {
    meta: { ...live.meta },
    rows: [...live.rows],
    cols: [...live.cols],
    colMeta: Object.fromEntries(Object.entries(live.colMeta).map(([k, v]) => [k, structuredClone(v)])),
    cells: { ...live.cells },
  };

  const restored: string[] = [];
  const conflicted: string[] = [];
  const addedRowSet = new Set(details.added_rows);
  const addedColSet = new Set(details.added_cols);
  const newlyDeletedRows: string[] = [];
  const newlyDeletedCols: string[] = [];

  // 1. Re-insert agent-deleted rows after their saved previousSiblingId (or at end if missing)
  for (const delRow of details.deleted_rows) {
    if (next.rows.includes(delRow.rowId)) continue;
    if (next.rows.length >= SHEET_LIMITS.maxRows) {
      conflicted.push(`row_del:${delRow.rowId}`);
      continue;
    }
    const at = delRow.previousSiblingId === null
      ? 0
      : (() => {
          const idx = next.rows.indexOf(delRow.previousSiblingId);
          return idx >= 0 ? idx + 1 : next.rows.length;
        })();
    next.rows.splice(at, 0, delRow.rowId);
    for (const [colId, raw] of Object.entries(delRow.cells)) {
      if (next.cols.includes(colId)) next.cells[cellKey(delRow.rowId, colId)] = raw;
    }
    restored.push(`row_del:${delRow.rowId}`);
  }

  // 2. Re-insert agent-deleted columns after their saved previousSiblingId (or at end if missing)
  for (const delCol of details.deleted_cols) {
    if (next.cols.includes(delCol.colId)) continue;
    if (next.cols.length >= SHEET_LIMITS.maxCols) {
      conflicted.push(`col_del:${delCol.colId}`);
      continue;
    }
    const at = delCol.previousSiblingId === null
      ? 0
      : (() => {
          const idx = next.cols.indexOf(delCol.previousSiblingId);
          return idx >= 0 ? idx + 1 : next.cols.length;
        })();
    next.cols.splice(at, 0, delCol.colId);
    next.colMeta[delCol.colId] = structuredClone(delCol.colMeta);
    for (const [rowId, raw] of Object.entries(delCol.cells)) {
      if (next.rows.includes(rowId)) next.cells[cellKey(rowId, delCol.colId)] = raw;
    }
    restored.push(`col_del:${delCol.colId}`);
  }

  // 3. Revert formula endpoint rewrites if live formula still matches afterHash
  for (const rw of details.formula_rewrites) {
    const liveVal = next.cells[rw.cellKey];
    if (liveVal === rw.beforeRaw) continue;
    if (cellHash(liveVal) === rw.afterHash) {
      next.cells[rw.cellKey] = rw.beforeRaw;
      restored.push(`cell:${rw.cellKey}`);
    } else {
      conflicted.push(`cell:${rw.cellKey}`);
    }
  }

  // 4. Check agent-added rows: remove ONLY if every cell in the row still matches after_hashes
  const removableAddedRows = new Set<string>();
  for (const rowId of details.added_rows) {
    if (!next.rows.includes(rowId)) continue;
    let rowHasConflict = false;
    for (const colId of next.cols) {
      const ck = cellKey(rowId, colId);
      const liveHash = cellHash(next.cells[ck]);
      const expectedHash = Object.hasOwn(details.after_hashes, ck) ? details.after_hashes[ck] ?? null : null;
      if (liveHash !== expectedHash) {
        rowHasConflict = true;
        break;
      }
    }
    if (rowHasConflict || next.rows.length - removableAddedRows.size <= 1) {
      conflicted.push(`row_add:${rowId}`);
    } else {
      removableAddedRows.add(rowId);
    }
  }

  // 5. Check agent-added columns: remove ONLY if BOTH colMetaHash AND every cell match after_hashes (spec §8.2)
  const removableAddedCols = new Set<string>();
  for (const colId of details.added_cols) {
    if (!next.cols.includes(colId)) continue;
    const expectedMetaHash = details.after_hashes[`col_meta:${colId}`] ?? null;
    const liveMetaHash = colMetaHash(next.colMeta[colId]);
    let colHasConflict = liveMetaHash !== expectedMetaHash;
    if (!colHasConflict) {
      for (const rowId of next.rows) {
        const ck = cellKey(rowId, colId);
        const liveHash = cellHash(next.cells[ck]);
        const expectedHash = Object.hasOwn(details.after_hashes, ck) ? details.after_hashes[ck] ?? null : null;
        if (liveHash !== expectedHash) {
          colHasConflict = true;
          break;
        }
      }
    }
    if (colHasConflict || next.cols.length - removableAddedCols.size <= 1) {
      conflicted.push(`col_add:${colId}`);
    } else {
      removableAddedCols.add(colId);
    }
  }

  // 6. Restore unconflicted cells (skipping cells belonging to rows/cols we are removing)
  for (const [ck, beforeVal] of Object.entries(details.before_cells)) {
    const parsed = parseCellKey(ck);
    if (!parsed) continue;
    if (removableAddedRows.has(parsed.rowId) || removableAddedCols.has(parsed.colId)) continue;
    if (!next.rows.includes(parsed.rowId) || !next.cols.includes(parsed.colId)) continue;
    const liveVal = next.cells[ck] ?? null;
    if (liveVal === beforeVal) continue;
    const expectedAfterHash = Object.hasOwn(details.after_hashes, ck) ? details.after_hashes[ck] ?? null : null;
    if (cellHash(liveVal) !== expectedAfterHash) {
      conflicted.push(`cell:${ck}`);
      continue;
    }
    if (beforeVal === null) delete next.cells[ck];
    else next.cells[ck] = beforeVal;
    restored.push(`cell:${ck}`);
  }

  // 7. Restore unconflicted column metadata updates on non-added columns
  for (const [colId, beforeMeta] of Object.entries(details.before_col_meta)) {
    if (addedColSet.has(colId)) continue;
    if (!next.cols.includes(colId) || beforeMeta === null) continue;
    const liveMetaHash = colMetaHash(next.colMeta[colId]);
    if (liveMetaHash === colMetaHash(beforeMeta)) continue;
    const expectedAfterHash = details.after_hashes[`col_meta:${colId}`] ?? null;
    if (liveMetaHash !== expectedAfterHash) {
      conflicted.push(`col_meta:${colId}`);
      continue;
    }
    next.colMeta[colId] = structuredClone(beforeMeta);
    restored.push(`col_meta:${colId}`);
  }

  // 8. Actually remove unconflicted added rows & added columns
  for (const rowId of removableAddedRows) {
    const idx = next.rows.indexOf(rowId);
    if (idx >= 0) {
      next.rows.splice(idx, 1);
      for (const colId of next.cols) delete next.cells[cellKey(rowId, colId)];
      newlyDeletedRows.push(rowId);
      restored.push(`row_add:${rowId}`);
    }
  }
  for (const colId of removableAddedCols) {
    const idx = next.cols.indexOf(colId);
    if (idx >= 0) {
      next.cols.splice(idx, 1);
      delete next.colMeta[colId];
      for (const rowId of next.rows) delete next.cells[cellKey(rowId, colId)];
      newlyDeletedCols.push(colId);
      restored.push(`col_add:${colId}`);
    }
  }

  void addedRowSet;

  if (restored.length > 0) {
    doc.transact(() => {
      applySnapshotDiffToYDoc(doc, next, newlyDeletedRows, newlyDeletedCols);
    });
  }

  return { restored, conflicted };
}

/** Undoes one spreadsheet agent edit as `userId` through `writeDocument` (`reason: 'restore'`). */
export async function undoSheetDocumentEdit(
  i: { orgId: string; actionId: string; userId: string },
  version: { id: string; documentId: string; name: string | null; details: SheetEditDetailsV1 },
): Promise<{ restored: string[]; conflicted: string[] }> {
  const outcome: { restored: string[]; conflicted: string[] } = { restored: [], conflicted: [] };
  try {
    await withAutomaticVersionsPaused(i.orgId, version.documentId, () => writeDocument({
      orgId: i.orgId,
      documentId: version.documentId,
      actor: { kind: 'user', userId: i.userId },
      reason: 'restore',
      requiredRole: 'edit',
      beforeMutate: async (tx) => {
        if (await sheetUndoneAlready(tx, i.orgId, version.documentId, i.actionId)) {
          throw new SheetUndoWritesNothing([]);
        }
      },
      mutate: (ydoc) => {
        const result = undoSheetInDoc(ydoc, version.details);
        if (result.restored.length === 0) throw new SheetUndoWritesNothing(result.conflicted);
        outcome.restored = result.restored;
        outcome.conflicted = result.conflicted;
      },
      inTransaction: async (tx, { afterSheet }) => {
        const env: SheetVersionEnvelopeV1 = { format: 'sheet.v1', sheet: afterSheet! };
        await createVersionInTx(tx, {
          orgId: i.orgId,
          documentId: version.documentId,
          kind: 'restore',
          name: `Undo of ${version.name ?? 'an agent edit'}`,
          createdBy: i.userId,
          editDetails: {
            format: 'sheet.v1',
            undo_of_action_id: i.actionId,
            undo_of_version_id: version.id,
            restored_block_ids: outcome.restored,
            conflicted_block_ids: outcome.conflicted,
          },
          json: env as unknown as JSONContent,
        });
      },
    }));
  } catch (error) {
    if (error instanceof SheetUndoWritesNothing) return { restored: [], conflicted: error.conflicted };
    if (error instanceof DocumentWriteRefused) throw error;
    throw error;
  }
  await logAuditEvent({
    orgId: i.orgId,
    actorType: 'user',
    actorId: i.userId,
    action: 'undo_document_edit',
    entityType: 'document',
    entityId: version.documentId,
    metadata: { action_id: i.actionId, kind: 'spreadsheet' },
  });
  return outcome;
}

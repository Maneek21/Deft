// Read/write helpers for Drive Spreadsheets (PR 2).
import { and, eq, sql } from 'drizzle-orm';
import * as Y from 'yjs';
import { documents, documentSpreadsheets } from '@deft/db/documents';
import {
  applySnapshotToYDoc,
  cellKey,
  CsvLimitError,
  csvToSheetSnapshot,
  evaluateSheet,
  generateColId,
  generateRowId,
  planRowSort,
  SHEET_LIMITS,
  SHEET_YDOC_KEYS,
  sheetToCsv,
  yDocSheetAxes,
  yDocToSnapshot,
  type CellRawValue,
  type SheetComputedV1,
  type SheetSnapshotV1,
  type SheetVersionEnvelopeV1,
} from '@deft/sheet-schema';
import type { JSONContent } from '../collab/persistence.js';
import { DocumentWriteRefused, readFromLiveDocument, readLiveDocument, writeDocument } from '../collab/server.js';
import { db } from './db.js';
import { documentRoleFor, roleAtLeast } from './document-access.js';
import { createVersionInTx, withAutomaticVersionsPaused } from './document-versions.js';
import { DocumentRefusal } from './documents.js';
import { sheetsEnabled } from './sheets-flag.js';
import { acquireImpexUploadSlot, withImpexProcessingSlot } from './impex-admission.js';
import { sheetToXlsx } from './sheet-xlsx-export.js';
import { previewXlsx, tabToSnapshot, type XlsxPreview } from './sheet-xlsx-import.js';
import { readXlsxTab, XLSX_IMPORT_LIMITS, XlsxError, xlsxFileTooLarge } from './xlsx-reader.js';

type Reader = Pick<typeof db, 'select'>;

export type CurrentSheetState = {
  documentId: string;
  revision: number;
  snapshot: SheetSnapshotV1;
  computed: SheetComputedV1;
  rowCount: number;
  colCount: number;
  populatedCellCount: number;
  fromLive: boolean;
};

/**
 * Reads a spreadsheet's current snapshot and evaluated values in one joined
 * query (spec §1.2, §2.4).
 * - When loaded in live collab, decodes the live Y.Doc and evaluates it.
 * - When idle and `computed_revision < documents.revision` (a state-only collab
 *   store landed before derive), decodes `document_spreadsheets.ydoc_state` and
 *   evaluates in-process without mutating `revision`.
 * - When idle and `computed_revision === documents.revision`, serves
 *   `computed_json` directly unless the sheet contains volatile formulas
 *   (`TODAY`/`NOW`).
 *
 * Returns null if spreadsheets are disabled, the document does not exist,
 * is deleted, or is not a spreadsheet. Caller must enforce access checks.
 */
export async function readCurrentSheet(
  orgId: string,
  documentId: string,
  reader: Reader = db,
  now: Date = new Date(),
): Promise<CurrentSheetState | null> {
  if (!sheetsEnabled()) return null;

  const [row] = await reader.select({
    id: documents.id,
    kind: documents.kind,
    revision: documents.revision,
    is_deleted: documents.is_deleted,
    ydoc_state: documentSpreadsheets.ydoc_state,
    snapshot_json: documentSpreadsheets.snapshot_json,
    computed_json: documentSpreadsheets.computed_json,
    computed_revision: documentSpreadsheets.computed_revision,
    row_count: documentSpreadsheets.row_count,
    col_count: documentSpreadsheets.col_count,
    populated_cell_count: documentSpreadsheets.populated_cell_count,
  })
    .from(documents)
    .innerJoin(
      documentSpreadsheets,
      and(
        eq(documentSpreadsheets.document_id, documents.id),
        eq(documentSpreadsheets.org_id, documents.org_id),
      ),
    )
    .where(and(
      eq(documents.id, documentId),
      eq(documents.org_id, orgId),
      eq(documents.is_deleted, false),
      eq(documents.kind, 'spreadsheet'),
    ))
    .limit(1);

  if (!row) return null;

  const docRevision = Number(row.revision);
  const liveBytes = readLiveDocument(documentId, orgId);
  if (liveBytes) {
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, liveBytes);
      const snapshot = yDocToSnapshot(doc);
      const computed = evaluateSheet(snapshot, { now, maxDurationMs: SHEET_LIMITS.maxServerEvalMs });
      return {
        documentId: row.id,
        revision: docRevision,
        snapshot,
        computed,
        rowCount: snapshot.rows.length,
        colCount: snapshot.cols.length,
        populatedCellCount: Object.keys(snapshot.cells).length,
        fromLive: true,
      };
    } catch {
      // Fall through to persisted state if live doc is transiently invalid.
    } finally {
      doc.destroy();
    }
  }

  // Stale derived cache (state-only collab store bumped revision without deriving):
  // decode ydoc_state and evaluate on demand without mutating revision.
  const computedRevision = Number(row.computed_revision);
  if (computedRevision < docRevision && row.ydoc_state) {
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, new Uint8Array(row.ydoc_state));
      const snapshot = yDocToSnapshot(doc);
      const computed = evaluateSheet(snapshot, { now, maxDurationMs: SHEET_LIMITS.maxServerEvalMs });
      return {
        documentId: row.id,
        revision: docRevision,
        snapshot,
        computed,
        rowCount: snapshot.rows.length,
        colCount: snapshot.cols.length,
        populatedCellCount: Object.keys(snapshot.cells).length,
        fromLive: false,
      };
    } catch {
      // Fall through to stored snapshot_json if ydoc_state fails to decode.
    } finally {
      doc.destroy();
    }
  }

  const snapshot = row.snapshot_json as SheetSnapshotV1;
  let computed = row.computed_json as SheetComputedV1;
  if (!computed || typeof computed !== 'object' || computed.formatVersion !== 1 || computed.hasVolatile) {
    computed = evaluateSheet(snapshot, { now, maxDurationMs: SHEET_LIMITS.maxServerEvalMs });
  }

  return {
    documentId: row.id,
    revision: docRevision,
    snapshot,
    computed,
    rowCount: row.row_count,
    colCount: row.col_count,
    populatedCellCount: row.populated_cell_count,
    fromLive: false,
  };
}

/** A spreadsheet's row and column ids, in order. */
export type SheetAxes = { rows: string[]; cols: string[] };

/**
 * The rows and columns readCurrentSheet would give, live edits included,
 * without reading a cell or calculating anything: from the live copy when the
 * sheet is open here, else from the stored snapshot, or from the stored live
 * state when that is newer. Null where readCurrentSheet is null. The caller
 * checks access.
 */
export async function readCurrentSheetAxes(orgId: string, documentId: string): Promise<SheetAxes | null> {
  if (!sheetsEnabled()) return null;
  const sheet = and(
    eq(documents.id, documentId), eq(documents.org_id, orgId), eq(documents.is_deleted, false), eq(documents.kind, 'spreadsheet'),
  );
  const joined = and(eq(documentSpreadsheets.document_id, documents.id), eq(documentSpreadsheets.org_id, documents.org_id));
  const [found] = await db.select({ id: documents.id }).from(documents).innerJoin(documentSpreadsheets, joined).where(sheet).limit(1);
  if (!found) return null;
  try {
    const live = readFromLiveDocument(documentId, orgId, ({ document, kind }) => (kind === 'spreadsheet' ? yDocSheetAxes(document) : null));
    if (live) return live;
  } catch {
    // As readCurrentSheet: a live copy that can't be read falls through to what is stored.
  }
  const [row] = await db.select({
    newer_state: sql<Buffer | null>`CASE WHEN ${documentSpreadsheets.computed_revision} < ${documents.revision} THEN ${documentSpreadsheets.ydoc_state} END`,
    rows: sql<string[]>`${documentSpreadsheets.snapshot_json} -> 'rows'`,
    cols: sql<string[]>`${documentSpreadsheets.snapshot_json} -> 'cols'`,
  }).from(documents).innerJoin(documentSpreadsheets, joined).where(sheet).limit(1);
  if (!row) return null;
  if (row.newer_state) {
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, new Uint8Array(row.newer_state));
      return yDocSheetAxes(doc);
    } catch {
      // Falls through to the stored snapshot.
    } finally {
      doc.destroy();
    }
  }
  return { rows: row.rows, cols: row.cols };
}

/** `expected_state` longer than this is not read (a fingerprint of a sheet at its size caps is far smaller). */
export const SHEET_SORT_STATE_MAX_CHARS = 1_000_000;

/**
 * Whether `ydoc` is exactly the sheet state a sorter's fingerprint names:
 * `expectedState` is base64 of `Y.encodeSnapshot(Y.snapshot(doc))` taken on
 * the sorter's own copy (its state vector plus its deletions, so a cell
 * someone cleared counts as a change too). Anything that doesn't decode is
 * simply not this state.
 */
function sheetStateMatches(ydoc: Y.Doc, expectedState: string): boolean {
  if (expectedState.length === 0 || expectedState.length > SHEET_SORT_STATE_MAX_CHARS) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(expectedState)) return false;
  try {
    const expected = Y.decodeSnapshot(new Uint8Array(Buffer.from(expectedState, 'base64')));
    return Y.equalSnapshots(Y.snapshot(ydoc), expected);
  } catch {
    return false;
  }
}

/**
 * Server-mediated permanent row sort (spec §1.3), fenced so that a person
 * sorts the sheet they are looking at.
 * Acquires the document writer lock via `writeDocument`, flushes pending live
 * edits first, reorders non-tombstoned `sheet_rows` atomically without clearing
 * `sheet_deleted_rows` (so delayed socket row deletions still hide deleted rows),
 * and persists the new snapshot + evaluated values.
 *
 * What is sorted and how formulas follow is planRowSort's (Excel's rules): the
 * block starts at the first row below the header that has content, and runs
 * down to the first fully empty row after that, with every reference still
 * naming the same place on the grid.
 *
 * The fence, either or both:
 * - `expectedState` (the web client): the sorter's own Yjs state. The sort
 *   runs only if the sheet, pending live edits included, is exactly that
 *   state. The sorter's own unsaved live edits are part of it, so they never
 *   refuse the sort; an edit the sorter has not received does, as does a
 *   fingerprint that is stale or doesn't decode.
 * - `expectedRevision` (other callers): the stored revision, which every
 *   store bumps, pending live edits included.
 * Both refuse with `REVISION_CHANGED` (409).
 */
export async function sortSheetPermanently(i: {
  orgId: string;
  userId: string;
  documentId: string;
  colId: string;
  direction: 'asc' | 'desc';
  preserveHeaderRow?: boolean;
  expectedRevision?: number;
  expectedState?: string;
}): Promise<{ revision: number; rowCount: number }> {
  if (!sheetsEnabled()) {
    throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
  }
  const role = await documentRoleFor(i.userId, i.orgId, i.documentId);
  if (!role) throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
  if (!roleAtLeast(role, 'edit')) {
    throw new DocumentRefusal(403, 'FORBIDDEN_ROLE', 'You need edit access to sort this spreadsheet');
  }
  const [docRow] = await db.select({ kind: documents.kind, is_deleted: documents.is_deleted })
    .from(documents)
    .where(and(eq(documents.id, i.documentId), eq(documents.org_id, i.orgId)))
    .limit(1);
  if (!docRow || docRow.is_deleted) throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
  if (docRow.kind !== 'spreadsheet') {
    throw new DocumentRefusal(400, 'WRONG_DOCUMENT_KIND', 'Only spreadsheets support sorting');
  }

  let rowCount = 0;
  const written = await writeDocument({
    orgId: i.orgId,
    documentId: i.documentId,
    actor: { kind: 'user', userId: i.userId },
    expectedRevision: i.expectedRevision,
    reason: 'sheet_sort',
    mutate: (ydoc) => {
      if (i.expectedState !== undefined && !sheetStateMatches(ydoc, i.expectedState)) {
        throw new DocumentWriteRefused('REVISION_CHANGED');
      }
      const snapshot = yDocToSnapshot(ydoc);
      if (!snapshot.cols.includes(i.colId)) {
        throw new DocumentRefusal(400, 'COLUMN_NOT_FOUND', 'Column not found');
      }
      const computed = evaluateSheet(snapshot, { maxDurationMs: SHEET_LIMITS.maxServerEvalMs });
      const pinnedCount = i.preserveHeaderRow === false
        ? 0
        : i.preserveHeaderRow === true
          ? Math.min(snapshot.rows.length, Math.max(1, snapshot.meta.frozenRows))
          : Math.min(snapshot.rows.length, snapshot.meta.frozenRows);
      const plan = planRowSort({ snapshot, values: computed.values, colId: i.colId, direction: i.direction, pinnedCount });
      rowCount = plan.rows.length;

      ydoc.transact(() => {
        const yRows = ydoc.getArray<string>(SHEET_YDOC_KEYS.rows);
        if (yRows.length > 0) yRows.delete(0, yRows.length);
        if (plan.rows.length > 0) yRows.push(plan.rows);
        const yCells = ydoc.getMap<CellRawValue>(SHEET_YDOC_KEYS.cells);
        for (const [key, formula] of Object.entries(plan.formulaUpdates)) yCells.set(key, formula);
      });
    },
  });

  return { revision: written.revision, rowCount };
}

function safeCsvFilename(title: string): string {
  const cleaned = title.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80);
  return `${cleaned || 'spreadsheet'}.csv`;
}

/** The spreadsheet's title and current values, for anyone who can open it. */
async function readSheetForExport(
  i: { orgId: string; userId: string; documentId: string },
  format: 'CSV' | 'Excel',
): Promise<{ title: string; sheet: CurrentSheetState }> {
  if (!sheetsEnabled()) throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
  const role = await documentRoleFor(i.userId, i.orgId, i.documentId);
  if (!role) throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');

  const [docRow] = await db.select({ title: documents.title, kind: documents.kind, is_deleted: documents.is_deleted })
    .from(documents)
    .where(and(eq(documents.id, i.documentId), eq(documents.org_id, i.orgId)))
    .limit(1);
  if (!docRow || docRow.is_deleted) throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
  if (docRow.kind !== 'spreadsheet') {
    throw new DocumentRefusal(400, 'WRONG_DOCUMENT_KIND', `Only spreadsheets can be exported as ${format}`);
  }

  const sheet = await readCurrentSheet(i.orgId, i.documentId);
  if (!sheet) throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');

  // M8 post-live-read access recheck before returning live cells.
  const roleNow = await documentRoleFor(i.userId, i.orgId, i.documentId);
  if (!roleNow) throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
  return { title: docRow.title, sheet };
}

/**
 * Exports a spreadsheet's current live evaluated values as RFC 4180 CSV with
 * mandatory CWE-1236 formula-injection neutralization (spec §9.2).
 */
export async function exportSheetAsCsv(i: {
  orgId: string;
  userId: string;
  documentId: string;
  strictNeutralize?: boolean;
}): Promise<{ csv: string; filename: string }> {
  const { title, sheet } = await readSheetForExport(i, 'CSV');
  const csv = sheetToCsv(sheet.snapshot, sheet.computed, { strictNeutralize: i.strictNeutralize === true });
  return { csv, filename: safeCsvFilename(title) };
}

/** Exports a spreadsheet's current values as an Excel file: results, never formulas. */
export async function exportSheetAsXlsx(i: { orgId: string; userId: string; documentId: string }): Promise<{ bytes: Uint8Array; title: string }> {
  return withImpexProcessingSlot(2, async () => {
    const { title, sheet } = await readSheetForExport(i, 'Excel');
    return { bytes: sheetToXlsx(title, sheet.snapshot, sheet.computed), title };
  });
}

function mapCsvErrorToRefusal(error: unknown): never {
  if (error instanceof CsvLimitError) {
    const status = error.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400;
    throw new DocumentRefusal(status, error.code, error.message);
  }
  throw error;
}

/** Refuses anyone who can't edit this spreadsheet. */
async function requireSheetImportAccess(
  i: { orgId: string; userId: string; documentId: string },
  format: 'CSV' | 'Excel',
): Promise<void> {
  if (!sheetsEnabled()) throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
  const role = await documentRoleFor(i.userId, i.orgId, i.documentId);
  if (!role) throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
  if (!roleAtLeast(role, 'edit')) {
    throw new DocumentRefusal(403, 'FORBIDDEN_ROLE', format === 'CSV'
      ? 'You need edit access to import CSV into this spreadsheet'
      : 'You need edit access to import an Excel file into this spreadsheet');
  }
  const [docRow] = await db.select({ kind: documents.kind, is_deleted: documents.is_deleted })
    .from(documents)
    .where(and(eq(documents.id, i.documentId), eq(documents.org_id, i.orgId)))
    .limit(1);
  if (!docRow || docRow.is_deleted) throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
  if (docRow.kind !== 'spreadsheet') {
    throw new DocumentRefusal(400, 'WRONG_DOCUMENT_KIND', `Only spreadsheets accept ${format} import`);
  }
}

/**
 * Imports CSV text into an existing spreadsheet (replace or append) through
 * `writeDocument` (`reason: 'import'`), recording pre- and post-import versions
 * atomically (spec §9.1).
 */
export async function importCsvIntoSheet(i: {
  orgId: string;
  userId: string;
  documentId: string;
  csv: string;
  mode?: 'replace' | 'append';
  delimiter?: ',' | ';' | '\t';
  hasHeader?: boolean;
  importFormulas?: boolean;
  expectedRevision?: number;
}): Promise<{ revision: number; rowCount: number; colCount: number; populatedCellCount: number }> {
  await requireSheetImportAccess(i, 'CSV');

  let imported: SheetSnapshotV1;
  try {
    imported = csvToSheetSnapshot(i.csv, {
      delimiter: i.delimiter,
      hasHeader: i.hasHeader ?? true,
      importFormulas: i.importFormulas ?? false,
    });
  } catch (error) {
    mapCsvErrorToRefusal(error);
  }
  return writeImportedSheet({ ...i, format: 'CSV', imported });
}

/** Puts an imported sheet in the place of the current one, or below it, with a version from before and after. */
async function writeImportedSheet(i: {
  orgId: string;
  userId: string;
  documentId: string;
  format: 'CSV' | 'Excel';
  imported: SheetSnapshotV1;
  mode?: 'replace' | 'append';
  expectedRevision?: number;
}): Promise<{ revision: number; rowCount: number; colCount: number; populatedCellCount: number }> {
  const { imported } = i;
  const mode = i.mode ?? 'replace';
  let rowCount = 0;
  let colCount = 0;
  let populatedCellCount = 0;

  const written = await withAutomaticVersionsPaused(i.orgId, i.documentId, () => writeDocument({
    orgId: i.orgId,
    documentId: i.documentId,
    actor: { kind: 'user', userId: i.userId },
    expectedRevision: i.expectedRevision,
    reason: 'import',
    mutate: (ydoc) => {
      if (mode === 'replace') {
        applySnapshotToYDoc(ydoc, imported);
        rowCount = imported.rows.length;
        colCount = imported.cols.length;
        populatedCellCount = Object.keys(imported.cells).length;
        return;
      }

      // Append mode: preserve existing rows/cols and append imported rows fail-closed.
      const current = yDocToSnapshot(ydoc);
      const nextCols = [...current.cols];
      const existingColSet = new Set(nextCols);
      const nextColMeta = { ...current.colMeta };
      while (nextCols.length < imported.cols.length) {
        if (nextCols.length >= SHEET_LIMITS.maxCols) {
          throw new DocumentRefusal(400, 'SHEET_LIMIT_EXCEEDED', `Appending ${i.format} exceeds ${SHEET_LIMITS.maxCols} columns`);
        }
        const newColId = generateColId(existingColSet);
        existingColSet.add(newColId);
        nextCols.push(newColId);
        const srcColId = imported.cols[nextCols.length - 1]!;
        nextColMeta[newColId] = imported.colMeta[srcColId]!;
      }

      if (current.rows.length + imported.rows.length > SHEET_LIMITS.maxRows) {
        throw new DocumentRefusal(400, 'SHEET_LIMIT_EXCEEDED', `Appending ${i.format} exceeds ${SHEET_LIMITS.maxRows} rows`);
      }

      const existingRowSet = new Set(current.rows);
      const addedRowIds: string[] = [];
      const rowIdMap = new Map<string, string>();
      for (const srcRowId of imported.rows) {
        const newRowId = generateRowId(existingRowSet);
        existingRowSet.add(newRowId);
        addedRowIds.push(newRowId);
        rowIdMap.set(srcRowId, newRowId);
      }

      const colIdMap = new Map<string, string>();
      for (let c = 0; c < imported.cols.length; c += 1) {
        colIdMap.set(imported.cols[c]!, nextCols[c]!);
      }

      const existingPopulated = Object.keys(current.cells).length;
      const importedEntries = Object.entries(imported.cells);
      if (existingPopulated + importedEntries.length > SHEET_LIMITS.maxPopulatedCells) {
        throw new DocumentRefusal(400, 'SHEET_LIMIT_EXCEEDED', `Appending ${i.format} exceeds ${SHEET_LIMITS.maxPopulatedCells} populated cells`);
      }

      ydoc.transact(() => {
        const yRows = ydoc.getArray<string>(SHEET_YDOC_KEYS.rows);
        const yCols = ydoc.getArray<string>(SHEET_YDOC_KEYS.cols);
        const yColMeta = ydoc.getMap(SHEET_YDOC_KEYS.colMeta);
        const yCells = ydoc.getMap(SHEET_YDOC_KEYS.cells);
        const addedCols = nextCols.slice(current.cols.length);
        if (addedCols.length > 0) {
          yCols.push(addedCols);
          for (const cid of addedCols) yColMeta.set(cid, nextColMeta[cid]);
        }
        if (addedRowIds.length > 0) yRows.push(addedRowIds);
        for (const [oldKey, rawVal] of importedEntries) {
          const [oldR, oldC] = oldKey.split(':') as [string, string];
          const newR = rowIdMap.get(oldR);
          const newC = colIdMap.get(oldC);
          if (!newR || !newC) continue;
          let remapped = rawVal;
          if (typeof rawVal === 'string' && rawVal.startsWith('=')) {
            remapped = rawVal.replace(/#\{(!?)([rc][0-9A-Za-z]{1,12}):(!?)([rc][0-9A-Za-z]{1,12})\}/g,
              (_m, absR: string, r: string, absC: string, c: string) =>
                `#{${absR}${rowIdMap.get(r) ?? r}:${absC}${colIdMap.get(c) ?? c}}`);
          }
          yCells.set(cellKey(newR, newC), remapped);
        }
      });

      rowCount = current.rows.length + addedRowIds.length;
      colCount = nextCols.length;
      populatedCellCount = existingPopulated + importedEntries.length;
    },
    inTransaction: async (tx, { beforeSheet, afterSheet }) => {
      const now = new Date();
      if (beforeSheet) {
        const beforeEnv: SheetVersionEnvelopeV1 = { format: 'sheet.v1', sheet: beforeSheet };
        await createVersionInTx(tx, {
          orgId: i.orgId,
          documentId: i.documentId,
          kind: 'import',
          name: `Before ${i.format} import`,
          createdBy: i.userId,
          json: beforeEnv as unknown as JSONContent,
          createdAt: new Date(now.getTime() - 1),
        });
      }
      if (afterSheet) {
        const afterEnv: SheetVersionEnvelopeV1 = { format: 'sheet.v1', sheet: afterSheet };
        await createVersionInTx(tx, {
          orgId: i.orgId,
          documentId: i.documentId,
          kind: 'import',
          name: mode === 'append' ? `${i.format} import (appended)` : `${i.format} import`,
          createdBy: i.userId,
          json: afterEnv as unknown as JSONContent,
          createdAt: now,
        });
      }
    },
  }));

  return { revision: written.revision, rowCount, colCount, populatedCellCount };
}

/** The bytes of an uploaded file, read only as far as the size limit. One upload at a time for each person. */
async function readXlsxUpload(userId: string, body: ReadableStream<Uint8Array> | null, contentLength: number | null): Promise<Uint8Array> {
  if (contentLength !== null && contentLength > XLSX_IMPORT_LIMITS.maxFileBytes) throw xlsxFileTooLarge();
  if (!body) return new Uint8Array(0);
  const release = acquireImpexUploadSlot(userId);
  const reader = body.getReader();
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > XLSX_IMPORT_LIMITS.maxFileBytes) throw xlsxFileTooLarge();
      chunks.push(value);
    }
    return Buffer.concat(chunks, size);
  } finally {
    await reader.cancel().catch(() => undefined);
    release();
  }
}

type XlsxUpload = {
  orgId: string;
  userId: string;
  documentId: string;
  body: ReadableStream<Uint8Array> | null;
  contentLength: number | null;
  /** The caller went away: reading the file stops. */
  signal?: AbortSignal;
};

async function withXlsxUpload<T>(i: XlsxUpload, use: (bytes: Uint8Array) => Promise<T>): Promise<T> {
  await requireSheetImportAccess(i, 'Excel');
  try {
    const bytes = await readXlsxUpload(i.userId, i.body, i.contentLength);
    return await withImpexProcessingSlot(2, () => use(bytes));
  } catch (error) {
    if (i.signal?.aborted) throw new DocumentRefusal(400, 'CANCELLED', 'This request was cancelled.');
    if (error instanceof XlsxError) throw new DocumentRefusal(error.status, error.code, error.message);
    throw error;
  }
}

/** What importing this Excel file would give. Writes nothing. */
export async function previewXlsxImport(i: XlsxUpload): Promise<XlsxPreview> {
  return withXlsxUpload(i, (bytes) => previewXlsx(bytes, i.signal));
}

/** Imports the first visible tab of an Excel file into an existing spreadsheet (replace or append), as the CSV import does. */
export async function importXlsxIntoSheet(i: XlsxUpload & {
  mode?: 'replace' | 'append';
  hasHeader?: boolean;
  expectedRevision?: number;
}): Promise<{ revision: number; rowCount: number; colCount: number; populatedCellCount: number }> {
  return withXlsxUpload(i, async (bytes) => {
    const imported = tabToSnapshot(await readXlsxTab(bytes, i.signal), i.hasHeader ?? true);
    // The upload and the reading take time: access lost meanwhile refuses the import.
    await requireSheetImportAccess(i, 'Excel');
    return writeImportedSheet({ ...i, format: 'Excel', imported });
  });
}

// Read/write helpers for Drive Spreadsheets (PR 2).
import { and, eq, sql } from 'drizzle-orm';
import * as Y from 'yjs';
import { documents, documentSpreadsheets } from '@deft/db/documents';
import { orgs } from '@deft/db/schema';
import {
  evaluateSheet,
  removeNullCharacters,
  SHEET_LIMITS,
  yDocSheetAxes,
  yDocToSnapshot,
  type SheetComputedV1,
  type SheetSnapshotV1,
  type SheetVersionEnvelopeV1,
} from '@deft/sheet-schema';
import type { JSONContent } from '../collab/persistence.js';
import type { SheetBase } from '../collab/prepared-sheet-change.js';
import { DocumentWriteRefused, readFromLiveDocument, readLiveDocument, writeDocument } from '../collab/server.js';
import { db } from './db.js';
import { documentRoleFor, roleAtLeast } from './document-access.js';
import { createVersionInTx, withAutomaticVersionsPaused } from './document-versions.js';
import { DocumentRefusal } from './documents.js';
import { sheetsEnabled } from './sheets-flag.js';
import { getOrgTimezone } from './task-dates.js';
import { acquireImpexUploadSlot, withAwaitedImpexSlot } from './impex-admission.js';
import {
  applyImportedSheet,
  mayBeCutOff,
  SHEET_SORT_STATE_MAX_CHARS,
  SheetJobRefusal,
  SheetUnreadable,
  type CsvFile,
  type ImportFormat,
  type ImportMode,
  type NewSheet,
  type SheetSource,
  type XlsxFile,
} from './sheet-jobs.js';
import type { XlsxPreview } from './sheet-xlsx-import.js';
import { runSheetJob, SMALL_SHEET_BYTES } from './sheet-worker-runner.js';
import { XLSX_IMPORT_LIMITS, XlsxError, xlsxFileTooLarge } from './xlsx-reader.js';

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
  /** The workspace's, which TODAY() and NOW() are read in. */
  timeZone: string;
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
 *   (`TODAY`/`NOW`) or its calculation was cut off by the clock.
 *
 * The values may be cut off again: `computed.incomplete` says so, and
 * finishedValues (sheet-values.ts) finishes them.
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

  const liveBytes = readLiveDocument(documentId, orgId);
  if (liveBytes) {
    const [meta] = await reader.select({
      id: documents.id,
      revision: documents.revision,
      time_zone: orgs.timezone,
    })
      .from(documents)
      .innerJoin(orgs, eq(orgs.id, documents.org_id))
      .where(and(
        eq(documents.id, documentId),
        eq(documents.org_id, orgId),
        eq(documents.is_deleted, false),
        eq(documents.kind, 'spreadsheet'),
      ))
      .limit(1);

    if (!meta) return null;

    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, liveBytes);
      const snapshot = yDocToSnapshot(doc);
      const computed = evaluateSheet(snapshot, { now, timeZone: meta.time_zone, maxDurationMs: SHEET_LIMITS.maxServerEvalMs });
      return {
        documentId: meta.id,
        revision: Number(meta.revision),
        snapshot,
        computed,
        rowCount: snapshot.rows.length,
        colCount: snapshot.cols.length,
        populatedCellCount: Object.keys(snapshot.cells).length,
        fromLive: true,
        timeZone: meta.time_zone,
      };
    } catch {
      // Fall through to persisted state if live doc is transiently invalid.
    } finally {
      doc.destroy();
    }
  }

  const [row] = await reader.select({
    id: documents.id,
    kind: documents.kind,
    revision: documents.revision,
    is_deleted: documents.is_deleted,
    time_zone: orgs.timezone,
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
    .innerJoin(orgs, eq(orgs.id, documents.org_id))
    .where(and(
      eq(documents.id, documentId),
      eq(documents.org_id, orgId),
      eq(documents.is_deleted, false),
      eq(documents.kind, 'spreadsheet'),
    ))
    .limit(1);

  if (!row) return null;

  const docRevision = Number(row.revision);

  // Stale derived cache (state-only collab store bumped revision without deriving):
  // decode ydoc_state and evaluate on demand without mutating revision.
  const computedRevision = Number(row.computed_revision);
  if (computedRevision < docRevision && row.ydoc_state) {
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, new Uint8Array(row.ydoc_state));
      removeNullCharacters(doc);
      const snapshot = yDocToSnapshot(doc);
      const computed = evaluateSheet(snapshot, { now, timeZone: row.time_zone, maxDurationMs: SHEET_LIMITS.maxServerEvalMs });
      return {
        documentId: row.id,
        revision: docRevision,
        snapshot,
        computed,
        rowCount: snapshot.rows.length,
        colCount: snapshot.cols.length,
        populatedCellCount: Object.keys(snapshot.cells).length,
        fromLive: false,
        timeZone: row.time_zone,
      };
    } catch {
      // Fall through to stored snapshot_json if ydoc_state fails to decode.
    } finally {
      doc.destroy();
    }
  }

  const snapshot = row.snapshot_json as SheetSnapshotV1;
  let computed = row.computed_json as SheetComputedV1;
  if (!computed || typeof computed !== 'object' || computed.formatVersion !== 1 || computed.hasVolatile
    || computed.incomplete === 'time' || (computed.incomplete === undefined && mayBeCutOff(computed))) {
    computed = evaluateSheet(snapshot, { now, timeZone: row.time_zone, maxDurationMs: SHEET_LIMITS.maxServerEvalMs });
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
    timeZone: row.time_zone,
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

export { SHEET_SORT_STATE_MAX_CHARS };

/** A refusal from a sheet job (sheet-jobs.ts), as the routes answer it. Anything else is thrown as it is. */
function rethrowJobError(error: unknown): never {
  if (error instanceof SheetUnreadable) throw new DocumentWriteRefused('INVALID_CONTENT');
  if (!(error instanceof SheetJobRefusal)) throw error;
  if (error.message === '' && (error.code === 'REVISION_CHANGED' || error.code === 'TOO_LARGE' || error.code === 'INVALID_CONTENT')) throw new DocumentWriteRefused(error.code);
  throw new DocumentRefusal(error.status, error.code, error.message);
}

const sheetWhere = (orgId: string, documentId: string) => and(
  eq(documents.id, documentId), eq(documents.org_id, orgId), eq(documents.is_deleted, false), eq(documents.kind, 'spreadsheet'),
);
const sheetJoin = and(eq(documentSpreadsheets.document_id, documents.id), eq(documentSpreadsheets.org_id, documents.org_id));

/** The sheet as it is now, pending live edits included, to make a change from. Checks no access. */
async function readSheetBase(orgId: string, documentId: string): Promise<SheetBase> {
  const state = readLiveDocument(documentId, orgId);
  if (state) return { source: { state }, revision: 0 };
  const [row] = await db.select({
    revision: documents.revision, state: documentSpreadsheets.ydoc_state,
    snapshotJson: sql<string | null>`CASE WHEN ${documentSpreadsheets.ydoc_state} IS NULL THEN ${documentSpreadsheets.snapshot_json}::text END`,
  }).from(documents).innerJoin(documentSpreadsheets, sheetJoin).where(sheetWhere(orgId, documentId)).limit(1);
  if (!row) throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
  return { source: row.state ? { state: new Uint8Array(row.state) } : { snapshotJson: row.snapshotJson! }, revision: Number(row.revision) };
}

/**
 * Server-mediated permanent row sort (spec §1.3), fenced so that a person
 * sorts the sheet they are looking at.
 * The sort is worked out first, from a copy of the sheet and in a worker for a
 * large one (sheet-worker-runner.ts). Then `writeDocument` takes the document
 * writer lock, flushes pending live edits, and stores it, only if the sheet is
 * still exactly that copy. It reorders non-tombstoned `sheet_rows` atomically
 * without clearing `sheet_deleted_rows` (so delayed socket row deletions still
 * hide deleted rows), and persists the new snapshot + evaluated values.
 *
 * The sheet as it was is saved as the version "Before sort", in the same
 * transaction.
 *
 * A sheet whose calculation can't finish is refused `CALCULATION_INCOMPLETE`
 * and left as it is: cells without a value have no place in the order.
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
 * Both refuse with `REVISION_CHANGED` (409), as does any edit that lands while
 * the sort is worked out.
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
  /** The caller went away: the work stops. */
  signal?: AbortSignal;
}): Promise<{ revision: number; rowCount: number }> {
  if (!sheetsEnabled()) {
    throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
  }
  const role = await documentRoleFor(i.userId, i.orgId, i.documentId);
  if (!role) throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
  if (!roleAtLeast(role, 'edit')) {
    throw new DocumentRefusal(403, 'FORBIDDEN_ROLE', 'You need edit access to sort this spreadsheet');
  }
  const [docRow] = await db.select({ kind: documents.kind, is_deleted: documents.is_deleted, bytes: documents.size_bytes })
    .from(documents)
    .where(and(eq(documents.id, i.documentId), eq(documents.org_id, i.orgId)))
    .limit(1);
  if (!docRow || docRow.is_deleted) throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
  if (docRow.kind !== 'spreadsheet') {
    throw new DocumentRefusal(400, 'WRONG_DOCUMENT_KIND', 'Only spreadsheets support sorting');
  }

  let from!: SheetBase;
  const timeZone = await getOrgTimezone(i.orgId);
  const { result } = await runSheetJob<'sort'>(Number(docRow.bytes), async () => {
    from = await readSheetBase(i.orgId, i.documentId);
    return {
      kind: 'sort', timeZone, source: from.source, colId: i.colId, direction: i.direction,
      preserveHeaderRow: i.preserveHeaderRow, expectedState: i.expectedState,
    };
  }, { signal: i.signal }).catch(rethrowJobError);

  const written = await withAutomaticVersionsPaused(i.orgId, i.documentId, () => writeDocument({
    orgId: i.orgId,
    documentId: i.documentId,
    actor: { kind: 'user', userId: i.userId },
    expectedRevision: i.expectedRevision,
    reason: 'sheet_sort',
    prepared: { from, change: result.change },
    // The sheet is no longer the one the sort was worked out from.
    mutate: () => { throw new DocumentWriteRefused('REVISION_CHANGED'); },
    // The way back commits with the sort, or not at all.
    inTransaction: async (tx, { beforeSheet }) => {
      await createVersionInTx(tx, {
        orgId: i.orgId,
        documentId: i.documentId,
        kind: 'restore',
        name: 'Before sort',
        createdBy: i.userId,
        json: { format: 'sheet.v1', sheet: beforeSheet } as unknown as JSONContent,
      });
    },
  }));

  return { revision: written.revision, rowCount: result.rowCount };
}

function safeCsvFilename(title: string): string {
  const cleaned = title.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80);
  return `${cleaned || 'spreadsheet'}.csv`;
}

/**
 * What an export reads: the live copy, else a stored state newer than the
 * stored values, else the stored snapshot with its values. One that can't be
 * read gives way to the next, as in readCurrentSheet: `skipLive`, then `skipState`.
 */
async function readExportSource(orgId: string, documentId: string, skipLive: boolean, skipState: boolean): Promise<SheetSource> {
  const live = skipLive ? null : readLiveDocument(documentId, orgId);
  if (live) return { state: live };
  const newer = skipState ? sql`false` : sql`${documentSpreadsheets.computed_revision} < ${documents.revision} AND ${documentSpreadsheets.ydoc_state} IS NOT NULL`;
  const [row] = await db.select({
    state: sql<Buffer | null>`CASE WHEN ${newer} THEN ${documentSpreadsheets.ydoc_state} END`,
    snapshotJson: sql<string>`CASE WHEN ${newer} THEN NULL ELSE ${documentSpreadsheets.snapshot_json}::text END`,
    computedJson: sql<string | null>`CASE WHEN ${newer} THEN NULL ELSE ${documentSpreadsheets.computed_json}::text END`,
  }).from(documents).innerJoin(documentSpreadsheets, sheetJoin).where(sheetWhere(orgId, documentId)).limit(1);
  if (!row) throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
  return row.state ? { state: new Uint8Array(row.state) } : { snapshotJson: row.snapshotJson, computedJson: row.computedJson };
}

type SheetExport = { orgId: string; userId: string; documentId: string; signal?: AbortSignal };

/** The spreadsheet's current values as a file, for anyone who can open it. */
async function exportSheet(i: SheetExport & { strictNeutralize?: boolean }, format: ImportFormat): Promise<{ title: string; body: string | Uint8Array }> {
  if (!sheetsEnabled()) throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
  const role = await documentRoleFor(i.userId, i.orgId, i.documentId);
  if (!role) throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');

  const [docRow] = await db.select({ title: documents.title, kind: documents.kind, is_deleted: documents.is_deleted, bytes: documents.size_bytes })
    .from(documents)
    .where(and(eq(documents.id, i.documentId), eq(documents.org_id, i.orgId)))
    .limit(1);
  if (!docRow || docRow.is_deleted) throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
  if (docRow.kind !== 'spreadsheet') {
    throw new DocumentRefusal(400, 'WRONG_DOCUMENT_KIND', `Only spreadsheets can be exported as ${format}`);
  }

  const timeZone = await getOrgTimezone(i.orgId);
  const make = async (holdsSlot: boolean): Promise<string | Uint8Array> => {
    // The stored snapshot is the last one there is.
    for (let unreadable = 0; unreadable <= 2; unreadable += 1) {
      try {
        const { result } = await runSheetJob<'export'>(Number(docRow.bytes), async () => ({
          kind: 'export', timeZone, source: await readExportSource(i.orgId, i.documentId, unreadable > 0, unreadable > 1),
          format, title: docRow.title, strictNeutralize: i.strictNeutralize,
        }), { signal: i.signal, holdsSlot });
        return result.body;
      } catch (error) {
        if (!(error instanceof SheetUnreadable)) rethrowJobError(error);
      }
    }
    throw new DocumentWriteRefused('INVALID_CONTENT');
  };
  // Only someone who may have the file waits for a turn.
  const body = format === 'Excel' ? await withAwaitedImpexSlot(2, i.signal, () => make(true)) : await make(false);

  // M8 post-live-read access recheck before returning live cells.
  const roleNow = await documentRoleFor(i.userId, i.orgId, i.documentId);
  if (!roleNow) throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
  return { title: docRow.title, body };
}

/**
 * Exports a spreadsheet's current live evaluated values as RFC 4180 CSV with
 * mandatory CWE-1236 formula-injection neutralization (spec §9.2).
 */
export async function exportSheetAsCsv(i: SheetExport & { strictNeutralize?: boolean }): Promise<{ csv: string; filename: string }> {
  const { title, body } = await exportSheet(i, 'CSV');
  return { csv: body as string, filename: safeCsvFilename(title) };
}

/** Exports a spreadsheet's current values as an Excel file: results, never formulas. */
export async function exportSheetAsXlsx(i: SheetExport): Promise<{ bytes: Uint8Array; title: string }> {
  const { title, body } = await exportSheet(i, 'Excel');
  return { bytes: body as Uint8Array, title };
}

/** Refuses anyone who can't edit this spreadsheet. Returns its stored size. */
async function requireSheetImportAccess(
  i: { orgId: string; userId: string; documentId: string },
  format: 'CSV' | 'Excel',
): Promise<number> {
  if (!sheetsEnabled()) throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
  const role = await documentRoleFor(i.userId, i.orgId, i.documentId);
  if (!role) throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
  if (!roleAtLeast(role, 'edit')) {
    throw new DocumentRefusal(403, 'FORBIDDEN_ROLE', format === 'CSV'
      ? 'You need edit access to import CSV into this spreadsheet'
      : 'You need edit access to import an Excel file into this spreadsheet');
  }
  const [docRow] = await db.select({ kind: documents.kind, is_deleted: documents.is_deleted, bytes: documents.size_bytes })
    .from(documents)
    .where(and(eq(documents.id, i.documentId), eq(documents.org_id, i.orgId)))
    .limit(1);
  if (!docRow || docRow.is_deleted) throw new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
  if (docRow.kind !== 'spreadsheet') {
    throw new DocumentRefusal(400, 'WRONG_DOCUMENT_KIND', `Only spreadsheets accept ${format} import`);
  }
  return Number(docRow.bytes);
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
  signal?: AbortSignal;
}): Promise<{ revision: number; rowCount: number; colCount: number; populatedCellCount: number }> {
  const sheetBytes = await requireSheetImportAccess(i, 'CSV');
  return importFileIntoSheet(i, {
    type: 'csv', csv: i.csv, delimiter: i.delimiter, hasHeader: i.hasHeader ?? true, importFormulas: i.importFormulas ?? false,
  }, sheetBytes + i.csv.length);
}

/**
 * Puts an imported file in the place of the sheet, or below it, with a version
 * from before and after. The file is read and the sheet worked out first, in a
 * worker for a large one; when somebody edits the sheet meanwhile, the read
 * file goes into the sheet as it is then.
 */
async function importFileIntoSheet(i: {
  orgId: string;
  userId: string;
  documentId: string;
  mode?: ImportMode;
  expectedRevision?: number;
  signal?: AbortSignal;
}, file: CsvFile | XlsxFile, bytes: number, holdsSlot = false): Promise<{ revision: number; rowCount: number; colCount: number; populatedCellCount: number }> {
  const mode = i.mode ?? 'replace';
  const format: ImportFormat = file.type === 'csv' ? 'CSV' : 'Excel';
  const timeZone = await getOrgTimezone(i.orgId);
  let from!: SheetBase;
  const { result } = await runSheetJob<'import'>(bytes, async () => {
    from = await readSheetBase(i.orgId, i.documentId);
    return { kind: 'import', timeZone, source: from.source, file, mode };
  }, { signal: i.signal, holdsSlot }).catch(rethrowJobError);
  // Access lost meanwhile refuses the import; the writer checks it once more.
  if (holdsSlot || bytes > SMALL_SHEET_BYTES) await requireSheetImportAccess(i, format);
  let size = result.size;

  const written = await withAutomaticVersionsPaused(i.orgId, i.documentId, () => writeDocument({
    orgId: i.orgId,
    documentId: i.documentId,
    actor: { kind: 'user', userId: i.userId },
    expectedRevision: i.expectedRevision,
    reason: 'import',
    ...(result.change ? { prepared: { from, change: result.change } } : {}),
    mutate: (ydoc) => {
      try {
        size = applyImportedSheet(ydoc, JSON.parse(result.importedJson) as SheetSnapshotV1, mode, format);
      } catch (error) {
        rethrowJobError(error);
      }
    },
    inTransaction: async (tx, { beforeSheet, afterSheet }) => {
      const now = new Date();
      if (beforeSheet) {
        const beforeEnv: SheetVersionEnvelopeV1 = { format: 'sheet.v1', sheet: beforeSheet };
        await createVersionInTx(tx, {
          orgId: i.orgId,
          documentId: i.documentId,
          kind: 'import',
          name: `Before ${format} import`,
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
          name: mode === 'append' ? `${format} import (appended)` : `${format} import`,
          createdBy: i.userId,
          json: afterEnv as unknown as JSONContent,
          createdAt: now,
        });
      }
    },
  }));

  return { revision: written.revision, ...size! };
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

async function withXlsxUpload<T>(i: XlsxUpload, use: (bytes: Uint8Array, sheetBytes: number) => Promise<T>): Promise<T> {
  const sheetBytes = await requireSheetImportAccess(i, 'Excel');
  try {
    const bytes = await readXlsxUpload(i.userId, i.body, i.contentLength);
    return await withAwaitedImpexSlot(2, i.signal, () => use(bytes, sheetBytes));
  } catch (error) {
    if (i.signal?.aborted) throw new DocumentRefusal(400, 'CANCELLED', 'This request was cancelled.');
    if (error instanceof XlsxError) throw new DocumentRefusal(error.status, error.code, error.message);
    return rethrowJobError(error);
  }
}

/** An Excel file's size as runSheetJob counts it: its parts are packed about ten to one. */
const xlsxWork = (bytes: Uint8Array) => bytes.byteLength * 10;

/** What importing this Excel file would give. Writes nothing. */
export async function previewXlsxImport(i: XlsxUpload): Promise<XlsxPreview> {
  return withXlsxUpload(i, async (bytes) => (
    await runSheetJob<'preview'>(xlsxWork(bytes), () => ({ kind: 'preview', bytes }), { signal: i.signal, holdsSlot: true })
  ).result);
}

/** Imports the first visible tab of an Excel file into an existing spreadsheet (replace or append), as the CSV import does. */
export async function importXlsxIntoSheet(i: XlsxUpload & {
  mode?: 'replace' | 'append';
  hasHeader?: boolean;
  expectedRevision?: number;
}): Promise<{ revision: number; rowCount: number; colCount: number; populatedCellCount: number }> {
  return withXlsxUpload(i, (bytes, sheetBytes) => importFileIntoSheet(i, { type: 'xlsx', bytes, hasHeader: i.hasHeader ?? true }, sheetBytes + xlsxWork(bytes), true));
}

/** A new sheet's content from CSV text, for createDocumentInTx (`sheetContent`). */
export async function readCsvAsNewSheet(orgId: string, file: Omit<CsvFile, 'type'>, signal?: AbortSignal): Promise<NewSheet> {
  const timeZone = await getOrgTimezone(orgId);
  return (await runSheetJob<'create'>(file.csv.length, () => ({ kind: 'create', timeZone, file: { type: 'csv', ...file } }), { signal }).catch(rethrowJobError)).result;
}

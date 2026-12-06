// Read/write helpers for Drive Spreadsheets (PR 2).
import { and, eq } from 'drizzle-orm';
import * as Y from 'yjs';
import { documents, documentSpreadsheets } from '@deft/db/documents';
import {
  cellKey,
  evaluateSheet,
  SHEET_LIMITS,
  SHEET_YDOC_KEYS,
  yDocToSnapshot,
  type ComputedCellValue,
  type SheetComputedV1,
  type SheetSnapshotV1,
} from '@deft/sheet-schema';
import { readLiveDocument, writeDocument } from '../collab/server.js';
import { db } from './db.js';
import { documentRoleFor, roleAtLeast } from './document-access.js';
import { DocumentRefusal } from './documents.js';
import { sheetsEnabled } from './sheets-flag.js';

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

function compareComputedForSort(a: ComputedCellValue | undefined, b: ComputedCellValue | undefined, dir: 1 | -1): number {
  const aEmpty = !a || a.t === 'empty';
  const bEmpty = !b || b.t === 'empty';
  // Empty cells always sort to the bottom regardless of asc/desc (Excel/Sheets convention).
  if (aEmpty && bEmpty) return 0;
  if (aEmpty) return 1;
  if (bEmpty) return -1;

  const rank = (v: ComputedCellValue): number => {
    if (v.t === 'number') return 0;
    if (v.t === 'string') return 1;
    if (v.t === 'boolean') return 2;
    return 3; // error
  };
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return (ra - rb) * dir;

  if (a.t === 'number' && b.t === 'number') {
    return (a.v === b.v ? 0 : a.v < b.v ? -1 : 1) * dir;
  }
  if (a.t === 'string' && b.t === 'string') {
    const la = a.v.toLowerCase();
    const lb = b.v.toLowerCase();
    return (la === lb ? 0 : la < lb ? -1 : 1) * dir;
  }
  if (a.t === 'boolean' && b.t === 'boolean') {
    return (a.v === b.v ? 0 : a.v ? 1 : -1) * dir;
  }
  if (a.t === 'error' && b.t === 'error') {
    return (a.e === b.e ? 0 : a.e < b.e ? -1 : 1) * dir;
  }
  return 0;
}

/**
 * Server-mediated, revision-fenced permanent row sort (spec §1.3).
 * Acquires the document writer lock via `writeDocument`, flushes pending live
 * edits first, reorders non-tombstoned `sheet_rows` atomically without clearing
 * `sheet_deleted_rows` (so delayed socket row deletions still hide deleted rows),
 * and persists the new snapshot + evaluated values.
 */
export async function sortSheetPermanently(i: {
  orgId: string;
  userId: string;
  documentId: string;
  colId: string;
  direction: 'asc' | 'desc';
  preserveHeaderRow?: boolean;
  expectedRevision?: number;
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
  const dir: 1 | -1 = i.direction === 'asc' ? 1 : -1;
  const written = await writeDocument({
    orgId: i.orgId,
    documentId: i.documentId,
    actor: { kind: 'user', userId: i.userId },
    expectedRevision: i.expectedRevision,
    reason: 'sheet_sort',
    mutate: (ydoc) => {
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
      const pinned = snapshot.rows.slice(0, pinnedCount);
      const sortable = snapshot.rows.slice(pinnedCount).map((rowId, index) => ({
        rowId,
        index,
        val: computed.values[cellKey(rowId, i.colId)],
      }));
      sortable.sort((a, b) => compareComputedForSort(a.val, b.val, dir) || a.index - b.index);
      const nextRows = [...pinned, ...sortable.map((entry) => entry.rowId)];
      rowCount = nextRows.length;

      ydoc.transact(() => {
        const yRows = ydoc.getArray<string>(SHEET_YDOC_KEYS.rows);
        if (yRows.length > 0) yRows.delete(0, yRows.length);
        if (nextRows.length > 0) yRows.push(nextRows);
      });
    },
  });

  return { revision: written.revision, rowCount };
}

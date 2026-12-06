// Read/write helpers for Drive Spreadsheets (PR 2).
import { and, eq } from 'drizzle-orm';
import * as Y from 'yjs';
import { documents, documentSpreadsheets } from '@deft/db/documents';
import {
  evaluateSheet,
  SHEET_LIMITS,
  yDocToSnapshot,
  type SheetComputedV1,
  type SheetSnapshotV1,
} from '@deft/sheet-schema';
import { readLiveDocument } from '../collab/server.js';
import { db } from './db.js';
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
 * Reads a spreadsheet's current snapshot and evaluated values. When the
 * spreadsheet is loaded in live collab, decodes the live Y.Doc and evaluates
 * it deterministically; when idle, reads `document_spreadsheets` directly and
 * only re-evaluates if the sheet contains volatile functions (TODAY/NOW).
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
    snapshot_json: documentSpreadsheets.snapshot_json,
    computed_json: documentSpreadsheets.computed_json,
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

  const liveBytes = readLiveDocument(documentId, orgId);
  if (liveBytes) {
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, liveBytes);
      const snapshot = yDocToSnapshot(doc);
      const computed = evaluateSheet(snapshot, { now, maxDurationMs: SHEET_LIMITS.maxServerEvalMs });
      return {
        documentId: row.id,
        revision: Number(row.revision),
        snapshot,
        computed,
        rowCount: snapshot.rows.length,
        colCount: snapshot.cols.length,
        populatedCellCount: Object.keys(snapshot.cells).length,
        fromLive: true,
      };
    } catch {
      // Fall through to persisted derived snapshot if live doc is transiently invalid.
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
    revision: Number(row.revision),
    snapshot,
    computed,
    rowCount: row.row_count,
    colCount: row.col_count,
    populatedCellCount: row.populated_cell_count,
    fromLive: false,
  };
}

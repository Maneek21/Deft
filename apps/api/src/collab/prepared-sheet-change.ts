// A sheet change made outside the document writer (lib/sheet-jobs.ts, often in
// a worker thread), stored by the writer without working it out again. It is
// used only when the sheet is exactly the state the change was made from.
import { sql } from 'drizzle-orm';
import * as Y from 'yjs';
import { SPREADSHEET_SHELL_CONTENT, type SheetSnapshotV1 } from '@deft/sheet-schema';
import type { PreparedSheetChange, SheetSource } from '../lib/sheet-jobs.js';
import type { DerivedContent, DocumentStateRow, JSONContent } from './persistence.js';

/** What a change was made from, as the caller read it. */
export type SheetBase = { source: SheetSource; revision: number };
export type PreparedSheetWrite = { from: SheetBase; change: PreparedSheetChange };

const holdsBack = (doc: Y.Doc) => doc.store.pendingStructs !== null || doc.store.pendingDs !== null;
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.byteLength === b.byteLength && Buffer.compare(a, b) === 0;

/** Whether the change was made from exactly what the sheet is now: `live`, or for one nobody has open, its locked row. */
export function changeFits({ from, change }: PreparedSheetWrite, row: DocumentStateRow, live: Y.Doc | null): boolean {
  if (row.kind !== 'spreadsheet') return false;
  const state = 'state' in from.source ? from.source.state : null;
  if (live) {
    if (!Y.equalSnapshots(Y.snapshot(live), Y.decodeSnapshot(change.base))) return false;
    // Structs Yjs holds back are in the encoded state, not in its snapshot.
    return !holdsBack(live) || (state !== null && sameBytes(Y.encodeStateAsUpdate(live), state));
  }
  // Every store of a sheet never opened bumps the revision.
  if (!row.state) return state === null && row.revision === from.revision;
  return state !== null && sameBytes(row.state, state);
}

/** The derived copies a store writes, as the change brings them. */
export function derivedOf(change: PreparedSheetChange): DerivedContent {
  return {
    json: SPREADSHEET_SHELL_CONTENT as unknown as JSONContent,
    text: change.text,
    sheet: {
      snapshot: JSON.parse(change.snapshotJson) as SheetSnapshotV1,
      stored: { snapshot: sql`${change.snapshotJson}::jsonb`, computed: sql`${change.computedJson}::jsonb` },
    },
  };
}

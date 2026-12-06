// Format-specific Yjs <-> Postgres derivation for Drive documents and spreadsheets.
//
// Rich-text documents derive TipTap JSON + plain text via @deft/doc-schema and
// write back missing block IDs onto Y.XmlFragment('document').
// Spreadsheets derive a validated SheetSnapshotV1 + server-evaluated
// SheetComputedV1 + bounded search text via @deft/sheet-schema without ever
// touching documents.content_json (which stays SPREADSHEET_SHELL_CONTENT) or
// documents.ydoc_state (which stays NULL).
import { isDeepStrictEqual } from 'node:util';
import * as Y from 'yjs';
import type { DocumentKind } from '@deft/db/documents';
import {
  cellKey,
  createEmptySnapshot,
  evaluateSheet,
  SHEET_LIMITS,
  snapshotToYDoc,
  SPREADSHEET_SHELL_CONTENT,
  validateSheetYDoc,
  yDocToSnapshot,
  type SheetComputedV1,
  type SheetSnapshotV1,
} from '@deft/sheet-schema';

/** Projects column headers + non-empty formatted cell values into a bounded
 * search text string for `documents.content_text` / `search_vector`. */
export function projectSheetSearchText(snapshot: SheetSnapshotV1, computed: SheetComputedV1): string {
  const parts: string[] = [];
  let chars = 0;
  const max = SHEET_LIMITS.maxSearchTextChars;

  const push = (text: string): boolean => {
    const trimmed = text.trim();
    if (!trimmed) return true;
    const sep = parts.length > 0 ? 1 : 0;
    if (chars + sep + trimmed.length > max) {
      const remaining = max - chars - sep;
      if (remaining > 0) parts.push(trimmed.slice(0, remaining));
      chars = max;
      return false;
    }
    parts.push(trimmed);
    chars += sep + trimmed.length;
    return true;
  };

  for (const colId of snapshot.cols) {
    const name = snapshot.colMeta[colId]?.name;
    if (name && !push(name)) return parts.join(' ');
  }

  for (const rowId of snapshot.rows) {
    for (const colId of snapshot.cols) {
      const k = cellKey(rowId, colId);
      const val = computed.values[k];
      if (!val || val.t === 'empty' || val.t === 'error' || val.t === 'boolean') continue;
      if (val.d && !push(val.d)) return parts.join(' ');
    }
  }

  return parts.join(' ');
}

export type SheetDerivedContent = {
  kind: 'spreadsheet';
  snapshot: SheetSnapshotV1;
  computed: SheetComputedV1;
  text: string;
  shellJson: typeof SPREADSHEET_SHELL_CONTENT;
};

/** Validates and evaluates a live spreadsheet Y.Doc into its derived snapshot,
 * computed cache, and search text. Throws SheetSchemaError if the live Y.Doc
 * violates schema or dimension/cell caps. */
export function deriveSpreadsheetContent(doc: Y.Doc): SheetDerivedContent {
  validateSheetYDoc(doc);
  const snapshot = yDocToSnapshot(doc);
  const computed = evaluateSheet(snapshot, { maxDurationMs: SHEET_LIMITS.maxServerEvalMs });
  const text = projectSheetSearchText(snapshot, computed);
  return {
    kind: 'spreadsheet',
    snapshot,
    computed,
    text,
    shellJson: SPREADSHEET_SHELL_CONTENT,
  };
}

/** True when a live spreadsheet Y.Doc differs from its stored `snapshot_json`,
 * or cannot be decoded under the schema. */
export function spreadsheetDerivedIsBehind(doc: Y.Doc, storedSnapshot: SheetSnapshotV1 | null): boolean {
  if (!storedSnapshot) return true;
  try {
    return !isDeepStrictEqual(yDocToSnapshot(doc), storedSnapshot);
  } catch {
    return true;
  }
}

/** Builds initial Yjs state for a spreadsheet that has not yet been loaded live. */
export function applySpreadsheetSnapshotToDoc(doc: Y.Doc, snapshot: SheetSnapshotV1 | null): void {
  const built = snapshotToYDoc(snapshot ?? createEmptySnapshot());
  try {
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(built));
  } finally {
    built.destroy();
  }
}

/** Checks whether a spreadsheet Y.Doc's populated cell count stayed within cap
 * or did not grow when already over the cap (parallel to `withinSizeCap`). */
export function withinSheetCellCap(beforeCells: number, afterCells: number): boolean {
  return afterCells <= SHEET_LIMITS.maxPopulatedCells || afterCells <= beforeCells;
}

export function isSpreadsheetKind(kind: DocumentKind | undefined): kind is 'spreadsheet' {
  return kind === 'spreadsheet';
}

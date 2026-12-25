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
  createEmptySnapshot,
  evaluateSheet,
  SHEET_LIMITS,
  sheetToSearchText,
  snapshotToYDoc,
  SPREADSHEET_SHELL_CONTENT,
  validateSheetYDoc,
  yDocToSnapshot,
  type EvaluateOptions,
  type SheetComputedV1,
  type SheetSnapshotV1,
} from '@deft/sheet-schema';

/** Projects column headers + non-empty formatted cell values into a bounded
 * search text string for `documents.content_text` / `search_vector`. */
export function projectSheetSearchText(snapshot: SheetSnapshotV1, computed: SheetComputedV1): string {
  return sheetToSearchText(snapshot, computed, SHEET_LIMITS.maxSearchTextChars);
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
export function deriveSpreadsheetContent(
  doc: Y.Doc,
  limits: Pick<EvaluateOptions, 'maxSteps' | 'maxDurationMs' | 'timeZone'> = { maxDurationMs: SHEET_LIMITS.maxServerEvalMs },
): SheetDerivedContent {
  validateSheetYDoc(doc);
  const snapshot = yDocToSnapshot(doc);
  const computed = evaluateSheet(snapshot, limits);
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
